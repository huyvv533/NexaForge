# NexaForge — Product Requirements Document (PRD)

> **Tagline:** *"Kubernetes for AI Coding Agents — One project. Multiple AI agents. Verifiable results."*
> **License:** `Apache-2.0` · **Architecture Mode:** Local-First · Multi-Agent · Evidence-Driven · Windows/macOS/Linux
> **Status:** Wave 0 Normative Specification · **Owner:** `@architect`
> **Normative References:** [ARCHITECTURE.md](./ARCHITECTURE.md) · [DATA_CONTRACTS.md](./DATA_CONTRACTS.md) · [ROADMAP.md](../ROADMAP.md) · `docs/security/THREAT_MODEL.md` · `docs/testing/TEST_STRATEGY.md`

---

## 1. Executive Vision & Problem Statement

Software teams now have access to half a dozen capable AI coding agents (`Codex CLI`, `Antigravity (agy)`, `Claude Code`, `Gemini CLI`, `OpenCode`, `Cursor`, local `Ollama` models), yet real-world multi-agent engineering remains fragile, opaque, and unsafe for production repositories:

1. **Unverified "Trust Me" Completion:** Coding agents routinely exit `0` and claim *"All tests pass and the bug is fixed!"* when tests were skipped, weakened, never run, or broken elsewhere.
2. **LLM-Driven Orchestration Nondeterminism:** Frameworks that let an LLM improvise scheduling, retries, or completion state suffer from infinite loops, dropped dependencies, and prompt-injection takeover from untrusted repository files.
3. **Working-Copy Collisions & Out-of-Scope Edits:** Running two agents concurrently on one repository corrupts `.git/index`, clobbers sibling files, or silently edits `package.json`, CI workflows, or secrets outside the assigned task boundary.
4. **Vendor Lock-in & Opaque Routing:** Developers cannot route bug-fixes, tests, docs, and independent code reviews across heterogeneous local/cloud CLIs using transparent quality/cost policies or compliant quota fallbacks.
5. **Context Amnesia & Secret Leakage:** Switching agents on retry or handoff either loses prior root-cause context or leaks `.env` API keys and tokens into logs, prompts, and exported reports.
6. **Zero Crash Recovery:** Closing a terminal or restarting the host strands orphan child processes, corrupts state, and forces restarting multi-step workflows from scratch.

**NexaForge solves this by separating the deterministic control plane from untrusted AI execution.** Like Kubernetes schedules containers against declarative specs, health probes, resource quotas, and admission controllers, **NexaForge** schedules heterogeneous AI coding agents against typed task DAGs, Git worktree ownership locks, SQLite WAL leases, and an **8-Gate Deterministic Verification Engine (`Forge Verify`)** governed by one non-negotiable law:

> **No evidence, no completion.** An agent's claim (`AGENT_REPORTED_SUCCESS`) is never treated as completion (`COMPLETED`).

---

## 2. Target Personas & Core Use Cases

| Persona | Core Pain Today | How NexaForge Solves It |
|---|---|---|
| **Solo Senior / Staff Engineer** | Juggles 2–4 agent CLIs across terminal tabs; manually babysits diffs, test runs, and retries. | Runs `nexaforge run --workflow bugfix-verified "..."` or opens `Forge Studio` to fan out analysis, implementation, tests, docs, and cross-provider review with automatic Gate 1–8 verification. |
| **Tech Lead / Open-Source Maintainer** | Cannot accept AI patches without audit trails proving tests ran, scope was respected, and zero secrets/regressions slipped in. | Exports tamper-evident SHA-256 hash-chained audit bundles (`nexaforge export`) and requires `INDEPENDENTLY_VERIFIED` or `HUMAN_APPROVED` gates before landing. |
| **Security-Conscious Enterprise Dev** | Prohibits cloud orchestration SaaS that uploads proprietary source code or stores credentials off-device. | 100% local-first execution (`127.0.0.1` loopback Studio, local SQLite WAL, telemetry strictly OFF by default, `LOCAL_ONLY` routing policy with `Ollama`, opt-in `T2_CONTAINER` isolation). |
| **AI Tooling / Workflow Author** | Custom prompts and multi-agent pipelines lack integrity pins, permission boundaries, or reproducible benchmarks. | Publishes SHA-256 checksum-pinned `Forge Skills`, declarative 10-template `Forge Workflows`, and local 13-category Wilson-interval `Forge Benchmarks`. |

---

## 3. Product Pillars & Functional Requirements

### Pillar 1 — Deterministic Orchestration Core (`@nexaforge/core`, `@nexaforge/scheduler`)
- **FR-CORE-01 (13-State Formal Task Machine):** Every task progresses strictly through `CREATED`, `PLANNED`, `QUEUED`, `ASSIGNED`, `RUNNING`, `BLOCKED`, `RETRYING`, `REVIEWING`, `VERIFYING`, `AWAITING_APPROVAL`, `COMPLETED`, `FAILED`, `CANCELLED` across 40 guarded transitions (`DATA_CONTRACTS.md` §3). LLMs NEVER write task states.
- **FR-CORE-02 (Deterministic Non-LLM DAG Scheduler):** Cycle rejection via Kahn's algorithm (`E_DAG_CYCLE` with exact cycle path before writing rows), critical-path priority ordering, anti-starvation aging, global/per-agent/per-provider/CPU/RAM caps, write-glob disjointness, and wait-for deadlock detection.
- **FR-CORE-03 (Race-Safe Leases & Crash Recovery):** Single-transaction `BEGIN IMMEDIATE` lease claims with monotonic fencing tokens, 10 s heartbeats, 30 s TTL, PID + start-time orphan process-tree cleanup (`taskkill /T /F` on Windows; PGID signals on POSIX), and deterministic SQLite checkpoint + hash-chained event replay on restart.

### Pillar 2 — Unified Multi-Agent Adapter SDK & Explainable Router (`@nexaforge/sdk`, `@nexaforge/router`, `@nexaforge/benchmark`)
- **FR-ADP-01 (10-Method Unified Adapter Lifecycle):** Standardized `discover`, `validateConfig`, `startSession`, `executeTask`, `streamOutput`, `cancelExecution`, `collectArtifacts`, `reportCapabilities`, `getUsage`, `getHealthStatus` across 8 adapters: `mock`, `codex`, `antigravity`, `claude-code`, `gemini`, `opencode`, `cursor`, `ollama`.
- **FR-ADP-02 (Capability Honesty):** Unsupported or unverified CLI features MUST return explicit `UNSUPPORTED` / `UNVERIFIED` flags (`E_ADAPTER_UNSUPPORTED`), never silent no-ops or fabricated token/cost metrics.
- **FR-RTR-01 (Policy-Based Explainable Routing):** Built-in `QUALITY_FIRST`, `COST_FIRST`, `BALANCED`, and `CUSTOM` policies producing reproducible `RoutingDecision` score breakdowns (`quality`, `reliability`, `cost`, `latency`, `capabilityFit`, `loadHeadroom`) backed by 13-category `Forge Benchmark` provenance (`MEASURED`, `INSUFFICIENT_DATA`, `UNRATED`, `DEMO`).
- **FR-RTR-02 (Compliant Quota Fallback):** On `E_QUOTA_EXHAUSTED`, respects provider `retryAfterMs` cool-downs and transitions cleanly to another user-configured agent with a secret-free `HandoffPackage` — zero TOS-violating key rotation, scraping, or quota bypass.

### Pillar 3 — Forge Verify ("No Evidence, No Completion") (`@nexaforge/verifier`)
- **FR-VER-01 (5 Distinct Ordinal Verification Levels):** Strictly distinguishes `AGENT_REPORTED_SUCCESS (0)`, `PROCESS_EXITED_OK (1)`, `TESTS_PASSED (2)`, `INDEPENDENTLY_VERIFIED (3)`, and `HUMAN_APPROVED (4)`. Never conflates levels in DB, CLI, Studio, or exports.
- **FR-VER-02 (8 Mandatory Verification Gates):**
  - `G1_EXECUTION_PROOF` — Supervisor exit proof, artifact SHA-256 digests, dead child tree, non-empty diff check.
  - `G2_FILE_SCOPE` — Ownership write-glob enforcement, protected-path guard, symlink/NTFS-junction escape rejection.
  - `G3_TEST_EXECUTION` — Real test runner execution by NexaForge itself (never trusting agent stdout).
  - `G4_REGRESSION` — Baseline suite comparison + anti-test-tampering check (`.skip`, `.only`, deleted assertions).
  - `G5_SECURITY_SCAN` — Deterministic risk-tiered secret, link-escape, OS-weakening, dependency/hook, and dangerous-API scan.
  - `G6_INDEPENDENT_REVIEW` — Cross-agent/cross-provider `ReviewReport` (`authorAgentId !== reviewerAgentId`; monotonic advisory).
  - `G7_ACCEPTANCE_CRITERIA` — Deterministic verification of `AC-1..AC-n` (`COMMAND`, `FILE_EXISTS`, `FILE_CONTAINS`, `ARTIFACT_SCHEMA`, `REVIEWER_CHECK`).
  - `G8_FINAL_DECISION` — Deterministic aggregator emitting `ACCEPT`, `REWORK` (with structured handoff), or `REJECT`.

### Pillar 4 — Forge Workspace, Memory, Budget, Skills & Workflows
- **FR-WSP-01 (Safe Concurrent Workspaces):** Per-attempt Git worktrees, atomic file-ownership locks, zero-touch pre-landing conflict detection (`git merge-tree --write-tree`), atomic rollback on failure, and explicit UI/CLI disclosure that Git worktrees (`T0`/`T1`) are working-copy separation, **not** an OS security sandbox (with opt-in `T2_CONTAINER` Docker/Podman isolation).
- **FR-MEM-01 (Forge Memory & Handoff):** Versioned project/run/task memory indexed with native SQLite **FTS5**, deterministic token-budget compression, secret-gated import/export/delete, and secret-free `HandoffPackage` assembly (`secretScanPassed: true`).
- **FR-BUD-01 (Provenance-Honest Budget Governance):** Tracks token and USD spend tagged strictly as `MEASURED`, `ESTIMATED`, `USER_CONFIGURED`, or `UNKNOWN`, with soft warnings and `AUTO_PAUSE_CHECKPOINT` hard caps.
- **FR-SKL-01 (Checksum-Pinned Skills & 10 Built-in Workflows):** SHA-256 verified skill manifests with default-deny capability permissions (`fs:read`, `fs:write`, `proc:exec`, `git:write`, `env:read`, `net:outbound`) and 10 ready-to-run workflow templates (`bugfix-verified`, `feature-delivery`, `codebase-audit-security`, `refactor-safe`, `test-hardening`, `docs-architecture-sync`, `dependency-upgrade`, `incident-root-cause`, `pr-multi-agent-review`, `release-readiness-gate`).

### Pillar 5 — Developer Surfaces: Forge CLI, Forge Studio & Desktop Shell
- **FR-CLI-01 (18 Canonical CLI Commands):** `init`, `doctor`, `agents list`, `agents check`, `run`, `plan`, `status`, `tasks list`, `tasks inspect`, `logs`, `verify`, `resume`, `cancel`, `benchmark`, `memory`, `skills`, `workflows`, `dashboard` (alias `studio`), plus `approve`, `export`, `budget`, `workspace` — all supporting `--json` schemas and deterministic exit codes (`0`, `1`, `2`, `3`, `4`, `5`, `130`).
- **FR-STU-01 (14-View Local-First Forge Studio):** Hallmark-inspired precision craft UI (dark & light themes, WCAG AA, zero fake production numbers, zero console errors) backed by loopback-only `127.0.0.1:7420` HTTP + SSE API with CSPRNG Bearer token + `Host`/`Origin` DNS-rebinding defense:
  1. `overview`, 2. `dag-graph`, 3. `tasks`, 4. `task-detail`, 5. `verification`, 6. `approvals`, 7. `agents`, 8. `router`, 9. `benchmarks`, 10. `workspaces`, 11. `memory`, 12. `budget`, 13. `skills-workflows`, 14. `audit-settings`.
- **FR-DSK-01 (Tauri 2 Desktop Shell + Honest Host Gating):** `apps/desktop` provides the Tauri 2 native wrapper (`ADR-004`) plus a zero-Rust local desktop launcher mode when `cargo`/`rustc` is absent on the developer machine.

---

## 4. Non-Goals & Explicit Anti-Requirements

1. **NOT a Cloud SaaS or Hosted Telemetry Harvester:** Zero mandatory account signup; external telemetry is OFF by default; source code and secrets never leave the machine except to AI providers explicitly configured and invoked by the user.
2. **NOT a Quota-Bypass / Credential-Pooling Tool:** NexaForge never rotates free accounts, scrapes web chat UIs, spoofs client headers, or bypasses provider rate limits or safety controls.
3. **NOT an LLM-Improvised State Machine:** Prompts and agent outputs (`UNTRUSTED_AGENT_OUTPUT`) cannot mutate scheduler state, bypass Gate 1–8, or expand their own permissions.
4. **NO Fake Metrics or Fabricated Benchmarks:** Unmeasured agent quality is shown as `UNRATED` / `INSUFFICIENT_DATA`; unknown adapter costs are tagged `ESTIMATED` or `UNKNOWN`; `DEMO` mode is strictly opt-in and badged.

---

## 5. Non-Functional & Release Quality Bar

| Dimension | Enforced Requirement |
|---|---|
| **OS Support** | First-class Windows 10/11 (PowerShell 5.1+, `.cmd`/`.exe` safe spawn, `taskkill /T /F`, NTFS junction/realpath checks, `core.longpaths=true`), Linux, and macOS. |
| **Runtime Zero-Native-Build Friction** | Node.js `>=24.0.0` (`v24.11.0` verified) using built-in `node:sqlite` (`DatabaseSync`, SQLite `3.50.4` with WAL + FTS5) — zero `node-gyp` / C++ compiler failures on Windows. |
| **Performance** | Cold CLI command `< 250 ms` (`status`/`tasks list`); 1,000-node DAG cycle & critical-path admission `< 100 ms`; SQLite lease claim `< 5 ms` p99; SSE event fan-out `< 50 ms`. |
| **Type & Test Rigor** | TypeScript `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`, zero `any`, zero `@ts-ignore`, `>= 85%` line & branch coverage on all 9 critical Core packages, plus 100% pass on Mission `M0` and Adversarial Scenarios `S1–S8`. |
| **License Cleanliness** | `Apache-2.0`; clean-room implementation; dependency allowlist verified in CI. |
