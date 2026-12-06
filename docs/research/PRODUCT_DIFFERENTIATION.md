# NexaForge — Product Positioning & Engineering Differentiation

> **Tagline**: *"One project. Multiple AI agents. Verifiable results."*  
> **Category Positioning**: *"Kubernetes for AI Coding Agents"* — Local-first, open-source (`Apache-2.0`), deterministic multi-agent orchestration and verification control plane.

---

## 1. Strategic Thesis: Why AI Coding Needs a Deterministic Control Plane

Between 2024 and 2026, AI coding tools evolved from inline autocomplete into powerful terminal and IDE agents (`Codex CLI`, `Claude Code`, `Antigravity`, `Gemini CLI`, `OpenCode`, `Cursor`, local `Ollama` models). Yet software engineering teams attempting to run **multiple agents on real production repositories** immediately hit a structural wall:

* **Single-agent CLIs** optimize for one interactive conversation at a time inside one vendor's billing silo.
* **Prompt-only frameworks** (`superpowers`, raw `SKILL.md` packs) advise agents to write tests and verify work, but rely on the **same probabilistic LLM** to police itself—failing silently under context pressure, hallucination, or prompt injection.
* **Multi-thread chat GUIs** (`orca`, `t3code`) give humans nicer tabs and Git worktrees, but still leave **dependency scheduling, scope enforcement, cross-agent handoff scrubbing, regression testing, and merge safety** entirely on the human operator's shoulders.

**NexaForge solves the control-plane gap.** Just as Kubernetes separates container execution from deterministic scheduling, health probes, resource quotas, and rollout gates, **NexaForge separates probabilistic AI code generation from deterministic DAG scheduling, workspace isolation, budget governance, and 8-gate evidence-driven verification.**

```mermaid
flowchart LR
    Goal["Engineering Mission / Goal"] --> Planner["Deterministic DAG & Lease Scheduler<br/>(13 TaskStates, SQLite WAL)"]
    Planner --> Router["Forge Router<br/>(QUALITY_FIRST / COST_FIRST / BALANCED)"]
    Router --> Workspaces["Forge Workspace<br/>(Git Worktrees + File Ownership Locks)"]
    Workspaces --> Adapters["Multi-Vendor Adapters<br/>(Codex, Antigravity, Claude, Gemini, OpenCode, Cursor, Ollama, Mock)"]
    Adapters --> Verify["Forge Verify: 8 Mandatory Gates<br/>(Execution -> Scope -> Tests -> Regression -> Security -> Review -> Criteria -> Decision)"]
    Verify -->|ACCEPT + Evidence| Done["INDEPENDENTLY_VERIFIED / HUMAN_APPROVED<br/>(Audit Report + Clean Diff)"]
    Verify -->|REWORK + Diagnostics| Planner
```

---

## 2. Mapping the 10 Core Industry Pain Points to NexaForge Solutions

### Pain Point 1: Vendor Lock-In & Fragmented Agent Silos
* **Industry Failure**: Teams pay for OpenAI Codex, Anthropic Claude Code, Google Gemini/Antigravity, Cursor, and local GPUs (Ollama), yet each tool traps prompts, skills, session history, and workflows in incompatible CLIs and config formats.
* **NexaForge Solution**: **Unified 10-Method Adapter SDK (`@nexaforge/sdk`)** supporting `codex`, `antigravity` (CLI + ACP), `claude-code`, `gemini`, `opencode`, `cursor`, `ollama`, and `mock` side-by-side in a single mission DAG—using the user's existing local logins and API keys with **zero token resale markup** and honest `Unsupported` capability flags.

### Pain Point 2: "Trust Me, It Works" — False Completion & Unverified Agent Claims
* **Industry Failure**: Coding agents routinely exit with code `0` and confidently announce *"All bugs are fixed and tests pass!"* while tests were never run, assertions were deleted, or unrelated modules broke. Existing orchestrators conflate `process exit 0` with `task completed`.
* **NexaForge Solution**: **Forge Verify ("No evidence, no completion")**. NexaForge enforces **5 strictly ordered, non-conflatable `VerificationLevel` tiers**:
  1. `AGENT_REPORTED_SUCCESS` *(ordinal 0 — never sufficient for `COMPLETED`)*
  2. `PROCESS_EXITED_OK` *(ordinal 1 — never sufficient for `COMPLETED`)*
  3. `TESTS_PASSED` *(ordinal 2)*
  4. `INDEPENDENTLY_VERIFIED` *(ordinal 3 — minimum required for `COMPLETED`)*
  5. `HUMAN_APPROVED` *(ordinal 4 — required for `HIGH` / `CRITICAL` risk tasks)*
  Every task must clear **8 deterministic Verification Gates** (`G1_EXECUTION_PROOF`, `G2_FILE_SCOPE`, `G3_TEST_EXECUTION`, `G4_REGRESSION`, `G5_SECURITY_SCAN`, `G6_INDEPENDENT_REVIEW`, `G7_ACCEPTANCE_CRITERIA`, `G8_FINAL_DECISION`) executed by NexaForge's non-LLM Verifier before the state machine permits transition to `COMPLETED`.

### Pain Point 3: Parallel Agents Overwriting Each Other's Files & Causing Silent Merge Disasters
* **Industry Failure**: Running 3 agents concurrently in the same working tree corrupts uncommitted edits, causes race conditions in test runs, and leaves broken half-edits when one agent fails.
* **NexaForge Solution**: **Forge Workspace (`@nexaforge/workspace`) + Gate 2 (`G2_FILE_SCOPE`)**. Every parallel task runs in a dedicated Git worktree (`nexaforge/task-<id>-a<n>`) governed by pre-declared **`FILE_OWNERSHIP` locks** (`exclusive-write` vs `shared-read`). Before landing, `G2_FILE_SCOPE` validates `git status --porcelain=v2 -z` and canonical realpaths (`fs.realpathSync.native`) against the task's allowed scope (`E_SCOPE_VIOLATION` / `E_PATH_ESCAPE`), and pre-merge conflict detection catches overlapping diffs (`E_MERGE_CONFLICT`) before touching the target branch.

### Pain Point 4: Fragile LLM-Driven Loops Instead of Deterministic Crash-Safe Scheduling
* **Industry Failure**: Most "multi-agent frameworks" use a supervisor LLM in an `while(true)` memory loop to decide what runs next. If the terminal closes, the laptop reboots, or two workers race, state vanishes or tasks execute twice.
* **NexaForge Solution**: **Deterministic 13-State SQLite State Machine & DAG Scheduler (`@nexaforge/scheduler`)**.
  * Exact states: `CREATED`, `PLANNED`, `QUEUED`, `ASSIGNED`, `RUNNING`, `BLOCKED`, `RETRYING`, `REVIEWING`, `VERIFYING`, `AWAITING_APPROVAL`, `COMPLETED`, `FAILED`, `CANCELLED`.
  * Cycle detection (`E_DAG_CYCLE`) at plan validation time.
  * Atomic lease acquisition via `BEGIN IMMEDIATE` optimistic concurrency (`version` CAS + 30s lease TTL + 10s heartbeat + `idempotency_key = sha256(task_id|attempt|input_hash)`).
  * Deterministic crash recovery from `.nexaforge/state/nexaforge.db` without re-running `COMPLETED` nodes or stranding `RUNNING` leases.

### Pain Point 5: Blind Model Selection & Fake "Marketing Leaderboard" Benchmarks
* **Industry Failure**: Users either hardcode their most expensive frontier model for trivial doc edits or rely on static internet leaderboards that do not reflect their own codebase, stack, or cost constraints.
* **NexaForge Solution**: **Explainable Forge Router (`@nexaforge/router`) + Provenance-Tagged Forge Benchmark (`@nexaforge/benchmark`)**.
  * Built-in policies (`QUALITY_FIRST`, `COST_FIRST`, `BALANCED`, plus custom rule weights) produce an auditable JSON score breakdown explaining *why* Agent X won a task (capability match, measured pass rate across 13 task categories, latency, cost, and health).
  * Every benchmark score carries mandatory provenance: **`MEASURED`**, **`UNRATED`**, **`INSUFFICIENT_DATA`**, or **`DEMO`**—never fabricating fake ratings for unmeasured adapters.

### Pain Point 6: Cross-Session Amnesia & Secret-Leaking Agent Handoffs
* **Industry Failure**: Starting a new agent session or switching from Claude Code to Codex mid-feature loses architectural context, causing the second agent to repeat rejected approaches—or worse, copy-pasting raw session logs leaks `.env` API keys and bearer tokens across providers.
* **NexaForge Solution**: **Forge Memory (`@nexaforge/memory`) + Secret-Scrubbed Handoff Packages**.
  * Local SQLite **FTS5** full-text memory indexed across structured categories (`architecture`, `conventions`, `known_bugs`, `decisions`, `handoffs`) with versioning, compression, and zero background LLM observer tax.
  * When `E_QUOTA_EXHAUSTED` or multi-stage routing hands a task from Provider A to Provider B, NexaForge compiles a structured **Handoff Package** (goal, completed steps, git diff summary, failing test output, remaining criteria) passed through `@nexaforge/security`'s high-precision **Secret Redactor** before persistence or cross-provider transmission.

### Pain Point 7: Runaway Token Bills & Mid-Mission Quota Exhaustion
* **Industry Failure**: Autonomous loops burn $50+ in runaway retries on a stuck test, or crash an entire 2-hour workflow at step 9/10 when one provider hits a rate/quota limit.
* **NexaForge Solution**: **Forge Budget (`@nexaforge/budget`) + Compliant Fallback Routing**.
  * Per-task and per-mission USD/token ceilings with honest provenance tags (`MEASURED`, `ESTIMATED`, `USER_CONFIGURED`, `UNKNOWN`).
  * Automatic checkpoint & pause (`AWAITING_APPROVAL` / `E_BUDGET_EXCEEDED`) before exceeding hard caps.
  * Compliant fallback on `E_QUOTA_EXHAUSTED` to an alternative user-authorized local CLI or local `Ollama` model—strictly respecting vendor Terms of Service without credential rotation tricks or quota circumvention.

### Pain Point 8: Prompt Injection & Unsafe Third-Party Skills
* **Industry Failure**: Cloning an untrusted repository whose `README.md`, issue text, or test output contains hidden prompt-injection instructions can trick an agent into exfiltrating `~/.ssh` keys or running destructive commands; similarly, unverified community `SKILL.md` bundles can run arbitrary scripts silently.
* **NexaForge Solution**: **Control-Plane Trust Separation + Capability-Gated Forge Skills (`@nexaforge/security` & `@nexaforge/skills`)**.
  * Untrusted inputs (`UNTRUSTED_REPO`, `UNTRUSTED_AGENT_OUTPUT`, `UNTRUSTED_EXTERNAL`) are strictly isolated from `CONTROL_PLANE` transitions—an LLM **cannot** approve its own verification gate, widen its own `fileScope`, or grant itself permissions.
  * Every skill requires a SHA-256 checksum-verified manifest (`E_CHECKSUM_MISMATCH`) and explicit default-deny permissions (`fs:read`, `fs:write`, `proc:exec`, `net:outbound`, `git:write`, `env:read`), pausing in `AWAITING_APPROVAL` for high-risk/network/destructive operations.

### Pain Point 9: Broken Windows Developer Experience & Native C++ Compilation Hell
* **Industry Failure**: Many OSS agent tools are written macOS/Linux-first—assuming `bash`, `/tmp`, POSIX signals, and `node-gyp` C++ compilation (`better-sqlite3`, `node-pty`), failing immediately on Windows PowerShell 5.1, spaces in paths, `.ps1` execution policies, or orphaned child processes locking Git worktree files.
* **NexaForge Solution**: **Windows-First Cross-Platform Engineering**.
  * Built on Node 24 native `node:sqlite` (zero `node-gyp` compilation).
  * Safe `win32` `.exe`/`.cmd` resolution with `stdin` prompt piping (immune to `.ps1` `ExecutionPolicy` errors and `cmd.exe` injection).
  * Deterministic `taskkill /T /F` process-tree cleanup, `fs.realpathSync.native` drive/junction normalization, `git -c core.longpaths=true`, and explicit WAL handle closing.

### Pain Point 10: Opaque Black-Box Execution vs. AI-Slop Dashboards
* **Industry Failure**: Developers are forced to choose between scrolling raw 10,000-line terminal logs or flashy demo dashboards filled with hardcoded mock charts, rainbow gradients, and zero real auditability.
* **NexaForge Solution**: **Dual-Surface Operational Craft (`Forge CLI` + `Forge Studio`)**.
  * **Forge CLI (`apps/cli`)**: 18 deterministic subcommands with `--json` output and semantic exit codes for power users, CI pipelines, and outer automation.
  * **Forge Studio (`apps/web` + `apps/desktop`)**: 14 real-time operational views (Mission Control, interactive DAG Graph, Agent Fleet, Live Stream Logs, Git Diff & Worktree Inspector, 8-Gate Verification Evidence Explorer, Benchmark Matrix, Memory FTS5 Browser, Budget Ledger, Skills Registry, Security Audit Log) powered by loopback SSE (`127.0.0.1:7420`), crafted to Hallmark anti-slop standards with **zero fake production numbers**.

---

## 3. Competitive Positioning Summary

| Positioning Axis | Single-Vendor CLIs (`Claude Code`, `Codex`, `Gemini`) | Prompt Methodologies (`Superpowers`, `Skills`) | Multi-Agent Chat IDEs (`Orca`, `T3 Code`) | **NexaForge** |
|---|---|---|---|---|
| **Primary Abstraction** | Single interactive agent session | Markdown prompt instructions | Multi-thread chat & terminal tabs | **Mission DAG + Leases + 8 Verification Gates** |
| **Who Enforces Quality?** | The coding LLM itself | The coding LLM itself | Human reading diffs manually | **Deterministic Non-LLM Verifier (`G1`–`G8`)** |
| **Vendor Neutrality** | Locked to 1 vendor | Multi-harness prompts | Multi-CLI threads | **Policy Router + Handoff Packages across 8 Adapters** |
| **Completion Semantics** | Exit `0` = Done | Prompt checklist = Done | Thread idle = Done | **Evidence Bundle + `INDEPENDENTLY_VERIFIED` = Done** |
| **Privacy & Cost Control** | Cloud telemetry / single billing | N/A | Local threads, no hard budget caps | **100% Local SQLite, Telemetry OFF, Hard Budget Caps** |

---

## 4. Non-Goals (Keeping NexaForge Sharp & Honest)

To remain rock-solid, trustworthy infrastructure, Wave 0 explicitly defines what NexaForge **is NOT**:
1. **Not a Token Reseller or Proxy SaaS**: NexaForge never intercepts billing, never resells API credits, and never requires creating a "NexaForge Cloud" account.
2. **Not a Replacement for Agent Intelligence**: NexaForge does not train LLMs; it orchestrates, constrains, routes, and verifies the best cloud and local coding agents available.
3. **Not a Kernel/VM Hypervisor by Default**: NexaForge states transparently that Git worktrees isolate working copies rather than kernel syscalls, providing layered process permissions, CLI `--sandbox` integration, and optional container hooks without false security marketing.
4. **Not an Offensive Hacking Tool**: Security Gate `G5_SECURITY_SCAN` is strictly defensive and confined to the user's local target workspace.
