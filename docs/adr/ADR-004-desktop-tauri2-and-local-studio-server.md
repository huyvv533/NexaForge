# ADR-004: Tauri 2 Desktop Architecture, Loopback Studio Server & Honest Host Toolchain Gating

- **Status:** Accepted (Wave 0)
- **Date:** 2026-12-04
- **Owner:** `@architect`
- **Relates to:** [ARCHITECTURE.md](../ARCHITECTURE.md) §5.5, [DATA_CONTRACTS.md](../DATA_CONTRACTS.md) §15, `docs/security/SECURITY_CONTROLS_SPEC.md` (`SC-API-01..08`)

---

## 1. Context & Verified Host Constraints

NexaForge provides three user-facing surfaces over one shared local engine (`@nexaforge/core`):
1. `apps/cli` — `nexaforge` CLI (18 canonical commands).
2. `apps/web` — **Forge Studio**, a 14-view precision web UI (dark/light themes, live DAG & 8-gate inspector).
3. `apps/desktop` — A lightweight native desktop experience wrapping Forge Studio.

During Wave 0 host inspection (`2026-12-04`, Windows + Node.js `v24.11.0` + Git `2.51.0` + Corepack `0.34.0`), we verified that **Rust (`cargo` / `rustc`) is NOT installed on the current host machine**. Under NexaForge's strict engineering honesty rules:
- We MUST NOT pretend a compiled Tauri `.exe`/`.msi` binary was built if `cargo` is absent.
- We MUST NOT install heavy system-wide toolchains behind the user's back or ship Electron bloat (`>150 MB`) just to open a local window.
- At the same time, the architecture MUST include a clean, standards-compliant **Tauri 2** desktop shell (`apps/desktop`) ready to compile whenever `cargo` is present (e.g., on developer machines with Rust or GitHub Actions `windows-latest`/`macos-latest`/`ubuntu-latest`), **while ensuring 100% of Forge Studio + local desktop window functionality works natively right now on this Windows host without Rust**.

---

## 2. Decision

1. **Single Source of Truth Backend — Loopback Studio Server in `@nexaforge/core`:**
   - All Studio data, actions, and SSE live streams are served by `@nexaforge/core`'s loopback HTTP server bound exclusively to `127.0.0.1:7420` (`SC-API-01`), protected by a per-session 32-byte CSPRNG Bearer token (`<NEXAFORGE_HOME>/runtime/session.token`), strict `Host` validation against DNS rebinding, and strict `Origin` allowlisting (`http://127.0.0.1:7420`, `http://localhost:7420`, `tauri://localhost`, `http://tauri.localhost`).
   - Zero business logic lives in Rust; Rust in `apps/desktop` is a thin, auditable native WebView2/WebKit shell + tray/window lifecycle wrapper.

2. **Dual-Mode `apps/desktop` Architecture (Tauri 2 + Zero-Rust Native App-Window Launcher):**
   - **Mode A — Native Tauri 2 Shell (`apps/desktop/src-tauri`):** Complete `tauri.conf.json` (v2 schema, strict CSP, minimal capabilities, loopback IPC token handoff) and minimal `src/main.rs` spawning/connecting to `@nexaforge/core` and rendering `apps/web`.
   - **Mode B — Node-Native Desktop Launcher (`apps/desktop/src/launcher.ts` & `nexaforge dashboard`):** Starts the exact same `127.0.0.1:7420` Studio server and launches the OS-installed Chromium/WebView host (`msedge.exe --app=http://127.0.0.1:7420/#token=...` on Windows, Chrome/Chromium `--app` or system browser fallback elsewhere) in standalone chromeless desktop-app mode with zero Rust requirement.

3. **Honest Build & Doctor Gating:**
   - `pnpm --filter @nexaforge/desktop build` checks `cargo --version`:
     - If `cargo` **is** installed: builds both the TypeScript launcher and the Tauri 2 native bundle (`tauri build`).
     - If `cargo` **is not** installed: builds and tests the TypeScript desktop launcher + `tauri.conf.json` schema validation, and emits an explicit status `SKIPPED_NATIVE_RUST_BUNDLE (reason: cargo toolchain not installed on host)` — never faking a binary and never failing workspace TypeScript builds.
   - `nexaforge doctor` reports `desktop.tauriRustToolchain: MISSING (optional — Studio & Desktop App-Mode Launcher active)` honestly.

---

## 3. Consequences

- **Positive:** 100% feature parity between browser Studio (`nexaforge dashboard`), zero-Rust Windows App-Mode window, and compiled Tauri 2 binaries; tiny native footprint (`~8 MB` via WebView2 when compiled with `cargo`); single security boundary (`SC-API`) audited once in TypeScript.
- **Trade-offs:** Native OS tray/updater integration is active only in compiled Tauri 2 builds (`Mode A`), documented transparently in `ROADMAP.md` and `nexaforge doctor`.
