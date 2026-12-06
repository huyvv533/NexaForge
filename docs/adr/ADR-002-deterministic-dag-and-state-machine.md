# ADR-002: Deterministic Non-LLM DAG Scheduler & 13-State Task Machine

- **Status:** Accepted (Wave 0)
- **Date:** 2026-12-04
- **Owner:** `@architect`
- **Relates to:** [DATA_CONTRACTS.md](../DATA_CONTRACTS.md) §3–5, `docs/testing/TEST_STRATEGY.md` (`CE-1..CE-9`), `docs/security/SECURITY_CONTROLS_SPEC.md` (`SC-PI-02`, `SC-CONC`)

---

## 1. Context

Most multi-agent coding tools delegate orchestration decisions ("what runs next?", "did this task finish?", "should we retry?") to an LLM coordinator loop. In practice, LLM-driven schedulers exhibit four structural flaws:
1. **Prompt-Injection Takeover (`AGT` / `SC-PI`):** Untrusted text in a repository issue, README, or test output can instruct an LLM orchestrator to skip verification, run unexpected tasks, or mark broken work complete.
2. **Non-Reproducibility:** Identical inputs yield different execution orders, making concurrency bugs and audit trails impossible to replay deterministically.
3. **Race Conditions & Orphan Processes:** Without database-level optimistic concurrency, fencing tokens, and process-tree supervision, parallel workers double-claim tasks or strand zombie child processes on timeout/crash.
4. **Ambiguous Lifecycle States:** Collapsing `REVIEWING`, `VERIFYING`, `AWAITING_APPROVAL`, `BLOCKED`, and `RETRYING` into a generic `"running"` state hides why a workflow stalled and allows premature completion.

---

## 2. Decision

1. **Formal 13-State Finite State Machine:**
   - Every task has one exact `TaskState`: `CREATED`, `PLANNED`, `QUEUED`, `ASSIGNED`, `RUNNING`, `BLOCKED`, `RETRYING`, `REVIEWING`, `VERIFYING`, `AWAITING_APPROVAL`, `COMPLETED`, `FAILED`, `CANCELLED`.
   - All 40 legal transitions (`T01`–`T40`, `DATA_CONTRACTS.md` §3.2) are enforced by a single transactional gatekeeper (`@nexaforge/core#transition()`). Any unlisted transition or unmet guard returns `E_ILLEGAL_TRANSITION`.

2. **Pure Deterministic DAG Admission & Priority Scheduler (`@nexaforge/scheduler`):**
   - **Cycle Rejection (`CE-1`):** Plans are validated up front via Kahn's topological sort (`O(V + E)`). Cycles fail atomically before writing any task rows, returning `E_DAG_CYCLE` with the exact cycle path.
   - **Total-Order Priority Queue:** Eligible `QUEUED` tasks are ordered purely by `(effective_priority DESC, critical_path_len DESC, created_seq ASC, id ASC)` — zero `Math.random()`, zero wall-clock calls inside reducers, zero LLM calls.
   - **Disjoint Write-Lock Admission:** Two tasks whose `ownership.write` globs potentially overlap cannot be dispatched concurrently; all required ownership locks are acquired atomically in the lease transaction (eliminating hold-and-wait deadlocks), backed by a wait-for cycle detector (`E_DEADLOCK`) over `BLOCKED` tasks.

3. **Lease, Fencing Token & Idempotent Retry Protocol:**
   - Claiming a task runs inside `BEGIN IMMEDIATE` with `WHERE id = :id AND state = 'QUEUED' AND version = :expectedVersion` and inserts into `leases(task_id PRIMARY KEY)` with an incremented `fencing_token` (`CE-3`).
   - Every worker write/transition presents `fencing_token`; stale workers whose lease expired (`TTL = 30 s`, heartbeat `10 s`) are rejected with `E_LEASE_EXPIRED`.
   - Every attempt derives `idempotency_key = sha256(taskId || attempt || inputHash)` enforced by `UNIQUE(idempotency_key)` (`CE-5`) and resets its Git worktree to the clean `baseCommitSha` (`CE-8`).

4. **Deterministic Checkpointing & Crash Recovery (`CE-7`, `CE-9`):**
   - Every state change appends a SHA-256 hash-chained `TASK_TRANSITIONED` record to `events`.
   - Periodic and boundary `checkpoints` record `(lastEventSeq, lastEventHash, tasksDigest, snapshot)`. On startup, `@nexaforge/core#recover()` verifies the event chain, repairs projections if needed, kills orphan PID trees (validated by `(pid, pidStartedAt)`), transitions interrupted `RUNNING` tasks to `RETRYING`/`FAILED` (`RECOVERED_ORPHAN`), and never re-executes `COMPLETED` tasks.

---

## 3. Consequences

- **Positive:** Provable immunity to LLM control-plane manipulation; 100% deterministic replay under injected clock/IDs; clean crash recovery; exact operational visibility across all 13 states in CLI and Studio.
- **Trade-offs:** Dynamic task decomposition ("goal -> initial plan") happens strictly at **plan admission boundaries** where any generated `TaskSpec[]` must pass Zod validation, permission checks, and deterministic DAG cycle checks before entering `PLANNED`.
