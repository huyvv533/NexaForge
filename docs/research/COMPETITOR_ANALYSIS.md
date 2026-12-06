# NexaForge — Reference Repository & Competitor Analysis

> **Document Status**: Wave 0 Verified Deliverable  
> **Verification Method**: Live GitHub REST API v3 inspection (`repos/<owner>/<repo>`, `/license`, `/readme`, `/contents`) conducted on `2026-12-04`  
> **Project License Target**: `Apache-2.0`  
> **Clean-Room Policy**: Architectural study and open-standard interoperability only. Zero bulk code copying from any reference repository.

---

## 1. Executive Summary & Verification Snapshot

All **10 mandatory reference repositories** were queried directly via the GitHub API to verify live existence, repository structure, primary implementation stack, and exact licensing status before architectural synthesis.

| # | Repository | Live Status | Stars / Forks (Verified) | Primary Stack | Verified License (SPDX / Nuance) | Primary Relevance to NexaForge |
|---|---|---|---|---|---|---|
| 1 | `obra/superpowers` | Active (`200 OK`) | 332,546 / 29,797 | Shell, JS, Markdown (`SKILL.md`) | `MIT` | Disciplined SDLC workflow stages, TDD-first plans, fresh-subagent review, anti-false-completion ethos |
| 2 | `stablyai/orca` | Active (`200 OK`) | 155,433 / 9,981 | TypeScript, Electron, `node-pty`, `ssh2` | `MIT` | Multi-subscription fleet runner, coordinator-worker worktree UX, seamless Chat-to-Terminal handoff |
| 3 | `HKUDS/CLI-Anything` | Active (`200 OK`) | 70,801 / 6,667 | Python (`Click`), JSON CLI, `SKILL.md` | `Apache-2.0` | Agent-native CLI contract design (`--json`, self-describing `--help`, deterministic exit codes, skill registry) |
| 4 | `pingdotgg/t3code` | Active (`200 OK`) | 88,965 / 15,390 | TypeScript (`effect`, Vite, Electron) | `MIT` + strict `TRADEMARK.md` | Multi-provider control plane, ACP integration, per-thread Git worktrees, high-FPS UI responsiveness |
| 5 | `thedotmack/claude-mem` | Active (`200 OK`) | 121,693 / 10,600 | TypeScript, SQLite, ChromaDB, Hooks | `Apache-2.0` + `NOTICE` | Cross-session persistent memory, progressive disclosure index, structured observation compression |
| 6 | `Nutlope/hallmark` | Active (`200 OK`) | 66,575 / 3,710 | CSS, Node `.mjs`, `SKILL.md` | `MIT` | Anti-AI-slop UI craft for Forge Studio, tiered quality gates (`Floor` / `Reflex` / `Finish`), regression diffing |
| 7 | `anthropics/skills` | Active (`200 OK`) | 204,209 / 23,925 | Markdown (`SKILL.md`), Python | **No root `LICENSE`** (`null`); 18/19 skills `Apache-2.0`, `doc-coauthoring` & `spec/` unlicensed at file level | Open `SKILL.md` folder specification (`agentskills.io`) and progressive-disclosure skill loading |
| 8 | `firecrawl/firecrawl` | Active (`200 OK`) | 216,604 / 11,604 | TypeScript, Go, Rust, Playwright | **`AGPL-3.0`** (root/server); `MIT` (client SDKs) | Clean Markdown knowledge ingestion pattern via external MCP/CLI boundary (strict zero-code-copy boundary) |
| 9 | `elementalsouls/Claude-BugHunter` | Active (`200 OK`) | 34,967 / 3,446 | Python (`cbh`), Markdown (`SKILL.md`) | **Dual**: `MIT` (code) + `CC-BY-4.0` (`LICENSE-CONTENT` docs/skills) | Deterministic surface-to-skill routing and evidence hygiene (adapted strictly for local defensive verification) |
| 10 | `google-labs-code/stitch-skills` | Active (`200 OK`) | 16,342 / 1,889 | TypeScript, Markdown (`SKILL.md`) | `Apache-2.0` | Cross-agent `SKILL.md` portability (`Antigravity`, `Codex`, `Claude Code`, `Gemini`, `Cursor`, `OpenCode`) + MCP |

---

## 2. Deep-Dive 10-Dimension Analysis per Repository

### 2.1 `obra/superpowers`
* **GitHub Metadata**: `https://github.com/obra/superpowers` — Active, 332,546 stars, 29,797 forks, default branch `main`.
* **(1) Architecture**: Prompt-and-hook-driven SDLC methodology packaged as 15 composable `SKILL.md` modules (`brainstorming`, `writing-plans`, `using-git-worktrees`, `subagent-driven-development`, `dispatching-parallel-agents`, `test-driven-development`, `systematic-debugging`, `requesting-code-review`, `receiving-code-review`, `verification-before-completion`, `finishing-a-development-branch`, etc.) plus thin harness plugin manifests (`.claude-plugin/`, `.antigravity-plugin/`, `.codex-plugin/`, `.cursor-plugin/`, `.opencode/`, `gemini-extension.json`) and lifecycle `hooks/`.
* **(2) Standout Features**: Enforces Socratic spec extraction before coding, bite-sized red/green TDD task plans, subagent-per-task execution with two-stage review (spec compliance + code quality), and an explicit "verification-before-completion" rule forbidding unverified success claims.
* **(3) User Experience**: Zero-UI, invisible workflow activation inside existing agent CLIs; once installed as a plugin, skills trigger contextually through natural-language chat.
* **(4) Deployment / Implementation Approach**: Distributed via per-harness plugin marketplaces (`agy plugin install`, `/plugin install superpowers`) or repository clone; relies almost entirely on Markdown prompt engineering and lightweight shell/JS hooks rather than a compiled runtime daemon.
* **(5) Pros**: Universal portability across 15+ coding harnesses; zero infrastructure overhead; battle-tested engineering discipline that dramatically reduces premature coding and untested output.
* **(6) Cons / Limitations**: **Prompt-only enforcement** — the LLM itself interprets and enforces the rules, meaning context-window compaction, model drift, or prompt injection can bypass TDD or verification steps. No persistent SQLite state machine, no cross-vendor router, no hard file-scope guard, and no independent non-LLM verification gate.
* **(7) Integration Potential with NexaForge**: High compatibility at the workflow/skill layer. NexaForge's `@nexaforge/workflows` and `@nexaforge/skills` can express Superpowers-style workflows (`spec -> plan -> worktree -> TDD -> review -> verify`) as **deterministic Core DAG templates** rather than soft prompt advice.
* **(8) Exact License (SPDX)**: `MIT` (`LICENSE` at repo root).
* **(9) Ideas NexaForge Can Inherit**: Mandatory spec-before-code workflow template; separation of author agent vs fresh-context reviewer agent (`G6_INDEPENDENT_REVIEW`); uncompromising "No evidence, no completion" philosophy (`G1`–`G8`).
* **(10) Problems NexaForge Must Solve Better**: Move workflow transitions, file ownership locks, test execution (`G3_TEST_EXECUTION`), and completion authority (`G8_FINAL_DECISION`) out of LLM prompt compliance and into a deterministic, non-LLM TypeScript + SQLite control plane.

---

### 2.2 `stablyai/orca`
* **GitHub Metadata**: `https://github.com/stablyai/orca` — Active, 155,433 stars, 9,981 forks, default branch `main`.
* **(1) Architecture**: Electron + Vite desktop/web application (`electron.vite.config.ts`, `vite.web.config.ts`) backed by a Node process host (`@orca/process-host`, `node-pty`, `proper-lockfile`, `ws`, `ssh2`, `zod`) with `src/{cli,main,preload,renderer,shared,types,wsl-guest}`, `mobile/`, and `cloud/` remote pairing.
* **(2) Standout Features**: "Bring your own subscription" fleet execution across Claude Code, Codex, Antigravity (`agy`), Grok, and OpenCode; Slack/Linear/GitHub `Orca Bots`; live bi-directional toggle between structured Chat UI and raw PTY terminal; coordinator-to-worker orchestration across local Git worktrees, SSH hosts, or cloud VMs.
* **(3) User Experience**: Agent-IDE hybrid workspace centered around parallel terminal/chat tabs, a "Needs You" inbox queue when bots block on human input, and companion mobile remote control.
* **(4) Deployment / Implementation Approach**: Packaged desktop installers (macOS Cask, Windows, Linux) with WSL guest helpers, optional paired Remote Orca Server, and YAML configuration (`orca.yaml`).
* **(5) Pros**: Respects user-owned CLI subscriptions without token markup; strong PTY terminal fidelity; practical multi-machine SSH/WSL workspace support.
* **(6) Cons / Limitations**: Heavy native C++ build dependencies (`node-pty`, `@parcel/watcher`) that complicate Windows zero-friction builds; orchestration relies on a coordinator LLM splitting tasks rather than a formal 13-state deterministic DAG scheduler with lease/CAS recovery; lacks multi-gate cryptographic/test evidence verification (`AGENT_REPORTED_SUCCESS` vs `INDEPENDENTLY_VERIFIED`) and benchmark-driven cross-provider policy routing.
* **(7) Integration Potential with NexaForge**: Architectural benchmark for multi-subscription local execution. NexaForge aligns with Orca's "bring your own local CLI login/API key" model while staying lighter and avoiding fragile native C++ addons in Core.
* **(8) Exact License (SPDX)**: `MIT` (`LICENSE` at repo root).
* **(9) Ideas NexaForge Can Inherit**: Zero-markup user-subscription adapter model; dedicated "Awaiting Approval" operator queue (`AWAITING_APPROVAL` state in Forge Studio); dual visibility into structured events and raw process stdout/stderr logs.
* **(10) Problems NexaForge Must Solve Better**: Eliminate `node-gyp` C++ addon fragility on Windows (using Node 24 built-in `node:sqlite` + standard `child_process.spawn` pipes); enforce strict per-task file-scope boundaries (`G2_FILE_SCOPE`); replace ad-hoc LLM task splitting with an auditable DAG scheduler, budget hard-caps, and 8-gate verification.

---

### 2.3 `HKUDS/CLI-Anything`
* **GitHub Metadata**: `https://github.com/HKUDS/CLI-Anything` — Active, 70,801 stars, 6,667 forks, default branch `main`.
* **(1) Architecture**: Two-part ecosystem in Python (`>=3.10`, `Click >=8.0`): (a) a 7-phase `HARNESS.md` progressive-disclosure methodology and generator that wraps GUI/complex applications (Blender, FreeCAD, GIMP, Obsidian, QGIS, LibreOffice, WireMock, n8n, etc.) into deterministic CLIs, and (b) `CLI-Hub` (`cli-hub/`, `registry.json`, `public_registry.json`) for discovering and installing CLI harnesses and unified `skills/` definitions.
* **(2) Standout Features**: Dual-mode output standard (`--json` machine-parsable envelopes alongside human-friendly tables/REPL), automatic `SKILL.md` generation (Phase 6.5), and 2,461+ passing unit + real-software E2E tests.
* **(3) User Experience**: One-line discovery via `pip install cli-anything-hub` / `cli-hub install <name>` or `npx skills add HKUDS/CLI-Anything --skill <name>`, exposing consistent `--help` and `--json` ergonomics to both humans and agents.
* **(4) Deployment / Implementation Approach**: Standalone PyPI packages per software harness plus static JSON registries (`registry.json`, `public_registry.json`) hosted on GitHub Pages.
* **(5) Pros**: Demonstrates why **CLI with `--json` + exit codes + `--help` is the universal, lowest-overhead contract** for AI agents; strong testing culture (unit + real E2E evidence); Apache-2.0 licensed.
* **(6) Cons / Limitations**: Tool/application wrapper library rather than an agent orchestrator; individual community harnesses vary in security maturity (recent PRs had to patch path traversal, symlink escapes, and untrusted XML parsing retroactively).
* **(7) Integration Potential with NexaForge**: Direct conceptual fit for **Forge CLI (`apps/cli`)** and **Forge Skills (`@nexaforge/skills`)**. Any `CLI-Anything` tool can be invoked by coding agents inside NexaForge workspaces when granted `proc:exec` permission.
* **(8) Exact License (SPDX)**: `Apache-2.0` (`LICENSE` at repo root).
* **(9) Ideas NexaForge Can Inherit**: Every `nexaforge` CLI subcommand (all 18 commands) must support deterministic `--json` output, semantic exit codes, and self-describing `--help` so NexaForge itself is 100% agent-native as well as human-friendly.
* **(10) Problems NexaForge Must Solve Better**: Enforce upfront SHA-256 manifest checksums, default-deny permissions (`fs:read`, `fs:write`, `proc:exec`, `net:outbound`), and path/symlink confinement before any skill or external CLI harness executes.

---

### 2.4 `pingdotgg/t3code`
* **GitHub Metadata**: `https://github.com/pingdotgg/t3code` — Active, 88,965 stars, 15,390 forks, default branch `main`.
* **(1) Architecture**: Modular `pnpm` TypeScript monorepo built heavily on **Effect-TS** (`effect`, `@effect/platform-node`), Vite, and Electron (`apps/{desktop,server,web,mobile,docs,marketing}`, `packages/{contracts,client-runtime,provider-core,provider-acp,effect-codex-app-server,provider-cursor,provider-opencode,provider-kiro,provider-pi,source-control-*,issue-tracker-*,secret-provider-*,ssh,tailscale}`).
* **(2) Standout Features**: Unified control plane across 10+ local agents plus generic **Agent Client Protocol (`provider-acp`)** support; mid-thread model switching and cross-agent handoff; per-thread Git worktrees with 1-click diff/PR actions; obsession with 60/120fps UI responsiveness; mobile approval via Tailscale/LAN/`T3 Connect`.
* **(3) User Experience**: Fast, keyboard-centric multi-thread desktop/web/phone interface where each conversation maps to an isolated Git worktree and live diff viewer.
* **(4) Deployment / Implementation Approach**: Cross-platform Electron desktop app (`winget`, `brew`, `.deb`, Nix), standalone CLI (`npx t3@latest` starting local server + web UI), and iOS/Android clients.
* **(5) Pros**: Clean separation of `contracts` and `provider-*` packages; first-class adoption of ACP alongside CLI wrappers; zero token resale; crisp performance engineering.
* **(6) Cons / Limitations**: Thread/chat-centric rather than **mission DAG + verification-gate centric** — humans manually steer threads and review diffs rather than defining a multi-step engineering DAG with automated Gate 1–8 verification, file-ownership conflict locks, benchmark provenance, and cost budgets. Heavy Electron + Clerk + native keyring (`@napi-rs/keyring`, `ffi-rs`) dependency footprint; Effect-TS raises contributor learning curve for external OSS plugin authors.
* **(7) Integration Potential with NexaForge**: Strong validation of NexaForge's local server + Web Studio (`apps/web`) + lightweight Desktop shell (`apps/desktop`) + modular `@nexaforge/adapter-*` architecture, including ACP support for `agy acp`.
* **(8) Exact License (SPDX)**: `MIT` (`LICENSE` for source code) + restrictive **`TRADEMARK.md`** reserving `T3 Code`, `T3 Connect`, `T3 Tools` names, logos, and visual trade dress.
* **(9) Ideas NexaForge Can Inherit**: `npx`/CLI single-command server+Studio launch ergonomics; strict `contracts`-first monorepo boundary; first-class ACP support (`agy acp --stdio`) alongside CLI print/exec adapters; zero-lag UI rendering standards.
* **(10) Problems NexaForge Must Solve Better**: Provide an accessible standard TypeScript + Zod SDK (without requiring contributors to learn Effect-TS), add deterministic DAG scheduling + lease concurrency control, enforce automated 8-gate verification before completion, and track explicit budget/benchmark provenance.

---

### 2.5 `thedotmack/claude-mem`
* **GitHub Metadata**: `https://github.com/thedotmack/claude-mem` — Active, 121,693 stars, 10,600 forks, default branch `main`.
* **(1) Architecture**: Hook-and-daemon memory engine (`src/{cli,core,integrations,launcher,sdk,server,services,storage,supervisor,types,ui}`) storing session observations in `~/.claude-mem` (SQLite + optional vector embeddings/ChromaDB), running a secondary observer agent to summarize session activity, and exposing progressive-disclosure indexes + MCP search tools back to 11+ coding agents.
* **(2) Standout Features**: Two-tier progressive disclosure (injecting a compact relevance index at session start and fetching deep details on demand via MCP search), cross-IDE support (Claude Code, Codex, Cursor, OpenCode, T3 Code), and automated background session summarization.
* **(3) User Experience**: One-command `npx claude-mem install` wizard with browser setup and local web memory viewer, after which memory capture and recall happen automatically across sessions.
* **(4) Deployment / Implementation Approach**: Local background supervisor daemon + per-IDE hook registration + local SQLite database (`~/.claude-mem`), with optional commercial cloud sync/observer (`cmem.ai`).
* **(5) Pros**: Solves cross-session amnesia without blowing up prompt context windows; proves local SQLite is fast and reliable for structured agent memory.
* **(6) Cons / Limitations**: **Anonymous telemetry is enabled by default** (`npx claude-mem telemetry disable` required to opt out); interactive installer nudges users toward a 30-day commercial checkout trial (`cmem.ai`); running a secondary LLM observer on every turn consumes extra tokens/quota; capturing raw tool outputs into persistent storage risks persisting secrets (`.env` keys, bearer tokens) unless scrubbed prior to write.
* **(7) Integration Potential with NexaForge**: Direct architectural inspiration for **Forge Memory (`@nexaforge/memory`)** and **Cross-Agent Handoff Packages**.
* **(8) Exact License (SPDX)**: `Apache-2.0` (`LICENSE` + `NOTICE` file: `Copyright 2026 Alex Newman`).
* **(9) Ideas NexaForge Can Inherit**: Progressive-disclosure memory architecture (compact project/decision summary injected into task context, backed by SQLite **FTS5** full-text search across structured categories: `architecture`, `conventions`, `known_bugs`, `decisions`, `handoffs`).
* **(10) Problems NexaForge Must Solve Better**: Enforce **telemetry strictly OFF by default**, zero commercial login/checkout prompts, deterministic zero-LLM-cost memory indexing via SQLite FTS5 (with optional explicit summarization), mandatory **pre-persistence secret scrubbing** (`E_SECRET_DETECTED` redaction), memory versioning, and 1-click JSON export/import/delete.

---

### 2.6 `Nutlope/hallmark`
* **GitHub Metadata**: `https://github.com/Nutlope/hallmark` — Active, 66,575 stars, 3,710 forks, default branch `main`.
* **(1) Architecture**: Design system & automated visual QA skill (`skills/hallmark/`, `scripts/theme.mjs`, `scripts/sloplint.mjs`, `eval/`, `site/`) containing 50 compact (`<=8 KB`) material specifications, job-first layout rules, a multi-viewport headless browser linter (`sloplint`), and a fresh-context visual critique loop.
* **(2) Standout Features**: Explicit **3-tier quality gate model** (`Floor` = non-negotiable blockers like contrast, keyboard focus, `prefers-reduced-motion`, zero invented facts, mobile integrity; `Reflex` = cliché AI design tells like rainbow gradients, fake metrics, generic hero eyebrows; `Finish` = typographic/spacing craft); `sloplint --before` / `--kept` regression verification guaranteeing zero lost links, inputs, or handlers during redesigns.
* **(3) User Experience**: Invoked via `/hallmark` or `npx skills add nutlope/hallmark -g`; asks once for real product facts/assets ("Nothing is invented") and outputs audited, production-grade UI.
* **(4) Deployment / Implementation Approach**: Zero-lock-in Markdown + Node `.mjs` scripts (`theme.mjs`, `sloplint.mjs`) runnable locally against static HTML or live dev servers.
* **(5) Pros**: Codifies "anti-AI-slop" into objective, testable DOM/computed-style assertions rather than subjective taste; enforces truthfulness ("zero fake numbers/testimonials").
* **(6) Cons / Limitations**: Focused strictly on frontend page generation and visual linting rather than backend/multi-agent software engineering orchestration.
* **(7) Integration Potential with NexaForge**: Directly informs **Forge Studio (`apps/web`) UI design standards** and **NexaForge QA (`TEST_STRATEGY.md` UI Playwright checks + `G4_REGRESSION`)**.
* **(8) Exact License (SPDX)**: `MIT` (`LICENSE` at repo root).
* **(9) Ideas NexaForge Can Inherit**: (a) **Zero invented data** in Forge Studio — every metric, token count, benchmark score, and verification badge must carry explicit provenance (`MEASURED`, `ESTIMATED`, `UNRATED`, `DEMO`) with honest empty states; (b) Hallmark-caliber dark/light industrial typography, keyboard navigation, contrast, and `prefers-reduced-motion` compliance across all 14 Studio views; (c) structural `--before`/`--kept` invariant checking in regression gates.
* **(10) Problems NexaForge Must Solve Better**: Apply the same anti-slop rigor to **live stateful operational dashboards** (real-time DAG state transitions, SSE event streams, multi-agent diff comparisons, and audit trail exports) rather than static marketing pages.

---

### 2.7 `anthropics/skills`
* **GitHub Metadata**: `https://github.com/anthropics/skills` — Active, 204,209 stars, 23,925 forks, default branch `main`.
* **(1) Architecture**: Canonical reference repository defining the **Agent Skills (`agentskills.io`)** folder convention (`SKILL.md` with YAML frontmatter `name` + `description`, optional `scripts/`, `references/`, `assets/`), accompanied by `spec/agent-skills-spec.md`, `template/`, and 19 reference skills (`docx`, `pdf`, `pptx`, `xlsx`, `mcp-builder`, `webapp-testing`, `frontend-design`, `skill-creator`, `doc-coauthoring`, etc.).
* **(2) Standout Features**: Minimalist, self-contained folder specification (`SKILL.md` frontmatter scanned cheaply at startup; full Markdown body + helper scripts loaded on demand); complex production document-engineering skills (`docx`/`pdf`/`pptx`/`xlsx`).
* **(3) User Experience**: Drop-in folder installation or `/plugin marketplace add anthropics/skills` with automatic semantic skill matching.
* **(4) Deployment / Implementation Approach**: Static repository of Markdown/Python/JS skill directories consumed directly by agent runtimes or plugin installers.
* **(5) Pros**: De-facto cross-industry standard (`agentskills.io`) supported across Claude Code, Codex, Antigravity, Gemini CLI, Cursor, and OpenCode; extremely low authoring barrier.
* **(6) Cons / Limitations**: **Zero built-in security/capability manifest** in the minimal `SKILL.md` frontmatter (`name` + `description` only) — a skill folder can bundle arbitrary Python/shell scripts without declaring required permissions (`fs:write`, `proc:exec`, `net:outbound`) or cryptographic SHA-256 checksums! Furthermore, **repository licensing is fragmented** (no root `LICENSE` file; `skills/doc-coauthoring` and `spec/` lack `LICENSE.txt`).
* **(7) Integration Potential with NexaForge**: NexaForge's `@nexaforge/skills` should support importing standard `SKILL.md` instructions while wrapping them in a **hardened NexaForge Skill Manifest (`skill.manifest.json`)** requiring SHA-256 integrity hashes and explicit capability permissions.
* **(8) Exact License (SPDX)**: **Fragmented / No Root License (`gh api .../license` = `404` / `null`)**. Specifically: 18 of 19 folders in `skills/*` include `LICENSE.txt` (`Apache-2.0`), root includes `THIRD_PARTY_NOTICES.md` (`BSD-2-Clause` notices), while `skills/doc-coauthoring/`, `spec/`, and `template/` have **no explicit license file** (must be treated as All Rights Reserved for verbatim copying).
* **(9) Ideas NexaForge Can Inherit**: Two-stage skill discovery (lightweight metadata registry scan followed by on-demand body injection) and clean interoperability with `SKILL.md` frontmatter.
* **(10) Problems NexaForge Must Solve Better**: Add mandatory **SHA-256 checksum verification (`E_CHECKSUM_MISMATCH`)**, **default-deny capability permissions (`fs:read`, `fs:write`, `proc:exec`, `net:outbound`, `git:write`, `env:read`)**, trust-tier labeling (`UNTRUSTED_EXTERNAL`), and human approval gates (`AWAITING_APPROVAL`) before any skill executes commands or network calls.

---

### 2.8 `firecrawl/firecrawl`
* **GitHub Metadata**: `https://github.com/firecrawl/firecrawl` — Active, 216,604 stars, 11,604 forks, default branch `main`.
* **(1) Architecture**: Polyglot monorepo (`apps/api` in TypeScript/Express/BullMQ, `apps/local` single-binary localhost server + MCP, `apps/playwright-service-ts` headless browser rendering, `apps/go-html-to-md-service` Go HTML-to-Markdown parser, `apps/nuq-postgres` queue, plus Python/JS/Rust/Go/Java/.NET/Elixir/PHP/Ruby SDKs and `firecrawl-cli/`).
* **(2) Standout Features**: Converts dynamic JS-rendered documentation and web pages into clean, token-efficient Markdown or schema-validated JSON; ships `Firecrawl Local` (localhost API + MCP server) and `npx firecrawl-cli` alongside Cloud/Alexandria.
* **(3) User Experience**: Simple REST/SDK/CLI calls (`firecrawl scrape <url>`) or plug-and-play MCP server returning clean Markdown ready for LLM consumption.
* **(4) Deployment / Implementation Approach**: Cloud SaaS, Docker Compose self-hosted cluster (Redis + Postgres + Playwright + API), or `apps/local` standalone binary.
* **(5) Pros**: High-signal HTML-to-Markdown normalization; clean separation between local CLI/MCP consumers and heavy browser scraping workers.
* **(6) Cons / Limitations**: **Server/core repository is licensed under `AGPL-3.0`**, which triggers network copyleft obligations and is strictly incompatible with `Apache-2.0` distribution. Also, scraped external web pages are a primary vector for **indirect prompt injection** against coding agents.
* **(7) Integration Potential with NexaForge**: **External tool/MCP integration ONLY** (zero code reuse). Users who want web documentation scraping can configure Firecrawl as an external MCP server or opt-in `net:outbound` skill.
* **(8) Exact License (SPDX)**: **`AGPL-3.0`** at repository root (`LICENSE`); official client SDK packages (e.g., `apps/js-sdk/firecrawl/package.json`) declare `MIT`.
* **(9) Ideas NexaForge Can Inherit**: Token-efficient Markdown artifact normalization and schema-validated extraction contracts when summarizing large logs or documentation.
* **(10) Problems NexaForge Must Solve Better**: Tag all external web/repo content as `TrustLabel.UNTRUSTED_EXTERNAL` / `UNTRUSTED_REPO` so untrusted text can **never** mutate NexaForge's DAG scheduler, router policy, file ownership scope, or verification gates, while keeping `net:outbound` default-deny.

---

### 2.9 `elementalsouls/Claude-BugHunter`
* **GitHub Metadata**: `https://github.com/elementalsouls/Claude-BugHunter` — Active, 34,967 stars, 3,446 forks, default branch `main`.
* **(1) Architecture**: Security skill & CLI bundle (`skills/` with 85 skills across 24 vulnerability classes, `commands/` with 16 slash commands, `cbh/` Python terminal runner, deterministic `engine/` surface-to-skill router, `mcp/` HackerOne/Burp configs, `eval/`, and cross-harness installers `scripts/install.sh` & `scripts/install.ps1`).
* **(2) Standout Features**: Deterministic engagement `engine/` that maps discovered tech stacks/surfaces to specialized analysis skills; strict `evidence-hygiene` and `triage-validation` rules built from 681 cited disclosed vulnerability reports; single-command multi-harness skill deployment (`Claude Code`, `OpenCode`, `Codex CLI`, `Hermes`, `Antigravity`).
* **(3) User Experience**: Plain-English security engagement workflow or `cbh` CLI execution with structured engagement folder scaffolding (`ENGAGEMENTS.md`).
* **(4) Deployment / Implementation Approach**: Claude plugin marketplace, `pipx install claude-bughunter`, or PowerShell/Bash multi-harness copy installer (`install.ps1` / `install.sh`).
* **(5) Pros**: Demonstrates combining a **deterministic Python/code routing engine** with specialized modular skills and strict evidence-hygiene anti-hallucination rules; strong Windows PowerShell (`install.ps1`) parity alongside Bash.
* **(6) Cons / Limitations**: Built for **offensive external attack-surface bug hunting and red-teaming** — completely inappropriate as default behavior inside a general software engineering orchestrator without strict authorization boundaries; slash commands and `/hunt` engine remain coupled to Claude Code even though `SKILL.md` files port to other harnesses; dual `MIT` + `CC-BY-4.0` licensing requires careful separation of code vs prose.
* **(7) Integration Potential with NexaForge**: Conceptual inspiration ONLY for **defensive Gate 5 (`G5_SECURITY_SCAN`)** evidence hygiene and cross-harness skill path discovery. NexaForge strictly excludes offensive exploitation tooling.
* **(8) Exact License (SPDX)**: **Dual-licensed** per `NOTICE`: **`MIT`** (`LICENSE`) for code (`cbh/`, `engine/`, `scripts/`, `mcp/`) and **`CC-BY-4.0`** (`LICENSE-CONTENT`) for documentation and skill prose (`skills/`, `commands/`, `docs/`).
* **(9) Ideas NexaForge Can Inherit**: Deterministic rule-based routing (`@nexaforge/router`), evidence-hygiene requirements (every security or review finding in `G5_SECURITY_SCAN` / `G6_INDEPENDENT_REVIEW` must cite exact file path, line range, and reproducible proof), and first-class Windows PowerShell support.
* **(10) Problems NexaForge Must Solve Better**: Keep orchestration 100% harness-agnostic (never locking core commands to a single vendor's slash-command runtime) and enforce strictly **defensive, local-workspace-confined** security scanning (`G5_SECURITY_SCAN`: secret detection, path/symlink escape checks, risk-tiered dangerous pattern scanning).

---

### 2.10 `google-labs-code/stitch-skills`
* **GitHub Metadata**: `https://github.com/google-labs-code/stitch-skills` — Active, 16,342 stars, 1,889 forks, default branch `main`.
* **(1) Architecture**: Clean, multi-plugin repository (`plugins/{stitch-build,stitch-design,stitch-utilities}`, `.agents/`, `SECURITY.md`) adhering strictly to the `agentskills.io` open standard and pairing declarative skills with a remote HTTP MCP server (`https://stitch.googleapis.com/mcp`).
* **(2) Standout Features**: Vendor-neutral skill packaging with documented configuration patterns across all major coding agents (`Antigravity` `~/.gemini/config/mcp_config.json`, `Claude Code` `claude mcp add`, `Codex` `~/.codex/config.toml` `env_http_headers`, `Cursor` `.cursor/mcp.json` `${env:...}`, and `OpenCode` `opencode.json`); explicit security guidance against committing API keys to Git.
* **(3) User Experience**: Modular plugin groups (`stitch-design`, `stitch-build`, `stitch-utilities`) that compose design-to-code workflows cleanly with MCP tool calls.
* **(4) Deployment / Implementation Approach**: Git-distributed `Apache-2.0` skill bundles paired with environment-variable-authenticated HTTP MCP configuration.
* **(5) Pros**: Exemplary `Apache-2.0` hygiene, `SECURITY.md` inclusion, secret-via-env-var patterns (`env_http_headers` / `${env:...}`), and genuine multi-vendor neutrality across Google, Anthropic, OpenAI, Cursor, and SST ecosystems.
* **(6) Cons / Limitations**: Depends on a proprietary cloud MCP endpoint (`stitch.googleapis.com`) for core design execution; provides static skills rather than runtime orchestration, verification gates, or offline fallback.
* **(7) Integration Potential with NexaForge**: High — clean `Apache-2.0` reference for organizing NexaForge's built-in skill packs (`build`, `review`, `test`, `security-audit`, `docs`) and environment-variable-only secret injection patterns.
* **(8) Exact License (SPDX)**: `Apache-2.0` (`LICENSE` at repo root).
* **(9) Ideas NexaForge Can Inherit**: Grouping skills into cohesive domain packs; strict `${ENV_VAR}` reference syntax in all `.nexaforge` / adapter configs so raw API keys never touch config files on disk; cross-vendor configuration parity.
* **(10) Problems NexaForge Must Solve Better**: Operate **100% local-first and offline-capable** (via Mock and Ollama adapters + local SQLite + local Git) with zero mandatory cloud MCP dependency.

---

## 3. Cross-Competitor Capability Matrix vs. NexaForge

| Capability Dimension | `superpowers` | `orca` | `t3code` | `claude-mem` | `hallmark` | **NexaForge Target Architecture** |
|---|---|---|---|---|---|---|
| **Deterministic Non-LLM DAG Scheduler (13 States + Leases)** | No (Prompt only) | Partial (LLM coordinator) | No (Manual threads) | No | No | **Yes (`BEGIN IMMEDIATE` SQLite leases, cycle rejection, crash recovery)** |
| **Multi-Vendor CLI + ACP + Local LLM Adapters** | Prompt plugins | Yes (CLI + PTY) | Yes (CLI + ACP) | Hooks only | Skill only | **Yes (`codex`, `antigravity`, `claude-code`, `gemini`, `opencode`, `cursor`, `ollama`, `mock`)** |
| **8-Gate Independent Verification (`G1`–`G8`)** | Prompt rule only | No | Manual diff review | No | Visual `sloplint` | **Yes (`AGENT_REPORTED_SUCCESS` strictly separated from `INDEPENDENTLY_VERIFIED`)** |
| **File Ownership Locks & Scope Enforcement (`G2_FILE_SCOPE`)** | No | Worktree only | Worktree only | No | No | **Yes (Pre-task ownership lock + post-task `git status`/`diff` realpath gate)** |
| **Explainable Policy Router & Honest Benchmarks** | No | No | Manual switch | No | No | **Yes (`QUALITY_FIRST` / `COST_FIRST` / `BALANCED` + `MEASURED`/`UNRATED` provenance)** |
| **Persistent FTS5 Memory + Secret-Scrubbed Handoffs** | No | Session chat | Thread state | Yes (SQLite + AI) | No | **Yes (SQLite FTS5, zero-LLM-cost indexing, mandatory secret redaction)** |
| **Budget Hard-Caps & Provenance Tags** | No | No | No | No | No | **Yes (`MEASURED` / `ESTIMATED` / `USER_CONFIGURED` / `UNKNOWN` + auto-pause)** |
| **Zero Native C++ Compilation Fragility on Windows** | Yes | No (`node-pty`) | No (`ffi-rs`/`keyring`) | Partial | Yes | **Yes (Node 24 native `node:sqlite`, `shell: false` spawn, pure TS core)** |
| **Telemetry OFF by Default & `Apache-2.0` License** | `MIT` | `MIT` | `MIT` + Trademark | `Apache-2.0` (Telemetry ON) | `MIT` | **`Apache-2.0`, Telemetry strictly OFF by default, zero cloud lock-in** |
