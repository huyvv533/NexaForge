# Security Policy

NexaForge orchestrates multiple AI coding agents locally against real Git repositories and real developer tools. Because coding agents execute commands and touch files, **honesty about what is enforced by the control plane versus what requires an OS/container sandbox** is a core engineering requirement of this project.

For full architectural analysis and normative engineering controls, see:
- **Threat Model (STRIDE + AI-Agent Threat Catalogue):** [`docs/security/THREAT_MODEL.md`](./docs/security/THREAT_MODEL.md)
- **Security Controls Specification (`SC-*`):** [`docs/security/SECURITY_CONTROLS_SPEC.md`](./docs/security/SECURITY_CONTROLS_SPEC.md)
- **Data Contracts & State Machine:** [`docs/DATA_CONTRACTS.md`](./docs/DATA_CONTRACTS.md)

---

## 1. Supported Versions

NexaForge follows Semantic Versioning (`MAJOR.MINOR.PATCH`) on Node.js `>= 24.0.0` (using built-in `node:sqlite`) across **Windows 10/11 (x64/ARM64)**, **Linux**, and **macOS**.

| Version | Supported | Notes |
|---|---|---|
| `0.x` (latest minor, active development) | ✅ Yes | Security fixes land on `main` and the latest `0.x` release |
| Older `0.x` minors | ❌ No | Upgrade to the latest `0.x` release |
| `1.x` (once released) | ✅ Latest minor + previous minor (critical fixes for 90 days) | Planned LTS cadence post-`1.0.0` |

**Runtime & dependency baseline:**
- Node.js **24 LTS or newer** (required for CVE-2024-27980 `.cmd` spawn protections and native `node:sqlite`).
- Git **2.43 or newer** (recommended `>= 2.51` on Windows).

---

## 2. Reporting a Vulnerability (Responsible Disclosure)

> [!IMPORTANT]
> **Please do NOT open public GitHub issues, pull requests, or discussions for undisclosed security vulnerabilities.**

### Preferred reporting channel
1. **GitHub Private Vulnerability Reporting (Preferred):** Use the repository's **Security → Advisories → "Report a vulnerability"** form to open a private security advisory directly with the maintainers.
2. **Fallback encrypted/private contact:** If GitHub Security Advisories are unavailable, contact the maintainers privately via the security contact address listed in the repository organization profile (PGP key published alongside release checksums once v0.1.0 ships).

### What to include in a report
To help us reproduce and triage quickly, please include:
- Affected component/package (e.g., `@nexaforge/security`, `@nexaforge/sandbox`, `@nexaforge/workspace`, Studio API, CLI, specific Adapter).
- Operating system and versions (`node --version`, `git --version`, OS build — especially note Windows NTFS vs. Linux/macOS).
- Active isolation tier (`T0`/`T1` default worktree + restricted-env vs. `T2` container / `T3` OS sandbox).
- Minimal, deterministic reproduction steps or a failing test case (never test against third-party infrastructure you do not own).
- Impact assessment: what security guarantee in §4 is bypassed (e.g., `shell: false` bypass, `resolveInside` path/junction escape, Studio API auth/Origin/Host bypass, unverified `COMPLETED` state transition, secret redaction bypass).

### Coordinated disclosure & response targets

| Stage | Target SLA |
|---|---|
| Initial acknowledgement | **Within 48 hours** |
| Triage & severity classification (CVSS v3.1 / v4.0) | **Within 5 business days** |
| Fix & regression test for **Critical** (CVSS ≥ 9.0) | **Within 7 days** |
| Fix & regression test for **High** (CVSS 7.0–8.9) | **Within 14 days** |
| Fix & regression test for **Medium** (CVSS 4.0–6.9) | **Within 30 days** |
| Coordinated public advisory & CVE publication | **Upon patch release** (or mutually agreed embargo, max 90 days) |

### Safe harbor
We welcome good-faith security research conducted against your own local NexaForge installation and local test repositories. Provided you act in good faith, avoid accessing or modifying other users' data or third-party services, do not degrade public infrastructure, and give us a reasonable window to remediate before public disclosure, we will not pursue legal action or administrative complaints against your research and will credit your discovery in our security advisory (unless you prefer anonymity).

---

## 3. Architectural Warning: Git Worktrees Are NOT a Security Sandbox

> [!WARNING]
> **A Git worktree provides working-copy separation ONLY — it is NOT an operating-system or container security boundary.**
>
> In the default local mode (**`IsolationTier = 'T1_RESTRICTED_ENV'`** on top of **`'T0_WORKTREE'`**), third-party AI coding agent CLIs (`codex`, `agy`, `claude`, `gemini`, `opencode`, `cursor`, etc.) run as normal user-space subprocesses under your OS user account.
> - NexaForge **prevents** its own control plane from suffering command injection, binary hijacking, repo-hook execution, secret inheritance, or prompt-injected state transitions.
> - NexaForge **detects and blocks** out-of-scope repository edits, symlinks/NTFS junctions, and leaked secrets at **Gate 2 (`G2_FILE_SCOPE`)** and **Gate 5 (`G5_SECURITY_SCAN`)**, refusing to merge/land them or mark the task `COMPLETED`.
> - However, without an OS or container sandbox (**Tier T2/T3**), NexaForge **cannot physically prevent** an untrusted agent binary or a prompt-injected tool call inside that agent from reading/writing other files your OS user owns (such as `~/.ssh` or `%USERPROFILE%`) or opening outbound network sockets during execution.

### Isolation Tiers Summary

| `IsolationTier` | Mode | Filesystem Confinement | Network Egress Control | Process Isolation | Status |
|---|---|---|---|---|---|
| **`T1_RESTRICTED_ENV`** *(includes `T0_WORKTREE`)* | Git worktree + restricted process env | Working-copy separation + post-run `G2_FILE_SCOPE` diff/realpath verification (**detective**, not preventive on host FS) | Controlled by the underlying agent CLI (`NONE` for local Ollama; provider HTTPS for cloud CLIs) | Non-elevated user process, strict env allowlist, binary allowlist, `shell: false`, PID-validated tree kill (`taskkill /T /F` on Win32, PGID signals on POSIX) | **Default (Active)** |
| **`T2_CONTAINER`** | Container sandbox *(Roadmap)* | **Target design:** Docker/Podman bind-mounts only the task worktree at `/workspace`; read-only rootfs; host FS invisible | **Target design:** `--network none` or explicit provider-host egress allowlist | Separate PID/IPC/UTS namespaces, `--cap-drop ALL`, `no-new-privileges`, non-root UID, CPU/RAM/PIDs limits | **Planned Roadmap — Fail-Closed (`E_ADAPTER_UNSUPPORTED` in `ProcessSupervisor`, `SC-SBX-03`; `doctor` probes Docker/Podman readiness only)** |
| **`T3_OS_SANDBOX`** | OS-native sandbox *(Roadmap)* | Linux `bubblewrap`/Landlock; macOS `sandbox-exec` (deprecated upstream by Apple); Windows Sandbox / AppContainer (requires native helper) | Profile-dependent | Profile-dependent | **Planned Roadmap — Fail-Closed (`E_ADAPTER_UNSUPPORTED`, `SC-SBX-03`)** |

---

## 4. Security Guarantees vs. Non-Guarantees

### 4.1 What NexaForge Guarantees (In-Scope Vulnerabilities)
A bypass of any item below is treated as a **valid security vulnerability** in NexaForge:

1. **Deterministic Control Plane ("LLM Never Drives State"):** Prompt injection in repositories, issues, diffs, memory, or agent stdout/stderr cannot trigger a `TaskState` transition, bypass any of the 8 Verification Gates (`G1`–`G8`), forge `TESTS_PASSED` / `INDEPENDENTLY_VERIFIED` / `HUMAN_APPROVED`, or escalate `Permission` grants. Only `@nexaforge/core#transition()` mutates state, and only `SYSTEM(verifier)` (`T29`) or `HUMAN` (`T36`) can transition a task to `COMPLETED`.
2. **Command, Argument & Shim Injection Immunity (`SC-CMD`):** NexaForge never spawns subprocesses with `shell: true`, `exec()`, or string-concatenated command lines. Untrusted prompts/goals are delivered via `stdin` or contained files, never `argv`. Windows `.cmd` shims are safely unwrapped to `node <script>` (excluding workspace/cwd directories from binary lookup), and `.ps1` shims on `PATH` are never executed.
3. **Path, Symlink & NTFS Junction Confinement (`SC-PATH`, `SC-LINK`):** All NexaForge-mediated file reads, writes, artifact collections, and diff checks canonicalize paths with `fs.realpathSync.native`, validate every parent segment against symlinks and NTFS junctions, reject Windows UNC (`\\?\`, `\\server\share`), drive-relative (`C:foo`), reserved device names (`CON`, `NUL`, `COM1`, `LPT1`, `CONIN$`), alternate data streams (`file:ads`), 8.3 short names (`GIT~1`), and `.git` aliases, and perform case-insensitive containment checks on Windows/macOS.
4. **Hardened Git Execution (`SC-GIT`):** Control-plane Git invocations disable `core.fsmonitor`, repository hooks (`core.hooksPath` pointed to an empty read-only directory), `diff.external`, `textconv`, clean/smudge filters, `protocol.ext`, and inherited `GIT_*` environment variables so inspecting or diffing a malicious repository cannot execute code in the control plane.
5. **Environment Isolation & Multi-Sink Secret Redaction (`SC-ENV`, `SC-SECRET`):** Child processes receive a strict environment allowlist (never `{...process.env}`), stripping unrelated credentials (`AWS_*`, `GITHUB_TOKEN`, `NPM_TOKEN`, other providers' keys) and dangerous loader variables (`NODE_OPTIONS`, `LD_PRELOAD`, `DYLD_*`). Secrets matching the known-secret registry or high-precision token/key patterns are redacted across SQLite events, Forge Memory + FTS5, Handoff Packages, logs, Studio API/SSE responses, and exported bundles, and blocked in diffs at `G5_SECURITY_SCAN`.
6. **Skill Checksums, Capability Grants & Human Approval Gates (`SC-SKILL`):** External skills and workflows are default-deny (`SkillTrustTier = 'UNVERIFIED'` cannot run), verified against pinned per-file and `manifestSha256` SHA-256 digests (`E_CHECKSUM_MISMATCH`), constrained to scoped permissions (`fs:read`, `fs:write`, `proc:exec`, `net:outbound`, `git:write`, `env:read`), and halted at `AWAITING_APPROVAL` for network, system, or destructive actions.
7. **Local Studio API Protection (`SC-API`):** The Studio server binds exclusively to loopback (`127.0.0.1:7420`), authenticates requests via a 32-byte CSPRNG `Authorization: Bearer` token (constant-time verified via `crypto.timingSafeEqual`, or a one-time loopback `/?token=` `302` bootstrap redirect that immediately strips the query parameter and issues an `HttpOnly; SameSite=Strict` session cookie), enforces strict `Host` allowlisting against DNS rebinding and `Origin` allowlisting against cross-origin browser attacks, and sets hardened security headers (`X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and Tauri CSP `default-src 'self'`).
8. **Tamper-Evident Audit Trail & Race-Safe Leases (`SC-DB`, `SC-CONC`):** Leases use `BEGIN IMMEDIATE` transactions with monotonic `fencing_token` checks (`E_LEASE_EXPIRED`) and PID + start-time validation before tree termination. Event rows are protected by SQLite triggers and linked by a SHA-256 hash chain verifiable via `nexaforge verify --audit`.
9. **Privacy by Default (`SC-NET`):** External telemetry, analytics, and crash uploads are strictly **OFF** by default, and NexaForge Core makes zero outbound network connections of its own in default operation.

### 4.2 Explicit Non-Guarantees (Out-of-Scope by Design)
The following behaviors are architectural boundaries rather than vulnerabilities in NexaForge (unless NexaForge misrepresents them in its UI or docs):

- **Host filesystem or network access by an uncontainerized (`T0`/`T1`) agent process:** In `T0_WORKTREE` / `T1_RESTRICTED_ENV`, third-party CLI agents run under your OS user account, while built-in `T2_CONTAINER` / `T3_OS_SANDBOX` per-task execution is a planned roadmap tier that currently fails closed with `E_ADAPTER_UNSUPPORTED` (`SC-SBX-03`, never silently downgrading). When running agents against untrusted repositories today, run NexaForge inside an external Docker/Podman container, DevContainer, Windows Sandbox, or dedicated VM.
- **Data sent by a configured cloud adapter to its own model provider:** When you configure `codex`, `claude-code`, `gemini`, or `agy`, that CLI sends prompts and relevant repository context to OpenAI, Anthropic, or Google under your account. For strictly local inference with zero external egress (`networkEgress = 'NONE'`), use `ollama` on loopback with routing rule `LOCAL_ONLY`.
- **Compromised host OS, malicious root/Administrator, or compromised upstream agent binaries:** NexaForge assumes your OS kernel, Node.js installation, and the official agent CLIs you installed are not already trojaned, and refuses to run tasks when elevated (`Administrator` / `root`).
- **100% recall on arbitrary custom secret formats:** `SC-SECRET` guarantees exact redaction of registered config/env secrets plus high-precision detection of standard keys/tokens/PEMs/JWTs/`.env` assignments, but novel unlabelled plaintext passwords in prose cannot be guaranteed 100% detectable without unacceptable false positives.
- **Provider Terms-of-Service / quota circumvention:** NexaForge never rotates accounts/keys or bypasses provider rate limits; `E_QUOTA_EXHAUSTED` triggers compliant cool-down and optional handoff to another user-configured provider (`DATA_CONTRACTS.md` §6.5).

---

## 5. Safe Usage Checklist for Users & Contributors

1. **Never run NexaForge as Administrator or `root`** (`SC-PROC-03` refuses agent execution when elevated).
2. **Run inside an external container or VM for untrusted repositories** (external PRs, cloned third-party repos, security research targets) until built-in `T2_CONTAINER` runtime execution ships (`--isolation T2_CONTAINER` currently fails closed with `E_ADAPTER_UNSUPPORTED`).
3. **Keep provider CLIs in their safe permission modes:** Do not enable `--dangerously-bypass-approvals-and-sandbox` or `--dangerously-skip-permissions` unless running inside an disposable container/VM; NexaForge automatically elevates such profiles to `RiskTier >= HIGH`.
4. **Inspect `AWAITING_APPROVAL` prompts carefully:** Verify exact command vectors, outbound hosts, and file scopes before approving.
5. **Keep secrets out of tracked files:** Store credentials in OS keychains or untracked `.env` files (excluded from NexaForge context packaging by `SC-SECRET-06`).
6. **Verify audit bundles on sensitive runs:** Run `nexaforge verify --audit <bundle>` in CI or before merging high-risk autonomous changes.
