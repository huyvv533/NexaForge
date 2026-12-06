# Third-Party Notices & Clean-Room Acknowledgments

**NexaForge** is Copyright © 2026 NexaForge Contributors and distributed under the [**Apache License, Version 2.0**](./LICENSE).

All 30 workspace `package.json` manifests in this monorepo (`root`, `packages/*`, `adapters/*`, and `apps/*`) are original clean-room works licensed under `Apache-2.0`. Below is the complete inventory of third-party npm packages used at runtime or during development/testing, followed by our clean-room reference compliance disclosures per [`docs/research/LICENSE_REVIEW.md`](./docs/research/LICENSE_REVIEW.md).

---

## 1. Runtime Dependencies

Every runtime dependency used by NexaForge packages or the Forge Studio frontend carries an ASF Category A permissive license compatible with `Apache-2.0`:

| Package | Version Range (Resolved) | SPDX License | Used By | Upstream Project |
|---|---|---|---|---|
| **Node.js Standard Library (`node:sqlite`, `node:http`, `node:crypto`, `node:util`)** | `>= 24.0.0` | `MIT` (Node.js) / `Public Domain` (SQLite) | All Node packages & CLI | https://nodejs.org / https://sqlite.org |
| **`zod`** | `^3.24.2` (`3.25.76`) | `MIT` | `@nexaforge/contracts`, `@nexaforge/skills` | https://zod.dev (Copyright © Colin McDonnell) |
| **`react`** | `^19.1.0` (`19.3.1`) | `MIT` | `@nexaforge/web` (Forge Studio SPA) | https://react.dev (Copyright © Meta Platforms, Inc. and affiliates) |
| **`react-dom`** | `^19.1.0` (`19.3.1`) | `MIT` | `@nexaforge/web` (Forge Studio SPA) | https://react.dev (Copyright © Meta Platforms, Inc. and affiliates) |
| **`lucide-react`** | `^0.544.0` (`0.544.0`) | `ISC` | `@nexaforge/web` (Forge Studio icons) | https://lucide.dev (Copyright © Lucide Contributors) |

---

## 2. Development, Build & Test Dependencies

The following packages are used strictly for TypeScript compilation, CSS/SPA bundling, unit coverage, and headless browser E2E verification (`devDependencies` — not required at CLI runtime once built):

| Package | Version Range (Resolved) | SPDX License | Purpose | Upstream Project |
|---|---|---|---|---|
| **`typescript`** | `^5.8.2` (`5.9.3`) | `Apache-2.0` | Strict TypeScript compiler (`tsc`) | https://www.typescriptlang.org (Microsoft Corp.) |
| **`playwright-core`** | `^1.52.0` (`1.65.2`) | `Apache-2.0` | Headless Chrome Studio E2E verification | https://playwright.dev (Microsoft Corp.) |
| **`vite`** | `^7.3.8` (`7.3.8`) | `MIT` | `apps/web` SPA bundler | https://vite.dev (Evan You & Vite Contributors) |
| **`@vitejs/plugin-react`** | `^5.0.0` (`5.2.0`) | `MIT` | React Fast Refresh / JSX transform for Vite | https://github.com/vitejs/vite-plugin-react |
| **`tailwindcss`** | `^4.1.0` (`4.3.5`) | `MIT` | Utility CSS compilation for Forge Studio | https://tailwindcss.com (Tailwind Labs, Inc.) |
| **`@tailwindcss/vite`** | `^4.1.0` (`4.3.5`) | `MIT` | Tailwind CSS v4 Vite integration | https://tailwindcss.com (Tailwind Labs, Inc.) |
| **`vitest`** | `^3.0.8` (`3.2.7`) | `MIT` | Test runner for unit, conformance & E2E suites | https://vitest.dev (Anthony Fu, Matías Capeletto & Contributors) |
| **`@vitest/coverage-v8`** | `^3.0.8` (`3.2.7`) | `MIT` | V8 line/branch/function coverage reporting | https://vitest.dev |
| **`@types/node`** | `^22.13.10` (`22.20.7`) | `MIT` | Node.js TypeScript ambient definitions | https://github.com/DefinitelyTyped/DefinitelyTyped |
| **`@types/react`** | `^19.1.0` (`19.3.3`) | `MIT` | React TypeScript definitions | https://github.com/DefinitelyTyped/DefinitelyTyped |
| **`@types/react-dom`** | `^19.1.0` (`19.3.0`) | `MIT` | React DOM TypeScript definitions | https://github.com/DefinitelyTyped/DefinitelyTyped |

*Note on Optional Native Desktop Builds (`apps/desktop/src-tauri`):* When a developer optionally compiles native desktop bundles using a local Rust `cargo` toolchain, Cargo resolves upstream Tauri v2 crates (`tauri`, `tauri-build`, `serde`, `serde_json`), which are dual-licensed under `Apache-2.0 OR MIT`. No precompiled native binaries or Rust crates are vendored in this repository.

---

## 3. External Agent CLI Process Boundaries

NexaForge adapters (`@nexaforge/adapter-*`) interact with user-installed coding agent CLIs strictly across OS subprocess (`stdio`) or local loopback HTTP (`127.0.0.1:11434`) boundaries:

- **OpenAI Codex CLI** (`openai/codex`, `Apache-2.0` CLI + OpenAI Terms)
- **Google Antigravity CLI** (`agy`, proprietary binary + Google Terms)
- **Anthropic Claude Code CLI** (`@anthropic-ai/claude-code`, proprietary npm CLI + Anthropic Terms)
- **Google Gemini CLI** (`google-gemini/gemini-cli`, `Apache-2.0`)
- **OpenCode CLI** (`sst/opencode` / `anomalyco/opencode`, `MIT`)
- **Cursor Agent CLI** (`cursor-agent`, proprietary CLI + Cursor Terms)
- **Ollama** (`ollama/ollama`, `MIT`)

NexaForge bundles **zero** third-party CLI binaries, SDK source files, OAuth credentials, or model weights from any of the vendors above.

---

## 4. Clean-Room Architectural Reference Disclosures

During Wave 0 architecture research ([`docs/research/LICENSE_REVIEW.md`](./docs/research/LICENSE_REVIEW.md)), the engineering team audited ten public ecosystem repositories for conceptual patterns and licensing boundaries. **Zero source code, skill prose, Notice-encumbered files, or photographic/brand assets were copied from any of these repositories:**

1. `obra/superpowers` (`MIT`) — Studied at a high level for multi-stage SDLC workflow concepts (`spec -> TDD -> review -> verify`).
2. `stablyai/orca` (`MIT`) — Studied for bring-your-own-CLI fleet orchestration and human-approval queue UX concepts.
3. `HKUDS/CLI-Anything` (`Apache-2.0`) — Studied for dual human + `--json` CLI output ergonomics.
4. `pingdotgg/t3code` (`MIT` code + proprietary `TRADEMARK.md`) — Studied for contracts-first monorepo layering; all `T3*` trademarks, icons, and trade dress are strictly excluded.
5. `thedotmack/claude-mem` (`Apache-2.0` + `NOTICE`) — `@nexaforge/memory` was written 100% from scratch on Node 24 `node:sqlite` FTS5 with zero code reuse from `claude-mem`.
6. `Nutlope/hallmark` (`MIT`) — Studied for high-craft UI typography/density principles; zero Hallmark code or curated third-party photographs are included.
7. `anthropics/skills` (mixed per-folder `Apache-2.0` + unlicensed root/subfolders) — Zero files or prose copied; `@nexaforge/skills` implements clean-room SHA-256 `skill.json` manifests.
8. `firecrawl/firecrawl` (`AGPL-3.0`) — **Hard quarantine enforced:** zero code copied, translated, or linked.
9. `elementalsouls/Claude-BugHunter` (`MIT` code + `CC-BY-4.0` content) — Zero code or `CC-BY-4.0` skill markdown copied; NexaForge implements strictly defensive local verification (`G5_SECURITY_SCAN`).
10. `google-labs-code/stitch-skills` (`Apache-2.0`) — Studied for domain-grouped skill organization and secret-free configuration patterns; no Google/Stitch endorsement implied.
