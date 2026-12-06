CREATE TABLE IF NOT EXISTS schema_migrations (
  version       INTEGER PRIMARY KEY,
  name          TEXT    NOT NULL,
  checksum_hex  TEXT    NOT NULL,
  applied_at    INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS projects (
  id              TEXT    PRIMARY KEY,
  name            TEXT    NOT NULL,
  root_realpath   TEXT    NOT NULL UNIQUE,
  default_branch  TEXT    NOT NULL,
  isolation_tier  TEXT    NOT NULL DEFAULT 'T1_RESTRICTED_ENV',
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS agent_profiles (
  id                  TEXT    PRIMARY KEY,
  display_name        TEXT    NOT NULL,
  adapter_id          TEXT    NOT NULL,
  provider            TEXT    NOT NULL,
  model               TEXT,
  roles_json          TEXT    NOT NULL,
  enabled             INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  max_concurrent      INTEGER NOT NULL DEFAULT 1 CHECK (max_concurrent >= 1),
  cost_model_json     TEXT    NOT NULL,
  settings_json       TEXT    NOT NULL,
  cooldown_until      INTEGER,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS workflow_runs (
  id                  TEXT    PRIMARY KEY,
  project_id          TEXT    NOT NULL REFERENCES projects(id),
  workflow_id         TEXT,
  goal                TEXT    NOT NULL,
  status              TEXT    NOT NULL CHECK (status IN ('RUNNING','COMPLETED','FAILED','BLOCKED','CANCELLED','AWAITING_APPROVAL')),
  isolation_tier      TEXT    NOT NULL,
  base_branch         TEXT    NOT NULL,
  base_commit_sha     TEXT    NOT NULL,
  integration_branch  TEXT    NOT NULL,
  landed_commit_sha   TEXT,
  started_at          INTEGER NOT NULL,
  ended_at            INTEGER
) STRICT;

CREATE TABLE IF NOT EXISTS tasks (
  id                    TEXT    PRIMARY KEY,
  project_id            TEXT    NOT NULL REFERENCES projects(id),
  workflow_run_id       TEXT    NOT NULL REFERENCES workflow_runs(id),
  key                   TEXT    NOT NULL,
  spec_json             TEXT    NOT NULL,
  spec_hash             TEXT    NOT NULL,
  state                 TEXT    NOT NULL CHECK (state IN (
    'CREATED','PLANNED','QUEUED','ASSIGNED','RUNNING','BLOCKED','RETRYING',
    'REVIEWING','VERIFYING','AWAITING_APPROVAL','COMPLETED','FAILED','CANCELLED'
  )),
  version               INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
  fencing_seq           INTEGER NOT NULL DEFAULT 0 CHECK (fencing_seq >= 0),
  attempt               INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  manual_requeue_count  INTEGER NOT NULL DEFAULT 0 CHECK (manual_requeue_count >= 0),
  priority              INTEGER NOT NULL DEFAULT 50,
  effective_priority    INTEGER NOT NULL DEFAULT 50,
  critical_path_len     INTEGER NOT NULL DEFAULT 0,
  created_seq           INTEGER NOT NULL,
  assigned_agent_id     TEXT    REFERENCES agent_profiles(id),
  lease_id              TEXT,
  verification_level    TEXT    CHECK (verification_level IS NULL OR verification_level IN (
    'AGENT_REPORTED_SUCCESS','PROCESS_EXITED_OK','TESTS_PASSED','INDEPENDENTLY_VERIFIED','HUMAN_APPROVED'
  )),
  blocked_reason        TEXT,
  last_error_json       TEXT,
  retry_not_before      INTEGER,
  cancel_requested_at   INTEGER,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,
  UNIQUE (workflow_run_id, key)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_tasks_sched
  ON tasks(state, effective_priority DESC, critical_path_len DESC, created_seq ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_tasks_run ON tasks(workflow_run_id, state);

CREATE TABLE IF NOT EXISTS dag_edges (
  workflow_run_id  TEXT NOT NULL REFERENCES workflow_runs(id),
  from_task_id     TEXT NOT NULL REFERENCES tasks(id),
  to_task_id       TEXT NOT NULL REFERENCES tasks(id),
  kind             TEXT NOT NULL DEFAULT 'HARD' CHECK (kind IN ('HARD', 'CONDITIONAL')),
  condition_json   TEXT,
  PRIMARY KEY (from_task_id, to_task_id),
  CHECK (from_task_id <> to_task_id)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_dag_edges_to ON dag_edges(to_task_id);

CREATE TABLE IF NOT EXISTS leases (
  task_id             TEXT    PRIMARY KEY REFERENCES tasks(id),
  id                  TEXT    NOT NULL UNIQUE,
  worker_id           TEXT    NOT NULL,
  process_id          INTEGER NOT NULL,
  process_started_at  INTEGER NOT NULL,
  fencing_token       INTEGER NOT NULL CHECK (fencing_token > 0),
  acquired_at         INTEGER NOT NULL,
  heartbeat_at        INTEGER NOT NULL,
  expires_at          INTEGER NOT NULL,
  ttl_ms              INTEGER NOT NULL CHECK (ttl_ms >= 5000)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_leases_expires ON leases(expires_at);

CREATE TABLE IF NOT EXISTS attempts (
  id                   TEXT    PRIMARY KEY,
  task_id              TEXT    NOT NULL REFERENCES tasks(id),
  attempt              INTEGER NOT NULL CHECK (attempt >= 1),
  idempotency_key      TEXT    NOT NULL UNIQUE,
  agent_id             TEXT    NOT NULL REFERENCES agent_profiles(id),
  session_id           TEXT,
  worktree_id          TEXT,
  base_commit          TEXT    NOT NULL,
  checkpoint_commit    TEXT,
  agent_pid            INTEGER,
  agent_pid_started_at INTEGER,
  exit_code            INTEGER,
  exit_signal          TEXT,
  outcome              TEXT    NOT NULL CHECK (outcome IN ('IN_PROGRESS','EXITED','CRASHED','TIMED_OUT','CANCELLED','LEASE_LOST')),
  started_at           INTEGER,
  ended_at             INTEGER,
  UNIQUE (task_id, attempt)
) STRICT;

CREATE TABLE IF NOT EXISTS events (
  seq              INTEGER PRIMARY KEY AUTOINCREMENT,
  id               TEXT    NOT NULL UNIQUE,
  type             TEXT    NOT NULL,
  schema_version   INTEGER NOT NULL DEFAULT 1,
  occurred_at      INTEGER NOT NULL,
  project_id       TEXT    NOT NULL REFERENCES projects(id),
  workflow_run_id  TEXT,
  task_id          TEXT,
  actor_json       TEXT    NOT NULL,
  payload_json     TEXT    NOT NULL,
  trust            TEXT    NOT NULL CHECK (trust IN ('CONTROL_PLANE','UNTRUSTED_REPO','UNTRUSTED_AGENT_OUTPUT','UNTRUSTED_EXTERNAL')),
  prev_hash        TEXT    NOT NULL,
  hash             TEXT    NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_events_run_seq ON events(workflow_run_id, seq);
CREATE INDEX IF NOT EXISTS idx_events_task_seq ON events(task_id, seq);

CREATE TRIGGER IF NOT EXISTS trg_events_no_update
BEFORE UPDATE ON events
BEGIN
  SELECT RAISE(ABORT, 'events table is append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_events_no_delete
BEFORE DELETE ON events
BEGIN
  SELECT RAISE(ABORT, 'events table is append-only');
END;

CREATE TABLE IF NOT EXISTS checkpoints (
  id               TEXT    PRIMARY KEY,
  project_id       TEXT    NOT NULL REFERENCES projects(id),
  workflow_run_id  TEXT,
  kind             TEXT    NOT NULL CHECK (kind IN ('PERIODIC','RUN_BOUNDARY','BUDGET_PAUSE','MANUAL','PRE_LANDING')),
  last_event_seq   INTEGER NOT NULL,
  last_event_hash  TEXT    NOT NULL,
  tasks_digest     TEXT    NOT NULL,
  snapshot_json    TEXT    NOT NULL,
  created_at       INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS artifacts (
  id          TEXT    PRIMARY KEY,
  project_id  TEXT    NOT NULL REFERENCES projects(id),
  task_id     TEXT    REFERENCES tasks(id),
  attempt_id  TEXT    REFERENCES attempts(id),
  kind        TEXT    NOT NULL,
  rel_path    TEXT    NOT NULL,
  sha256      TEXT    NOT NULL,
  bytes       INTEGER NOT NULL CHECK (bytes >= 0),
  trust       TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  UNIQUE (task_id, attempt_id, kind, sha256)
) STRICT;

CREATE TABLE IF NOT EXISTS verifications (
  id                  TEXT    PRIMARY KEY,
  task_id             TEXT    NOT NULL REFERENCES tasks(id),
  attempt_id          TEXT    NOT NULL REFERENCES attempts(id),
  gates_json          TEXT    NOT NULL,
  final_decision      TEXT    NOT NULL CHECK (final_decision IN ('ACCEPT','REWORK','REJECT')),
  verification_level  TEXT    NOT NULL CHECK (verification_level IN (
    'AGENT_REPORTED_SUCCESS','PROCESS_EXITED_OK','TESTS_PASSED','INDEPENDENTLY_VERIFIED','HUMAN_APPROVED'
  )),
  required_level      TEXT    NOT NULL,
  rework_instructions TEXT,
  report_sha256       TEXT    NOT NULL,
  decided_at          INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS approvals (
  id                         TEXT    PRIMARY KEY,
  project_id                 TEXT    NOT NULL REFERENCES projects(id),
  workflow_run_id            TEXT    NOT NULL REFERENCES workflow_runs(id),
  task_id                    TEXT    NOT NULL REFERENCES tasks(id),
  kind                       TEXT    NOT NULL CHECK (kind IN ('PERMISSION_GRANT','COMPLETION_SIGNOFF','WORKFLOW_GATE','ISOLATION_DOWNGRADE')),
  requested_permissions_json TEXT    NOT NULL,
  reason                     TEXT    NOT NULL,
  diff_artifact_id           TEXT,
  verification_id            TEXT,
  status                     TEXT    NOT NULL CHECK (status IN ('PENDING','APPROVED','REWORK_REQUESTED','DENIED','EXPIRED')),
  decided_by_json            TEXT,
  decision_note              TEXT,
  requested_at               INTEGER NOT NULL,
  expires_at                 INTEGER NOT NULL,
  decided_at                 INTEGER
) STRICT;

CREATE TABLE IF NOT EXISTS routing_decisions (
  id              TEXT    PRIMARY KEY,
  task_id         TEXT    NOT NULL REFERENCES tasks(id),
  role            TEXT    NOT NULL,
  policy          TEXT    NOT NULL,
  chosen_agent_id TEXT,
  decision_json   TEXT    NOT NULL,
  inputs_digest   TEXT    NOT NULL,
  decided_at      INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS benchmark_runs (
  id                  TEXT    PRIMARY KEY,
  case_id             TEXT    NOT NULL,
  category            TEXT    NOT NULL,
  agent_id            TEXT    NOT NULL REFERENCES agent_profiles(id),
  adapter_version     TEXT    NOT NULL,
  model               TEXT,
  duration_ms         INTEGER NOT NULL,
  final_decision      TEXT    NOT NULL,
  verification_level  TEXT    NOT NULL,
  gate_outcomes_json  TEXT    NOT NULL,
  usage_json          TEXT    NOT NULL,
  success             INTEGER NOT NULL CHECK (success IN (0, 1)),
  is_demo             INTEGER NOT NULL DEFAULT 0 CHECK (is_demo IN (0, 1)),
  started_at          INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_bench_agent_cat ON benchmark_runs(agent_id, category, is_demo);

CREATE TABLE IF NOT EXISTS worktrees (
  id                TEXT    PRIMARY KEY,
  project_id        TEXT    NOT NULL REFERENCES projects(id),
  workflow_run_id   TEXT    NOT NULL REFERENCES workflow_runs(id),
  task_id           TEXT    NOT NULL REFERENCES tasks(id),
  attempt_id        TEXT    NOT NULL REFERENCES attempts(id),
  path              TEXT    NOT NULL,
  branch_name       TEXT    NOT NULL UNIQUE,
  base_branch       TEXT    NOT NULL,
  base_commit_sha   TEXT    NOT NULL,
  head_commit_sha   TEXT,
  landed_commit_sha TEXT,
  isolation_tier    TEXT    NOT NULL,
  state             TEXT    NOT NULL CHECK (state IN ('PROVISIONING','ACTIVE','FROZEN','LANDED','DISCARDED','CONFLICTED')),
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS ownership_locks (
  workflow_run_id TEXT    NOT NULL REFERENCES workflow_runs(id),
  task_id         TEXT    NOT NULL REFERENCES tasks(id),
  lease_id        TEXT    NOT NULL,
  mode            TEXT    NOT NULL CHECK (mode IN ('READ','WRITE')),
  glob            TEXT    NOT NULL,
  acquired_at     INTEGER NOT NULL,
  PRIMARY KEY (workflow_run_id, task_id, mode, glob)
) STRICT;

CREATE TABLE IF NOT EXISTS memory_entries (
  row_id              INTEGER PRIMARY KEY AUTOINCREMENT,
  id                  TEXT    NOT NULL UNIQUE,
  project_id          TEXT    NOT NULL REFERENCES projects(id),
  category            TEXT    NOT NULL,
  scope               TEXT    NOT NULL CHECK (scope IN ('PROJECT','WORKFLOW_RUN','TASK')),
  workflow_run_id     TEXT,
  task_id             TEXT,
  key                 TEXT    NOT NULL,
  version             INTEGER NOT NULL CHECK (version >= 1),
  supersedes_version  INTEGER,
  title               TEXT    NOT NULL,
  body                TEXT    NOT NULL,
  summary_compressed  TEXT,
  tags_text           TEXT    NOT NULL,
  source_refs_json    TEXT    NOT NULL,
  trust               TEXT    NOT NULL,
  token_estimate      INTEGER NOT NULL,
  content_sha256      TEXT    NOT NULL,
  created_by_json     TEXT    NOT NULL,
  created_at          INTEGER NOT NULL,
  deleted_at          INTEGER,
  UNIQUE (project_id, scope, key, version)
) STRICT;

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  title,
  body,
  summary_compressed,
  tags_text,
  content='memory_entries',
  content_rowid='row_id',
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS handoff_packages (
  id              TEXT    PRIMARY KEY,
  project_id      TEXT    NOT NULL REFERENCES projects(id),
  workflow_run_id TEXT    NOT NULL REFERENCES workflow_runs(id),
  task_id         TEXT    NOT NULL REFERENCES tasks(id),
  from_attempt    INTEGER NOT NULL,
  to_attempt      INTEGER NOT NULL,
  reason          TEXT    NOT NULL,
  package_json    TEXT    NOT NULL,
  package_sha256  TEXT    NOT NULL,
  created_at      INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS budget_policies (
  id                          TEXT    PRIMARY KEY,
  project_id                  TEXT    NOT NULL REFERENCES projects(id),
  scope                       TEXT    NOT NULL CHECK (scope IN ('PROJECT','WORKFLOW_RUN','TASK','AGENT')),
  target_id                   TEXT    NOT NULL,
  hard_cap_usd                REAL,
  soft_warn_ratio             REAL    NOT NULL DEFAULT 0.8,
  hard_cap_tokens             INTEGER,
  on_hard_cap                 TEXT    NOT NULL DEFAULT 'AUTO_PAUSE_CHECKPOINT',
  count_estimated_towards_cap INTEGER NOT NULL DEFAULT 1 CHECK (count_estimated_towards_cap IN (0, 1)),
  created_at                  INTEGER NOT NULL,
  updated_at                  INTEGER NOT NULL,
  UNIQUE (project_id, scope, target_id)
) STRICT;

CREATE TABLE IF NOT EXISTS budget_ledger (
  id               TEXT    PRIMARY KEY,
  project_id       TEXT    NOT NULL REFERENCES projects(id),
  workflow_run_id  TEXT    NOT NULL REFERENCES workflow_runs(id),
  task_id          TEXT    NOT NULL REFERENCES tasks(id),
  attempt_id       TEXT    NOT NULL UNIQUE REFERENCES attempts(id),
  agent_id         TEXT    NOT NULL REFERENCES agent_profiles(id),
  input_tokens     INTEGER,
  output_tokens    INTEGER,
  cost_usd         REAL,
  provenance       TEXT    NOT NULL CHECK (provenance IN ('MEASURED','ESTIMATED','USER_CONFIGURED','UNKNOWN')),
  calculation_note TEXT    NOT NULL,
  recorded_at      INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS installed_skills (
  id               TEXT    PRIMARY KEY,
  version          TEXT    NOT NULL,
  trust_tier       TEXT    NOT NULL CHECK (trust_tier IN ('BUILTIN','LOCAL_VERIFIED','EXTERNAL_PINNED','UNVERIFIED')),
  manifest_json    TEXT    NOT NULL,
  manifest_sha256  TEXT    NOT NULL,
  installed_at     INTEGER NOT NULL
) STRICT;
