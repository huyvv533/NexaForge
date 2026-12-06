# NexaForge — Next Actions (Post-Release Handover)

## Wave 0–6 Engineering & Final Release Audit Status
- **COMPLETE (`VERIFIED` — `reports/WAVE_6_VERIFICATION.md` & `reports/FINAL_AUDIT_REPORT.md`).**

## Optional Human Maintainer Actions (See `reports/PROJECT_HANDOFF.md`)

1. **Initial Git Commit & Remote Publication:**
   - Inspect `git -C D:\tu-kiem-tien\NexaForge status` (`branch: main`, zero commits or pushes created on your behalf), create your initial commit, and push to your chosen GitHub repository when ready.
2. **Optional Native Tauri v2 Desktop Installer Compilation (`KL-01`):**
   - Install Rust (`rustup`, `cargo`, `rustc`) if native `.msi`/`.exe`/`.dmg`/`.AppImage` bundles are desired alongside the active Node-native Chromium `DesktopAppLauncher` and `nexaforge dashboard`.
3. **Post-`v0.1.0` Roadmap Milestones:**
   - Upgrade `zod` (`^4.6.6+`) and `vitest` (`^4.1.12+`) in a dedicated major-dependency PR (`KL-08`), and implement rootless Docker/Podman container isolation behind `IsolationTier = 'T2_CONTAINER'` (`KL-03`).
