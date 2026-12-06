# NexaForge Quickstart Guide

This walkthrough takes you from a brand-new Git repository to a completed, 8-gate-verified multi-agent workflow run, FTS5 memory query, tamper-evident SHA-256 audit export, and live **Forge Studio** check—all locally and without requiring any cloud API keys.

> **Prerequisite:** You have cloned and built NexaForge (`pnpm install --frozen-lockfile` and `pnpm build` in the NexaForge repository root). See [`INSTALLATION.md`](./INSTALLATION.md) if you have not built the workspace yet.

---

## Step 1: Create a Clean Scratch Git Repository

NexaForge orchestrates real Git worktrees, so every target project must be an initialized Git repository with at least one commit.

### Windows PowerShell 5.1 / 7
```powershell
# Run from the built NexaForge repository root:
$NF_CLI = Join-Path (Get-Location) "apps\cli\dist\bin.js"
$DEMO_REPO = Join-Path ([System.IO.Path]::GetTempPath()) "nexaforge-quickstart-demo"
if (Test-Path $DEMO_REPO) { Remove-Item -Recurse -Force $DEMO_REPO }
New-Item -ItemType Directory -Force -Path $DEMO_REPO | Out-Null

git -C $DEMO_REPO init -b main
git -C $DEMO_REPO config user.email "dev@example.local"
git -C $DEMO_REPO config user.name "Quickstart Developer"
Set-Content -Path (Join-Path $DEMO_REPO "README.md") -Value "# Sample Service" -Encoding UTF8
git -C $DEMO_REPO add README.md
git -C $DEMO_REPO commit -m "chore: bootstrap repository"
```

### Linux & macOS (bash / zsh)
```bash
# Run from the built NexaForge repository root:
NF_CLI="$(pwd)/apps/cli/dist/bin.js"
DEMO_REPO="$(mktemp -d)"

git -C "$DEMO_REPO" init -b main
git -C "$DEMO_REPO" config user.email "dev@example.local"
git -C "$DEMO_REPO" config user.name "Quickstart Developer"
printf "# Sample Service\n" > "$DEMO_REPO/README.md"
git -C "$DEMO_REPO" add README.md
git -C "$DEMO_REPO" commit -m "chore: bootstrap repository"
```

*(In the steps below, PowerShell uses `$NF_CLI` / `$DEMO_REPO`; in bash/zsh, wrap them as `"$NF_CLI"` / `"$DEMO_REPO"`.)*

---

## Step 2: Initialize NexaForge & Run `doctor`

Initialize `.nexaforge/config.json` and the local SQLite WAL + FTS5 database inside the target repository, then verify host readiness:

```powershell
node $NF_CLI init --dir $DEMO_REPO
node $NF_CLI doctor --dir $DEMO_REPO
node $NF_CLI agents list --include-mock
```

What happened:
- `init` created `.nexaforge/config.json` and `.nexaforge/state/nexaforge.db` (`WAL` journal mode + `STRICT` tables + `FTS5` virtual index).
- `doctor` verified your Node.js `>= 24` version, `node:sqlite` WAL + FTS5 health, Git version, non-elevated user account, and installed host CLIs.
- `agents list --include-mock` listed discovered host adapters alongside the deterministic `mock` adapter (`DEMO_TEST` tier).

---

## Step 3: Inspect Built-In Workflows & Preview the DAG (`plan`)

NexaForge ships with 10 built-in multi-agent DAG workflows and 4 SHA-256 checksum-pinned skills:

```powershell
node $NF_CLI workflows list
node $NF_CLI skills list --dir $DEMO_REPO
node $NF_CLI plan "Review repository architecture and security boundaries" --workflow code-review --dir $DEMO_REPO
```

`plan` compiles the `code-review` workflow (5 nodes: `diff-scope-mapping` -> parallel `correctness-and-logic-review`, `security-boundary-review`, `test-coverage-adequacy-review` -> `synthesis-review-report`), runs Kahn cycle detection, computes critical-path priorities, and prints the topological execution plan without mutating your Git branches.

---

## Step 4: Execute a Verified Run with 8-Gate Verification (`run`)

Execute a deterministic analysis run end-to-end using `--mode analysis-only --allow-mock --allow-dirty` (`--allow-dirty` permits running before you commit the newly generated `.nexaforge/config.json`; if real coding CLIs such as `codex` or `agy` are installed on your `PATH`, `ForgeRouter` prioritizes them automatically—or falls back to `mock` when no cloud CLIs are on `PATH`):

```powershell
node $NF_CLI run "Review repository architecture and security boundaries" --mode analysis-only --allow-mock --allow-dirty --dir $DEMO_REPO
```

During execution, NexaForge:
1. Creates an integration branch `nexaforge/integration/<wfr_id>` without dirtying `main`.
2. Dispatches parallel tasks in isolated `.nexaforge/worktrees/<wt_id>` directories under `BEGIN IMMEDIATE` SQLite leases.
3. Runs Gates `G1_EXECUTION_PROOF` through `G8_FINAL_DECISION` on every task before allowing `VERIFYING -> COMPLETED`.

---

## Step 5: Inspect Run Status, Tasks, Logs & Verification Reports

Query the persisted state machine, task list, hash-chained events, budget ledger, and verification summary:

```powershell
node $NF_CLI status --dir $DEMO_REPO
node $NF_CLI tasks list --dir $DEMO_REPO
node $NF_CLI logs --limit 20 --dir $DEMO_REPO
node $NF_CLI budget status --dir $DEMO_REPO
node $NF_CLI workspace list --dir $DEMO_REPO
```

Need machine-readable JSON for scripts or CI pipelines? Add `--json` to any command:

```powershell
node $NF_CLI status --dir $DEMO_REPO --json
```

---

## Step 6: Store & Search Project Knowledge in SQLite FTS5 (`memory`)

Add a project note (automatically scanned and redacted for secrets) and query it with BM25 full-text search:

```powershell
node $NF_CLI memory add --key "arch-auth" --title "Loopback Auth Invariant" --body "Studio binds strictly to 127.0.0.1 with CSPRNG Bearer token" --category "architecture" --tags "security,studio" --dir $DEMO_REPO
node $NF_CLI memory search "CSPRNG Bearer" --dir $DEMO_REPO
```

---

## Step 7: Export & Cryptographically Verify an Audit Bundle (`export` + `verify --audit`)

Export a self-contained, secret-redacted audit bundle for the latest workflow run and verify its SHA-256 event hash chain:

```powershell
$AUDIT_DIR = Join-Path $DEMO_REPO "audit-export"
node $NF_CLI export --out $AUDIT_DIR --dir $DEMO_REPO
node $NF_CLI verify --audit $AUDIT_DIR --dir $DEMO_REPO
```

If even a single byte of any event or manifest in `$AUDIT_DIR` is tampered with, `nexaforge verify --audit` exits non-zero with `E_CHECKSUM_MISMATCH`.

---

## Step 8: Launch Forge Studio (`dashboard` / `studio`)

Run a non-interactive loopback health check of **Forge Studio** (verifying both the REST `/api/v1/overview` endpoint and the static React 19 SPA bundle):

```powershell
node $NF_CLI dashboard --dir $DEMO_REPO --port 0 --no-open --once --json
```

To explore all 14 interactive views (`Overview`, `DAG Graph`, `Tasks`, `Task Detail`, `Verification`, `Approvals`, `Agents`, `Router`, `Benchmarks`, `Workspaces`, `Memory`, `Budget`, `Skills & Workflows`, `Audit & Settings`) live in your browser:

```powershell
node $NF_CLI dashboard --dir $DEMO_REPO
```

Press `Ctrl+C` when finished, and remove the scratch directory if desired:

```powershell
Remove-Item -Recurse -Force $DEMO_REPO
```
