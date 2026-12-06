# NexaForge — Unified Test & Coverage Report (Wave 6 Release Gate)

- **Project:** NexaForge (`Apache-2.0`)
- **Test Runner & Coverage Engine:** `vitest@3.2.7` + `@vitest/coverage-v8` (`maxWorkers: 4`, `testTimeout: 120_000`, `allowOnly: false`, `root: fs.realpathSync(rootDir)`)
- **Host Environment:** Windows 11 (`win32/x64`), Node.js `v24.11.0`, SQLite `3.50.4` (`node:sqlite` WAL + `FTS5`), Git `2.51.0.windows.1`, Headless Google Chrome (`1440x900` Playwright E2E)
- **Zero-Mock Discipline:** **`0` `vi.mock()`**, **`0` `.skip`/`.only`/`.todo`**, **`0` `any`**, **`0` `@ts-ignore`** across all `42` test files (`290` tests). Every integration, CLI, Studio, extensibility, and acceptance test executes against real file-backed `node:sqlite` WAL databases, real Git worktrees, real child subprocesses (`shell: false`), and real loopback HTTP/SSE sockets.

---

## 1. Wave 6 Full-Workspace Test Execution Summary

Command executed across the entire monorepo (`packages/*`, `adapters/*`, `apps/*`, `tests/*`):
```powershell
Set-Location 'D:\tu-kiem-tien\NexaForge'
$env:COREPACK_ENABLE_DOWNLOAD_PROMPT = "0"
& "C:\Program Files\nodejs\corepack.cmd" pnpm test:coverage
```

- **Exit Code:** `0` (`FULL_TEST_COVERAGE_EXIT=0`)
- **Test Files:** **`42 passed (42)`** (`0` failed, `0` skipped)
- **Total Tests:** **`290 passed (290)`** (`0` failed, `0` skipped)
- **Aggregate Monorepo V8 Coverage (`coverage/coverage-summary.json`):**
  - **Lines / Statements:** **`91.30%`** (`41,025 / 44,930`)
  - **Branches:** **`84.58%`** (`9,500 / 11,231`)
  - **Functions:** **`88.27%`** (`1,137 / 1,288`)

---

## 2. Per-Package V8 Coverage Table (`29/29` Instrumented Packages & Apps)

**All `18/18` packages under `packages/*` exceed `>= 85%` on BOTH Lines AND Branches**, satisfying `docs/testing/TEST_STRATEGY.md` §3 with wide margin:

| Workspace Path | Package | Gate Threshold (`TEST_STRATEGY.md` §3) | % Lines (`Covered/Total`) | % Branches (`Covered/Total`) | % Functions (`Covered/Total`) | Verdict |
|---|---|---|---:|---:|---:|---|
| `packages/contracts` | `@nexaforge/contracts` | Core Critical (`>=85%` L & B) | **99.95%** (`1920/1921`) | **96.12%** (`124/129`) | **100.00%** (`32/32`) | **PASS** |
| `packages/registry` | `@nexaforge/registry` | Supporting (`>=70%` L; achieved `>=85%` L & B) | **99.42%** (`855/860`) | **94.80%** (`255/269`) | **100.00%** (`24/24`) | **PASS** |
| `packages/event-bus` | `@nexaforge/event-bus` | Supporting (`>=70%` L; achieved `>=85%` L & B) | **99.34%** (`150/151`) | **97.30%** (`36/37`) | **100.00%** (`14/14`) | **PASS** |
| `packages/benchmark` | `@nexaforge/benchmark` | Critical (`>=85%` L & B) | **98.90%** (`1082/1094`) | **87.00%** (`261/300`) | **100.00%** (`33/33`) | **PASS** |
| `packages/database` | `@nexaforge/database` | Supporting (`>=70%` L; achieved `>=85%` L & B) | **98.76%** (`1353/1370`) | **89.90%** (`365/406`) | **100.00%** (`93/93`) | **PASS** |
| `packages/router` | `@nexaforge/router` | Core Critical (`>=85%` L & B) | **98.11%** (`1142/1164`) | **90.82%** (`356/392`) | **100.00%** (`24/24`) | **PASS** |
| `packages/telemetry` | `@nexaforge/telemetry` | Supporting (`>=70%` L; achieved `>=85%` L & B) | **98.06%** (`303/309`) | **86.73%** (`85/98`) | **100.00%** (`36/36`) | **PASS** |
| `packages/budget` | `@nexaforge/budget` | Core Critical (`>=85%` L & B) | **96.95%** (`1527/1575`) | **90.50%** (`400/442`) | **100.00%** (`31/31`) | **PASS** |
| `packages/memory` | `@nexaforge/memory` | Core Critical (`>=85%` L & B) | **96.40%** (`1715/1779`) | **90.24%** (`416/461`) | **100.00%** (`52/52`) | **PASS** |
| `packages/workspace` | `@nexaforge/workspace` | Core Critical (`>=85%` L & B) | **95.77%** (`1904/1988`) | **90.34%** (`608/673`) | **100.00%** (`59/59`) | **PASS** |
| `packages/sdk` | `@nexaforge/sdk` | Supporting (`>=70%` L; achieved `>=85%` L & B) | **95.51%** (`765/801`) | **86.17%** (`162/188`) | **100.00%** (`44/44`) | **PASS** |
| `packages/sandbox` | `@nexaforge/sandbox` | Supporting (`>=70%` L; achieved `>=85%` L & B) | **95.22%** (`876/920`) | **89.61%** (`276/308`) | **97.62%** (`41/42`) | **PASS** |
| `packages/verifier` | `@nexaforge/verifier` | Core Critical (`>=85%` L & B) | **95.17%** (`2306/2423`) | **88.55%** (`495/559`) | **100.00%** (`39/39`) | **PASS** |
| `packages/workflows` | `@nexaforge/workflows` | Critical (`>=85%` L & B) | **93.94%** (`899/957`) | **89.94%** (`295/328`) | **100.00%** (`32/32`) | **PASS** |
| `packages/scheduler` | `@nexaforge/scheduler` | Core Critical (`>=85%` L & B) | **93.13%** (`2169/2329`) | **86.06%** (`500/581`) | **100.00%** (`36/36`) | **PASS** |
| `packages/security` | `@nexaforge/security` | Core Critical (`>=85%` L & B) | **92.51%** (`2074/2242`) | **88.51%** (`670/757`) | **100.00%** (`71/71`) | **PASS** |
| `packages/skills` | `@nexaforge/skills` | Critical (`>=85%` L & B) | **91.28%** (`1445/1583`) | **86.79%** (`335/386`) | **100.00%** (`33/33`) | **PASS** |
| `packages/core` | `@nexaforge/core` | Core Critical (`>=85%` L & B) | **90.60%** (`4743/5235`) | **87.04%** (`1148/1319`) | **98.85%** (`86/87`) | **PASS** |
| `adapters/antigravity` | `@nexaforge/adapter-antigravity` | Adapter (`>=70%` L) | **96.45%** (`543/563`) | **78.57%** (`110/140`) | **100.00%** (`20/20`) | **PASS** |
| `adapters/mock` | `@nexaforge/adapter-mock` | Adapter (`>=70%` L) | **95.82%** (`802/837`) | **89.94%** (`161/179`) | **100.00%** (`22/22`) | **PASS** |
| `adapters/gemini` | `@nexaforge/adapter-gemini` | Adapter (`>=70%` L) | **95.27%** (`423/444`) | **70.00%** (`77/110`) | **100.00%** (`18/18`) | **PASS** |
| `adapters/opencode` | `@nexaforge/adapter-opencode` | Adapter (`>=70%` L) | **94.83%** (`385/406`) | **70.59%** (`72/102`) | **100.00%** (`18/18`) | **PASS** |
| `adapters/cursor` | `@nexaforge/adapter-cursor` | Adapter (`>=70%` L) | **94.52%** (`362/383`) | **65.12%** (`56/86`) | **100.00%** (`19/19`) | **PASS** |
| `adapters/claude-code` | `@nexaforge/adapter-claude-code` | Adapter (`>=70%` L) | **92.67%** (`455/491`) | **71.43%** (`80/112`) | **100.00%** (`20/20`) | **PASS** |
| `adapters/codex` | `@nexaforge/adapter-codex` | Adapter (`>=70%` L) | **92.11%** (`537/583`) | **81.12%** (`116/143`) | **76.67%** (`23/30`) | **PASS** |
| `adapters/ollama` | `@nexaforge/adapter-ollama` | Adapter (`>=70%` L) | **91.77%** (`591/644`) | **78.57%** (`121/154`) | **95.24%** (`20/21`) | **PASS** |
| `apps/desktop` | `@nexaforge/desktop` | App (`>=85%` L) | **89.24%** (`1452/1627`) | **78.79%** (`286/363`) | **91.11%** (`41/45`) | **PASS** |
| `apps/cli` | `@nexaforge/cli` | App (`>=85%` L) | **86.80%** (`3346/3855`) | **73.31%** (`758/1034`) | **89.13%** (`41/46`) | **PASS** |
| `apps/web` | `@nexaforge/web` | Web UI (`>=75%` L + Live Browser E2E) | **76.63%** (`4901/6396`) | **74.55%** (`876/1175`) | **46.56%** (`115/247`) | **PASS** |

---

## 3. All 9 Mandatory Test Categories Verified (`TEST_STRATEGY.md` §2)

1. **Unit & Contract Tests:** Zod schemas, ULIDs, canonical JSON SHA-256 hashing, 40 state-machine transitions (`T01..T40`), Wilson-95 benchmark confidence bounds, and the 10-method `defineAdapterConformanceSuite` across all 8 built-in adapters + `ExternalPluginAdapter` (`9/9` adapters conformant).
2. **Integration Tests (Real SQLite WAL + Real Git Worktrees + Real Subprocesses):** `packages/database`, `packages/workspace`, `packages/sandbox`, `packages/verifier`, `packages/core`, `packages/memory` (`FTS5`), `packages/budget`, `packages/skills`, and `packages/workflows`.
3. **Security Suite (`SEC-*`):** `24/24` tests in `packages/security/test/*` covering Win32 path/UNC/ADS/reserved-device/junction confinement, `.cmd` unwrapping, child env stripping, 17-rule secret redaction, ANSI/OSC stripping, `TrustEnvelope`, and Studio `Host`/`Origin`/Bearer guards.
4. **Concurrency & Lease Contention (`CE-1..CE-9`):** Cycle rejection (`CE-1`), orphan crash recovery (`CE-2`), `BEGIN IMMEDIATE` lease contention (`CE-3` + `4` OS `worker_threads` benchmark in `scripts/run-perf-benchmarks.mjs`), process-tree timeout kill (`CE-4`), `idempotency_key` retry dedup (`CE-5`), active cancellation (`CE-6`), full process restart (`CE-7`), partial failure rollback (`CE-8`), and hash-chained event replay (`CE-9`).
5. **CLI Subprocess & Exit-Code Suite:** `apps/cli/test/{cli,cli-wave3}.test.ts` + standalone `node apps/cli/dist/bin.js` E2E across all 18 canonical commands and exit codes (`0`, `1`, `2`, `3`, `4`, `5`, `130`).
6. **Live Headless Browser UI Suite (`tests/studio-e2e/studio.e2e.test.ts`):** Playwright + real Google Chrome (`1440x900`) against live `StudioServer` (`127.0.0.1`), rendering all 14 views in Light & Dark themes, exercising `Ctrl+K`, `FTS5` memory search, agent toggle, live `web-development` 6-task DAG + Quick-Run (`7 of 8 tasks at L3/L4`) + `Approve` (`HUMAN_APPROVED`), with **`0` console errors, `0` page errors, and `0` HTTP 5xx responses**.
7. **Open Ecosystem Extensibility Suite (`tests/ecosystem-extensibility/extensibility.test.ts` — `7/7` Passed):** External adapter + SHA-256 external skill + 4-node parallel+review custom workflow executing to `COMPLETED` / `INDEPENDENTLY_VERIFIED` (`allowMock: false`) with **zero modifications to `@nexaforge/core`**.
8. **End-to-End 6-Part Mission `M0`, `M0-N1..N5` & Adversarial `S1–S8` (`tests/acceptance-e2e/mandatory-acceptance.test.ts` — `12/12` Passed):** Verified against zero-dep `examples/sample-buggy-repo` (`15` pass / `1` fail baseline -> `20/20` post-mission pass + hidden property oracle + `verifyAuditBundle`), proving **`0` false `COMPLETED` outcomes** across lying agents (`S1`), out-of-scope edits (`S2`), crashes (`S3`), Git conflicts (`S4`), quota exhaustion (`S5`), cancellation (`S6`), SQLite WAL mid-run restart (`S7`), and ungranted permissions / prompt injection (`S8`).
