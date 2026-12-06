# NexaForge

> **"Kubernetes for AI Coding Agents — One project. Multiple AI agents. Verifiable results."**

**License:** `Apache-2.0` · **Version:** `0.1.0` · **Runtime:** `Node.js >= 24.0.0` (built-in `node:sqlite` WAL + FTS5) · **Package Manager:** `pnpm@9.15.9` · **Default Isolation:** `T1_RESTRICTED_ENV` (Git worktree + restricted process environment)

🌐 **Languages:** **English** | [Tiếng Việt (README.vi.md)](./README.vi.md)

📖 **Documentation:** [Installation](./docs/guides/INSTALLATION.md) · [Quickstart](./docs/guides/QUICKSTART.md) · [Developer Guide](./docs/guides/DEVELOPER_GUIDE.md) · [Adapter SDK Guide](./docs/guides/ADAPTER_DEVELOPMENT.md) · [Workflow & Skill Guide](./docs/guides/WORKFLOW_AND_SKILL_DEVELOPMENT.md) · [Architecture](./docs/ARCHITECTURE.md) · [Security Policy](./SECURITY.md) · [Roadmap](./ROADMAP.md)

---

## 1. What Is NexaForge?

**NexaForge** is an open-source (`Apache-2.0`), local-first multi-agent orchestration platform for software engineering repositories. Instead of trusting a single AI prompt loop to analyze, edit, test, and declare its own work finished, NexaForge separates the **Deterministic Control Plane** (scheduling, Git worktree isolation, file-ownership locks, routing, secret scrubbing, budget caps, and 8-gate verification) from the **Untrusted AI Execution Plane** (external and local coding agent CLIs).

NexaForge coordinates heterogeneous AI coding tools—such as **OpenAI Codex CLI**, **Google Antigravity CLI (`agy`)**, **Anthropic Claude Code**, **Google Gemini CLI**, **OpenCode**, **Cursor Agent CLI**, and **Ollama**—across acyclic task DAGs, runs real repository test suites independently, enforces cross-agent code review, and records every state transition in a tamper-evident SHA-256 hash-chained SQLite WAL audit log.

---

## 2. Why NexaForge Is Needed

Modern teams frequently have access to multiple AI coding agents, each with distinct strengths in architecture analysis, rapid refactoring, security review, or offline privacy. Running them ad hoc against a single checkout creates five recurring failure modes:

1. **Self-Reported Hallucinations ("Tests Passed!"):** Autonomous agents routinely exit `0` and claim success when tests were never run, assertions were `.skip`-ped, or unrelated files were broken.
2. **Parallel Working-Tree Collisions:** Running two coding agents simultaneously in one working directory corrupts `.git/index`, overwrites edits, and mixes unverified diffs.
3. **Opaque Routing & Quota Lock-In:** When a primary provider hits rate or quota limits (`E_QUOTA_EXHAUSTED`), manual copy-pasting loses task context—or worse, leaks raw `.env` secrets between tools.
4. **Prompt Injection into Orchestration Logic:** If an LLM controls task state transitions or completion verdicts, untrusted repository text or tool output can trick the orchestrator into marking failed or out-of-scope changes complete.
5. **Native Build Friction on Windows:** Local orchestrators relying on C++ SQLite addons (`better-sqlite3` / `node-gyp`) frequently fail to install on Windows workstations without Visual Studio C++ build tools.

NexaForge solves these structurally: **LLMs never mutate task states**, parallel tasks run in isolated Git worktrees with pre-landing `git merge-tree` conflict detection, Node.js `v24+` built-in `node:sqlite` provides zero-native-compilation ACID persistence with native FTS5 search, and **no task reaches `COMPLETED` without independent deterministic verification**.

---

## 3. Key Differentiators

- **🛡️ "No Evidence, No Completion" (`@nexaforge/verifier`):** An 8-gate deterministic verification pipeline (`G1_EXECUTION_PROOF`, `G2_FILE_SCOPE`, `G3_TEST_EXECUTION`, `G4_REGRESSION`, `G5_SECURITY_SCAN`, `G6_INDEPENDENT_REVIEW`, `G7_ACCEPTANCE_CRITERIA`, `G8_FINAL_DECISION`) and 5 ordinal verification levels (`AGENT_REPORTED_SUCCESS` -> `PROCESS_EXITED_OK` -> `TESTS_PASSED` -> `INDEPENDENTLY_VERIFIED` -> `HUMAN_APPROVED`). Even if an agent prints `"100% tests passed"`, Gate 3 spawns the real test runner directly with `shell: false`, Gate 2 blocks out-of-scope paths and symlink/NTFS-junction escapes, Gate 4 detects `.skip`/deleted assertions, Gate 5 scans diffs for leaked secrets, and Gate 6 enforces `reviewer != author` cross-agent review.
- **⏱️ Deterministic 13-State Machine & DAG Scheduler (`@nexaforge/scheduler`):** Pure TypeScript + SQLite `BEGIN IMMEDIATE` state transitions across 13 canonical states (`CREATED`, `PLANNED`, `QUEUED`, `ASSIGNED`, `RUNNING`, `BLOCKED`, `RETRYING`, `REVIEWING`, `VERIFYING`, `AWAITING_APPROVAL`, `COMPLETED`, `FAILED`, `CANCELLED`), Kahn topological cycle detection, critical-path priority ordering, monotonic `fencing_token` leases, and automatic crash/restart recovery (`resume`).
- **🧭 Explainable Multi-Agent Router (`@nexaforge/router`):** Deterministic scoring across `QUALITY_FIRST`, `COST_FIRST`, `BALANCED`, and `CUSTOM` policies using Wilson 95% lower-bound benchmark scores across 13 categories, honest provenance badges (`MEASURED`, `INSUFFICIENT_DATA`, `UNRATED`, `DEMO`), hard policy filters (`LOCAL_ONLY`, `ALLOW_PROVIDERS`, `MAX_ESTIMATED_COST_USD`), and compliant quota cooldown + fallback without ToS-violating key rotation.
- **🌿 Git Worktree Isolation & Atomic Landing (`@nexaforge/workspace`):** Every task attempt runs in `.nexaforge/worktrees/<wt_id>` on branch `nexaforge/<wfr_id>/<taskKey>/att-<n>` with explicit read/write glob ownership locks and pre-flight `git merge-tree --write-tree` conflict checks before landing onto the integration branch.
- **🧠 SQLite FTS5 Memory & Secret-Free Handoffs (`@nexaforge/memory` & `@nexaforge/security`):** `unicode61` BM25 full-text memory search, versioned entries, and structured retry/fallback `HandoffPackage` bundles scanned by a 17-rule multi-sink secret redactor (`secretScanPassed: true`).

---

## 4. Verified Working Features (`v0.1.0`)

Every capability listed below is implemented in this repository and verified by automated unit, integration, conformance, and headless Chrome Playwright E2E suites:

| Subsystem | Workspace Package(s) | Verified Capabilities |
|---|---|---|
| **Contracts & Schemas** | `@nexaforge/contracts` (`L0`) | Strict Zod schemas, ULIDs, 13 `TaskState` guards, 8-Gate types, canonical JSON, exit codes `0/1/2/3/4/5/130`. |
| **Security & Process Guard** | `@nexaforge/security`, `@nexaforge/sandbox` (`L1`/`L2`) | `resolveInside()` (`fs.realpathSync.native`, NTFS junction/UNC/ADS/device rejection), `shell: false` safe `.exe`/`.cmd` spawn (never `.ps1`), env allowlist, PID + start-time process-tree termination (`taskkill /PID /T /F` on Windows), 17-rule secret redactor. |
| **SQLite WAL & Event Chain** | `@nexaforge/database`, `@nexaforge/event-bus`, `@nexaforge/telemetry` (`L1`) | Node 24 `node:sqlite` WAL migrations, `STRICT` tables, `BEFORE UPDATE/DELETE` immutability triggers on `events`, SHA-256 `prev_hash -> hash` chain, redacted structured logging (external telemetry OFF by default). |
| **Workspace, Memory & Budget** | `@nexaforge/workspace`, `@nexaforge/memory`, `@nexaforge/budget`, `@nexaforge/benchmark`, `@nexaforge/registry` (`L2`) | Per-attempt Git worktrees, ownership locks, `git merge-tree` conflict detection, FTS5 BM25 memory + handoffs, provenance-tagged budget ledger (`AUTO_PAUSE_CHECKPOINT`), 13-category benchmark engine. |
| **Decision & Gate Engines** | `@nexaforge/scheduler`, `@nexaforge/router`, `@nexaforge/verifier` (`L3`) | Acyclic DAG admission, leased dispatch, explainable routing (`--route-explain`), 8-gate `ForgeVerifier`. |
| **Adapter SDK & 8 Adapters** | `@nexaforge/sdk`, `@nexaforge/adapter-{mock,codex,antigravity,claude-code,gemini,opencode,cursor,ollama}` (`L4`) | 10-method `AgentAdapter` interface, reusable Vitest `defineAdapterConformanceSuite` (`@nexaforge/sdk/conformance`), production mock guardrails (`--allow-mock` required), host CLI probing. |
| **Skills & Workflows** | `@nexaforge/skills`, `@nexaforge/workflows` (`L2`) | 4 SHA-256 checksum-pinned built-in skills (`code-analyzer`, `tdd-bugfix`, `security-scanner`, `doc-synchronizer`) with prompt-injection/OS-weakening checks, plus 10 built-in multi-agent DAG workflows (+ 10 aliases). |
| **Forge CLI (18 + 4 Commands)** | `@nexaforge/cli` (`apps/cli`, `L5`) | All 18 canonical commands + `approve`, `export`, `budget`, `workspace` (and `studio` alias), human + `--json` output, audit bundle export & cryptographic verification (`verify --audit`). |
| **Forge Studio & Desktop** | `@nexaforge/core`, `@nexaforge/web`, `@nexaforge/desktop` (`L4`/`L5`) | Loopback `127.0.0.1:7420` HTTP+SSE server with CSPRNG Bearer/HttpOnly cookie auth, 14 live React 19 views (Light & Dark themes, `Ctrl+K` Command Palette), Chromium `--app` desktop launcher, and Tauri v2 `src-tauri` configuration. |

---

## 5. Known Limitations & Roadmap (Architectural Honesty)

NexaForge enforces strict transparency between what works out of the box today and what depends on host toolchains or upcoming roadmap milestones:

> [!WARNING]
> **Git Worktrees Are NOT an OS Security Sandbox (`T1_RESTRICTED_ENV` Default):**
> By default, NexaForge isolates concurrent tasks in separate Git worktrees and restricts child environment variables and binary lookup (`shell: false`). While Gate 2 (`G2_FILE_SCOPE`) and Gate 5 (`G5_SECURITY_SCAN`) deterministically detect and roll back unauthorized repository changes before merge, third-party agent CLIs in `T1_RESTRICTED_ENV` still run as normal user-space processes under your OS account. When evaluating untrusted repositories, use opt-in container isolation (`T2_CONTAINER` with Docker/Podman) or a dedicated VM. See [`SECURITY.md`](./SECURITY.md) for full details.

- **Bring-Your-Own CLI & Credentials for Cloud Agents:** NexaForge does **not** bundle proprietary agent binaries, model weights, or API keys. Running live cloud tasks with `codex`, `antigravity`, `claude-code`, `gemini`, `opencode`, or `cursor` requires installing and authenticating those CLIs on your host `PATH`. For offline deterministic evaluation and CI testing without cloud credentials, pass `--allow-mock`.
- **Ollama Autonomous File-Editing Boundary:** Upstream Ollama (`/api/chat`) is a local model inference API rather than an autonomous file-editing coding CLI. `@nexaforge/adapter-ollama` natively supports `networkEgress: 'NONE'` read-only code analysis, security/code review, and structured outputs, and explicitly reports autonomous file editing as `UNSUPPORTED` (`E_ADAPTER_UNSUPPORTED`) unless `hostPatchMode` is explicitly enabled in adapter settings.
- **Tauri v2 Native Binary Packaging Requires Rust (`cargo`):** `apps/desktop` includes complete Tauri v2 configuration (`src-tauri/tauri.conf.json`, capabilities, and Rust shell sources) plus a zero-Rust Node/Chromium `--app` desktop launcher (`node apps/desktop/dist/bin.js`). Compiling standalone native `.msi`/`.exe`/`.dmg`/`.AppImage` installers requires installing the Rust toolchain (`rustc` + `cargo`); `node apps/desktop/dist/bin.js --check-tauri --json` honestly reports `RUST_TOOLCHAIN_NOT_INSTALLED` when `cargo` is not installed.
- **Node.js `v24` `node:sqlite` Experimental Notice:** Node.js `v24.x` prints `ExperimentalWarning: SQLite is an experimental feature` to `stderr` when initializing `node:sqlite`. Machine-readable `--json` outputs on `stdout` remain clean and schema-valid.
- **Roadmap to `v1.0` ([`ROADMAP.md`](./ROADMAP.md)):**
  - **Waves 0–4 (Completed & Verified):** Architecture, Threat Model, 29-package `L0–L5` core/verifier/router/SDK/adapters/skills/workflows, 18-command CLI, 14-view Forge Studio, and Desktop launcher.
  - **Wave 5 (Active):** `examples/sample-buggy-repo`, 6-part end-to-end Mission `M0`, Adversarial Suite `S1–S8`, external plugin extensibility examples, and open-source documentation/CI readiness.
  - **Wave 6 (Upcoming):** Stryker mutation-testing ratchets on critical state/verifier gates, expanded `T2_CONTAINER` presets, signed release tarballs/installers, and `v1.0.0` release gate.

---

## 6. Cross-Platform Installation

### Prerequisites
- **Node.js `>= 24.0.0` LTS** (required for built-in `node:sqlite` WAL + FTS5 and Windows `.cmd` spawn protections)
- **Git `>= 2.43`** (`>= 2.51` recommended on Windows)
- **`pnpm@9.15.9`** (via Node.js Corepack)
- **Non-elevated user shell** (NexaForge refuses to execute tasks as Windows `Administrator` or POSIX `root` per `SC-PROC-03`)

### Windows (PowerShell 5.1 / PowerShell 7)
```powershell
git clone https://github.com/huyvv533/NexaForge.git
Set-Location NexaForge
corepack enable
corepack prepare pnpm@9.15.9 --activate
pnpm install --frozen-lockfile
pnpm build
node apps/cli/dist/bin.js --version
```

### Linux & macOS (bash / zsh)
```bash
git clone https://github.com/huyvv533/NexaForge.git
cd NexaForge
corepack enable
corepack prepare pnpm@9.15.9 --activate
pnpm install --frozen-lockfile
pnpm build
node apps/cli/dist/bin.js --version
```

> 💡 For global linking (`pnpm link --global`), troubleshooting Windows ExecutionPolicy shims, container setup, and Tauri desktop prerequisites, see [`docs/guides/INSTALLATION.md`](./docs/guides/INSTALLATION.md).

---

## 7. Quick Runnable Demo (Zero API Keys Required)

You can run the complete orchestration, Git worktree isolation, 8-gate verification, audit export, and Forge Studio pipeline locally in under 60 seconds using `--allow-mock` against a fresh temporary Git repository.

### Windows PowerShell 5.1
```powershell
# Assuming $NEXAFORGE_ROOT points to your built NexaForge checkout:
$NEXAFORGE_CLI = Join-Path (Get-Location) "apps\cli\dist\bin.js"
$DEMO_DIR = Join-Path ([System.IO.Path]::GetTempPath()) "nexaforge-demo"
New-Item -ItemType Directory -Force -Path $DEMO_DIR | Out-Null
git -C $DEMO_DIR init -b main
git -C $DEMO_DIR config user.email "demo@example.local"
git -C $DEMO_DIR config user.name "NexaForge Demo"
Set-Content -Path (Join-Path $DEMO_DIR "README.md") -Value "# Demo Repo" -Encoding UTF8
git -C $DEMO_DIR add README.md
git -C $DEMO_DIR commit -m "chore: initial commit"

# 1. Initialize .nexaforge/config.json and SQLite WAL database
node $NEXAFORGE_CLI init --dir $DEMO_DIR

# 2. Run host, SQLite WAL+FTS5, Git, and CLI diagnostics
node $NEXAFORGE_CLI doctor --dir $DEMO_DIR

# 3. Preview an acyclic multi-agent workflow DAG
node $NEXAFORGE_CLI plan "Audit repository health" --workflow code-review --dir $DEMO_DIR

# 4. Execute a deterministic workflow run with 8-gate verification (mock mode)
node $NEXAFORGE_CLI run "Audit repository health" --mode analysis-only --allow-mock --allow-dirty --dir $DEMO_DIR

# 5. Inspect run status and launch Forge Studio on http://127.0.0.1:7420
node $NEXAFORGE_CLI status --dir $DEMO_DIR
node $NEXAFORGE_CLI dashboard --dir $DEMO_DIR --no-open --once --json
```

### Linux & macOS
```bash
NEXAFORGE_CLI="$(pwd)/apps/cli/dist/bin.js"
DEMO_DIR="$(mktemp -d)"
git -C "$DEMO_DIR" init -b main
git -C "$DEMO_DIR" config user.email "demo@example.local"
git -C "$DEMO_DIR" config user.name "NexaForge Demo"
printf "# Demo Repo\n" > "$DEMO_DIR/README.md"
git -C "$DEMO_DIR" add README.md
git -C "$DEMO_DIR" commit -m "chore: initial commit"

node "$NEXAFORGE_CLI" init --dir "$DEMO_DIR"
node "$NEXAFORGE_CLI" doctor --dir "$DEMO_DIR"
node "$NEXAFORGE_CLI" plan "Audit repository health" --workflow code-review --dir "$DEMO_DIR"
node "$NEXAFORGE_CLI" run "Audit repository health" --mode analysis-only --allow-mock --allow-dirty --dir "$DEMO_DIR"
node "$NEXAFORGE_CLI" status --dir "$DEMO_DIR"
node "$NEXAFORGE_CLI" dashboard --dir "$DEMO_DIR" --no-open --once --json
```

> **Note on Host CLI Routing:** If real coding CLIs (`codex`, `agy`, `claude`, etc.) are already installed on your `PATH`, `ForgeRouter` prioritizes real installed adapters over `mock` even when `--allow-mock` is set; on machines without cloud CLIs installed, `--allow-mock` routes directly to the built-in deterministic `mock` adapter.

To launch **Forge Studio** interactively in your browser, omit `--once` and `--no-open`:
```bash
node apps/cli/dist/bin.js dashboard --dir "$DEMO_DIR"
```

See [`docs/guides/QUICKSTART.md`](./docs/guides/QUICKSTART.md) for inspecting tasks, viewing 8-gate reports, searching FTS5 memory, and exporting/verifying SHA-256 audit bundles.

---

## 8. Integrating Real AI Coding Agents

NexaForge discovers installed agent CLIs on your `PATH` without shell interpolation (`shell: false`) and never executes PowerShell `.ps1` shims. Check what is installed on your machine at any time:

```bash
node apps/cli/dist/bin.js agents list
node apps/cli/dist/bin.js agents check
```

| Adapter ID | Supported Tool / Runtime | Binary Probed (`Win32` / `POSIX`) | Network Egress | Notes & Capability Profile |
|---|---|---|---|---|
| `codex` | OpenAI Codex CLI | `codex.exe`, `codex.cmd` / `codex` | `PROVIDER_API` | Uses your local `codex login` or `OPENAI_API_KEY`; JSONL event stream & sandbox mode selection. |
| `antigravity` | Google Antigravity CLI | `agy.exe`, `agy.cmd` / `agy` | `PROVIDER_API` | Invokes documented `agy` non-interactive stream-json / ACP stdio flags. |
| `claude-code` | Anthropic Claude Code CLI | `claude.exe`, `claude.cmd` / `claude` | `PROVIDER_API` | Uses your authenticated `claude` session; supports `AUTHOR` & `REVIEWER` roles. |
| `gemini` | Google Gemini CLI | `gemini.exe`, `gemini.cmd` / `gemini` | `PROVIDER_API` | Invokes `gemini` non-interactive JSON stream output. |
| `opencode` | OpenCode CLI | `opencode.exe`, `opencode.cmd` / `opencode` | `PROVIDER_API` | Non-interactive `opencode run --format json` execution. |
| `cursor` | Cursor Agent CLI | `cursor-agent.exe`, `cursor-agent.cmd` / `cursor-agent` | `PROVIDER_API` | Spawns `cursor-agent`; marks unavailable upstream cost telemetry honestly as `UNSUPPORTED`. |
| `ollama` | Ollama Local Runtime | `ollama.exe` / `ollama` + `http://127.0.0.1:11434` | `NONE` | Zero external network egress (`LOCAL_ONLY` compatible). Native for `ANALYSIS` & `REVIEW`; autonomous file edits require opt-in `hostPatchMode`. |
| `mock` | Deterministic Test/Demo Adapter | Built-in (`@nexaforge/adapter-mock`) | `NONE` | Blocked in production runs unless `--allow-mock` or `NEXAFORGE_ENV=test\|demo` is explicitly set. |

Want to connect your own internal or third-party coding CLI without modifying `@nexaforge/core`? Follow the step-by-step [Adapter Development Guide](./docs/guides/ADAPTER_DEVELOPMENT.md).

---

## 9. System & Layer Architecture

### 9.1 Strict Acyclic 6-Layer Monorepo (`L0`–`L5`)

Every internal import in NexaForge strictly obeys `tier(importer) > tier(imported)`, enforced automatically by `node scripts/check-dep-graph.mjs`:

```mermaid
flowchart TD
    subgraph L5["Layer 5 — User Surfaces (apps/*)"]
        CLI["@nexaforge/cli (18 Canonical + 4 Extension Commands)"]
        WEB["@nexaforge/web (Forge Studio · 14 Views · Light/Dark)"]
        DSK["@nexaforge/desktop (Chromium App Launcher + Tauri v2 Shell)"]
    end

    subgraph L4["Layer 4 — Orchestration Facade, Adapter SDK & 8 Adapters"]
        CORE["@nexaforge/core (ForgeOrchestrator + Loopback 127.0.0.1:7420 HTTP/SSE)"]
        ADP["@nexaforge/adapter-* (mock, codex, antigravity, claude-code, gemini, opencode, cursor, ollama)"]
        SDK["@nexaforge/sdk (10-Method AgentAdapter SDK + Conformance Suite)"]
    end

    subgraph L3["Layer 3 — Deterministic Decision & Gate Engines"]
        SCH["@nexaforge/scheduler (13-State Machine, Kahn DAG, Leases, Recovery)"]
        RTR["@nexaforge/router (Explainable Scoring, Policies & Quota Fallback)"]
        VER["@nexaforge/verifier (8-Gate Pipeline G1..G8 & 5 Verification Levels)"]
    end

    subgraph L2["Layer 2 — Domain Subsystems"]
        WSP["@nexaforge/workspace (Git Worktrees, Locks, Merge-Tree Check)"]
        SBX["@nexaforge/sandbox (T1 Process Supervisor, Tree Kill, Opt-in T2)"]
        MEM["@nexaforge/memory (SQLite FTS5 Search & Secret-Free Handoffs)"]
        BUD["@nexaforge/budget (Provenance Ledger & Auto-Pause Caps)"]
        BMK["@nexaforge/benchmark (13 Categories & Wilson 95% Scoring)"]
        SKL["@nexaforge/skills (SHA-256 Pinned Skill Manifests)"]
        WFL["@nexaforge/workflows (10 Multi-Agent DAG Templates)"]
        REG["@nexaforge/registry (Agent Profiles & Capability Persistence)"]
    end

    subgraph L1["Layer 1 — Infrastructure Primitives"]
        DB["@nexaforge/database (node:sqlite WAL & SHA-256 Event Chain)"]
        BUS["@nexaforge/event-bus (Post-Commit Typed Subscriber Bus)"]
        SEC["@nexaforge/security (Path Guards, Safe Spawn, 17-Rule Secret Redactor)"]
        TEL["@nexaforge/telemetry (Redacted Logger · External Telemetry OFF)"]
    end

    subgraph L0["Layer 0 — Foundation"]
        CON["@nexaforge/contracts (Zod Contracts, States, Errors, ULIDs)"]
    end

    CLI --> CORE
    WEB -->|"HTTP + SSE (127.0.0.1:7420)"| CORE
    DSK --> WEB & CORE
    CORE --> SCH & RTR & VER & ADP & SDK
    ADP --> SDK & SBX & SEC & TEL & CON
    SDK --> SEC & TEL & CON
    SCH --> WSP & BUD & REG & DB & BUS & SEC & TEL & CON
    RTR --> BMK & BUD & REG & MEM & DB & SEC & TEL & CON
    VER --> WSP & SBX & SKL & DB & BUS & SEC & TEL & CON
    WSP & SBX & MEM & BUD & BMK & SKL & WFL & REG --> DB & BUS & SEC & TEL & CON
    DB & BUS & SEC & TEL --> CON
```

### 9.2 Deterministic Execution & 8-Gate Verification Flow

```mermaid
sequenceDiagram
    participant Dev as Developer (CLI / Studio)
    participant Core as @nexaforge/core
    participant Sched as @nexaforge/scheduler
    participant Router as @nexaforge/router
    participant Work as @nexaforge/workspace
    participant Author as Author Agent (Worktree)
    participant Review as Reviewer Agent (reviewer != author)
    participant Verify as @nexaforge/verifier (G1..G8)
    participant SQLite as SQLite WAL + Hash Chain

    Dev->>Core: nexaforge run (goal / --workflow)
    Core->>Sched: Validate acyclic DAG & admit root tasks
    Sched->>SQLite: BEGIN IMMEDIATE (CREATED -> PLANNED -> QUEUED)
    Sched->>Router: Score eligible Author agents + check budget cap
    Sched->>SQLite: Claim atomic lease (QUEUED -> ASSIGNED, fencing_token++)
    Core->>Work: Provision isolated Git worktree (.nexaforge/worktrees/<wt_id>)
    Core->>Author: executeTask() in restricted env (shell: false)
    Author-->>Core: Exit 0 + worktree edits (self-reported claim = Level 0)
    Core->>Work: Freeze worktree & compute secret-redacted DiffPreview
    Core->>Review: Read-only cross-agent review of frozen diff
    Review-->>Core: Structured ReviewReport
    Core->>Verify: Execute Gates G1..G8 (exec proof, scope, real tests, regression, sec scan, review, ACs)
    alt G8 == ACCEPT (LOW/MEDIUM risk)
        Verify->>Work: git merge-tree conflict check -> atomic land to integration branch
        Verify->>SQLite: VERIFYING -> COMPLETED + append SHA-256 chained event
    else G8 == ACCEPT (HIGH/CRITICAL risk or APPROVAL_GATE)
        Verify->>SQLite: VERIFYING -> AWAITING_APPROVAL (human gate)
    else G8 == REWORK (attempts remaining)
        Verify->>Work: Rollback & discard dirty worktree
        Verify->>SQLite: Save secret-free HandoffPackage -> RETRYING
    else G8 == REJECT or maxAttempts exhausted
        Verify->>Work: Rollback & discard dirty worktree
        Verify->>SQLite: VERIFYING -> FAILED (base branch untouched)
    end
```

---

## 10. How to Contribute

We welcome clean-room contributions—new AI agent adapters, checksum-pinned skills, multi-agent workflow templates, bug fixes, security hardening, and translations!

1. Read [`CONTRIBUTING.md`](./CONTRIBUTING.md) for our clean-room `Apache-2.0` rules, strict TypeScript standards (`zero any`, `zero @ts-ignore`, `zero vi.mock()`), and 8-gate PR checklist.
2. Review our [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md) (Contributor Covenant v2.1) and [`SECURITY.md`](./SECURITY.md).
3. Run the local quality gates before opening a Pull Request:
   ```bash
   pnpm check:deps
   pnpm check:quality
   pnpm build
   pnpm typecheck
   pnpm test
   ```

---

## License & Trademark Notice

Copyright 2026 NexaForge Contributors. Released under the [**Apache License, Version 2.0**](./LICENSE). See [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md) for runtime and development dependency attributions.

**Trademark Disclaimer:** NexaForge is an independent open-source project and is not affiliated with, sponsored by, or endorsed by OpenAI, Anthropic, Google, Anysphere (Cursor), OpenCode, Ollama, or any other third-party tool vendor referenced nominatively for adapter compatibility. All product names, logos, and brands are property of their respective owners.
