# NexaForge — Active Blockers & Mitigated Host Constraints

## Blocking Wave 6 Release Gate
- **None (`0` active blockers).**

## Transparent Host Constraints & Roadmap Boundaries (Non-Blocking — Full Detail in `reports/KNOWN_LIMITATIONS.md`)

| ID | Fact Observed on Host | Architectural Handling |
|---|---|---|
| `HC-01` (`KL-01`) | Rust toolchain (`cargo` / `rustc`) is **not installed** on this Windows host. | Marked `BLOCKED` (on current host) in `reports/FEATURE_STATUS.md`: `checkTauriBuildReadiness()` reports `RUST_TOOLCHAIN_NOT_INSTALLED` honestly (`nativeArtifactPaths: []`, zero fake `.exe`/`.msi` binaries), while `DesktopAppLauncher` and `nexaforge dashboard` serve the built 14-view Forge Studio (`apps/web/dist`) natively via Chrome/Edge `--app` mode (`ADR-004`). |
| `HC-02` (`KL-02`/`KL-03`) | Default `T1_RESTRICTED_ENV` uses Git worktrees (not an OS kernel sandbox); `T2_CONTAINER` & `T3_OS_SANDBOX` are post-`v0.1` roadmap tiers. | Disclosed across `SECURITY.md`, `README.md`, `docs/guides/INSTALLATION.md`, CLI, and Studio UI (`isSecuritySandbox: false`); `ProcessSupervisor` fails closed with `E_ADAPTER_UNSUPPORTED` (`SC-SBX-03`) if `T2_CONTAINER` or `T3_OS_SANDBOX` is requested. |
| `HC-03` (`KL-05`) | Installed host AI CLIs: `codex.cmd` (`0.166.0`) & `agy.EXE` (`1.5.22`) present; other external CLIs (`claude`, `gemini`, `opencode`, `cursor-agent`, `ollama`) are absent on host. | Reported honestly as `installed: false` / `UNAVAILABLE` in CLI & Studio Agent Fleet; `MockAgentAdapter` is strictly blocked in production unless `--allow-mock` / `allowMock: true` is passed. |
