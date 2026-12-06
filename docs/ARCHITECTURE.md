# NexaForge — System Architecture (Normative)

> **Tagline:** *"Kubernetes for AI Coding Agents — One project. Multiple AI agents. Verifiable results."*
> **License:** `Apache-2.0` · **Status:** Wave 0 Normative Architecture · **Owner:** `@architect`
> **Companion Specifications:** [PRD.md](./PRD.md) · [DATA_CONTRACTS.md](./DATA_CONTRACTS.md) · [ADR-001](./adr/ADR-001-monorepo-and-node-sqlite.md) · [ADR-002](./adr/ADR-002-deterministic-dag-and-state-machine.md) · [ADR-003](./adr/ADR-003-evidence-driven-verification.md) · [ADR-004](./adr/ADR-004-desktop-tauri2-and-local-studio-server.md) · `docs/security/THREAT_MODEL.md` · `docs/security/SECURITY_CONTROLS_SPEC.md` · `docs/testing/TEST_STRATEGY.md`

---

## 1. Architectural Principles

1. **Deterministic Control Plane vs. Untrusted AI Execution Plane:** Schedulers, DAG dependency admission, task state transitions, file-ownership locks, verification gates (G1–G8), secret scrubbing, and budget caps are **100% deterministic TypeScript + SQLite state machines**. LLMs and external CLI agents run strictly inside the untrusted execution plane (`UNTRUSTED_AGENT_OUTPUT`) and have zero authority to transition states or mark work `COMPLETED`.
2. **"No Evidence, No Completion":** Completion (`COMPLETED`) is reachable exclusively through `@nexaforge/verifier` (`T29` / `T30 -> T36`) after real execution proof, scope confinement, NexaForge-run test suites, regression checks, security scans, independent cross-agent review, and acceptance-criteria validation.
3. **Strict Acyclic Layered Monorepo:** Every workspace package belongs to exactly one topological tier (`L0` through `L5`). Cross-tier imports point strictly downward (`L5 -> L4 -> L3 -> L2 -> L1 -> L0`); same-tier circular imports are forbidden and rejected by CI (`madge --circular` + TypeScript Project References `tsc -b`).
4. **Zero-Native-Compilation Local-First Persistence:** Built on Node.js `v24+` built-in `node:sqlite` (`DatabaseSync` with bundled SQLite `3.50.4`, WAL mode, `STRICT` tables, triggers, and native **FTS5**), eliminating `node-gyp`/Visual Studio C++ build failures on Windows while delivering ACID `BEGIN IMMEDIATE` leases and a hash-chained append-only event log.
5. **Capability & Isolation Honesty:** Unsupported adapter features explicitly report `UNSUPPORTED` (`E_ADAPTER_UNSUPPORTED`). Git worktrees (`T0_WORKTREE` / `T1_RESTRICTED_ENV`) are disclosed everywhere as working-copy separation — **not** an OS security sandbox — with opt-in `T2_CONTAINER` (Docker/Podman) for preventive containment.

---

## 2. High-Level System Topology

```mermaid
flowchart TD
    subgraph L5["Layer 5 — User Applications (apps/*)"]
        CLI["apps/cli (Forge CLI · 18 commands)"]
        WEB["apps/web (Forge Studio · 14 views · Dark/Light)"]
        DSK["apps/desktop (Tauri 2 Shell + Local Launcher)"]
    end

    subgraph L4["Layer 4 — Orchestration Facade, SDK & Adapters"]
        CORE["@nexaforge/core (Control-Plane Facade, Recovery & Loopback HTTP/SSE Server)"]
        SDK["@nexaforge/sdk (Unified Adapter SDK & Conformance Harness)"]
        ADP["packages/adapters/* (mock, codex, antigravity, claude-code, gemini, opencode, cursor, ollama)"]
    end

    subgraph L3["Layer 3 — Decision & Gate Engines"]
        SCH["@nexaforge/scheduler (Deterministic DAG, Priority Queue, Leases, Deadlock Detector)"]
        RTR["@nexaforge/router (QUALITY_FIRST / COST_FIRST / BALANCED / CUSTOM + Compliant Fallback)"]
        VER["@nexaforge/verifier (Forge Verify · 8 Gates · 5 Ordinal Levels)"]
    end

    subgraph L2["Layer 2 — Domain Subsystems"]
        WSP["@nexaforge/workspace (Git Worktrees, Ownership Locks, Merge-Tree Conflict Check, Rollback)"]
        SBX["@nexaforge/sandbox (T1 Restricted Process Runner, PID-Tree Kill, Opt-in T2 Container)"]
        MEM["@nexaforge/memory (SQLite FTS5, Versioning, Compression, Secret-Free Handoff)"]
        BUD["@nexaforge/budget (Provenance Ledger & Auto-Pause Checkpoints)"]
        BMK["@nexaforge/benchmark (13 Categories · Wilson Lower Bound · Provenance Badges)"]
        SKL["@nexaforge/skills (SHA-256 Pinned Manifests & Permission Grants)"]
        WFL["@nexaforge/workflows (10 Built-in Multi-Agent DAG Templates)"]
        REG["@nexaforge/registry (Agent Profile & Adapter Capability Registry)"]
    end

    subgraph L1["Layer 1 — Infrastructure Primitives"]
        DB["@nexaforge/database (node:sqlite WAL, Migrations, Append-Only Event Store)"]
        BUS["@nexaforge/event-bus (Typed Transactional Outbox Subscriber Bus)"]
        SEC["@nexaforge/security (resolveInside, Safe Spawn, Secret Redactor, Trust Labels, Loopback Auth)"]
        TEL["@nexaforge/telemetry (Redacted Structured Logger · External Telemetry OFF by Default)"]
    end

    subgraph L0["Layer 0 — Zero-Internal-Dep Foundation"]
        CON["@nexaforge/contracts (Zod Schemas, 13 TaskStates, 8 Gates, Error Model, Types)"]
    end

    CLI --> CORE
    WEB -->|HTTP + SSE 127.0.0.1:7420 Bearer Auth| CORE
    DSK --> WEB
    DSK --> CORE
    CORE --> SCH & RTR & VER & SDK & ADP
    ADP --> SDK & SBX & SEC & TEL & CON
    SDK --> SEC & TEL & CON
    SCH --> WSP & BUD & REG & DB & BUS & SEC & TEL & CON
    RTR --> BMK & BUD & REG & MEM & DB & SEC & TEL & CON
    VER --> WSP & SBX & SKL & DB & BUS & SEC & TEL & CON
    WSP & SBX & MEM & BUD & BMK & SKL & WFL & REG --> DB & BUS & SEC & TEL & CON
    DB & BUS & SEC & TEL --> CON
```

---

## 3. Monorepo Layout & Strict Acyclic Package Dependency Graph

> **Wave 0 Directory Rule:** In Wave 0, only specification, ADR, security, testing, research, verification, and `.nexaforge/*` coordination files exist on disk. Package folders under `packages/*`, `apps/*`, and `examples/*` are created **only when real implementation code lands** in Waves 1–5 (zero empty placeholder directories).

### 3.1 Planned Repository Layout (Waves 1–6)

```text
NexaForge/
├── .gitignore
├── LICENSE                                  # Apache-2.0 (Wave 1)
├── SECURITY.md                              # Vulnerability disclosure & guarantees (Wave 0)
├── ROADMAP.md                               # Wave 0–6 execution plan (Wave 0)
├── package.json                             # pnpm workspace root, engines: node >=24.0.0 (Wave 1)
├── pnpm-workspace.yaml                      # packages/*, packages/adapters/*, apps/*, examples/* (Wave 1)
├── tsconfig.base.json                       # strict, noUncheckedIndexedAccess, exactOptionalPropertyTypes (Wave 1)
├── .nexaforge/                              # Project self-tracking state & checkpoints (Wave 0+)
│   ├── PROJECT_STATE.json
│   ├── TASK_REGISTRY.json
│   ├── AGENT_ASSIGNMENTS.json
│   ├── FILE_OWNERSHIP.json
│   ├── CHECKPOINT.md
│   ├── NEXT_ACTIONS.md
│   └── BLOCKERS.md
├── docs/
│   ├── PRD.md
│   ├── ARCHITECTURE.md
│   ├── DATA_CONTRACTS.md
│   ├── adr/
│   │   ├── ADR-001-monorepo-and-node-sqlite.md
│   │   ├── ADR-002-deterministic-dag-and-state-machine.md
│   │   ├── ADR-003-evidence-driven-verification.md
│   │   └── ADR-004-desktop-tauri2-and-local-studio-server.md
│   ├── research/                            # Competitor, CLI tech, license, differentiation
│   ├── security/                            # STRIDE + AGT threat model & SC-* controls spec
│   └── testing/                             # 9-category TEST_STRATEGY & ACCEPTANCE_SCENARIOS
├── packages/
│   ├── contracts/                           # L0: @nexaforge/contracts
│   ├── database/                            # L1: @nexaforge/database
│   ├── event-bus/                           # L1: @nexaforge/event-bus
│   ├── security/                            # L1: @nexaforge/security
│   ├── telemetry/                           # L1: @nexaforge/telemetry
│   ├── workspace/                           # L2: @nexaforge/workspace
│   ├── sandbox/                             # L2: @nexaforge/sandbox
│   ├── memory/                              # L2: @nexaforge/memory
│   ├── budget/                              # L2: @nexaforge/budget
│   ├── benchmark/                           # L2: @nexaforge/benchmark
│   ├── skills/                              # L2: @nexaforge/skills
│   ├── workflows/                           # L2: @nexaforge/workflows
│   ├── registry/                            # L2: @nexaforge/registry
│   ├── router/                              # L3: @nexaforge/router
│   ├── verifier/                            # L3: @nexaforge/verifier
│   ├── scheduler/                           # L3: @nexaforge/scheduler
│   ├── sdk/                                 # L4a: @nexaforge/sdk
│   ├── adapters/                            # L4b: @nexaforge/adapter-{mock,codex,antigravity,claude-code,gemini,opencode,cursor,ollama}
│   └── core/                                # L4c: @nexaforge/core (orchestrator + loopback Studio HTTP/SSE API)
├── apps/
│   ├── cli/                                 # L5: nexaforge CLI binary (18 canonical commands)
│   ├── web/                                 # L5: Forge Studio UI (14 views, dark/light, zero fake data)
│   └── desktop/                             # L5: Tauri 2 wrapper + cargo-optional local launcher
├── examples/
│   └── sample-buggy-repo/                   # Mandatory acceptance target repository (M0 + S1..S8)
└── reports/
    └── WAVE_0_VERIFICATION.md               # Independent @verifier gate reports
```

### 3.2 Topological Tier Table (Zero Cycles Guaranteed by Strict Partial Order)

Every internal dependency `(A -> B)` MUST satisfy `tier(A) > tier(B)` (with sub-tiers `4a < 4b < 4c` inside Layer 4):

| Tier | Package(s) | Allowed Internal `@nexaforge/*` Dependencies |
|---|---|---|
| **L0** | `@nexaforge/contracts` | *None* (external runtime dep: `zod` only) |
| **L1a** | `@nexaforge/security` | `contracts` |
| **L1b** | `@nexaforge/telemetry` | `contracts`, `security` |
| **L1c** | `@nexaforge/event-bus` | `contracts`, `security`, `telemetry` |
| **L1d** | `@nexaforge/database` | `contracts`, `security`, `telemetry` |
| **L2** | `@nexaforge/workspace`, `sandbox`, `memory`, `budget`, `benchmark`, `skills`, `workflows`, `registry` | `L0` + `L1*` only (`sandbox` MAY precede `workspace` as `L2a -> L2b` if workspace uses process helpers; no peer cycles) |
| **L3** | `@nexaforge/router`, `@nexaforge/verifier`, `@nexaforge/scheduler` | `L0` + `L1*` + `L2*` only (zero imports between `router`, `verifier`, and `scheduler`) |
| **L4a** | `@nexaforge/sdk` | `contracts`, `security`, `telemetry`, `sandbox` |
| **L4b** | `@nexaforge/adapter-*` (`mock`, `codex`, `antigravity`, `claude-code`, `gemini`, `opencode`, `cursor`, `ollama`) | `contracts`, `sdk`, `security`, `telemetry`, `sandbox` |
| **L4c** | `@nexaforge/core` | `L0` + `L1*` + `L2*` + `L3*` + `sdk` + `adapter-*` |
| **L5** | `apps/cli`, `apps/web`, `apps/desktop` | `contracts`, `core` (`apps/web` imports types/schemas from `contracts` only; talks to `core` over HTTP/SSE; `apps/desktop` wraps `core` + `apps/web`) |

Because `tier` is a strict total order on tier numbers (`0 < 1a < 1b < 1c < 1d < 2a < 2b < 3 < 4a < 4b < 4c < 5`), **a dependency cycle is mathematically impossible** so long as the lint rule (`scripts/check-dep-graph.mjs`) verifies `tier(importer) > tier(imported)` on every `package.json` and TypeScript import.

---

## 4. Core Engine Lifecycle & Control Flow

### 4.1 13-State Task Machine & Optimistic Concurrency
Defined normatively in `DATA_CONTRACTS.md` §3 (`CREATED`, `PLANNED`, `QUEUED`, `ASSIGNED`, `RUNNING`, `BLOCKED`, `RETRYING`, `REVIEWING`, `VERIFYING`, `AWAITING_APPROVAL`, `COMPLETED`, `FAILED`, `CANCELLED`).

Key architectural invariants:
- **Single Writer Entrypoint:** Only `@nexaforge/core#transition()` mutates `tasks.state`, always inside a SQLite `BEGIN IMMEDIATE` transaction that atomically checks `version = :expectedVersion`, validates the §3.2 transition guard, verifies the caller's `fencing_token` when leaving a leased state, increments `version`, and appends a hash-chained `TASK_TRANSITIONED` event to `events`.
- **Separation of Completion Authority:** Workers executing adapters can transition `RUNNING -> REVIEWING` (`T15`, when exit code is `0`) or `RUNNING -> RETRYING|FAILED` (`T16`/`T17`, on crash/timeout). They **cannot** transition any task to `COMPLETED`. Only `@nexaforge/verifier` (`SYSTEM(verifier)`) may execute `T29` (`VERIFYING -> COMPLETED`) or `T30` (`VERIFYING -> AWAITING_APPROVAL`), and only `HUMAN` may execute `T36` (`AWAITING_APPROVAL -> COMPLETED`).
- **Deterministic DAG & Priority Scheduling:** `planDispatch(snapshot)` is a pure deterministic function (no LLM, no wall-clock calls, no `Math.random`) sorting `QUEUED` tasks by `(effective_priority DESC, critical_path_len DESC, created_seq ASC, id ASC)` while enforcing concurrency caps, CPU/RAM slots, and write-ownership glob disjointness.

### 4.2 End-to-End Mission Sequence (11 Steps)

```mermaid
sequenceDiagram
    participant U as User (CLI / Studio)
    participant C as @nexaforge/core
    participant S as @nexaforge/scheduler
    participant R as @nexaforge/router
    participant W as @nexaforge/workspace
    participant A as Author Adapter (Worktree)
    participant Rev as Independent Reviewer Adapter
    participant V as @nexaforge/verifier (Gates 1-8)
    participant DB as SQLite WAL + Event Chain

    U->>C: nexaforge run (goal / workflow)
    C->>S: Admit DAG (Kahn cycle check + critical-path lengths)
    S->>DB: BEGIN IMMEDIATE -> CREATED -> PLANNED -> QUEUED (root tasks)
    loop Every Scheduler Tick / Event
        S->>R: Select eligible Author Agent (policy breakdown + budget check)
        S->>DB: Atomic Lease Claim (QUEUED -> ASSIGNED, fencing_token++)
        C->>W: Create isolated Git worktree + record baseCommitSha
        C->>DB: ASSIGNED -> RUNNING (record PID + startTime)
        C->>A: executeTask(prompt with CONTROL_PLANE + fenced UNTRUSTED_REPO)
        A-->>C: Exit 0 + stdout/stderr + worktree edits (ordinal 0 claim ignored)
        C->>W: Freeze worktree + compute redacted DiffPreview
        C->>DB: RUNNING -> REVIEWING
        C->>R: Select Independent Reviewer (reviewer != author)
        C->>Rev: Read-only review of frozen diff & ACs
        Rev-->>C: Structured ReviewReport
        C->>DB: REVIEWING -> VERIFYING
        C->>V: Run Gates G1..G8 (exec proof, scope, real tests, regression, sec scan, review, ACs)
        alt G8 == ACCEPT & level >= requiredLevel
            V->>W: Pre-flight git merge-tree conflict check -> atomic land to integration branch
            V->>DB: VERIFYING -> COMPLETED (T29) + unblock downstream dependents
        else G8 == ACCEPT & risk HIGH/CRITICAL
            V->>DB: VERIFYING -> AWAITING_APPROVAL (T30)
        else G8 == REWORK & attempt < maxAttempts
            V->>W: Discard worktree (rollback to clean base)
            V->>DB: Persist secret-free HandoffPackage + VERIFYING -> RETRYING (T31)
        else G8 == REJECT or attempts exhausted
            V->>W: Discard worktree (base untouched)
            V->>DB: VERIFYING -> FAILED (T32) + cascade UPSTREAM_FAILED to dependents
        end
    end
    U->>C: nexaforge export --run <wfr_id>
    C-->>U: Redacted Audit Bundle + SHA-256 Event Chain Proof
```

---

## 5. Subsystem Architecture Deep-Dive

### 5.1 Forge Verify (8 Gates & 5 Distinct Levels)
See [ADR-003](./adr/ADR-003-evidence-driven-verification.md) and `DATA_CONTRACTS.md` §9.
- **5 Ordinal Levels:** `AGENT_REPORTED_SUCCESS (0)` < `PROCESS_EXITED_OK (1)` < `TESTS_PASSED (2)` < `INDEPENDENTLY_VERIFIED (3)` < `HUMAN_APPROVED (4)`.
- **Gate Pipeline (`G1_EXECUTION_PROOF`, `G2_FILE_SCOPE`, `G3_TEST_EXECUTION`, `G4_REGRESSION`, `G5_SECURITY_SCAN`, `G6_INDEPENDENT_REVIEW`, `G7_ACCEPTANCE_CRITERIA`, `G8_FINAL_DECISION`):** Executes deterministically inside `@nexaforge/verifier`. Even if an agent prints `"100% tests passed"` and exits `0`, Gate 3 (`G3_TEST_EXECUTION`) spawns the repository's real test command directly via `@nexaforge/sandbox` (`shell: false`), Gate 2 (`G2_FILE_SCOPE`) rejects any touched file outside `ownership.write` or via symlink/NTFS-junction escape after Gate 1 (`G1_EXECUTION_PROOF`) confirms supervisor exit and artifact digests, Gate 4 (`G4_REGRESSION`) blocks `.skip`/deleted-assertion tampering, Gate 5 (`G5_SECURITY_SCAN`) blocks leaked secrets or dangerous patterns, Gate 6 (`G6_INDEPENDENT_REVIEW`) enforces cross-agent review without allowing the reviewer to override failed deterministic gates, Gate 7 (`G7_ACCEPTANCE_CRITERIA`) checks every `AC-*`, and Gate 8 (`G8_FINAL_DECISION`) computes `ACCEPT` / `REWORK` / `REJECT`.

### 5.2 Unified Adapter SDK & Host-Verified Windows Mechanics
- **Windows Shim Safety (`SC-CMD-04`):** On Windows 10/11, npm-installed CLIs expose `.ps1` and `.cmd` shims (`codex.ps1` fails when PowerShell `ExecutionPolicy` is `Restricted`, as verified on this host on `2026-12-04`, whereas `codex.cmd` and native `agy.exe` succeed). `@nexaforge/security` resolves binaries explicitly from an allowlist, preferring `.exe` or invoking `node.exe <cli-entrypoint.js>` / strictly validated `cmd.exe /d /s /c` wrapper without shell interpolation of untrusted arguments (`shell: false` everywhere else).
- **Process-Tree Termination (`SC-PROC-01`):** Every spawned agent/test process records `(pid, pidStartedAt)`. On timeout, cancel, or orphan recovery on Windows, NexaForge verifies process start-time (preventing PID-reuse collateral kills) and executes `taskkill.exe /PID <pid> /T /F`, verifying zero surviving descendants before releasing or rolling back the worktree.

### 5.3 Forge Workspace & Honest Sandbox Boundary
- Each task attempt runs in `.nexaforge/worktrees/<wt_id>` on branch `nexaforge/<wfr_id>/<taskKey>/att-<n>`.
- Pre-landing integration uses `git merge-tree --write-tree` to detect parallel conflicts (`S4`) without ever dirtying the user's base checkout or leaving stale `.git/index.lock` / `MERGE_HEAD` files.
- **Architectural Honesty (`SC-SBX`):** `T1_RESTRICTED_ENV` (default) enforces env allowlisting, binary allowlisting, non-admin check, and post-execution Gate 2 rollback, while clearly disclosing in CLI/Studio/Audit outputs that Git worktrees are **not** an OS sandbox; users needing preventive syscall/filesystem/network isolation enable `T2_CONTAINER`.

### 5.4 Forge Memory & Secret-Free Handoff
- Backed by `memory_entries` + SQLite **FTS5** `memory_fts` (`unicode61` tokenizer, BM25 ranking).
- Every write, handoff (`HandoffPackage`), log line, API payload, and audit export passes through `@nexaforge/security`'s high-precision secret redactor (`SC-SECRET-02..04`). `HandoffPackage.secretScanPassed` is typed as `z.literal(true)`.

### 5.5 Local Studio Server (`127.0.0.1:7420`) & Tauri 2 Desktop Strategy
- `@nexaforge/core` embeds a zero-external-framework Node `http` server bound strictly to `127.0.0.1:7420`, serving REST endpoints + SQLite-backed SSE (`/api/v1/events/stream`) + static `apps/web` assets (`SC-API-01..08`).
- `apps/web` implements all 14 views using clean, responsive Hallmark-inspired typography and density, dark/light themes, keyboard navigation, and live SSE projection updates with zero mocked production data.
- `apps/desktop` (`ADR-004`) defines the Tauri 2 shell (`src-tauri`) plus a Node-native desktop app-mode launcher (`nexaforge dashboard` / Edge/Chrome `--app` window) so full Studio desktop workflows run natively even on hosts where Rust `cargo`/`rustc` is not installed.

---

## 6. Cross-Cutting Security & Observability Summary

| Concern | Architectural Mechanism | Spec Reference |
|---|---|---|
| Prompt Injection | `TrustLabel` tagging; untrusted repo/agent text fenced as data; zero LLM access to state machine, router arithmetic, or G1–G8 verdicts | `SC-PI-01..06` |
| Command & Path Injection | `CommandSpec` argv arrays (`shell: false`), `resolveInside()` with `fs.realpathSync.native`, NTFS junction/UNC/ADS/device-name rejection | `SC-CMD`, `SC-PATH`, `SC-LINK` |
| Secret Protection | Child env allowlist (`SC-ENV-01`), multi-sink redactor, Gate 5 diff secret blocker, export gate (`E_SECRET_DETECTED`) | `SC-SECRET-01..06` |
| Loopback API Defense | `127.0.0.1` bind, 32-byte CSPRNG Bearer token in `0600`/ACL-checked runtime dir, URL `#token=` fragment scrub, strict `Host` & `Origin` checks | `SC-API-01..08` |
| Tamper-Evident Audit | SQLite `STRICT` tables, `BEFORE UPDATE/DELETE` abort triggers on `events`, SHA-256 `prev_hash -> hash` chain verified by `nexaforge verify --audit` | `DATA_CONTRACTS.md` §5, `SC-DB-02` |
| Privacy Default | External telemetry **OFF** by default; zero background calls except user-invoked provider CLIs | `SC-NET-01..04` |
