# Changelog

All notable changes to **NexaForge** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [0.1.0] - 2026-12-05

Initial open-source engineering release (`Waves 0–5`) of **NexaForge** (*"Kubernetes for AI Coding Agents"*), licensed under `Apache-2.0`.

### Added
- **Foundation & Contracts (`Wave 0–1`):**
  - Strict acyclic 6-layer (`L0–L5`) ESM TypeScript monorepo (`Node.js >= 24.0.0`, `pnpm@9.15.9`, `strict: true`, `noUncheckedIndexedAccess: true`) enforced by `scripts/check-dep-graph.mjs` and `scripts/check-code-quality.mjs`.
  - `@nexaforge/contracts`: Canonical Zod schemas, 13 `TaskState` transition guards, 8-Gate verification contracts, ULID generators, and CLI exit codes (`0/1/2/3/4/5/130`).
  - `@nexaforge/security` & `@nexaforge/sandbox`: `resolveInside()` path/symlink/NTFS-junction confinement, `shell: false` safe `.exe`/`.cmd` process spawning (refusing `.ps1` shims), child environment allowlisting, 17-rule multi-sink secret redactor, and `T1_RESTRICTED_ENV` process supervisor with PID + start-time tree termination (`taskkill /PID /T /F` on Windows) plus opt-in `T2_CONTAINER` support.
  - `@nexaforge/database`, `@nexaforge/event-bus`, `@nexaforge/telemetry`: Zero-native-compilation persistence on Node 24 `node:sqlite` (`DatabaseSync` WAL mode, `STRICT` tables, `BEFORE UPDATE/DELETE` immutability triggers, SHA-256 hash-chained `EventStore`), transactional event bus, and redacted structured logger with external telemetry disabled by default.
  - `@nexaforge/workspace` & `@nexaforge/scheduler`: Per-attempt Git worktrees (`.nexaforge/worktrees/<wt_id>`), write-glob ownership locks, `git merge-tree --write-tree` pre-flight conflict checks, Kahn DAG cycle detection, critical-path priority scheduling, `BEGIN IMMEDIATE` leases with monotonic fencing tokens, and crash recovery.
- **Verification, Routing, Memory & Budget (`Wave 2`):**
  - `@nexaforge/verifier` (**Forge Verify**): Deterministic 8-gate pipeline (`G1_EXECUTION_PROOF` through `G8_FINAL_DECISION`) and 5 ordinal `VerificationLevel`s (`AGENT_REPORTED_SUCCESS` -> `HUMAN_APPROVED`) with AST/diff anti-test-tampering checks and cross-agent review enforcement.
  - `@nexaforge/router`, `@nexaforge/registry`, `@nexaforge/benchmark`: Explainable agent selection (`QUALITY_FIRST`, `COST_FIRST`, `BALANCED`, `CUSTOM`), 13 benchmark categories scored via Wilson 95% lower confidence bounds, provenance badges (`MEASURED`, `INSUFFICIENT_DATA`, `UNRATED`, `DEMO`), and compliant `E_QUOTA_EXHAUSTED` cooldown + fallback.
  - `@nexaforge/memory` & `@nexaforge/budget`: Native SQLite **FTS5** (`unicode61` BM25) memory store, secret-scrubbed `HandoffPackage` builder (`secretScanPassed: true`), and provenance-tagged budget ledger with `AUTO_PAUSE_CHECKPOINT` hard caps.
- **Adapter SDK, 8 Adapters, Skills, Workflows & Core (`Wave 3`):**
  - `@nexaforge/sdk` & `@nexaforge/sdk/conformance`: 10-method `AgentAdapter` interface, `AdapterRegistry` (blocking `mock` in production without `--allow-mock`), host CLI prober, and reusable Vitest conformance suite (`defineAdapterConformanceSuite`).
  - 8 built-in adapter packages: `@nexaforge/adapter-{mock,codex,antigravity,claude-code,gemini,opencode,cursor,ollama}`.
  - `@nexaforge/skills`: 4 SHA-256 checksum-pinned built-in skills (`code-analyzer@1.0.0`, `tdd-bugfix@1.0.0`, `security-scanner@1.0.0`, `doc-synchronizer@1.0.0`) with prompt-injection and OS-weakening static guards.
  - `@nexaforge/workflows`: Deterministic DAG workflow compiler and 10 built-in multi-agent workflow templates (`software-development`, `game-studio`, `game-localization`, `web-development`, `mobile-development`, `ui-ux-design`, `code-review`, `security-audit`, `legacy-migration`, `repository-maintenance`) plus 10 template aliases.
  - `@nexaforge/core`: `ForgeOrchestrator`, tamper-evident SHA-256 `AuditBundle` exporter/verifier, and loopback `StudioServer` (`127.0.0.1:7420`).
- **Forge CLI, Forge Studio & Desktop Launcher (`Wave 4`):**
  - `@nexaforge/cli` (`apps/cli`): Complete 18 canonical commands (`init`, `doctor`, `agents list`, `agents check`, `plan`, `run`, `status`, `tasks list`, `tasks inspect`, `logs`, `verify`, `resume`, `cancel`, `benchmark`, `memory`, `skills`, `workflows`, `dashboard`) plus `approve`, `export`, `budget`, `workspace`, and `studio`.
  - `@nexaforge/web` (`apps/web`): 14-view React 19 + Tailwind CSS v4 **Forge Studio** SPA with Light/Dark themes, `Ctrl+K` Command Palette, and real-time SSE updates.
  - `@nexaforge/desktop` (`apps/desktop`): Loopback Chromium `--app` desktop launcher (`nexaforge-desktop`) alongside Tauri v2 `src-tauri` configuration and honest `--check-tauri` Rust toolchain diagnostics.
- **Open-Source Readiness, Acceptance Suite & Developer Guides (`Wave 5`):**
  - English (`README.md`) and Vietnamese (`README.vi.md`) documentation, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SUPPORT.md`, `THIRD_PARTY_NOTICES.md`, 5 practical guides under `docs/guides/`, GitHub Actions CI/Security/Release workflows, external plugin examples, `examples/sample-buggy-repo`, and mandatory E2E/adversarial suites (`M0`, `S1–S8`).
