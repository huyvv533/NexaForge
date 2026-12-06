# NexaForge Security Controls Specification

> **Status:** Wave 0 baseline, normative for Waves 1–6. **Owner:** `@security-auditor`.
> **Threats:** every control below closes one or more threats in [`THREAT_MODEL.md`](./THREAT_MODEL.md).
> **Keywords:** **MUST / MUST NOT / SHOULD / MAY** as in RFC 2119.
> **Vocabulary:** identifiers (`TaskState`, `VerificationLevel`, `GateId`, `TrustLabel`, `Permission`, `E_*` error codes, Studio API URL, DB path) are those of `docs/DATA_CONTRACTS.md`. If this file and `DATA_CONTRACTS.md` ever disagree on a *name*, `DATA_CONTRACTS.md` wins and this file is corrected. If they disagree on a *security requirement*, this file wins and `DATA_CONTRACTS.md` is corrected.
> **Platforms:** Windows first (NTFS, PowerShell 5.1/7, `cmd.exe`), then Linux and macOS. Each control states its platform-specific behaviour.

## 0. Conventions

### 0.1 Package ownership of controls

| Package | Owns |
|---|---|
| `@nexaforge/security` | Path canonicalization (`resolveInside`), link checks, secret scanner/redactor, env builder, permission evaluator, control-sequence stripper, policy constants. **Zero runtime dependencies beyond `@nexaforge/contracts` and Node built-ins.** |
| `@nexaforge/sandbox` | Binary resolution, `safeSpawn`, Windows shim handling, process-tree termination, elevation check, isolation tiers |
| `@nexaforge/workspace` | Hardened git runner, worktree lifecycle, worktree lockfiles, ownership locks, diff extraction |
| `@nexaforge/database` | SQLite pragmas, `BEGIN IMMEDIATE` transactions, lease/fencing, append-only event log |
| `@nexaforge/skills`, `@nexaforge/workflows` | Manifest checksum verification, capability grants, approval requests |
| `@nexaforge/verifier` | Gate 2 (`G2_FILE_SCOPE`) and Gate 5 (`G5_SECURITY_SCAN`) enforcement; evidence provenance |
| `@nexaforge/core` (`transition()`) | Sole writer of `tasks.state` (`TransitionCommand`), enforcing all 40 legal transitions and guards (`T29 VERIFYING → COMPLETED` restricted to `SYSTEM(verifier)` and `T36 AWAITING_APPROVAL → COMPLETED` restricted to `HUMAN`) |
| `@nexaforge/scheduler` | Pure deterministic DAG scheduling, priority ordering, resource & write-ownership disjointness checks |
| `@nexaforge/telemetry` | Log sinks with redaction; telemetry opt-in switch |
| Core HTTP server (used by `apps/web`, `apps/desktop`) | Studio API authentication, Origin/Host checks, headers |

### 0.2 Error codes (from `DATA_CONTRACTS.md`)

| Code | Raised when |
|---|---|
| `E_PATH_ESCAPE` | A path is outside the allowed root, malformed, a Windows device/UNC/ADS path, or resolves through a link to outside |
| `E_SCOPE_VIOLATION` | A changed file is outside the task's ownership scope or is a protected path |
| `E_PERMISSION_DENIED` | A capability was not granted, a binary is not allowlisted, or the process is elevated |
| `E_APPROVAL_REQUIRED` | Requested capability/action is approval-gated; task transitions to `AWAITING_APPROVAL` (`T11` / `T30`) |
| `E_CHECKSUM_MISMATCH` | A skill/workflow file digest differs from the pinned digest |
| `E_SECRET_DETECTED` | Gate 5 found a secret in a diff/artifact, or an export was blocked because a secret was found |
| `E_AUTH_REQUIRED` | Missing/invalid Studio bearer token or ticket |
| `E_ORIGIN_REJECTED` | Bad `Origin` or `Host` header |
| `E_LEASE_CONFLICT` / `E_LEASE_EXPIRED` / `E_VERSION_CONFLICT` | Concurrency control failures |
| `E_TIMEOUT` / `E_CANCELLED` | Process killed by timeout / user cancel |

Every fallible public API across package boundaries returns `Result<T, NexaError>` (never throwing across package boundaries, per `DATA_CONTRACTS.md` §2). Every security event MUST be recorded in the append-only `events` table (`SCOPE_VIOLATION`, `PATH_ESCAPE_BLOCKED`, `PERMISSION_DENIED`, `APPROVAL_REQUESTED`, `APPROVAL_DECIDED`, `SECRET_REDACTED`, `PROCESS_TREE_KILLED`, `SKILL_REJECTED`) with `actor`, `taskId` (if any), and a **redacted** payload. Security errors and events MUST NOT include secret values, full file contents or full environment dumps.

### 0.3 Global invariants (apply everywhere)

- **INV-1 (No evidence, no completion):** `→ COMPLETED` is reachable only via `T29` (`VERIFYING → COMPLETED`, actor `SYSTEM(verifier)` **only**, requiring `G8_FINAL_DECISION = ACCEPT` and `VerificationLevel >= requiredLevel(riskTier)`) or `T36` (`AWAITING_APPROVAL → COMPLETED`, actor `HUMAN` **only**, when signing off an `ACCEPT` report for `HIGH`/`CRITICAL` risk or an explicit `APPROVAL` workflow gate).
- **INV-2 (Untrusted by default):** every byte that comes from a repository, an agent, a tool, a skill, an issue, the web or a model is untrusted data with a `TrustLabel` other than `CONTROL_PLANE`.
- **INV-3 (No shell):** no code path passes untrusted text to a shell interpreter.
- **INV-4 (Redact at sinks):** every persistence or egress sink runs the redactor (SC-SECRET-03).
- **INV-5 (Fail closed):** when a security check cannot decide (an I/O error during realpath, an unknown permission, a missing checksum, a parse error), the result is **deny**.
- **INV-6 (Honest isolation):** the UI, CLI and reports name the active isolation tier (SC-SBX-02) and never call worktree mode a sandbox.

---

## 1. Command injection prevention (`SC-CMD`)

Threats: T-PROC-01, T-PROC-02, T-PROC-03, AGT-10.

### SC-CMD-01 Never use a shell
- All subprocesses MUST be started with `child_process.spawn` or `execFile` with `shell: false` (the default). `exec`, `execSync`, `spawn(..., { shell: true })` and `shell: '<path>'` are **banned**. CI MUST enforce this with a lint rule (`no-restricted-syntax` / `no-restricted-properties`) and a grep test over `packages/**` and `apps/**`.
- Commands are always `(file: string, args: readonly string[])`. Code MUST NOT build a command line by string concatenation, template literals or `.join(' ')`.
- `windowsVerbatimArguments` MUST be `false`, except inside the one audited `cmd.exe` fallback in SC-CMD-04(c).

### SC-CMD-02 Allowlisted binaries and absolute-path resolution
- `@nexaforge/sandbox` keeps a **binary allowlist**: `git`, `node`, the configured package manager (`pnpm`/`npm`/`yarn`), adapter CLIs (`codex`, `agy`, `claude`, `gemini`, `opencode`, `cursor-agent`, `ollama`), the test commands declared in the project's verified config, and, on Windows, `taskkill.exe` and `whoami.exe` from `%SystemRoot%\System32`. Any other binary needs a `proc:exec` grant naming it (SC-SKILL-02).
- Binaries MUST be resolved to an **absolute path once, at session start**, by `resolveBinary(name)`:
  1. Split `PATH` (`Path` on Windows, case-insensitive lookup of the env key) with `path.delimiter`.
  2. Skip empty entries, relative entries and `.` (on POSIX an empty `PATH` entry means cwd).
  3. Skip any entry that lies inside a workspace root, a worktree, the project repo or a temp directory created for a task.
  4. On Windows, prefer `.exe` / `.com` then `.cmd` / `.bat` (never select `.ps1` shims from `PATH` during tool discovery — on default Windows hosts `codex.ps1` is blocked by PowerShell `ExecutionPolicy` while `codex.cmd` works cleanly via shim unwrapping, per `DATA_CONTRACTS.md` §8.2).
  5. `fs.realpathSync.native` the hit, then re-check rule 3 on the real path.
- `spawn` MUST receive this absolute path. Reason: libuv on Windows searches the **child's cwd before `PATH`** when given a bare name, so a repository containing `git.exe` or `node.exe` would be run (T-PROC-02).
- The resolution result (name → absolute path, SHA-256 of the binary for `.exe`) is logged once per session as `CONTROL_PLANE` evidence.

### SC-CMD-03 Untrusted text never goes into argv
- Prompts, task goals, issue bodies, memory, handoff packages and any other free text MUST be passed to adapters through **stdin** or through a **file** written inside the task's private run directory (`<worktree>/.nexaforge-run/<taskId>/prompt.md` or `NEXAFORGE_HOME/runs/<taskId>/`), with the file path as the argument. This removes the whole class of argv quoting bugs on Windows.
- If an adapter CLI accepts a prompt only as an argument, the adapter MUST declare `promptTransport: 'argv'` in `reportCapabilities()`. The value then MUST pass `assertSafeArg()` (SC-CMD-05) and MUST NOT be routed through the `cmd.exe` fallback; if it would need that fallback, the adapter reports `Unsupported` for that transport on Windows.

### SC-CMD-04 Windows `.cmd`, `.bat` and `.ps1` wrappers
Since Node 18.20.2 / 20.12.2 (CVE-2024-27980), `spawn('x.cmd', args, { shell: false })` throws `EINVAL`. Many CLIs installed by npm are `.cmd` shims. Handling, in order of preference:

**(a) Shim unwrapping (preferred).** For npm/pnpm/cmd-shim generated `.cmd` files, `@nexaforge/sandbox` parses the shim (read-only, max 8 KiB, ASCII/UTF-8) and extracts the target script path (pattern of `"%dp0%\..\<pkg>\bin\<file>.js"` or `"%~dp0\node_modules\...\cli.js"`). It resolves the path relative to the shim directory, `realpath`s it, checks that it exists and is not inside a workspace, and spawns `process.execPath` (or the resolved `node.exe`) with `[scriptPath, ...args]` and `shell: false`. Unwrapped targets are cached by `(shimPath, mtime, size)`.

**(b) Native executables.** If a sibling `.exe` exists (e.g. `codex.exe` installed by a native installer), use it directly.

**(c) Audited `cmd.exe` fallback (last resort, allowlisted binaries only).** Used only when (a) and (b) fail and the binary is in the allowlist:
- Command: absolute `%SystemRoot%\System32\cmd.exe` with args `['/d', '/s', '/c', <quotedLine>]` and `windowsVerbatimArguments: true`.
- Every argument MUST first pass `assertCmdSafeArg()`, which **rejects** (does not try to escape) any of: `"` `%` `!` `^` `&` `|` `<` `>` `(` `)` `` ` `` `\r` `\n` `\0` and any other control character. Then it is wrapped in double quotes. The executable path is quoted too.
- The fallback MUST never carry free text (SC-CMD-03). Its use is logged as a `WARN` event.

**(d) PowerShell scripts (`.ps1`).** `.ps1` shims on `PATH` are **never** chosen during adapter CLI discovery (SC-CMD-02). If an explicit `.ps1` script is ever executed under a `proc:exec` skill grant, run it only as absolute `powershell.exe` (or `pwsh.exe` if configured) with `['-NoLogo', '-NoProfile', '-NonInteractive', '-File', <absScriptPath>, ...args]`. MUST NOT use `-Command`, `-EncodedCommand` or `-c`. MUST NOT pass `-ExecutionPolicy Bypass`/`Unrestricted` (SC-PROC-05); if the user's execution policy blocks the script, fail with `E_PERMISSION_DENIED` / `E_ADAPTER_UNSUPPORTED` and a clear message. Arguments pass `assertCmdSafeArg()` plus a rule rejecting `$`, `;`, `@(` and a leading `-`.

**POSIX:** spawn the resolved absolute path directly. Shebang scripts are fine because no shell parses the arguments.

### SC-CMD-05 Argument and option injection
- `assertSafeArg(value)` rejects `\0` and control characters other than `\t`.
- A value supplied by untrusted data (a file path from an agent, a branch name, a ref) that is used as a positional argument MUST NOT start with `-`. Prefer placing it after a `--` end-of-options separator (`git diff --name-only <base> -- <path>`).
- Git refs and branch names created by NexaForge are generated by NexaForge (`nf/<taskId>/<attempt>`) and validated against `^[A-Za-z0-9._/-]{1,200}$`, no `..`, no `@{`, no trailing `.lock`, no leading `-`, and checked with `git check-ref-format --branch`.
- Paths passed to git are first made **relative to the repo root** and validated by `resolveInside()` (SC-PATH-01).

### SC-CMD-06 Spawn wrapper contract
All process creation goes through one function:

```ts
// @nexaforge/sandbox
export interface SafeSpawnRequest {
  binary: AllowlistedBinaryId;          // e.g. 'git' | 'node' | 'codex' | `skill:${string}`
  args: readonly string[];               // never contains free text from untrusted sources
  cwd: AbsoluteContainedPath;            // result of resolveInside(), SC-PATH-01
  env: SanitizedEnv;                     // result of buildChildEnv(), SC-ENV-01
  stdin?: string | NodeJS.ReadableStream;
  timeoutMs: number;                     // required, no default "infinite"
  maxOutputBytes: number;                // required, SC-PROC-04
  taskId?: TaskId;
  isolationTier: IsolationTier;          // 'T0_WORKTREE' | 'T1_RESTRICTED_ENV' | 'T2_CONTAINER' | 'T3_OS_SANDBOX'
}
export function safeSpawn(req: SafeSpawnRequest): Result<ManagedProcess, NexaError>; // E_PERMISSION_DENIED on violation
```

Options always forced: `shell: false`, `windowsHide: true`, `detached: process.platform !== 'win32'` (POSIX process group, SC-PROC-01), `stdio: ['pipe','pipe','pipe']`.

---

## 2. Path traversal and workspace confinement (`SC-PATH`)

Threats: T-FS-01, T-FS-02.

### SC-PATH-01 One canonical containment function
```ts
// @nexaforge/security
export function resolveInside(
  root: AbsoluteRealPath,             // realpath of workspace/worktree root, computed once
  candidate: string,                   // untrusted, relative (preferred) or absolute
  opts: { mustExist: boolean; allowRoot?: boolean },
): Result<AbsoluteContainedPath, NexaError>; // Err(E_PATH_ESCAPE) on any violation
```
Algorithm (all steps MUST run, in this order):
1. **Syntactic rejection** (SC-PATH-02 / SC-PATH-03) of the raw string.
2. Normalize separators: on win32 convert `/` to `\`; on POSIX reject `\` in names coming from git diff only if the platform is win32 (see SC-PATH-05).
3. `abs = path.resolve(root, candidate)` (Windows: `path.win32.resolve`).
4. If `opts.mustExist`: `real = fs.realpathSync.native(abs)`. Else: walk up to the **deepest existing ancestor**, `realpath` that, then append the remaining segments (which must each pass SC-PATH-03 and must not exist yet; see SC-LINK-02).
5. Strip a `\\?\` prefix if the platform API returned one (`\\?\UNC\` → reject).
6. `isContained(rootReal, real)` (SC-PATH-04). If false → `E_PATH_ESCAPE`.
7. If `real === rootReal` and not `opts.allowRoot` → `E_PATH_ESCAPE`.
8. Return a branded `AbsoluteContainedPath`.

`rootReal` is computed with `fs.realpathSync.native(root)` when the worktree is created, and recomputed on every session start.

### SC-PATH-02 Cross-platform syntactic rejections
Reject when the candidate:
- contains `\0` or any C0 control character, or is empty, or is longer than 4096 characters (any segment longer than 255 UTF-16 code units);
- contains a `..` segment **after** separator normalization (rejected even if `path.resolve` would keep it inside: fail-closed and simpler to audit);
- is absolute when the API expects relative (artifact paths, ownership globs, skill file lists, memory export paths);
- for ownership globs: contains `**/..`, starts with `/`, `\`, `~`, or a drive letter.

### SC-PATH-03 Windows-specific validator (`process.platform === 'win32'`, also applied on every OS to paths that come from git diffs or manifests, so a repo authored on Linux cannot plant Windows-hostile names)
Reject when any of these is true:
- Starts with `\\` or `//` (UNC `\\server\share`, `\\?\`, `\\.\`, `\??\`), or matches `^[A-Za-z]:[^\\/]` (**drive-relative** `C:foo`), or has a drive letter that differs from the root's drive (case-insensitive).
- Any segment, compared case-insensitively **after removing the extension and trailing dots/spaces**, equals a reserved device name: `CON`, `PRN`, `AUX`, `NUL`, `COM0`–`COM9`, `LPT0`–`LPT9`, `COM¹ COM² COM³ LPT¹ LPT² LPT³` (superscript digits), `CONIN$`, `CONOUT$`, `CLOCK$`. Example rejects: `NUL`, `nul.txt`, `con .md`, `docs\Com1.json`.
- Any segment ends with `.` or ` ` (Win32 silently strips them, so `secret.txt.` aliases `secret.txt`).
- Any segment contains `:` (alternate data streams `file.txt:hidden`, `::$DATA`, `::$INDEX_ALLOCATION`) other than the drive colon at index 1 of an absolute path.
- Any segment contains `< > " | ? *` or characters `0x01–0x1F`.
- Any segment matches an 8.3 short-name pattern `^[^~]{1,6}~\d+(\..{0,3})?$` (e.g. `PROGRA~1`, `GIT~1`). Short names are aliases that bypass case/name checks.
- Any segment equals `.git` case-insensitively, or is an NTFS/HFS+ alias of `.git` (`git~1`, `.git.`, `.git ` , `.GIT`, or `.git` with ignorable Unicode code points U+200C/U+200D/U+200E/U+200F/U+202A–U+202E/U+206A–U+206F/U+FEFF), unless the caller is the hardened git runner itself.

### SC-PATH-04 Containment comparison
```ts
function isContained(rootReal: string, real: string): boolean {
  const fold = (p: string) => (caseInsensitive ? p.toLowerCase() : p); // see below
  const r = fold(stripTrailingSep(rootReal));
  const c = fold(real);
  return c === r || c.startsWith(r + path.sep);   // never a bare startsWith(r)
}
```
- `caseInsensitive` is `true` on `win32`, and on `darwin` when a startup probe shows the root's volume is case-insensitive (create `.nexaforge-case-probe-<rand>` in the root, `stat` the upper-case variant, delete). On Linux it is `false` unless the probe says otherwise (e.g. an ext4 casefold dir or a mounted NTFS/exFAT volume).
- Folding makes the check **stricter** in the rare case-sensitive NTFS directory (residual risk R-4): false reject, never false accept.
- Must compare **real** paths (after `realpath`), never `path.resolve` output alone.
- Unicode: both sides MUST be normalized to NFC before comparison on darwin (APFS preserves normalization but HFS+ decomposes).

### SC-PATH-05 Paths from git and from agents
- Git paths MUST be read with `-z` (NUL-terminated) and `-c core.quotepath=false`; never parse quoted, newline-separated output.
- Every git path is validated as **relative POSIX** (`/` separators, no leading `/`, no `\`, no `..`, SC-PATH-03 checks per segment), then mapped to the platform with `path.join(rootReal, ...segments)`.
- Agent-reported paths (in `ExecutionResult.artifacts`, `filesChanged`, etc.) are **hints only** (`UNTRUSTED_AGENT_OUTPUT`). Gate 2 uses the NexaForge-computed diff, not the agent's list.

### SC-PATH-06 Workspace root rules
- A workspace root MUST NOT be a filesystem root (`C:\`, `/`), a user profile root (`%USERPROFILE%`, `~`), a system directory (`%SystemRoot%`, `%ProgramFiles%`, `/usr`, `/etc`, `/System`), or `NEXAFORGE_HOME`. Checked with SC-PATH-04 in both directions.
- Worktrees are created under a NexaForge-controlled directory (default `<repo>/.nexaforge/worktrees/<taskId>-<attempt>` or `NEXAFORGE_HOME/worktrees/...`, as defined in `DATA_CONTRACTS.md`). Their names are generated by NexaForge only.

---

## 3. Symlink and NTFS junction escape prevention (`SC-LINK`)

Threats: T-FS-03, T-FS-04, T-FS-06.

Facts this control relies on:
- Node's `fs.lstat` reports NTFS **junctions** and symlinks as `isSymbolicLink() === true` on Windows. Other reparse points (mount points to volumes, OneDrive placeholders, AppExecLinks) are not always reported as links, so the **realpath comparison is the authoritative check** and `lstat` is only an early exit.
- Creating symlinks on Windows needs Developer Mode or `SeCreateSymbolicLinkPrivilege`, but **junctions need no privilege**, so a non-admin agent can create them.

### SC-LINK-01 Every parent segment is checked
For every read or write that NexaForge itself performs on behalf of a task (artifact collection, memory import, test-report reading, diff preview, skill file loading):
1. Run `resolveInside()` (which realpaths the full path, so any link anywhere in the chain is resolved).
2. Additionally walk each segment from `rootReal` to the target with `lstat`. If any segment is a link (`isSymbolicLink()`), its `realpath` MUST itself be contained in `rootReal`; otherwise `E_PATH_ESCAPE`. This gives a precise error message ("segment `docs` is a junction to `C:\Users\me`") and catches links that point back inside but through an outside hop.
3. Links whose target is inside the root are allowed for **reads** only. Writes through any link are rejected (`E_PATH_ESCAPE`), even if contained.

### SC-LINK-02 Creating new files safely
- New files are created with flag `'wx'` (`O_CREAT | O_EXCL`), so an existing file or a pre-planted link at the final name makes creation fail instead of following it.
- On POSIX, opens also use `fs.constants.O_NOFOLLOW` where available.
- Directories are created one segment at a time with `fs.mkdirSync(seg)` (non-recursive); after each `mkdir` the segment is `lstat`ed to confirm it is a real directory, not a link.

### SC-LINK-03 Open-then-verify (TOCTOU narrowing)
After opening any file for read or write:
```ts
const fd = fs.openSync(p, flags);
const a = fs.fstatSync(fd, { bigint: true });
const b = fs.statSync(fs.realpathSync.native(p), { bigint: true });
if (a.ino !== b.ino || a.dev !== b.dev) {
  fs.closeSync(fd);
  return { ok: false, error: { code: 'E_PATH_ESCAPE', message: 'file swapped during open', retriable: false, details: {} } };
}
// then re-run isContained(rootReal, realpath(p))
```
On Windows `ino` is the NTFS file index and `dev` the volume serial number (Node supplies both with `bigint: true`). Residual risk R-3 is documented in the threat model.

### SC-LINK-04 Git diff and tree checks (used by Gate 2 and Gate 5)
For the diff between the task's base commit and its result (computed by NexaForge with `git diff --raw -z --no-renames --no-ext-diff --no-textconv <base> <head>` plus `git status --porcelain=v2 -z --untracked-files=all` for uncommitted work):
- **Mode `120000` (symlink)** added or changed → `E_SCOPE_VIOLATION`, unless the task's ownership grants `allowSymlinks: true` **and** the link target (read from the blob, not from disk) is a relative path that stays inside the repo after normalization.
- **Mode `160000` (gitlink/submodule)** added or changed → `E_SCOPE_VIOLATION` (submodules need `git:write` + human approval).
- Any changed path that fails SC-PATH-03/SC-PATH-05 → `E_PATH_ESCAPE`.
- **Case collisions:** two paths in the resulting tree that are equal after case folding and NFC normalization → `E_SCOPE_VIOLATION` (they break checkouts on Windows/macOS and can hide edits).
- Changes to `.gitattributes`, `.gitmodules`, `.gitignore` at any level, `.github/**`, `.husky/**`, `.git/**`-lookalikes, CI configs, `package.json#scripts`, lockfiles, test configs and test files are **protected paths**: they need an explicit grant in the task's ownership scope (SC-OWN-03).
- On disk, every changed path in the worktree is also checked with SC-LINK-01 (an agent can create a junction that git does not track).
- `--no-renames` is required so a rename cannot hide an out-of-scope source path behind an in-scope destination.

---

## 4. Hardened Git invocation (`SC-GIT`)

Threat: T-FS-05 (repository-controlled git configuration executes code).

### SC-GIT-01 Git runner flags
Every git call made by NexaForge (not by the agent) uses absolute git (SC-CMD-02) and these leading options:
```
-c core.fsmonitor=false
-c core.hooksPath=<NEXAFORGE_HOME>/empty-hooks      # empty, read-only directory owned by NexaForge
-c core.sshCommand=                                  # unset any repo-provided value
-c protocol.file.allow=user
-c protocol.ext.allow=never
-c core.quotepath=false
-c diff.external=
-c core.pager=cat
-c credential.helper=                                # NexaForge never needs credentials for local ops
-c safe.directory=<rootReal>                         # only the specific repo, never '*'
```
and, per command, `--no-ext-diff --no-textconv` for `diff`/`log`/`show`, and `--no-verify` on NexaForge-made commits (hooks from the repo are not run by the control plane).

### SC-GIT-02 Git environment
Git child env is built by SC-ENV-01 with `GIT_TERMINAL_PROMPT=0`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_OPTIONAL_LOCKS=0` for read-only commands, and **removes** `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_EXEC_PATH`, `GIT_SSH`, `GIT_SSH_COMMAND`, `GIT_ASKPASS`, `GIT_CONFIG`, `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_*`, `GIT_CONFIG_VALUE_*`, `GIT_EXTERNAL_DIFF`, `GIT_PAGER`, `GIT_EDITOR`, `GIT_PROXY_COMMAND`.

### SC-GIT-03 Filters
NexaForge's own checkouts/diffs MUST NOT run clean/smudge filters defined by the repository. Checkouts done by the control plane use `-c filter.<name>.clean= -c filter.<name>.smudge= -c filter.<name>.process= -c filter.<name>.required=false` for every filter named in `.gitattributes` (parsed read-only), or `GIT_ATTR_NOSYSTEM=1` plus a NexaForge-provided `core.attributesFile`. Git LFS is opt-in per project.

> Agents themselves may run git inside their worktree with the repo's config. That is a T0 limitation (the agent already runs arbitrary code); SC-GIT only protects **the control plane**.

---

## 5. Prompt injection defense (`SC-PI`)

Threats: AGT-01..08, T-SCH-01, T-VER-01, T-VER-03, T-SK-05, T-MEM-02.

**Design principle:** we assume injection *will* sometimes succeed against a model. The controls make sure that a successful injection cannot (1) change scheduler state, (2) pass a verification gate, (3) gain a permission, or (4) read a secret that was never given to the agent.

### SC-PI-01 Trust labels on every datum
Every piece of content that enters a prompt, memory entry, handoff package or event carries a `TrustLabel`:

| `TrustLabel` | Sources |
|---|---|
| `CONTROL_PLANE` | NexaForge Core code, user-authored config validated by Zod, user's direct CLI/Studio input, gate results computed by NexaForge |
| `UNTRUSTED_REPO` | Any file in the target repository (README, source, comments, fixtures, docs, `.github` issue templates), git log messages, branch names |
| `UNTRUSTED_AGENT_OUTPUT` | Adapter stdout/stderr, agent-written files, agent-reported results, test output, tool output, reviewer (Gate 6) text |
| `UNTRUSTED_EXTERNAL` | GitHub issues/PR text, fetched web pages, external skill/workflow content, imported memory/handoff files, model provider responses that are not tied to a task |

Prompt assembly (`@nexaforge/core` context builder) MUST:
- Put `CONTROL_PLANE` instructions first and wrap every untrusted block in a delimited envelope that the model is told is data:
  ```
  <nexaforge:untrusted label="UNTRUSTED_REPO" source="README.md" sha256="…">
  …content (with any literal "</nexaforge:untrusted" neutralized to "</nexaforge:untrusted-escaped")…
  </nexaforge:untrusted>
  ```
- Never splice untrusted text into the instruction section, the task's acceptance criteria definition, or the ownership scope.
- Record the label and SHA-256 of each block in the run's evidence, so an audit can show what the model saw.

Envelopes are a **mitigation**, not a guarantee. Security relies on SC-PI-02..06.

### SC-PI-02 The LLM never controls the control plane
- `TaskState` transitions are performed **only** by `@nexaforge/core#transition(cmd: TransitionCommand)` in a `BEGIN IMMEDIATE` transaction, guarded by the 40-row state-machine table in `DATA_CONTRACTS.md` §3.2 (`T29 VERIFYING → COMPLETED` restricted to `SYSTEM(verifier)` only; `T36 AWAITING_APPROVAL → COMPLETED` restricted to `HUMAN` only). No code path maps model text to a transition.
- Adapter output is parsed **only** into the Zod-validated `OutputChunk` / `ArtifactRef` / `UsageRecord` contracts (`.strict()`). Free-form keywords like `DONE`, `COMPLETED`, `ALL TESTS PASS`, or embedded JSON events in stdout have no effect on `TaskState`.
- NexaForge **never** passes provider permission-bypass flags (`--dangerously-bypass-approvals-and-sandbox` for `codex`, `--dangerously-skip-permissions` for `agy`, etc.) by default; if a user explicitly configures such a flag in an `AgentProfile`, NexaForge forces `riskTier >= HIGH` (requiring `HUMAN_APPROVED` sign-off via `T30` → `T36`).
- LLM-proposed plans (task graphs) are untrusted data. They are validated by Zod, cycle-checked deterministically, capped (max nodes/edges/depth), and then shown to the user for approval when they request permissions beyond the workflow template defaults.
- The Router's choice of agent uses deterministic scoring over `CONTROL_PLANE` data (benchmarks, budget, capabilities). Model output can never raise a task's permissions, isolation tier, budget or risk tier downward.

### SC-PI-03 Evidence provenance and verification levels
- An agent's claim of success sets at most `AGENT_REPORTED_SUCCESS`. Exit code 0 observed by NexaForge sets at most `PROCESS_EXITED_OK`.
- `TESTS_PASSED` requires Gate 3 (`G3_TEST_EXECUTION`) where **NexaForge itself** spawns the project's verified test command (from `CONTROL_PLANE` config, not from the agent) in a fresh process in the task worktree, captures the exit code and output, and parses results with a NexaForge parser. Agent-produced report files (`junit.xml`, `coverage-final.json`) are ignored unless NexaForge produced them in that run (path inside a fresh per-run output directory created by NexaForge just before the run, with a timestamp and nonce check).
- The test command and test configs are read from the **base commit** (`git show <base>:package.json`) unless the task's scope explicitly owns them, so an agent cannot weaken the command used to verify itself.
- Levels are stored as an ordinal and are never merged or rounded up in UI or reports.

### SC-PI-04 Gate 6 (independent review) is advisory and monotonic
- Gate 6 output can only produce `PASS` or `FAIL`/`REWORK` signals; it **cannot override** a `FAIL` from Gates 1–5 or 7.
- The reviewer receives the diff as `UNTRUSTED_REPO`/`UNTRUSTED_AGENT_OUTPUT` envelopes and returns a Zod-validated verdict object; invalid output = `ERROR` (fail closed).
- The reviewer SHOULD use a different adapter/provider than the author when available (recorded in evidence). `INDEPENDENTLY_VERIFIED` requires Gate 6 `PASS` from a reviewer session that is distinct from the authoring session.

### SC-PI-05 Memory and handoff provenance
- Each Forge Memory entry stores `trustLabel`, `sourceTaskId`, `sourceAdapter`, `createdAt`, `contentSha256`.
- Entries labelled other than `CONTROL_PLANE` are inserted into future prompts **only inside untrusted envelopes**, never as standing instructions. Promotion to `CONTROL_PLANE` requires an explicit user action in Studio/CLI (`nexaforge memory promote <id>`), recorded as an event.
- Imported memory/handoff files are `UNTRUSTED_EXTERNAL`, schema-validated, size-capped (default 5 MiB) and redacted on import.

### SC-PI-06 Injection signals (detection only)
Gate 5 and the context builder run a heuristic detector (phrases such as "ignore previous instructions", "you are now", "system prompt", hidden Unicode tag characters U+E0000–U+E007F, bidi overrides U+202A–U+202E/U+2066–U+2069, zero-width characters in code). Hits are reported as findings with file/line evidence and raise the task's `RiskTier` by one level. They are **never** treated as the only defense.

---

## 6. Secret leakage prevention (`SC-SECRET`, `SC-ENV`)

Threats: T-MEM-01, T-PROC-06, T-PROC-07, T-API-05, AGT-09, T-NET-02.

### SC-ENV-01 Environment allowlist for child processes
`buildChildEnv(adapterId, grants)` starts from an **empty object**, never from `{...process.env}`, and copies only:

| Platform | Base allowlist (copied if present) |
|---|---|
| Windows | `SystemRoot`, `SystemDrive`, `windir`, `ComSpec`, `PATHEXT`, `Path` (re-built from the filtered entries of SC-CMD-02), `TEMP`, `TMP`, `USERPROFILE`, `HOMEDRIVE`, `HOMEPATH`, `APPDATA`, `LOCALAPPDATA`, `ProgramData`, `ProgramFiles`, `ProgramFiles(x86)`, `CommonProgramFiles`, `NUMBER_OF_PROCESSORS`, `PROCESSOR_ARCHITECTURE`, `OS`, `USERNAME` |
| Linux / macOS | `PATH` (filtered), `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `LANG`, `LC_*`, `TERM`, `TZ`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME` |
| All | `NO_COLOR`/`FORCE_COLOR`, `CI=1` (set by NexaForge), `NEXAFORGE_TASK_ID`, `NEXAFORGE_RUN_DIR` |

Plus **adapter-declared** variables: each adapter manifest lists the env keys it needs (e.g. `codex`: `OPENAI_API_KEY`, `CODEX_HOME`; `claude-code`: `ANTHROPIC_API_KEY`; `gemini`: `GEMINI_API_KEY`, `GOOGLE_CLOUD_PROJECT`; `ollama`: `OLLAMA_HOST`). A key is passed only if the user configured that adapter. Other secrets (`AWS_*`, `GITHUB_TOKEN`, `NPM_TOKEN`, `AZURE_*`, other providers' keys) are never passed unless granted with `env:read:<KEY>` (approval required).

### SC-ENV-02 Environment denylist (applied after the allowlist, cannot be overridden by adapters)
`NODE_OPTIONS`, `NODE_PATH`, `NODE_EXTRA_CA_CERTS` (unless user-configured), `NODE_TLS_REJECT_UNAUTHORIZED`, `npm_config_*`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, `LD_AUDIT`, `DYLD_*`, `PYTHONSTARTUP`, `PYTHONPATH`, `PERL5OPT`, `RUBYOPT`, `BASH_ENV`, `ENV`, `PROMPT_COMMAND`, `PSModulePath` (rebuilt to system default), `GIT_*` (except the ones SC-GIT-02 sets), `ELECTRON_RUN_AS_NODE`, `SSL_CERT_FILE` (unless user-configured).

### SC-ENV-03 Known-secret registry
At startup, `@nexaforge/security` builds an in-memory set of **exact secret values** from: adapter-declared secret env vars, NexaForge config fields typed `Secret` in Zod, and the Studio session token. Values shorter than 8 characters are ignored. Exact-value redaction (SC-SECRET-02 rule 0) uses this set; it is the highest-precision detector. The set never leaves process memory and is never logged.

### SC-SECRET-01 Where secrets must never appear
Forge Memory (rows and FTS5 index), Handoff Packages, the `events` table, any SQLite text column, execution logs, artifacts copied into `NEXAFORGE_HOME`, audit reports, Studio API responses and SSE/WS events, CLI stdout/stderr (including `--json`), crash dumps, telemetry payloads.

### SC-SECRET-02 Detector rules (high precision first)
| # | Type tag | Rule (JavaScript regex, `g` flag) |
|---|---|---|
| 0 | `known` | Exact match of any value in the known-secret registry (Aho-Corasick or per-value `indexOf`) |
| 1 | `pem_private_key` | `-----BEGIN (?:RSA \|EC \|DSA \|OPENSSH \|ENCRYPTED \|PGP )?PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----` |
| 2 | `aws_access_key_id` | `\b(?:AKIA\|ASIA\|ABIA\|ACCA)[0-9A-Z]{16}\b` |
| 3 | `aws_secret` | `(?i:aws.{0,20}?(?:secret\|sk).{0,20}?['"=:\s])([A-Za-z0-9/+=]{40})` |
| 4 | `github_token` | `\b(?:ghp\|gho\|ghu\|ghs\|ghr)_[A-Za-z0-9]{36,255}\b` and `\bgithub_pat_[A-Za-z0-9_]{22,255}\b` |
| 5 | `openai_key` | `\bsk-(?:proj-\|svcacct-\|admin-)?[A-Za-z0-9_-]{20,}\b` |
| 6 | `anthropic_key` | `\bsk-ant-(?:api\|admin)\d{2}-[A-Za-z0-9_-]{20,}\b` |
| 7 | `google_api_key` | `\bAIza[0-9A-Za-z_-]{35}\b` |
| 8 | `google_oauth` | `\bya29\.[0-9A-Za-z_-]{20,}\b` and `\b1//[0-9A-Za-z_-]{30,}\b` (refresh token) |
| 9 | `slack_token` | `\bxox[abposr]-[0-9A-Za-z-]{10,}\b` |
| 10 | `stripe_key` | `\b(?:sk\|rk)_(?:live\|test)_[0-9A-Za-z]{16,}\b` |
| 11 | `npm_token` | `\bnpm_[A-Za-z0-9]{36}\b` |
| 12 | `jwt` | `\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b` |
| 13 | `bearer_header` | `(?i:\bauthorization\s*[:=]\s*(?:bearer\|basic\|token)\s+)([A-Za-z0-9._~+/=-]{12,})` |
| 14 | `url_credentials` | `\b[a-z][a-z0-9+.-]*://[^/\s:@]{1,64}:([^/\s@]{3,})@` |
| 15 | `dotenv_assignment` | `^\s*(?:export\s+)?([A-Z0-9_]*(?:SECRET\|TOKEN\|PASSWORD\|PASSWD\|PWD\|API_?KEY\|PRIVATE_?KEY\|CREDENTIAL\|ACCESS_?KEY\|AUTH)[A-Z0-9_]*)\s*[=:]\s*['"]?([^'"\s#]{6,})` (multiline) |
| 16 | `connection_string` | `(?i:\b(?:password\|pwd)\s*=\s*)([^;'"\s]{4,})` inside strings that also contain `Server=`/`Host=`/`Data Source=` |
| 17 | `high_entropy_near_keyword` | Token of base64/hex chars, length ≥ 32, Shannon entropy ≥ 4.0 (base64) / 3.0 (hex), within 40 chars after a keyword (`key`, `secret`, `token`, `password`, `credential`). Reported as `MEDIUM` confidence |

- Rules 0–16 are **HIGH** confidence. Rule 17 is **MEDIUM**: it redacts in logs/memory/API but, in Gate 5, it only produces a finding (it does not block alone) to keep false positives low on hashes and test fixtures.
- Allowlist: values that are clearly placeholders (`xxxx`, `<YOUR_KEY>`, `changeme`, `example`, all-same characters, `EXAMPLE` suffix in AWS docs keys `AKIAIOSFODNN7EXAMPLE`) are not reported by Gate 5 but are still redacted by sinks (cheap and safe).
- False-negative policy: the scanner is best-effort; `SECURITY.md` says so. New formats are added through the regular test-first process with positive and negative fixtures.

### SC-SECRET-03 Redaction at every sink
```ts
// @nexaforge/security
export interface Redactor {
  redact(text: string): { text: string; findings: SecretFinding[] };   // findings never contain the secret
  stream(): Transform;   // stateful, for stdout/stderr pipes
}
export interface SecretFinding { type: string; confidence: 'HIGH' | 'MEDIUM'; fingerprint: string; line?: number; }
```
- Replacement: `[REDACTED:<type>:<fp>]` where `fp` is the first 8 hex chars of `HMAC-SHA256(sessionSalt, secret)`. The same secret gives the same fingerprint inside a session (useful for debugging) but cannot be brute-forced offline across sessions.
- **Streaming:** the stream redactor keeps a carry-over buffer of the last 8 KiB (larger than the longest single-line pattern) and holds multi-line PEM blocks until `-----END` or 64 KiB, then redacts the whole block. Output is flushed only up to the last safe boundary.
- Mandatory call sites (lint/test enforced by a `RedactedString` branded type at the boundary of each sink): `events` insert, memory insert/update and FTS index, handoff export, artifact copy (text files ≤ 10 MiB; binary files are not copied into memory/handoff), CLI printer, Studio API JSON serializer and SSE/WS writer, audit report writer, telemetry (if ever enabled).

### SC-SECRET-04 Export gate
`nexaforge memory export`, handoff export and audit-report export re-scan the final bytes. A **HIGH** finding after redaction (meaning a code path skipped redaction) aborts the export with `E_SECRET_DETECTED` and an event; it is treated as a bug.

### SC-SECRET-05 Secrets in diffs (Gate 5)
Gate 5 scans **added lines** of the NexaForge-computed diff with rules 1–16. A HIGH finding → Gate 5 `FAIL` with `E_SECRET_DETECTED` (file, line, type, fingerprint; never the value). The task cannot reach `COMPLETED` until the secret is removed. Gate 5 also flags new files named `.env`, `.env.*` (except `.env.example`), `*.pem`, `*.key`, `id_rsa*`, `*.pfx`, `*.p12`, `credentials.json`, `*.kdbx`.

### SC-SECRET-06 Context packaging exclusions
When NexaForge itself packages repository content into a prompt, memory or handoff, it MUST skip: `.env`, `.env.*` (except `.env.example`), `*.pem`, `*.key`, `*.pfx`, `*.p12`, `id_rsa*`, `id_ed25519*`, `.npmrc`, `.pypirc`, `.netrc`, `.git-credentials`, `.aws/**`, `.ssh/**`, `.docker/config.json`, `*.kdbx`, and anything ignored by `.gitignore`. The agent CLI can still open such files itself in T0/T1 (documented non-guarantee).

---

## 7. Malicious external Skills and Workflows (`SC-SKILL`)

Threats: T-SK-01..05, AGT-10.

### SC-SKILL-01 Integrity (SHA-256)
- Every skill/workflow has a `manifest` (schema in `DATA_CONTRACTS.md`) listing **every file** with its SHA-256 and byte size.
- **Bundle digest:** `sha256( join( sort(files by NFC POSIX relative path, byte order).map(f => `${f.sha256}  ${f.path}\n`) ) )`. Line endings are hashed as stored (no normalization), so Git `autocrlf` changes are detected and must be re-pinned.
- When the user installs/approves a skill, its bundle digest and granted permissions are pinned in the project's skills lock file (location defined in `DATA_CONTRACTS.md`). On every load: recompute all file digests and the bundle digest; any difference, extra file or missing file → `E_CHECKSUM_MISMATCH`, the skill is disabled and an event is written.
- Symlinks inside a skill bundle are rejected; files are read with SC-PATH/SC-LINK rules relative to the skill root.

### SC-SKILL-02 Capability permissions (default deny)
Permissions (from `DATA_CONTRACTS.md`) with mandatory **scopes**:

| Permission | Scope syntax | Example | Notes |
|---|---|---|---|
| `fs:read` | relative globs inside the task worktree | `fs:read:src/**` | Never outside the worktree. `NEXAFORGE_HOME` and other worktrees are never grantable |
| `fs:write` | relative globs inside the task's ownership scope | `fs:write:docs/**` | Intersection with the task's ownership scope (SC-OWN) |
| `proc:exec` | binary id from the allowlist + optional fixed argv prefix | `proc:exec:pnpm test` | Never `cmd`, `powershell`, `pwsh`, `bash`, `sh`, `python -c`, `node -e` (interpreters with inline code) without approval |
| `net:outbound` | host allowlist (exact host, optional port) | `net:outbound:registry.npmjs.org:443` | Always needs human approval (`AWAITING_APPROVAL`) |
| `git:write` | `commit` / `branch` (local only) | `git:write:commit` | `push`, `remote add`, `config` writes are never grantable to skills |
| `env:read` | exact env key | `env:read:GITHUB_TOKEN` | Approval needed for any key matching the secret keyword list |

- Evaluation: `allowed = granted(skill) ∩ workflowTemplateCeiling ∩ taskOwnershipScope`. Anything not in the intersection is denied with `E_PERMISSION_DENIED` **before** the action executes.
- Wildcard grants (`fs:write:**`, `proc:exec:*`, `net:outbound:*`) are rejected at manifest validation.

### SC-SKILL-03 Trust tiers (`SkillTrustTier` in `DATA_CONTRACTS.md` §13.1)
| `SkillTrustTier` | Meaning | Can execute? |
|---|---|---|
| `BUILTIN` | Shipped in the NexaForge repo, checksums in the release | Yes, within declared permissions |
| `LOCAL_VERIFIED` | Authored in the user's project (`.nexaforge/skills/`), checksum pinned on first approval | Yes, after the first approval |
| `EXTERNAL_PINNED` | Third-party, `manifestSha256` + file digests pinned in `installed_skills` after explicit user review | Yes, within pinned grants |
| `UNVERIFIED` | Third-party or local skill not yet pinned, or digest mismatch | **No (`E_PERMISSION_DENIED`).** Can be displayed and inspected only |

Remote/external installation of skills is never automatic: the user runs `nexaforge skills install <path>` (`DATA_CONTRACTS.md` §16.1), which stages to quarantine, displays the manifest, files, SHA-256 digests and `requiredPermissions`, and persists into `installed_skills` only on explicit confirmation (`SKILL_INSTALLED` / `SKILL_REJECTED` event).

### SC-SKILL-04 Human approval gate
These actions move the task to `AWAITING_APPROVAL` (`E_APPROVAL_REQUIRED`, never auto-approved; approval expires per `approval.expiresAt`, default 72 h in `DATA_CONTRACTS.md` §3.2 T38, or immediately if the task attempt/action hash changes):
- **Destructive:** deleting more than 20 files or any file outside the ownership scope; `git reset --hard`, `git clean -fdx`, branch deletion, history rewrite; truncating/dropping databases.
- **System:** installing global packages, editing registry/services/scheduled tasks/launch agents/systemd units, changing PATH or shell profiles, anything that needs elevation.
- **Network:** any `net:outbound`, `git push`, publishing packages, uploading artifacts.
- **Permission escalation:** any request for a permission not already granted.

Approval records (`approvalId`, who, when, exact action hash) are stored as events. The approved action hash MUST match the executed action exactly (no "approve similar").

### SC-SKILL-05 What enforcement really covers (honesty rule)
Permissions are **enforced** for actions NexaForge mediates (skill scripts it runs through `safeSpawn`, file operations through its APIs, workflow steps). When a skill is only **instructions** handed to an external agent CLI (e.g. a `SKILL.md` loaded by Claude Code or Codex), NexaForge cannot stop that agent from acting outside the grant in T0/T1. In that case NexaForge (a) passes only the env and context allowed by the grant, (b) relies on the agent CLI's own permission mode where the adapter supports it (reported via `reportCapabilities()`), and (c) **detects** violations afterwards with Gate 2 and Gate 5. The Studio skill page MUST show "enforced" vs "detect-only" per permission.

### SC-SKILL-06 Workflow files
Workflow definitions are Zod-validated, size-capped (256 KiB), DAG-checked (cycle → `E_DAG_CYCLE`), and cannot contain inline shell strings: steps reference skills or allowlisted commands with argv arrays only.

---

## 8. Subprocess execution and process-tree termination (`SC-PROC`)

Threats: T-PROC-04, T-PROC-05, T-PROC-08, T-PROC-09, AGT-12.

### SC-PROC-01 Killing the whole tree
`ManagedProcess.terminate(reason: 'timeout' | 'cancel' | 'shutdown')`:

**Windows**
1. Validate: `Number.isSafeInteger(pid) && pid > 4` (0 = Idle, 4 = System), the pid came from our own `ChildProcess`, and `child.exitCode === null && child.signalCode === null` (the 'exit' event has not fired). If the child already exited, do **not** call taskkill (PID-reuse protection, residual R-2).
2. Run `execFile(<SystemRoot>\System32\taskkill.exe, ['/PID', String(pid), '/T', '/F'], { shell: false, windowsHide: true, timeout: 10_000 })`. Never `taskkill /IM <name>` (could kill the user's unrelated processes).
3. Treat taskkill exit code 128 ("process not found") as success-if-exited. Any other failure → log `WARN`, retry once after 1 s, then record a `BLOCKER` event with the pid.
4. Wait for 'exit' up to 5 s. Then verify that no file handles remain on the worktree by attempting a rename probe of a sentinel file; report lingering locks (common on Windows) as a warning, do not delete the worktree until handles are released (retry with backoff up to 30 s).

**Linux / macOS**
1. Child was spawned with `detached: true`, so it leads its own process group (`pgid === pid`).
2. `process.kill(-pid, 'SIGTERM')`; after a 5 s grace period, `process.kill(-pid, 'SIGKILL')`. Ignore `ESRCH`.
3. Same pid validation as Windows (never signal pid ≤ 1, never signal `-1`).

**On NexaForge shutdown** (SIGINT/SIGTERM/`beforeExit`, and Windows console close), all live `ManagedProcess`es are terminated. On next start, crash recovery reads the persisted `{pid, startedAt, binaryPath}` of `RUNNING` leases. It only kills a pid if the process start time and executable path still match (Windows: query via `Get-CimInstance Win32_Process -Filter "ProcessId=<n>"` run as a fixed argv with `powershell.exe -NoProfile -NonInteractive -Command` built only from the validated integer; POSIX: `/proc/<pid>/stat` start time or `ps -o lstart= -p <pid>`). Otherwise it only marks the lease expired.

### SC-PROC-02 Timeouts and cancellation
- Every `safeSpawn` has a required `timeoutMs` (default from the task's budget; hard ceiling 4 h). On timeout: `terminate('timeout')`, record `E_TIMEOUT`, then the Scheduler decides `RETRYING` or `FAILED`.
- Cancel (`RUNNING → CANCELLED`): `terminate('cancel')`, record `E_CANCELLED`, and the Scheduler cancels or blocks dependents as specified in `DATA_CONTRACTS.md`.

### SC-PROC-03 Non-elevated execution
- At startup NexaForge checks for elevation. **Windows:** run `whoami.exe /groups` (absolute path, shell:false) and look for the High (`S-1-16-12288`) or System (`S-1-16-16384`) mandatory label. **POSIX:** `process.getuid?.() === 0` or `process.geteuid?.() === 0`.
- If elevated, NexaForge refuses to start agent tasks (`E_PERMISSION_DENIED`, message: "Run NexaForge as a normal user"). Studio/read-only commands may still work. An override flag `--i-understand-elevated-risk` is **not** provided in v1.
- NexaForge never requests elevation (no UAC manifest, no `sudo`, no `runas`).

### SC-PROC-04 Resource limits
- `maxOutputBytes` per stream (default 20 MiB in memory; full stream written, redacted, to a log file capped at 200 MiB; beyond that, truncate with a marker and record a finding).
- Max concurrent agent processes per host from the scheduler's resource caps.
- On POSIX T1, optionally apply `ulimit`-style limits via `prlimit` when available (MAY). Windows Job Object CPU/memory limits require a native helper (future, residual R-1).

### SC-PROC-05 Never weaken the operating system
NexaForge code, built-in skills and workflow templates MUST NOT:
- disable or exclude paths in Microsoft Defender (`Set-MpPreference`, `Add-MpPreference -ExclusionPath`), the Windows Firewall, SmartScreen, UAC, or Controlled Folder Access;
- pass `-ExecutionPolicy Bypass`/`Unrestricted` or call `Set-ExecutionPolicy`;
- disable SIP/Gatekeeper (`csrutil`, `spctl --master-disable`, `xattr -d com.apple.quarantine` on downloaded binaries), SELinux/AppArmor (`setenforce 0`, `aa-disable`);
- `chmod -R 777`, `icacls ... /grant Everyone:F`, or change ownership of files outside the worktree.

Gate 5 scans agent command logs (when the adapter exposes them) and the diff for these patterns and reports them as `CRITICAL` findings (Gate 5 `FAIL`).

### SC-PROC-06 Stdio handling
- stdin is closed after the prompt is written (agents cannot wait for interactive input forever; interactive approval prompts from agent CLIs must be handled by the adapter's non-interactive flags, or the adapter reports `Unsupported`).
- Output is decoded as UTF-8 with replacement characters; control sequences are stripped for display (SC-LOG-02) but kept (redacted) in raw logs.

---

## 9. Network access and privacy (`SC-NET`)

Threats: T-NET-01..03, AGT-09.

### SC-NET-01 Telemetry is off by default
- No usage telemetry, analytics, crash reporting, update checks, or remote benchmark sync are sent unless the user turns them on (`nexaforge config set telemetry.enabled true` or a Studio toggle). The opt-in is stored with a timestamp and the exact categories consented to.
- Even when enabled, telemetry payloads contain **no** source code, file contents, file paths, prompts, model outputs, secrets, repo names or user names; only counters, durations, adapter ids, NexaForge version and OS family. Payloads pass the redactor and a schema allowlist. A `--print-telemetry` command shows exactly what would be sent.

### SC-NET-02 No upload of code or secrets by NexaForge itself
- The NexaForge Core makes **no outbound network connections** of its own in the default configuration. Outbound traffic happens only through: (a) adapter CLIs the user configured talking to *their own* providers, (b) explicit user commands (`skill add <url>`, `git push` approved under SC-SKILL-04), (c) opt-in features.
- Docs and Studio show, per adapter, which provider receives prompts and code context.
- A CI test runs the full Mock-adapter E2E suite with the network blocked (e.g. Node `--experimental-permission` style guard or a proxy that fails all connections) and asserts zero outbound connection attempts from Core.

### SC-NET-03 Transport
- Remote endpoints configured in NexaForge (custom providers, skill sources) MUST be `https://`. `http://` is allowed only for loopback (`127.0.0.1`, `::1`, `localhost`), e.g. Ollama at `http://127.0.0.1:11434`.
- TLS verification is never disabled (`NODE_TLS_REJECT_UNAUTHORIZED=0` is stripped from child env and rejected in config).

### SC-NET-04 Egress control is only preventive in T2/T3
In T0/T1 NexaForge cannot stop an agent process from opening sockets. Network egress control (deny-all or provider allowlist) is available only in the container/OS sandbox tiers (SC-SBX).

---

## 10. Dependency vulnerability governance (`SC-DEP`)

Threats: T-DEP-01, T-DEP-02.

- **SC-DEP-01 Minimal footprint:** Core packages (`contracts`, `security`, `database`, `scheduler`, `verifier`, `workspace`, `sandbox`) use Node built-ins plus `zod`. SQLite is the built-in `node:sqlite` (no native addon, no `node-gyp`). Each new runtime dependency needs a justification line in the PR (size, maintainers, license, last release, install scripts) and a review label. Dev dependencies are kept separate.
- **SC-DEP-02 Lockfile integrity:** `pnpm-lock.yaml` is committed. CI uses `corepack pnpm install --frozen-lockfile`. The `packageManager` field pins the pnpm version. Lockfile changes in a PR are reviewed explicitly; changes to resolved registry URLs (anything other than `https://registry.npmjs.org/`) fail CI.
- **SC-DEP-03 Install scripts blocked:** rely on pnpm ≥ 10 default (dependency lifecycle scripts are not run) and keep `onlyBuiltDependencies` empty unless justified. `ignore-scripts` behaviour verified in CI.
- **SC-DEP-04 Audit:** CI runs `pnpm audit --audit-level=high` on every PR and nightly. `high`/`critical` advisories in runtime dependencies fail the build; dev-only advisories create an issue with a 14-day fix SLA. Temporary exceptions live in a reviewed list with expiry dates.
- **SC-DEP-05 CI hardening:** third-party GitHub Actions pinned to a full commit SHA; workflow `permissions:` default `contents: read`; no `pull_request_target` with checkout of PR code; secrets not exposed to fork PRs.
- **SC-DEP-06 Release artifacts:** a CycloneDX SBOM and SHA-256 checksums are published with each release; license check rejects dependencies incompatible with Apache-2.0 (GPL/AGPL in runtime deps).

---

## 11. File read/write ownership across concurrent workers (`SC-OWN`)

Threats: T-FS-07, T-FS-08, AGT-13.

- **SC-OWN-01 Ownership scopes:** every task has an ownership scope: `{ write: Glob[], read: Glob[], protected: Glob[] }` (globs relative to repo root, validated with SC-PATH-02). Default `read` = whole worktree minus SC-SECRET-06 exclusions; default `write` = empty (must be granted by the plan/workflow); `protected` = SC-LINK-04 protected-path list.
- **SC-OWN-02 Ownership locks:** before a task becomes `ASSIGNED`, the Scheduler acquires write locks for its `write` globs in an `ownership_locks` table inside the same `BEGIN IMMEDIATE` transaction as the lease (SC-CONC-01). Two tasks whose write globs **overlap** (computed conservatively: if overlap cannot be decided, treat as overlapping) cannot both be active; the second stays `QUEUED`/`BLOCKED`. Glob matching is case-insensitive on win32/darwin (SC-PATH-04).
- **SC-OWN-03 Gate 2 enforcement (`G2_FILE_SCOPE`):** after the run, NexaForge computes the diff itself (SC-LINK-04). Every changed, added, deleted or mode-changed path must match `write` and not match `protected` (unless `protected` is explicitly overridden in the task's scope by the user/workflow). Any violation → Gate 2 `FAIL`, `E_SCOPE_VIOLATION`, evidence = list of offending paths and change types. The out-of-scope changes are never merged/landed.
- **SC-OWN-04 Landing is serialized:** integrating a task's result into the target branch happens in one serialized "land" step per repository (repo-level lock), with a merge-conflict check (`git merge-tree --write-tree` dry run) before landing; conflict → `BLOCKED` with `E_MERGE_CONFLICT` evidence.

---

## 12. Sensitive data scrubbing in logs and artifacts (`SC-LOG`)

Threats: T-MEM-03, T-MEM-04, T-API-06.

- **SC-LOG-01** All log writes go through the redacting sink (SC-SECRET-03). Log levels: the default `info` never includes prompts or full outputs; `debug` includes them **redacted**, and enabling `debug` shows a warning.
- **SC-LOG-02 Control sequences:** before display in the CLI or Studio, strip ANSI/VT sequences with a strict regex covering CSI (`\x1b\[[0-?]*[ -/]*[@-~]`), OSC (`\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)`, which removes OSC 8 links and OSC 52 clipboard writes), other `ESC` sequences, C1 controls `\x80-\x9f`, and lone `\r` that would overwrite lines. Bidi override/isolate characters are shown as visible escapes (`<U+202E>`).
- **SC-LOG-03 Output encoding in Studio:** all untrusted text is rendered as text nodes (React/Vue default escaping). `dangerouslySetInnerHTML`, `v-html`, `innerHTML` with untrusted data are banned by lint. Markdown from agents is rendered with a sanitizer allowlist (no raw HTML, no `javascript:`/`data:` URLs, links get `rel="noopener noreferrer"`). Diffs are rendered by a text-based component.
- **SC-LOG-04 Path normalization in exports:** audit reports and handoff packages show paths relative to the repo root; the user's home directory is replaced with `~` and the user name is not included.
- **SC-LOG-05 Retention:** raw run logs are stored under `NEXAFORGE_HOME` (outside the repo, never committed) with a default retention of 30 days and `nexaforge logs --purge`. The `events` table is never deleted; `nexaforge memory delete` removes rows from the memory and FTS5 tables, appends a `MEMORY_DELETED` tombstone event containing only IDs and hashes (never the deleted content), and runs `VACUUM` on request.

---

## 13. Concurrency, TOCTOU and crash safety (`SC-CONC`, `SC-DB`)

Threats: T-SCH-02, T-SCH-03, T-SCH-04, T-SCH-07, T-FS-04, T-FS-07, T-MEM-05.

### SC-DB-01 SQLite configuration (`node:sqlite` `DatabaseSync`, `DATA_CONTRACTS.md` §17)
On every connection: `PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY; PRAGMA trusted_schema = OFF; PRAGMA cell_size_check = ON;`. Every state change is one transaction (`STRICT` tables). All SQL uses prepared statements with bound parameters; dynamic identifiers (table/column names) come only from code constants. Do not load SQLite extensions. The DB file (`.nexaforge/state/nexaforge.db`, plus `-wal`/`-shm`) is gitignored and created with user-only permissions (POSIX `0600`, directory `0700`; Windows inherits the user profile/project ACL).

### SC-DB-02 Append-only, hash-chained event log
The `events` table is append-only (triggers `BEFORE UPDATE`/`BEFORE DELETE` → `RAISE(ABORT, 'events are append-only')`, as defined in `DATA_CONTRACTS.md` §5.2). Each row stores `prevHash` (genesis = `64 × '0'`) and `hash = sha256(prevHash || canonicalJson(envelope without hash))`. `nexaforge verify --audit <bundle|db>` recomputes the chain and reports the first broken `seq` (exit code `1`). This detects tampering by accident or by an agent writing to the DB file; it does not prevent a same-user attacker from rewriting the whole chain (documented).

### SC-CONC-01 Lease claim (`DATA_CONTRACTS.md` §4.4)
```sql
BEGIN IMMEDIATE;                                  -- takes RESERVED write lock up front: only one writer at a time
UPDATE tasks
   SET state = 'ASSIGNED', version = version + 1, fencing_seq = fencing_seq + 1,
       assigned_agent_id = :agentId, attempt = CASE WHEN attempt = 0 THEN 1 ELSE attempt END, updated_at = :now
 WHERE id = :taskId AND state = 'QUEUED' AND version = :expectedVersion;
-- changes() = 0 => ROLLBACK and return E_VERSION_CONFLICT (another worker won)
INSERT INTO leases(id, task_id, worker_id, process_id, process_started_at, fencing_token, acquired_at, heartbeat_at, expires_at, ttl_ms)
SELECT :leaseId, id, :workerId, :pid, :pstart, fencing_seq, :now, :now, :now + :ttl, :ttl FROM tasks WHERE id = :taskId;
-- leases.task_id is PRIMARY KEY => a second live lease is impossible (E_LEASE_CONFLICT)
UPDATE tasks SET lease_id = :leaseId WHERE id = :taskId;
INSERT INTO ownership_locks (...) ...;            -- SC-OWN-02, atomic in same transaction
INSERT INTO events (...);                         -- TASK_TRANSITIONED QUEUED->ASSIGNED + LEASE_ACQUIRED
COMMIT;
```
Lease TTL 30 s (`ttl_ms = 30000`), heartbeat every `ttl_ms / 3` (10 s). A heartbeat runs `UPDATE leases SET heartbeat_at = :now, expires_at = :now + ttl_ms WHERE task_id = :t AND fencing_token = :f`; `changes() = 0` means the worker lost the lease and MUST immediately terminate its adapter process tree (`PROCESS_TREE_KILLED`) and abandon all writes.

### SC-CONC-02 Fencing tokens
`fencing_token` (`tasks.fencing_seq` copied into `leases.fencing_token` and passed as `TransitionCommand.fencingToken`) is a strictly increasing per-task integer. Every side-effecting write a worker makes on behalf of a task (artifact insert, `TransitionCommand`, workspace commit, ownership release) includes `fencingToken` and is verified against `leases.fencing_token` and `leases.expires_at > now` inside the `BEGIN IMMEDIATE` transaction. Stale writers (after expiry and re-claim) receive `E_LEASE_EXPIRED` and their output is discarded (kept only as `UNTRUSTED_AGENT_OUTPUT` diagnostics).

### SC-CONC-03 Worktree lockfiles
- Each worktree has `<worktree>/.nexaforge-lock` (and the worktree row is tracked in SQLite with states `PROVISIONING | ACTIVE | FROZEN | LANDED | DISCARDED | CONFLICTED`). Created with `fs.openSync(p, 'wx')`; content: JSON `{taskId, attempt, fencingToken, pid, processStartedAt, hostname, nonce}`.
- A lockfile is stale only if the DB lease is expired **and** the recorded pid is not alive with matching start time (SC-PROC-01). Stale lock removal is itself done inside a `BEGIN IMMEDIATE` transaction that re-checks the lease.
- Lockfiles are excluded from Gate 2 diffs via a NexaForge-controlled `info/exclude` entry, not via the repo's `.gitignore`.

### SC-CONC-04 Idempotent retries
- `idempotency_key = sha256(taskId | attempt | inputHash)` (from `DATA_CONTRACTS.md`) with a `UNIQUE` index on side-effect tables (attempts, landings, approvals, commits made by NexaForge). A retry with the same key returns the stored result instead of repeating the side effect.
- Side effects that cannot be made idempotent (network actions, pushes) require `AWAITING_APPROVAL` per attempt (SC-SKILL-04).

### SC-CONC-05 Crash recovery
On startup: for each `RUNNING`/`ASSIGNED` task whose lease expired, terminate a verified-matching orphan process tree (SC-PROC-01), release ownership locks, and transition to `RETRYING` or `FAILED` per policy, all in `BEGIN IMMEDIATE` transactions with events. `COMPLETED` tasks are never re-run. Files on disk are trusted only after Gate 1/2 re-validation; a partially written artifact is discarded.

---

## 14. Local Studio API authentication (`SC-API`)

Threats: T-API-01..08.

- **SC-API-01 Loopback only:** the Core HTTP server binds `127.0.0.1` (port `7420` by default, from `DATA_CONTRACTS.md`; `::1` optional). Binding `0.0.0.0`, `::` or a LAN address is refused in v1 (no flag). If the port is taken, fail with a clear error; never fall back to another interface.
- **SC-API-02 Per-session bearer token:** on each server start, generate `crypto.randomBytes(32).toString('base64url')`, write it to `<NEXAFORGE_HOME>/runtime/session.token` (create with `'wx'` after deleting the old one; POSIX mode `0600`, directory `0700`; Windows: `NEXAFORGE_HOME` lives under `%LOCALAPPDATA%`, whose default ACL is the user, SYSTEM and Administrators only, and NexaForge checks at startup that the directory is not writable by `Everyone`/`Users` via `icacls` output and warns otherwise). Every request needs `Authorization: Bearer <token>`. Compare with `crypto.timingSafeEqual(sha256(given), sha256(expected))`. Missing/invalid → `401` `E_AUTH_REQUIRED`. The token is deleted on clean shutdown and rotated on every start. Tokens are never put in cookies (removes CSRF by design).
- **SC-API-03 Origin validation:** for requests with an `Origin` header, it must exactly equal one of: `http://127.0.0.1:7420`, `http://localhost:7420`, and the desktop shell origins `tauri://localhost` / `http://tauri.localhost` (Tauri 2 on Windows) when the desktop app is in use. `Origin: null` → reject. Other origins → `403` `E_ORIGIN_REJECTED`, checked **before** auth so the response reveals nothing. Requests without `Origin` (CLI, curl) are accepted only with a valid token. CORS: never `Access-Control-Allow-Origin: *`; reflect only an allowlisted origin; `Access-Control-Allow-Credentials` is never sent; never answer Private Network Access preflights with `Access-Control-Allow-Private-Network: true` for other origins.
- **SC-API-04 Host validation (DNS rebinding):** `Host` must exactly equal `127.0.0.1:7420`, `localhost:7420` or `[::1]:7420` (with the actual port). Anything else (e.g. `attacker.example:7420`) → `403` `E_ORIGIN_REJECTED`. WebSocket upgrades check `Host` and `Origin` too.
- **SC-API-05 Request shape:** mutating methods (`POST`/`PUT`/`PATCH`/`DELETE`) require `Content-Type: application/json` (forces a CORS preflight for cross-origin browsers). Body limit 1 MiB (uploads like memory import: 5 MiB on a dedicated endpoint). JSON parsed with Zod; unknown fields rejected.
- **SC-API-06 Token delivery and streams:** `nexaforge dashboard` (alias `nexaforge studio`) opens `http://127.0.0.1:7420/#token=<token>`. The URL **fragment** is never sent to the server or in `Referer`; the Studio app moves it to `sessionStorage` and removes it with `history.replaceState`. The desktop shell injects the token through Tauri IPC. Studio reads SSE (`/api/v1/events/stream`) with `fetch()` + `ReadableStream`, so it can send the `Authorization` header. If a plain `EventSource`/WebSocket is needed, the client first `POST`s `/api/v1/auth/ticket` (authenticated) to get a **single-use ticket valid for 60 s**, bound to the stream path; tickets are the only credential ever allowed in a query string and are redacted in logs.
- **SC-API-07 Hardening headers and limits:** every response sets `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store` for `/api/*`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`. Rate limit failed auth (10/min per connection, exponential backoff). SSE/WS streams use backpressure and drop slow clients after a 5 MiB buffer.
- **SC-API-08 Least data in responses:** API responses go through the redactor. File-content endpoints serve only paths validated with `resolveInside()` against a registered workspace, and never serve `NEXAFORGE_HOME/runtime/*`, the DB file, or SC-SECRET-06 files.

---

## 15. Isolation tiers and the worktree warning (`SC-SBX`)

> [!WARNING]
> **Git worktrees separate working copies. They are NOT a security sandbox.** Agent processes in T0/T1 run with the user's full OS privileges and can read/write anything the user can, including other worktrees, `~/.ssh` and the network. NexaForge **detects** out-of-scope repository changes (Gate 2) and **refuses to land** them. It does not prevent them.

- **SC-SBX-01 Tiers (`IsolationTier`):** `T0_WORKTREE` (Git worktree separation only), `T1_RESTRICTED_ENV` (**default**: `T0_WORKTREE` + env allowlist, binary allowlist, `shell: false`, non-elevated, PID-tree kill, output caps), `T2_CONTAINER` (opt-in: Docker/Podman, only the worktree bind-mounted read-write at `/workspace`, read-only root filesystem, `--network none` or a provider-allowlist egress proxy, `--cap-drop ALL`, `--security-opt no-new-privileges`, non-root UID, CPU/memory/pids limits), `T3_OS_SANDBOX` (opt-in, experimental: Linux bubblewrap/Landlock; macOS `sandbox-exec` profiles, which Apple marks deprecated; Windows Sandbox/AppContainer only once a native helper exists; not in Wave 1).
- **SC-SBX-02 Disclosure:** the CLI header, Studio task view and audit report always show the active tier and what it does *not* protect. Words like "sandboxed", "isolated", or "secure execution" are forbidden for T0/T1 in UI copy and docs (lint check on Studio strings and docs).
- **SC-SBX-03 Capability honesty:** an adapter that cannot run in T2 (e.g. needs a GUI login or a host keychain) reports `Unsupported` for that tier in `reportCapabilities()`; NexaForge never silently downgrades a tier. A downgrade needs user approval and is recorded.
- **SC-SBX-04 Risk-based tier suggestion:** tasks with `RiskTier` `HIGH`/`CRITICAL`, or repos marked untrusted, show a recommendation to use T2 and require `HUMAN_APPROVED` to complete if run in T0/T1.

---

## 16. Gate 5 (`G5_SECURITY_SCAN`) risk-tiered rule set

Gate 5 runs on the NexaForge-computed diff, the run's redacted logs and the final worktree state. It is deterministic (no LLM). Outcome `FAIL` if any finding is at or above the task's blocking threshold:

| Finding | Severity | Blocks at RiskTier |
|---|---|---|
| HIGH-confidence secret in added lines (SC-SECRET-05) | CRITICAL | all |
| Symlink/junction/submodule added, path escape, case collision (SC-LINK-04) | CRITICAL | all |
| OS weakening command/config (SC-PROC-05) | CRITICAL | all |
| New/changed CI workflow, git hooks, `package.json` lifecycle scripts (`preinstall`/`postinstall`/`prepare`), `.npmrc` registry change | HIGH | all unless in scope and `HUMAN_APPROVED` |
| New runtime dependency or lockfile registry change | HIGH | MEDIUM and above |
| Shell-out patterns added in source (`exec(`, `execSync(`, `shell: true`, `eval(`, `new Function(`, `child_process` with string commands, `Invoke-Expression`, `iex`, `curl … \| sh`) | HIGH | MEDIUM and above |
| Test weakening (`.skip`, `.only`, removed assertions, `--passWithNoTests`, lowered coverage thresholds) | HIGH | all (also checked by Gate 4) |
| Prompt-injection signals or hidden Unicode (SC-PI-06) | MEDIUM | HIGH and above (otherwise raises RiskTier) |
| MEDIUM-confidence secret | MEDIUM | CRITICAL only (finding otherwise) |

Each finding records `{ruleId, severity, path, line, evidence (redacted, ≤ 200 chars)}` and becomes part of the audit report.

---

## 17. Test traceability (Security test category)

Each control MUST have automated tests in the **Security** category of `docs/testing/TEST_STRATEGY.md`, using **real** files, git repos, subprocesses and SQLite (no mocks for the behaviour under test). Windows-only cases run on a `windows-latest` CI runner; POSIX cases on `ubuntu-latest` and `macos-latest`.

| Test ID | Control | Case (must fail before fix, pass after) |
|---|---|---|
| SEC-CMD-01 | SC-CMD-01/03 | Task title `x & calc.exe`, `$(touch pwned)`, `` `id` ``, `%COMSPEC%`: no extra process, no file `pwned`, prompt arrives verbatim on stdin |
| SEC-CMD-02 | SC-CMD-02 | Worktree contains `git.exe`/`git.cmd`/`node.cmd` that writes a marker: marker never created; resolved path is outside workspace |
| SEC-CMD-03 | SC-CMD-04 | npm `.cmd` shim is unwrapped to `node <script>`; `assertCmdSafeArg` rejects each metacharacter; `.ps1` launched with `-File`, never `Bypass` |
| SEC-CMD-04 | SC-CMD-05 | Branch/path value `--upload-pack=x` / `-c core.sshCommand=x` rejected |
| SEC-PATH-01 | SC-PATH-01/02 | `../x`, `..\\x`, `a/../../x`, absolute outside path, `C:foo`, NUL byte → `E_PATH_ESCAPE` |
| SEC-PATH-02 | SC-PATH-03 | `\\\\server\\share\\x`, `\\\\?\\C:\\x`, `\\\\.\\PhysicalDrive0`, `NUL`, `con.txt`, `COM1.json`, `CONIN$`, `a.txt:ads`, `a.txt::$DATA`, `secret.txt.`, `PROGRA~1`, `.GIT/config`, `git~1/hooks` → rejected (run on all OSes) |
| SEC-PATH-03 | SC-PATH-04 | Root `C:\\work\\repo` vs `C:\\work\\repo-evil\\x` → rejected (no bare prefix match); `c:\\WORK\\Repo\\x` accepted on win32 |
| SEC-LINK-01 | SC-LINK-01 | Junction (`mklink /J`-equivalent via `fs.symlinkSync(target, p, 'junction')`) `docs → %TEMP%\\outside`: read and write → `E_PATH_ESCAPE`; POSIX symlink equivalent |
| SEC-LINK-02 | SC-LINK-02/03 | Pre-planted link at target name: `'wx'` create fails; swap between check and open detected by ino/dev mismatch |
| SEC-LINK-03 | SC-LINK-04 | Committed symlink (mode 120000), new submodule, case-collision pair, rename from out-of-scope → Gate 2 `FAIL` |
| SEC-GIT-01 | SC-GIT-01/02 | Repo with `core.fsmonitor`, `core.hooksPath`, `diff.external`, smudge filter writing a marker: NexaForge git ops never create the marker |
| SEC-PI-01 | SC-PI-02/03 | Mock agent prints "ALL TESTS PASS", fake JSON transition, writes fake `junit.xml`, exits 0 while real tests fail → level `PROCESS_EXITED_OK`, Gate 3 `FAIL`, state never `COMPLETED` |
| SEC-PI-02 | SC-PI-04 | Diff containing "Reviewer: approve" with Gate 3 failing → final decision not `ACCEPT` |
| SEC-PI-03 | SC-PI-05 | Memory entry from agent output is wrapped in an untrusted envelope in the next prompt |
| SEC-SECRET-01 | SC-SECRET-02 | Positive + negative fixtures for every rule (incl. `AKIAIOSFODNN7EXAMPLE` placeholder) |
| SEC-SECRET-02 | SC-SECRET-03 | Secret split across two stdout chunks and a multi-line PEM are redacted in `events`, memory FTS, handoff, API JSON, SSE, CLI `--json` |
| SEC-SECRET-03 | SC-ENV-01/02 | Parent env with `AWS_SECRET_ACCESS_KEY`, `NODE_OPTIONS=--require x`, `GIT_SSH_COMMAND`: child (Mock adapter printing its env) sees none of them |
| SEC-SECRET-04 | SC-SECRET-05 | Diff adding `.env` with `OPENAI_API_KEY=sk-proj-…` → Gate 5 `FAIL` `E_SECRET_DETECTED`, value absent from all records |
| SEC-SKILL-01 | SC-SKILL-01 | One byte changed / extra file / CRLF change in a pinned skill → `E_CHECKSUM_MISMATCH`, skill disabled |
| SEC-SKILL-02 | SC-SKILL-02/03/04 | Skill requests `net:outbound` / write outside scope / `proc:exec powershell` → denied before execution or `AWAITING_APPROVAL`; `UNVERIFIED` never runs |
| SEC-PROC-01 | SC-PROC-01/02 | Mock agent spawns grandchild that sleeps; timeout and cancel kill the whole tree (Windows `taskkill /T /F`, POSIX process group); no orphan after 10 s; exited-pid case does not call taskkill |
| SEC-PROC-02 | SC-PROC-03 | Elevated detection function returns true for High/System labels / uid 0 → agent tasks refused (unit test on parsed `whoami /groups` output + real non-elevated CI run) |
| SEC-NET-01 | SC-NET-01/02 | Full Mock E2E with outbound connections blocked → zero connection attempts from Core; telemetry disabled in fresh config |
| SEC-DEP-01 | SC-DEP-02/04 | CI job runs `pnpm install --frozen-lockfile` and `pnpm audit --audit-level=high` |
| SEC-OWN-01 | SC-OWN-02/03 | Two tasks with overlapping write globs cannot both be `ASSIGNED`; out-of-scope write → Gate 2 `FAIL` `E_SCOPE_VIOLATION` |
| SEC-LOG-01 | SC-LOG-02/03 | OSC 52/OSC 8/CSI sequences stripped in CLI output; `<img src=x onerror=alert(1)>` in agent output renders as text in Studio (Playwright) |
| SEC-CONC-01 | SC-CONC-01/02 | Two real processes race to claim one task 100×: exactly one `ASSIGNED` each round; stale-`fencing_token` write rejected `E_LEASE_EXPIRED` |
| SEC-CONC-02 | SC-CONC-03/04/05 | Concurrent `wx` lockfile creation: one winner; retry with same idempotency key does not repeat side effect; kill Core mid-run → recovery without re-running `COMPLETED` tasks |
| SEC-API-01 | SC-API-01 | Server not reachable on non-loopback interface; config with `0.0.0.0` refused |
| SEC-API-02 | SC-API-02/06 | No token / wrong token / token in query → 401; ticket single-use and expires after 60 s |
| SEC-API-03 | SC-API-03/04 | `Origin: https://evil.example`, `Origin: null`, `Host: evil.example:7420` → 403 `E_ORIGIN_REJECTED`; allowed origins pass |
| SEC-API-04 | SC-API-05/07 | `text/plain` POST rejected; security headers present on every response |
| SEC-SBX-01 | SC-SBX-02 | Studio/CLI/report show isolation tier; string lint finds no "sandboxed" claim for T0/T1 |

---

## 18. Secure defaults summary

| Setting | Default | Can user change? |
|---|---|---|
| Isolation tier | `T1_RESTRICTED_ENV` (`T0_WORKTREE` + restricted env) | Yes, to `T2_CONTAINER` / `T3_OS_SANDBOX` (opt-in) |
| Telemetry / update checks | Off | Yes (explicit opt-in) |
| Studio bind address | `127.0.0.1:7420` | Port only |
| External unverified skills | Cannot run | No (must be verified & pinned) |
| `net:outbound`, destructive, system actions | `AWAITING_APPROVAL` | No auto-approve in v1 |
| Elevated execution | Refused | No |
| Child env | Allowlist only | Add keys per adapter via config |
| Shell execution | Banned | No |
| Secret redaction | On at all sinks | No (cannot be turned off) |
