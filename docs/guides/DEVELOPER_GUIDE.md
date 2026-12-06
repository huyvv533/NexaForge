# NexaForge Developer Guide

This guide explains the internal workspace structure, topological dependency laws, build/test workflows, debugging patterns, and security invariants for contributors working inside the **NexaForge** monorepo.

---

## 1. Monorepo Directory Layout

NexaForge is organized as a `pnpm` workspace (`pnpm-workspace.yaml` -> `packages/*`, `adapters/*`, `apps/*`) with 29 workspace packages plus root scripts, built-in skills/workflows, acceptance examples, and E2E suites:

```text
NexaForge/
├── packages/
│   ├── contracts/        # Tier 0  (L0): Zod schemas, 13 TaskStates, 8 Gates, ULIDs, errors
│   ├── security/         # Tier 10 (L1a): resolveInside, safeSpawn, 17-rule secret redactor
│   ├── telemetry/        # Tier 11 (L1b): Redacted structured logger (external telemetry OFF)
│   ├── event-bus/        # Tier 12 (L1c): Post-commit typed event bus
│   ├── database/         # Tier 13 (L1d): Node 24 node:sqlite WAL, migrations, EventStore
│   ├── sandbox/          # Tier 20 (L2a): ProcessSupervisor (T1 restricted env, PID tree kill, T2)
│   ├── workspace/        # Tier 21 (L2b): Git worktrees, ownership locks, git merge-tree check
│   ├── memory/           # Tier 22 (L2c): SQLite FTS5 memory & secret-free HandoffPackage
│   ├── budget/           # Tier 22 (L2c): Provenance ledger & AUTO_PAUSE_CHECKPOINT caps
│   ├── benchmark/        # Tier 22 (L2c): 13 categories & Wilson 95% lower-bound scoring
│   ├── skills/           # Tier 22 (L2c): SHA-256 pinned SkillValidator & SkillRegistry
│   ├── workflows/        # Tier 22 (L2c): Deterministic DAG WorkflowCatalog & WorkflowCompiler
│   ├── registry/         # Tier 22 (L2c): AgentProfileRegistry & capability persistence
│   ├── router/           # Tier 30 (L3):  ForgeRouter (explainable scoring & quota fallback)
│   ├── verifier/         # Tier 30 (L3):  ForgeVerifier (Gates G1..G8 & 5 verification levels)
│   ├── scheduler/        # Tier 30 (L3):  TaskStateMachine, DagEngine, LeaseManager, recovery
│   ├── sdk/              # Tier 40 (L4a): AgentAdapter SDK, AdapterRegistry, conformance suite
│   └── core/             # Tier 42 (L4c): ForgeOrchestrator, AuditBundle, StudioServer (HTTP/SSE)
├── adapters/             # Tier 41 (L4b): mock, codex, antigravity, claude-code, gemini, opencode, cursor, ollama
├── apps/
│   ├── cli/              # Tier 50 (L5a): 18 canonical + 4 extension CLI commands
│   ├── web/              # Tier 50 (L5a): Forge Studio React 19 + Tailwind v4 SPA (14 views)
│   └── desktop/          # Tier 51 (L5b): Chromium --app desktop launcher + Tauri v2 src-tauri
├── skills/               # 4 built-in SHA-256 pinned skill packages (code-analyzer, tdd-bugfix, ...)
├── workflows/            # 10 built-in multi-agent DAG workflow JSON templates
├── examples/             # sample-buggy-repo + external adapter & workflow plugin examples
├── tests/                # Cross-package studio-e2e, ecosystem-extensibility, acceptance-e2e
└── scripts/              # check-dep-graph.mjs & check-code-quality.mjs
```

---

## 2. Topological Dependency Law (`check:deps`)

Every internal `@nexaforge/*` dependency in `package.json` MUST satisfy:

```text
tier(importer) > tier(imported)
```

For example:
- `@nexaforge/router`, `@nexaforge/verifier`, and `@nexaforge/scheduler` are all at Tier `30` (`L3`), so **none of them may import each other**—`@nexaforge/core` (Tier `42`) composes them.
- `@nexaforge/web` (Tier `50`) imports runtime schemas/types from `@nexaforge/contracts` (Tier `0`) and communicates with `@nexaforge/core` strictly over loopback HTTP + SSE (`127.0.0.1:7420`), keeping Node-only `node:sqlite` / `child_process` APIs completely out of the browser bundle.

Verify the dependency graph after changing any `package.json`:

```bash
pnpm check:deps
```

---

## 3. Daily Build, Typecheck & Test Commands

| Task | Command | Notes |
|---|---|---|
| **Build all 29 packages** | `pnpm build` | Compiles TypeScript packages in topological order + bundles `apps/web/dist` via Vite. |
| **Build a single package** | `pnpm --filter @nexaforge/verifier build` | Fast incremental build when iterating on one subsystem. |
| **Strict workspace typecheck** | `pnpm typecheck` | Enforces `strict: true`, `noUncheckedIndexedAccess: true`, `noEmit`. |
| **Static code-quality scan** | `pnpm check:quality` | Fails on any `any`, `@ts-ignore`, `@ts-nocheck`, `dangerouslySetInnerHTML`, `.skip`, or `.only`. |
| **Run full test suite** | `pnpm test` | Executes Vitest across unit, integration, conformance, and E2E suites. |
| **Run targeted package tests** | `npx vitest run packages/verifier` | Fast feedback loop during TDD. |
| **Run V8 coverage report** | `pnpm test:coverage` | Generates V8 line/branch/function coverage in `coverage/`. |

---

## 4. Non-Negotiable Engineering Rules

1. **Test-Driven Development with Real Primitives (Zero `vi.mock()`):**
   - Never mock SQLite or Git. Allocate isolated temporary directories with `fs.mkdtempSync(path.join(os.tmpdir(), 'nf-test-'))`, open a real `openDatabase()` WAL file, run `git init`, and remove the temp directory in `afterEach`.
2. **Deterministic Control Plane Only:**
   - Scheduler ordering (`planDispatch`), state transitions (`TaskStateMachine`), router scoring (`ForgeRouter`), and verification verdicts (`ForgeVerifier` Gates `G1–G8`) must never depend on `Math.random()` or unvalidated LLM prose.
3. **Subprocess & Filesystem Hygiene (`@nexaforge/security`):**
   - Never call `child_process.exec` or pass `shell: true`. Always use `safeSpawn` / `ProcessSupervisor` with explicit argument arrays.
   - Always validate workspace-relative paths via `resolveInside(workspaceRoot, candidatePath)` before reading or writing files.
   - Redact untrusted output with `redactString()` / `redactSecrets()` before persisting or streaming.
4. **Honest Provenance & Capability Reporting:**
   - Never return fake token counts or fabricated USD costs. Tag usage with honest `Provenance` (`MEASURED`, `ESTIMATED`, `USER_CONFIGURED`, or `UNKNOWN`) and return `Unsupported(capability, adapterId)` (`E_ADAPTER_UNSUPPORTED`) whenever an external CLI lacks a capability.

---

## 5. Working on Forge Studio (`apps/web`) & Loopback API

`StudioServer` in `@nexaforge/core` serves both `/api/v1/*` JSON/SSE routes and compiled static assets from `apps/web/dist`:

1. After editing files in `apps/web/src/`, rebuild the web bundle:
   ```bash
   pnpm --filter @nexaforge/web build
   ```
2. Launch the loopback Studio server against any initialized Git repo:
   ```bash
   node apps/cli/dist/bin.js dashboard --dir /path/to/repo --allow-mock
   ```
3. Verify zero console/page/HTTP-5xx regressions across all 14 views using the live headless Chrome Playwright E2E test:
   ```bash
   npx vitest run tests/studio-e2e
   ```
