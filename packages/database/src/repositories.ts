// SPDX-License-Identifier: Apache-2.0
import type {
  Attempt,
  Checkpoint,
  DagEdge,
  IsolationTier,
  Lease,
  NexaError,
  OwnershipLock,
  Task,
  TaskSpec,
  TaskState,
  TransitionReason,
  VerificationLevel,
  WorktreeRecord,
  WorktreeState,
} from '@nexaforge/contracts';
import { canonicalJsonStringify, sha256Hex } from './canonical.js';
import type { NexaDatabase } from './connection.js';

export interface ProjectRecord {
  readonly id: string;
  readonly name: string;
  readonly rootRealpath: string;
  readonly defaultBranch: string;
  readonly isolationTier: IsolationTier;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type WorkflowRunStatus =
  | 'RUNNING'
  | 'COMPLETED'
  | 'FAILED'
  | 'BLOCKED'
  | 'CANCELLED'
  | 'AWAITING_APPROVAL';

export interface WorkflowRunRecord {
  readonly id: string;
  readonly projectId: string;
  readonly workflowId: string | null;
  readonly goal: string;
  readonly status: WorkflowRunStatus;
  readonly isolationTier: IsolationTier;
  readonly baseBranch: string;
  readonly baseCommitSha: string;
  readonly integrationBranch: string;
  readonly landedCommitSha: string | null;
  readonly startedAt: string;
  readonly endedAt: string | null;
}

export interface AgentProfileRowInput {
  readonly id: string;
  readonly displayName: string;
  readonly adapterId: string;
  readonly provider: string;
  readonly model?: string | null;
  readonly roles: readonly ('AUTHOR' | 'REVIEWER' | 'ANALYST')[];
  readonly enabled?: boolean;
  readonly maxConcurrent?: number;
  readonly costModel?: Record<string, unknown>;
  readonly settings?: Record<string, unknown>;
}

export interface CreateTaskRowInput {
  readonly id: string;
  readonly projectId: string;
  readonly workflowRunId: string;
  readonly key: string;
  readonly spec: TaskSpec;
  readonly state?: TaskState;
  readonly criticalPathLen?: number;
  readonly createdSeq: number;
  readonly createdAt?: string;
}

export interface PersistedTaskRow extends Task {
  readonly effectivePriority: number;
  readonly criticalPathLen: number;
  readonly fencingSeq: number;
}

export class ProjectRepository {
  public constructor(private readonly nexaDb: NexaDatabase) {}

  public upsertProject(input: {
    readonly id: string;
    readonly name: string;
    readonly rootRealpath: string;
    readonly defaultBranch: string;
    readonly isolationTier?: IsolationTier;
    readonly nowIso?: string;
  }): ProjectRecord {
    const nowMs = input.nowIso ? Date.parse(input.nowIso) : Date.now();
    const tier: IsolationTier = input.isolationTier ?? 'T1_RESTRICTED_ENV';

    return this.nexaDb.withImmediateTransaction((db) => {
      const existing = db
        .prepare('SELECT id, created_at FROM projects WHERE root_realpath = ?')
        .get(input.rootRealpath) as { id: string; created_at: number } | undefined;

      if (existing) {
        db.prepare(
          `UPDATE projects
              SET name = ?, default_branch = ?, isolation_tier = ?, updated_at = ?
            WHERE id = ?`,
        ).run(input.name, input.defaultBranch, tier, nowMs, existing.id);
        return {
          id: existing.id,
          name: input.name,
          rootRealpath: input.rootRealpath,
          defaultBranch: input.defaultBranch,
          isolationTier: tier,
          createdAt: new Date(existing.created_at).toISOString(),
          updatedAt: new Date(nowMs).toISOString(),
        };
      }

      db.prepare(
        `INSERT INTO projects (id, name, root_realpath, default_branch, isolation_tier, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(input.id, input.name, input.rootRealpath, input.defaultBranch, tier, nowMs, nowMs);

      return {
        id: input.id,
        name: input.name,
        rootRealpath: input.rootRealpath,
        defaultBranch: input.defaultBranch,
        isolationTier: tier,
        createdAt: new Date(nowMs).toISOString(),
        updatedAt: new Date(nowMs).toISOString(),
      };
    });
  }

  public getProjectById(id: string): ProjectRecord | null {
    const row = this.nexaDb.db
      .prepare(
        'SELECT id, name, root_realpath, default_branch, isolation_tier, created_at, updated_at FROM projects WHERE id = ?',
      )
      .get(id) as
      | {
          id: string;
          name: string;
          root_realpath: string;
          default_branch: string;
          isolation_tier: string;
          created_at: number;
          updated_at: number;
        }
      | undefined;
    if (!row) {
      return null;
    }
    return {
      id: row.id,
      name: row.name,
      rootRealpath: row.root_realpath,
      defaultBranch: row.default_branch,
      isolationTier: row.isolation_tier as IsolationTier,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }

  public getProjectByRoot(rootRealpath: string): ProjectRecord | null {
    const row = this.nexaDb.db
      .prepare('SELECT id FROM projects WHERE root_realpath = ?')
      .get(rootRealpath) as { id: string } | undefined;
    return row ? this.getProjectById(row.id) : null;
  }

  public listProjects(): readonly ProjectRecord[] {
    const rows = this.nexaDb.db
      .prepare('SELECT id FROM projects ORDER BY created_at ASC')
      .all() as Array<{ id: string }>;
    return rows
      .map((r) => this.getProjectById(r.id))
      .filter((p): p is ProjectRecord => p !== null);
  }
}

export class AgentProfileRepository {
  public constructor(private readonly nexaDb: NexaDatabase) {}

  public upsertAgentProfile(input: AgentProfileRowInput, nowMs: number = Date.now()): void {
    this.nexaDb.withImmediateTransaction((db) => {
      const existing = db
        .prepare('SELECT id FROM agent_profiles WHERE id = ?')
        .get(input.id) as { id: string } | undefined;
      if (existing) {
        db.prepare(
          `UPDATE agent_profiles
              SET display_name = ?, adapter_id = ?, provider = ?, model = ?, roles_json = ?,
                  enabled = ?, max_concurrent = ?, cost_model_json = ?, settings_json = ?, updated_at = ?
            WHERE id = ?`,
        ).run(
          input.displayName,
          input.adapterId,
          input.provider,
          input.model ?? null,
          canonicalJsonStringify(input.roles),
          (input.enabled ?? true) ? 1 : 0,
          input.maxConcurrent ?? 1,
          canonicalJsonStringify(
            input.costModel ?? {
              inputUsdPerMTok: null,
              outputUsdPerMTok: null,
              flatUsdPerTask: null,
              provenance: 'UNKNOWN',
            },
          ),
          canonicalJsonStringify(input.settings ?? {}),
          nowMs,
          input.id,
        );
        return;
      }

      db.prepare(
        `INSERT INTO agent_profiles (
          id, display_name, adapter_id, provider, model, roles_json, enabled, max_concurrent,
          cost_model_json, settings_json, cooldown_until, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      ).run(
        input.id,
        input.displayName,
        input.adapterId,
        input.provider,
        input.model ?? null,
        canonicalJsonStringify(input.roles),
        (input.enabled ?? true) ? 1 : 0,
        input.maxConcurrent ?? 1,
        canonicalJsonStringify(
          input.costModel ?? {
            inputUsdPerMTok: null,
            outputUsdPerMTok: null,
            flatUsdPerTask: null,
            provenance: 'UNKNOWN',
          },
        ),
        canonicalJsonStringify(input.settings ?? {}),
        nowMs,
        nowMs,
      );
    });
  }
}

export class WorkflowRunRepository {
  public constructor(private readonly nexaDb: NexaDatabase) {}

  public createRun(input: {
    readonly id: string;
    readonly projectId: string;
    readonly workflowId?: string | null;
    readonly goal: string;
    readonly status?: WorkflowRunStatus;
    readonly isolationTier?: IsolationTier;
    readonly baseBranch: string;
    readonly baseCommitSha: string;
    readonly integrationBranch: string;
    readonly startedAt?: string;
  }): WorkflowRunRecord {
    const startedMs = input.startedAt ? Date.parse(input.startedAt) : Date.now();
    const status: WorkflowRunStatus = input.status ?? 'RUNNING';
    const tier: IsolationTier = input.isolationTier ?? 'T1_RESTRICTED_ENV';

    this.nexaDb.withImmediateTransaction((db) => {
      db.prepare(
        `INSERT INTO workflow_runs (
          id, project_id, workflow_id, goal, status, isolation_tier,
          base_branch, base_commit_sha, integration_branch, landed_commit_sha, started_at, ended_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
      ).run(
        input.id,
        input.projectId,
        input.workflowId ?? null,
        input.goal,
        status,
        tier,
        input.baseBranch,
        input.baseCommitSha,
        input.integrationBranch,
        startedMs,
      );
    });

    return {
      id: input.id,
      projectId: input.projectId,
      workflowId: input.workflowId ?? null,
      goal: input.goal,
      status,
      isolationTier: tier,
      baseBranch: input.baseBranch,
      baseCommitSha: input.baseCommitSha,
      integrationBranch: input.integrationBranch,
      landedCommitSha: null,
      startedAt: new Date(startedMs).toISOString(),
      endedAt: null,
    };
  }

  public getRunById(id: string): WorkflowRunRecord | null {
    const row = this.nexaDb.db
      .prepare(
        `SELECT id, project_id, workflow_id, goal, status, isolation_tier,
                base_branch, base_commit_sha, integration_branch, landed_commit_sha, started_at, ended_at
           FROM workflow_runs WHERE id = ?`,
      )
      .get(id) as
      | {
          id: string;
          project_id: string;
          workflow_id: string | null;
          goal: string;
          status: string;
          isolation_tier: string;
          base_branch: string;
          base_commit_sha: string;
          integration_branch: string;
          landed_commit_sha: string | null;
          started_at: number;
          ended_at: number | null;
        }
      | undefined;
    if (!row) {
      return null;
    }
    return {
      id: row.id,
      projectId: row.project_id,
      workflowId: row.workflow_id,
      goal: row.goal,
      status: row.status as WorkflowRunStatus,
      isolationTier: row.isolation_tier as IsolationTier,
      baseBranch: row.base_branch,
      baseCommitSha: row.base_commit_sha,
      integrationBranch: row.integration_branch,
      landedCommitSha: row.landed_commit_sha,
      startedAt: new Date(row.started_at).toISOString(),
      endedAt: row.ended_at !== null ? new Date(row.ended_at).toISOString() : null,
    };
  }

  public updateRunStatus(
    id: string,
    status: WorkflowRunStatus,
    options?: { readonly landedCommitSha?: string | null; readonly endedAt?: string | null },
  ): void {
    this.nexaDb.withImmediateTransaction((db) => {
      const endedMs =
        options?.endedAt !== undefined && options.endedAt !== null
          ? Date.parse(options.endedAt)
          : status === 'COMPLETED' || status === 'FAILED' || status === 'CANCELLED'
            ? Date.now()
            : null;
      db.prepare(
        `UPDATE workflow_runs
            SET status = ?,
                landed_commit_sha = COALESCE(?, landed_commit_sha),
                ended_at = COALESCE(?, ended_at)
          WHERE id = ?`,
      ).run(status, options?.landedCommitSha ?? null, endedMs, id);
    });
  }

  public listRuns(projectId?: string): readonly WorkflowRunRecord[] {
    const rows = (
      projectId
        ? this.nexaDb.db
            .prepare('SELECT id FROM workflow_runs WHERE project_id = ? ORDER BY started_at DESC')
            .all(projectId)
        : this.nexaDb.db.prepare('SELECT id FROM workflow_runs ORDER BY started_at DESC').all()
    ) as Array<{ id: string }>;
    return rows
      .map((r) => this.getRunById(r.id))
      .filter((r): r is WorkflowRunRecord => r !== null);
  }
}

interface RawTaskRow {
  readonly id: string;
  readonly project_id: string;
  readonly workflow_run_id: string;
  readonly key: string;
  readonly spec_json: string;
  readonly spec_hash: string;
  readonly state: string;
  readonly version: number;
  readonly fencing_seq: number;
  readonly attempt: number;
  readonly manual_requeue_count: number;
  readonly priority: number;
  readonly effective_priority: number;
  readonly critical_path_len: number;
  readonly created_seq: number;
  readonly assigned_agent_id: string | null;
  readonly lease_id: string | null;
  readonly verification_level: string | null;
  readonly blocked_reason: string | null;
  readonly last_error_json: string | null;
  readonly retry_not_before: number | null;
  readonly cancel_requested_at: number | null;
  readonly created_at: number;
  readonly updated_at: number;
}

function mapRawTaskRow(row: RawTaskRow): PersistedTaskRow {
  return {
    id: row.id as Task['id'],
    projectId: row.project_id as Task['projectId'],
    workflowRunId: row.workflow_run_id as Task['workflowRunId'],
    key: row.key,
    spec: JSON.parse(row.spec_json) as TaskSpec,
    specHash: row.spec_hash,
    state: row.state as TaskState,
    version: row.version,
    fencingSeq: row.fencing_seq,
    attempt: row.attempt,
    manualRequeueCount: row.manual_requeue_count,
    priority: row.priority,
    effectivePriority: row.effective_priority,
    criticalPathLen: row.critical_path_len,
    assignedAgentId: (row.assigned_agent_id ?? null) as Task['assignedAgentId'],
    leaseId: (row.lease_id ?? null) as Task['leaseId'],
    verificationLevel: (row.verification_level ?? null) as VerificationLevel | null,
    blockedReason: (row.blocked_reason ?? null) as TransitionReason | null,
    lastError: row.last_error_json !== null ? (JSON.parse(row.last_error_json) as NexaError) : null,
    retryNotBefore:
      row.retry_not_before !== null ? new Date(row.retry_not_before).toISOString() : null,
    cancelRequestedAt:
      row.cancel_requested_at !== null ? new Date(row.cancel_requested_at).toISOString() : null,
    createdSeq: row.created_seq,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

export class TaskRepository {
  public constructor(private readonly nexaDb: NexaDatabase) {}

  public createTask(input: CreateTaskRowInput): PersistedTaskRow {
    const nowMs = input.createdAt ? Date.parse(input.createdAt) : Date.now();
    const specJson = canonicalJsonStringify(input.spec);
    const specHash = sha256Hex(specJson);
    const state: TaskState = input.state ?? 'CREATED';
    const priority = input.spec.priority ?? 50;
    const criticalPathLen = input.criticalPathLen ?? 0;

    this.nexaDb.withImmediateTransaction((db) => {
      db.prepare(
        `INSERT INTO tasks (
          id, project_id, workflow_run_id, key, spec_json, spec_hash, state,
          version, fencing_seq, attempt, manual_requeue_count,
          priority, effective_priority, critical_path_len, created_seq,
          assigned_agent_id, lease_id, verification_level, blocked_reason,
          last_error_json, retry_not_before, cancel_requested_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
      ).run(
        input.id,
        input.projectId,
        input.workflowRunId,
        input.key,
        specJson,
        specHash,
        state,
        priority,
        priority,
        criticalPathLen,
        input.createdSeq,
        nowMs,
        nowMs,
      );
    });

    const created = this.getTaskById(input.id);
    if (!created) {
      throw new Error(`Failed to read back created task ${input.id}`);
    }
    return created;
  }

  public getTaskById(id: string): PersistedTaskRow | null {
    const row = this.nexaDb.db
      .prepare('SELECT * FROM tasks WHERE id = ?')
      .get(id) as unknown as RawTaskRow | undefined;
    return row ? mapRawTaskRow(row) : null;
  }

  public getTaskByKey(workflowRunId: string, key: string): PersistedTaskRow | null {
    const row = this.nexaDb.db
      .prepare('SELECT * FROM tasks WHERE workflow_run_id = ? AND key = ?')
      .get(workflowRunId, key) as unknown as RawTaskRow | undefined;
    return row ? mapRawTaskRow(row) : null;
  }

  public listTasksByRun(workflowRunId: string): readonly PersistedTaskRow[] {
    const rows = this.nexaDb.db
      .prepare('SELECT * FROM tasks WHERE workflow_run_id = ? ORDER BY created_seq ASC, id ASC')
      .all(workflowRunId) as unknown as RawTaskRow[];
    return rows.map((r) => mapRawTaskRow(r));
  }

  public listReadyQueuedTasks(workflowRunId: string, nowMs: number = Date.now()): readonly PersistedTaskRow[] {
    const rows = this.nexaDb.db
      .prepare(
        `SELECT * FROM tasks
          WHERE workflow_run_id = ?
            AND state = 'QUEUED'
            AND (retry_not_before IS NULL OR retry_not_before <= ?)
          ORDER BY effective_priority DESC, critical_path_len DESC, created_seq ASC, id ASC`,
      )
      .all(workflowRunId, nowMs) as unknown as RawTaskRow[];
    return rows.map((r) => mapRawTaskRow(r));
  }

  public setCriticalPathLength(taskId: string, criticalPathLen: number): void {
    this.nexaDb.db
      .prepare('UPDATE tasks SET critical_path_len = ? WHERE id = ?')
      .run(criticalPathLen, taskId);
  }

  public incrementEffectivePriority(taskId: string, delta: number = 1, cap: number = 100): number {
    return this.nexaDb.withImmediateTransaction((db) => {
      db.prepare(
        `UPDATE tasks
            SET effective_priority = MIN(?, effective_priority + ?)
          WHERE id = ?`,
      ).run(cap, delta, taskId);
      const row = db
        .prepare('SELECT effective_priority FROM tasks WHERE id = ?')
        .get(taskId) as { effective_priority: number } | undefined;
      return row?.effective_priority ?? 0;
    });
  }
}

export class DagEdgeRepository {
  public constructor(private readonly nexaDb: NexaDatabase) {}

  public insertEdge(edge: DagEdge): void {
    this.nexaDb.withImmediateTransaction((db) => {
      db.prepare(
        `INSERT INTO dag_edges (workflow_run_id, from_task_id, to_task_id, kind, condition_json)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(
        edge.workflowRunId,
        edge.fromTaskId,
        edge.toTaskId,
        edge.kind,
        edge.condition ? canonicalJsonStringify(edge.condition) : null,
      );
    });
  }

  public listEdgesByRun(workflowRunId: string): readonly DagEdge[] {
    const rows = this.nexaDb.db
      .prepare(
        'SELECT workflow_run_id, from_task_id, to_task_id, kind, condition_json FROM dag_edges WHERE workflow_run_id = ? ORDER BY from_task_id ASC, to_task_id ASC',
      )
      .all(workflowRunId) as Array<{
      workflow_run_id: string;
      from_task_id: string;
      to_task_id: string;
      kind: 'HARD' | 'CONDITIONAL';
      condition_json: string | null;
    }>;

    return rows.map((r) => ({
      workflowRunId: r.workflow_run_id as DagEdge['workflowRunId'],
      fromTaskId: r.from_task_id as DagEdge['fromTaskId'],
      toTaskId: r.to_task_id as DagEdge['toTaskId'],
      kind: r.kind,
      ...(r.condition_json !== null
        ? { condition: JSON.parse(r.condition_json) as NonNullable<DagEdge['condition']> }
        : {}),
    }));
  }

  public listDependencies(taskId: string): readonly string[] {
    const rows = this.nexaDb.db
      .prepare('SELECT from_task_id FROM dag_edges WHERE to_task_id = ? ORDER BY from_task_id ASC')
      .all(taskId) as Array<{ from_task_id: string }>;
    return rows.map((r) => r.from_task_id);
  }

  public listDependents(taskId: string): readonly DagEdge[] {
    const rows = this.nexaDb.db
      .prepare(
        'SELECT workflow_run_id, from_task_id, to_task_id, kind, condition_json FROM dag_edges WHERE from_task_id = ? ORDER BY to_task_id ASC',
      )
      .all(taskId) as Array<{
      workflow_run_id: string;
      from_task_id: string;
      to_task_id: string;
      kind: 'HARD' | 'CONDITIONAL';
      condition_json: string | null;
    }>;
    return rows.map((r) => ({
      workflowRunId: r.workflow_run_id as DagEdge['workflowRunId'],
      fromTaskId: r.from_task_id as DagEdge['fromTaskId'],
      toTaskId: r.to_task_id as DagEdge['toTaskId'],
      kind: r.kind,
      ...(r.condition_json !== null
        ? { condition: JSON.parse(r.condition_json) as NonNullable<DagEdge['condition']> }
        : {}),
    }));
  }
}

interface RawLeaseRow {
  readonly task_id: string;
  readonly id: string;
  readonly worker_id: string;
  readonly process_id: number;
  readonly process_started_at: number;
  readonly fencing_token: number;
  readonly acquired_at: number;
  readonly heartbeat_at: number;
  readonly expires_at: number;
  readonly ttl_ms: number;
}

function mapRawLease(row: RawLeaseRow): Lease {
  return {
    id: row.id as Lease['id'],
    taskId: row.task_id as Lease['taskId'],
    workerId: row.worker_id as Lease['workerId'],
    processId: row.process_id,
    processStartedAt: new Date(row.process_started_at).toISOString(),
    fencingToken: row.fencing_token,
    acquiredAt: new Date(row.acquired_at).toISOString(),
    heartbeatAt: new Date(row.heartbeat_at).toISOString(),
    expiresAt: new Date(row.expires_at).toISOString(),
    ttlMs: row.ttl_ms,
  };
}

export class LeaseRepository {
  public constructor(private readonly nexaDb: NexaDatabase) {}

  public getLeaseByTaskId(taskId: string): Lease | null {
    const row = this.nexaDb.db
      .prepare('SELECT * FROM leases WHERE task_id = ?')
      .get(taskId) as unknown as RawLeaseRow | undefined;
    return row ? mapRawLease(row) : null;
  }

  public listExpiredLeases(nowMs: number = Date.now()): readonly Lease[] {
    const rows = this.nexaDb.db
      .prepare('SELECT * FROM leases WHERE expires_at <= ? ORDER BY expires_at ASC, task_id ASC')
      .all(nowMs) as unknown as RawLeaseRow[];
    return rows.map((r) => mapRawLease(r));
  }

  public listAllLeases(): readonly Lease[] {
    const rows = this.nexaDb.db
      .prepare('SELECT * FROM leases ORDER BY acquired_at ASC, task_id ASC')
      .all() as unknown as RawLeaseRow[];
    return rows.map((r) => mapRawLease(r));
  }

  public deleteLeaseByTaskId(taskId: string): boolean {
    const res = this.nexaDb.db.prepare('DELETE FROM leases WHERE task_id = ?').run(taskId);
    return Number(res.changes) > 0;
  }
}

interface RawAttemptRow {
  readonly id: string;
  readonly task_id: string;
  readonly attempt: number;
  readonly idempotency_key: string;
  readonly agent_id: string;
  readonly session_id: string | null;
  readonly worktree_id: string | null;
  readonly base_commit: string;
  readonly checkpoint_commit: string | null;
  readonly agent_pid: number | null;
  readonly agent_pid_started_at: number | null;
  readonly exit_code: number | null;
  readonly exit_signal: string | null;
  readonly outcome: Attempt['outcome'];
  readonly started_at: number | null;
  readonly ended_at: number | null;
}

function mapRawAttempt(row: RawAttemptRow): Attempt {
  return {
    id: row.id as Attempt['id'],
    taskId: row.task_id as Attempt['taskId'],
    attempt: row.attempt,
    idempotencyKey: row.idempotency_key,
    agentId: row.agent_id as Attempt['agentId'],
    sessionId: (row.session_id ?? null) as Attempt['sessionId'],
    worktreeId: (row.worktree_id ?? null) as Attempt['worktreeId'],
    baseCommit: row.base_commit,
    checkpointCommit: row.checkpoint_commit,
    agentPid: row.agent_pid,
    agentPidStartedAt:
      row.agent_pid_started_at !== null
        ? new Date(row.agent_pid_started_at).toISOString()
        : null,
    exitCode: row.exit_code,
    exitSignal: row.exit_signal,
    startedAt: row.started_at !== null ? new Date(row.started_at).toISOString() : null,
    endedAt: row.ended_at !== null ? new Date(row.ended_at).toISOString() : null,
    outcome: row.outcome,
  };
}

export class AttemptRepository {
  public constructor(private readonly nexaDb: NexaDatabase) {}

  public createAttempt(input: {
    readonly id: string;
    readonly taskId: string;
    readonly attempt: number;
    readonly idempotencyKey: string;
    readonly agentId: string;
    readonly sessionId?: string | null;
    readonly worktreeId?: string | null;
    readonly baseCommit: string;
    readonly agentPid?: number | null;
    readonly agentPidStartedAt?: string | null;
    readonly startedAt?: string;
  }): Attempt {
    const startedMs = input.startedAt ? Date.parse(input.startedAt) : Date.now();
    const pidStartMs =
      input.agentPidStartedAt !== undefined && input.agentPidStartedAt !== null
        ? Date.parse(input.agentPidStartedAt)
        : null;

    this.nexaDb.withImmediateTransaction((db) => {
      db.prepare(
        `INSERT INTO attempts (
          id, task_id, attempt, idempotency_key, agent_id, session_id, worktree_id,
          base_commit, checkpoint_commit, agent_pid, agent_pid_started_at,
          exit_code, exit_signal, outcome, started_at, ended_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, NULL, 'IN_PROGRESS', ?, NULL)`,
      ).run(
        input.id,
        input.taskId,
        input.attempt,
        input.idempotencyKey,
        input.agentId,
        input.sessionId ?? null,
        input.worktreeId ?? null,
        input.baseCommit,
        input.agentPid ?? null,
        pidStartMs,
        startedMs,
      );
    });

    const created = this.getAttemptById(input.id);
    if (!created) {
      throw new Error(`Failed to read back attempt ${input.id}`);
    }
    return created;
  }

  public getAttemptById(id: string): Attempt | null {
    const row = this.nexaDb.db
      .prepare('SELECT * FROM attempts WHERE id = ?')
      .get(id) as unknown as RawAttemptRow | undefined;
    return row ? mapRawAttempt(row) : null;
  }

  public getAttemptByIdempotencyKey(idempotencyKey: string): Attempt | null {
    const row = this.nexaDb.db
      .prepare('SELECT * FROM attempts WHERE idempotency_key = ?')
      .get(idempotencyKey) as unknown as RawAttemptRow | undefined;
    return row ? mapRawAttempt(row) : null;
  }

  public getAttemptByNumber(taskId: string, attemptNumber: number): Attempt | null {
    const row = this.nexaDb.db
      .prepare('SELECT * FROM attempts WHERE task_id = ? AND attempt = ?')
      .get(taskId, attemptNumber) as unknown as RawAttemptRow | undefined;
    return row ? mapRawAttempt(row) : null;
  }

  public listAttemptsByTask(taskId: string): readonly Attempt[] {
    const rows = this.nexaDb.db
      .prepare('SELECT * FROM attempts WHERE task_id = ? ORDER BY attempt ASC')
      .all(taskId) as unknown as RawAttemptRow[];
    return rows.map((r) => mapRawAttempt(r));
  }

  public updateAttemptOutcome(
    attemptId: string,
    update: {
      readonly outcome: Attempt['outcome'];
      readonly exitCode?: number | null;
      readonly exitSignal?: string | null;
      readonly checkpointCommit?: string | null;
      readonly endedAt?: string;
    },
  ): void {
    const endedMs = update.endedAt ? Date.parse(update.endedAt) : Date.now();
    this.nexaDb.withImmediateTransaction((db) => {
      db.prepare(
        `UPDATE attempts
            SET outcome = ?,
                exit_code = ?,
                exit_signal = ?,
                checkpoint_commit = COALESCE(?, checkpoint_commit),
                ended_at = ?
          WHERE id = ?`,
      ).run(
        update.outcome,
        update.exitCode ?? null,
        update.exitSignal ?? null,
        update.checkpointCommit ?? null,
        endedMs,
        attemptId,
      );
    });
  }
}

export class CheckpointRepository {
  public constructor(private readonly nexaDb: NexaDatabase) {}

  public createCheckpoint(input: {
    readonly id: string;
    readonly projectId: string;
    readonly workflowRunId?: string | null;
    readonly kind: Checkpoint['kind'];
    readonly lastEventSeq: number;
    readonly lastEventHash: string;
    readonly tasks: readonly {
      readonly id: string;
      readonly state: TaskState;
      readonly version: number;
      readonly attempt: number;
    }[];
    readonly createdAt?: string;
  }): Checkpoint {
    const sortedTasks = [...input.tasks].sort((a, b) => a.id.localeCompare(b.id));
    const snapshot = {
      tasks: sortedTasks.map((t) => ({
        id: t.id as Task['id'],
        state: t.state,
        version: t.version,
        attempt: t.attempt,
      })),
    };
    const snapshotJson = canonicalJsonStringify(snapshot);
    const tasksDigest = sha256Hex(snapshotJson);
    const createdMs = input.createdAt ? Date.parse(input.createdAt) : Date.now();
    const createdIso = new Date(createdMs).toISOString();

    this.nexaDb.withImmediateTransaction((db) => {
      db.prepare(
        `INSERT INTO checkpoints (
          id, project_id, workflow_run_id, kind, last_event_seq, last_event_hash,
          tasks_digest, snapshot_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        input.id,
        input.projectId,
        input.workflowRunId ?? null,
        input.kind,
        input.lastEventSeq,
        input.lastEventHash,
        tasksDigest,
        snapshotJson,
        createdMs,
      );
    });

    return {
      id: input.id as Checkpoint['id'],
      projectId: input.projectId as Checkpoint['projectId'],
      workflowRunId: (input.workflowRunId ?? null) as Checkpoint['workflowRunId'],
      kind: input.kind,
      lastEventSeq: input.lastEventSeq,
      lastEventHash: input.lastEventHash,
      tasksDigest,
      snapshot,
      createdAt: createdIso,
    };
  }

  public getLatestCheckpoint(workflowRunId?: string): Checkpoint | null {
    const row = (
      workflowRunId
        ? this.nexaDb.db
            .prepare(
              'SELECT * FROM checkpoints WHERE workflow_run_id = ? ORDER BY last_event_seq DESC, created_at DESC LIMIT 1',
            )
            .get(workflowRunId)
        : this.nexaDb.db
            .prepare(
              'SELECT * FROM checkpoints ORDER BY last_event_seq DESC, created_at DESC LIMIT 1',
            )
            .get()
    ) as
      | {
          id: string;
          project_id: string;
          workflow_run_id: string | null;
          kind: Checkpoint['kind'];
          last_event_seq: number;
          last_event_hash: string;
          tasks_digest: string;
          snapshot_json: string;
          created_at: number;
        }
      | undefined;
    if (!row) {
      return null;
    }
    return {
      id: row.id as Checkpoint['id'],
      projectId: row.project_id as Checkpoint['projectId'],
      workflowRunId: (row.workflow_run_id ?? null) as Checkpoint['workflowRunId'],
      kind: row.kind,
      lastEventSeq: row.last_event_seq,
      lastEventHash: row.last_event_hash,
      tasksDigest: row.tasks_digest,
      snapshot: JSON.parse(row.snapshot_json) as Checkpoint['snapshot'],
      createdAt: new Date(row.created_at).toISOString(),
    };
  }

  public listCheckpoints(workflowRunId?: string): readonly Checkpoint[] {
    const rows = (
      workflowRunId
        ? this.nexaDb.db
            .prepare(
              'SELECT id FROM checkpoints WHERE workflow_run_id = ? ORDER BY last_event_seq ASC',
            )
            .all(workflowRunId)
        : this.nexaDb.db
            .prepare('SELECT id FROM checkpoints ORDER BY last_event_seq ASC')
            .all()
    ) as Array<{ id: string }>;

    const out: Checkpoint[] = [];
    for (const r of rows) {
      const full = this.nexaDb.db
        .prepare('SELECT * FROM checkpoints WHERE id = ?')
        .get(r.id) as
        | {
            id: string;
            project_id: string;
            workflow_run_id: string | null;
            kind: Checkpoint['kind'];
            last_event_seq: number;
            last_event_hash: string;
            tasks_digest: string;
            snapshot_json: string;
            created_at: number;
          }
        | undefined;
      if (full) {
        out.push({
          id: full.id as Checkpoint['id'],
          projectId: full.project_id as Checkpoint['projectId'],
          workflowRunId: (full.workflow_run_id ?? null) as Checkpoint['workflowRunId'],
          kind: full.kind,
          lastEventSeq: full.last_event_seq,
          lastEventHash: full.last_event_hash,
          tasksDigest: full.tasks_digest,
          snapshot: JSON.parse(full.snapshot_json) as Checkpoint['snapshot'],
          createdAt: new Date(full.created_at).toISOString(),
        });
      }
    }
    return out;
  }
}

export class OwnershipLockRepository {
  public constructor(private readonly nexaDb: NexaDatabase) {}

  public acquireLocks(input: {
    readonly workflowRunId: string;
    readonly taskId: string;
    readonly leaseId: string;
    readonly writeGlobs: readonly string[];
    readonly readGlobs?: readonly string[];
    readonly acquiredAtMs?: number;
  }): readonly OwnershipLock[] {
    const nowMs = input.acquiredAtMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();

    return this.nexaDb.withImmediateTransaction((db) => {
      const stmt = db.prepare(
        `INSERT OR REPLACE INTO ownership_locks (workflow_run_id, task_id, lease_id, mode, glob, acquired_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      const locks: OwnershipLock[] = [];

      for (const glob of input.writeGlobs) {
        stmt.run(input.workflowRunId, input.taskId, input.leaseId, 'WRITE', glob, nowMs);
        locks.push({
          workflowRunId: input.workflowRunId as OwnershipLock['workflowRunId'],
          taskId: input.taskId as OwnershipLock['taskId'],
          leaseId: input.leaseId as OwnershipLock['leaseId'],
          mode: 'WRITE',
          glob,
          acquiredAt: nowIso,
        });
      }
      for (const glob of input.readGlobs ?? []) {
        stmt.run(input.workflowRunId, input.taskId, input.leaseId, 'READ', glob, nowMs);
        locks.push({
          workflowRunId: input.workflowRunId as OwnershipLock['workflowRunId'],
          taskId: input.taskId as OwnershipLock['taskId'],
          leaseId: input.leaseId as OwnershipLock['leaseId'],
          mode: 'READ',
          glob,
          acquiredAt: nowIso,
        });
      }
      return locks;
    });
  }

  public releaseLocksByTask(workflowRunId: string, taskId: string): number {
    const res = this.nexaDb.db
      .prepare('DELETE FROM ownership_locks WHERE workflow_run_id = ? AND task_id = ?')
      .run(workflowRunId, taskId);
    return Number(res.changes);
  }

  public releaseLocksByLease(leaseId: string): number {
    const res = this.nexaDb.db
      .prepare('DELETE FROM ownership_locks WHERE lease_id = ?')
      .run(leaseId);
    return Number(res.changes);
  }

  public listActiveLocksByRun(workflowRunId: string): readonly OwnershipLock[] {
    const rows = this.nexaDb.db
      .prepare(
        'SELECT workflow_run_id, task_id, lease_id, mode, glob, acquired_at FROM ownership_locks WHERE workflow_run_id = ? ORDER BY acquired_at ASC, task_id ASC',
      )
      .all(workflowRunId) as Array<{
      workflow_run_id: string;
      task_id: string;
      lease_id: string;
      mode: 'READ' | 'WRITE';
      glob: string;
      acquired_at: number;
    }>;

    return rows.map((r) => ({
      workflowRunId: r.workflow_run_id as OwnershipLock['workflowRunId'],
      taskId: r.task_id as OwnershipLock['taskId'],
      leaseId: r.lease_id as OwnershipLock['leaseId'],
      mode: r.mode,
      glob: r.glob,
      acquiredAt: new Date(r.acquired_at).toISOString(),
    }));
  }
}

export class WorktreeRepository {
  public constructor(private readonly nexaDb: NexaDatabase) {}

  public createWorktreeRecord(input: {
    readonly id: string;
    readonly projectId: string;
    readonly workflowRunId: string;
    readonly taskId: string;
    readonly attemptId: string;
    readonly path: string;
    readonly branchName: string;
    readonly baseBranch: string;
    readonly baseCommitSha: string;
    readonly isolationTier?: IsolationTier;
    readonly state?: WorktreeState;
    readonly createdAt?: string;
  }): WorktreeRecord {
    const nowMs = input.createdAt ? Date.parse(input.createdAt) : Date.now();
    const tier: IsolationTier = input.isolationTier ?? 'T1_RESTRICTED_ENV';
    const state: WorktreeState = input.state ?? 'ACTIVE';

    this.nexaDb.withImmediateTransaction((db) => {
      db.prepare(
        `INSERT INTO worktrees (
          id, project_id, workflow_run_id, task_id, attempt_id, path, branch_name,
          base_branch, base_commit_sha, head_commit_sha, landed_commit_sha,
          isolation_tier, state, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)`,
      ).run(
        input.id,
        input.projectId,
        input.workflowRunId,
        input.taskId,
        input.attemptId,
        input.path,
        input.branchName,
        input.baseBranch,
        input.baseCommitSha,
        tier,
        state,
        nowMs,
        nowMs,
      );
    });

    const created = this.getWorktreeById(input.id);
    if (!created) {
      throw new Error(`Failed to read back worktree ${input.id}`);
    }
    return created;
  }

  public getWorktreeById(id: string): WorktreeRecord | null {
    const row = this.nexaDb.db
      .prepare('SELECT * FROM worktrees WHERE id = ?')
      .get(id) as
      | {
          id: string;
          project_id: string;
          workflow_run_id: string;
          task_id: string;
          attempt_id: string;
          path: string;
          branch_name: string;
          base_branch: string;
          base_commit_sha: string;
          head_commit_sha: string | null;
          landed_commit_sha: string | null;
          isolation_tier: string;
          state: string;
          created_at: number;
          updated_at: number;
        }
      | undefined;
    if (!row) {
      return null;
    }
    return {
      id: row.id as WorktreeRecord['id'],
      projectId: row.project_id as WorktreeRecord['projectId'],
      workflowRunId: row.workflow_run_id as WorktreeRecord['workflowRunId'],
      taskId: row.task_id as WorktreeRecord['taskId'],
      attemptId: row.attempt_id as WorktreeRecord['attemptId'],
      path: row.path,
      branchName: row.branch_name,
      baseBranch: row.base_branch,
      baseCommitSha: row.base_commit_sha,
      headCommitSha: row.head_commit_sha,
      landedCommitSha: row.landed_commit_sha,
      isolationTier: row.isolation_tier as IsolationTier,
      state: row.state as WorktreeState,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }

  public updateWorktreeRecord(
    id: string,
    update: {
      readonly state?: WorktreeState;
      readonly headCommitSha?: string | null;
      readonly landedCommitSha?: string | null;
      readonly updatedAt?: string;
    },
  ): void {
    const nowMs = update.updatedAt ? Date.parse(update.updatedAt) : Date.now();
    this.nexaDb.withImmediateTransaction((db) => {
      db.prepare(
        `UPDATE worktrees
            SET state = COALESCE(?, state),
                head_commit_sha = COALESCE(?, head_commit_sha),
                landed_commit_sha = COALESCE(?, landed_commit_sha),
                updated_at = ?
          WHERE id = ?`,
      ).run(
        update.state ?? null,
        update.headCommitSha ?? null,
        update.landedCommitSha ?? null,
        nowMs,
        id,
      );
    });
  }

  public listWorktreesByRun(workflowRunId: string): readonly WorktreeRecord[] {
    const rows = this.nexaDb.db
      .prepare('SELECT id FROM worktrees WHERE workflow_run_id = ? ORDER BY created_at ASC')
      .all(workflowRunId) as Array<{ id: string }>;
    return rows
      .map((r) => this.getWorktreeById(r.id))
      .filter((w): w is WorktreeRecord => w !== null);
  }

  public listWorktreesByTask(taskId: string): readonly WorktreeRecord[] {
    const rows = this.nexaDb.db
      .prepare('SELECT id FROM worktrees WHERE task_id = ? ORDER BY created_at ASC')
      .all(taskId) as Array<{ id: string }>;
    return rows
      .map((r) => this.getWorktreeById(r.id))
      .filter((w): w is WorktreeRecord => w !== null);
  }
}

export interface DatabaseRepositories {
  readonly projects: ProjectRepository;
  readonly agents: AgentProfileRepository;
  readonly runs: WorkflowRunRepository;
  readonly tasks: TaskRepository;
  readonly dagEdges: DagEdgeRepository;
  readonly leases: LeaseRepository;
  readonly attempts: AttemptRepository;
  readonly checkpoints: CheckpointRepository;
  readonly ownershipLocks: OwnershipLockRepository;
  readonly worktrees: WorktreeRepository;
}

export function createRepositories(nexaDb: NexaDatabase): DatabaseRepositories {
  return {
    projects: new ProjectRepository(nexaDb),
    agents: new AgentProfileRepository(nexaDb),
    runs: new WorkflowRunRepository(nexaDb),
    tasks: new TaskRepository(nexaDb),
    dagEdges: new DagEdgeRepository(nexaDb),
    leases: new LeaseRepository(nexaDb),
    attempts: new AttemptRepository(nexaDb),
    checkpoints: new CheckpointRepository(nexaDb),
    ownershipLocks: new OwnershipLockRepository(nexaDb),
    worktrees: new WorktreeRepository(nexaDb),
  };
}
