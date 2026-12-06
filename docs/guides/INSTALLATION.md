# Cross-Platform Installation Guide

This guide covers installing, building, and verifying **NexaForge** across **Windows 10/11**, **Linux**, and **macOS**, along with optional AI coding CLI setup, container isolation status (`T2_CONTAINER` roadmap & fail-closed guard), and Desktop Launcher / Tauri v2 requirements.

---

## 1. System Prerequisites

| Requirement | Minimum / Pinned Version | Why It Is Required |
|---|---|---|
| **Node.js** | **`>= 24.0.0` LTS** | Provides built-in `node:sqlite` (`DatabaseSync` with SQLite `3.50+`, WAL mode, and **FTS5**) with zero C++ `node-gyp` build dependencies, plus Windows `.cmd` spawn hardening. |
| **Package Manager** | **`pnpm@9.15.9`** | Activated via Node.js built-in `corepack` for deterministic workspace lockfile resolution. |
| **Git** | **`>= 2.43`** (`>= 2.51` recommended on Windows) | Required for per-attempt Git worktrees (`git worktree add`) and conflict pre-checks (`git merge-tree --write-tree`). |
| **User Privilege Level** | **Standard non-elevated user** | NexaForge (`SC-PROC-03`) intentionally refuses to spawn agent subprocesses when running as Windows `Administrator` or POSIX `root`. |

Verify your baseline tools before cloning:

```bash
node --version    # Must print v24.0.0 or higher
git --version     # Must print 2.43.0 or higher
```

---

## 2. Installing from Source

### 2.1 Windows (PowerShell 5.1 or PowerShell 7)

Open a **normal (non-Administrator)** PowerShell window:

```powershell
git clone https://github.com/huyvv533/NexaForge.git
Set-Location NexaForge

# Activate pinned pnpm@9.15.9 via Corepack
corepack enable
corepack prepare pnpm@9.15.9 --activate

# Install locked dependencies and compile all 29 workspace packages
pnpm install --frozen-lockfile
pnpm build

# Verify CLI binary and host diagnostics
node apps/cli/dist/bin.js --version
node apps/cli/dist/bin.js doctor
```

> **Windows PowerShell `ExecutionPolicy` Note:**
> If your Windows machine sets PowerShell `ExecutionPolicy` to `Restricted`, running `corepack` or `pnpm` `.ps1` shims directly may be blocked by PowerShell. Invoke `corepack.cmd` instead:
> ```powershell
> corepack.cmd prepare pnpm@9.15.9 --activate
> corepack.cmd pnpm install --frozen-lockfile
> corepack.cmd pnpm build
> ```
> Inside NexaForge itself, `@nexaforge/security` never invokes `.ps1` shims (`SC-CMD-04`)—it resolves native `.exe` or `.cmd` entrypoints directly with `shell: false`.

### 2.2 Linux (Ubuntu / Debian / Fedora / Arch) & macOS (Apple Silicon / Intel)

```bash
git clone https://github.com/huyvv533/NexaForge.git
cd NexaForge

corepack enable
corepack prepare pnpm@9.15.9 --activate

pnpm install --frozen-lockfile
pnpm build

node apps/cli/dist/bin.js --version
node apps/cli/dist/bin.js doctor
```

---

## 3. Optional: Adding `nexaforge` to Your Shell `PATH`

During pre-`1.0` development, you can either invoke `node <path-to-nexaforge>/apps/cli/dist/bin.js` directly or link the CLI binary into your user global bin directory:

```bash
pnpm --filter @nexaforge/cli link --global
nexaforge --version
```

On PowerShell, you can also define a session function in `$PROFILE`:

```powershell
function nexaforge { node "D:\path\to\NexaForge\apps\cli\dist\bin.js" @args }
```

---

## 4. Connecting External & Local AI Coding Agents

NexaForge works out of the box in offline demo/test mode (`--allow-mock`), and automatically discovers real AI coding CLIs installed on your `PATH`:

| Adapter ID | Binary Names Checked | Authentication Method |
|---|---|---|
| `codex` | `codex.exe`, `codex.cmd`, `codex` | `codex login` or `OPENAI_API_KEY` |
| `antigravity` | `agy.exe`, `agy.cmd`, `agy` | User's authenticated Antigravity session |
| `claude-code` | `claude.exe`, `claude.cmd`, `claude` | `claude` interactive login or `ANTHROPIC_API_KEY` |
| `gemini` | `gemini.exe`, `gemini.cmd`, `gemini` | Google Gemini CLI login or `GEMINI_API_KEY` |
| `opencode` | `opencode.exe`, `opencode.cmd`, `opencode` | OpenCode provider configuration |
| `cursor` | `cursor-agent.exe`, `cursor-agent.cmd`, `cursor-agent` | Cursor CLI session |
| `ollama` | `ollama.exe`, `ollama` + `http://127.0.0.1:11434` | Local loopback server (`ollama serve` + `ollama pull <model>`) |

Run `agents list` and `agents check` to verify what NexaForge detects on your workstation:

```bash
node apps/cli/dist/bin.js agents list
node apps/cli/dist/bin.js agents check
```

---

## 5. Desktop App Launcher vs. Native Tauri v2 Compilation

NexaForge provides two ways to run **Forge Studio** (`14` views on `127.0.0.1:7420`):

1. **Zero-Rust Local Web / App-Mode Desktop Launcher (Works Immediately):**
   - Browser tab: `node apps/cli/dist/bin.js dashboard` (alias: `studio`)
   - Dedicated frameless Chromium/Edge/Chrome/Brave `--app` desktop window:
     ```bash
     node apps/desktop/dist/bin.js --dry-run
     node apps/desktop/dist/bin.js
     ```
2. **Optional Native Tauri v2 Binary Compilation (Host-Gated on Rust):**
   - `apps/desktop/src-tauri` contains the Tauri v2 configuration and Rust shell sources.
   - Compiling native OS bundles (`.msi`, `.exe`, `.dmg`, `.AppImage`) requires installing [Rust (`rustup`, `cargo`, `rustc`)](https://rustup.rs/) plus platform WebView prerequisites (WebView2 on Windows, `libwebkit2gtk-4.1-dev` on Ubuntu/Debian, Xcode Command Line Tools on macOS).
   - Check readiness honestly at any time:
     ```bash
     node apps/desktop/dist/bin.js --check-tauri --json
     ```
     If Rust is not installed, this command exits `0` and reports `RUST_TOOLCHAIN_NOT_INSTALLED` rather than failing obscurely.

---

## 6. Container Isolation Status (`T2_CONTAINER` Roadmap & Fail-Closed Guard)

Default `T1_RESTRICTED_ENV` uses Git worktrees plus environment/binary restrictions (`shell: false`), which provides working-copy separation and post-run `G2_FILE_SCOPE` rollback rather than an OS kernel sandbox:

- **Honest Fail-Closed Behavior (`SC-SBX-03`):** Built-in per-task `T2_CONTAINER` and `T3_OS_SANDBOX` runtime execution are **planned roadmap tiers**. While `nexaforge doctor` (`probeContainerRuntime`) detects whether **Docker** or **Podman** is installed on your host, requesting `--isolation T2_CONTAINER` or `T3_OS_SANDBOX` today intentionally **fails closed with `E_ADAPTER_UNSUPPORTED`** (`packages/sandbox/src/supervisor.ts`) rather than silently downgrading to host execution.
- **Evaluating Untrusted Repositories Today:** Run the entire NexaForge CLI/Studio session inside an external Docker/Podman container, DevContainer, Windows Sandbox, or dedicated VM when working on untrusted third-party repositories. See [`SECURITY.md`](../../SECURITY.md) §3 and [`reports/KNOWN_LIMITATIONS.md`](../../reports/KNOWN_LIMITATIONS.md) for the full isolation matrix.
