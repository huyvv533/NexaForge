# NexaForge — Known Limitations, Host Constraints & Roadmap Boundaries

> **Status:** Wave 6 Release Gate · **Owner:** `@security-auditor` (`conversation://c34f77d6-82dc-4906-b1cd-162b5946932b`)
> **Last Verified:** `2026-12-05` on Windows 10/11 x64 (`Node.js v24.11.0`, `SQLite 3.50.4`, `Git 2.51.0.windows.1`)
> **Purpose (Directive §§7, 16, 20, 22, 23):** NexaForge enforces strict engineering honesty. Every platform constraint, unimplemented roadmap tier, upstream vendor CLI gap, and build-host limitation is documented transparently below — never hidden behind mock fallbacks, silent security downgrades, or inflated claims.

---

## Summary Matrix

| ID | Area | Current Classification | Silent Fallback Allowed? | Primary Code / Verification Reference |
|---|---|---|---|---|
| **KL-01** | Native Tauri v2 Rust installer compilation (`cargo` / `rustc` absent on build host) | **`BLOCKED` (on current host)** — Node/Chromium `--app` desktop launcher **ACTIVE** | No (`--check-tauri` reports `RUST_TOOLCHAIN_NOT_INSTALLED`) | `apps/desktop/src/tauri-readiness.ts`, `ADR-004` |
| **KL-02** | Default `T0_WORKTREE` / `T1_RESTRICTED_ENV` is NOT an OS kernel sandbox | **`BY_DESIGN` (disclosed in CLI, Studio & `SECURITY.md`)** | No (`isSecuritySandbox: false`) | `packages/sandbox/src/isolation.ts`, `SECURITY.md` §3 |
| **KL-03** | Built-in per-task `T2_CONTAINER` & `T3_OS_SANDBOX` runtime execution | **`NOT_STARTED` (Roadmap — Fail-Closed)** | **Never** (returns `E_ADAPTER_UNSUPPORTED`, `SC-SBX-03`) | `packages/sandbox/src/supervisor.ts:125–135` |
| **KL-04** | Windows user-space process-tree & filesystem TOCTOU platform constraints (`R-1..R-4`) | **`MITIGATED` (pure Node 24 without C++ `node-gyp` addons)** | N/A | `packages/security/src/{cmd-guard,path-guard}.ts` |
| **KL-05** | Bring-Your-Own CLI binaries & API credentials for live cloud LLM runs | **`BY_DESIGN`** (`MockAdapter` blocked unless `allowMock: true`) | **Never** (`MockAdapter` never masquerades as cloud agent) | `adapters/*/src/*`, `apps/cli/src/commands/run.ts` |
| **KL-06** | Ollama `/api/chat` lacks native autonomous file-editing tools (`hostPatchMode` boundary) | **`BY_DESIGN` (opt-in `hostPatchMode` only)** | **Never** (returns `E_ADAPTER_UNSUPPORTED` by default) | `adapters/ollama/src/*` |
| **KL-07** | Vendor CLI real-time quota & exact USD billing introspection gaps | **`PARTIAL` / `UNSUPPORTED` upstream** | **Never** (provenance tagged `ESTIMATED` / `USER_CONFIGURED` / `UNKNOWN`) | `packages/contracts/src/subsystems.ts`, `packages/budget/src/*` |
| **KL-08** | Upstream `pnpm audit` advisories in pinned `zod@3.25.76` (runtime) & `vitest@3.2.7` (dev) | **`MITIGATED` (pre-parse byte caps + auth; dev-only isolation)** | N/A | `reports/SECURITY_AUDIT.md` §4 |
| **KL-09** | Node.js `v24.x` `node:sqlite` `ExperimentalWarning` on `stderr` | **`MITIGATED` (`stdout` `--json` clean; zero `node-gyp`)** | N/A | `ADR-001`, `packages/database/src/connection.ts` |
| **KL-10** | Heuristic recall limits on unlabelled custom prose passwords | **`BY_DESIGN` (documented in `SECURITY.md` §4.2)** | Export gate fails closed (`E_SECRET_DETECTED`) on all 17 structured rules | `packages/security/src/secret-redactor.ts` |

---

## Detailed Limitation Disclosures

### KL-01 — Native Tauri v2 Rust Binary Compilation (`BLOCKED` on Current Host)
- **What Is Implemented & Verified:** `apps/desktop/src-tauri` contains complete, schema-validated Tauri v2 configuration (`tauri.conf.json`), least-privilege window capabilities (`capabilities/default.json`), and Rust shell entrypoint sources (`src/main.rs`, `src/lib.rs`, `Cargo.toml`, `build.rs`). In addition, `apps/desktop` implements a zero-Rust Node/Chromium `--app` desktop launcher (`node apps/desktop/dist/bin.js`) with single-instance lockfile protection and automatic `StudioServer` lifecycle management.
- **What Is Blocked on This Host:** The current Windows verification machine does **not** have the Rust toolchain (`cargo`, `rustc`) installed. Consequently, compiling standalone native `.msi` / `.exe` / `.dmg` / `.AppImage` bundles via `cargo build` / `tauri build` could not be executed on this host.
- **Live Verification Evidence:** Running `node apps/desktop/dist/bin.js --check-tauri --json` exits `0` with:
  `status: "RUST_TOOLCHAIN_NOT_INSTALLED"`, `securityValidation.valid: true`, `fallbackMode: "NODE_CHROMIUM_APP_LAUNCHER"`.
- **Resolution Path:** Install Rust (`rustup`, `cargo`, `rustc`) plus platform WebView SDKs (WebView2 on Windows, `libwebkit2gtk-4.1-dev` on Linux, Xcode Command Line Tools on macOS) or run `.github/workflows/release.yml` on CI runners with Rust installed.

### KL-02 — Default `T0_WORKTREE` / `T1_RESTRICTED_ENV` Is NOT an OS Security Sandbox (`BY_DESIGN`)
- **Boundary:** By default (`IsolationTier = 'T1_RESTRICTED_ENV'`), NexaForge isolates concurrent tasks in separate Git worktrees (`.nexaforge/worktrees/<wt_id>`), strips inherited credentials/loader variables (`buildChildEnv`), enforces `shell: false` binary allowlisting (`safeSpawn`), blocks elevated execution (`SC-PROC-03`), and runs post-execution **Gate 2 (`G2_FILE_SCOPE`)** and **Gate 5 (`G5_SECURITY_SCAN`)** to detect and roll back unauthorized repository changes before merge.
- **Limitation:** A Git worktree is **not** an OS kernel or container boundary (`isSecuritySandbox: false`). While an external agent CLI (`codex`, `agy`, `claude`, `gemini`, etc.) is running in `T1_RESTRICTED_ENV`, it executes with your OS user privileges and could read/write non-workspace user files (e.g., `~/.ssh`) or open outbound sockets during execution.
- **Mitigation:** Disclosed prominently in CLI headers, Studio's Overview & Workspaces views, audit reports, `README.md`, and `SECURITY.md`. For untrusted external repositories, run NexaForge inside an external container, DevContainer, Windows Sandbox, or dedicated VM.

### KL-03 — Built-In Per-Task `T2_CONTAINER` and `T3_OS_SANDBOX` Runtime Execution (`NOT_STARTED` / Fail-Closed Roadmap)
- **Boundary:** `IsolationTier` defines `'T2_CONTAINER'` (Docker/Podman per-task worktree bind-mount with `--cap-drop ALL`, read-only rootfs, and `--network none`/allowlist) and `'T3_OS_SANDBOX'` (Linux `bubblewrap`/Landlock, macOS `sandbox-exec`, Windows AppContainer) in `@nexaforge/contracts`, and `probeContainerRuntime()` in `@nexaforge/sandbox` probes Docker/Podman availability for `nexaforge doctor`.
- **Limitation:** Orchestrated per-task container/OS-sandbox spawning is a post-`v0.1` roadmap milestone. Per **`SC-SBX-03` (zero silent security downgrade)**, passing `--isolation T2_CONTAINER` or `T3_OS_SANDBOX` to `ProcessSupervisor.start()` (`packages/sandbox/src/supervisor.ts:125–135`) **fails closed immediately with `E_ADAPTER_UNSUPPORTED`** rather than running the task unsandboxed on the host.

### KL-04 — Windows User-Space Process & Filesystem Platform Constraints (`R-1..R-4`)
Because NexaForge deliberately avoids native C++ `node-gyp` addons so installation succeeds cleanly without Visual Studio Build Tools (`ADR-001`), four residual OS-level nuances documented in `THREAT_MODEL.md` §8 apply:
1. **`R-1` (Breakaway grandchildren on Windows):** Process-tree cleanup uses `%SystemRoot%\System32\taskkill.exe /PID <pid> /T /F`. Unlike a native Win32 Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`), a child that deliberately detaches via WMI or Task Scheduler could escape parent-PID tree walking.
2. **`R-2` (Narrowed PID-reuse window):** Mitigated by recording `(pid, pidStartedAt)` and checking `child.exitCode === null && child.signalCode === null` plus start-time verification before invoking `taskkill`.
3. **`R-3` (No `O_NOFOLLOW` on Win32 in Node `fs`):** Narrowed by per-segment `lstatSync` + `fs.realpathSync.native` checks, `'wx'` exclusive file creation, and post-open `fstatSync(fd, { bigint: true })` `(ino, dev)` verification (`openContainedFile`).
4. **`R-4` (Per-directory NTFS case sensitivity):** Case-insensitive path containment folding on `win32` fails closed (over-strict rejection rather than false acceptance) if a user enables `fsutil file setCaseSensitiveInfo` on a subdirectory.

### KL-05 — Bring-Your-Own CLI & Cloud Credentials (`BY_DESIGN`)
- **Boundary:** NexaForge is an open-source local orchestrator (`Apache-2.0`) and does **not** bundle proprietary vendor CLIs, model weights, or cloud API keys.
- **Verification Host Fact:** On the Windows verification host, `codex.cmd` (`0.166.0`) and `agy.exe` (`1.5.22`) were live-discovered and health-checked (`installed: true, status: HEALTHY, authState: UNKNOWN`). Note that `discover()` and `getHealthStatus()` intentionally avoid making billable LLM completion calls during health probes, reporting `authState: 'UNKNOWN'` unless non-billable local credential state is verifiable.
- **Testing & Offline Mode:** Deterministic CI, unit, integration, and `M0` / `S1–S8` acceptance suites use `@nexaforge/adapter-mock` (`allowMock: true` / `--allow-mock`). In default production mode (`allowMock: false`), `MockAdapter` refuses execution so mock outputs can never be mistaken for real AI agent work.

### KL-06 — Ollama Autonomous File-Editing Boundary (`hostPatchMode`)
- **Boundary:** Unlike CLI coding agents (`codex`, `claude-code`, `agy`, `gemini`, `opencode`, `cursor`) that have built-in file-editing tool loops, Ollama (`http://127.0.0.1:11434/api/chat`) is a pure local inference HTTP API (`networkEgress: 'NONE'`).
- **Limitation:** By default, `@nexaforge/adapter-ollama` supports `ANALYSIS`, `REVIEW`, and `DOCUMENTATION` read/structured-output tasks and returns **`E_ADAPTER_UNSUPPORTED`** for autonomous workspace file edits (`nativeSandbox: UNSUPPORTED`, `workingDirectory: UNSUPPORTED`), unless the user explicitly enables `hostPatchMode: true` in the agent profile (which extracts structured JSON patches and writes them strictly through `resolveInside` + `G2_FILE_SCOPE`).

### KL-07 — Vendor CLI Quota, Token & Exact Cost Introspection (`PARTIAL` / `UNSUPPORTED`)
- **Boundary:** Several upstream vendor CLIs do not emit machine-readable remaining account quota or exact billed USD cost per invocation.
- **Honesty Rule:** Whenever an adapter cannot measure exact token counts or USD cost from the tool's structured stream, `getUsage()` / `reportCapabilities()` marks `costReporting` or `quotaReporting` as `UNSUPPORTED` / `PARTIAL`, and `@nexaforge/budget` records entries with explicit provenance **`ESTIMATED`**, **`USER_CONFIGURED`**, or **`UNKNOWN`** — never `MEASURED`. Quota exhaustion (`E_QUOTA_EXHAUSTED`, `S5`) triggers a compliant cool-down window (`>= 15 min` or upstream `retryAfterMs`) and optional handoff to another user-configured provider, never key rotation or TOS circumvention.

### KL-08 — Upstream `pnpm audit` Advisories in Pinned `v0.1` Lockfile (`MITIGATED`)
- **Fact (`2026-12-05` `pnpm audit`):** Across `272` locked packages, `pnpm audit` reports `1` High runtime advisory in `zod@3.25.76` (`GHSA-mrhx-c7xc-m3w5` / `CVE-2023-54404`, patched in breaking major `zod@>=4.6.6`) and `11` dev-only findings (`2` Critical in `tinypool@1.1.1`, `9` Moderate in `vitest`/`@vitest/mocker`/`glob`/`minimatch` via `vitest@3.2.7`, patched in breaking major `vitest@>=4.1.12`).
- **Mitigation & Upgrade Plan:** All `vitest`/`tinypool`/`glob`/`minimatch` packages are dev-only test dependencies excluded from runtime execution; `zod@3.25.76` is protected at runtime by `StudioServer`'s pre-parse `1 MiB` HTTP body cap + loopback CSPRNG authentication, manifest file-size limits, and bounded `.max(...)` array schemas (full breakdown in [`reports/SECURITY_AUDIT.md`](./SECURITY_AUDIT.md) §4). Migrating to `zod@^4.6.6+` and `vitest@^4.1.12+` is scheduled as a dedicated major-dependency upgrade PR.

### KL-09 — Node.js `v24` Built-In `node:sqlite` Experimental Warning (`MITIGATED`)
- **Fact:** Node.js `v24.11.0` prints `(node:...) ExperimentalWarning: SQLite is an experimental feature and might change at any time` to `stderr` on first import of `node:sqlite`.
- **Impact & Rationale:** Choosing built-in `node:sqlite` (`SQLite 3.50.4` with WAL, `STRICT` tables, triggers, and `FTS5`) eliminated C++ `node-gyp` / `better-sqlite3` native compilation failures across Windows, Linux, and macOS (`ADR-001`). CLI `--json` output is written strictly to `stdout`, so `stderr` warnings never corrupt machine-parsed JSON pipelines (and `NODE_NO_WARNINGS=1` / `node --no-warnings` suppresses the notice when desired).

### KL-10 — Heuristic Recall on Unlabelled Free-Form Passwords (`BY_DESIGN`)
- **Fact:** `@nexaforge/security` guarantees exact redaction of every secret registered in `KnownSecretRegistry`, enforces 17 structured high-precision token/key/PEM/JWT/`.env`/URI/entropy rules (`SC-SECRET-02`), blocks secret files from context packaging (`SC-SECRET-06`), and aborts exports on any unredacted High-confidence match (`enforceSecretFreeExport` -> `E_SECRET_DETECTED`). However, arbitrary unlabelled passwords written in plain natural-language sentences without secret prefixes or keywords cannot be guaranteed 100% detectable without causing severe false positives on normal source code.
