# NexaForge — Project Handoff & Maintainer Runbook

- **Project:** NexaForge (`v0.1.0`, `Apache-2.0`)
- **Tagline:** *"Kubernetes for AI Coding Agents — One project. Multiple AI agents. Verifiable results."*
- **Repository Root:** `D:\tu-kiem-tien\NexaForge` (NTFS junction to `D:\tu kiem tien\NexaForge`; Git branch `main`, zero commits/remotes pushed so the repository owner retains full control over initial commit history and remote target)

---

## 1. Quick Verification & Demo Runbook (Windows PowerShell / Linux / macOS)

### 1.1 Build, Typecheck, Static Gates & Full Coverage Suite
```powershell
Set-Location D:\tu-kiem-tien\NexaForge

# 1. Build all 31 TypeScript/Vite workspace packages
& "C:\Program Files\nodejs\corepack.cmd" pnpm -r build

# 2. Strict TypeScript check across the entire monorepo
& "C:\Program Files\nodejs\corepack.cmd" pnpm -r typecheck

# 3. Acyclic tier dependency graph, code-quality, GitHub config & security/license gates
node scripts/check-dep-graph.mjs
node scripts/check-code-quality.mjs
node .github/scripts/validate-github-configs.mjs
node .github/scripts/verify-security-and-licenses.mjs --mode=secrets
node .github/scripts/verify-security-and-licenses.mjs --mode=workflows

# 4. Run full 42-file / 290-test Vitest + V8 coverage suite (includes headless Chrome Studio E2E + M0 + S1..S8)
& "C:\Program Files\nodejs\corepack.cmd" pnpm test:coverage

# 5. Run measured subsystem performance benchmarks
node scripts/run-perf-benchmarks.mjs
```

### 1.2 Interactive Forge CLI & Loopback Forge Studio Launch
```powershell
# Inspect host readiness, SQLite WAL+FTS5, Git worktree/merge-tree, and installed AI CLIs
node apps/cli/dist/bin.js doctor

# Browse all 10 built-in multi-agent workflow templates & 4 checksum-pinned skills
node apps/cli/dist/bin.js workflows list
node apps/cli/dist/bin.js skills list

# Launch loopback Forge Studio (127.0.0.1:7420, 14 views, Light & Dark themes, live SSE)
node apps/cli/dist/bin.js dashboard --port 7420

# Or launch via the Node-native chromeless Desktop App-Mode Launcher
node apps/desktop/dist/bin.js
```

---

## 2. Repository Directory Map

| Path | Description |
|---|---|
| `packages/contracts` | Canonical `L0` Zod schemas, ULIDs, SHA-256 canonical JSON, 13 states, 40 transitions, 8 gates, 5 levels, 29 error codes |
| `packages/{security,telemetry}` | `L1a–b` path/cmd/env/secret/trust/Studio-auth security primitives & redacting logger (`telemetryEnabled: false` default) |
| `packages/{event-bus,database}` | `L1c–d` typed pub/sub bus & `node:sqlite` WAL manager + `0001_initial.sql` + SHA-256 hash-chained `EventStore` |
| `packages/{sandbox,workspace}` | `L2a–b` `ProcessSupervisor` (`T1_RESTRICTED_ENV`), hardened `git worktree` manager, scope locks & `git merge-tree --write-tree` |
| `packages/{registry,memory,budget,benchmark,skills,workflows}` | `L2b` agent profiles, `FTS5` BM25 memory + `HandoffPackage`, provenance budget, 13-category benchmarks, SHA-256 skills & workflow compiler |
| `packages/{scheduler,verifier,router}` | `L3` 13-state `TaskStateMachine` + Kahn `DagEngine` + `LeaseManager`, 8-Gate `ForgeVerifier`, 11-dimension explainable `ForgeRouter` |
| `packages/sdk` & `adapters/*` | `L4a–b` 10-method `AgentAdapter` SDK, conformance suite, and 8 adapters (`mock`, `codex`, `antigravity`, `claude-code`, `gemini`, `opencode`, `cursor`, `ollama`) |
| `packages/core` | `L4c` `ForgeOrchestrator`, `TaskDecomposer`, `SerializedLandingMutex`, audit bundles & loopback `StudioServer` |
| `apps/{cli,web,desktop}` | `L5` 18-command CLI, 14-view React 19 Studio SPA, and Tauri v2 + Node-native desktop app launcher |
| `skills/*`, `workflows/*`, `benchmarks/*` | 4 checksum-pinned built-in skills, 10 domain workflow templates, and 13-category benchmark suites |
| `examples/*` & `tests/*` | `sample-buggy-repo`, `custom-adapter-plugin`, `custom-workflow-plugin`, `studio-e2e`, `ecosystem-extensibility`, `acceptance-e2e` |
| `docs/*`, `.github/*`, `reports/*`, `.nexaforge/*` | PRD/Architecture/Contracts/ADRs/Security/Testing/Research/Guides, CI/Security/Release workflows, 18 verification/audit reports, and control-plane manifests |

---

## 3. Pre-Publication Maintainer Checklist & Recommended Next Milestones

1. **Initial Git Commit & Tagging (Human Maintainer Action):**
   - Review `git -C D:\tu-kiem-tien\NexaForge status` (confirm `.nexaforge/state/`, `node_modules/`, `dist/`, and `coverage/` remain gitignored while `examples/sample-buggy-repo/fixtures/.env.canary` is tracked).
   - Create initial commit on `main`, configure your GitHub remote, and push when ready (`release.yml` has `permissions: contents: read` and never auto-publishes without human sign-off).
2. **Optional Native Tauri v2 Desktop Installer Build (`KL-01`):**
   - Install Rust (`rustup`, `cargo`, `rustc`) on Windows/macOS/Linux, verify `node apps/desktop/dist/bin.js --check-tauri` transitions to `READY`, and run `tauri build` inside `apps/desktop`.
3. **Post-`v0.1.0` Engineering Roadmap (`ROADMAP.md` & `KNOWN_LIMITATIONS.md`):**
   - **Major Dependency Upgrade PR (`KL-08`):** Upgrade `zod` (`^4.6.6+`) and `vitest` / `@vitest/coverage-v8` (`^4.1.12+`) in a dedicated tested PR to clear upstream `pnpm audit` advisories.
   - **Preventive Container Runner (`T2_CONTAINER`, `KL-03`):** Implement rootless Docker/Podman per-task worktree bind-mounting (`--cap-drop ALL --network none`) behind `IsolationTier = 'T2_CONTAINER'`.
   - **Empirical Live Agent Benchmark Sweeps (`KL-05`):** Execute opt-in `nexaforge benchmark run` sweeps with user-authenticated vendor CLIs to populate `MEASURED` Wilson-95 scorecards alongside the existing `UNRATED` defaults.
