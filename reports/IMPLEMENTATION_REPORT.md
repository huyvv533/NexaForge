# NexaForge — Implementation Report

- **Project:** NexaForge (`Apache-2.0`)
- **Workspace Layout:** `pnpm@9.15.9` monorepo (`32` workspace projects + root + standalone `examples/sample-buggy-repo` fixture + `3` end-to-end test suites)
- **Strict TypeScript Baseline:** `target: ES2023`, `module: NodeNext`, `moduleResolution: NodeNext`, `strict: true`, `noUncheckedIndexedAccess: true`, `noImplicitOverride: true`, `noFallthroughCasesInSwitch: true`
- **Static Quality Invariants (`scripts/check-code-quality.mjs`):** **`0` `any`, `0` `@ts-ignore`/`@ts-nocheck`, `0` `dangerouslySetInnerHTML`, `0` `.skip`/`.only`/`.todo`, `0` `vi.mock()`, `0` `shell: true`** across all `207` `.ts`/`.tsx` source & test files (`88,744` lines of TypeScript)

---

## 1. Complete Workspace Inventory (`32` Workspace Projects + Root & Suites)

| Category | Path | Package Name | Tier | Files | Lines | Key Implemented Modules |
|---|---|---|---|---|---|---|
| **Contracts** | `packages/contracts` | `@nexaforge/contracts` | `L0 (0)` | `12` | `3,247` | `primitives.ts`, `errors.ts`, `security.ts`, `task-state.ts` (`13` states / `40` transitions), `tasks.ts`, `events.ts`, `verification.ts`, `subsystems.ts` |
| **Security & Telemetry** | `packages/security` | `@nexaforge/security` | `L1a (10)` | `13` | `3,933` | `path-guard.ts` (`resolveInside`), `cmd-guard.ts` (`safeSpawn`, `.cmd` unwrapping, `killProcessTree`), `env-guard.ts`, `secret-redactor.ts` (`17` rules), `log-sanitizer.ts`, `trust-policy.ts` |
| | `packages/telemetry` | `@nexaforge/telemetry` | `L1b (11)` | `6` | `678` | `logger.ts` (redacting structured logger), `telemetry.ts` (`telemetryEnabled: false` default) |
| **Events & SQLite** | `packages/event-bus` | `@nexaforge/event-bus` | `L1c (12)` | `5` | `410` | Post-commit typed `EventBus` with isolated subscriber error containment |
| | `packages/database` | `@nexaforge/database` | `L1d (13)` | `10` | `3,058` | `node:sqlite` WAL `DatabaseSync` manager, `0001_initial.sql` (`29` `STRICT` tables + `memory_fts` `FTS5` + append-only triggers), SHA-256 `EventStore`, `10` typed repositories |
| **Sandbox & Workspace** | `packages/sandbox` | `@nexaforge/sandbox` | `L2a (20)` | `10` | `1,947` | `ProcessSupervisor` (`T1_RESTRICTED_ENV`), `checkElevationStatus`, fail-closed `T2_CONTAINER` guard, `BoundedOutputCollector` |
| | `packages/workspace` | `@nexaforge/workspace` | `L2b (21)` | `13` | `4,382` | `HardenedGitRunner` (`SC-GIT`), `provisionWorktree`/`cleanupWorktree`, `ownership_locks`, `checkScopeCompliance` (`120000`/`160000`), `detectMergeConflicts` (`git merge-tree --write-tree`), checkpoints/rollback |
| **Intelligence & Assets** | `packages/registry` | `@nexaforge/registry` | `L2b (22)` | `8` | `1,564` | `AgentProfileRegistry` (neutral `UNRATED` priors, quota cooldown windows, Wilson-95 rolling telemetry) |
| | `packages/memory` | `@nexaforge/memory` | `L2b (22)` | `8` | `3,562` | `ForgeMemoryManager` (SQLite `FTS5` BM25 search, 11 categories, versioning, compression, import/export) & secret-free `HandoffManager` |
| | `packages/budget` | `@nexaforge/budget` | `L2b (22)` | `6` | `3,076` | `ForgeBudgetManager` (`MEASURED`/`ESTIMATED`/`USER_CONFIGURED`/`UNKNOWN` provenance separation, `AUTO_PAUSE_CHECKPOINT`) |
| | `packages/benchmark` | `@nexaforge/benchmark` | `L2b (22)` | `9` | `2,092` | `ForgeBenchmarkEngine` (13 categories, Wilson lower-95% CI, default `UNRATED` vs opt-in `DEMO` in `benchmarks/`) |
| | `packages/skills` | `@nexaforge/skills` | `L2b (22)` | `7` | `3,292` | `SkillValidator` & `SkillRegistry` (SHA-256 manifest + bundle check, `UNVERIFIED` default-deny, pre-spawn `S8` permission gate, `4` built-in skills in `skills/*`) |
| | `packages/workflows` | `@nexaforge/workflows` | `L2b (22)` | `8` | `1,883` | `WorkflowCatalog` & `WorkflowCompiler` (`10` domain workflow templates in `workflows/*.json`: `4,546` lines) |
| **Control Plane** | `packages/scheduler` | `@nexaforge/scheduler` | `L3 (30)` | `8` | `5,078` | `TaskStateMachine` (`T01..T40`), Kahn `DagEngine` (`E_DAG_CYCLE`, critical path, deadlock resolution), `LeaseManager` (`BEGIN IMMEDIATE`, `fencing_token`, crash recovery) |
| | `packages/verifier` | `@nexaforge/verifier` | `L3 (30)` | `13` | `5,127` | `ForgeVerifier` (`G1_EXECUTION_PROOF`..`G8_FINAL_DECISION`, 5 ordinal `VerificationLevel`s, diff anti-test-tamper inspector, dedicated `REVIEW` node attestation) |
| | `packages/router` | `@nexaforge/router` | `L3 (30)` | `7` | `2,627` | `ForgeRouter` (11-dimension deterministic scoring, `QUALITY_FIRST`/`COST_FIRST`/`BALANCED`/`CUSTOM`, compliant `S5` fallback) |
| **Adapter SDK & 8 Adapters** | `packages/sdk` | `@nexaforge/sdk` | `L4a (40)` | `10` | `1,591` | 10-method `AgentAdapter` SDK, `AdapterRegistry`, `probeAllHostAgentClis`, `@nexaforge/sdk/conformance` suite |
| | `adapters/mock` | `@nexaforge/adapter-mock` | `L4b (41)` | `6` | `1,556` | Production-guarded `MockAgentAdapter` (`DEMO/TEST ONLY`, scripted real-subprocess behaviors for `S1`–`S8`) |
| | `adapters/codex` | `@nexaforge/adapter-codex` | `L4b (41)` | `5` | `1,109` | OpenAI Codex CLI (`codex exec --json -C <wt> -s <mode>`, `.cmd` discovery verified live on `0.166.0`) |
| | `adapters/antigravity` | `@nexaforge/adapter-antigravity` | `L4b (41)` | `5` | `1,032` | Google Antigravity CLI (`agy -p --output-format stream-json --mode <m> --disable-slash-commands` + ACP args, verified live on `1.5.22`) |
| | `adapters/claude-code` | `@nexaforge/adapter-claude-code` | `L4b (41)` | `5` | `900` | Anthropic Claude Code CLI (`claude -p --output-format stream-json --permission-mode <m> --allowedTools`) |
| | `adapters/gemini` | `@nexaforge/adapter-gemini` | `L4b (41)` | `5` | `841` | Google Gemini CLI (`gemini -p '' --output-format stream-json --approval-mode <plan\|auto_edit>`, never `-y`) |
| | `adapters/opencode` | `@nexaforge/adapter-opencode` | `L4b (41)` | `5` | `795` | OpenCode CLI (`opencode run --format json --quiet --agent <plan\|build>`) |
| | `adapters/cursor` | `@nexaforge/adapter-cursor` | `L4b (41)` | `5` | `751` | Cursor Agent CLI (`cursor-agent -p --output-format stream-json`, honest `UNSUPPORTED` flags) |
| | `adapters/ollama` | `@nexaforge/adapter-ollama` | `L4b (41)` | `5` | `1,299` | Loopback `127.0.0.1:11434` `/api/chat` NDJSON adapter (`E_ADAPTER_UNSUPPORTED` on `fs:write` without `hostPatchMode`) |
| **Core Orchestrator** | `packages/core` | `@nexaforge/core` | `L4c (42)` | `11` | `10,856` | `ForgeOrchestrator`, `TaskDecomposer`, `SerializedLandingMutex`, `exportAuditBundle`/`verifyAuditBundle`, loopback `StudioServer` (`127.0.0.1:7420` HTTP+SSE) |
| **Applications** | `apps/cli` | `@nexaforge/cli` | `L5 (50)` | `25` | `6,408` | Complete 18 canonical CLI commands + `approve`, `export`, `budget`, `workspace`, `studio` extensions (`0/1/2/3/4/5/130` exit codes) |
| | `apps/web` | `@nexaforge/web` | `L5 (50)` | `19` | `9,674` | 14-view React 19 + Vite 7 + Tailwind v4 Forge Studio SPA (`Light` Argon Lumina & `Dark` Carbon Slate, `Ctrl+K`, 57-channel SSE) |
| | `apps/desktop` | `@nexaforge/desktop` | `L5 (51)` | `19` | `3,233` | Tauri v2 `src-tauri/` shell + honest `checkTauriBuildReadiness()` + Node-native `DesktopAppLauncher` |
| **Ecosystem & E2E** | `examples/custom-adapter-plugin` | `@nexaforge/example-custom-adapter-plugin` | `L5 (52)` | `4` | `606` | External 10-method `ExternalPluginAdapter` + SHA-256 `custom-changelog-guardian` skill (zero `@nexaforge/core` edits) |
| | `examples/custom-workflow-plugin` | `@nexaforge/example-custom-workflow-plugin` | `L5 (52)` | `3` | `227` | External 4-node parallel+review `WorkflowDefinition` plugin (zero `@nexaforge/core` edits) |
| | `examples/sample-buggy-repo` | `nexaforge-sample-buggy-repo` | Target Fixture | `14` | `374` | Zero-dep ESM target repo (`15` pass / `1` fail discount/tax rounding bug + `.env.canary` + doc defect) |
| | `tests/*` | `studio-e2e`, `ecosystem-extensibility`, `acceptance-e2e` | E2E Suites | `8` | `4,209` | Headless Chrome Playwright 14-view E2E, external plugin E2E, 6-part Mission `M0` + `M0-N1..N5` + `S1..S8` |

---

## 2. Key Engineering Challenges Solved During Implementation

1. **Windows NTFS Junction V8 Coverage Normalization (`vitest.config.ts`):**
   - Running Vitest through the `D:\tu-kiem-tien\NexaForge` junction initially yielded `0%` V8 coverage because V8 emits canonical target paths (`D:\tu kiem tien\NexaForge\...`). Setting `root: fs.realpathSync(rootDir)` in `vitest.config.ts` aligned V8 script URLs with source maps cleanly.
2. **Windows PowerShell `.ps1` ExecutionPolicy & `.cmd` Shim Unwrapping (`@nexaforge/security`):**
   - `resolveExecutable` rejects `.ps1` shims, prevents workspace/`cwd` binary hijacking, and safely unwraps npm `.cmd` wrappers (such as `codex.cmd`) directly into `node.exe <entrypoint.js>` with `shell: false`, avoiding `cmd.exe` metacharacter injection.
3. **Deterministic Cancellation Quiescence Under Parallel Git Worktrees (`@nexaforge/core` + `@nexaforge/security`):**
   - `ForgeOrchestrator.cancelTask` records `cancellingTaskIds` synchronously, commits SQLite `CANCELLED` before terminating the child process tree, and awaits `inFlightByTaskId` before worktree cleanup, while `safeSpawn` attaches a default `error` listener so TOCTOU `uv_spawn` `ENOENT` events never crash the process.
4. **Non-Destructive Parallel Landing (`@nexaforge/workspace` + `@nexaforge/core`):**
   - Parallel task branches (`nexaforge/<runId>/<taskId>`) are pre-checked via `git merge-tree --write-tree` (`Git >= 2.38`) inside `SerializedLandingMutex` before advancing the integration ref via `git commit-tree` + CAS `git update-ref`, ensuring conflicting parallel edits (`S4`) transition cleanly to `BLOCKED` (`E_MERGE_CONFLICT`) with zero conflict markers in the user's working tree.
5. **Dedicated `REVIEW` Workflow Node Attestation (`@nexaforge/verifier`):**
   - Built-in and custom multi-agent workflows include dedicated `kind: "REVIEW"` nodes carrying `REVIEWER_CHECK` acceptance criteria. `evaluateGate6IndependentReview` keeps `G6 = NOT_APPLICABLE` on review-only nodes while synthesizing and persisting a structural `ReviewReport` when deterministic gates (`G1–G5`) pass, allowing `G7` and `G8` to verify cleanly while forcing `REQUEST_CHANGES` if any upstream/prior gate fails.
6. **Byte-Reproducible Release Packaging (`.github/scripts/package-release-dry-run.mjs`):**
   - Pure Node 24 POSIX `ustar` archiver normalizing file sort order, permissions, UID/GID, mtimes, and RFC 1952 gzip headers produces byte-identical `.tar.gz` bundles and `SHA256SUMS.txt` digests across repeated runs.
