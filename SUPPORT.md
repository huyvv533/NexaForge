# Support & Troubleshooting Resources

Need help installing, running, or extending **NexaForge**? Please follow the channels below so your question reaches the right place quickly and safely.

---

## 1. Self-Service Diagnostics (Run First)

Before opening an issue, run NexaForge's built-in diagnostic commands inside your target Git repository and capture the output:

```bash
node apps/cli/dist/bin.js --version
node apps/cli/dist/bin.js doctor --json
node apps/cli/dist/bin.js agents check --json
```

If you are diagnosing Desktop Launcher or Tauri v2 readiness:

```bash
node apps/desktop/dist/bin.js --check-tauri --json
node apps/desktop/dist/bin.js --dry-run --json
```

> **Note:** All diagnostic outputs pass through NexaForge's secret redactor, but always double-check logs before pasting them into public threads.

---

## 2. Documentation Index

Most setup and integration questions are answered directly in the repository guides:

- **Cross-Platform Installation & Host Troubleshooting:** [`docs/guides/INSTALLATION.md`](./docs/guides/INSTALLATION.md)
- **End-to-End Runnable CLI & Studio Walkthrough:** [`docs/guides/QUICKSTART.md`](./docs/guides/QUICKSTART.md)
- **Monorepo Architecture & Quality Gates:** [`docs/guides/DEVELOPER_GUIDE.md`](./docs/guides/DEVELOPER_GUIDE.md) and [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)
- **Building Custom Agent Adapters (`@nexaforge/sdk`):** [`docs/guides/ADAPTER_DEVELOPMENT.md`](./docs/guides/ADAPTER_DEVELOPMENT.md)
- **Authoring Checksum-Pinned Skills & DAG Workflows:** [`docs/guides/WORKFLOW_AND_SKILL_DEVELOPMENT.md`](./docs/guides/WORKFLOW_AND_SKILL_DEVELOPMENT.md)
- **Normative Schemas, Error Codes & State Transitions:** [`docs/DATA_CONTRACTS.md`](./docs/DATA_CONTRACTS.md)

---

## 3. Where to Ask Questions & Report Issues

| Topic | Channel | What to Include |
|---|---|---|
| **Usage questions, workflow design, or general Q&A** | **GitHub Discussions** (`Q&A` / `General`) | Goal, workflow ID, OS, and `nexaforge doctor` summary. |
| **Reproducible bug in CLI, Core, Verifier, Studio, or an Adapter** | **GitHub Issues** (`Bug Report` template) | OS, `node --version`, `git --version`, minimal reproduction steps, expected vs. actual result, and `nexaforge doctor --json`. |
| **New adapter request or feature proposal** | **GitHub Issues** (`Adapter Integration` / `Feature Request` template) | Target CLI binary, public non-interactive flags, licensing model, and capability matrix. |
| **Security vulnerabilities (path escape, command injection, gate bypass, auth bypass, secret leak)** | **Private Security Advisory ONLY** — see [`SECURITY.md`](./SECURITY.md) | **Never** post undisclosed security bugs in public issues or discussions. Use **Security -> Advisories -> Report a vulnerability**. |

---

## 4. Common Host Pitfalls

- **`E_PERMISSION_DENIED` running as Administrator / `root`:** By design (`SC-PROC-03`), NexaForge refuses to execute untrusted agent subprocesses from an elevated shell. Open a standard non-elevated PowerShell or terminal session.
- **Mock adapter rejected (`E_PERMISSION_DENIED`):** In normal runs, the built-in `mock` adapter is disabled so mock completions can never be confused with real agent work. Pass `--allow-mock` explicitly when running offline demos or tests.
- **`RUST_TOOLCHAIN_NOT_INSTALLED` in `@nexaforge/desktop`:** You do **not** need Rust to use Forge Studio locally—run `node apps/cli/dist/bin.js dashboard` or `node apps/desktop/dist/bin.js` (Chromium `--app` mode). Rust (`cargo` + `rustc`) is required only when compiling standalone native Tauri v2 binaries.
- **`E_ADAPTER_UNSUPPORTED` on Ollama file edits:** Standard Ollama `/api/chat` has no native file-editing tool loop; assign `ollama` to `ANALYSIS` or `REVIEW` roles, or opt into `hostPatchMode` explicitly in adapter settings.
