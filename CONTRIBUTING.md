# Contributing to NexaForge

Thank you for helping build **NexaForge** (*"Kubernetes for AI Coding Agents"*). Every contribution—whether an external `AgentAdapter`, a checksum-pinned `Skill`, a multi-agent DAG `Workflow`, a security improvement, or documentation—is governed by strict deterministic engineering and clean-room open-source standards.

---

## 1. Clean-Room & Licensing Rules (`Apache-2.0`)

NexaForge is licensed under the [**Apache License, Version 2.0**](./LICENSE). By submitting a contribution, you agree that your work is licensed under `Apache-2.0` and complies with [`docs/research/LICENSE_REVIEW.md`](./docs/research/LICENSE_REVIEW.md):

1. **100% Clean-Room Authorship:** Write all TypeScript, SQL, CSS, and Markdown from scratch against NexaForge's own [`docs/DATA_CONTRACTS.md`](./docs/DATA_CONTRACTS.md) and [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md). Never copy source files, prompts, or assets from third-party repositories.
2. **Hard Copyleft & Unlicensed Code Prohibition:** Zero lines of `AGPL-3.0`, `GPL-*`, `LGPL-*` (statically linked), `SSPL`, `CC-BY-NC-*`, `CC-BY-4.0` prose, or unlicensed ("All Rights Reserved") material may enter the repository.
3. **Permissive Dependency Allowlist:** Any proposed runtime dependency must use an ASF Category A permissive license (`Apache-2.0`, `MIT`, `ISC`, `BSD-2-Clause`, `BSD-3-Clause`, `0BSD`, `Unlicense`) and be documented in [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).
4. **Provider & Trademark Respect:** Adapters must invoke user-installed CLIs via documented flags or protocols (`shell: false`). Never bundle proprietary third-party binaries, scrape OAuth tokens, bypass provider quotas, or use third-party brand assets.

---

## 2. Development Setup

### Prerequisites
- **Node.js `>= 24.0.0` LTS** (uses built-in `node:sqlite` with WAL + FTS5)
- **Git `>= 2.43`** (`>= 2.51` recommended on Windows)
- **`pnpm@9.15.9`** via Corepack
- **Non-elevated terminal** (never run tests or CLI tasks as Windows `Administrator` or POSIX `root`)

### Bootstrap Commands

**Windows PowerShell 5.1 / 7:**
```powershell
git clone https://github.com/huyvv533/NexaForge.git
Set-Location NexaForge
corepack enable
corepack prepare pnpm@9.15.9 --activate
pnpm install --frozen-lockfile
pnpm build
pnpm test
```

**Linux / macOS:**
```bash
git clone https://github.com/huyvv533/NexaForge.git
cd NexaForge
corepack enable
corepack prepare pnpm@9.15.9 --activate
pnpm install --frozen-lockfile
pnpm build
pnpm test
```

---

## 3. Architectural & Code-Quality Invariants

Every pull request is checked automatically by CI scripts (`scripts/check-dep-graph.mjs` and `scripts/check-code-quality.mjs`) and TypeScript strict compilation:

1. **Strict Acyclic Layering (`L0` -> `L5`):**
   - `L0`: `@nexaforge/contracts`
   - `L1`: `security` (`10`) < `telemetry` (`11`) < `event-bus` (`12`) < `database` (`13`)
   - `L2`: `sandbox` (`20`) < `workspace` (`21`) < `memory`, `budget`, `benchmark`, `skills`, `workflows`, `registry` (`22`)
   - `L3`: `router`, `verifier`, `scheduler` (`30` — zero cross-imports among `L3` peers)
   - `L4`: `sdk` (`40`) < `adapters/*` (`41`) < `core` (`42`)
   - `L5`: `apps/cli`, `apps/web` (`50`) < `apps/desktop` (`51`)
   - Every internal import MUST satisfy `tier(importer) > tier(imported)`.
2. **Zero Type Escapes:** `strict: true` and `noUncheckedIndexedAccess: true` are mandatory. Explicit `any`, `as any`, `@ts-ignore`, `@ts-nocheck`, and `dangerouslySetInnerHTML` are blocked by `pnpm check:quality`.
3. **Real Behavioral Tests Only:** Do **not** use `.skip`, `.only`, `xit`, `xdescribe`, or `vi.mock()`. Test against real temporary SQLite WAL databases and real temporary Git repositories in `os.tmpdir()`, and always clean up temporary directories in `afterEach`/`finally`.
4. **Windows & Cross-Platform Safety:**
   - Never spawn subprocesses with `shell: true`. Use `@nexaforge/security` `safeSpawn` / `resolveExecutable` (which safely resolves `.exe` and `.cmd` entrypoints and refuses `.ps1` shims).
   - Canonicalize all workspace file operations through `resolveInside()` (`fs.realpathSync.native`).
   - Pass every untrusted string going to logs, events, memory, handoffs, or HTTP responses through `@nexaforge/security` secret redaction.

---

## 4. Extending NexaForge Without Modifying Core

Before editing `@nexaforge/core`, check whether your contribution belongs in an extensible plugin layer:
- **New AI Coding Agent Integration:** Implement the 10-method `AgentAdapter` interface using `@nexaforge/sdk` and verify it with `defineAdapterConformanceSuite` from `@nexaforge/sdk/conformance`. See [`docs/guides/ADAPTER_DEVELOPMENT.md`](./docs/guides/ADAPTER_DEVELOPMENT.md).
- **New Workflow or Skill:** Author a SHA-256 checksum-pinned `skill.json` + `PROMPT.md` or a declarative `WorkflowDefinition` DAG JSON/TS module using `@nexaforge/skills` and `@nexaforge/workflows`. See [`docs/guides/WORKFLOW_AND_SKILL_DEVELOPMENT.md`](./docs/guides/WORKFLOW_AND_SKILL_DEVELOPMENT.md).

---

## 5. Pull Request Checklist

Run all verification gates locally before opening a Pull Request:

```bash
pnpm check:deps
pnpm check:quality
pnpm build
pnpm typecheck
pnpm test:coverage
node apps/cli/dist/bin.js doctor --json
node apps/cli/dist/bin.js workflows validate
```

Include in your Pull Request description:
- **Problem & Architectural Scope:** Which package(s) and topological tier (`L0–L5`) are touched.
- **Verification Evidence:** Exact test commands run, coverage output (`>= 85%` lines on core/CLI/desktop packages; `>= 75%` on web UI), and CLI/Studio verification output.
- **Security & Honesty Check:** Confirmation of `shell: false`, path confinement, secret redaction, and accurate capability reporting (`UNSUPPORTED` where a tool lacks a feature).
