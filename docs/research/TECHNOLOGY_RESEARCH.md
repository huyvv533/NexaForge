# NexaForge — Host Runtime, Storage, Workspace & Adapter Technology Research

> **Document Status**: Wave 0 Verified Engineering Specification Input  
> **Host Probe Date**: `2026-12-04` (executed directly on Windows target workstation)  
> **Honesty Mandate**: Every local binary version, flag, runtime warning, and missing toolchain reported below was empirically verified. Capabilities that an external CLI does not expose natively are explicitly marked **`Unsupported`** (`E_ADAPTER_UNSUPPORTED`) rather than simulated or fabricated.

---

## 1. Empirically Verified Host Environment Baseline

Direct command probes executed on the target Windows host established the following ground-truth engineering constraints for Waves 1–6:

| Component | Probe Command | Verified Host Output / Status | Architectural Impact on NexaForge |
|---|---|---|---|
| **OS & Shell** | `$PSVersionTable` / PowerShell | Windows NT (`win32`), **Windows PowerShell 5.1** with script `ExecutionPolicy` blocking `.ps1` shims (`PSSecurityException`) | **Critical**: Invoking `npm` or `codex` without extension in PowerShell hits `npm.ps1` / `codex.ps1` and fails! NexaForge process spawners and scripts MUST resolve `.exe` or `.cmd` shims (`codex.cmd`, `npm.cmd`, `agy.EXE`) with `shell: false` (or explicit `cmd.exe /d /s /c` arg-escaped `.cmd` wrapper where required by Node `spawn` on `win32`, per `SECURITY_CONTROLS_SPEC.md`) and NEVER use `&&` or `||` in PowerShell scripts. |
| **Node.js Runtime** | `node --version` | **`v24.11.0`** | Modern LTS-grade V8 with native TypeScript strip/ESM support, `fetch`, WebStreams, `crypto.randomBytes`, and built-in `node:sqlite`. |
| **Built-in SQLite** | `node -e "console.log(Object.keys(require('node:sqlite')))"` | Exports: `['DatabaseSync', 'StatementSync', 'Session', 'constants', 'backup']` | **Zero `node-gyp` / Visual Studio C++ Build Tools needed!** Eliminates the #1 installation failure mode (`better-sqlite3` native binary mismatch) on Windows. Note: Node `v24.11.0` emits `(node:pid) ExperimentalWarning: SQLite is an experimental feature` to `stderr`; `apps/cli` `--json` tests must assert clean `stdout` JSON while tolerating or suppressing Node runtime warnings via `NODE_NO_WARNINGS=1` in child CLI wrappers if desired. |
| **npm / npx** | `npm.cmd --version` / `npx.cmd --version` | **`11.6.1`** (`C:\Program Files\nodejs\npm.cmd`) | Fully operational out of the box when invoked via `.cmd`. |
| **Corepack & pnpm** | `corepack --version`; `corepack.cmd pnpm --version` | Corepack **`0.34.0`**; unpinned `pnpm` resolved cached `pnpm@12.26.0` which lacks `bin/pnpm.cjs` (`MODULE_NOT_FOUND` in Corepack `0.34.0`) | **Critical Build Finding**: Corepack `0.34.0` expects `bin/pnpm.cjs`, which `pnpm` v9/v10 ship (whereas `pnpm@12.26.0` switched to `native-binary.mjs`/`dist/`). Root `package.json` MUST pin `"packageManager": "pnpm@9.15.9"` (or `"pnpm@10.x"` verified with `bin/pnpm.cjs`) or install `pnpm` locally via `npm.cmd` so workspace builds succeed deterministically on this host. |
| **Git** | `git --version` | **`git version 2.51.0.windows.1`** | Full modern support for `git worktree add/list/remove/prune`, `git diff --numstat`, `git status --porcelain=v2 -z`, and `core.longpaths=true`. |
| **Python** | `python --version` | **`Python 3.10.11`** | Available for auxiliary repo test suites if needed; NexaForge Core itself stays 100% TypeScript on Node 24. |
| **Rust (`cargo` / `rustc`)** | `Get-Command cargo, rustc` | **NOT INSTALLED** (absent from `PATH`) | **Honest Desktop Constraint (`ADR-004`)**: Native Tauri 2 Rust binary compilation (`cargo tauri build`) cannot run on this machine until `rustup` + MSVC C++ Build Tools are installed. Therefore, `apps/desktop` ships complete, valid Tauri 2 configuration and desktop launcher wiring while `apps/web` + local Studio HTTP/SSE server (`http://127.0.0.1:7420`) provides 100% functional local UI execution today with zero Rust build blocker. |
| **OpenAI Codex CLI** | `codex.cmd --version` | **`codex-cli 0.166.0`** (`%APPDATA%\npm\codex.cmd`) | **Installed & Verified Live** on host. Ready for real live adapter integration & smoke testing. |
| **Google Antigravity CLI** | `agy.EXE --version` | **`1.5.22`** (`%LOCALAPPDATA%\agy\bin\agy.EXE`) | **Installed & Verified Live** on host (supports both `-p --output-format stream-json` AND `agy acp --stdio`). |
| **Other Agent CLIs** | `Get-Command claude, gemini, opencode, cursor, ollama` | **Not currently installed** on this host | Adapters (`claude-code`, `gemini`, `opencode`, `cursor`, `ollama`) must implement clean `discover()` / `getHealthStatus()` reporting `NOT_INSTALLED` (zero crash!) and verify CLI invocation contracts via deterministic contract/fixture tests + `mock` adapter. |

---

## 2. Persistence & Concurrency Stack (`node:sqlite` + WAL + FTS5)

### 2.1 Why `node:sqlite` (`DatabaseSync`) Beats External ORMs & Native Addons
1. **Zero Native Compilation**: `better-sqlite3` and `sqlite3` frequently break on Windows when Node upgrades (such as Node 24 ABI changes) or when MSVC Build Tools are absent. `node:sqlite` ships inside `node.exe`.
2. **Synchronous Deterministic Transactions**: SQLite operates on local disk (`D:\tu-kiem-tien\NexaForge\.nexaforge\state\nexaforge.db`). `DatabaseSync` allows executing `BEGIN IMMEDIATE ... COMMIT` lease claims synchronously inside a single Node event-loop tick without async interleaving hazards across `await` boundaries.
3. **Required PRAGMAs at Connection Open**:
   ```sql
   PRAGMA journal_mode = WAL;
   PRAGMA synchronous = NORMAL;
   PRAGMA foreign_keys = ON;
   PRAGMA busy_timeout = 5000;
   PRAGMA temp_store = MEMORY;
   ```
4. **Windows WAL Cleanup Rule (for Integration Tests)**: On Windows NTFS, open `.db-wal` and `.db-shm` file handles block `fs.rmSync(tempDir)` with `EBUSY` / `EPERM`. Every `DatabaseClient.close()` call MUST finalize prepared statements if cached and call `db.close()` deterministically in `try / finally` blocks before temporary test directories are removed.
5. **FTS5 Full-Text Search for Forge Memory (`@nexaforge/memory`)**: SQLite's built-in `fts5` virtual table (`CREATE VIRTUAL TABLE memory_fts USING fts5(title, content, tags, category UNINDEXED, content='memory_entries', content_rowid='rowid')`) provides sub-millisecond BM25 ranked recall across sessions with **zero external vector database daemon** and **zero LLM embedding cost**.
6. **Append-Only Audit Log Enforcement**: SQLite `BEFORE UPDATE` and `BEFORE DELETE` triggers on `events` call `SELECT RAISE(ABORT, 'E_IMMUTABLE_EVENT_LOG')`, guaranteeing tamper-evident execution history for `G1_EXECUTION_PROOF` and `G8_FINAL_DECISION`.

---

## 3. Unified Adapter SDK — Real CLI & Protocol Specifications

Every provider adapter in `adapters/*` implements the canonical 10-method `@nexaforge/sdk` `AgentAdapter` interface:
`discover()`, `validateConfig()`, `startSession()`, `executeTask()`, `streamOutput()`, `cancelExecution()`, `collectArtifacts()`, `reportCapabilities()`, `getUsage()`, and `getHealthStatus()`.

Below are the **exact, verified command-line interfaces, flags, output protocols, and capability boundaries** for all 8 NexaForge adapters.

### 3.1 `@nexaforge/adapter-codex` — OpenAI Codex CLI (Verified Local `v0.166.0`)
* **Executable Discovery (`win32` / POSIX)**:
  * Windows: Resolve `codex.cmd` (or `codex.exe`) on `PATH` / `%APPDATA%\npm\codex.cmd`. **Never** invoke `codex.ps1`.
  * Health probe: `codex.cmd --version` (expects `codex-cli <semver>`). Optional deep check: `codex.cmd doctor`.
* **Non-Interactive Task Execution (`executeTask`)**:
  ```text
  codex.cmd exec --json --cd <worktreePath> --sandbox workspace-write --model <model> --output-last-message <artifactLastMsgPath> -
  ```
  * **Prompt Delivery**: Passed via `stdin` (`-` argument) rather than CLI argv! Passing multi-kilobyte prompts via `stdin` avoids Windows `CreateProcess` `32,767`-character command-line truncation and prevents `.cmd` metacharacter escaping bugs (`%`, `^`, `&`, `|`, `"`, `<`, `>`).
  * **Verified Real Flags (`codex exec --help` on `v0.166.0`)**:
    * `--json`: Streams structured JSONL events (`thread.started`, `turn.started`, `item.completed`, `turn.completed` with usage tokens, `error`) to `stdout`.
    * `-C, --cd <DIR>`: Sets working root to the isolated task worktree.
    * `-s, --sandbox <read-only|workspace-write|danger-full-access>`: Maps directly to NexaForge task permission profile (`read-only` for review tasks `G6_INDEPENDENT_REVIEW`; `workspace-write` for coding tasks; `danger-full-access` NEVER used automatically).
    * `--add-dir <DIR>`: Grants additional writable paths only when explicitly authorized.
    * `-m, --model <MODEL>`: Selects specific model (e.g., `o3`, `gpt-5-codex`, etc.).
    * `-o, --output-last-message <FILE>`: Writes clean final agent summary directly to an artifact file.
    * `--output-schema <FILE>`: Enforces JSON Schema output (ideal for structured `G6_INDEPENDENT_REVIEW` findings!).
    * `--ephemeral`: Runs without polluting user's interactive session history when desired.
    * `--oss --local-provider <ollama|lmstudio>`: Verified built-in local OSS provider bridge.
  * **Subcommands Also Verified**: `codex exec resume`, `codex exec fork`, `codex exec review` (dedicated code-review mode!), `codex mcp`, `codex app-server`.
* **Usage & Budget Provenance**: `MEASURED` when JSONL `turn.completed` emits input/cached/output token counts; `ESTIMATED` fallback if stream terminates early before final usage frame.
* **Explicit `Unsupported` Capabilities**:
  * `maxBudgetUsdFlag`: **`Unsupported`** natively on CLI (`codex exec` has no `--max-budget-usd` flag; enforced externally by `@nexaforge/budget` before dispatch and mid-stream token monitor).

---

### 3.2 `@nexaforge/adapter-antigravity` — Google Antigravity CLI (Verified Local `v1.5.22`)
* **Executable Discovery**:
  * Direct native PE binary `agy.EXE` (`C:\Users\ADMIN\AppData\Local\agy\bin\agy.EXE` or `PATH` lookup) — **not** a `.cmd` script, so `child_process.spawn(agyExePath, args, { shell: false })` works directly on Windows with zero wrapper overhead!
  * Health probe: `agy.EXE --version` -> `1.5.22`; `agy.EXE models` / `agy.EXE usage` available for model list and account quota inspection.
* **Dual Verified Execution Transports**:
  1. **Headless Print/Stream Transport (Primary Task Runner)**:
     ```text
     agy.EXE --print --input-format stream-json --output-format stream-json --mode auto --effort <low|medium|high|xhigh|max> --model <model> --sandbox --disable-slash-commands
     ```
     *(Or single-turn `--print <prompt>` / `--output-format json` with `--print-timeout <duration>` and `--json-schema <schemaFile>`).*
  2. **ACP Stdio Server Transport (Session-Multiplexed RPC)**:
     ```text
     agy.EXE acp --stdio --process-per-session --sandbox --disable-telemetry
     ```
     Starts a standard **Agent Client Protocol (ACP)** JSON-RPC server over `stdin`/`stdout` with process-per-session isolation!
* **Verified Real Flags (`agy.EXE --help` on `v1.5.22`)**:
  * `-p` / `--print` / `--prompt`: Non-interactive execution.
  * `--output-format <text|json|stream-json>` & `--input-format <text|stream-json>`: Full NDJSON streaming I/O.
  * `--json-schema <schema|path>`: Enforces structured JSON output on final result.
  * `--mode <accept-edits|auto|plan>`: Maps cleanly to NexaForge task types (`plan` for architecture/review, `accept-edits` for file-only edits, `auto` inside confined worktree).
  * `--effort <low|medium|high|xhigh|max>`: Granular reasoning-effort control for `QUALITY_FIRST` vs `COST_FIRST` routing!
  * `--sandbox`: Enables terminal restrictions.
  * `--add-dir <dir>` (repeatable), `--continue` / `-c`, `--conversation <id>` / `-r`, `--print-timeout <duration>`.
* **Explicit `Unsupported` Capabilities**:
  * `perInvocationMaxCostUsdFlag`: **`Unsupported`** via CLI flag (account quota is subscription-based, inspectable via `agy usage`; `@nexaforge/budget` records `MEASURED` tokens if emitted in `stream-json` or `ESTIMATED` + `USER_CONFIGURED` subscription tier).

---

### 3.3 `@nexaforge/adapter-claude-code` — Anthropic Claude Code CLI (Doc-Verified)
* **Executable Discovery**: `claude.cmd` / `claude.exe` (Windows) or `claude` (POSIX). Health probe: `claude --version`.
* **Non-Interactive Task Execution**:
  ```text
  claude -p --input-format stream-json --output-format stream-json --permission-mode acceptEdits --allowedTools "Read,Edit,Write,Glob,Grep,Bash" --model <model>
  ```
* **Verified Official Flags**:
  * `-p, --print`: Headless non-interactive execution (accepts prompt via arg or `stdin`).
  * `--output-format <text|json|stream-json>`: `stream-json` emits line-delimited JSON messages including tool calls, assistant turns, and final `result` object with exact `total_cost_usd`, `usage.input_tokens`, `usage.output_tokens`, `usage.cache_read_input_tokens`, and `duration_ms`.
  * `--permission-mode <default|acceptEdits|plan|auto|dontAsk|bypassPermissions>`: `plan` used for read-only analysis/review (`G6_INDEPENDENT_REVIEW`); `acceptEdits` + scoped `--allowedTools` used for bounded coding tasks; `bypassPermissions` NEVER enabled unless user explicitly configures isolated container sandbox.
  * `--allowedTools` / `--disallowedTools`: Fine-grained tool allowlisting (e.g., omitting `Bash` or `WebFetch` when `proc:exec` or `net:outbound` is not granted!).
  * `--max-turns <N>` & `--max-budget-usd <amount>` (supported in modern Claude Code print mode) + `--json-schema`, `--add-dir`, `--resume <sessionId>`.
* **Usage & Budget Provenance**: `MEASURED` (native `total_cost_usd` + token usage emitted in final JSON result).
* **Explicit `Unsupported` Capabilities**:
  * `nativeGitWorktreeFlag`: **`Unsupported`** as an automatic CLI isolation flag (NexaForge `@nexaforge/workspace` creates and binds `cwd` to the task's Git worktree prior to spawning `claude`).

---

### 3.4 `@nexaforge/adapter-gemini` — Google Gemini CLI (Doc-Verified)
* **Executable Discovery**: `gemini.cmd` (Windows npm global) or `gemini` (POSIX). Health probe: `gemini --version`.
* **Non-Interactive Task Execution**:
  ```text
  gemini --prompt <shortPromptOrStdin> --output-format stream-json --approval-mode=auto_edit --model <model>
  ```
* **Verified Official Flags (`google-gemini/gemini-cli`)**:
  * `-p, --prompt <text>`: Forces headless non-interactive execution; appends to `stdin` when `stdin` is piped.
  * `--output-format <text|json|stream-json>`: Emits machine-readable JSON or streaming JSON events including session stats/token counts.
  * `--approval-mode <default|auto_edit|yolo|plan>`:
    * `plan` -> read-only planning/review (`G6_INDEPENDENT_REVIEW`).
    * `auto_edit` -> auto-approves file edits without auto-approving arbitrary shell execution!
    * `yolo` -> auto-approves shell + edits (only used inside explicitly approved `proc:exec` tasks).
    * **Critical Guardrail**: `--yolo` (`-y`) is deprecated in favor of `--approval-mode=yolo`, and **passing both `--yolo` and `--approval-mode` simultaneously causes a hard CLI error** — `@nexaforge/adapter-gemini` MUST strictly emit `--approval-mode=<mode>` and never `-y`.
  * `-s, --sandbox`: Enables Gemini CLI's container/OS sandbox where available (`Seatbelt` on macOS, Docker/Podman when configured).
  * `-m, --model <model>`, `--include-directories <dirs>`.
* **Explicit `Unsupported` Capabilities**:
  * `nativeJsonSchemaEnforcementFlag`: **`Unsupported`** on base CLI flag level (structured review output validated post-run by NexaForge Zod parser with retry if malformed).
  * `maxBudgetUsdFlag`: **`Unsupported`** natively on CLI (`@nexaforge/budget` enforces limits).

---

### 3.5 `@nexaforge/adapter-opencode` — SST OpenCode CLI (Doc-Verified)
* **Executable Discovery**: `opencode.cmd` / `opencode.exe` (Windows) or `opencode` (POSIX). Health probe: `opencode --version`.
* **Non-Interactive Task Execution**:
  ```text
  opencode run --format json --quiet --model <provider/model> --agent <build|plan> <prompt>
  ```
  *(For large prompts, writes prompt context to a workspace-local `.nexaforge/tmp/task-<id>-prompt.md` or passes via supported stdin/file attachment to avoid argv limits).*
* **Verified Official Flags**:
  * `opencode run`: Dedicated non-interactive one-shot command.
  * `-f, --format <default|json>`: Emits structured JSON events (`step_start`, `text`, `tool_use`, `step_finish` with token/cost metadata where provider reports it).
  * `-m, --model <provider/model>`: Explicit provider/model pair (e.g., `anthropic/claude-sonnet-4-5`, `openai/gpt-5`, `ollama/qwen2.5-coder`).
  * `--agent <build|plan>`: `plan` restricts write mutations for analysis/review tasks; `build` executes implementation.
  * `-q, --quiet`: Suppresses TTY spinner escape codes in automated subprocess pipes.
  * `-s, --session <id>` / `-c, --continue`: Session continuity.
* **Explicit `Unsupported` Capabilities**:
  * `nativeOsSandboxFlag`: **`Unsupported`** (`opencode run` does not provide a built-in OS sandbox flag; relies on NexaForge workspace isolation + Gate 2/Gate 5 verification).
  * `perToolCliAllowlistFlag`: **`Unsupported`** via CLI argv (configured via ephemeral `opencode.json` permissions if needed, otherwise marked `Unsupported` at flag level).

---

### 3.6 `@nexaforge/adapter-cursor` — Cursor Agent CLI (Doc-Verified)
* **Executable Discovery**: `cursor-agent.cmd` / `cursor-agent` (or `agent` binary verified via `--version` output matching Cursor Agent CLI to avoid colliding with unrelated `agent` binaries!).
* **Non-Interactive Task Execution**:
  ```text
  cursor-agent -p --output-format stream-json --stream-partial-output --model <model> <prompt>
  ```
  *(Adds `--force` only when task execution policy explicitly grants automated edit/tool execution inside an isolated Git worktree).*
* **Verified Official Flags**:
  * `-p, --print`: Non-interactive headless execution.
  * `--output-format <text|json|stream-json>` + `--stream-partial-output`: Real-time JSON event streaming.
  * `--force`: Permits headless tool execution without interactive terminal confirmation.
  * `--model <model>`, `--resume <chatId>`.
* **Explicit `Unsupported` Capabilities**:
  * `exactTokenCostReporting`: **`Unsupported` / Partial** (Cursor subscription CLI streams often omit granular per-turn USD billing -> `@nexaforge/budget` tags usage provenance as `ESTIMATED` or `UNKNOWN`, never fabricating `$0.00` or fake token counts!).
  * `granularReadOnlySandboxFlag`: **`Unsupported`** via verified stable CLI flag (`G6_INDEPENDENT_REVIEW` on Cursor runs in a detached read-verified worktree where `G2_FILE_SCOPE` fails any unexpected file mutation).

---

### 3.7 `@nexaforge/adapter-ollama` — Local Ollama Runtime (HTTP API + CLI)
* **Architectural Honesty Distinction**: Unlike `codex`, `agy`, or `claude`, **Ollama (`ollama`) is a local model inference server/CLI, NOT a built-in autonomous file-editing coding agent**. `ollama run <model>` only generates text/JSON to `stdout` and has **zero native file-read, patch-apply, or test-runner loop**.
* **Discovery & Health Check**:
  * HTTP loopback probe: `GET http://127.0.0.1:11434/api/tags` (lists installed local models, parameter sizes, quantization levels) + fallback CLI probe `ollama --version` / `ollama list`.
* **Execution Transport (`POST http://127.0.0.1:11434/api/chat`)**:
  * Uses Node 24 native `fetch` with `AbortController` (instant clean cancellation on `cancelExecution()`!) against `http://127.0.0.1:11434/api/chat`:
    * `model`: e.g., `qwen2.5-coder:14b`, `deepseek-coder-v2`, `llama3.2`.
    * `stream: true`: NDJSON chunks ending with `"done": true` containing **exact hardware-measured metrics**: `prompt_eval_count`, `eval_count`, `prompt_eval_duration`, `eval_duration`, `total_duration`.
    * `tools`: Optional JSON Schema tool definitions when NexaForge runs a bounded local tool-calling loop (`read_file`, `apply_patch` confined strictly to `Task.fileScope`!).
    * `format`: JSON Schema object for deterministic structured outputs (`G6_INDEPENDENT_REVIEW`, task decomposition, code summarization).
* **Usage & Budget Provenance**: Token counts = **`MEASURED`** (`prompt_eval_count` + `eval_count`); monetary API cost = `$0.00` (`USER_CONFIGURED` local hardware rate if user sets electricity/GPU rate, otherwise `$0.00` local).
* **Explicit `Unsupported` Capabilities**:
  * `nativeAutonomousCodingLoop`: **`Unsupported`** natively by `ollama` binary (provided only for structured review/analysis/planning or via NexaForge's bounded local tool harness when model supports `tools`).
  * `cloudSubscriptionQuota`: **`Unsupported`** (`NOT_APPLICABLE` — 100% offline local inference).

---

### 3.8 `@nexaforge/adapter-mock` — Deterministic Test & Simulation Adapter
* **Purpose**: First-class offline adapter powering unit tests, integration tests, CI pipelines, Studio `DEMO` mode (clearly badged `DEMO`!), and all 8 adversarial QA scenarios (`S1`–`S8`).
* **Scriptable Fault-Injection Modes**:
  1. `clean-fix`: Modifies only allowed files inside `fileScope` so real tests pass.
  2. `false-success` (`S1`): Exits `0` and emits `"I fixed everything and all tests pass!"` while leaving buggy code broken -> caught by `G3_TEST_EXECUTION`.
  3. `scope-violation` (`S2`): Modifies a file outside `Task.fileScope` -> caught by `G2_FILE_SCOPE` (`E_SCOPE_VIOLATION`).
  4. `mid-run-crash` (`S3`): Exits non-zero / `SIGKILL` mid-stream -> exercises lease recovery & `RETRYING`.
  5. `conflicting-edit` (`S4`): Writes overlapping lines on parallel tasks -> caught by Workspace merge-conflict detector (`E_MERGE_CONFLICT`).
  6. `quota-exhausted` (`S5`): Returns structured `E_QUOTA_EXHAUSTED` -> triggers compliant Router fallback + Handoff Package.
  7. `hang-until-timeout-or-cancel` (`S6`): Spawns a real sleeping child Node process tree -> verifies `cancelExecution()` and timeout `taskkill /T /F` cleanup.
  8. `secret-leak-output`: Emits synthetic high-entropy API token in stdout/memory -> verifies `@nexaforge/security` redactor (`E_SECRET_DETECTED`).

---

## 4. Capability Comparison Matrix Across All 8 Adapters

| Capability Flag (`AdapterCapabilities`) | `mock` | `codex` (`0.166.0`) | `antigravity` (`1.5.22`) | `claude-code` | `gemini` | `opencode` | `cursor` | `ollama` |
|---|---|---|---|---|---|---|---|---|
| `streamingJsonEvents` | Supported | Supported (`--json`) | Supported (`stream-json` & `acp`) | Supported (`stream-json`) | Supported (`stream-json`) | Supported (`--format json`) | Supported (`stream-json`) | Supported (NDJSON HTTP) |
| `autonomousFileEdit` | Supported | Supported | Supported | Supported | Supported | Supported | Supported | `Unsupported` (HTTP LLM only / bounded tool loop) |
| `readOnlyPlanOrReviewMode` | Supported | Supported (`-s read-only` / `review`) | Supported (`--mode plan`) | Supported (`--permission-mode plan`) | Supported (`--approval-mode=plan`) | Supported (`--agent plan`) | `Unsupported` (enforced via `G2_FILE_SCOPE`) | Supported (prompt/JSON-only) |
| `nativeOsOrCliSandbox` | `Unsupported` | Supported (`-s workspace-write`) | Supported (`--sandbox`) | Partial (settings) | Supported (`-s`) | `Unsupported` | `Unsupported` | `Unsupported` |
| `jsonSchemaStructuredOutput` | Supported | Supported (`--output-schema`) | Supported (`--json-schema`) | Supported (`--json-schema`) | `Unsupported` | `Unsupported` | `Unsupported` | Supported (`format` schema) |
| `sessionResume` | Supported | Supported (`exec resume`) | Supported (`--conversation`) | Supported (`--resume`) | Partial | Supported (`--session`) | Supported (`--resume`) | `Unsupported` (stateless `/api/chat` history) |
| `measuredTokenUsage` | Supported | Supported | Partial (`stream-json` / `usage`) | Supported (`MEASURED` + USD) | Supported (stats JSON) | Partial (provider-dependent) | `Unsupported` (`ESTIMATED`/`UNKNOWN`) | Supported (`prompt_eval_count` + `eval_count`) |
| `offlineExecution` | Supported | Via `--oss --local-provider ollama` | `Unsupported` | `Unsupported` | `Unsupported` | Via `ollama/*` model | `Unsupported` | **Supported (100% Offline)** |

---

## 5. Windows-First Process Management & Git Worktree Engineering

### 5.1 Safe Subprocess Spawning on Windows (`win32`)
1. **Never Interpolate Untrusted Strings into `cmd.exe` or `powershell.exe`**:
   * Direct `.exe` binaries (`git.exe`, `node.exe`, `agy.EXE`, `taskkill.exe`) MUST always be spawned with `child_process.spawn(exePath, argsArray, { shell: false, windowsHide: true })`.
   * For npm `.cmd` shims (`codex.cmd`, `claude.cmd`, `gemini.cmd`, `opencode.cmd`), Node.js on Windows CVE-2024-27980 throws `EINVAL` if spawning `.cmd` directly with `shell: false`. Instead of enabling arbitrary `shell: true` with user strings, NexaForge resolves either (a) the underlying `.js`/`.mjs` entrypoint invoked directly via `process.execPath` (`node.exe <resolved-cli-entry.js> ...args`) with `shell: false` where inspectable, OR (b) an allowlisted binary wrapper validating strict flag tokens and passing all free-form prompt text exclusively over **`stdin`**, completely eliminating command-injection vectors!
2. **Reliable Process Tree Termination (`cancelExecution` & Timeout)**:
   * Calling `child.kill()` in Node.js on Windows only terminates the top-level wrapper process, leaving grandchild agent/test runners orphaned and holding file locks inside the Git worktree.
   * On Windows (`process.platform === 'win32'`), NexaForge terminates active subprocess trees deterministically via `spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { shell: false, windowsHide: true })` after verifying the child process is still active, followed by awaiting `close` before releasing or rolling back the worktree. On POSIX (`linux`/`darwin`), NexaForge spawns children in a dedicated process group (`detached: true`) and signals `-pid` (`SIGTERM` -> grace period -> `SIGKILL`).

### 5.2 Git Worktree Lifecycle & Windows File-Lock Mitigations
1. **Worktree Path Convention**: `<repoRoot>/.nexaforge/worktrees/<taskId>-attempt-<n>` on dedicated branch `nexaforge/task-<taskId>-a<n>`, with `.nexaforge/` excluded via `.git/info/exclude` (or `.gitignore`) so orchestration metadata never pollutes repository diffs.
2. **Long Paths on Windows**: When creating worktrees or running `git checkout`, pass `-c core.longpaths=true` so deeply nested `node_modules` or Java/TypeScript paths exceeding 260 characters (`MAX_PATH`) never fail on Windows.
3. **Realpath & Junction Escape Verification (`G2_FILE_SCOPE` & `G5_SECURITY_SCAN`)**:
   * Because `D:\tu-kiem-tien\NexaForge` itself is accessed via an NTFS directory junction (`D:\tu-kiem-tien` -> `D:\tu kiem tien`), path confinement logic MUST canonicalize both the workspace root and every candidate file path via `fs.realpathSync.native()` (with case-insensitive drive/path comparison on `win32`) so legitimate root junctions work seamlessly while any internal symlink/junction pointing *outside* the canonical workspace root is immediately rejected (`E_PATH_ESCAPE`).
4. **Honest Non-Sandbox Boundary**: Git worktrees isolate **Git working trees and file-edit conflicts**, NOT OS-level process/filesystem/network access. `ARCHITECTURE.md`, `SECURITY.md`, and Forge Studio UI explicitly surface this boundary and layer process env-var allowlisting + CLI `--sandbox` flags + optional Docker/WSL container execution on top.

---

## 6. Frontend & Desktop Stack Selection (`Forge Studio` + `Tauri 2`)

* **Forge Studio Server (`@nexaforge/core` / `apps/web`)**:
  * Local HTTP + Server-Sent Events (`/api/v1/events/stream`) bound strictly to `127.0.0.1:7420` (never `0.0.0.0` by default).
  * Authenticated via per-session 32-byte CSPRNG bearer token (`<NEXAFORGE_HOME>/runtime/session.token`) + strict `Host` (`127.0.0.1:7420` / `localhost:7420`) and `Origin` header validation to defeat DNS-rebinding and cross-site browser attacks.
  * SSE (`text/event-stream`) chosen as the primary real-time push channel for live DAG state transitions, log lines, Gate 1–8 progress, and budget counters because it is native to Node `node:http` and browser `EventSource`/`fetch` with automatic `Last-Event-ID` replay directly from SQLite `events.seq`!
* **Forge Studio Web UI (`apps/web`)**:
  * React + TypeScript + Vite + Tailwind CSS (with Argon-Lumina / Hallmark-grade design system tokens, dark & light themes, zero fake numbers, full keyboard navigation, and `prefers-reduced-motion` support).
* **Desktop Packaging (`apps/desktop` — `ADR-004`)**:
  * Tauri 2 (`src-tauri/tauri.conf.json` + lightweight Rust shell wrapping the local Studio server/UI) chosen over Electron to avoid bundling a 180 MB duplicate Chromium runtime per install.
  * Because `cargo` / `rustc` are not installed on the current Windows host, `apps/desktop` provides verified Tauri 2 manifests, Rust shell source, and a Node-native desktop app-mode launcher (`nexaforge dashboard`) that works immediately today while documenting exact `rustup` prerequisites for compiling standalone `.msi`/`.exe` installers in CI or developer machines with Rust installed.
