# NexaForge — Reference Repository & Dependency License Review

> **Document Status**: Wave 0 Verified Legal & Open-Source Compliance Deliverable  
> **NexaForge Target License**: `Apache-2.0` (Apache License, Version 2.0)  
> **Verification Date**: `2026-12-04` (verified via live GitHub REST API `/license`, `/contents`, `NOTICE`, `TRADEMARK.md`, and `THIRD_PARTY_NOTICES.md`)

---

## 1. Purpose & Clean-Room Engineering Governance

NexaForge is released as an international open-source project under **`Apache-2.0`**. To protect contributors, enterprise adopters, and downstream commercial/open-source redistributors from copyright, copyleft, patent, or trademark contamination, Wave 0 enforces three strict rules:

1. **Clean-Room Implementation Default**: All NexaForge packages (`@nexaforge/*` and `apps/*`) are authored from scratch in clean-room TypeScript/SQL/CSS against NexaForge's own `DATA_CONTRACTS.md` and `ARCHITECTURE.md`. Studying publicly documented ideas, CLI flags, or architectural patterns is permitted; bulk copying code from external repositories is **prohibited**.
2. **Strict Copyleft & Unlicensed Code Rejection**: Zero lines of `AGPL-3.0`, `GPL-*`, `SSPL`, `CC-BY-NC-*`, or unlicensed ("no license" / default All-Rights-Reserved) material may ever be copied, vendored, or statically linked into NexaForge.
3. **Runtime Dependency License Allowlist**: Production npm/workspace dependencies added in Waves 1–6 must use permissive licenses compatible with `Apache-2.0` (ASF Category A: `Apache-2.0`, `MIT`, `ISC`, `BSD-2-Clause`, `BSD-3-Clause`, `0BSD`, `CC0-1.0`, `Unlicense`, `BlueOak-1.0.0`).

---

## 2. Master License Compatibility Matrix (10 Reference Repositories)

| # | Repository | Verified License Files Inspected | Exact SPDX / Legal Status | Compatibility with NexaForge (`Apache-2.0`) | Permitted Use in NexaForge | Prohibited Actions |
|---|---|---|---|---|---|---|
| 1 | `obra/superpowers` | `/LICENSE` | `MIT` | **Compatible** (ASF Category A) | Clean-room architectural inspiration for SDLC workflow templates (`spec -> TDD -> review -> verify`). | Do not copy Superpowers branding or vendor skill prose without `MIT` copyright notice. |
| 2 | `stablyai/orca` | `/LICENSE` | `MIT` | **Compatible** (ASF Category A) | Clean-room inspiration for BYO-subscription fleet orchestration and `AWAITING_APPROVAL` operator UX. | Do not copy Orca UI code, Electron IPC modules, or `Orca` branding. |
| 3 | `HKUDS/CLI-Anything` | `/LICENSE` | `Apache-2.0` | **Compatible** (Identical license) | Clean-room inspiration for `--json` + human CLI ergonomics and skill registry schemas; users may run `CLI-Anything` tools externally. | If any schema/snippet were ever adapted, must preserve `Apache-2.0` license & notices (NexaForge writes clean-room). |
| 4 | `pingdotgg/t3code` | `/LICENSE`, `/TRADEMARK.md`, `/third-party-licenses/` | `MIT` (code) + **Proprietary Trademark Policy (`TRADEMARK.md`)** | **Code Compatible (`MIT`); Trademarks Strictly Restricted** | Clean-room inspiration for `contracts`-first monorepo structure, local server + web Studio pattern, and ACP support. | **NEVER** use `T3`, `T3 Code`, `T3 Connect`, `T3 Tools` names, wordmarks, icons, `assets/` logos, or trade dress (`TRADEMARK.md`). |
| 5 | `thedotmack/claude-mem` | `/LICENSE`, `/NOTICE` | `Apache-2.0` + `NOTICE` (`Copyright 2026 Alex Newman`) | **Compatible** (Identical license; Section 4(d) `NOTICE` rule applies if code reused) | Clean-room design of Forge Memory (`@nexaforge/memory`) using Node 24 `node:sqlite` FTS5 and progressive disclosure. | Do not copy `claude-mem` source code without propagating its `NOTICE` file; NexaForge implements clean-room FTS5 memory from scratch. |
| 6 | `Nutlope/hallmark` | `/LICENSE` | `MIT` | **Compatible** (ASF Category A) | Clean-room adoption of tiered quality-gate concepts (`Floor`/`Reflex`/`Finish` concepts) and anti-slop UI craft in Forge Studio. | Do not bundle Hallmark's 755 curated third-party photographs (which carry individual photo attribution obligations) or copy `sloplint.mjs` verbatim. |
| 7 | `anthropics/skills` | `/THIRD_PARTY_NOTICES.md`, `/skills/*/LICENSE.txt` (**NO root `/LICENSE`**) | **Mixed / Incomplete Root License**: 18/19 `skills/*` have `Apache-2.0` `LICENSE.txt`; `skills/doc-coauthoring`, `spec/`, and `template/` have **NO license file** (`null` via GitHub API) | **Partial / Conditional** (`Apache-2.0` subfolders compatible; unlicensed root/`doc-coauthoring`/`spec` = **Incompatible for verbatim copy**) | Clean-room support for the open `SKILL.md` frontmatter convention (`name`, `description`) for ecosystem interoperability. | **NEVER** copy prose or code from `skills/doc-coauthoring/`, `spec/`, `template/`, or root files lacking `LICENSE.txt`. |
| 8 | `firecrawl/firecrawl` | `/LICENSE`, `/apps/js-sdk/firecrawl/package.json`, `/firecrawl-cli/package.json` | **`AGPL-3.0`** (root repo & server/local core); `MIT` (published client SDKs) | **INCOMPATIBLE (`AGPL-3.0` Copyleft — ASF Category X)** | Zero code reuse. Optional external integration only via user-configured external MCP server or external CLI subprocess (`net:outbound` gated). | **STRICTLY FORBIDDEN** to copy, translate, vendor, or link any `firecrawl` repository server/scraper/local-core code into NexaForge. |
| 9 | `elementalsouls/Claude-BugHunter` | `/LICENSE`, `/LICENSE-CONTENT`, `/NOTICE` | **Dual-Licensed**: `MIT` (`LICENSE` for code) + **`CC-BY-4.0`** (`LICENSE-CONTENT` for docs/85 skills) | **Code Compatible (`MIT`); Content Restricted (`CC-BY-4.0` = ASF Category B)** | Clean-room inspiration for deterministic rule routing and evidence-citation formatting in defensive `G5_SECURITY_SCAN`. | **DO NOT** copy `CC-BY-4.0` skill markdown/patterns into `Apache-2.0` repo (avoids downstream `CC-BY-4.0` sub-licensing friction) and **DO NOT** include offensive pentest/exploit content. |
| 10 | `google-labs-code/stitch-skills` | `/LICENSE` | `Apache-2.0` | **Compatible** (Identical license) | Clean-room inspiration for domain-grouped skill packs and `${ENV_VAR}` secret-free MCP configuration templates. | Do not use Google/Stitch trademarks to imply endorsement (`Apache-2.0` Section 6). |

---

## 3. Critical Legal Findings & Edge Cases Exposed During Verification

### 3.1 `firecrawl/firecrawl` — Hard `AGPL-3.0` Quarantine Wall
* **Finding**: GitHub API `/license` confirms `firecrawl/firecrawl` is licensed under **GNU Affero General Public License v3.0 (`AGPL-3.0`)**. Under AGPL-3.0 Section 13, incorporating AGPL-covered source code into a network-accessible server (including a local/remote Studio server) forces the entire combined work to be licensed under AGPL-3.0, which is **legally incompatible with `Apache-2.0`** (Apache Software Foundation Category X).
* **Mandatory Control**: NexaForge enforces a **100% quarantine** against `firecrawl` source code. Neither `apps/api`, `apps/local`, `apps/go-html-to-md-service`, nor `apps/playwright-service-ts` may be copied or adapted. If a user wishes to use Firecrawl for web research, they connect to it strictly across a standard JSON-RPC MCP socket or external CLI process boundary under their own installation.

### 3.2 `anthropics/skills` — Missing Root `LICENSE` & Unlicensed Subfolders
* **Finding**: Querying `gh api repos/anthropics/skills/license` returns `404 Not Found` (`license: null`). Inspecting every directory inside `anthropics/skills` revealed:
  * **18 skill directories** (`academy-guide`, `algorithmic-art`, `brand-guidelines`, `canvas-design`, `claude-api`, `discernment-nudge`, `docx`, `frontend-design`, `internal-comms`, `mcp-builder`, `pdf`, `pptx`, `skill-creator`, `slack-gif-creator`, `theme-factory`, `web-artifacts-builder`, `webapp-testing`, `xlsx`) each contain an explicit `Apache-2.0` `LICENSE.txt`.
  * **`skills/doc-coauthoring/`**, **`spec/agent-skills-spec.md`**, and **`template/`** contain **no `LICENSE.txt` file**, and root contains only `THIRD_PARTY_NOTICES.md` (covering `BSD-2-Clause` notices for `imageio` / `imageio-ffmpeg`).
* **Mandatory Control**: Under international copyright law (Berne Convention), files without an explicit license grant default to *All Rights Reserved* regardless of public visibility on GitHub. NexaForge **must not copy files or prose** from `anthropics/skills`. Supporting YAML frontmatter keys (`name`, `description`) in `@nexaforge/skills` is clean-room data-format interoperability and carries zero copyright encumbrance.

### 3.3 `elementalsouls/Claude-BugHunter` — Hidden Dual License (`MIT` + `CC-BY-4.0`)
* **Finding**: While GitHub's repository badge reports `MIT` (reading `/LICENSE`), inspecting `/NOTICE` and `/LICENSE-CONTENT` revealed explicit dual licensing:
  > *"This repository is dual-licensed: code under the MIT License (see LICENSE), and documentation/skill content under CC BY 4.0 (see LICENSE-CONTENT)."*
* **Mandatory Control**: Under Apache Software Foundation legal policy, `CC-BY-4.0` in source form can create sublicense restrictions incompatible with pure `Apache-2.0` source trees (Category B). Furthermore, `Claude-BugHunter` targets offensive external bug-hunting/red-teaming. Therefore, NexaForge copies **zero code and zero skill content** from `Claude-BugHunter`, implementing only clean-room **defensive** local static/secret/scope verification in `@nexaforge/security` and `@nexaforge/verifier`.

### 3.4 `pingdotgg/t3code` — Explicit `TRADEMARK.md` Enforcement
* **Finding**: `t3code` separates code licensing (`MIT`) from brand rights via `/TRADEMARK.md`, explicitly prohibiting use of the names `T3 Code`, `T3 Connect`, `T3 Tools`, logos, icons, and visual trade dress in any third-party software or UI.
* **Mandatory Control**: NexaForge uses 100% original naming (`NexaForge`, `Forge Core`, `Forge Router`, `Forge Verify`, `Forge Memory`, `Forge Workspace`, `Forge Budget`, `Forge Skills`, `Forge Studio`, `Forge CLI`) and original Argon-Lumina / Hallmark-grade industrial visual tokens.

### 3.5 `thedotmack/claude-mem` — `Apache-2.0` Section 4(d) `NOTICE` File
* **Finding**: `claude-mem` includes a root `/NOTICE` file (`Copyright 2026 Alex Newman`). Under `Apache-2.0` Section 4(d), redistributing any derivative portion of `claude-mem` requires reproducing its `NOTICE` contents.
* **Mandatory Control**: Because NexaForge writes `@nexaforge/memory` 100% from scratch on Node 24 `node:sqlite` FTS5 without copying `claude-mem` source files, NexaForge remains an independent original work with zero third-party `NOTICE` encumbrance.

---

## 4. Third-Party Agent CLI & Runtime Licensing Boundaries

NexaForge orchestrates external AI coding tools installed by the user on their own host machine (`Bring Your Own CLI / Subscription / API Key`). Legal compliance for Adapter integrations (`@nexaforge/adapter-*`) follows strict process-boundary rules:

| External Tool / Runtime | Upstream Distribution / License | How NexaForge Interacts | Compliance Rule Enforced by NexaForge |
|---|---|---|---|
| **OpenAI Codex CLI** (`codex`) | Apache-2.0 CLI (`openai/codex`) + OpenAI Terms | Subprocess `codex.cmd exec --json` using user's existing local `codex login` / `OPENAI_API_KEY` | Never bundle Codex binaries or scrape/spoof OAuth tokens; never bypass quota limits (`E_QUOTA_EXHAUSTED` routes cleanly to user-configured fallback). |
| **Google Antigravity CLI** (`agy`) | Proprietary CLI binary (`agy.EXE`) + Google Terms | Subprocess `agy.exe -p --output-format stream-json` or `agy.exe acp --stdio` | Invoke documented public CLI flags / ACP stdio protocol only; never inspect internal auth stores or undocumented endpoints. |
| **Anthropic Claude Code** (`claude`) | Proprietary npm CLI (`@anthropic-ai/claude-code`) | Subprocess `claude -p --output-format stream-json` using user's local session/API key | Do not bundle proprietary `@anthropic-ai/claude-code` inside NexaForge; spawn user-installed binary via `PATH` discovery only. |
| **Google Gemini CLI** (`gemini`) | `Apache-2.0` (`google-gemini/gemini-cli`) | Subprocess `gemini -p --output-format stream-json` | Spawn user-installed CLI via `PATH`; respect quota/rate limits cleanly. |
| **SST OpenCode** (`opencode`) | `MIT` (`sst/opencode` / `anomalyco/opencode`) | Subprocess `opencode run --format json` | Spawn user-installed CLI via `PATH`. |
| **Cursor Agent CLI** (`cursor-agent` / `agent`) | Proprietary Cursor CLI + Cursor Terms | Subprocess `cursor-agent -p --output-format stream-json` | Spawn user-installed CLI via `PATH`; mark unsupported telemetry/cost APIs honestly as `Unsupported`. |
| **Ollama** (`ollama`) | `MIT` (`ollama/ollama`) | Local loopback HTTP `http://127.0.0.1:11434/api/chat` or `ollama` CLI | Standard JSON HTTP client call; zero bundled model weights. |
| **Node.js `v24.x` (`node:sqlite`)** | `MIT` (Node.js + Public Domain SQLite) | Built-in runtime import `import { DatabaseSync } from 'node:sqlite'` | Permissive runtime standard library; zero GPL/LGPL native bindings. |

---

## 5. NexaForge Repository License Deliverables Checklist (Waves 1–6)

To maintain exemplary `Apache-2.0` open-source compliance across all subsequent waves:
1. Root `LICENSE` file must contain the exact unmodified text of **Apache License, Version 2.0 (January 2004)**.
2. Root `NOTICE` file must state `NexaForge — Copyright 2026 NexaForge Contributors. Licensed under the Apache License, Version 2.0.`
3. Every `package.json` across `packages/*`, `adapters/*`, and `apps/*` must declare `"license": "Apache-2.0"`.
4. CI quality gates must verify that `pnpm licenses list` (or lockfile license audit) introduces **zero** `GPL-*`, `AGPL-*`, `LGPL-*` (statically linked), `SSPL`, or `UNLICENSED` third-party packages.
5. External provider names (`OpenAI Codex`, `Anthropic Claude Code`, `Google Gemini`, `Google Antigravity`, `Cursor`, `OpenCode`, `Ollama`) must be referenced strictly nominatively to describe adapter compatibility, accompanied by a standard trademark disclaimer in `README.md` stating NexaForge is an independent open-source project not affiliated with or endorsed by those vendors.
