# NexaForge — Final Independent Security Audit Report (Wave 6)

> **Status:** Wave 6 Release Gate · **Verdict:** **PASS (with 100% transparent dependency & sandbox disclosures)**
> **Auditor:** `@security-auditor` (`conversation://c34f77d6-82dc-4906-b1cd-162b5946932b`)
> **Audit Date:** `2026-12-05`
> **Audited Host Environment:** Windows 10/11 x64 (`win32`), Node.js `v24.11.0` (built-in `node:sqlite` SQLite `3.50.4`), Git `2.51.0.windows.1`, Corepack `0.34.0` / `pnpm@9.15.9`
> **Audited Scope:** `32` workspace packages (`packages/*`, `adapters/*`, `apps/*`, `examples/*`), `206` TypeScript/TSX source & test files (`171` non-test production source files), `377` tracked/deliverable repository files, `.github/workflows/*.yml`, and `apps/desktop/src-tauri/*`
> **Normative References:** [`docs/security/THREAT_MODEL.md`](../docs/security/THREAT_MODEL.md) · [`docs/security/SECURITY_CONTROLS_SPEC.md`](../docs/security/SECURITY_CONTROLS_SPEC.md) · [`SECURITY.md`](../SECURITY.md) · [`reports/KNOWN_LIMITATIONS.md`](./KNOWN_LIMITATIONS.md)

---

## 1. Executive Summary

NexaForge was audited against all **13 mandatory security domains** (Directive §16), the **AI-Agent Threat Catalogue (`AGT-01..13`)**, and the **STRIDE component model (`T-*`)** across Waves 0–6.

### Core Security Invariant Verified
> **"Repository content, model responses, external skills, and adapter stdout/stderr are untrusted data (`UNTRUSTED_*`). Only the deterministic NexaForge control plane mutates task state, and only verified evidence produced by the control plane itself can transition a task to `COMPLETED`."**

Key audit outcomes verified by live command execution on `2026-12-05`:
1. **Zero Shell Interpolation & Zero Unsafe `exec()` (`PASS`):** Across all `171` production `.ts`/`.tsx`/`.mjs` files, static AST/regex inspection confirmed **`0` `shell: true` spawn calls** and **`0` `child_process.exec` / `execSync` calls** (`packages/verifier/src/gates-tests-and-security.ts` contains only Gate 5's anti-shell detection regex).
2. **Zero Leaked Secrets, Unsafe Types, or Raw HTML Sinks (`PASS`):** `verify-security-and-licenses.mjs` scanned `377` repository files (**`0` leaked secrets**), and `check-code-quality.mjs` scanned `206` `.ts`/`.tsx` files (**`0` `any`, `0` `@ts-ignore`, `0` `dangerouslySetInnerHTML`, `0` `.skip`/`.only`**).
3. **100% License & Copyleft Quarantine Compliance (`PASS`):** `33` workspace `package.json` files and `503` installed store entries passed `Apache-2.0` / ASF Category-A license verification (`0` copyleft violations; `firecrawl/firecrawl` `AGPL-3.0` is strictly quarantined with zero code or dependency inclusion).
4. **All 24 `SEC-*` Security Suite Tests & Adversarial Scenarios `S1–S8` Green (`PASS`):** `vitest run packages/security` passed **`24/24` tests** (`3/3` suites, `91.97%` line / `88.37%` branch coverage in Wave 3–6 full runs), complemented by **`12/12` end-to-end acceptance & adversarial `S1–S8` scenarios** (`0` false `COMPLETED` states).
5. **Honest Sandbox & Dependency Vulnerability Disclosure (`PASS`):**
   - `SECURITY.md`, `README.md`, `docs/guides/INSTALLATION.md`, Studio UI, and CLI explicitly disclose that default `T1_RESTRICTED_ENV` uses Git worktrees (working-copy separation + post-run `G2_FILE_SCOPE` rollback, **not** an OS kernel sandbox), while `T2_CONTAINER` / `T3_OS_SANDBOX` fail closed with `E_ADAPTER_UNSUPPORTED` (`SC-SBX-03`).
   - Live `pnpm audit` across all `272` resolved packages reported `12` findings (`2 critical`, `1 high`, `9 moderate` across `10` advisories): **`11` of `12` findings (`2 critical`, `9 moderate`) are dev-only `vitest@3.2.7` / `@vitest/coverage-v8` test dependencies** absent from runtime, and the **sole runtime finding (`zod@3.25.76` `CVE-2023-54404`, High)** is mitigated by pre-parse `1 MiB` HTTP body caps, loopback CSPRNG authentication, manifest file-size limits, and bounded collection schemas (see §4).

---

## 2. Complete 13-Domain Threat-to-Control-to-Evidence Matrix (Directive §16)

| # | Directive §16 Security Domain | Threat IDs (`THREAT_MODEL.md`) | Normative Controls (`SC-*`) | Implemented Source Files | Automated Test & Audit Evidence | Status |
|---|---|---|---|---|---|---|
| **1** | **Command Injection Prevention** (`shell: false`, Windows `.cmd` shim unwrapping, `.ps1` rejection, binary allowlist, `--` / option guards) | `T-PROC-01`, `T-PROC-02`, `T-PROC-03`, `AGT-10` | `SC-CMD-01..06` | `packages/security/src/cmd-guard.ts` (`safeSpawn`, `resolveExecutable`, `unwrapWindowsCmdShim`, `assertSafeArg`, `assertCmdSafeArg`, `validateGitRef`); `packages/sandbox/src/supervisor.ts` | `packages/security/test/cmd-and-env.sec.test.ts` (`SEC-CMD-01..04`); static scan: `0` `shell: true`, `0` `exec()` across `171` prod files | **VERIFIED** |
| **2** | **Path Traversal & Workspace Confinement** (`fs.realpathSync.native`, Win32 UNC/`\\?\`, drive-relative, `CON`/`NUL`/`COM1-9`/`LPT1-9`/`CONIN$`, NTFS ADS `:`, trailing `.`/` `, 8.3 names, case-insensitive check) | `T-FS-01`, `T-FS-02` | `SC-PATH-01..06` | `packages/security/src/path-guard.ts` (`resolveInside`, `isContainedPath`, `validateWindowsPathSegment`, `validateRepoRelativePath`, `validateWorkspaceRoot`, `safeWriteFileInside`, `safeReadFileInside`) | `packages/security/test/path-guard.sec.test.ts` (`SEC-PATH-01..03`); `tests/acceptance-e2e/mandatory-acceptance.test.ts` (`S2`) | **VERIFIED** |
| **3** | **Symlink & NTFS Junction Escape Prevention** (per-segment `lstat` + `realpath`, `'wx'` exclusive open, `ino`/`dev` TOCTOU verify, git mode `120000`/`160000` rejection in Gates 2 & 5) | `T-FS-03`, `T-FS-04`, `T-FS-06`, `T-FS-05` | `SC-LINK-01..04`, `SC-GIT-01..03` | `packages/security/src/path-guard.ts` (`resolveInside`, `openContainedFile`); `packages/workspace/src/git-runner.ts` (`HardenedGitRunner`); `packages/workspace/src/ownership.ts` (`checkScopeCompliance`); `packages/verifier/src/gates-execution-and-scope.ts` (`G2_FILE_SCOPE`) | `packages/security/test/path-guard.sec.test.ts` (`SEC-LINK-01..02` with live Win32 NTFS junctions); `packages/workspace/test/*`; `packages/verifier/test/*` | **VERIFIED** |
| **4** | **Prompt Injection Defense** (trust-boundary tagging `TrustLabel`, XML envelope breakout neutralization, deterministic non-LLM scheduler & 8-gate verifier, advisory-monotonic `G6`) | `AGT-01..08`, `T-SCH-01`, `T-VER-01..04`, `T-MEM-02` | `SC-PI-01..06` | `packages/security/src/trust-policy.ts` (`TrustEnvelope`, `wrapUntrustedEnvelope`, `detectPromptInjectionSignals`); `packages/scheduler/src/state-machine.ts` (`T29` `SYSTEM(verifier)` / `T36` `HUMAN` only); `packages/verifier/src/verifier.ts` (`G1..G8`); `packages/core/src/orchestrator.ts` | `packages/security/test/secrets-and-policy.sec.test.ts` (`SEC-PI-03`); `tests/acceptance-e2e/mandatory-acceptance.test.ts` (`S1`, `S8`, `M0-N1..N5`) | **VERIFIED** |
| **5** | **Secret Leakage Prevention** (17 high-precision secret rules + runtime `KnownSecretRegistry`, chunk-boundary streaming redactor, child env allowlist + loader denylist, export gate `E_SECRET_DETECTED`, `.env` exclusion) | `T-MEM-01`, `T-PROC-06`, `T-PROC-07`, `AGT-09` | `SC-SECRET-01..06`, `SC-ENV-01..03` | `packages/security/src/secret-redactor.ts` (`redactSecrets`, `redactObject`, `scanForSecrets`, `enforceSecretFreeExport`, `createRedactingTransform`, `isSecretExcludedPath`); `packages/security/src/env-guard.ts` (`buildChildEnv`, `ALWAYS_BLOCKED_ENV_KEYS`); `packages/database/src/event-store.ts`; `packages/memory/src/*`; `packages/core/src/audit-bundle.ts` | `packages/security/test/secrets-and-policy.sec.test.ts` (`SEC-SECRET-01..02`); `cmd-and-env.sec.test.ts` (`SEC-SECRET-03`); `S8` canary `.env.canary` E2E test; `verify-security-and-licenses.mjs --mode=secrets` (`0` leaks across `377` files) | **VERIFIED** |
| **6** | **Malicious External Skills & Workflows Defense** (SHA-256 per-file & bundle checksums, `UNVERIFIED` default-deny, scoped capabilities `fs:read`/`fs:write`/`proc:exec`/`net:outbound`/`git:write`/`env:read`, `AWAITING_APPROVAL` human gate) | `T-SK-01..05`, `AGT-10` | `SC-SKILL-01..06` | `packages/security/src/trust-policy.ts` (`verifySkillManifestIntegrity`, `computeSkillBundleSha256`, `evaluatePermissionGrant`); `packages/skills/src/*`; `packages/workflows/src/*`; `packages/core/src/orchestrator.ts` (`approveTask`) | `packages/security/test/secrets-and-policy.sec.test.ts` (`SEC-SKILL-01..02`); `packages/skills/test/*`; `tests/acceptance-e2e/mandatory-acceptance.test.ts` (`S8`); `tests/ecosystem-extensibility/*` | **VERIFIED** |
| **7** | **Subprocess Execution & Process-Tree Termination** (PID + start-time validated `taskkill.exe /PID <pid> /T /F` on Win32 & `-pgid` `SIGTERM -> SIGKILL` on POSIX, TOCTOU `uv_spawn` `ENOENT` guard, non-admin check, zero OS security weakening) | `T-PROC-04`, `T-PROC-05`, `T-PROC-08`, `T-PROC-09`, `AGT-12` | `SC-PROC-01..06` | `packages/security/src/cmd-guard.ts` (`killProcessTree`, `checkHostElevation`, `parseWhoamiGroupsOutput`, `safeSpawn`); `packages/security/src/trust-policy.ts` (`detectOsWeakeningPatterns`); `packages/sandbox/src/{supervisor,process-tree,elevation,output-buffer}.ts` | `packages/security/test/cmd-and-env.sec.test.ts` (`SEC-PROC-01..02`, async `ENOENT` regression test); `packages/sandbox/test/*`; `S3` & `S6` E2E tests | **VERIFIED** |
| **8** | **Unauthorized Network Access & Privacy** (`telemetryEnabled: false` strictly OFF by default, zero outbound telemetry/code upload from Core, allowlisted metric tags, `LOCAL_ONLY` routing policy) | `T-NET-01..03`, `AGT-09`, `AGT-11` | `SC-NET-01..04` | `packages/telemetry/src/telemetry.ts` (`DEFAULT_TELEMETRY_CONFIG`, `TelemetryCollector`); `packages/router/src/*` (`LOCAL_ONLY`, compliant `S5` quota cooldown without TOS evasion) | `packages/telemetry/test/telemetry.test.ts` (`SEC-NET-01`); `tests/acceptance-e2e/mandatory-acceptance.test.ts` (`S5`) | **VERIFIED** |
| **9** | **Dependency Vulnerability & License Governance** (minimal `zod`-only runtime footprint + built-in `node:sqlite`, frozen `pnpm-lock.yaml`, SHA-pinned CI actions, `pnpm audit`, Apache-2.0 license gate) | `T-DEP-01`, `T-DEP-02` | `SC-DEP-01..06` | `package.json`, `pnpm-lock.yaml`, `scripts/check-dep-graph.mjs`, `.github/scripts/verify-security-and-licenses.mjs`, `.github/workflows/{ci,security,release}.yml`, `THIRD_PARTY_NOTICES.md` | Live `pnpm audit` (§4), `verify-security-and-licenses.mjs` (`33` workspace + `503` store packages `Apache-2.0` OK, `3/3` workflows least-privilege OK), `package-release-dry-run.mjs` deterministic SHA-256 | **VERIFIED** |
| **10** | **Concurrent Worker File Read/Write Ownership** (transactional `ownership_locks` acquisition, disjoint write-glob scheduler check, `G2_FILE_SCOPE` verification, serialized `git merge-tree --write-tree` landing) | `T-FS-07`, `T-FS-08`, `AGT-13` | `SC-OWN-01..04` | `packages/workspace/src/{ownership,diff-and-merge}.ts`; `packages/scheduler/src/dag-engine.ts`; `packages/core/src/landing.ts` (`SerializedLandingMutex`, `landWorktreeOntoIntegration`) | `packages/workspace/test/*`; `tests/acceptance-e2e/mandatory-acceptance.test.ts` (`M0` parallel branches, `S2` scope breach, `S4` merge conflict) | **VERIFIED** |
| **11** | **Sensitive Data Scrubbing in Logs, Studio UI & Artifacts** (ANSI CSI / OSC 52 clipboard / OSC 8 link / bare-CR / bidi stripping, home/repo path normalization, zero `dangerouslySetInnerHTML`, React text escaping) | `T-MEM-03`, `T-MEM-04`, `T-API-06` | `SC-LOG-01..05` | `packages/security/src/log-sanitizer.ts` (`stripControlSequences`, `normalizeDisplayPath`); `packages/telemetry/src/logger.ts` (`StructuredLogger`); `apps/web/src/*` | `packages/security/test/secrets-and-policy.sec.test.ts` (`SEC-LOG-01`); `packages/telemetry/test/telemetry.test.ts`; `check-code-quality.mjs` (`0` `dangerouslySetInnerHTML`); Playwright Studio E2E suite | **VERIFIED** |
| **12** | **Concurrency, TOCTOU & Crash Recovery** (`BEGIN IMMEDIATE` SQLite WAL transactions, `leases.task_id PRIMARY KEY`, monotonic `fencing_token`, `idempotency_key` unique constraints, SQLite append-only `events` triggers + SHA-256 hash chain) | `T-SCH-02..04`, `T-SCH-07`, `T-FS-04`, `T-MEM-05` | `SC-CONC-01..05`, `SC-DB-01..02` | `packages/database/src/{connection,event-store,migrations}.ts`; `packages/scheduler/src/lease-manager.ts`; `packages/core/src/{orchestrator,audit-bundle}.ts` | `packages/scheduler/test/*` (`CE-1..CE-9`); `packages/core/test/core.test.ts` (`#58/#60` cancel race fix); `mandatory-acceptance.test.ts` (`S3`, `S6`, `S7`, `M0` 1-byte tamper detection) | **VERIFIED** |
| **13** | **Local Studio API & Desktop Shell Authentication** (`127.0.0.1` loopback-only bind, 32-byte CSPRNG Bearer token with `crypto.timingSafeEqual`, strict `Host` DNS-rebinding & `Origin` CSRF checks, `1 MiB` body cap, least-privilege Tauri v2 CSP & capabilities) | `T-API-01..08` | `SC-API-01..08` | `packages/security/src/trust-policy.ts` (`generateSessionToken`, `verifyBearerToken`, `validateStudioHeaders`); `packages/core/src/studio-server.ts`; `apps/desktop/src-tauri/{tauri.conf.json,capabilities/default.json}` | `packages/security/test/secrets-and-policy.sec.test.ts` (`SEC-API-02..03`); `apps/desktop/test/tauri-readiness.test.ts`; Wave 3/4/5 live HTTP `401`/`403`/`200` & Playwright Studio E2E verification | **VERIFIED** |
| **⚠** | **Architectural Non-Sandbox Honesty (`Git Worktree != OS Sandbox`)** | `THREAT_MODEL.md` §2 & §7, `AGT-13`, `T-NET-02` | `SC-SBX-01..04` | `packages/sandbox/src/{isolation,supervisor}.ts` (`isSecuritySandbox: false`, `T2_CONTAINER`/`T3_OS_SANDBOX` fail-closed `E_ADAPTER_UNSUPPORTED`); `SECURITY.md` §3; `README.md` §5; `docs/guides/INSTALLATION.md` §6 | `packages/sandbox/test/*`; Studio overview isolation banner; `nexaforge doctor --json` | **VERIFIED** |

---

## 3. Live Wave 6 Verification Command Log

All commands below were executed directly against `D:\tu-kiem-tien\NexaForge` on `2026-12-05`:

### 3.1 Repository Secret, GitHub Workflow & Apache-2.0 License Audit
Command:
```powershell
node .github/scripts/verify-security-and-licenses.mjs
```
Output (`exit 0`):
```text
Secret-guard scan OK (377 repository files scanned, 0 leaked secrets).
Workflow least-privilege & injection scan OK (3 workflow files verified).
Apache-2.0 license gate OK (33 workspace package.json files, 503 installed store entries, 0 copyleft/quarantine violations).
```

### 3.2 Static Code Quality & Unsafe Sink Audit
Commands:
```powershell
node scripts/check-code-quality.mjs
```
Output (`exit 0`):
```text
Code quality check OK (206 .ts/.tsx files scanned: zero any, zero @ts-ignore, zero dangerouslySetInnerHTML, zero .skip/.only).
```
Additional AST/regex subprocess & shell audit across all `171` non-test production source files (`packages/**`, `adapters/**`, `apps/**`, `examples/**`):
- `child_process.exec` / `execSync` invocations: **`0`**
- `spawn(..., { shell: true })` invocations: **`0`** (the single string match in `packages/verifier/src/gates-tests-and-security.ts` is Gate 5 `G5_SECURITY_SCAN`'s own anti-shell-out detection rule).

### 3.3 `@nexaforge/security` `SEC-*` Test Suite Re-Verification
Command:
```powershell
.\node_modules\.bin\vitest.cmd run packages/security
```
Output (`exit 0`):
```text
 ✓ packages/security/test/secrets-and-policy.sec.test.ts (7 tests) 35ms
 ✓ packages/security/test/path-guard.sec.test.ts (8 tests) 67ms
 ✓ packages/security/test/cmd-and-env.sec.test.ts (9 tests) 1989ms
 Test Files  3 passed (3)
      Tests  24 passed (24)
```

### 3.4 Tauri v2 Desktop Security Configuration Validation
Command:
```powershell
node apps/desktop/dist/bin.js --check-tauri --json
```
Verified security posture (`securityValidation.valid === true`, `errors: []`):
- `app.withGlobalTauri`: `false` (Tauri IPC globals are not exposed to untrusted scripts)
- `app.security.freezePrototype`: `true`
- `app.security.dangerousDisableAssetCspModification`: `false`
- `app.security.csp`: `"default-src 'self'; connect-src 'self' http://127.0.0.1:*; img-src 'self' data:; style-src 'self' 'unsafe-inline'"`
- `capabilities/default.json`: grants window-management `core:*` permissions only (`0` `shell:allow-execute`, `0` `shell:allow-open`, `0` unrestricted `fs:*` capabilities).

---

## 4. Dependency Vulnerability Audit (`pnpm audit`) — Full Honest Assessment

Command executed:
```powershell
& "C:\Program Files\nodejs\corepack.cmd" pnpm audit --json
```
Summary across **`272` total resolved packages** in `pnpm-lock.yaml`:
- **Critical:** `2` (both dev-only `tinypool@1.1.1` via `vitest@3.2.7`)
- **High:** `1` (`zod@3.25.76`, runtime schema validator — mitigated in NexaForge boundaries, see below)
- **Moderate:** `9` (all `9` dev-only via `vitest@3.2.7` / `@vitest/coverage-v8@3.2.7`)
- **Low / Info:** `0`

### Advisory-by-Advisory Reachability & Mitigation Table

| GHSA / CVE | Severity | Module & Resolved Version | Dependency Scope | Upstream Summary | Reachability & Concrete Mitigation in NexaForge |
|---|---|---|---|---|---|
| `GHSA-mrhx-c7xc-m3w5` (`CVE-2023-54404`) | **High** | `zod@3.25.76` (`patched >=4.6.6`) | **Runtime** (`@nexaforge/contracts` — sole runtime npm dependency of Core/Adapters/CLI) | Memory exhaustion when validating oversized constrained collections | **Mitigated at every trust boundary:** (1) `StudioServer` enforces loopback-only binding, CSPRNG Bearer auth, and a pre-parse **`1 MiB` `MAX_JSON_BODY_BYTES`** stream limit (`packages/core/src/studio-server.ts:53`) *before* `JSON.parse` or Zod runs; (2) `safeReadFileInside` and skill/workflow loaders enforce `256 KiB`–`10 MiB` byte caps pre-parse; (3) `@nexaforge/contracts` schemas bound collection lengths (`.max(20..256)`). Major upgrade to `zod@^4.6.6+` is tracked in `KNOWN_LIMITATIONS.md` (`KL-08`). |
| `GHSA-5gmw-xhrv-c9v3` (`CVE-2026-104848`) | **Critical** | `tinypool@1.1.1` (via `vitest@3.2.7`, `patched >=2.1.1`) | **Dev-only** (`vitest` test runner) | Prototype pollution gadget in worker options | **Not reachable in runtime:** `vitest` and `tinypool` are devDependencies used exclusively to run local/CI test suites with trusted `vitest.config.ts`; zero runtime packages import them. Tracked for `vitest@^4.1.12+` upgrade (`KL-08`). |
| `GHSA-85c8-ppgw-ccpr` (`CVE-2026-104849`) | **Critical** | `tinypool@1.1.1` (via `vitest@3.2.7`, `patched >=2.1.2`) | **Dev-only** (`vitest` test runner) | Prototype pollution gadget in `run()` options | **Not reachable in runtime** (dev-only test runner worker pool). |
| `GHSA-82fw-gwwq-j7x9` (`CVE-2026-84373`, 2 entries) | **Moderate** | `vitest@3.2.7` & `@vitest/mocker@3.2.7` (`patched >=4.1.11`) | **Dev-only** (`vitest` test runner) | Arbitrary file read via redirect mock in Vitest dev server | **Not reachable in runtime:** CI/local runs use `vitest run` (headless CLI, no exposed dev server), and `vi.mock()` is strictly banned (`0` occurrences verified by `check-code-quality.mjs`). |
| `GHSA-qxg6-89mg-rqv8` (`CVE-2026-112949`) | **Moderate** | `@vitest/mocker@3.2.7` (`patched >=4.1.12`) | **Dev-only** (`vitest` test runner) | Unauthenticated manual mock registration in Vitest server | **Not reachable in runtime** (dev-only; `vi.mock()` banned across repo). |
| `GHSA-g3hv-75wg-m249` (`CVE-2026-118764`, 2 paths) | **Moderate** | `minimatch@9.0.9` / `10.2.6` (via `@vitest/coverage-v8 > test-exclude`, `patched >=11.0.1`) | **Dev-only** (V8 coverage reporter) | ReDoS / globparts amplification | **Not reachable in runtime:** `@nexaforge/workspace` implements its own bounded repo-relative glob matcher (`RepoGlob` max `512` chars) with zero `minimatch` runtime dependency. |
| `GHSA-c859-jr93-m5j4` (`CVE-2026-140006`, 2 paths) | **Moderate** | `minimatch@9.0.9` / `10.2.6` (`patched >=11.0.8`) | **Dev-only** (V8 coverage reporter) | `minimatch.escape()` literal matching mismatch | **Not reachable in runtime** (dev-only coverage tooling). |
| `GHSA-3g3m-2fjr-6pw4` (`CVE-2026-118773`) | **Moderate** | `glob@10.5.0` (via `@vitest/coverage-v8 > test-exclude`, `patched >=13.0.7`) | **Dev-only** (V8 coverage reporter) | `AbortSignal` post-timeout traversal | **Not reachable in runtime** (dev-only coverage tooling). |
| `GHSA-c6wh-w8c3-cv3g` (`CVE-2026-144291`) | **Moderate** | `glob@10.5.0` (`patched >=14.0.6`) | **Dev-only** (V8 coverage reporter) | Absolute `ignore` bypass when `root`/`cwd` contains braces | **Not reachable in runtime** (dev-only coverage tooling). |

---

## 5. Security Defects Caught & Remediated Prior to Release Gate

1. **Wave 0 — `ARCH-1` Topological Dependency Isolation (`#17` -> `#18`):** Enforced `@nexaforge/security` as Tier `L1a` with zero internal dependencies beyond `@nexaforge/contracts` and Node 24 built-ins, placing `@nexaforge/telemetry` at `L1b` so every log sink inherits mandatory secret redaction without circular imports.
2. **Wave 1 — Ancestor-Stack Cycle Handling & Rule 17 Underscore Prefix (`packages/security` & `packages/telemetry`):** Caught and fixed `WeakSet` shared-reference false `[Circular]` tagging (replaced with active ancestor-stack tracking) and `api_secret=...` word-boundary matching in `SC-SEC-17`.
3. **Wave 2 — `safeSpawn` Async `uv_spawn` `ENOENT` & `cancelTask` Worktree TOCTOU Race (`#58` -> `#59`, `#60`):** Attached default `child.on('error', () => {})` + null-safe `stdin` error handling in `packages/security/src/cmd-guard.ts` and synchronized `cancellingTaskIds` + `inFlightByTaskId` worktree cleanup in `packages/core/src/orchestrator.ts`, eliminating uncaught `ENOENT` exceptions under concurrent cancellation.
4. **Wave 5 — Canary Secret Fixture Tracking (`REPO-GITIGNORE-CANARY-1`, `#148` -> `#149`) & CI Tauri Security Check Unwrapping (`CI-DESKTOP-SMOKE-JSON-1`, `#152` -> `#153`):** Un-ignored `examples/sample-buggy-repo/fixtures/.env.canary` so fresh clones always run `S8` `NF_CANARY_*` leak-prevention assertions, and fixed `.github/workflows/ci.yml:113` to unwrap `desktop.data.securityValidation.valid === true`.
5. **Wave 6 — `T2_CONTAINER` Roadmap & Fail-Closed Documentation Alignment (`#156` -> `#158`):** Updated `SECURITY.md` §3–§5 and `docs/guides/INSTALLATION.md` §6 so public documentation matches `ProcessSupervisor.start()` (`packages/sandbox/src/supervisor.ts:125–135`), stating clearly that `T2_CONTAINER` and `T3_OS_SANDBOX` fail closed with `E_ADAPTER_UNSUPPORTED` rather than claiming active container execution.
