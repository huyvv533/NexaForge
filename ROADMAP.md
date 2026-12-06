# NexaForge — Engineering Roadmap (Waves 0–6)

> **Tagline:** *"Kubernetes for AI Coding Agents — One project. Multiple AI agents. Verifiable results."*
> **License:** `Apache-2.0` · **Release Discipline:** Every Wave ends with an independent `@verifier` gate audit. No wave starts with unresolved P0/P1 defects from the prior wave, and no module folder is created until real, tested code is implemented in its assigned wave.

---

## Wave Overview

```mermaid
flowchart LR
    W0["Wave 0: Research, Architecture, Contracts, Threat Model & QA Spec (CURRENT)"] --> W1["Wave 1: Monorepo Bootstrap, Contracts, SQLite WAL, Security, Workspace & Deterministic Core"]
    W1 --> W2["Wave 2: Forge Verify (8 Gates), Router, Benchmark, Memory (FTS5) & Budget"]
    W2 --> W3["Wave 3: Unified Adapter SDK, 8 Adapters (Mock + Real CLIs), Skills & 10 Workflows"]
    W3 --> W4["Wave 4: Forge CLI (18 Commands), Forge Studio (14 Views) & Desktop Shell"]
    W4 --> W5["Wave 5: Sample Buggy Repo, Full E2E Mission M0 & Adversarial Suite S1–S8"]
    W5 --> W6["Wave 6: Security Audit, Coverage/Mutation Ratchet, Docs Polish & v1.0 Release Gate"]
```

---

## Wave 0 — Research, Architecture, Contracts, Security & QA Foundation *(Active)*

**Goal:** Establish 100% consistent, host-verified specifications before writing production code.
- **Deliverables:**
  - `docs/research/{COMPETITOR_ANALYSIS,TECHNOLOGY_RESEARCH,LICENSE_REVIEW,PRODUCT_DIFFERENTIATION}.md` — Live audit of all 10 reference repos, `Apache-2.0` compatibility rules, and real host CLI verification (`codex.cmd 0.166.0`, `agy.exe 1.5.22`, Node `v24.11.0` `node:sqlite` `3.50.4` + FTS5, `git 2.51.0`, absence of `cargo`).
  - `docs/{PRD,ARCHITECTURE,DATA_CONTRACTS}.md` + `docs/adr/ADR-001..004.md` — Acyclic `L0–L5` monorepo graph, 13-state task machine (40 guarded transitions), SQLite `STRICT` + FTS5 DDL, 8-gate / 5-level `Forge Verify` spec, Router, Adapter SDK, Studio HTTP+SSE API, and 18 CLI commands.
  - `docs/security/{THREAT_MODEL,SECURITY_CONTROLS_SPEC}.md` + `SECURITY.md` — STRIDE + `AGT-*` model and Windows-first `SC-*` controls across all 13 security domains.
  - `docs/testing/{TEST_STRATEGY,ACCEPTANCE_SCENARIOS}.md` — 9 test categories, `>=85%` per-package coverage gates, `CE-1..CE-9` concurrency/crash matrix, and `M0` + `S1..S8` acceptance scenarios.
  - `.nexaforge/{PROJECT_STATE,TASK_REGISTRY,AGENT_ASSIGNMENTS,FILE_OWNERSHIP}.json` + `{CHECKPOINT,NEXT_ACTIONS,BLOCKERS}.md`.
- **Exit Gate:** `reports/WAVE_0_VERIFICATION.md` signed `PASSED` by `@verifier`.

---

## Wave 1 — Foundation: Monorepo, Contracts, SQLite WAL, Security, Workspace & Scheduler

**Goal:** Stand up the executable `L0 -> L1 -> L2(workspace/sandbox) -> L3(scheduler)` foundation with real SQLite, real Git worktrees, and real subprocess supervision.
- **Packages Created:**
  - Root `package.json` (pinned `pnpm`), `pnpm-workspace.yaml`, `tsconfig.base.json`, `LICENSE` (`Apache-2.0`), CI lint/dep-graph/test-integrity scripts.
  - `packages/contracts` (`@nexaforge/contracts`) — Full Zod schemas, 13 `TaskState` transitions, ULIDs, canonical JSON, `NexaError`.
  - `packages/security` (`@nexaforge/security`) — `resolveInside()` (`fs.realpathSync.native`, NTFS junction/UNC/ADS/device checks), `SC-CMD` safe `.cmd`/`.exe` spawn (`shell: false`), 17-rule secret detector/redactor, control-sequence stripper (`SC-LOG-02`), env allowlist, `TrustLabel` helpers (L1a: depends only on `@nexaforge/contracts`).
  - `packages/telemetry` (`@nexaforge/telemetry`) — Structured logger using `@nexaforge/security` streaming secret redaction & control-sequence stripping; external telemetry strictly OFF (L1b: depends on `contracts`, `security`).
  - `packages/event-bus` (`@nexaforge/event-bus`) — Typed post-commit subscriber bus.
  - `packages/database` (`@nexaforge/database`) — `node:sqlite` WAL wrapper, `0001_initial.sql` migrations, append-only hash-chained `events`, `checkpoints`.
  - `packages/sandbox` (`@nexaforge/sandbox`) — `T1_RESTRICTED_ENV` supervisor, Windows `taskkill /PID /T /F` + start-time validation, opt-in `T2_CONTAINER` runner.
  - `packages/workspace` (`@nexaforge/workspace`) — Git detection, per-attempt worktree lifecycle, atomic `ownership_locks`, `git merge-tree --write-tree` conflict check, rollback.
  - `packages/scheduler` (`@nexaforge/scheduler`) — Kahn DAG cycle rejection (`CE-1`), priority/critical-path queue, `BEGIN IMMEDIATE` leases + fencing tokens (`CE-3`), backoff, deadlock detector.
- **Exit Gate:** `>=85%` line & branch coverage on every Wave 1 critical package; `CE-1`, `CE-3`, `CE-4`, `CE-5`, `CE-8`, `CE-9` integration tests green on Windows.

---

## Wave 2 — Intelligence & Governance: Forge Verify, Router, Benchmark, Memory & Budget

**Goal:** Implement the deterministic 8-gate verification engine, explainable multi-agent router, FTS5 memory/handoff, and provenance-tagged budget system.
- **Packages Created:**
  - `packages/verifier` (`@nexaforge/verifier`) — All 8 Gates (`G1`–`G8`), 5 ordinal `VerificationLevel`s, anti-test-tamper AST/diff check, `G5` risk-tiered scanner, `VerificationReport` builder.
  - `packages/registry` (`@nexaforge/registry`) — Agent profile & capability persistence.
  - `packages/benchmark` (`@nexaforge/benchmark`) — 13 evaluation categories, Wilson 95% lower-bound scoring, `MEASURED`/`INSUFFICIENT_DATA`/`UNRATED`/`DEMO` badges.
  - `packages/memory` (`@nexaforge/memory`) — SQLite `memory_fts` FTS5 search, versioning, deterministic compression, secret-gated import/export/delete, `HandoffPackage` (`secretScanPassed: true`).
  - `packages/budget` (`@nexaforge/budget`) — Provenance ledger (`MEASURED`/`ESTIMATED`/`USER_CONFIGURED`/`UNKNOWN`) & `AUTO_PAUSE_CHECKPOINT` hard caps.
  - `packages/router` (`@nexaforge/router`) — `QUALITY_FIRST`, `COST_FIRST`, `BALANCED`, `CUSTOM` scoring, explainable breakdown, compliant quota cool-down & fallback (`S5`).
- **Exit Gate:** `>=85%` line & branch coverage across `verifier`, `router`, `memory`, `budget`; contract & security tests proving zero false `COMPLETED` bypass paths.

---

## Wave 3 — Unified Adapter SDK, 8 Adapters, Skills, Workflows & Core Facade

**Goal:** Connect external/local AI coding CLIs behind the 10-method Adapter SDK, ship checksum-pinned skills & 10 workflows, and assemble `@nexaforge/core`.
- **Packages Created:**
  - `packages/sdk` (`@nexaforge/sdk`) — `AgentAdapter` interface, `Unsupported()` helper, shared adapter conformance test suite.
  - `packages/adapters/{mock,codex,antigravity,claude-code,gemini,opencode,cursor,ollama}` — Full lifecycle implementations; live smoke tests for installed host CLIs (`codex.cmd`, `agy.exe`) + `mock` scriptable subprocess behaviors for `S1–S8`; explicit `UNSUPPORTED`/`UNVERIFIED` flags where applicable.
  - `packages/skills` (`@nexaforge/skills`) — SHA-256 manifest pin check, trust tiers, default-deny permissions (`S8`).
  - `packages/workflows` (`@nexaforge/workflows`) — Deterministic DAG compiler + all 10 built-in workflow templates.
  - `packages/core` (`@nexaforge/core`) — State-transition engine, startup crash recovery (`CE-2`, `CE-6`, `CE-7`), audit bundle exporter/verifier, and loopback Studio HTTP+SSE API (`127.0.0.1:7420`, `SC-API-01..08`).
- **Exit Gate:** All 8 adapters pass the Adapter Conformance Suite; `CE-1..CE-9` all green; loopback API passes auth/Origin/Host/DNS-rebinding security tests.

---

## Wave 4 — User Surfaces: Forge CLI (18 Commands), Forge Studio (14 Views) & Desktop Shell

**Goal:** Deliver polished, production-grade CLI, Web Studio, and Desktop wrapper with zero mocked backend data.
- **Packages Created:**
  - `apps/cli` — All 18 canonical `nexaforge` commands + `approve`/`export`/`budget`/`workspace` extensions, strict stdout `--json` Zod schemas, exit codes `0/1/2/3/4/5/130`.
  - `apps/web` — **Forge Studio** (14 views, Hallmark-inspired clean typography/layout, dark & light themes, live SSE DAG & Gate inspector, accessibility AA, zero console errors).
  - `apps/desktop` — Tauri 2 shell (`src-tauri`) + Node-native Windows/cross-platform desktop app-mode launcher (`ADR-004`), gated honestly when `cargo` is absent on host.
- **Exit Gate:** CLI integration suite + Playwright live-backend Studio suite green with **zero console/page errors** and zero axe serious/critical violations.

---

## Wave 5 — Sample Target Repository, End-to-End Mission `M0` & Adversarial Suite `S1–S8`

**Goal:** Prove end-to-end orchestration and adversarial safety on a real repository from cold start to tamper-evident audit export.
- **Deliverables:**
  - `examples/sample-buggy-repo` — Clean zero-dep ESM cart-pricing repo with seeded bug, baseline tests, canary secrets (`NF_CANARY_*`), and hidden regression property checks.
  - Automated E2E execution of 6-task Mission `M0` (all 11 NexaForge steps verified) and all 8 adversarial scenarios (`S1`–`S8`).
  - Optional live-CLI smoke run (`codex` / `agy`) recorded separately from deterministic CI gate.
- **Exit Gate:** 100% pass across `M0`, `M0-N1..N5`, and `S1–S8` on Windows, including tamper-flip failure test on exported audit bundles.

---

## Wave 6 — Hardening, Security & License Audit, Documentation & v1.0 Release Gate

**Goal:** Final security, coverage, performance, and documentation verification for open-source v1.0 readiness.
- **Deliverables:**
  - Full `SC-*` security regression sweep, `pnpm audit`, license-header & `NOTICE` verification (`Apache-2.0`), Stryker mutation run on critical state/gate logic.
  - Complete user & contributor docs (`README.md`, `CONTRIBUTING.md`, `QUICKSTART.md`, adapter authoring guide, workflow authoring guide) — every documented command executed and verified against the real CLI.
  - Final `.nexaforge/*` state sync & `reports/FINAL_VERIFICATION_REPORT.md`.
- **Exit Gate:** Zero open P0/P1 issues; all 9 critical packages `>=85%` line/branch coverage; independent `@verifier` sign-off.
