# NexaForge — Architecture Report

- **Project:** NexaForge (*"Kubernetes for AI Coding Agents — One project. Multiple AI agents. Verifiable results."*)
- **License:** `Apache-2.0`
- **Runtime Baseline:** Node.js `>= 24.0.0` (verified on `v24.11.0` with native built-in `node:sqlite` `DatabaseSync` / SQLite `3.50.4`), `pnpm@9.15.9`, Git `>= 2.38` (verified on `2.51.0.windows.1`), React `19.3.1`, Vite `7.3.8`, Tailwind CSS `4.3.5`
- **Normative Architecture Documents:** `docs/PRD.md`, `docs/ARCHITECTURE.md`, `docs/DATA_CONTRACTS.md`, `docs/adr/ADR-001..004.md`

---

## 1. Architectural Thesis & Core Invariants

NexaForge separates **probabilistic AI code generation** from **deterministic control-plane governance**. LLMs and external CLI coding agents act strictly as untrusted worker pods inside isolated Git worktrees; they never mutate task state, bypass scope locks, self-certify test execution, or merge directly into the integration branch.

Five non-negotiable invariants govern the entire system:

1. **Deterministic Non-LLM Control Plane (`ADR-002`):** Task scheduling, topological DAG resolution, lease acquisition (`BEGIN IMMEDIATE`), fencing-token concurrency control, retry backoff, and state transitions (`T01..T40`) are 100% deterministic TypeScript + SQLite logic.
2. **"No Evidence, No Completion" (`ADR-003`):** `COMPLETED` is reachable **only** via `T29` (`SYSTEM(verifier)` after `G8_FINAL_DECISION = ACCEPT` at `>= INDEPENDENTLY_VERIFIED`) or `T36` (`HUMAN` approval yielding `HUMAN_APPROVED`). Agent exit code `0` (`PROCESS_EXITED_OK`) and agent text claims (`AGENT_REPORTED_SUCCESS`) are **never** conflated with verified completion.
3. **Zero Native Compilation Fragility (`ADR-001`):** Persistence, WAL concurrency, `STRICT` schema enforcement, append-only `events` triggers, and `FTS5` BM25 full-text memory run natively on Node.js 24's built-in `node:sqlite` (`DatabaseSync`), eliminating `node-gyp` / C++ toolchain failures across Windows, Linux, and macOS.
4. **Honest Isolation & Capability Disclosure (`ADR-004`, `SECURITY.md`):** Git worktrees (`T0_WORKTREE` and default `T1_RESTRICTED_ENV`) are explicitly disclosed in contracts, CLI, Studio UI, and docs as **working-copy separation + env/binary allowlisting (`isSecuritySandbox: false`)**, never falsely marketed as an OS kernel sandbox (`T2_CONTAINER` fails closed with `E_ADAPTER_UNSUPPORTED` until container runtime execution is enabled). Similarly, absent host `cargo`/`rustc` is reported honestly as `RUST_TOOLCHAIN_NOT_INSTALLED` while the Node-native loopback `StudioServer` and `DesktopAppLauncher` run natively.
5. **Strict Acyclic Monorepo Layering (`L0 -> L5`):** Every workspace dependency satisfies `tier(importer) > tier(dependency)`, continuously enforced in CI by `scripts/check-dep-graph.mjs` across all **32 workspace projects** (`0` cycles, `0` upward/lateral tier violations).

---

## 2. Enforced 32-Project Monorepo Dependency DAG (`L0 -> L5`)

```mermaid
flowchart TD
  L0["L0 (Tier 0): @nexaforge/contracts"]
  L1a["L1a (Tier 10): @nexaforge/security"]
  L1b["L1b (Tier 11): @nexaforge/telemetry"]
  L1c["L1c (Tier 12): @nexaforge/event-bus"]
  L1d["L1d (Tier 13): @nexaforge/database"]
  L2a["L2a (Tier 20): @nexaforge/sandbox"]
  L2b["L2b (Tier 21–22): workspace · registry · memory · budget · benchmark · skills · workflows"]
  L3["L3 (Tier 30): scheduler · verifier · router"]
  L4a["L4a (Tier 40): @nexaforge/sdk"]
  L4b["L4b (Tier 41): 8 Adapters (mock · codex · antigravity · claude-code · gemini · opencode · cursor · ollama)"]
  L4c["L4c (Tier 42): @nexaforge/core (ForgeOrchestrator + Loopback StudioServer)"]
  L5["L5 (Tier 50–52): apps/cli · apps/web · apps/desktop · examples/custom-{adapter,workflow}-plugin"]

  L0 --> L1a --> L1b --> L1c --> L1d --> L2a --> L2b --> L3 --> L4a --> L4b --> L4c --> L5
```

| Tier | Numeric Rank | Workspace Package(s) | Responsibility |
|---|---|---|---|
| **L0** | `0` | `@nexaforge/contracts` | Zero-internal-dep Zod schemas, ULIDs, SHA-256 canonical JSON, 13 states, 40 transitions, 8 gates, 5 levels, 29 `ErrorCode`s |
| **L1a** | `10` | `@nexaforge/security` | `resolveInside`, `safeSpawn` (`shell: false`), `.cmd` unwrapping, `killProcessTree`, 17-rule secret redactor, `TrustEnvelope`, Studio auth |
| **L1b** | `11` | `@nexaforge/telemetry` | Secret-redacting & ANSI/OSC-stripping structured logger + default-OFF local metrics (`telemetryEnabled: false`) |
| **L1c** | `12` | `@nexaforge/event-bus` | Post-commit typed pub/sub outbox with isolated subscriber error handling |
| **L1d** | `13` | `@nexaforge/database` | `node:sqlite` WAL manager, `0001_initial.sql` (29 `STRICT` tables + `memory_fts` `FTS5`), trigger-protected SHA-256 hash-chained `EventStore` |
| **L2a** | `20` | `@nexaforge/sandbox` | `ProcessSupervisor` (`T1_RESTRICTED_ENV`), elevation check, fail-closed `T2_CONTAINER` guard, bounded output collector |
| **L2b** | `21–22` | `workspace`, `registry`, `memory`, `budget`, `benchmark`, `skills`, `workflows` | Hardened Git worktrees & `merge-tree --write-tree`, neutral agent profiles, `FTS5` memory & `HandoffPackage`, provenance budget, 13-category Wilson benchmarks, SHA-256 skills, 10 workflow templates |
| **L3** | `30` | `scheduler`, `verifier`, `router` | 13-state `TaskStateMachine` + Kahn `DagEngine` + `LeaseManager`; 8-Gate `ForgeVerifier`; 11-dimension explainable `ForgeRouter` |
| **L4a–b** | `40–41` | `@nexaforge/sdk`, `adapters/{mock,codex,antigravity,claude-code,gemini,opencode,cursor,ollama}` | 10-method `AgentAdapter` SDK + conformance harness + 8 concrete CLI/HTTP adapters |
| **L4c** | `42` | `@nexaforge/core` | `ForgeOrchestrator`, `TaskDecomposer`, `SerializedLandingMutex`, tamper-evident audit bundles, loopback `StudioServer` (`127.0.0.1:7420`) |
| **L5** | `50–52` | `apps/cli`, `apps/web`, `apps/desktop`, `examples/custom-{adapter,workflow}-plugin` | 18-command CLI, 14-view React 19 Studio SPA, Tauri v2 + Node-native desktop launcher, external zero-Core-edit plugins (+ standalone `examples/sample-buggy-repo` target fixture) |

---

## 3. Formal 13-State Task Lifecycle & 8-Gate Verification Pipeline

### 3.1 13 Task States & 40 Guarded Transitions (`T01..T40`)
- **Non-Terminal States (10):** `CREATED`, `PLANNED`, `QUEUED`, `ASSIGNED`, `RUNNING`, `BLOCKED`, `RETRYING`, `REVIEWING`, `VERIFYING`, `AWAITING_APPROVAL`.
- **Terminal States (3):** `COMPLETED`, `FAILED`, `CANCELLED`.
- **Concurrency & Recovery Guarantees:**
  - Lease claims execute inside `BEGIN IMMEDIATE` transactions against `leases(task_id PRIMARY KEY)` with optimistic `tasks.version` CAS (`E_VERSION_CONFLICT`) and monotonic `fencing_token` (`E_LEASE_EXPIRED`).
  - Attempts carry deterministic `UNIQUE(idempotency_key)` (`sha256(task_id|attempt|input_hash)`) preventing duplicate execution on retry.
  - Crash recovery (`reclaimExpiredLeases` + `resumeRun`) terminates orphan process trees by PID + start-time check, discards dirty worktrees, reclaims expired `ASSIGNED`/`RUNNING` leases, and resumes from SQLite WAL without re-executing `COMPLETED` upstream tasks (`S7`).

### 3.2 5 Ordinal Verification Levels & 8 Sequential Gates (`GATE_ORDER`)
- **5 Distinct Ordinal `VerificationLevel`s (Never Conflated):**
  `0: AGENT_REPORTED_SUCCESS` < `1: PROCESS_EXITED_OK` < `2: TESTS_PASSED` < `3: INDEPENDENTLY_VERIFIED` < `4: HUMAN_APPROVED`.
- **8 Verification Gates (`@nexaforge/verifier`):**
  1. `G1_EXECUTION_PROOF`: Validates real `Attempt` timestamps, exit status, dead child PID, SHA-256 artifact digests, and non-empty diff on write tasks.
  2. `G2_FILE_SCOPE`: Validates every touched path against `ownership.write` globs, rejecting protected paths, Git symlink/submodule modes (`120000`/`160000`), and path escapes (`S2`).
  3. `G3_TEST_EXECUTION`: Runs diff-based anti-test-tamper inspection first (blocking deleted tests, `.skip`/`.only`, `--passWithNoTests`, or removed assertions) and executes `verification.commands` via `ProcessSupervisor` (`shell: false`) (`S1`).
  4. `G4_REGRESSION`: Executes regression suites / hidden property checks or baseline pass-count comparisons (`M0-N3`).
  5. `G5_SECURITY_SCAN`: Risk-tiered scan (`LOW`..`CRITICAL`) for leaked secrets (`scanForSecrets`), OS-security weakening patterns, prompt-injection signals, and ungranted permissions.
  6. `G6_INDEPENDENT_REVIEW`: Enforces `reviewerAgentId !== authorAgentId` (`M0-N2`) and `SC-PI-04` advisory-monotonic clamping (`SAME_MODEL` caps level at `TESTS_PASSED`); dedicated `kind: "REVIEW"` workflow nodes synthesize & persist structural `ReviewReport` attestations when deterministic gates pass.
  7. `G7_ACCEPTANCE_CRITERIA`: Evaluates `COMMAND`, `FILE_EXISTS`, `FILE_CONTAINS`, `ARTIFACT_SCHEMA`, and `REVIEWER_CHECK` criteria against real disk/process outputs.
  8. `G8_FINAL_DECISION`: Computes deterministic `ACCEPT` / `REWORK` / `REJECT`, routes `HIGH`/`CRITICAL` risk tasks to `AWAITING_APPROVAL`, and persists tamper-evident records to `verifications` and `events`.

---

## 4. Subsystems, Persistence & Operator Surfaces

1. **SQLite WAL Persistence & Tamper-Evident Audit Chain (`@nexaforge/database`, `@nexaforge/core`):**
   - `29` `STRICT` tables + `memory_fts` (`FTS5` `unicode61 remove_diacritics 2`) + `BEFORE UPDATE` / `BEFORE DELETE` triggers forbidding mutation of `events`.
   - Every event chains `event_hash = sha256(prev_hash | canonicalJson(record))` from `GENESIS_EVENT_HASH`; `exportAuditBundle` and `verifyAuditBundle` (`nexaforge verify --audit`) verify both the SHA-256 event chain and artifact digests while enforcing `enforceSecretFreeExport`.
2. **Explainable Multi-Criteria Router & Honest Benchmarks (`@nexaforge/registry`, `@nexaforge/router`, `@nexaforge/benchmark`):**
   - Scores eligible agents across 11 dimensions (`QUALITY_FIRST`, `COST_FIRST`, `BALANCED`, `CUSTOM`) with neutral `UNRATED` priors by default (zero hardcoded vendor bias; `DEMO` fixture scores require explicit `--include-demo` and never influence production routing).
   - On `E_QUOTA_EXHAUSTED` (`S5`), applies compliant provider cooldown windows and generates a secret-free `HandoffPackage` for a cross-provider fallback agent without violating provider rate limits or ToS.
3. **Loopback Forge Studio (`@nexaforge/web`, `@nexaforge/desktop`) & 18-Command CLI (`@nexaforge/cli`):**
   - `StudioServer` binds strictly to `127.0.0.1` (refusing `0.0.0.0` with `E_PERMISSION_DENIED`), enforces CSPRNG Bearer / `HttpOnly; SameSite=Strict` session auth plus `Host` & `Origin` DNS-rebinding/CSRF guards, streams 57-channel SSE updates, and serves all 14 Studio views in Light and Dark themes.
   - `examples/custom-adapter-plugin` and `examples/custom-workflow-plugin` prove external developers can add custom 10-method `AgentAdapter`s, SHA-256-pinned `Skill`s, and multi-agent `WorkflowDefinition`s with **zero edits to `@nexaforge/core`**.
