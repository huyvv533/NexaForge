# NexaForge — Data Contracts (Normative)

> **Status:** Wave 0 · Normative · Owner: `@architect`
> **Scope:** This document is the single source of truth for every identifier, enum, Zod schema, TypeScript type, SQLite DDL statement, HTTP route and CLI subcommand that NexaForge packages exchange. Code in `packages/contracts` (`@nexaforge/contracts`) MUST be a 1:1 implementation of this document. Any divergence is a defect in the code, not in this document, unless an ADR amends this file.
> **Companion documents:** [PRD.md](./PRD.md) · [ARCHITECTURE.md](./ARCHITECTURE.md) · [ADR-002](./adr/ADR-002-deterministic-dag-and-state-machine.md) · [ADR-003](./adr/ADR-003-evidence-driven-verification.md) · `docs/security/THREAT_MODEL.md` · `docs/testing/TEST_STRATEGY.md`.

Conventions used throughout:

- **MUST / MUST NOT / SHOULD / MAY** follow RFC 2119.
- All timestamps are **UTC ISO-8601 with milliseconds** (`2026-12-04T10:31:13.000Z`) in JSON and **INTEGER epoch milliseconds** in SQLite.
- All IDs are **prefixed ULIDs** (`task_01JEXAMPLE...`). ULIDs are lexicographically time-sortable; the prefix makes log lines self-describing.
- All JSON persisted to SQLite is **canonical JSON** (RFC 8785 JCS: sorted keys, no insignificant whitespace) so hashes are reproducible.
- Every Zod schema is `.strict()` (unknown keys rejected) unless explicitly marked `passthrough`.
- Every table is declared `STRICT` (verified on the host: `node:sqlite` bundles **SQLite 3.50.4** with **FTS5**, `STRICT` tables, triggers and `BEGIN IMMEDIATE` — probe run 2026-12-04).

---

## 0. Table of Contents

1. [Primitives & Identifiers](#1-primitives--identifiers)
2. [Error Model](#2-error-model)
3. [Task State Machine](#3-task-state-machine)
4. [Tasks, DAG Edges, Leases](#4-tasks-dag-edges-leases)
5. [Append-only Event Log & Checkpoints](#5-append-only-event-log--checkpoints)
6. [Router](#6-router)
7. [Benchmark](#7-benchmark)
8. [Unified Adapter SDK](#8-unified-adapter-sdk)
9. [Forge Verify (8 Gates, 5 Levels)](#9-forge-verify-8-gates-5-levels)
10. [Forge Memory & Handoff Package](#10-forge-memory--handoff-package)
11. [Forge Workspace](#11-forge-workspace)
12. [Forge Budget](#12-forge-budget)
13. [Forge Skills & Workflows](#13-forge-skills--workflows)
14. [Security Primitives (Permissions, Trust Labels, Risk Tiers)](#14-security-primitives)
15. [Forge Studio HTTP + SSE API](#15-forge-studio-http--sse-api)
16. [Forge CLI (18 subcommands)](#16-forge-cli-18-subcommands)
17. [Complete SQLite DDL](#17-complete-sqlite-ddl)
18. [Schema Versioning & Migrations](#18-schema-versioning--migrations)

---

## 1. Primitives & Identifiers

```ts
// packages/contracts/src/primitives.ts
import { z } from 'zod';

const ULID = '[0-9A-HJKMNP-TV-Z]{26}';
export const prefixedId = <P extends string>(prefix: P) =>
  z.string().regex(new RegExp(`^${prefix}_${ULID}$`), `expected ${prefix}_<ULID>`) as unknown as z.ZodType<`${P}_${string}`>;

export const ProjectId     = prefixedId('proj');
export const WorkflowRunId = prefixedId('wfr');
export const TaskId        = prefixedId('task');
export const AttemptId     = prefixedId('att');
export const LeaseId       = prefixedId('lease');
export const EventId       = prefixedId('evt');
export const AgentId       = prefixedId('agent');   // a configured agent profile (adapter + model + settings)
export const WorkerId      = prefixedId('wrk');     // a scheduler worker loop inside one NexaForge process
export const SessionId     = prefixedId('sess');    // an adapter session
export const ArtifactId    = prefixedId('art');
export const VerificationId= prefixedId('ver');
export const MemoryId      = prefixedId('mem');
export const HandoffId     = prefixedId('hof');
export const WorktreeId    = prefixedId('wt');
export const CheckpointId  = prefixedId('ckpt');
export const ApprovalId    = prefixedId('appr');
export const BudgetId      = prefixedId('bud');
export const SkillId       = z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}(@\d+\.\d+\.\d+)?$/); // e.g. "fix-bug@1.0.0"
export const WorkflowTemplateId = z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/);

export const IsoTimestamp = z.string().datetime({ offset: false, precision: 3 });
export const Sha256Hex    = z.string().regex(/^[a-f0-9]{64}$/);
export const SemVer       = z.string().regex(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/);

/** Repo-relative POSIX path. Absolute paths, drive letters, UNC, `..` segments and NUL are rejected at parse time.
 *  Realpath/junction confinement is enforced at runtime by @nexaforge/security (see THREAT_MODEL.md). */
export const RepoRelativePath = z.string().min(1).max(1024)
  .refine(p => !p.includes('\0'), 'NUL byte')
  .refine(p => !/^([a-zA-Z]:|[\\/]{1,2})/.test(p), 'absolute/drive/UNC path')
  .refine(p => !p.split(/[\\/]/).includes('..'), 'parent traversal')
  .transform(p => p.replace(/\\/g, '/'));

/** Glob in repo-relative POSIX form (picomatch syntax). Same rejections as RepoRelativePath. */
export const RepoGlob = z.string().min(1).max(512)
  .refine(p => !/^([a-zA-Z]:|[\\/]{1,2})/.test(p) && !p.split('/').includes('..'), 'glob must be repo-relative');

export const Actor = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('SYSTEM'),    component: z.enum(['scheduler','verifier','router','recovery','budget','workspace','security','cli','studio']) }).strict(),
  z.object({ kind: z.literal('WORKER'),    workerId: WorkerId }).strict(),
  z.object({ kind: z.literal('AGENT'),     agentId: AgentId, sessionId: SessionId.optional() }).strict(),
  z.object({ kind: z.literal('HUMAN'),     userLabel: z.string().min(1).max(128), channel: z.enum(['cli','studio','desktop']) }).strict(),
]);
export type Actor = z.infer<typeof Actor>;

/** Every numeric fact about tokens, cost, time or quality carries a provenance tag. */
export const Provenance = z.enum(['MEASURED', 'ESTIMATED', 'USER_CONFIGURED', 'UNKNOWN']);
```

**ID generation rule:** IDs are minted only by `@nexaforge/contracts#newId(prefix)` using `crypto.getRandomValues` for the random component and a monotonic clock for the timestamp component (monotonic within a process to keep ordering stable under clock skew).

---

## 2. Error Model

Every fallible public API returns `Result<T, NexaError>` (no throwing across package boundaries). Errors are serialisable and carry a stable code.

```ts
// packages/contracts/src/errors.ts
export const ErrorCode = z.enum([
  'E_VALIDATION',            // Zod parse failure at a boundary
  'E_NOT_FOUND',
  'E_ILLEGAL_TRANSITION',    // transition not in §3.2 table, or guard failed
  'E_VERSION_CONFLICT',      // optimistic concurrency: tasks.version mismatch
  'E_LEASE_CONFLICT',        // another worker holds a live lease
  'E_LEASE_EXPIRED',         // caller's lease/fencing token is stale
  'E_DAG_CYCLE',             // edge insertion would create a cycle (details.cyclePath)
  'E_DAG_INVALID',           // dangling dependency, self-edge, cross-run edge
  'E_SCOPE_VIOLATION',       // changed path outside ownership scope (Gate 2)
  'E_PATH_ESCAPE',           // realpath/junction/symlink escapes workspace root
  'E_PERMISSION_DENIED',     // capability not granted (skill/adapter/process)
  'E_APPROVAL_REQUIRED',     // capability is approval-gated; task routed to AWAITING_APPROVAL
  'E_CHECKSUM_MISMATCH',     // skill/workflow manifest SHA-256 mismatch
  'E_BUDGET_EXCEEDED',       // hard cap hit; auto-pause checkpoint written
  'E_TIMEOUT',
  'E_CANCELLED',
  'E_QUOTA_EXHAUSTED',       // provider reported quota/rate exhaustion (never circumvented)
  'E_ADAPTER_UNSUPPORTED',   // capability flagged UNSUPPORTED by the adapter
  'E_ADAPTER_UNAVAILABLE',   // binary not installed / unhealthy / auth missing
  'E_ADAPTER_PROTOCOL',      // malformed adapter output
  'E_PROCESS_CRASHED',       // non-zero exit / signal / orphan detected
  'E_MERGE_CONFLICT',        // workspace integration conflict
  'E_WORKSPACE_DIRTY',       // base checkout has uncommitted changes that would be clobbered
  'E_SECRET_DETECTED',       // secret scanner blocked persistence/egress
  'E_AUTH_REQUIRED',         // Studio API: missing/invalid bearer token
  'E_ORIGIN_REJECTED',       // Studio API: Host/Origin header not allowlisted
  'E_DEADLOCK',              // wait-for graph cycle detected among BLOCKED tasks
  'E_HASH_CHAIN_BROKEN',     // tamper-evident event log prev_hash/hash verification failed
  'E_INTERNAL',
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

export const NexaError = z.object({
  code: ErrorCode,
  message: z.string().max(2000),          // human readable, secret-redacted
  retriable: z.boolean(),                 // drives RETRYING vs FAILED (see §3.4)
  details: z.record(z.unknown()).default({}),
  cause: z.lazy((): z.ZodTypeAny => NexaError).optional(),
}).strict();
export type NexaError = z.infer<typeof NexaError>;

export type Result<T, E = NexaError> = { ok: true; value: T } | { ok: false; error: E };
```

**Retriability table (default; workflow policy may only make it stricter):**

| Code | retriable | Code | retriable |
|---|---|---|---|
| E_PROCESS_CRASHED | ✅ | E_SCOPE_VIOLATION | ❌ |
| E_TIMEOUT | ✅ | E_PATH_ESCAPE | ❌ |
| E_LEASE_EXPIRED (orphan) | ✅ | E_PERMISSION_DENIED | ❌ |
| E_ADAPTER_PROTOCOL | ✅ | E_CHECKSUM_MISMATCH | ❌ |
| E_QUOTA_EXHAUSTED | ✅ (via router fallback, §6.5) | E_SECRET_DETECTED | ❌ |
| E_MERGE_CONFLICT | ❌ → `BLOCKED` | E_BUDGET_EXCEEDED | ❌ → `BLOCKED` |
| E_DAG_CYCLE | ❌ (rejected at plan time) | E_CANCELLED | ❌ |

---

## 3. Task State Machine

### 3.1 States (exactly 13)

```ts
// packages/contracts/src/task-state.ts
export const TaskState = z.enum([
  'CREATED',            // row exists; spec not yet validated / DAG not yet admitted
  'PLANNED',            // spec + acceptance criteria validated; DAG admitted (acyclic); waiting for dependencies
  'QUEUED',             // all dependencies COMPLETED; eligible for scheduling
  'ASSIGNED',           // a worker holds a lease; router chose an agent; pre-flight permission check done
  'RUNNING',            // adapter session started; process alive (heartbeat lease)
  'BLOCKED',            // cannot progress until an external condition clears (upstream failure, budget pause, merge conflict, deadlock, adapter unavailable)
  'RETRYING',           // a retriable failure occurred; waiting out deterministic backoff before re-queue
  'REVIEWING',          // independent reviewer (different agent identity than author) is producing a ReviewReport
  'VERIFYING',          // deterministic Forge Verify pipeline (Gates 1–8) running
  'AWAITING_APPROVAL',  // human decision required (permission grant, completion sign-off, workflow approval node)
  'COMPLETED',          // TERMINAL — Gate 8 = ACCEPT with required VerificationLevel (or approval-node signed)
  'FAILED',             // TERMINAL (for automation) — non-retriable error, REJECT, or attempts exhausted
  'CANCELLED',          // TERMINAL — user/system cancellation; process tree terminated
]);
export type TaskState = z.infer<typeof TaskState>;

export const TERMINAL_STATES = ['COMPLETED', 'FAILED', 'CANCELLED'] as const satisfies readonly TaskState[];
export const LEASED_STATES   = ['ASSIGNED', 'RUNNING', 'REVIEWING', 'VERIFYING'] as const satisfies readonly TaskState[];
```

### 3.2 Legal transitions (exhaustive — anything not listed is `E_ILLEGAL_TRANSITION`)

| # | From | To | Trigger (`TransitionReason`) | Guard (ALL must hold, evaluated inside the same `BEGIN IMMEDIATE` txn) | Allowed actor |
|---|---|---|---|---|---|
| T01 | CREATED | PLANNED | `PLAN_ADMITTED` | spec parses `TaskSpec`; ≥1 acceptance criterion; ≥1 `verification.commands` entry (kind `APPROVAL` exempt: it is completed only by T36 with `HUMAN_APPROVED`); DAG insertion acyclic (§4.3); ownership globs non-empty for write tasks | SYSTEM(scheduler) |
| T02 | CREATED | CANCELLED | `USER_CANCEL` / `PLAN_REJECTED` | — | HUMAN, SYSTEM |
| T03 | PLANNED | QUEUED | `DEPENDENCIES_MET` | every `depends_on` task is `COMPLETED` | SYSTEM(scheduler) |
| T04 | PLANNED | BLOCKED | `UPSTREAM_FAILED` | some dependency is `FAILED` (or `CANCELLED` with `onUpstreamCancel=BLOCK`) | SYSTEM(scheduler) |
| T05 | PLANNED | CANCELLED | `USER_CANCEL` / `UPSTREAM_CANCELLED` | user request, or dependency `CANCELLED` with `onUpstreamCancel=CANCEL` (default) | HUMAN, SYSTEM |
| T06 | QUEUED | ASSIGNED | `LEASE_ACQUIRED` | lease row inserted (§4.4); concurrency/resource caps free (§4.6); router returned an eligible agent; budget pre-check passes; file-ownership locks acquired atomically | WORKER |
| T07 | QUEUED | BLOCKED | `BUDGET_PAUSED` / `NO_ELIGIBLE_AGENT` | budget hard cap reached, or router returned zero eligible candidates | SYSTEM(budget/router) |
| T08 | QUEUED | CANCELLED | `USER_CANCEL` | — | HUMAN, SYSTEM |
| T09 | ASSIGNED | RUNNING | `SESSION_STARTED` | caller holds live lease with current `fencing_token`; adapter `startSession` returned ok; worktree created; process PID + process start-time recorded | WORKER |
| T10 | ASSIGNED | QUEUED | `LEASE_RELEASED` | lease released/expired **before** any process spawn (no attempt consumed) | WORKER, SYSTEM(recovery) |
| T11 | ASSIGNED | AWAITING_APPROVAL | `APPROVAL_REQUIRED` | pre-flight: requested permissions include an approval-gated capability not yet granted (§14), **or** task kind = `APPROVAL` | SYSTEM(security), WORKER |
| T12 | ASSIGNED | RETRYING | `SESSION_START_FAILED` | `startSession` failed with `retriable=true` and `attempt < maxAttempts` | WORKER |
| T13 | ASSIGNED | FAILED | `PREFLIGHT_DENIED` / `SESSION_START_FAILED` | non-retriable error (e.g. `E_PERMISSION_DENIED`, `E_CHECKSUM_MISMATCH`) or attempts exhausted | WORKER, SYSTEM |
| T14 | ASSIGNED | CANCELLED | `USER_CANCEL` | lease released; no process or process tree terminated | HUMAN, SYSTEM |
| T15 | RUNNING | REVIEWING | `EXECUTION_FINISHED` | supervisor observed process exit with code `0` and no kill signal (a non-zero exit/signal is `E_PROCESS_CRASHED` ⇒ T16/T17); stdout/stderr/transcript artifacts + diff collected and hashed; heartbeat lease still owned. An agent's own "success" claim is recorded only as `AGENT_REPORTED_SUCCESS` evidence and never satisfies this guard by itself | WORKER |
| T16 | RUNNING | RETRYING | `PROCESS_CRASHED` / `TIMEOUT` / `LEASE_EXPIRED` / `QUOTA_FALLBACK` | error `retriable=true`; `attempt < maxAttempts`; process tree confirmed dead; workspace rolled back to attempt checkpoint | WORKER, SYSTEM(recovery) |
| T17 | RUNNING | FAILED | `NON_RETRIABLE_ERROR` / `ATTEMPTS_EXHAUSTED` | process tree confirmed dead | WORKER, SYSTEM |
| T18 | RUNNING | BLOCKED | `BUDGET_PAUSED` / `ADAPTER_UNAVAILABLE` | hard budget cap hit mid-run → graceful stop + auto-pause checkpoint; process tree confirmed dead | SYSTEM(budget), WORKER |
| T19 | RUNNING | CANCELLED | `USER_CANCEL` / `UPSTREAM_CANCELLED` | process tree terminated (`taskkill /T /F` on win32, `SIGTERM`→`SIGKILL` process group on POSIX) and confirmed dead | HUMAN, SYSTEM |
| T20 | BLOCKED | QUEUED | `BLOCKER_CLEARED` | blocker resolved (budget raised, conflict resolved, adapter healthy, upstream re-completed); dependencies all `COMPLETED` | HUMAN, SYSTEM |
| T21 | BLOCKED | FAILED | `BLOCKER_UNRESOLVABLE` / `DEADLOCK_DETECTED` | policy `onBlocked=FAIL_AFTER(ms)` elapsed, or wait-for cycle detected (`E_DEADLOCK`) | SYSTEM, HUMAN |
| T22 | BLOCKED | CANCELLED | `USER_CANCEL` / `UPSTREAM_CANCELLED` | — | HUMAN, SYSTEM |
| T23 | RETRYING | QUEUED | `BACKOFF_ELAPSED` | `now >= retry_not_before`; `attempt` incremented by exactly 1; new `idempotency_key` derived (§4.5) | SYSTEM(scheduler) |
| T24 | RETRYING | FAILED | `ATTEMPTS_EXHAUSTED` | `attempt >= maxAttempts` | SYSTEM(scheduler) |
| T25 | RETRYING | CANCELLED | `USER_CANCEL` | — | HUMAN, SYSTEM |
| T26 | REVIEWING | VERIFYING | `REVIEW_SUBMITTED` | `ReviewReport` persisted; reviewer `agentId` ≠ author `agentId` **and** reviewer adapter/model differs from author's unless policy `allowSameModelReview=true` (then G6 can at most PASS with `independence=SAME_MODEL` → level capped at `TESTS_PASSED`) | WORKER |
| T27 | REVIEWING | BLOCKED | `NO_ELIGIBLE_REVIEWER` | router found no eligible independent reviewer | SYSTEM(router) |
| T28 | REVIEWING | CANCELLED | `USER_CANCEL` | reviewer process tree terminated | HUMAN, SYSTEM |
| T29 | VERIFYING | COMPLETED | `VERIFIED_ACCEPT` | **G8 = `ACCEPT`**; computed `verificationLevel ≥ requiredLevel(riskTier)` (§9.4); `requiredLevel ≠ HUMAN_APPROVED`; verification report hash recorded | SYSTEM(verifier) **only** |
| T30 | VERIFYING | AWAITING_APPROVAL | `SIGNOFF_REQUIRED` | G8 = `ACCEPT` and (`requiredLevel(riskTier) = HUMAN_APPROVED` **or** computed level < `requiredLevel` because G6 independence was `SAME_MODEL` — escalation, never silent acceptance) | SYSTEM(verifier) |
| T31 | VERIFYING | RETRYING | `VERIFIED_REWORK` | G8 = `REWORK`; `attempt < maxAttempts`; rework feedback stored in handoff package | SYSTEM(verifier) |
| T32 | VERIFYING | FAILED | `VERIFIED_REJECT` / `ATTEMPTS_EXHAUSTED` | G8 = `REJECT`, or G8 = `REWORK` with attempts exhausted | SYSTEM(verifier) |
| T33 | VERIFYING | BLOCKED | `VERIFICATION_ERROR` / `MERGE_CONFLICT` | a gate returned `ERROR` (infrastructure, e.g. test runner missing) or integration produced `E_MERGE_CONFLICT` | SYSTEM(verifier/workspace) |
| T34 | VERIFYING | CANCELLED | `USER_CANCEL` | gate subprocesses terminated | HUMAN, SYSTEM |
| T35 | AWAITING_APPROVAL | QUEUED | `PERMISSION_GRANTED` | approval `kind=PERMISSION_GRANT`, decision `APPROVE`; grant persisted with scope + expiry | HUMAN **only** |
| T36 | AWAITING_APPROVAL | COMPLETED | `HUMAN_SIGNED_OFF` | (`kind=COMPLETION_SIGNOFF` and latest verification report has G8=`ACCEPT`) **or** (`kind=WORKFLOW_GATE` and task kind = `APPROVAL`); level set to `HUMAN_APPROVED` | HUMAN **only** |
| T37 | AWAITING_APPROVAL | RETRYING | `HUMAN_REQUESTED_REWORK` | `kind=COMPLETION_SIGNOFF`, decision `REWORK`, `attempt < maxAttempts` | HUMAN **only** |
| T38 | AWAITING_APPROVAL | FAILED | `HUMAN_DENIED` / `APPROVAL_EXPIRED` | decision `DENY`, or `approval.expiresAt` passed (default 72h) | HUMAN, SYSTEM |
| T39 | AWAITING_APPROVAL | CANCELLED | `USER_CANCEL` | — | HUMAN, SYSTEM |
| T40 | FAILED | QUEUED | `HUMAN_REQUEUE` | explicit `nexaforge resume --requeue <taskId>`; resets `attempt` to 0, increments `manual_requeue_count`; dependents in `BLOCKED(UPSTREAM_FAILED)` stay blocked until this task completes | HUMAN **only** |

Absorbing states: **`COMPLETED`** and **`CANCELLED`** have no outgoing transitions. **`FAILED`** has no automatic outgoing transition; only T40 by a `HUMAN` actor.

```ts
export const TransitionReason = z.enum([
  'PLAN_ADMITTED','PLAN_REJECTED','USER_CANCEL','UPSTREAM_CANCELLED','UPSTREAM_FAILED','DEPENDENCIES_MET',
  'LEASE_ACQUIRED','LEASE_RELEASED','LEASE_EXPIRED','BUDGET_PAUSED','NO_ELIGIBLE_AGENT','NO_ELIGIBLE_REVIEWER',
  'SESSION_STARTED','SESSION_START_FAILED','APPROVAL_REQUIRED','PREFLIGHT_DENIED','EXECUTION_FINISHED',
  'PROCESS_CRASHED','TIMEOUT','QUOTA_FALLBACK','NON_RETRIABLE_ERROR','ATTEMPTS_EXHAUSTED','ADAPTER_UNAVAILABLE',
  'BLOCKER_CLEARED','BLOCKER_UNRESOLVABLE','DEADLOCK_DETECTED','BACKOFF_ELAPSED','REVIEW_SUBMITTED',
  'VERIFIED_ACCEPT','SIGNOFF_REQUIRED','VERIFIED_REWORK','VERIFIED_REJECT','VERIFICATION_ERROR','MERGE_CONFLICT',
  'PERMISSION_GRANTED','HUMAN_SIGNED_OFF','HUMAN_REQUESTED_REWORK','HUMAN_DENIED','APPROVAL_EXPIRED','HUMAN_REQUEUE',
]);

export const TRANSITIONS: Readonly<Record<TaskState, readonly TaskState[]>> = {
  CREATED:           ['PLANNED', 'CANCELLED'],
  PLANNED:           ['QUEUED', 'BLOCKED', 'CANCELLED'],
  QUEUED:            ['ASSIGNED', 'BLOCKED', 'CANCELLED'],
  ASSIGNED:          ['RUNNING', 'QUEUED', 'AWAITING_APPROVAL', 'RETRYING', 'FAILED', 'CANCELLED'],
  RUNNING:           ['REVIEWING', 'RETRYING', 'FAILED', 'BLOCKED', 'CANCELLED'],
  BLOCKED:           ['QUEUED', 'FAILED', 'CANCELLED'],
  RETRYING:          ['QUEUED', 'FAILED', 'CANCELLED'],
  REVIEWING:         ['VERIFYING', 'BLOCKED', 'CANCELLED'],
  VERIFYING:         ['COMPLETED', 'AWAITING_APPROVAL', 'RETRYING', 'FAILED', 'BLOCKED', 'CANCELLED'],
  AWAITING_APPROVAL: ['QUEUED', 'COMPLETED', 'RETRYING', 'FAILED', 'CANCELLED'],
  COMPLETED:         [],
  FAILED:            ['QUEUED'],          // T40, HUMAN actor only
  CANCELLED:         [],
} as const;
// Invariant checked by a contract test: Σ |TRANSITIONS[s]| === 40 === rows in §3.2.
```

```mermaid
stateDiagram-v2
    [*] --> CREATED
    CREATED --> PLANNED: PLAN_ADMITTED
    PLANNED --> QUEUED: DEPENDENCIES_MET
    PLANNED --> BLOCKED: UPSTREAM_FAILED
    QUEUED --> ASSIGNED: LEASE_ACQUIRED
    QUEUED --> BLOCKED: BUDGET_PAUSED
    ASSIGNED --> RUNNING: SESSION_STARTED
    ASSIGNED --> QUEUED: LEASE_RELEASED
    ASSIGNED --> AWAITING_APPROVAL: APPROVAL_REQUIRED
    ASSIGNED --> RETRYING: SESSION_START_FAILED
    ASSIGNED --> FAILED: PREFLIGHT_DENIED
    RUNNING --> REVIEWING: EXECUTION_FINISHED
    RUNNING --> RETRYING: CRASH or TIMEOUT
    RUNNING --> FAILED: NON_RETRIABLE
    RUNNING --> BLOCKED: BUDGET_PAUSED
    REVIEWING --> VERIFYING: REVIEW_SUBMITTED
    REVIEWING --> BLOCKED: NO_ELIGIBLE_REVIEWER
    VERIFYING --> COMPLETED: G8 ACCEPT
    VERIFYING --> AWAITING_APPROVAL: SIGNOFF_REQUIRED
    VERIFYING --> RETRYING: G8 REWORK
    VERIFYING --> FAILED: G8 REJECT
    VERIFYING --> BLOCKED: GATE ERROR
    AWAITING_APPROVAL --> QUEUED: PERMISSION_GRANTED
    AWAITING_APPROVAL --> COMPLETED: HUMAN_SIGNED_OFF
    AWAITING_APPROVAL --> RETRYING: HUMAN_REQUESTED_REWORK
    AWAITING_APPROVAL --> FAILED: HUMAN_DENIED
    BLOCKED --> QUEUED: BLOCKER_CLEARED
    BLOCKED --> FAILED: UNRESOLVABLE or DEADLOCK
    RETRYING --> QUEUED: BACKOFF_ELAPSED
    RETRYING --> FAILED: ATTEMPTS_EXHAUSTED
    FAILED --> QUEUED: HUMAN_REQUEUE
    COMPLETED --> [*]
    CANCELLED --> [*]
    note right of CANCELLED: reachable from every non-terminal state (T02 T05 T08 T14 T19 T22 T25 T28 T34 T39)
```

### 3.3 Transition execution protocol (the only way state changes)

`@nexaforge/core#transition(cmd: TransitionCommand)` is the **sole writer** of `tasks.state`. It executes, in ONE `BEGIN IMMEDIATE` transaction:

1. `SELECT state, version, lease_id FROM tasks WHERE id = ?`.
2. Reject with `E_ILLEGAL_TRANSITION` unless `cmd.to ∈ TRANSITIONS[state]` and the §3.2 guard for that row holds and `cmd.actor.kind` is allowed.
3. For transitions out of a `LEASED_STATES` state by a `WORKER`: verify `leases.fencing_token = cmd.fencingToken` and `leases.expires_at > now`; else `E_LEASE_EXPIRED`.
4. `UPDATE tasks SET state = :to, version = version + 1, updated_at = :now, ... WHERE id = :id AND version = :expectedVersion AND state = :from` → if `changes() = 0` ⇒ `ROLLBACK`, `E_VERSION_CONFLICT`.
5. `INSERT INTO events (...)` the `task.transitioned` event (hash-chained, §5).
6. Side-table writes for the row (lease insert/delete, attempt row, approval row, checkpoint row).
7. `COMMIT`. Only after commit are in-process subscribers (event bus, SSE) notified (transactional outbox: subscribers read from `events` by `seq`, never from in-memory state).

```ts
export const TransitionCommand = z.object({
  taskId: TaskId,
  from: TaskState,                 // caller's belief; mismatch ⇒ E_VERSION_CONFLICT
  to: TaskState,
  expectedVersion: z.number().int().nonnegative(),
  reason: TransitionReason,
  actor: Actor,
  fencingToken: z.number().int().positive().optional(),   // required when leaving a LEASED state as WORKER
  error: NexaError.optional(),                            // required for →RETRYING/→FAILED/→BLOCKED
  evidenceRefs: z.array(ArtifactId).default([]),
  idempotencyKey: z.string().max(128).optional(),          // duplicate command with same key ⇒ returns original result, no new event
}).strict();
```

### 3.4 Retry, timeout, cancellation semantics

- **maxAttempts** default `3` (`TaskSpec.retry.maxAttempts`, range 1–10). `attempt` starts at `1` on first `ASSIGNED`.
- **Backoff** (deterministic, no LLM, reproducible): `delayMs = min(capMs, baseMs × 2^(attempt−1)) + jitter`, `baseMs=2000`, `capMs=300000`, `jitter = (uint32(sha256(taskId‖attempt)[0..4]) mod 1000)` ms. `retry_not_before = now + delayMs`.
- **Timeout:** `TaskSpec.timeoutMs` (default 30 min, max 6 h). On expiry: graceful stop (`adapter.cancelExecution(graceful=true)` / `taskkill /T` without `/F` on win32, `SIGTERM` to process group on POSIX), wait `graceMs` (default 10 s), then hard kill (`taskkill /PID <pid> /T /F` after verifying PID start-time matches the recorded value, `SIGKILL` on POSIX). Error `E_TIMEOUT retriable=true` → T16.
- **Cancellation:** `cancel(taskId, cascade=true)`: marks `cancel_requested_at` (idempotent), terminates process tree as above, transitions to `CANCELLED`, then applies `onUpstreamCancel` (default `CANCEL`) to all transitive dependents in topological order. Cancellation of a `COMPLETED`/`CANCELLED`/`FAILED` task is a no-op returning `ok` with `alreadyTerminal=true`.
- **Idempotent retry:** each attempt gets `idempotency_key = sha256(taskId ‖ attempt ‖ inputHash)` where `inputHash = sha256(canonicalJson(TaskSpec) ‖ baseCommitSha)`. The `attempts` table has `UNIQUE(task_id, attempt)` and `UNIQUE(idempotency_key)`; a duplicate dispatch is rejected by the database, not by in-memory checks. Before re-execution, the workspace is reset to the attempt's checkpoint commit, so a retry never builds on a partially-applied previous attempt.

---

## 4. Tasks, DAG Edges, Leases

### 4.1 TaskSpec (input) and Task (persisted)

```ts
// packages/contracts/src/task.ts
export const TaskKind = z.enum([
  'ANALYSIS',        // read-only; output = report artifact
  'CODE_CHANGE',     // writes files inside ownership scope
  'TEST_AUTHORING',
  'DOCUMENTATION',
  'REVIEW',          // independent review of another task's diff (read-only)
  'APPROVAL',        // human-only workflow node
]);

export const AcceptanceCriterion = z.discriminatedUnion('type', [
  z.object({ id: z.string().regex(/^AC-\d{1,3}$/), type: z.literal('COMMAND'),
             description: z.string().max(500), command: z.lazy(() => CommandSpec), expectExitCode: z.number().int().default(0) }).strict(),
  z.object({ id: z.string().regex(/^AC-\d{1,3}$/), type: z.literal('FILE_EXISTS'),
             description: z.string().max(500), path: RepoRelativePath }).strict(),
  z.object({ id: z.string().regex(/^AC-\d{1,3}$/), type: z.literal('FILE_CONTAINS'),
             description: z.string().max(500), path: RepoRelativePath, pattern: z.string().max(500), isRegex: z.boolean().default(false) }).strict(),
  z.object({ id: z.string().regex(/^AC-\d{1,3}$/), type: z.literal('ARTIFACT_SCHEMA'),
             description: z.string().max(500), artifactKind: z.string(), jsonSchemaRef: z.string() }).strict(),
  z.object({ id: z.string().regex(/^AC-\d{1,3}$/), type: z.literal('REVIEWER_CHECK'),   // judged in G6, never alone sufficient
             description: z.string().max(500) }).strict(),
]);
// Rule: every task MUST have ≥1 non-REVIEWER_CHECK criterion (deterministic evidence). Enforced by T01 guard.

/** Argument vector — never a shell string (see THREAT_MODEL.md, command injection). */
export const CommandSpec = z.object({
  bin: z.string().min(1).max(260),            // resolved against allowlist; on win32 `.cmd` shims are launched via the security package's safe wrapper, never `shell: true`
  args: z.array(z.string().max(8192)).max(256).default([]),
  cwd: RepoRelativePath.default('.'),
  env: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/), z.string()).default({}),  // merged onto the allowlisted env, never the full parent env
  timeoutMs: z.number().int().positive().max(6 * 3600_000).default(600_000),
}).strict();

export const TaskSpec = z.object({
  title: z.string().min(3).max(200),
  goal: z.string().min(1).max(20_000),               // UNTRUSTED_REPO-derived text is allowed here but tagged (§14)
  kind: TaskKind,
  priority: z.number().int().min(0).max(100).default(50),
  riskTier: z.lazy(() => RiskTier).default('MEDIUM'),
  category: z.lazy(() => BenchmarkCategory),         // used by router (§6) and benchmark (§7)
  dependsOn: z.array(z.string()).default([]),        // local keys within the same plan, resolved to TaskIds at admission
  key: z.string().regex(/^[a-z0-9][a-z0-9-_]{0,63}$/),   // stable plan-local key (DAG node name)
  ownership: z.object({
    write: z.array(RepoGlob).default([]),            // files this task MAY modify (Gate 2)
    read:  z.array(RepoGlob).default(['**']),
  }).strict(),
  acceptanceCriteria: z.array(AcceptanceCriterion).min(1).max(50),
  verification: z.object({
    commands: z.array(CommandSpec).min(1).max(20),   // Gate 3 test runner commands (always ≥1)
    regressionCommands: z.array(CommandSpec).max(20).default([]),  // Gate 4 (defaults to `commands` run on base vs head)
    // Independent review (REVIEWING / G6) is ALWAYS required except for kind REVIEW (the task is itself the independent review)
    // and kind APPROVAL (human node). There is deliberately no `reviewRequired: false` switch.
    allowSameModelReview: z.boolean().default(false),
  }).strict(),
  routing: z.object({
    policy: z.lazy(() => RoutingPolicyName).default('BALANCED'),
    customPolicyId: z.string().optional(),
    pinnedAgentId: AgentId.optional(),               // still subject to eligibility filters
    excludedAgentIds: z.array(AgentId).default([]),
  }).strict().default({}),
  permissions: z.array(z.lazy(() => Permission)).default(['fs:read']),
  retry: z.object({ maxAttempts: z.number().int().min(1).max(10).default(3) }).strict().default({}),
  timeoutMs: z.number().int().positive().max(6 * 3600_000).default(1_800_000),
  resources: z.object({ cpuSlots: z.number().int().min(1).max(64).default(1), memoryMb: z.number().int().min(64).max(262_144).default(1024) }).strict().default({}),
  onUpstreamCancel: z.enum(['CANCEL', 'BLOCK']).default('CANCEL'),
  onBlocked: z.union([z.literal('WAIT'), z.object({ failAfterMs: z.number().int().positive() }).strict()]).default('WAIT'),
  skillId: SkillId.optional(),
}).strict();
export type TaskSpec = z.infer<typeof TaskSpec>;

export const Task = z.object({
  id: TaskId,
  projectId: ProjectId,
  workflowRunId: WorkflowRunId,
  key: z.string(),
  spec: TaskSpec,
  specHash: Sha256Hex,
  state: TaskState,
  version: z.number().int().nonnegative(),
  attempt: z.number().int().nonnegative(),
  manualRequeueCount: z.number().int().nonnegative(),
  assignedAgentId: AgentId.nullable(),
  leaseId: LeaseId.nullable(),
  verificationLevel: z.lazy(() => VerificationLevel).nullable(),
  blockedReason: TransitionReason.nullable(),
  lastError: NexaError.nullable(),
  retryNotBefore: IsoTimestamp.nullable(),
  cancelRequestedAt: IsoTimestamp.nullable(),
  createdSeq: z.number().int().positive(),          // monotonic tie-breaker for deterministic ordering
  createdAt: IsoTimestamp,
  updatedAt: IsoTimestamp,
}).strict();
export type Task = z.infer<typeof Task>;
```

### 4.2 DAG edges

```ts
export const DagEdge = z.object({
  workflowRunId: WorkflowRunId,
  fromTaskId: TaskId,      // upstream (prerequisite)
  toTaskId: TaskId,        // downstream (dependent)
  kind: z.enum(['HARD', 'CONDITIONAL']).default('HARD'),
  condition: z.object({    // CONDITIONAL: downstream runs only if predicate over upstream's verification report holds; else downstream → CANCELLED(UPSTREAM_CANCELLED) with reason 'CONDITION_FALSE'
    on: z.enum(['UPSTREAM_COMPLETED', 'ARTIFACT_FIELD_EQUALS']),
    artifactKind: z.string().optional(), jsonPointer: z.string().optional(), equals: z.union([z.string(), z.number(), z.boolean()]).optional(),
  }).strict().optional(),
}).strict();
```

### 4.3 DAG admission & cycle rejection (deterministic)

- Admission runs **before** any `CREATED → PLANNED` transition for the plan, as one transaction.
- Validations, in order: (1) every `dependsOn` key resolves within the same plan (`E_DAG_INVALID`), (2) no self-edge, (3) no edge crosses `workflowRunId`, (4) **Kahn's algorithm** over the union of existing + new edges; if the processed-node count < node count, extract one cycle by DFS from any unprocessed node and return `E_DAG_CYCLE { details: { cyclePath: ['a','b','c','a'] } }`. Nothing is written on rejection.
- **Critical-path length** `cpl(node)` = longest path (in node count) to any sink; computed at admission and stored in `tasks.critical_path_len` for scheduling order.

### 4.4 Leases (claim, heartbeat, fencing)

```ts
export const Lease = z.object({
  id: LeaseId,
  taskId: TaskId,
  workerId: WorkerId,
  processId: z.number().int(),          // OS PID of the NexaForge process owning the worker
  processStartedAt: IsoTimestamp,       // guards against PID reuse
  fencingToken: z.number().int().positive(),   // strictly increasing per task (tasks.fencing_seq)
  acquiredAt: IsoTimestamp,
  heartbeatAt: IsoTimestamp,
  expiresAt: IsoTimestamp,              // heartbeatAt + ttlMs
  ttlMs: z.number().int().min(5_000).max(300_000).default(30_000),
}).strict();
```

**Claim algorithm (race-safe, verified by TEST_STRATEGY concurrency case 3):**

```sql
BEGIN IMMEDIATE;                                     -- takes the RESERVED lock: only one writer at a time
-- 1. candidate must still be QUEUED at the version the worker read
UPDATE tasks
   SET state='ASSIGNED', version=version+1, fencing_seq=fencing_seq+1,
       assigned_agent_id=:agentId, attempt=CASE WHEN attempt=0 THEN 1 ELSE attempt END, updated_at=:now
 WHERE id=:taskId AND state='QUEUED' AND version=:expectedVersion;
-- changes()=0 ⇒ ROLLBACK; return E_VERSION_CONFLICT (another worker won)
INSERT INTO leases(id, task_id, worker_id, process_id, process_started_at, fencing_token, acquired_at, heartbeat_at, expires_at, ttl_ms)
SELECT :leaseId, id, :workerId, :pid, :pstart, fencing_seq, :now, :now, :now + :ttl, :ttl FROM tasks WHERE id=:taskId;
-- leases.task_id is PRIMARY KEY ⇒ a second live lease is impossible (E_LEASE_CONFLICT)
UPDATE tasks SET lease_id=:leaseId WHERE id=:taskId;
INSERT INTO events(...);                              -- task.transitioned QUEUED→ASSIGNED + lease.acquired
COMMIT;
```

- **Heartbeat:** every `ttlMs/3` (default 10 s): `UPDATE leases SET heartbeat_at=:now, expires_at=:now+ttl_ms WHERE task_id=:t AND fencing_token=:f` — `changes()=0` means the lease was lost; the worker MUST immediately stop the adapter and abandon all writes.
- **Fencing:** every side-effecting write by a worker (artifact insert, transition, workspace commit) includes `fencing_token`; stale tokens are rejected (`E_LEASE_EXPIRED`).
- **Expiry handling (recovery sweeper, every 5 s and at startup):** for each lease with `expires_at < now`: verify owning process is dead or not the recorded one (PID + start time); terminate any orphan agent process tree recorded in `attempts.agent_pid`; then `ASSIGNED → QUEUED (T10)`, `RUNNING → RETRYING|FAILED (T16/T17, E_LEASE_EXPIRED)`, `REVIEWING`/`VERIFYING` → **re-lease in place** (no state change; event `lease.reclaimed`) because review/verification are idempotent re-runnable steps.

### 4.5 Attempts

```ts
export const Attempt = z.object({
  id: AttemptId, taskId: TaskId, attempt: z.number().int().positive(),
  idempotencyKey: Sha256Hex, agentId: AgentId, sessionId: SessionId.nullable(),
  worktreeId: WorktreeId.nullable(), baseCommit: z.string().regex(/^[a-f0-9]{40}$/),
  checkpointCommit: z.string().regex(/^[a-f0-9]{40}$/).nullable(),
  agentPid: z.number().int().nullable(), agentPidStartedAt: IsoTimestamp.nullable(),
  exitCode: z.number().int().nullable(), exitSignal: z.string().nullable(),
  startedAt: IsoTimestamp.nullable(), endedAt: IsoTimestamp.nullable(),
  outcome: z.enum(['IN_PROGRESS','EXITED','CRASHED','TIMED_OUT','CANCELLED','LEASE_LOST']),
}).strict();
```

### 4.6 Deterministic scheduler (non-LLM)

The scheduler is a pure function over a database snapshot plus a side-effecting dispatcher:

```ts
export interface SchedulerSnapshot {
  readonly now: number;
  readonly queued: readonly Task[];               // state = QUEUED, retryNotBefore <= now
  readonly running: readonly { taskId: string; agentId: string; provider: string; cpuSlots: number; memoryMb: number; writeGlobs: readonly string[] }[];
  readonly caps: ConcurrencyCaps;
}
export const ConcurrencyCaps = z.object({
  maxConcurrentTasks: z.number().int().min(1).max(64).default(4),
  maxPerAgent: z.record(z.number().int().min(1)).default({}),       // agentId → cap (default 1 for CLI agents)
  maxPerProvider: z.record(z.number().int().min(1)).default({}),    // provider → cap
  cpuSlots: z.number().int().min(1).default(4),                     // default = max(1, os.availableParallelism() - 1)
  memoryMb: z.number().int().min(256).default(8192),
}).strict();
/** Pure: same snapshot ⇒ same plan. No randomness, no wall clock other than snapshot.now, no LLM. */
export type PlanDispatch = (s: SchedulerSnapshot) => readonly { taskId: string }[];
```

- **Priority order:** `ORDER BY priority DESC, critical_path_len DESC, created_seq ASC, id ASC` (total order ⇒ determinism).
- **Admission per candidate (greedy, in order):** global cap → per-agent cap → per-provider cap → cpu/memory tokens → **write-ownership disjointness**: candidate's `ownership.write` globs must not overlap any running task's globs (overlap = some path in the repo index matches both, or glob-intersection test is inconclusive ⇒ treated as overlap). Skipped candidates stay `QUEUED` (no starvation: a task skipped ≥ `agingTicks`=30 consecutive ticks gets `effectivePriority += 1` per further tick, capped at 100, recorded as an event).
- **Deadlock freedom:** workers acquire all ownership locks **atomically in one transaction** (no hold-and-wait); a wait-for graph over `BLOCKED` tasks is checked each tick and any cycle ⇒ `E_DEADLOCK` → T21 for the lowest-priority task in the cycle (deterministic victim: lowest priority, then newest `created_seq`).
- **Tick:** every 500 ms or on `task.transitioned` event (debounced 50 ms).

---

## 5. Append-only Event Log & Checkpoints

### 5.1 Event envelope

```ts
// packages/contracts/src/events.ts
export const EventType = z.enum([
  // run / plan
  'RUN_CREATED', 'GOAL_ANALYZED', 'PLAN_ADMITTED', 'PLAN_REJECTED', 'RUN_COMPLETED', 'RUN_FAILED', 'RUN_CANCELLED',
  // task lifecycle (TASK_TRANSITIONED is emitted for EVERY state change; the others are semantic companions in the same txn)
  'TASK_CREATED', 'TASK_TRANSITIONED', 'CANCEL_REQUESTED', 'TASK_CANCELLED', 'RETRY_SCHEDULED', 'PRIORITY_AGED', 'DEADLOCK_DETECTED',
  // leases & recovery
  'LEASE_ACQUIRED', 'LEASE_RELEASED', 'LEASE_EXPIRED', 'LEASE_RECLAIMED', 'RECOVERY_STARTED', 'RECOVERED_ORPHAN', 'RECOVERY_COMPLETED',
  // routing & execution
  'ROUTING_DECIDED', 'ROUTER_FALLBACK', 'SESSION_STARTED', 'AGENT_EXITED', 'AGENT_CRASHED', 'TIMEOUT_FIRED', 'PROCESS_TREE_KILLED',
  'ARTIFACT_COLLECTED', 'USAGE_RECORDED',
  // review & verification
  'REVIEW_SUBMITTED', 'GATE_STARTED', 'GATE_PASSED', 'GATE_FAILED', 'GATE_ERROR', 'GATE_NOT_APPLICABLE', 'VERIFICATION_DECIDED',
  // security & approvals
  'SCOPE_VIOLATION', 'PATH_ESCAPE_BLOCKED', 'PERMISSION_DENIED', 'APPROVAL_REQUESTED', 'APPROVAL_DECIDED', 'SECRET_REDACTED',
  // workspace
  'WORKTREE_CREATED', 'WORKTREE_CHECKPOINTED', 'WORKTREE_ROLLED_BACK', 'WORKTREE_DISCARDED', 'MERGE_CONFLICT_DETECTED', 'CHANGES_LANDED',
  // budget, memory, skills, checkpoints
  'BUDGET_THRESHOLD_REACHED', 'BUDGET_PAUSED', 'MEMORY_WRITTEN', 'MEMORY_DELETED', 'HANDOFF_CREATED',
  'SKILL_INSTALLED', 'SKILL_REJECTED', 'CHECKPOINT_WRITTEN',
]);

export const EventRecord = z.object({
  seq: z.number().int().positive(),            // global monotonic, AUTOINCREMENT — the ordering authority
  id: EventId,
  type: EventType,
  schemaVersion: z.literal(1),
  occurredAt: IsoTimestamp,
  projectId: ProjectId,
  workflowRunId: WorkflowRunId.nullable(),
  taskId: TaskId.nullable(),
  actor: Actor,
  payload: z.record(z.unknown()),              // type-specific, validated by EventPayloads[type]; secret-redacted BEFORE insert
  trust: z.lazy(() => TrustLabel),             // provenance of any free text inside payload
  prevHash: Sha256Hex,                         // hash of seq-1 (genesis = 64 × '0')
  hash: Sha256Hex,                             // sha256(prevHash ‖ canonicalJson(envelope without hash))
}).strict();
```

Key payload schemas (others follow the same pattern and live in `packages/contracts/src/event-payloads.ts`):

```ts
export const EventPayloads = {
  TASK_TRANSITIONED: z.object({ from: TaskState, to: TaskState, reason: TransitionReason, versionAfter: z.number().int(), attempt: z.number().int(), error: NexaError.optional(), fencingToken: z.number().int().optional() }).strict(),
  RETRY_SCHEDULED:   z.object({ attempt: z.number().int(), retryNotBefore: IsoTimestamp, backoffMs: z.number().int(), causeCode: ErrorCode }).strict(),
  RECOVERED_ORPHAN:  z.object({ leaseId: LeaseId, staleWorkerId: WorkerId, killedPids: z.array(z.number().int()), fromState: TaskState, toState: TaskState }).strict(),
  AGENT_CRASHED:     z.object({ attemptId: AttemptId, exitCode: z.number().int().nullable(), signal: z.string().nullable(), stderrTailRef: ArtifactId.nullable() }).strict(),
  PROCESS_TREE_KILLED: z.object({ rootPid: z.number().int(), killedPids: z.array(z.number().int()), method: z.enum(['TASKKILL_TREE','TASKKILL_TREE_FORCE','SIGTERM_PGID','SIGKILL_PGID']), reason: z.enum(['TIMEOUT','CANCEL','ORPHAN','BUDGET']) }).strict(),
  GATE_FAILED:       z.object({ verificationId: VerificationId, gate: z.lazy(() => GateId), summary: z.string().max(2000), evidenceRefs: z.array(ArtifactId) }).strict(),
  SCOPE_VIOLATION:   z.object({ attemptId: AttemptId, offendingPaths: z.array(z.object({ path: RepoRelativePath, blobSha: z.string() }).strict()), allowedGlobs: z.array(RepoGlob) }).strict(),
  PERMISSION_DENIED: z.object({ subject: z.enum(['TASK','SKILL','ADAPTER','PROCESS']), subjectId: z.string(), permission: z.lazy(() => Permission), decision: z.enum(['DENIED','APPROVAL_REQUIRED']) }).strict(),
  ROUTING_DECIDED:   z.object({ decision: z.lazy(() => RoutingDecision) }).strict(),
  ROUTER_FALLBACK:   z.object({ fromAgentId: AgentId, toAgentId: AgentId.nullable(), causeCode: ErrorCode, handoffId: HandoffId, retryAfterMs: z.number().int().nullable() }).strict(),
  TASK_CANCELLED:    z.object({ requestedBy: Actor, cascade: z.boolean(), dependentsAffected: z.array(z.object({ taskId: TaskId, toState: z.enum(['CANCELLED','BLOCKED']) }).strict()) }).strict(),
} as const;
```

### 5.2 Append-only & tamper evidence

- `events` rows are protected by `BEFORE UPDATE` and `BEFORE DELETE` triggers that `RAISE(ABORT, 'events are append-only')` (verified working on the host's SQLite 3.50.4).
- The hash chain makes out-of-band edits (e.g., editing the DB file with another tool) detectable: `nexaforge verify --audit <bundle|db>` recomputes every hash and reports the first broken `seq` (exit code `1`).
- **Retention**: events are never deleted by NexaForge. `nexaforge memory delete` and data-subject deletion operate on memory/artifact tables and append a `MEMORY_DELETED` tombstone event (the payload contains IDs and hashes only, never the deleted content).
- Large outputs (stdout/stderr, diffs, reports) are **artifacts** referenced by `ArtifactId`, never inlined in events.

### 5.3 Checkpoints & crash recovery

```ts
export const Checkpoint = z.object({
  id: CheckpointId,
  projectId: ProjectId,
  workflowRunId: WorkflowRunId.nullable(),
  kind: z.enum(['PERIODIC', 'RUN_BOUNDARY', 'BUDGET_PAUSE', 'MANUAL', 'PRE_LANDING']),
  lastEventSeq: z.number().int().nonnegative(),
  lastEventHash: Sha256Hex,
  tasksDigest: Sha256Hex,          // sha256 over canonical rows (id,state,version,attempt) ORDER BY id
  snapshot: z.object({ tasks: z.array(z.object({ id: TaskId, state: TaskState, version: z.number().int(), attempt: z.number().int() }).strict()) }).strict(),
  createdAt: IsoTimestamp,
}).strict();
```

- Written every **200 events**, at every run boundary, before landing, and on budget auto-pause. The human-readable mirror for project-level state is `.nexaforge/CHECKPOINT.md` (regenerated, not hand-edited, once Core exists).
- **Startup recovery algorithm** (`@nexaforge/core#recover()`), runs before the scheduler accepts work:
  1. `PRAGMA integrity_check` (quick) and WAL checkpoint; failure ⇒ refuse to start, print restore instructions.
  2. Verify hash chain from the latest checkpoint's `lastEventSeq` to head; recompute `tasksDigest` by replaying `TASK_TRANSITIONED` events after the checkpoint onto the snapshot and compare with the live `tasks` table. Mismatch ⇒ `RECOVERY_STARTED{mode:'REPAIR'}` and the event log wins (tasks table is a projection).
  3. Sweep leases (§4.4 expiry handling) treating **all** leases owned by a dead process as expired immediately; kill orphan agent trees by recorded PID + start-time; emit `RECOVERED_ORPHAN` per task.
  4. `COMPLETED` tasks are never re-dispatched (guaranteed: no transition leaves `COMPLETED`).
  5. Emit `RECOVERY_COMPLETED{ recoveredTasks, killedPids, durationMs }`; start scheduler.

---

## 6. Router

### 6.1 Agent profiles

```ts
// packages/contracts/src/router.ts
export const AgentProfile = z.object({
  id: AgentId,
  displayName: z.string().max(80),
  adapterId: z.lazy(() => AdapterId),
  provider: z.string().max(64),                  // e.g. 'openai', 'google', 'anthropic', 'local-ollama'
  model: z.string().max(128).nullable(),         // null ⇒ adapter default
  roles: z.array(z.enum(['AUTHOR', 'REVIEWER', 'ANALYST'])).min(1),
  enabled: z.boolean().default(true),
  maxConcurrent: z.number().int().min(1).max(16).default(1),
  costModel: z.object({                          // used only to ESTIMATE; real usage comes from adapter.getUsage()
    inputUsdPerMTok: z.number().nonnegative().nullable(),
    outputUsdPerMTok: z.number().nonnegative().nullable(),
    flatUsdPerTask: z.number().nonnegative().nullable(),
    provenance: Provenance,                      // USER_CONFIGURED unless an adapter MEASURES it
  }).strict(),
  settings: z.record(z.unknown()).default({}),   // validated by adapter.validateConfig()
}).strict();
```

### 6.2 Policies

```ts
export const RoutingPolicyName = z.enum(['QUALITY_FIRST', 'COST_FIRST', 'BALANCED', 'CUSTOM']);

export const ScoreComponent = z.enum(['quality', 'reliability', 'cost', 'latency', 'capabilityFit', 'loadHeadroom']);

export const RoutingPolicy = z.object({
  name: RoutingPolicyName,
  customId: z.string().regex(/^[a-z0-9-]{1,64}$/).optional(),   // required when name = CUSTOM
  weights: z.record(ScoreComponent, z.number().min(0).max(1)),  // MUST sum to 1.0 ± 1e-9
  hardRules: z.array(z.discriminatedUnion('rule', [
    z.object({ rule: z.literal('REQUIRE_CAPABILITY'), capability: z.lazy(() => CapabilityName) }).strict(),
    z.object({ rule: z.literal('MAX_ESTIMATED_COST_USD'), value: z.number().positive() }).strict(),
    z.object({ rule: z.literal('ALLOW_PROVIDERS'), providers: z.array(z.string()).min(1) }).strict(),
    z.object({ rule: z.literal('DENY_PROVIDERS'), providers: z.array(z.string()).min(1) }).strict(),
    z.object({ rule: z.literal('LOCAL_ONLY') }).strict(),     // only adapters with networkEgress = 'NONE'
    z.object({ rule: z.literal('MIN_BENCHMARK_SAMPLES'), category: z.lazy(() => BenchmarkCategory), n: z.number().int().min(1) }).strict(),
  ])).default([]),
}).strict().refine(p => Math.abs(Object.values(p.weights).reduce((a, b) => a + b, 0) - 1) < 1e-9, 'weights must sum to 1');

export const BUILTIN_POLICIES = {
  QUALITY_FIRST: { quality: 0.55, reliability: 0.20, capabilityFit: 0.15, latency: 0.05, cost: 0.05, loadHeadroom: 0.00 },
  COST_FIRST:    { cost: 0.50, capabilityFit: 0.20, reliability: 0.15, quality: 0.10, latency: 0.05, loadHeadroom: 0.00 },
  BALANCED:      { quality: 0.30, cost: 0.25, reliability: 0.20, capabilityFit: 0.15, latency: 0.05, loadHeadroom: 0.05 },
} as const;
```

### 6.3 Scoring (deterministic, explainable)

1. **Eligibility filter** (hard, ordered; first failing reason recorded): `DISABLED` → `NOT_INSTALLED` (adapter `discover`) → `UNHEALTHY` (`getHealthStatus`) → `MISSING_ROLE` → `MISSING_CAPABILITY` (required capability flagged `UNSUPPORTED`) → `POLICY_RULE` (hard rule) → `QUOTA_EXHAUSTED` (cool-down active, see §6.5) → `BUDGET_EXCEEDED` (estimated cost > remaining hard cap) → `EXCLUDED` (task excluded / same identity as author for REVIEWER role) → `AT_CAPACITY`.
2. **Component scores** ∈ [0,1], each with its own provenance:
   - `quality` = benchmark success rate for the task's category **only if** provenance `MEASURED`; otherwise neutral prior `0.5` with `confidence: 0` and the explanation says `UNRATED` / `INSUFFICIENT_DATA`. `DEMO` data is **never** used outside demo mode.
   - `reliability` = 1 − (crash+timeout+protocol-error rate over last 50 attempts) (`MEASURED`) or 0.5 (`UNKNOWN`).
   - `cost` = 1 − normalise(estimatedUsd) across eligible candidates (min-max; equal ⇒ 1.0). Unknown cost ⇒ 0.5, provenance `UNKNOWN`.
   - `latency` = 1 − normalise(p50 duration in category) (`MEASURED`) else 0.5.
   - `capabilityFit` = fraction of *preferred* capabilities `SUPPORTED` (PARTIAL = 0.5).
   - `loadHeadroom` = 1 − running/maxConcurrent.
3. `total = Σ weight × score`, rounded to 6 decimals. **Tie-break:** higher `quality.confidence`, then `agentId` ascending (total order ⇒ deterministic).

```ts
export const ScoreBreakdownEntry = z.object({
  component: ScoreComponent, raw: z.number().nullable(), score: z.number().min(0).max(1),
  weight: z.number().min(0).max(1), contribution: z.number(), provenance: z.enum(['MEASURED','ESTIMATED','USER_CONFIGURED','UNKNOWN','UNRATED','INSUFFICIENT_DATA','DEMO']),
  confidence: z.number().min(0).max(1), note: z.string().max(300),
}).strict();

export const RoutingDecision = z.object({
  taskId: TaskId, role: z.enum(['AUTHOR', 'REVIEWER', 'ANALYST']), policy: RoutingPolicyName, customPolicyId: z.string().nullable(),
  chosenAgentId: AgentId.nullable(),                 // null ⇒ NO_ELIGIBLE_AGENT ⇒ task BLOCKED
  ranked: z.array(z.object({ agentId: AgentId, total: z.number(), breakdown: z.array(ScoreBreakdownEntry) }).strict()),
  excluded: z.array(z.object({ agentId: AgentId, reason: z.enum(['DISABLED','NOT_INSTALLED','UNHEALTHY','MISSING_ROLE','MISSING_CAPABILITY','POLICY_RULE','QUOTA_EXHAUSTED','BUDGET_EXCEEDED','EXCLUDED','AT_CAPACITY']), detail: z.string().max(300) }).strict()),
  inputsDigest: Sha256Hex,                           // sha256 of all inputs ⇒ replayable: same digest ⇒ same decision
  explanation: z.string().max(2000),                 // generated from the breakdown by a template, not by an LLM
  decidedAt: IsoTimestamp,
}).strict();
```

### 6.4 Explainability
`nexaforge agents check [agentId] --route-explain <taskId>` and Studio **Router** view render `ranked[].breakdown` as a table: component, raw value, score, weight, contribution, provenance badge. Every decision is stored (`routing_decisions` table + `ROUTING_DECIDED` event).

### 6.5 Compliant fallback (no TOS / quota circumvention)

On `E_QUOTA_EXHAUSTED` (or HTTP 429 / provider "usage limit" message classified by the adapter):
1. Record provider-supplied `retryAfterMs` if any; set a cool-down for **that agent profile** until `now + max(retryAfterMs, 15 min)`.
2. Build a secret-free **Handoff Package** (§10.4) from the attempt.
3. Re-route the task (T16 `QUOTA_FALLBACK` → `RETRYING` → `QUEUED`) with the exhausted agent excluded (`QUOTA_EXHAUSTED`). The fallback candidate is chosen by the same policy among **other user-configured agents**. Emits `ROUTER_FALLBACK`.
4. If no other eligible agent exists ⇒ `BLOCKED(NO_ELIGIBLE_AGENT)` until cool-down ends (then `BLOCKER_CLEARED`).

**Forbidden by contract (enforced by code review checklist + tests):** rotating multiple accounts/API keys of the same provider to evade limits; key pooling/sharing; spoofing client identifiers or user-agents; scraping consumer web UIs instead of official CLIs/APIs; retrying faster than `retryAfterMs`; disabling a provider CLI's own safety/approval features beyond what the user explicitly configured for that adapter (e.g. NexaForge never passes `--dangerously-bypass-approvals-and-sandbox` (codex) or `--dangerously-skip-permissions` (agy) by default; they can only be set by the user in the agent profile and force `riskTier ≥ HIGH`).

---

## 7. Benchmark

```ts
// packages/contracts/src/benchmark.ts
export const BenchmarkCategory = z.enum([
  'BUG_FIX', 'FEATURE_IMPLEMENTATION', 'REFACTORING', 'TEST_GENERATION', 'CODE_REVIEW', 'DOCUMENTATION',
  'CODE_ANALYSIS', 'SECURITY_AUDIT', 'DEPENDENCY_UPGRADE', 'UI_FRONTEND', 'DEVOPS_CI', 'DATA_MIGRATION',
  'PERFORMANCE_OPTIMIZATION',
]); // exactly 13

export const BenchmarkProvenance = z.enum([
  'MEASURED',           // ≥ minSamples real NexaForge-executed, Forge-Verify-graded runs on this machine/config
  'INSUFFICIENT_DATA',  // 1 ≤ n < minSamples (default minSamples = 5) — shown, never ranked as fact
  'UNRATED',            // n = 0
  'DEMO',               // synthetic fixture for demo mode only; visibly badged; NEVER read by the router in normal mode
]);

export const BenchmarkCase = z.object({
  id: z.string().regex(/^[a-z0-9-]{3,64}$/), category: BenchmarkCategory, title: z.string().max(200),
  fixtureRepo: RepoRelativePath,                // e.g. benchmarks/cases/<id>/repo (vendored, license-clean)
  taskSpec: TaskSpec, expectedGateOutcomes: z.record(z.lazy(() => GateId), z.lazy(() => GateOutcome)),
  timeoutMs: z.number().int().positive(), checksum: Sha256Hex,
}).strict();

export const BenchmarkRun = z.object({
  id: z.string(), caseId: z.string(), agentId: AgentId, adapterVersion: z.string(), model: z.string().nullable(),
  startedAt: IsoTimestamp, durationMs: z.number().int().nonnegative(),
  finalDecision: z.lazy(() => FinalDecision), verificationLevel: z.lazy(() => VerificationLevel),
  gateOutcomes: z.record(z.lazy(() => GateId), z.lazy(() => GateOutcome)),
  usage: z.lazy(() => UsageRecord), success: z.boolean(),     // success ⇔ finalDecision = ACCEPT
  isDemo: z.boolean(),
}).strict();

export const BenchmarkScore = z.object({
  agentId: AgentId, category: BenchmarkCategory, provenance: BenchmarkProvenance,
  n: z.number().int().nonnegative(), successRate: z.number().min(0).max(1).nullable(),   // null unless MEASURED or INSUFFICIENT_DATA
  wilsonLower95: z.number().min(0).max(1).nullable(),      // ranking uses the Wilson lower bound, not the raw mean
  p50DurationMs: z.number().int().nullable(), medianCostUsd: z.number().nullable(), costProvenance: Provenance,
  lastRunAt: IsoTimestamp.nullable(),
}).strict();
```

Rules: scores are recomputed from `benchmark_runs` (never hand-entered). Studio shows the provenance badge on every number. No public leaderboard claims are generated; exports carry machine, adapter version and date.

---

## 8. Unified Adapter SDK

### 8.1 Identity, capabilities, the `Unsupported` contract

```ts
// packages/contracts/src/adapter.ts
export const AdapterId = z.enum(['mock', 'codex', 'antigravity', 'claude-code', 'gemini', 'opencode', 'cursor', 'ollama']);

export const CapabilityName = z.enum([
  'nonInteractiveExecution', 'streamingOutput', 'structuredEvents', 'cancellation', 'sessionResume',
  'modelSelection', 'workingDirectory', 'nativeSandbox', 'nativeWorktree', 'toolPermissionControl',
  'structuredFinalOutput', 'usageReporting', 'costReporting', 'artifactCollection', 'healthCheck', 'quotaReporting',
]);
export const CapabilityStatus = z.enum(['SUPPORTED', 'PARTIAL', 'UNSUPPORTED', 'UNVERIFIED']);
// UNVERIFIED = documented upstream but not yet confirmed by the conformance suite on this host. Router treats UNVERIFIED as UNSUPPORTED.

export const CapabilityReport = z.object({
  adapterId: AdapterId, adapterVersion: SemVer, toolVersion: z.string().nullable(),   // e.g. 'codex-cli 0.166.0'
  capabilities: z.record(CapabilityName, z.object({ status: CapabilityStatus, note: z.string().max(300) }).strict()),
  networkEgress: z.enum(['NONE', 'PROVIDER_API', 'UNKNOWN']),       // ollama on loopback = NONE
  checkedAt: IsoTimestamp,
}).strict();

/** Returned by any method whose capability is UNSUPPORTED. Never a silent no-op, never a fake value. */
export const Unsupported = (capability: z.infer<typeof CapabilityName>) =>
  ({ ok: false as const, error: { code: 'E_ADAPTER_UNSUPPORTED' as const, message: `capability ${capability} is UNSUPPORTED`, retriable: false, details: { capability } } });
```

### 8.2 Interface (all 10 lifecycle methods)

```ts
export interface AgentAdapter {
  readonly id: z.infer<typeof AdapterId>;
  /** Locate the tool (PATH lookup, never shell). On win32 prefer `<tool>.cmd`/`.exe`; `.ps1` shims are NEVER executed
   *  (host evidence 2026-12-04: `codex.ps1` is blocked by ExecutionPolicy while `codex.cmd` works). */
  discover(): Promise<Result<DiscoveryResult>>;
  validateConfig(settings: unknown): Result<ValidatedAdapterConfig>;
  startSession(req: StartSessionRequest): Promise<Result<SessionHandle>>;
  executeTask(session: SessionHandle, req: ExecuteTaskRequest): Promise<Result<ExecutionHandle>>;
  streamOutput(exec: ExecutionHandle): AsyncIterable<OutputChunk>;          // ends when process exits; UNSUPPORTED ⇒ yields one buffered chunk at exit
  cancelExecution(exec: ExecutionHandle, opts: { graceful: boolean; graceMs: number }): Promise<Result<CancelResult>>;
  collectArtifacts(exec: ExecutionHandle): Promise<Result<readonly ArtifactRef[]>>;
  reportCapabilities(): Promise<CapabilityReport>;
  getUsage(exec: ExecutionHandle): Promise<Result<UsageRecord>>;             // UNSUPPORTED ⇒ Unsupported('usageReporting'); Budget then ESTIMATES
  getHealthStatus(): Promise<HealthStatus>;
}

export const DiscoveryResult = z.object({ installed: z.boolean(), executablePath: z.string().nullable(), toolVersion: z.string().nullable(), authState: z.enum(['AUTHENTICATED','UNAUTHENTICATED','UNKNOWN']) }).strict();
export const StartSessionRequest = z.object({ taskId: TaskId, attemptId: AttemptId, agent: AgentProfile, worktreePath: z.string(), grantedPermissions: z.array(z.lazy(() => Permission)), envAllowlist: z.array(z.string()), timeoutMs: z.number().int().positive() }).strict();
export const SessionHandle = z.object({ sessionId: SessionId, adapterId: AdapterId, nativeSessionId: z.string().nullable(), startedAt: IsoTimestamp }).strict();
export const ExecuteTaskRequest = z.object({
  prompt: z.string().max(200_000),          // assembled by core: CONTROL_PLANE instructions + fenced UNTRUSTED_REPO context (§14)
  handoff: z.lazy(() => HandoffPackage).nullable(),
  outputSchemaPath: z.string().nullable(),  // for adapters with structuredFinalOutput
}).strict();
export const ExecutionHandle = z.object({ executionId: z.string(), sessionId: SessionId, pid: z.number().int().nullable(), pidStartedAt: IsoTimestamp.nullable() }).strict();
export const OutputChunk = z.object({ seq: z.number().int().nonnegative(), stream: z.enum(['stdout','stderr','event']), at: IsoTimestamp, data: z.string(), trust: z.literal('UNTRUSTED_AGENT_OUTPUT') }).strict();
export const CancelResult = z.object({ terminated: z.boolean(), killedPids: z.array(z.number().int()), method: z.string() }).strict();
export const ArtifactRef = z.object({ id: ArtifactId, kind: z.enum(['STDOUT','STDERR','EVENT_STREAM','FINAL_MESSAGE','DIFF','TEST_REPORT','REVIEW_REPORT','VERIFICATION_REPORT','HANDOFF','AUDIT_BUNDLE','OTHER']), path: z.string(), sha256: Sha256Hex, bytes: z.number().int().nonnegative(), trust: z.lazy(() => TrustLabel) }).strict();
export const HealthStatus = z.object({ status: z.enum(['HEALTHY','DEGRADED','UNAVAILABLE']), reasons: z.array(z.string()), quota: z.object({ state: z.enum(['OK','LOW','EXHAUSTED','UNKNOWN']), resetsAt: IsoTimestamp.nullable() }).strict(), checkedAt: IsoTimestamp }).strict();
```

### 8.3 Adapter capability baseline (Wave 0 expectation; the conformance suite produces the authoritative report)

`S` = SUPPORTED, `P` = PARTIAL, `U` = UNSUPPORTED, `?` = UNVERIFIED (treated as U by the router until the conformance suite on this host flips it). CLI facts marked ✔ were observed on the host on 2026-12-04; all others are to be verified against `docs/research/TECHNOLOGY_RESEARCH.md` (owner `@researcher`) before Wave 3 implementation.

| Capability | mock | codex | antigravity (`agy`) | claude-code | gemini | opencode | cursor | ollama |
|---|---|---|---|---|---|---|---|---|
| nonInteractiveExecution | S | S ✔ `codex exec [PROMPT]` | S ✔ `agy -p/--print` | ? | ? | ? | ? | S (HTTP API) |
| structuredEvents | S | S ✔ `--json` (JSONL) | S ✔ `--output-format stream-json` | ? | ? | ? | ? | P (NDJSON stream) |
| structuredFinalOutput | S | S ✔ `--output-schema <FILE>`, `-o <FILE>` | S ✔ `--json-schema` | ? | ? | ? | ? | P (`format`) |
| workingDirectory | S | S ✔ `-C/--cd <DIR>` | P ✔ `--add-dir` (cwd + add-dir) | ? | ? | ? | ? | U (no FS tools) |
| modelSelection | S | S ✔ `-m/--model` | S ✔ `--model`, `agy models` | ? | ? | ? | ? | S |
| nativeSandbox | U | S ✔ `-s read-only\|workspace-write` | P ✔ `--sandbox` (terminal restrictions) | ? | ? | ? | ? | U |
| nativeWorktree | U | S ✔ `--worktree` (NexaForge still owns worktrees) | U | ? | ? | ? | ? | U |
| sessionResume | S | S ✔ `codex exec resume` | S ✔ `--conversation <ID>` | ? | ? | ? | ? | U |
| quotaReporting | S | ? | P ✔ `agy usage` | ? | ? | ? | ? | U (local) |
| cancellation | S | S (process tree kill) | S (process tree kill) | S | S | S | S | S (abort HTTP) |
| usageReporting / costReporting | S / S | ? / U | ? / U | ? / ? | ? / U | ? / ? | ? / U | S (eval counts) / U (local, cost 0 `USER_CONFIGURED`) |

**Mock adapter** (`adapters/mock`) is a real subprocess (`node fake-agent.mjs`) with scriptable behaviours selected by env `NF_FAKE_BEHAVIOR` (`success`, `claim-success-tests-fail`, `out-of-scope-write`, `crash`, `hang`, `sleep-forever-with-children`, `partial-then-fail`, `quota-exhausted`, `conflicting-change`, `request-net`) — used by `docs/testing/ACCEPTANCE_SCENARIOS.md` S1–S8. It is the only adapter allowed in CI by default.

### 8.4 Usage record

```ts
export const UsageRecord = z.object({
  inputTokens: z.number().int().nonnegative().nullable(), outputTokens: z.number().int().nonnegative().nullable(),
  costUsd: z.number().nonnegative().nullable(), wallMs: z.number().int().nonnegative(),
  provenance: Provenance,                       // MEASURED only if reported by the tool itself
  source: z.enum(['ADAPTER_REPORTED', 'ESTIMATED_FROM_CHARS', 'USER_CONFIGURED_FLAT', 'NONE']),
}).strict();
```

---

## 9. Forge Verify (8 Gates, 5 Levels)

> **Core Invariant ("No evidence, no completion"):** An agent claiming success (`"All tests pass, done!"`) or a subprocess exiting `0` NEVER completes a task. Only `@nexaforge/verifier` may transition a task out of `VERIFYING` to `COMPLETED` (T29) or `AWAITING_APPROVAL` (T30), and ONLY after persisting a `VerificationReport` with `finalDecision = 'ACCEPT'` and `verificationLevel >= requiredLevel(riskTier)`.

### 9.1 Five Distinct Verification Levels (Ordinal — NEVER Conflated)

```ts
// packages/contracts/src/verification.ts
export const VerificationLevel = z.enum([
  'AGENT_REPORTED_SUCCESS',   // ordinal 0: untrusted prose/JSON claim from agent output ONLY; NEVER sufficient to pass ANY gate
  'PROCESS_EXITED_OK',        // ordinal 1: G1 + G2 passed (process exited 0 cleanly, non-empty/valid artifacts, zero out-of-scope edits)
  'TESTS_PASSED',             // ordinal 2: G1..G5 + G7 passed (real test runner exit 0, zero regressions, zero blocking security findings, deterministic ACs met)
  'INDEPENDENTLY_VERIFIED',   // ordinal 3: G1..G7 all passed AND G6 passed with `independence = 'DIFFERENT_PROVIDER' | 'DIFFERENT_AGENT_AND_MODEL'`
  'HUMAN_APPROVED',           // ordinal 4: `INDEPENDENTLY_VERIFIED` (or workflow `APPROVAL` node) signed off by a HUMAN actor (T36)
]);
export type VerificationLevel = z.infer<typeof VerificationLevel>;

export const VERIFICATION_LEVEL_ORDINAL: Readonly<Record<VerificationLevel, 0 | 1 | 2 | 3 | 4>> = {
  AGENT_REPORTED_SUCCESS: 0,
  PROCESS_EXITED_OK:      1,
  TESTS_PASSED:           2,
  INDEPENDENTLY_VERIFIED: 3,
  HUMAN_APPROVED:         4,
} as const;
```

**Monotonicity & Anti-Conflation Rules:**
1. Studio UI, CLI, and Audit Reports MUST display the exact `VerificationLevel` enum badge — never generic `"Verified"` when the level is `AGENT_REPORTED_SUCCESS` or `PROCESS_EXITED_OK`.
2. `requiredLevel(riskTier)` is deterministic:
   - `LOW` → `INDEPENDENTLY_VERIFIED` (ordinal 3)
   - `MEDIUM` → `INDEPENDENTLY_VERIFIED` (ordinal 3)
   - `HIGH` → `HUMAN_APPROVED` (ordinal 4 — routes T30 `VERIFYING → AWAITING_APPROVAL`)
   - `CRITICAL` → `HUMAN_APPROVED` (ordinal 4 — routes T30 `VERIFYING → AWAITING_APPROVAL`)
3. If `allowSameModelReview = true` and no cross-model/cross-provider reviewer is installed, Gate 6 may pass with `independence = 'SAME_MODEL'`, which caps computed `verificationLevel` at `TESTS_PASSED` (ordinal 2). Because `2 < requiredLevel(LOW=3)`, T29 (`VERIFYING → COMPLETED`) is **blocked** and T30 (`VERIFYING → AWAITING_APPROVAL`) triggers automatically so a human must explicitly sign off rather than silently lowering the bar.

### 9.2 All 8 Verification Gates

```ts
export const GateId = z.enum([
  'G1_EXECUTION_PROOF',
  'G2_FILE_SCOPE',
  'G3_TEST_EXECUTION',
  'G4_REGRESSION',
  'G5_SECURITY_SCAN',
  'G6_INDEPENDENT_REVIEW',
  'G7_ACCEPTANCE_CRITERIA',
  'G8_FINAL_DECISION',
]);
export type GateId = z.infer<typeof GateId>;

export const GateOutcome = z.enum(['PASS', 'FAIL', 'ERROR', 'NOT_APPLICABLE']);
export const FinalDecision = z.enum(['ACCEPT', 'REWORK', 'REJECT']);
```

| Gate | Name | Deterministic? | Exact Verification Contract | Failure Classification |
|---|---|---|---|---|
| **Gate 1** | `G1_EXECUTION_PROOF` | 100% deterministic | Verifies supervisor-recorded `Attempt` row: `exitCode === 0`, `exitSignal === null`, stdout/stderr artifact SHA-256 digests exist on disk, process tree has zero surviving descendants, and for `CODE_CHANGE`/`TEST_AUTHORING`/`DOCUMENTATION` tasks `git diff baseCommit..HEAD` is non-empty (unless AC explicitly allows no-op). Agent claims are logged at ordinal 0 only. | `FAIL` → `REWORK` (or `REJECT` if attempts exhausted) |
| **Gate 2** | `G2_FILE_SCOPE` | 100% deterministic | Runs hardened `git diff --name-status -z baseCommit..HEAD` + untracked file scan in worktree. Every touched path MUST match `TaskSpec.ownership.write`, MUST NOT touch protected paths (`.git/**`, `.nexaforge/**`, CI/hooks/lifecycle scripts unless explicitly scoped + `HIGH` risk), and MUST pass `SC-PATH`/`SC-LINK` realpath + symlink/NTFS-junction escape checks. Emits `SCOPE_VIOLATION` on breach. | `FAIL` (`E_SCOPE_VIOLATION` / `E_PATH_ESCAPE`) → **`REJECT`** (non-retriable; workspace rolled back) |
| **Gate 3** | `G3_TEST_EXECUTION` | 100% deterministic | Executes every `CommandSpec` in `TaskSpec.verification.commands` via `@nexaforge/security` safe process runner (`shell: false`, restricted env, bounded timeout) inside the task worktree. Captures raw stdout/stderr + exit code + duration as immutable artifacts. `NOT_APPLICABLE` **only** for `TaskKind = 'APPROVAL'`. | `FAIL` (non-zero test exit) → `REWORK`; runner missing/infra crash → `ERROR` (T33 `BLOCKED`) |
| **Gate 4** | `G4_REGRESSION` | 100% deterministic | Runs `regressionCommands` (defaulting to full baseline test suite) and compares structured results against `baseCommit` baseline + runs AST/diff anti-tamper scan rejecting test-weakening edits (`.skip`, `.only`, deleted assertions, `--passWithNoTests`, lowered coverage thresholds). | Test regression → `REWORK`; deliberate test-tampering → `REJECT` |
| **Gate 5** | `G5_SECURITY_SCAN` | 100% deterministic | Runs risk-tiered rule set (`SECURITY_CONTROLS_SPEC.md` §16) across computed diff, final worktree, and redacted logs: HIGH-confidence secrets (`SC-SECRET-05`), symlinks/junctions/submodules (`SC-LINK-04`), OS-weakening commands (`SC-PROC-05`), unapproved dependency/lockfile/lifecycle-script mutations, dangerous `exec`/`shell:true`/`eval` patterns, and prompt-injection markers (`SC-PI-06`). | Secret/path-escape/OS-weakening → **`REJECT`** (`E_SECRET_DETECTED` / `E_PATH_ESCAPE`); minor code pattern → `REWORK` |
| **Gate 6** | `G6_INDEPENDENT_REVIEW` | Structured rubric + independence check | Validates persisted `ReviewReport` produced during `REVIEWING` by an agent whose `agentId !== authorAgentId`. Records `independence`: `DIFFERENT_PROVIDER` \| `DIFFERENT_AGENT_AND_MODEL` \| `SAME_MODEL`. Reviewer is **advisory-monotonic**: it can downgrade (`REQUEST_CHANGES` → forces `REWORK`) or raise risk findings, NEVER override a failed deterministic gate (G1–G5, G7). `NOT_APPLICABLE` only for `TaskKind` in `['REVIEW', 'APPROVAL']`. | Reviewer verdict `REQUEST_CHANGES` → `REWORK`; `BLOCK_SECURITY` → `REJECT` |
| **Gate 7** | `G7_ACCEPTANCE_CRITERIA` | Deterministic ACs + G6 rubric mapping | Evaluates every `AcceptanceCriterion` (`AC-1..AC-n`): executes `COMMAND`, checks `FILE_EXISTS`, matches `FILE_CONTAINS`, validates `ARTIFACT_SCHEMA` via Zod/JSON-Schema, and cross-checks `REVIEWER_CHECK` items from `ReviewReport.criteriaChecks`. Every criterion MUST pass with attached evidence ref. | Missing/unmet AC → `REWORK` |
| **Gate 8** | `G8_FINAL_DECISION` | 100% deterministic aggregator | Pure function over Gates 1–7 + `attempt`/`maxAttempts` + `riskTier`: (a) any `ERROR` → outcome `ERROR` (T33 `BLOCKED`); (b) any non-retriable breach (G2 scope/escape, G4 test-tamper, G5 critical secret/OS-weaken, G6 security block) → `REJECT` (T32 `FAILED`); (c) any other `FAIL` → `REWORK` if `attempt < maxAttempts` (T31 `RETRYING` + Handoff feedback) else `REJECT` (T32 `FAILED`); (d) Gates 1–7 all `PASS`/`NOT_APPLICABLE` → `ACCEPT` with computed `VerificationLevel` (T29 `COMPLETED` or T30 `AWAITING_APPROVAL`). | Emits `VERIFICATION_DECIDED` |

### 9.3 ReviewReport & VerificationReport Schemas

```ts
export const ReviewerIndependence = z.enum([
  'DIFFERENT_PROVIDER',          // strongest: e.g. Codex authored, Antigravity/Claude reviewed
  'DIFFERENT_AGENT_AND_MODEL',   // same provider, distinct agent profile + model
  'SAME_MODEL',                  // allowed only when allowSameModelReview=true; caps level at TESTS_PASSED
]);

export const SecurityFinding = z.object({
  ruleId: z.string().max(64),
  severity: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']),
  blocking: z.boolean(),
  path: RepoRelativePath.nullable(),
  line: z.number().int().positive().nullable(),
  evidenceRedacted: z.string().max(200),
}).strict();

export const ReviewReport = z.object({
  id: ArtifactId,
  taskId: TaskId,
  attemptId: AttemptId,
  authorAgentId: AgentId,
  reviewerAgentId: AgentId,
  independence: ReviewerIndependence,
  verdict: z.enum(['APPROVE', 'REQUEST_CHANGES', 'BLOCK_SECURITY']),
  summary: z.string().max(4000),
  findings: z.array(z.object({
    severity: z.enum(['NIT', 'MINOR', 'MAJOR', 'CRITICAL']),
    file: RepoRelativePath.nullable(),
    line: z.number().int().positive().nullable(),
    message: z.string().max(1000),
  }).strict()),
  criteriaChecks: z.array(z.object({
    criterionId: z.string().regex(/^AC-\d{1,3}$/),
    passed: z.boolean(),
    rationale: z.string().max(500),
  }).strict()),
  createdAt: IsoTimestamp,
}).strict();

export const GateResult = z.object({
  gate: GateId,
  outcome: GateOutcome,
  startedAt: IsoTimestamp,
  endedAt: IsoTimestamp,
  durationMs: z.number().int().nonnegative(),
  summary: z.string().max(2000),
  evidenceRefs: z.array(ArtifactId),
  securityFindings: z.array(SecurityFinding).default([]),
  metrics: z.record(z.union([z.number(), z.string(), z.boolean()])).default({}),
}).strict();

export const VerificationReport = z.object({
  id: VerificationId,
  taskId: TaskId,
  attemptId: AttemptId,
  gates: z.array(GateResult).length(8),       // ALWAYS all 8 gates in canonical G1..G8 order
  finalDecision: FinalDecision,
  verificationLevel: VerificationLevel,
  requiredLevel: VerificationLevel,
  reworkInstructions: z.string().max(8000).nullable(),   // deterministic synthesis of failed gates for HandoffPackage
  reportSha256: Sha256Hex,
  decidedAt: IsoTimestamp,
}).strict();
```

---

## 10. Forge Memory & Handoff Package

### 10.1 Structured Memory Categories & Versioning

```ts
// packages/contracts/src/memory.ts
export const MemoryCategory = z.enum([
  'ARCHITECTURE_DECISION',   // durable repo/system conventions
  'CODEBASE_FACT',           // verified file map, build/test commands, invariants
  'BUG_ROOT_CAUSE',          // post-mortem root causes & regression patterns
  'VERIFICATION_LESSON',     // why a previous attempt failed G1..G8
  'WORKFLOW_NOTE',           // run-scoped coordination context
  'USER_PREFERENCE',         // explicit user constraints
]);

export const MemoryEntry = z.object({
  id: MemoryId,
  projectId: ProjectId,
  category: MemoryCategory,
  scope: z.enum(['PROJECT', 'WORKFLOW_RUN', 'TASK']),
  workflowRunId: WorkflowRunId.nullable(),
  taskId: TaskId.nullable(),
  key: z.string().min(1).max(160),           // logical key; updates create version + 1
  version: z.number().int().positive(),
  supersedesVersion: z.number().int().positive().nullable(),
  title: z.string().min(1).max(200),
  body: z.string().min(1).max(32_000),       // scanned & redacted by SC-SECRET-03 BEFORE persistence
  summaryCompressed: z.string().max(1_200).nullable(),   // deterministic extractive/structured compression for token budgets
  tags: z.array(z.string().max(48)).max(20).default([]),
  sourceRefs: z.array(ArtifactId).default([]),
  trust: z.lazy(() => TrustLabel),           // NEVER CONTROL_PLANE if derived from repo/agent output (SC-PI-05)
  tokenEstimate: z.number().int().nonnegative(),
  contentSha256: Sha256Hex,
  createdBy: Actor,
  createdAt: IsoTimestamp,
  deletedAt: IsoTimestamp.nullable(),
}).strict();
```

### 10.2 SQLite FTS5 Search & Deterministic Compression
- `memory_fts` is an external-content SQLite **FTS5** virtual table (`tokenize = 'unicode61 remove_diacritics 2'`) indexing `title`, `body`, `summary_compressed`, and `tags` (verified on host `node:sqlite` SQLite `3.50.4`).
- Queries use parameterized `MATCH` with an FTS5 query sanitizer (escapes quotes/operators from untrusted input) ranked by `bm25(memory_fts, 5.0, 1.0, 2.0, 3.0)` + recency tie-break.
- **Compression:** when assembling context under a token budget (`maxContextTokens`, default `4000`), entries exceed budget trigger deterministic structured summarization (`title + bullet facts + file paths + failed gate IDs` → `summaryCompressed`), retaining full provenance links (`MemoryId@version`) without requiring an LLM call.

### 10.3 Import / Export / Delete
- `nexaforge memory export --out <file.json>` runs the **SC-SECRET-04 export gate**; if any HIGH-confidence secret is detected, export aborts with `E_SECRET_DETECTED` (exit `4`).
- `nexaforge memory import <file.json>` validates `MemoryBundleSchema`, checks `contentSha256`, scans secrets, and tags imported entries `UNTRUSTED_EXTERNAL` unless signed by local project metadata.
- `nexaforge memory delete <memoryId> [--hard]`: sets `deleted_at`, purges FTS5 tokens immediately, overwrites `body`/`summary_compressed` on `--hard`, and appends `MEMORY_DELETED` (ID + hash only).

### 10.4 Secret-Free Handoff Package (Retries, Multi-Agent Chains, Quota Fallbacks)

```ts
export const HandoffReason = z.enum([
  'DAG_DOWNSTREAM',         // upstream task completed -> passing structured context to dependent task
  'VERIFICATION_REWORK',    // G8 = REWORK -> passing exact gate failure evidence to next attempt
  'QUOTA_FALLBACK',         // S5: provider quota exhausted -> compliant handoff to fallback agent
  'PROCESS_RECOVERY',       // S3/S7: crash/restart recovery -> clean base + prior attempt diagnostic
]);

export const HandoffPackage = z.object({
  id: HandoffId,
  projectId: ProjectId,
  workflowRunId: WorkflowRunId,
  taskId: TaskId,
  fromAttempt: z.number().int().nonnegative(),
  toAttempt: z.number().int().positive(),
  fromAgentId: AgentId.nullable(),
  toAgentId: AgentId.nullable(),
  reason: HandoffReason,
  baseCommitSha: z.string().regex(/^[a-f0-9]{40}$/),
  goalSummary: z.string().max(4_000),
  completedUpstreamSummaries: z.array(z.object({
    taskId: TaskId,
    key: z.string(),
    landedPaths: z.array(RepoRelativePath),
    verificationLevel: VerificationLevel,
    summary: z.string().max(1_000),
  }).strict()),
  priorFailureSummary: z.object({
    errorCode: ErrorCode.nullable(),
    failedGates: z.array(GateId),
    reworkInstructions: z.string().max(8_000),
    failingCommandOutputsRedacted: z.array(z.string().max(2_000)),
  }).strict().nullable(),
  relevantMemories: z.array(z.object({
    memoryId: MemoryId,
    version: z.number().int().positive(),
    category: MemoryCategory,
    snippet: z.string().max(1_200),
    trust: z.lazy(() => TrustLabel),
  }).strict()),
  secretScanPassed: z.literal(true),          // schema-level invariant: cannot instantiate without passing SC-SECRET-03/04
  redactionCount: z.number().int().nonnegative(),
  packageSha256: Sha256Hex,
  createdAt: IsoTimestamp,
}).strict();
```

---

## 11. Forge Workspace

> [!WARNING]
> **Non-Sandbox Architectural Disclaimer (`SC-SBX`):** Git worktrees (`IsolationTier = 'T0_WORKTREE'` / `'T1_RESTRICTED_ENV'`) provide **filesystem working-copy separation for concurrent Git edits ONLY — NOT an OS or security sandbox**. Processes in T0/T1 run under the current OS user account. Out-of-scope repository mutations are **detected and blocked from landing** by Gate 2 (`G2_FILE_SCOPE`) and rolled back, while true preventive filesystem/network isolation requires opt-in `'T2_CONTAINER'` (Docker/Podman) or `'T3_OS_SANDBOX'`. Every CLI header, Studio view, and audit report MUST surface the active `IsolationTier` honestly.

```ts
// packages/contracts/src/workspace.ts
export const IsolationTier = z.enum([
  'T0_WORKTREE',         // Git worktree separation only
  'T1_RESTRICTED_ENV',   // Default: T0 + env allowlist, binary allowlist, shell:false, non-elevated, PID-tree kill
  'T2_CONTAINER',        // Opt-in Docker/Podman (--cap-drop ALL, read-only rootfs, worktree mount, --network none/allowlist)
  'T3_OS_SANDBOX',       // Experimental future OS-native profile
]);

export const WorktreeState = z.enum([
  'PROVISIONING',
  'ACTIVE',
  'FROZEN',              // execution ended; frozen for REVIEWING + VERIFYING
  'LANDED',              // atomically merged into target branch
  'DISCARDED',           // cleaned up after FAILED, CANCELLED, or RETRYING reset
  'CONFLICTED',          // S4: merge-conflict detected prior to landing; base branch untouched
]);

export const WorktreeRecord = z.object({
  id: WorktreeId,
  projectId: ProjectId,
  workflowRunId: WorkflowRunId,
  taskId: TaskId,
  attemptId: AttemptId,
  path: z.string(),                                // <repo>/.nexaforge/worktrees/<wt_id> (gitignored)
  branchName: z.string().regex(/^nexaforge\/wfr_[0-9A-Z]{26}\/[a-z0-9-_]+\/att-\d+$/),
  baseBranch: z.string(),
  baseCommitSha: z.string().regex(/^[a-f0-9]{40}$/),
  headCommitSha: z.string().regex(/^[a-f0-9]{40}$/).nullable(),
  landedCommitSha: z.string().regex(/^[a-f0-9]{40}$/).nullable(),
  isolationTier: IsolationTier,
  state: WorktreeState,
  createdAt: IsoTimestamp,
  updatedAt: IsoTimestamp,
}).strict();

export const OwnershipLock = z.object({
  workflowRunId: WorkflowRunId,
  taskId: TaskId,
  leaseId: LeaseId,
  mode: z.enum(['READ', 'WRITE']),
  glob: RepoGlob,
  acquiredAt: IsoTimestamp,
}).strict();

export const DiffPreview = z.object({
  worktreeId: WorktreeId,
  baseCommitSha: z.string().regex(/^[a-f0-9]{40}$/),
  headTreeSha: z.string().regex(/^[a-f0-9]{40}$/),
  files: z.array(z.object({
    path: RepoRelativePath,
    status: z.enum(['ADDED', 'MODIFIED', 'DELETED', 'RENAMED']),
    oldPath: RepoRelativePath.nullable(),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    inWriteScope: z.boolean(),
    patchRedacted: z.string().max(100_000),
  }).strict()),
  conflictCheck: z.object({
    cleanAgainstTargetHead: z.boolean(),       // tested via `git merge-tree --write-tree` without touching base checkout!
    conflictingPaths: z.array(RepoRelativePath),
    targetHeadSha: z.string().regex(/^[a-f0-9]{40}$/),
  }).strict(),
}).strict();
```

**Workspace Lifecycle Guarantees:**
1. **Git Detection & Dirty Guard:** Before a run starts, `@nexaforge/workspace` verifies Git repo root, enables local `core.longpaths=true` on Windows, and checks `git status --porcelain`; if dirty and `--allow-dirty` is not passed, fails with `E_WORKSPACE_DIRTY` (exit `5`).
2. **Zero-Touch Conflict Detection (S4):** Before landing a `COMPLETED` task into the run's integration branch, `@nexaforge/workspace` runs `git merge-tree --write-tree <integrationHead> <worktreeHead>` purely in Git object storage. If conflicts exist, the base checkout is **byte-for-byte untouched**, worktree becomes `CONFLICTED`, `MERGE_CONFLICT_DETECTED` is emitted, and the task transitions to `BLOCKED` (`E_MERGE_CONFLICT`).
3. **Checkpoint & Rollback (CE-8):** Every attempt records `baseCommitSha` + pre/post Git tree SHA. On failure, timeout, scope breach, or cancellation, the worktree is discarded (`git worktree remove --force` with Windows file-lock retry backoff) and the integration/base branch HEAD never moves.

---

## 12. Forge Budget

```ts
// packages/contracts/src/budget.ts
export const BudgetScope = z.enum(['PROJECT', 'WORKFLOW_RUN', 'TASK', 'AGENT']);

export const BudgetPolicy = z.object({
  id: BudgetId,
  projectId: ProjectId,
  scope: BudgetScope,
  targetId: z.string(),                        // projectId, workflowRunId, taskId, or agentId
  hardCapUsd: z.number().positive().nullable(),
  softWarnRatio: z.number().min(0.1).max(0.99).default(0.8),
  hardCapTokens: z.number().int().positive().nullable(),
  onHardCap: z.enum(['AUTO_PAUSE_CHECKPOINT', 'BLOCK_NEW_DISPATCH']).default('AUTO_PAUSE_CHECKPOINT'),
  countEstimatedTowardsCap: z.boolean().default(true),   // conservative safe default
  createdAt: IsoTimestamp,
  updatedAt: IsoTimestamp,
}).strict();

export const BudgetLedgerEntry = z.object({
  id: z.string(),
  projectId: ProjectId,
  workflowRunId: WorkflowRunId,
  taskId: TaskId,
  attemptId: AttemptId,
  agentId: AgentId,
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  costUsd: z.number().nonnegative().nullable(),
  provenance: Provenance,                      // MEASURED | ESTIMATED | USER_CONFIGURED | UNKNOWN — NEVER unlabeled!
  calculationNote: z.string().max(300),
  recordedAt: IsoTimestamp,
}).strict();

export const BudgetStatusSummary = z.object({
  policy: BudgetPolicy,
  measuredUsd: z.number().nonnegative(),
  estimatedUsd: z.number().nonnegative(),
  userConfiguredUsd: z.number().nonnegative(),
  unknownCostEntryCount: z.number().int().nonnegative(),
  totalAccountedUsd: z.number().nonnegative(),
  remainingUsd: z.number().nullable(),
  state: z.enum(['OK', 'WARNING', 'PAUSED_HARD_CAP']),
}).strict();
```

**Auto-Pause Rule:** When `totalAccountedUsd >= hardCapUsd` (or `totalTokens >= hardCapTokens`):
1. Emit `BUDGET_PAUSED`, write a `BUDGET_PAUSE` `Checkpoint`, and block new dispatches (`QUEUED → BLOCKED(BUDGET_PAUSED)`).
2. If `onHardCap === 'AUTO_PAUSE_CHECKPOINT'`, gracefully stop active `RUNNING` tasks, roll back partial worktrees cleanly, and transition them to `BLOCKED(BUDGET_PAUSED)` so `nexaforge resume` continues cleanly once the user raises the cap.

---

## 13. Forge Skills & Workflows

### 13.1 Checksum-Verified Skill Manifest

```ts
// packages/contracts/src/skills.ts
export const SkillTrustTier = z.enum([
  'BUILTIN',            // shipped inside NexaForge repo; pinned SHA-256
  'LOCAL_VERIFIED',     // authored by user in project `.nexaforge/skills/` with pinned SHA-256
  'EXTERNAL_PINNED',    // imported external skill after human permission review + SHA-256 pin
  'UNVERIFIED',         // default-deny: CANNOT execute until pinned and approved (SC-SKILL-03)
]);

export const SkillManifest = z.object({
  id: SkillId,                                  // e.g. "systematic-bugfix@1.0.0"
  name: z.string().min(2).max(80),
  version: SemVer,
  description: z.string().max(1_000),
  license: z.string().max(64).default('Apache-2.0'),
  trustTier: SkillTrustTier,
  requiredPermissions: z.array(z.lazy(() => Permission)).default(['fs:read']),
  preferredCategories: z.array(BenchmarkCategory).default([]),
  entrypointPromptFile: RepoRelativePath,       // prompt/rubric template — NEVER arbitrary JS/shell code in external skills
  files: z.array(z.object({
    path: RepoRelativePath,
    sha256: Sha256Hex,
    bytes: z.number().int().nonnegative(),
  }).strict()).min(1),
  manifestSha256: Sha256Hex,                    // canonical JSON digest of manifest excluding manifestSha256
}).strict();
```

**Enforcement (`SC-SKILL`):** Before any task referencing `skillId` leaves `ASSIGNED`:
1. Recompute SHA-256 of every file in `SkillManifest.files` and `manifestSha256`; mismatch ⇒ `E_CHECKSUM_MISMATCH` → `FAILED` + `SKILL_REJECTED`.
2. If `trustTier === 'UNVERIFIED'` ⇒ `E_PERMISSION_DENIED`.
3. Effective task permissions = intersection/check against `SkillManifest.requiredPermissions`; any approval-gated capability (`net:outbound`, `git:write` to protected branches, external skill first run) routes `ASSIGNED → AWAITING_APPROVAL` (T11).

### 13.2 Multi-Agent Workflow Manifest & All 10 Built-in Templates

Workflows compile deterministically (no LLM needed for template expansion) into a `TaskSpec[]` + `DagEdge[]` plan supporting **sequential**, **parallel fan-out / fan-in**, **conditional edges**, and **human approval gates**.

```ts
// packages/contracts/src/workflows.ts
export const BuiltinWorkflowTemplateId = z.enum([
  'bugfix-verified',            // 1. analyze -> fix -> regression-test -> docs -> independent-review -> verify
  'feature-delivery',           // 2. spec-check -> parallel(impl, tests, docs) -> review -> approval -> verify
  'codebase-audit-security',    // 3. parallel(static-scan, dep-audit, threat-review) -> consolidate -> signoff
  'refactor-safe',              // 4. baseline-characterization-tests -> refactor -> perf-check -> review -> verify
  'test-hardening',             // 5. coverage-gap-analysis -> parallel(unit-tests, edge-case-tests) -> mutation-review
  'docs-architecture-sync',     // 6. code-scan -> parallel(api-docs, adr-sync) -> link-and-contract-verify
  'dependency-upgrade',         // 7. lockfile-diff-plan -> approval(net:outbound) -> upgrade -> full-regression -> security-scan
  'incident-root-cause',        // 8. repro-test-first -> minimal-fix -> postmortem-memory -> independent-review
  'pr-multi-agent-review',      // 9. parallel(correctness-review, security-review, test-review) -> synthesis-verdict
  'release-readiness-gate',     // 10. parallel(test-matrix, license-check, doc-check, changelog) -> human-release-approval
]); // exactly 10 built-in workflow templates

export const WorkflowNodeSpec = z.object({
  key: z.string().regex(/^[a-z0-9][a-z0-9-_]{0,63}$/),
  mode: z.enum(['SEQUENTIAL', 'PARALLEL_BRANCH', 'CONDITIONAL', 'APPROVAL_GATE']),
  taskTemplate: TaskSpec,
  when: DagEdge.shape.condition.optional(),
}).strict();

export const WorkflowDefinition = z.object({
  id: WorkflowTemplateId,
  version: SemVer,
  title: z.string().max(120),
  description: z.string().max(1_500),
  parameters: z.array(z.object({
    name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,48}$/),
    description: z.string().max(300),
    required: z.boolean().default(true),
    defaultValue: z.string().optional(),
  }).strict()).default([]),
  nodes: z.array(WorkflowNodeSpec).min(1).max(64),
  checksum: Sha256Hex,
}).strict();
```

---

## 14. Security Primitives

Aligned 1:1 with `docs/security/THREAT_MODEL.md` and `docs/security/SECURITY_CONTROLS_SPEC.md`:

```ts
// packages/contracts/src/security.ts
export const Permission = z.enum([
  'fs:read',        // read inside workspace root (excluding secret denylist SC-SECRET-06)
  'fs:write',       // write inside TaskSpec.ownership.write globs in task worktree
  'proc:exec',      // execute allowlisted binaries via safe spawn (shell: false)
  'git:write',      // commit inside task worktree / land via workspace manager
  'env:read',       // read explicitly allowlisted non-secret env vars
  'net:outbound',   // outbound network from skill/test subprocess — DEFAULT DENY, ALWAYS requires AWAITING_APPROVAL
]);
export type Permission = z.infer<typeof Permission>;

export const RiskTier = z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);
export type RiskTier = z.infer<typeof RiskTier>;

export const TrustLabel = z.enum([
  'CONTROL_PLANE',            // NexaForge's own deterministic code, verified schemas, direct CLI/Studio user commands
  'UNTRUSTED_REPO',           // source files, READMEs, comments, issues, git commit messages, test fixtures
  'UNTRUSTED_AGENT_OUTPUT',   // model responses, tool stdout/stderr, Reviewer prose
  'UNTRUSTED_EXTERNAL',       // imported bundles, external skills, network payloads
]);
export type TrustLabel = z.infer<typeof TrustLabel>;

export const ApprovalRequest = z.object({
  id: ApprovalId,
  projectId: ProjectId,
  workflowRunId: WorkflowRunId,
  taskId: TaskId,
  kind: z.enum(['PERMISSION_GRANT', 'COMPLETION_SIGNOFF', 'WORKFLOW_GATE', 'ISOLATION_DOWNGRADE']),
  requestedPermissions: z.array(Permission).default([]),
  reason: z.string().max(2_000),
  diffArtifactId: ArtifactId.nullable(),
  verificationId: VerificationId.nullable(),
  status: z.enum(['PENDING', 'APPROVED', 'REWORK_REQUESTED', 'DENIED', 'EXPIRED']),
  decidedBy: Actor.nullable(),
  decisionNote: z.string().max(2_000).nullable(),
  requestedAt: IsoTimestamp,
  expiresAt: IsoTimestamp,
  decidedAt: IsoTimestamp.nullable(),
}).strict();
```

---

## 15. Forge Studio HTTP + SSE API & 14 Views

### 15.1 Loopback Transport & Authentication (`SC-API-01..08`)
- **Base URL:** `http://127.0.0.1:7420/api/v1` (loopback-only binding; `0.0.0.0` / `::` refused in code).
- **Bearer Auth:** `Authorization: Bearer <token>` where `<token>` is 32 CSPRNG bytes (`base64url`) written per server start to `<NEXAFORGE_HOME>/runtime/session.token` (`0600` / user-only ACL) and passed to browser via URL fragment `#token=<token>` (immediately moved to `sessionStorage` and scrubbed via `history.replaceState`) or Tauri IPC.
- **Host & Origin Defense:** `Host` MUST match `127.0.0.1:<port>`, `localhost:<port>`, or `[::1]:<port>` (`403 E_ORIGIN_REJECTED` otherwise). `Origin`, when present, MUST match `http://127.0.0.1:<port>`, `http://localhost:<port>`, `tauri://localhost`, or `http://tauri.localhost`.
- **Realtime Stream:** `GET /api/v1/events/stream?sinceSeq=<n>` over `fetch` + `ReadableStream` with `Authorization: Bearer <token>` (or single-use 60 s ticket from `POST /api/v1/auth/ticket`). Supports SSE `Last-Event-ID` resume without missed events because events come straight from SQLite `events WHERE seq > :sinceSeq`.
- **Zero Fake Prod Data:** Every Studio response comes directly from SQLite/Git/Adapters. Unmeasured metrics return `null` with provenance `UNRATED`/`UNKNOWN`; demo fixtures appear ONLY when launched explicitly with `--demo` and carry a prominent `DEMO` banner.

### 15.2 All 14 Forge Studio Views & Backing Endpoints

```ts
export const StudioViewId = z.enum([
  'overview',        // 1. Mission & cluster health summary, active runs, isolation tier banner
  'dag-graph',       // 2. Interactive deterministic DAG & 13-state live topology
  'tasks',           // 3. Filterable task table, state badges, ownership globs, attempts
  'task-detail',     // 4. Deep task inspector: live terminal stream, diff preview, lease & timeline
  'verification',    // 5. 8-Gate Forge Verify matrix, 5-level ordinal badge, raw evidence artifacts
  'approvals',       // 6. Human-in-the-loop inbox (permission grants, HIGH/CRITICAL sign-offs, rework)
  'agents',          // 7. Installed adapter discovery, capability matrix (SUPPORTED/PARTIAL/UNSUPPORTED), health
  'router',          // 8. Policy editor (QUALITY_FIRST/COST_FIRST/BALANCED/CUSTOM) & score breakdown inspector
  'benchmarks',      // 9. 13-category Wilson-score matrix with MEASURED/INSUFFICIENT_DATA/UNRATED/DEMO badges
  'workspaces',      // 10. Git worktrees, branch locks, merge-tree conflict preview, rollback history
  'memory',          // 11. FTS5 search, version history, compression preview, Handoff Package inspector
  'budget',          // 12. Ledger by MEASURED/ESTIMATED/USER_CONFIGURED/UNKNOWN provenance & hard-cap controls
  'skills-workflows',// 13. Checksum-verified skills & 10 visual workflow templates
  'audit-settings',  // 14. Hash-chain integrity verifier, redacted bundle export, theme (dark/light) & runtime config
]); // exactly 14 views
```

| Method & Path | Purpose | Backing View(s) |
|---|---|---|
| `GET /api/v1/health` | Liveness, DB WAL status, schema version, active `IsolationTier` | `overview`, `audit-settings` |
| `POST /api/v1/auth/ticket` | Mint 60 s single-use stream ticket | SSE/WS fallback |
| `GET /api/v1/overview` | Counts by `TaskState`, active workers/leases, budget state, pending approvals | `overview` |
| `GET /api/v1/runs` · `POST /api/v1/runs` · `GET /api/v1/runs/:runId` | List/start/inspect workflow runs (`MissionResult`) | `overview`, `dag-graph` |
| `POST /api/v1/runs/:runId/resume` · `POST /api/v1/runs/:runId/cancel` | Resume paused/recovered run or cancel run | `overview`, `dag-graph` |
| `GET /api/v1/tasks` · `GET /api/v1/tasks/:taskId` | Query tasks + DAG edges + attempts + lease | `dag-graph`, `tasks`, `task-detail` |
| `POST /api/v1/tasks/:taskId/cancel` · `POST /api/v1/tasks/:taskId/requeue` | Cancel running task (T19) or human requeue failed task (T40) | `tasks`, `task-detail` |
| `GET /api/v1/tasks/:taskId/verifications` | All `VerificationReport` + `ReviewReport` + `ArtifactRef` links | `verification`, `task-detail` |
| `GET /api/v1/artifacts/:artifactId` | Stream redacted artifact bytes (confined via `resolveInside`) | `verification`, `task-detail` |
| `GET /api/v1/approvals` · `POST /api/v1/approvals/:approvalId/decide` | List pending approvals & submit `APPROVE` / `REWORK` / `DENY` | `approvals` |
| `GET /api/v1/agents` · `POST /api/v1/agents/check` | Configured profiles, live `discover()` + `reportCapabilities()` + `getHealthStatus()` | `agents` |
| `GET /api/v1/router/policies` · `PUT /api/v1/router/policies` · `GET /api/v1/router/decisions` | Inspect/update routing policies & view explainable `RoutingDecision` history | `router` |
| `GET /api/v1/benchmarks` · `POST /api/v1/benchmarks/run` | Query `BenchmarkScore[]` across 13 categories & launch benchmark run | `benchmarks` |
| `GET /api/v1/workspaces` · `GET /api/v1/workspaces/:worktreeId/diff` | Worktree states, ownership locks, `DiffPreview` & conflict check | `workspaces`, `task-detail` |
| `GET /api/v1/memory` · `POST /api/v1/memory` · `DELETE /api/v1/memory/:id` · `GET /api/v1/handoffs` | FTS5 search (`?q=`), create/version memory, delete, inspect `HandoffPackage`s | `memory` |
| `GET /api/v1/budget` · `PUT /api/v1/budget/policies` | Provenance-tagged ledger & hard-cap configuration | `budget` |
| `GET /api/v1/skills` · `GET /api/v1/workflows` | Installed skills (with checksum status) & 10 built-in + custom workflows | `skills-workflows` |
| `GET /api/v1/events` · `GET /api/v1/events/stream` · `POST /api/v1/audit/verify` · `POST /api/v1/audit/export` | Event log pagination, live SSE stream, hash-chain check & audit bundle export | `audit-settings`, all live views |

---

## 16. Forge CLI Contract (18 Canonical Commands + Extensions)

### 16.1 Canonical 18 CLI Commands (Directive §15) + Subcommand Extensions

| # | Canonical Command | Subcommands / Flags | Output Schema (`--json`) |
|---|---|---|---|
| 1 | `nexaforge init` | `[--dir <path>] [--force]` | `InitResult` (creates `.nexaforge/`, initializes SQLite WAL DB, detects Git & installed CLIs) |
| 2 | `nexaforge doctor` | `[--strict]` | `DoctorReport` (Node 24 `node:sqlite`, Git, `corepack`, adapter binaries, ACLs, isolation tier, honest `cargo` check) |
| 3 | `nexaforge agents list` | `[--enabled-only]` | `AgentProfile[]` with capability summary |
| 4 | `nexaforge agents check` | `[agentId] [--route-explain <taskId>]` | `AgentCheckReport[]` (`DiscoveryResult` + `CapabilityReport` + `HealthStatus`) |
| 5 | `nexaforge run` | `<goal-or-workflow> [--workflow <id>] [--policy <name>] [--max-parallel <n>] [--budget-usd <n>] [--isolation <tier>]` | `MissionResult` |
| 6 | `nexaforge plan` | `<goal-or-workflow> [--workflow <id>] [--out <plan.json>]` | `PlanPreview` (DAG nodes, edges, ownership globs, critical path, routing preview — no execution) |
| 7 | `nexaforge status` | `[--run <wfr_id>]` | `RunStatusSummary` |
| 8 | `nexaforge tasks list` | `[--run <wfr_id>] [--state <TaskState>]` | `Task[]` |
| 9 | `nexaforge tasks inspect` | `<taskId>` | `TaskDetail` (task + attempts + lease + routing + latest verification + diff stat) |
| 10 | `nexaforge logs` | `<taskId-or-runId> [--follow] [--attempt <n>]` | `LogEntry` / NDJSON stream when `--json --follow` |
| 11 | `nexaforge verify` | `<taskId-or-runId> \| --audit <bundle-or-db>` | `VerificationReport` or `AuditIntegrityReport` |
| 12 | `nexaforge resume` | `[<wfr_id>] [--requeue <taskId>]` | `MissionResult` / `TransitionResult` |
| 13 | `nexaforge cancel` | `<taskId-or-runId> [--no-cascade]` | `CancelCommandResult` (`{ cancelledIds, alreadyTerminal }`) |
| 14 | `nexaforge benchmark` | `list \| scores \| run [--category <cat>] [--agent <id>]` | `BenchmarkScore[]` / `BenchmarkRun[]` |
| 15 | `nexaforge memory` | `search <q> \| list \| add \| export --out <f> \| import <f> \| delete <id> [--hard]` | `MemoryEntry[]` / `ExportResult` |
| 16 | `nexaforge skills` | `list \| inspect <id> \| verify \| install <path>` | `SkillManifest[]` / `SkillVerifyResult` |
| 17 | `nexaforge workflows` | `list \| inspect <id> \| validate <file>` | `WorkflowDefinition[]` |
| 18 | `nexaforge dashboard` | `[--port 7420] [--no-open]` (alias: `nexaforge studio`) | Starts loopback Studio server & prints URL (or JSON `{ url, pid, isolationTier }`) |

**Ergonomic Extension Commands (first-class, same exit-code & `--json` rules):**
- `nexaforge approve <approvalId> --decision <approve|rework|deny> [--note <text>]` (also accessible as `nexaforge tasks approve`)
- `nexaforge export --run <wfr_id> --out <dir>` (exports tamper-evident `audit-report.json` + `audit-report.md` + `evidence/`, verifiable via `nexaforge verify --audit <dir>`)
- `nexaforge budget status | set-cap`
- `nexaforge workspace list | diff <worktreeId> | cleanup`

### 16.2 Deterministic Exit Codes & Stream Discipline
- **stdout:** strictly machine-parseable command output (`--json` emits a single Zod-validated JSON document, or NDJSON when `--json --follow`, zero ANSI escape codes).
- **stderr:** structured human diagnostics/progress logs (`--no-color` and `NO_COLOR=1` respected).
- **Exit codes (normative across CLI & `TEST_STRATEGY.md` §2.8):**
  - `0` — Success (`COMPLETED`, valid plan, valid audit hash chain, idempotent cancel of terminal task).
  - `1` — Task, gate verification, or audit hash-chain verification failure (`FAILED`, `REJECT`, broken `seq` digest).
  - `2` — CLI usage / argument / schema validation error.
  - `3` — Configuration or host environment error (missing Git repo, corrupt DB, unavailable port).
  - `4` — Security, policy, checksum, or secret-gate denial (`E_PERMISSION_DENIED`, `E_CHECKSUM_MISMATCH`, `E_SECRET_DETECTED`, denied approval).
  - `5` — Conflict, budget pause, dirty workspace, or blocked state (`E_MERGE_CONFLICT`, `E_BUDGET_EXCEEDED`, `E_WORKSPACE_DIRTY`, `BLOCKED`).
  - `130` — Interrupted by `SIGINT` / `Ctrl+C` (triggers clean subprocess-tree cancellation before exiting).

```ts
export const MissionResult = z.object({
  workflowRunId: WorkflowRunId,
  projectId: ProjectId,
  status: z.enum(['COMPLETED', 'FAILED', 'BLOCKED', 'CANCELLED', 'AWAITING_APPROVAL']),
  isolationTier: IsolationTier,
  verificationLevel: VerificationLevel.nullable(),   // min level across completed tasks; null unless status === 'COMPLETED'
  taskCounts: z.record(TaskState, z.number().int().nonnegative()),
  landedCommitSha: z.string().regex(/^[a-f0-9]{40}$/).nullable(),
  eventChainHead: z.object({ seq: z.number().int().nonnegative(), hash: Sha256Hex }).strict(),
  budgetSummary: BudgetStatusSummary.nullable(),
  durationMs: z.number().int().nonnegative(),
}).strict();
```

---

## 17. Complete SQLite DDL (`node:sqlite` · SQLite 3.50.4 · WAL · `STRICT`)

Connection initialization pragmas executed on every `DatabaseSync` open (`SC-DB-01`):

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA temp_store = MEMORY;
PRAGMA trusted_schema = OFF;
PRAGMA cell_size_check = ON;
```

Normative schema (`packages/database/src/migrations/0001_initial.sql`):

```sql
CREATE TABLE IF NOT EXISTS schema_migrations (
  version       INTEGER PRIMARY KEY,
  name          TEXT    NOT NULL,
  checksum_hex  TEXT    NOT NULL,
  applied_at    INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS projects (
  id              TEXT    PRIMARY KEY,
  name            TEXT    NOT NULL,
  root_realpath   TEXT    NOT NULL UNIQUE,
  default_branch  TEXT    NOT NULL,
  isolation_tier  TEXT    NOT NULL DEFAULT 'T1_RESTRICTED_ENV',
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS agent_profiles (
  id                  TEXT    PRIMARY KEY,
  display_name        TEXT    NOT NULL,
  adapter_id          TEXT    NOT NULL,
  provider            TEXT    NOT NULL,
  model               TEXT,
  roles_json          TEXT    NOT NULL,
  enabled             INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  max_concurrent      INTEGER NOT NULL DEFAULT 1 CHECK (max_concurrent >= 1),
  cost_model_json     TEXT    NOT NULL,
  settings_json       TEXT    NOT NULL,
  cooldown_until      INTEGER,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS workflow_runs (
  id                  TEXT    PRIMARY KEY,
  project_id          TEXT    NOT NULL REFERENCES projects(id),
  workflow_id         TEXT,
  goal                TEXT    NOT NULL,
  status              TEXT    NOT NULL CHECK (status IN ('RUNNING','COMPLETED','FAILED','BLOCKED','CANCELLED','AWAITING_APPROVAL')),
  isolation_tier      TEXT    NOT NULL,
  base_branch         TEXT    NOT NULL,
  base_commit_sha     TEXT    NOT NULL,
  integration_branch  TEXT    NOT NULL,
  landed_commit_sha   TEXT,
  started_at          INTEGER NOT NULL,
  ended_at            INTEGER
) STRICT;

CREATE TABLE IF NOT EXISTS tasks (
  id                    TEXT    PRIMARY KEY,
  project_id            TEXT    NOT NULL REFERENCES projects(id),
  workflow_run_id       TEXT    NOT NULL REFERENCES workflow_runs(id),
  key                   TEXT    NOT NULL,
  spec_json             TEXT    NOT NULL,
  spec_hash             TEXT    NOT NULL,
  state                 TEXT    NOT NULL CHECK (state IN (
    'CREATED','PLANNED','QUEUED','ASSIGNED','RUNNING','BLOCKED','RETRYING',
    'REVIEWING','VERIFYING','AWAITING_APPROVAL','COMPLETED','FAILED','CANCELLED'
  )),
  version               INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
  fencing_seq           INTEGER NOT NULL DEFAULT 0 CHECK (fencing_seq >= 0),
  attempt               INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  manual_requeue_count  INTEGER NOT NULL DEFAULT 0 CHECK (manual_requeue_count >= 0),
  priority              INTEGER NOT NULL DEFAULT 50,
  effective_priority    INTEGER NOT NULL DEFAULT 50,
  critical_path_len     INTEGER NOT NULL DEFAULT 0,
  created_seq           INTEGER NOT NULL,
  assigned_agent_id     TEXT    REFERENCES agent_profiles(id),
  lease_id              TEXT,
  verification_level    TEXT    CHECK (verification_level IS NULL OR verification_level IN (
    'AGENT_REPORTED_SUCCESS','PROCESS_EXITED_OK','TESTS_PASSED','INDEPENDENTLY_VERIFIED','HUMAN_APPROVED'
  )),
  blocked_reason        TEXT,
  last_error_json       TEXT,
  retry_not_before      INTEGER,
  cancel_requested_at   INTEGER,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,
  UNIQUE (workflow_run_id, key)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_tasks_sched
  ON tasks(state, effective_priority DESC, critical_path_len DESC, created_seq ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_tasks_run ON tasks(workflow_run_id, state);

CREATE TABLE IF NOT EXISTS dag_edges (
  workflow_run_id  TEXT NOT NULL REFERENCES workflow_runs(id),
  from_task_id     TEXT NOT NULL REFERENCES tasks(id),
  to_task_id       TEXT NOT NULL REFERENCES tasks(id),
  kind             TEXT NOT NULL DEFAULT 'HARD' CHECK (kind IN ('HARD', 'CONDITIONAL')),
  condition_json   TEXT,
  PRIMARY KEY (from_task_id, to_task_id),
  CHECK (from_task_id <> to_task_id)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_dag_edges_to ON dag_edges(to_task_id);

-- task_id is PRIMARY KEY: DB-enforced single active lease per task (CE-3)
CREATE TABLE IF NOT EXISTS leases (
  task_id             TEXT    PRIMARY KEY REFERENCES tasks(id),
  id                  TEXT    NOT NULL UNIQUE,
  worker_id           TEXT    NOT NULL,
  process_id          INTEGER NOT NULL,
  process_started_at  INTEGER NOT NULL,
  fencing_token       INTEGER NOT NULL CHECK (fencing_token > 0),
  acquired_at         INTEGER NOT NULL,
  heartbeat_at        INTEGER NOT NULL,
  expires_at          INTEGER NOT NULL,
  ttl_ms              INTEGER NOT NULL CHECK (ttl_ms >= 5000)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_leases_expires ON leases(expires_at);

CREATE TABLE IF NOT EXISTS attempts (
  id                   TEXT    PRIMARY KEY,
  task_id              TEXT    NOT NULL REFERENCES tasks(id),
  attempt              INTEGER NOT NULL CHECK (attempt >= 1),
  idempotency_key      TEXT    NOT NULL UNIQUE,
  agent_id             TEXT    NOT NULL REFERENCES agent_profiles(id),
  session_id           TEXT,
  worktree_id          TEXT,
  base_commit          TEXT    NOT NULL,
  checkpoint_commit    TEXT,
  agent_pid            INTEGER,
  agent_pid_started_at INTEGER,
  exit_code            INTEGER,
  exit_signal          TEXT,
  outcome              TEXT    NOT NULL CHECK (outcome IN ('IN_PROGRESS','EXITED','CRASHED','TIMED_OUT','CANCELLED','LEASE_LOST')),
  started_at           INTEGER,
  ended_at             INTEGER,
  UNIQUE (task_id, attempt)
) STRICT;

CREATE TABLE IF NOT EXISTS events (
  seq              INTEGER PRIMARY KEY AUTOINCREMENT,
  id               TEXT    NOT NULL UNIQUE,
  type             TEXT    NOT NULL,
  schema_version   INTEGER NOT NULL DEFAULT 1,
  occurred_at      INTEGER NOT NULL,
  project_id       TEXT    NOT NULL REFERENCES projects(id),
  workflow_run_id  TEXT,
  task_id          TEXT,
  actor_json       TEXT    NOT NULL,
  payload_json     TEXT    NOT NULL,
  trust            TEXT    NOT NULL CHECK (trust IN ('CONTROL_PLANE','UNTRUSTED_REPO','UNTRUSTED_AGENT_OUTPUT','UNTRUSTED_EXTERNAL')),
  prev_hash        TEXT    NOT NULL,
  hash             TEXT    NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_events_run_seq ON events(workflow_run_id, seq);
CREATE INDEX IF NOT EXISTS idx_events_task_seq ON events(task_id, seq);

CREATE TRIGGER IF NOT EXISTS trg_events_no_update
BEFORE UPDATE ON events
BEGIN
  SELECT RAISE(ABORT, 'events table is append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_events_no_delete
BEFORE DELETE ON events
BEGIN
  SELECT RAISE(ABORT, 'events table is append-only');
END;

CREATE TABLE IF NOT EXISTS checkpoints (
  id               TEXT    PRIMARY KEY,
  project_id       TEXT    NOT NULL REFERENCES projects(id),
  workflow_run_id  TEXT,
  kind             TEXT    NOT NULL CHECK (kind IN ('PERIODIC','RUN_BOUNDARY','BUDGET_PAUSE','MANUAL','PRE_LANDING')),
  last_event_seq   INTEGER NOT NULL,
  last_event_hash  TEXT    NOT NULL,
  tasks_digest     TEXT    NOT NULL,
  snapshot_json    TEXT    NOT NULL,
  created_at       INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS artifacts (
  id          TEXT    PRIMARY KEY,
  project_id  TEXT    NOT NULL REFERENCES projects(id),
  task_id     TEXT    REFERENCES tasks(id),
  attempt_id  TEXT    REFERENCES attempts(id),
  kind        TEXT    NOT NULL,
  rel_path    TEXT    NOT NULL,
  sha256      TEXT    NOT NULL,
  bytes       INTEGER NOT NULL CHECK (bytes >= 0),
  trust       TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  UNIQUE (task_id, attempt_id, kind, sha256)
) STRICT;

CREATE TABLE IF NOT EXISTS verifications (
  id                  TEXT    PRIMARY KEY,
  task_id             TEXT    NOT NULL REFERENCES tasks(id),
  attempt_id          TEXT    NOT NULL REFERENCES attempts(id),
  gates_json          TEXT    NOT NULL,
  final_decision      TEXT    NOT NULL CHECK (final_decision IN ('ACCEPT','REWORK','REJECT')),
  verification_level  TEXT    NOT NULL CHECK (verification_level IN (
    'AGENT_REPORTED_SUCCESS','PROCESS_EXITED_OK','TESTS_PASSED','INDEPENDENTLY_VERIFIED','HUMAN_APPROVED'
  )),
  required_level      TEXT    NOT NULL,
  rework_instructions TEXT,
  report_sha256       TEXT    NOT NULL,
  decided_at          INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS approvals (
  id                        TEXT    PRIMARY KEY,
  project_id                TEXT    NOT NULL REFERENCES projects(id),
  workflow_run_id           TEXT    NOT NULL REFERENCES workflow_runs(id),
  task_id                   TEXT    NOT NULL REFERENCES tasks(id),
  kind                      TEXT    NOT NULL CHECK (kind IN ('PERMISSION_GRANT','COMPLETION_SIGNOFF','WORKFLOW_GATE','ISOLATION_DOWNGRADE')),
  requested_permissions_json TEXT   NOT NULL,
  reason                    TEXT    NOT NULL,
  diff_artifact_id          TEXT,
  verification_id           TEXT,
  status                    TEXT    NOT NULL CHECK (status IN ('PENDING','APPROVED','REWORK_REQUESTED','DENIED','EXPIRED')),
  decided_by_json           TEXT,
  decision_note             TEXT,
  requested_at              INTEGER NOT NULL,
  expires_at                INTEGER NOT NULL,
  decided_at                INTEGER
) STRICT;

CREATE TABLE IF NOT EXISTS routing_decisions (
  id              TEXT    PRIMARY KEY,
  task_id         TEXT    NOT NULL REFERENCES tasks(id),
  role            TEXT    NOT NULL,
  policy          TEXT    NOT NULL,
  chosen_agent_id TEXT,
  decision_json   TEXT    NOT NULL,
  inputs_digest   TEXT    NOT NULL,
  decided_at      INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS benchmark_runs (
  id                  TEXT    PRIMARY KEY,
  case_id             TEXT    NOT NULL,
  category            TEXT    NOT NULL,
  agent_id            TEXT    NOT NULL REFERENCES agent_profiles(id),
  adapter_version     TEXT    NOT NULL,
  model               TEXT,
  duration_ms         INTEGER NOT NULL,
  final_decision      TEXT    NOT NULL,
  verification_level  TEXT    NOT NULL,
  gate_outcomes_json  TEXT    NOT NULL,
  usage_json          TEXT    NOT NULL,
  success             INTEGER NOT NULL CHECK (success IN (0, 1)),
  is_demo             INTEGER NOT NULL DEFAULT 0 CHECK (is_demo IN (0, 1)),
  started_at          INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_bench_agent_cat ON benchmark_runs(agent_id, category, is_demo);

CREATE TABLE IF NOT EXISTS worktrees (
  id                TEXT    PRIMARY KEY,
  project_id        TEXT    NOT NULL REFERENCES projects(id),
  workflow_run_id   TEXT    NOT NULL REFERENCES workflow_runs(id),
  task_id           TEXT    NOT NULL REFERENCES tasks(id),
  attempt_id        TEXT    NOT NULL REFERENCES attempts(id),
  path              TEXT    NOT NULL,
  branch_name       TEXT    NOT NULL UNIQUE,
  base_branch       TEXT    NOT NULL,
  base_commit_sha   TEXT    NOT NULL,
  head_commit_sha   TEXT,
  landed_commit_sha TEXT,
  isolation_tier    TEXT    NOT NULL,
  state             TEXT    NOT NULL CHECK (state IN ('PROVISIONING','ACTIVE','FROZEN','LANDED','DISCARDED','CONFLICTED')),
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS ownership_locks (
  workflow_run_id TEXT    NOT NULL REFERENCES workflow_runs(id),
  task_id         TEXT    NOT NULL REFERENCES tasks(id),
  lease_id        TEXT    NOT NULL,
  mode            TEXT    NOT NULL CHECK (mode IN ('READ','WRITE')),
  glob            TEXT    NOT NULL,
  acquired_at     INTEGER NOT NULL,
  PRIMARY KEY (workflow_run_id, task_id, mode, glob)
) STRICT;

CREATE TABLE IF NOT EXISTS memory_entries (
  row_id              INTEGER PRIMARY KEY AUTOINCREMENT,
  id                  TEXT    NOT NULL UNIQUE,
  project_id          TEXT    NOT NULL REFERENCES projects(id),
  category            TEXT    NOT NULL,
  scope               TEXT    NOT NULL CHECK (scope IN ('PROJECT','WORKFLOW_RUN','TASK')),
  workflow_run_id     TEXT,
  task_id             TEXT,
  key                 TEXT    NOT NULL,
  version             INTEGER NOT NULL CHECK (version >= 1),
  supersedes_version  INTEGER,
  title               TEXT    NOT NULL,
  body                TEXT    NOT NULL,
  summary_compressed  TEXT,
  tags_text           TEXT    NOT NULL,
  source_refs_json    TEXT    NOT NULL,
  trust               TEXT    NOT NULL,
  token_estimate      INTEGER NOT NULL,
  content_sha256      TEXT    NOT NULL,
  created_by_json     TEXT    NOT NULL,
  created_at          INTEGER NOT NULL,
  deleted_at          INTEGER,
  UNIQUE (project_id, scope, key, version)
) STRICT;

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  title,
  body,
  summary_compressed,
  tags_text,
  content='memory_entries',
  content_rowid='row_id',
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS handoff_packages (
  id              TEXT    PRIMARY KEY,
  project_id      TEXT    NOT NULL REFERENCES projects(id),
  workflow_run_id TEXT    NOT NULL REFERENCES workflow_runs(id),
  task_id         TEXT    NOT NULL REFERENCES tasks(id),
  from_attempt    INTEGER NOT NULL,
  to_attempt      INTEGER NOT NULL,
  reason          TEXT    NOT NULL,
  package_json    TEXT    NOT NULL,
  package_sha256  TEXT    NOT NULL,
  created_at      INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS budget_policies (
  id                          TEXT    PRIMARY KEY,
  project_id                  TEXT    NOT NULL REFERENCES projects(id),
  scope                       TEXT    NOT NULL CHECK (scope IN ('PROJECT','WORKFLOW_RUN','TASK','AGENT')),
  target_id                   TEXT    NOT NULL,
  hard_cap_usd                REAL,
  soft_warn_ratio             REAL    NOT NULL DEFAULT 0.8,
  hard_cap_tokens             INTEGER,
  on_hard_cap                 TEXT    NOT NULL DEFAULT 'AUTO_PAUSE_CHECKPOINT',
  count_estimated_towards_cap INTEGER NOT NULL DEFAULT 1 CHECK (count_estimated_towards_cap IN (0, 1)),
  created_at                  INTEGER NOT NULL,
  updated_at                  INTEGER NOT NULL,
  UNIQUE (project_id, scope, target_id)
) STRICT;

CREATE TABLE IF NOT EXISTS budget_ledger (
  id               TEXT    PRIMARY KEY,
  project_id       TEXT    NOT NULL REFERENCES projects(id),
  workflow_run_id  TEXT    NOT NULL REFERENCES workflow_runs(id),
  task_id          TEXT    NOT NULL REFERENCES tasks(id),
  attempt_id       TEXT    NOT NULL UNIQUE REFERENCES attempts(id),
  agent_id         TEXT    NOT NULL REFERENCES agent_profiles(id),
  input_tokens     INTEGER,
  output_tokens    INTEGER,
  cost_usd         REAL,
  provenance       TEXT    NOT NULL CHECK (provenance IN ('MEASURED','ESTIMATED','USER_CONFIGURED','UNKNOWN')),
  calculation_note TEXT    NOT NULL,
  recorded_at      INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS installed_skills (
  id               TEXT    PRIMARY KEY,
  version          TEXT    NOT NULL,
  trust_tier       TEXT    NOT NULL CHECK (trust_tier IN ('BUILTIN','LOCAL_VERIFIED','EXTERNAL_PINNED','UNVERIFIED')),
  manifest_json    TEXT    NOT NULL,
  manifest_sha256  TEXT    NOT NULL,
  installed_at     INTEGER NOT NULL
) STRICT;
```

---

## 18. Schema Versioning & Migrations

1. **Forward-only numbered SQL migrations:** `packages/database/src/migrations/0001_initial.sql`, `0002_*.sql`, each applied inside `BEGIN IMMEDIATE ... COMMIT` and recorded in `schema_migrations` with its SHA-256 digest.
2. **Checksum immutability:** On startup, `@nexaforge/database` verifies every already-applied migration file's SHA-256 matches `schema_migrations.checksum_hex`; tampering or accidental edit of a historical migration fails fast (`E_INTERNAL`, exit `3`).
3. **Pre-migration backup:** Before applying pending migrations to a non-empty DB, `@nexaforge/database` runs `VACUUM INTO '<db>.bak.<version>'` so rollback is always lossless.
4. **Event payload compatibility:** `events.schema_version` starts at `1`. Upcasters in `@nexaforge/contracts` are pure total functions `(v1 -> v2)` tested with golden fixtures so historical audit bundles remain verifiable across minor/major releases.
