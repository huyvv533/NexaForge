# ADR-001: Layered pnpm Monorepo & Native `node:sqlite` (`DatabaseSync`) Persistence

- **Status:** Accepted (Wave 0)
- **Date:** 2026-12-04
- **Owner:** `@architect`
- **Relates to:** [ARCHITECTURE.md](../ARCHITECTURE.md), [DATA_CONTRACTS.md](../DATA_CONTRACTS.md) §17–18

---

## 1. Context & Host Reality

NexaForge requires:
1. A modular TypeScript architecture spanning 24+ focused packages (`contracts`, `database`, `event-bus`, `security`, `telemetry`, `workspace`, `sandbox`, `memory`, `budget`, `benchmark`, `skills`, `workflows`, `registry`, `router`, `verifier`, `scheduler`, `sdk`, `adapters/*`, `core`, and `apps/{cli,web,desktop}`) with **zero circular dependencies**.
2. ACID local transactional state supporting race-safe task leases (`BEGIN IMMEDIATE`), append-only SHA-256 hash-chained event logs, crash checkpoints, and full-text search (**FTS5**) for `Forge Memory`.
3. **Zero native C++ build friction on Windows:** On developer Windows hosts (including our verified target machine running Windows + PowerShell `5.1` + Node.js `v24.11.0`, without Visual Studio C++ Build Tools or Rust `cargo`), classic native addons such as `better-sqlite3` or `sqlite3` frequently fail during `node-gyp` compilation when prebuilt binaries miss a Node ABI version.
4. **Corepack / pnpm host nuance:** Host verification (`TECHNOLOGY_RESEARCH.md`) confirmed Corepack `0.34.0` is installed at `C:\Program Files\nodejs\corepack.cmd`, and `.ps1` shims are blocked by PowerShell `ExecutionPolicy`, so invocations use `.cmd` / `.exe` and root `package.json` MUST pin a verified stable `packageManager` (`pnpm@9.15.9` / `pnpm@10.x`) rather than relying on unpinned global caches.

---

## 2. Decision

1. **Layered pnpm Workspace + TypeScript Project References (`tsc -b`):**
   - Organize all code under strict topological tiers `L0 -> L1 -> L2 -> L3 -> L4 -> L5` (`ARCHITECTURE.md` §3.2).
   - Enforce `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`, `noImplicitOverride: true`, and zero `any` across every package.
   - Enforce acyclicity via a deterministic CI check (`scripts/check-dep-graph.mjs`) verifying `tier(importer) > tier(imported)`.

2. **Node.js `>=24.0.0` Built-in `node:sqlite` (`DatabaseSync`) as Primary Persistence Engine:**
   - Standardize on Node 24's built-in `node:sqlite` module (`DatabaseSync`), which we live-probed on the target Windows host (`2026-12-04`) and confirmed bundles **SQLite `3.50.4`** with:
     - `PRAGMA journal_mode = WAL` and `PRAGMA busy_timeout = 5000`
     - `STRICT` table enforcement
     - `BEGIN IMMEDIATE` writer serialization for atomic lease claims
     - `BEFORE UPDATE` / `BEFORE DELETE` `RAISE(ABORT, ...)` triggers for immutable `events`
     - Native **FTS5** (`unicode61 remove_diacritics 2` + `bm25()`) for `Forge Memory`
     - JSON functions (`json_extract`)

3. **Thin Encapsulation Inside `@nexaforge/database`:**
   - Because Node 24 emits an `ExperimentalWarning` on first import of `node:sqlite`, **only `@nexaforge/database` may import `node:sqlite`**. All higher layers interact through typed repository interfaces in `@nexaforge/database`.
   - CLI entrypoints suppress noisy experimental stderr chatter on `--json` stdout streams (Node emits warnings to `stderr`, preserving clean JSON on `stdout`) and pin migrations + checksum verification (`DATA_CONTRACTS.md` §18) so any future upstream `node:sqlite` API refinement is absorbed in a single ~300-line adapter file.

---

## 3. Alternatives Considered

| Alternative | Why Rejected |
|---|---|
| `better-sqlite3` | Requires native C++ addon / prebuild matching exact Node 24 ABI; breaks offline/corporate Windows setups when `node-gyp` triggers without MSVC Build Tools. |
| `sql.js` (WASM SQLite) | Loads entire database into V8 heap without OS-level multi-process WAL file locking; unsafe when `nexaforge cancel` or `nexaforge status` runs concurrently with a foreground `nexaforge run` or `dashboard` server. |
| JSON flat files | Cannot guarantee atomic multi-table `tasks + leases + events` transitions or multi-process crash safety under `SIGKILL` / power loss. |
| PostgreSQL / Docker DB | Violates zero-daemon local-first UX (`nexaforge init` must work in `< 1 s` in any Git repo). |

---

## 4. Consequences

- **Positive:** Instant zero-`node-gyp` installation on Windows, macOS, and Linux; real multi-process WAL concurrency; native FTS5; tiny dependency footprint (`SC-DEP`).
- **Trade-offs & Mitigations:** Requires Node.js `>=24.0.0` (`engines.node` enforced in `package.json` and checked by `nexaforge doctor`); synchronous `DatabaseSync` calls keep transactions fast (`< 1 ms`) and free of `await`-across-transaction hazards, while long-running agent/test work happens asynchronously in child processes outside SQLite transactions.
