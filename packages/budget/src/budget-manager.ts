// SPDX-License-Identifier: Apache-2.0
import {
  BudgetLedgerEntry,
  BudgetPolicy,
  BudgetStatusSummary,
  createNexaError,
  err,
  newId,
  ok,
  type Actor,
  type AgentProfile,
  type BudgetId,
  type BudgetScope,
  type Checkpoint,
  type EventRecord,
  type NexaError,
  type ProjectId,
  type Provenance,
  type Result,
  type TaskState,
  type UsageRecord,
} from '@nexaforge/contracts';
import { CheckpointRepository, EventStore, type NexaDatabase } from '@nexaforge/database';
import type { EventBus } from '@nexaforge/event-bus';
import type {
  BudgetLimitKind,
  BudgetWarningAlert,
  ConfigureBudgetPolicyInput,
  DetailedBudgetLedgerEntry,
  DetailedBudgetSummary,
  EvaluatePreDispatchBudgetInput,
  ExtendedBudgetPolicy,
  ForgeBudgetManagerOptions,
  GetBudgetSummaryInput,
  ListLedgerEntriesFilter,
  PreDispatchBudgetDecision,
  ProvenanceBucketSummary,
  ProviderQuotaRecord,
  ProviderQuotaState,
  RecordBudgetUsageInput,
  RecordedUsageOutcome,
} from './types.js';

interface RawPolicyRow {
  readonly id: string;
  readonly project_id: string;
  readonly scope: BudgetScope;
  readonly target_id: string;
  readonly hard_cap_usd: number | null;
  readonly soft_warn_ratio: number;
  readonly hard_cap_tokens: number | null;
  readonly on_hard_cap: 'AUTO_PAUSE_CHECKPOINT' | 'BLOCK_NEW_DISPATCH';
  readonly count_estimated_towards_cap: number;
  readonly created_at: number;
  readonly updated_at: number;
  readonly max_concurrency?: number | null;
  readonly max_retries?: number | null;
  readonly daily_limit_usd?: number | null;
  readonly per_task_limit_usd?: number | null;
}

interface RawLedgerJoinedRow {
  readonly id: string;
  readonly project_id: string;
  readonly workflow_run_id: string;
  readonly task_id: string;
  readonly attempt_id: string;
  readonly agent_id: string;
  readonly input_tokens: number | null;
  readonly output_tokens: number | null;
  readonly cost_usd: number | null;
  readonly provenance: Provenance;
  readonly calculation_note: string;
  readonly recorded_at: number;
  readonly wall_ms: number | null;
  readonly retry_count: number | null;
  readonly source: UsageRecord['source'] | null;
  readonly provider: string | null;
  readonly quota_state: ProviderQuotaState | null;
  readonly quota_resets_at: number | null;
  readonly att_started_at: number | null;
  readonly att_ended_at: number | null;
  readonly att_number: number | null;
}

const DEFAULT_BUDGET_ACTOR: Actor = {
  kind: 'SYSTEM',
  component: 'budget',
};

function roundUsd(value: number): number {
  return Number(Math.max(0, value).toFixed(8));
}

function utcDayStartMs(epochMs: number): number {
  const dt = new Date(epochMs);
  return Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate(), 0, 0, 0, 0);
}

function createEmptyBucket(provenance: Provenance): ProvenanceBucketSummary {
  return {
    provenance,
    entryCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: 0,
  };
}

function hydrateExtendedPolicy(row: RawPolicyRow): ExtendedBudgetPolicy {
  const base = BudgetPolicy.parse({
    id: row.id,
    projectId: row.project_id,
    scope: row.scope,
    targetId: row.target_id,
    hardCapUsd: row.hard_cap_usd,
    softWarnRatio: row.soft_warn_ratio,
    hardCapTokens: row.hard_cap_tokens,
    onHardCap: row.on_hard_cap,
    countEstimatedTowardsCap: row.count_estimated_towards_cap === 1,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  });

  return {
    ...base,
    maxBudgetUsd: base.hardCapUsd,
    warningThresholdRatio: base.softWarnRatio,
    maxConcurrency: row.max_concurrency ?? null,
    maxRetries: row.max_retries ?? null,
    dailyLimitUsd: row.daily_limit_usd ?? null,
    perTaskLimitUsd: row.per_task_limit_usd ?? null,
  };
}

function toContractPolicy(ext: ExtendedBudgetPolicy): BudgetPolicy {
  return BudgetPolicy.parse({
    id: ext.id,
    projectId: ext.projectId,
    scope: ext.scope,
    targetId: ext.targetId,
    hardCapUsd: ext.hardCapUsd,
    softWarnRatio: ext.softWarnRatio,
    hardCapTokens: ext.hardCapTokens,
    onHardCap: ext.onHardCap,
    countEstimatedTowardsCap: ext.countEstimatedTowardsCap,
    createdAt: ext.createdAt,
    updatedAt: ext.updatedAt,
  });
}

function hydrateLedgerRow(row: RawLedgerJoinedRow): DetailedBudgetLedgerEntry {
  const base = BudgetLedgerEntry.parse({
    id: row.id,
    projectId: row.project_id,
    workflowRunId: row.workflow_run_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    agentId: row.agent_id,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    costUsd: row.cost_usd,
    provenance: row.provenance,
    calculationNote: row.calculation_note,
    recordedAt: new Date(row.recorded_at).toISOString(),
  });

  const fallbackWallMs =
    row.att_started_at !== null && row.att_ended_at !== null
      ? Math.max(0, row.att_ended_at - row.att_started_at)
      : 0;
  const fallbackRetries = row.att_number !== null ? Math.max(0, row.att_number - 1) : 0;

  return {
    ...base,
    wallMs: row.wall_ms ?? fallbackWallMs,
    retryCount: row.retry_count ?? fallbackRetries,
    source:
      row.source ??
      (row.provenance === 'MEASURED'
        ? 'ADAPTER_REPORTED'
        : row.provenance === 'ESTIMATED'
          ? 'ESTIMATED_FROM_CHARS'
          : row.provenance === 'USER_CONFIGURED'
            ? 'USER_CONFIGURED_FLAT'
            : 'NONE'),
    provider: row.provider ?? null,
    quotaState: row.quota_state ?? 'UNKNOWN',
    quotaResetsAt:
      row.quota_resets_at !== null ? new Date(row.quota_resets_at).toISOString() : null,
  };
}

export class ForgeBudgetManager {
  private readonly nexaDb: NexaDatabase;
  private readonly eventStore: EventStore;
  private readonly checkpointRepo: CheckpointRepository;
  private readonly eventBus: EventBus | undefined;
  private readonly emitEvents: boolean;
  private readonly nowFn: () => number;
  private readonly emittedWarningKeys = new Set<string>();
  private extensionTablesAvailable = false;

  public constructor(options: ForgeBudgetManagerOptions) {
    this.nexaDb = options.db;
    this.eventStore = options.eventStore ?? new EventStore(options.db);
    this.checkpointRepo = new CheckpointRepository(options.db);
    this.eventBus = options.eventBus;
    this.emitEvents = options.emitEvents ?? true;
    this.nowFn = options.now ?? (() => Date.now());
    this.ensureExtensionTables();
  }

  private ensureExtensionTables(): void {
    const existing = this.nexaDb.db
      .prepare(
        `SELECT COUNT(*) AS cnt
           FROM sqlite_master
          WHERE type = 'table'
            AND name IN ('budget_policy_limits', 'budget_attempt_metrics', 'budget_provider_quotas')`,
      )
      .get() as { cnt: number } | undefined;

    if ((existing?.cnt ?? 0) === 3) {
      this.extensionTablesAvailable = true;
      return;
    }

    try {
      this.nexaDb.db.exec(`
        CREATE TABLE IF NOT EXISTS budget_policy_limits (
          policy_id          TEXT    PRIMARY KEY REFERENCES budget_policies(id) ON DELETE CASCADE,
          max_concurrency    INTEGER,
          max_retries        INTEGER,
          daily_limit_usd    REAL,
          per_task_limit_usd REAL
        ) STRICT;

        CREATE TABLE IF NOT EXISTS budget_attempt_metrics (
          ledger_id       TEXT    PRIMARY KEY REFERENCES budget_ledger(id) ON DELETE CASCADE,
          wall_ms         INTEGER NOT NULL,
          retry_count     INTEGER NOT NULL,
          source          TEXT    NOT NULL,
          provider        TEXT,
          quota_state     TEXT    NOT NULL,
          quota_resets_at INTEGER
        ) STRICT;

        CREATE TABLE IF NOT EXISTS budget_provider_quotas (
          project_id TEXT    NOT NULL REFERENCES projects(id),
          provider   TEXT    NOT NULL,
          state      TEXT    NOT NULL CHECK (state IN ('OK','LOW','EXHAUSTED','UNKNOWN')),
          resets_at  INTEGER,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (project_id, provider)
        ) STRICT;
      `);
      this.extensionTablesAvailable = true;
    } catch {
      // Read-only database handle without extension tables falls back cleanly to core tables.
      this.extensionTablesAvailable = false;
    }
  }

  private publishOutbox(events: readonly EventRecord[]): void {
    if (!this.eventBus || events.length === 0) {
      return;
    }
    for (const evt of events) {
      void this.eventBus.publish(evt);
    }
  }

  public configurePolicy(
    input: ConfigureBudgetPolicyInput,
  ): Result<ExtendedBudgetPolicy, NexaError> {
    const scope: BudgetScope = input.scope ?? 'PROJECT';
    const targetId = (input.targetId ?? input.projectId).trim();
    if (targetId.length === 0) {
      return err(createNexaError('E_VALIDATION', 'BudgetPolicy targetId must be non-empty'));
    }

    const hardCapUsd =
      input.hardCapUsd !== undefined
        ? input.hardCapUsd
        : input.maxBudgetUsd !== undefined
          ? input.maxBudgetUsd
          : null;
    if (hardCapUsd !== null && (!Number.isFinite(hardCapUsd) || hardCapUsd <= 0)) {
      return err(
        createNexaError('E_VALIDATION', 'hardCapUsd / maxBudgetUsd must be positive when set', {
          details: { hardCapUsd },
        }),
      );
    }

    const softWarnRatio = input.softWarnRatio ?? input.warningThresholdRatio ?? 0.8;
    if (!Number.isFinite(softWarnRatio) || softWarnRatio < 0.1 || softWarnRatio > 0.99) {
      return err(
        createNexaError(
          'E_VALIDATION',
          'softWarnRatio / warningThresholdRatio must be in [0.1, 0.99]',
          { details: { softWarnRatio } },
        ),
      );
    }

    const hardCapTokens = input.hardCapTokens ?? null;
    if (
      hardCapTokens !== null &&
      (!Number.isInteger(hardCapTokens) || hardCapTokens <= 0)
    ) {
      return err(
        createNexaError('E_VALIDATION', 'hardCapTokens must be a positive integer when set', {
          details: { hardCapTokens },
        }),
      );
    }

    const maxConcurrency = input.maxConcurrency ?? null;
    if (
      maxConcurrency !== null &&
      (!Number.isInteger(maxConcurrency) || maxConcurrency < 1)
    ) {
      return err(
        createNexaError('E_VALIDATION', 'maxConcurrency must be an integer >= 1 when set', {
          details: { maxConcurrency },
        }),
      );
    }

    const maxRetries = input.maxRetries ?? null;
    if (maxRetries !== null && (!Number.isInteger(maxRetries) || maxRetries < 0)) {
      return err(
        createNexaError('E_VALIDATION', 'maxRetries must be an integer >= 0 when set', {
          details: { maxRetries },
        }),
      );
    }

    const dailyLimitUsd = input.dailyLimitUsd ?? null;
    if (dailyLimitUsd !== null && (!Number.isFinite(dailyLimitUsd) || dailyLimitUsd <= 0)) {
      return err(
        createNexaError('E_VALIDATION', 'dailyLimitUsd must be positive when set', {
          details: { dailyLimitUsd },
        }),
      );
    }

    const perTaskLimitUsd = input.perTaskLimitUsd ?? null;
    if (
      perTaskLimitUsd !== null &&
      (!Number.isFinite(perTaskLimitUsd) || perTaskLimitUsd <= 0)
    ) {
      return err(
        createNexaError('E_VALIDATION', 'perTaskLimitUsd must be positive when set', {
          details: { perTaskLimitUsd },
        }),
      );
    }

    const onHardCap = input.onHardCap ?? 'AUTO_PAUSE_CHECKPOINT';
    const countEstimated = input.countEstimatedTowardsCap ?? true;
    const nowMs = this.nowFn();

    try {
      const saved = this.nexaDb.withImmediateTransaction((db) => {
        const existing = db
          .prepare(
            `SELECT id, created_at
               FROM budget_policies
              WHERE project_id = ? AND scope = ? AND target_id = ?`,
          )
          .get(input.projectId, scope, targetId) as
          | { id: string; created_at: number }
          | undefined;

        const policyId: BudgetId = existing
          ? (existing.id as BudgetId)
          : (input.id ?? newId('bud', nowMs));
        const createdMs = existing ? existing.created_at : nowMs;

        if (existing) {
          db.prepare(
            `UPDATE budget_policies
                SET hard_cap_usd = ?,
                    soft_warn_ratio = ?,
                    hard_cap_tokens = ?,
                    on_hard_cap = ?,
                    count_estimated_towards_cap = ?,
                    updated_at = ?
              WHERE id = ?`,
          ).run(
            hardCapUsd,
            softWarnRatio,
            hardCapTokens,
            onHardCap,
            countEstimated ? 1 : 0,
            nowMs,
            policyId,
          );
        } else {
          db.prepare(
            `INSERT INTO budget_policies (
              id, project_id, scope, target_id, hard_cap_usd, soft_warn_ratio,
              hard_cap_tokens, on_hard_cap, count_estimated_towards_cap, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            policyId,
            input.projectId,
            scope,
            targetId,
            hardCapUsd,
            softWarnRatio,
            hardCapTokens,
            onHardCap,
            countEstimated ? 1 : 0,
            createdMs,
            nowMs,
          );
        }

        if (this.extensionTablesAvailable) {
          db.prepare(
            `INSERT INTO budget_policy_limits (
              policy_id, max_concurrency, max_retries, daily_limit_usd, per_task_limit_usd
            ) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(policy_id) DO UPDATE SET
              max_concurrency = excluded.max_concurrency,
              max_retries = excluded.max_retries,
              daily_limit_usd = excluded.daily_limit_usd,
              per_task_limit_usd = excluded.per_task_limit_usd`,
          ).run(policyId, maxConcurrency, maxRetries, dailyLimitUsd, perTaskLimitUsd);
        }

        // Clear stale warning latches when policy limits are updated/raised
        for (const key of [...this.emittedWarningKeys]) {
          if (key.startsWith(`${input.projectId}:${scope}:${targetId}:`)) {
            this.emittedWarningKeys.delete(key);
          }
        }

        return hydrateExtendedPolicy({
          id: policyId,
          project_id: input.projectId,
          scope,
          target_id: targetId,
          hard_cap_usd: hardCapUsd,
          soft_warn_ratio: softWarnRatio,
          hard_cap_tokens: hardCapTokens,
          on_hard_cap: onHardCap,
          count_estimated_towards_cap: countEstimated ? 1 : 0,
          created_at: createdMs,
          updated_at: nowMs,
          max_concurrency: maxConcurrency,
          max_retries: maxRetries,
          daily_limit_usd: dailyLimitUsd,
          per_task_limit_usd: perTaskLimitUsd,
        });
      });

      return ok(saved);
    } catch (error: unknown) {
      return err(
        createNexaError(
          'E_INTERNAL',
          error instanceof Error ? error.message : 'Failed to configure BudgetPolicy',
        ),
      );
    }
  }

  public getPolicy(
    projectId: string,
    scope: BudgetScope,
    targetId: string,
  ): ExtendedBudgetPolicy | null {
    const sql = this.extensionTablesAvailable
      ? `SELECT p.*, l.max_concurrency, l.max_retries, l.daily_limit_usd, l.per_task_limit_usd
           FROM budget_policies p
           LEFT JOIN budget_policy_limits l ON l.policy_id = p.id
          WHERE p.project_id = ? AND p.scope = ? AND p.target_id = ?`
      : `SELECT p.*
           FROM budget_policies p
          WHERE p.project_id = ? AND p.scope = ? AND p.target_id = ?`;

    const row = this.nexaDb.db
      .prepare(sql)
      .get(projectId, scope, targetId) as unknown as RawPolicyRow | undefined;

    return row ? hydrateExtendedPolicy(row) : null;
  }

  public listPolicies(projectId?: string): readonly ExtendedBudgetPolicy[] {
    const baseSelect = this.extensionTablesAvailable
      ? `SELECT p.*, l.max_concurrency, l.max_retries, l.daily_limit_usd, l.per_task_limit_usd
           FROM budget_policies p
           LEFT JOIN budget_policy_limits l ON l.policy_id = p.id`
      : `SELECT p.* FROM budget_policies p`;

    const rows = (
      projectId !== undefined
        ? this.nexaDb.db
            .prepare(`${baseSelect} WHERE p.project_id = ? ORDER BY p.created_at ASC, p.id ASC`)
            .all(projectId)
        : this.nexaDb.db.prepare(`${baseSelect} ORDER BY p.created_at ASC, p.id ASC`).all()
    ) as unknown as RawPolicyRow[];

    return rows.map((r) => hydrateExtendedPolicy(r));
  }

  public recordProviderQuotaState(input: {
    readonly projectId: ProjectId;
    readonly provider: string;
    readonly state: ProviderQuotaState;
    readonly resetsAt?: string | null;
  }): ProviderQuotaRecord {
    const nowMs = this.nowFn();
    const resetsMs =
      input.resetsAt !== undefined && input.resetsAt !== null ? Date.parse(input.resetsAt) : null;
    const validResetsMs = resetsMs !== null && !Number.isNaN(resetsMs) ? resetsMs : null;

    if (this.extensionTablesAvailable) {
      this.nexaDb.withImmediateTransaction((db) => {
        db.prepare(
          `INSERT INTO budget_provider_quotas (project_id, provider, state, resets_at, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(project_id, provider) DO UPDATE SET
             state = excluded.state,
             resets_at = excluded.resets_at,
             updated_at = excluded.updated_at`,
        ).run(input.projectId, input.provider, input.state, validResetsMs, nowMs);
      });
    }

    return {
      projectId: input.projectId,
      provider: input.provider,
      state: input.state,
      resetsAt: validResetsMs !== null ? new Date(validResetsMs).toISOString() : null,
      updatedAt: new Date(nowMs).toISOString(),
    };
  }

  public getProviderQuotaState(projectId: ProjectId, provider: string): ProviderQuotaRecord {
    const nowMs = this.nowFn();
    if (!this.extensionTablesAvailable) {
      return {
        projectId,
        provider,
        state: 'UNKNOWN',
        resetsAt: null,
        updatedAt: new Date(nowMs).toISOString(),
      };
    }

    const row = this.nexaDb.db
      .prepare(
        `SELECT state, resets_at, updated_at
           FROM budget_provider_quotas
          WHERE project_id = ? AND provider = ?`,
      )
      .get(projectId, provider) as
      | { state: ProviderQuotaState; resets_at: number | null; updated_at: number }
      | undefined;

    if (!row) {
      return {
        projectId,
        provider,
        state: 'UNKNOWN',
        resetsAt: null,
        updatedAt: new Date(nowMs).toISOString(),
      };
    }

    const expiredExhaustion =
      row.state === 'EXHAUSTED' && row.resets_at !== null && row.resets_at <= nowMs;

    return {
      projectId,
      provider,
      state: expiredExhaustion ? 'OK' : row.state,
      resetsAt:
        !expiredExhaustion && row.resets_at !== null
          ? new Date(row.resets_at).toISOString()
          : null,
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }

  public listProviderQuotas(projectId: ProjectId): readonly ProviderQuotaRecord[] {
    if (!this.extensionTablesAvailable) {
      return [];
    }
    const rows = this.nexaDb.db
      .prepare(
        'SELECT provider FROM budget_provider_quotas WHERE project_id = ? ORDER BY provider ASC',
      )
      .all(projectId) as Array<{ provider: string }>;
    return rows.map((r) => this.getProviderQuotaState(projectId, r.provider));
  }

  private lookupAgentMeta(agentId: string): {
    readonly provider: string | null;
    readonly costModel: AgentProfile['costModel'] | null;
  } {
    const row = this.nexaDb.db
      .prepare('SELECT provider, cost_model_json FROM agent_profiles WHERE id = ?')
      .get(agentId) as { provider: string; cost_model_json: string } | undefined;
    if (!row) {
      return { provider: null, costModel: null };
    }
    try {
      const cm = JSON.parse(row.cost_model_json) as AgentProfile['costModel'];
      return { provider: row.provider, costModel: cm };
    } catch {
      return { provider: row.provider, costModel: null };
    }
  }

  private resolveUsageAndProvenance(input: RecordBudgetUsageInput): Result<
    {
      readonly inputTokens: number | null;
      readonly outputTokens: number | null;
      readonly costUsd: number | null;
      readonly wallMs: number;
      readonly provenance: Provenance;
      readonly source: UsageRecord['source'];
      readonly calculationNote: string;
      readonly provider: string | null;
    },
    NexaError
  > {
    const agentMeta = this.lookupAgentMeta(input.agentId);
    const costModel = input.agentCostModel ?? agentMeta.costModel;
    const provider = input.provider ?? agentMeta.provider;

    const u = input.usage;
    let inputTokens = input.inputTokens !== undefined ? input.inputTokens : (u?.inputTokens ?? null);
    let outputTokens =
      input.outputTokens !== undefined ? input.outputTokens : (u?.outputTokens ?? null);
    let rawCostUsd = input.costUsd !== undefined ? input.costUsd : (u?.costUsd ?? null);
    const wallMs = Math.max(0, Math.floor(input.wallMs ?? u?.wallMs ?? 0));
    let source: UsageRecord['source'] =
      input.source ??
      u?.source ??
      (input.estimatedFromChars ? 'ESTIMATED_FROM_CHARS' : 'NONE');
    const explicitProvenance = input.provenance ?? u?.provenance;

    // Anti-conflation guard: estimated/flat/none sources can NEVER be labeled MEASURED!
    if (
      explicitProvenance === 'MEASURED' &&
      (source === 'ESTIMATED_FROM_CHARS' ||
        source === 'USER_CONFIGURED_FLAT' ||
        input.estimatedFromChars !== undefined)
    ) {
      return err(
        createNexaError(
          'E_VALIDATION',
          `Provenance violation: cannot label ${source} usage as MEASURED`,
          {
            retriable: false,
            details: { source, explicitProvenance },
          },
        ),
      );
    }

    if (
      input.estimatedFromChars !== undefined &&
      inputTokens === null &&
      outputTokens === null
    ) {
      inputTokens = Math.max(0, Math.ceil(input.estimatedFromChars.inputChars / 4));
      outputTokens = Math.max(0, Math.ceil(input.estimatedFromChars.outputChars / 4));
      source = 'ESTIMATED_FROM_CHARS';
    }

    if (inputTokens !== null && (!Number.isInteger(inputTokens) || inputTokens < 0)) {
      return err(createNexaError('E_VALIDATION', 'inputTokens must be a non-negative integer'));
    }
    if (outputTokens !== null && (!Number.isInteger(outputTokens) || outputTokens < 0)) {
      return err(createNexaError('E_VALIDATION', 'outputTokens must be a non-negative integer'));
    }
    if (rawCostUsd !== null && (!Number.isFinite(rawCostUsd) || rawCostUsd < 0)) {
      return err(createNexaError('E_VALIDATION', 'costUsd must be a non-negative number'));
    }

    let provenance: Provenance;
    let noteParts: string[] = [];

    if (rawCostUsd !== null) {
      rawCostUsd = roundUsd(rawCostUsd);
      if (source === 'ADAPTER_REPORTED' && (explicitProvenance === undefined || explicitProvenance === 'MEASURED')) {
        provenance = 'MEASURED';
        noteParts.push('Adapter-reported measured cost');
      } else if (source === 'USER_CONFIGURED_FLAT' || explicitProvenance === 'USER_CONFIGURED') {
        provenance = 'USER_CONFIGURED';
        source = source === 'NONE' ? 'USER_CONFIGURED_FLAT' : source;
        noteParts.push('User-configured cost');
      } else if (explicitProvenance === 'ESTIMATED' || source === 'ESTIMATED_FROM_CHARS') {
        provenance = 'ESTIMATED';
        if (source === 'NONE') {
          source = 'ESTIMATED_FROM_CHARS';
        }
        noteParts.push('Estimated cost');
      } else if (explicitProvenance === 'MEASURED') {
        // Explicit MEASURED with non-conflicting source -> normalize source to ADAPTER_REPORTED
        provenance = 'MEASURED';
        source = 'ADAPTER_REPORTED';
        noteParts.push('Measured adapter cost');
      } else {
        provenance = explicitProvenance ?? 'ESTIMATED';
        noteParts.push(`Recorded cost (${provenance})`);
      }
    } else if (
      costModel &&
      inputTokens !== null &&
      outputTokens !== null &&
      costModel.inputUsdPerMTok !== null &&
      costModel.outputUsdPerMTok !== null
    ) {
      rawCostUsd = roundUsd(
        (inputTokens * costModel.inputUsdPerMTok + outputTokens * costModel.outputUsdPerMTok) /
          1_000_000,
      );
      // Rate-table multiplication is NEVER claimed as MEASURED unless adapter directly measured USD:
      // if tokens were ESTIMATED_FROM_CHARS or costModel is ESTIMATED -> ESTIMATED; otherwise USER_CONFIGURED!
      if (
        source === 'ESTIMATED_FROM_CHARS' ||
        explicitProvenance === 'ESTIMATED' ||
        costModel.provenance === 'ESTIMATED'
      ) {
        provenance = 'ESTIMATED';
        noteParts.push('Computed from token count x estimated rate model');
      } else {
        provenance = 'USER_CONFIGURED';
        noteParts.push('Computed from token count x user-configured rate model');
      }
    } else if (costModel && costModel.flatUsdPerTask !== null) {
      rawCostUsd = roundUsd(costModel.flatUsdPerTask);
      provenance = costModel.provenance === 'ESTIMATED' ? 'ESTIMATED' : 'USER_CONFIGURED';
      source = 'USER_CONFIGURED_FLAT';
      noteParts.push('Applied flat per-task cost model');
    } else if (inputTokens !== null || outputTokens !== null) {
      // Tokens exist without a cost model -> preserve token provenance if ESTIMATED, else UNKNOWN cost
      provenance =
        explicitProvenance === 'ESTIMATED' || source === 'ESTIMATED_FROM_CHARS'
          ? 'ESTIMATED'
          : 'UNKNOWN';
      noteParts.push('Token usage recorded without USD pricing model');
    } else {
      provenance = 'UNKNOWN';
      source = 'NONE';
      noteParts.push('Adapter did not report usage or cost');
    }

    const calculationNote = (
      input.calculationNote?.trim() || noteParts.join('; ')
    ).slice(0, 300);

    return ok({
      inputTokens,
      outputTokens,
      costUsd: rawCostUsd,
      wallMs,
      provenance,
      source,
      calculationNote,
      provider,
    });
  }

  private collectApplicablePolicies(params: {
    readonly projectId: string;
    readonly workflowRunId?: string;
    readonly taskId?: string;
    readonly agentId?: string;
  }): ExtendedBudgetPolicy[] {
    const out: ExtendedBudgetPolicy[] = [];
    if (params.taskId) {
      const tp = this.getPolicy(params.projectId, 'TASK', params.taskId);
      if (tp) out.push(tp);
    }
    if (params.workflowRunId) {
      const wp = this.getPolicy(params.projectId, 'WORKFLOW_RUN', params.workflowRunId);
      if (wp) out.push(wp);
    }
    if (params.agentId) {
      const ap = this.getPolicy(params.projectId, 'AGENT', params.agentId);
      if (ap) out.push(ap);
    }
    const pp = this.getPolicy(params.projectId, 'PROJECT', params.projectId);
    if (pp) out.push(pp);
    return out;
  }

  private writeAutoPauseCheckpoint(
    projectId: ProjectId,
    workflowRunId: string | null,
    actor: Actor,
    occurredIso: string,
    outboxEvents: EventRecord[],
    reasonPayload: Record<string, unknown>,
  ): Checkpoint {
    const taskRows = (
      workflowRunId
        ? this.nexaDb.db
            .prepare(
              'SELECT id, state, version, attempt FROM tasks WHERE workflow_run_id = ? ORDER BY id ASC',
            )
            .all(workflowRunId)
        : this.nexaDb.db
            .prepare(
              'SELECT id, state, version, attempt FROM tasks WHERE project_id = ? ORDER BY id ASC',
            )
            .all(projectId)
    ) as Array<{ id: string; state: TaskState; version: number; attempt: number }>;

    const head = this.eventStore.getHead();
    const ckpt = this.checkpointRepo.createCheckpoint({
      id: newId('ckpt', Date.parse(occurredIso)),
      projectId,
      workflowRunId,
      kind: 'BUDGET_PAUSE',
      lastEventSeq: head.seq,
      lastEventHash: head.hash,
      tasks: taskRows,
      createdAt: occurredIso,
    });

    if (this.emitEvents) {
      outboxEvents.push(
        this.eventStore.appendEvent({
          type: 'CHECKPOINT_WRITTEN',
          occurredAt: occurredIso,
          projectId,
          workflowRunId,
          taskId: null,
          actor,
          trust: 'CONTROL_PLANE',
          payload: {
            checkpointId: ckpt.id,
            kind: ckpt.kind,
            tasksDigest: ckpt.tasksDigest,
          },
        }),
      );
      outboxEvents.push(
        this.eventStore.appendEvent({
          type: 'BUDGET_PAUSED',
          occurredAt: occurredIso,
          projectId,
          workflowRunId,
          taskId: null,
          actor,
          trust: 'CONTROL_PLANE',
          payload: {
            checkpointId: ckpt.id,
            ...reasonPayload,
          },
        }),
      );
    }

    return ckpt;
  }

  private computeScopedTotals(
    scope: BudgetScope,
    projectId: string,
    targetId: string,
    countEstimatedTowardsCap: boolean,
  ): {
    readonly measuredUsd: number;
    readonly estimatedUsd: number;
    readonly userConfiguredUsd: number;
    readonly unknownCostEntryCount: number;
    readonly totalAccountedUsd: number;
    readonly totalAccountedTokens: number;
  } {
    const entries = this.listLedgerEntries({
      projectId,
      ...(scope === 'WORKFLOW_RUN' ? { workflowRunId: targetId } : {}),
      ...(scope === 'TASK' ? { taskId: targetId } : {}),
      ...(scope === 'AGENT' ? { agentId: targetId } : {}),
    });

    let measuredUsd = 0;
    let estimatedUsd = 0;
    let userConfiguredUsd = 0;
    let unknownCostEntryCount = 0;
    let totalAccountedTokens = 0;

    for (const e of entries) {
      const toks = (e.inputTokens ?? 0) + (e.outputTokens ?? 0);
      if (e.provenance !== 'ESTIMATED' || countEstimatedTowardsCap) {
        totalAccountedTokens += toks;
      }

      if (e.costUsd === null || e.provenance === 'UNKNOWN') {
        unknownCostEntryCount += 1;
        continue;
      }
      if (e.provenance === 'MEASURED') {
        measuredUsd += e.costUsd;
      } else if (e.provenance === 'ESTIMATED') {
        estimatedUsd += e.costUsd;
      } else if (e.provenance === 'USER_CONFIGURED') {
        userConfiguredUsd += e.costUsd;
      }
    }

    const totalAccountedUsd = roundUsd(
      measuredUsd + userConfiguredUsd + (countEstimatedTowardsCap ? estimatedUsd : 0),
    );

    return {
      measuredUsd: roundUsd(measuredUsd),
      estimatedUsd: roundUsd(estimatedUsd),
      userConfiguredUsd: roundUsd(userConfiguredUsd),
      unknownCostEntryCount,
      totalAccountedUsd,
      totalAccountedTokens,
    };
  }

  private computeDailySpentUsd(projectId: string, nowMs: number, countEstimated: boolean): number {
    const startIso = new Date(utcDayStartMs(nowMs)).toISOString();
    const entries = this.listLedgerEntries({
      projectId,
      sinceIso: startIso,
    });
    let sum = 0;
    for (const e of entries) {
      if (e.costUsd === null || e.provenance === 'UNKNOWN') {
        continue;
      }
      if (e.provenance === 'ESTIMATED' && !countEstimated) {
        continue;
      }
      sum += e.costUsd;
    }
    return roundUsd(sum);
  }

  private computeTaskSpentUsd(projectId: string, taskId: string, countEstimated: boolean): number {
    const entries = this.listLedgerEntries({ projectId, taskId });
    let sum = 0;
    for (const e of entries) {
      if (e.costUsd === null || e.provenance === 'UNKNOWN') {
        continue;
      }
      if (e.provenance === 'ESTIMATED' && !countEstimated) {
        continue;
      }
      sum += e.costUsd;
    }
    return roundUsd(sum);
  }

  private evaluateThresholdsForPolicies(params: {
    readonly policies: readonly ExtendedBudgetPolicy[];
    readonly projectId: ProjectId;
    readonly workflowRunId: string | null;
    readonly taskId: string | null;
    readonly extraProjectedUsd: number;
    readonly extraProjectedTokens: number;
    readonly nowMs: number;
    readonly actor: Actor;
    readonly outboxEvents: EventRecord[];
  }): {
    readonly warnings: readonly BudgetWarningAlert[];
    readonly breach: {
      readonly policy: ExtendedBudgetPolicy;
      readonly limitKind: BudgetLimitKind;
      readonly currentValue: number;
      readonly capValue: number;
      readonly message: string;
    } | null;
  } {
    const warnings: BudgetWarningAlert[] = [];
    const occurredIso = new Date(params.nowMs).toISOString();

    const checkMetric = (
      policy: ExtendedBudgetPolicy,
      limitKind: BudgetLimitKind,
      currentVal: number,
      projectedVal: number,
      capVal: number | null,
      unit: string,
    ): {
      readonly breached: boolean;
      readonly message: string;
    } => {
      if (capVal === null) {
        return { breached: false, message: '' };
      }

      if (currentVal >= capVal || (params.extraProjectedUsd > 0 || params.extraProjectedTokens > 0 ? projectedVal > capVal : false)) {
        const effectiveVal = Math.max(currentVal, projectedVal);
        return {
          breached: true,
          message: `Budget ${limitKind} exceeded on ${policy.scope}(${policy.targetId}): ${effectiveVal} ${unit} >= cap ${capVal} ${unit}`,
        };
      }

      const ratio = projectedVal / capVal;
      if (ratio >= policy.softWarnRatio) {
        const msg = `Budget warning (${Math.round(ratio * 100)}%) for ${limitKind} on ${policy.scope}(${policy.targetId}): ${projectedVal} / ${capVal} ${unit}`;
        warnings.push({
          scope: policy.scope,
          targetId: policy.targetId,
          limitKind,
          currentValue: projectedVal,
          capValue: capVal,
          ratio: Number(ratio.toFixed(4)),
          thresholdRatio: policy.softWarnRatio,
          message: msg,
        });

        const warnKey = `${policy.projectId}:${policy.scope}:${policy.targetId}:${limitKind}`;
        if (this.emitEvents && !this.emittedWarningKeys.has(warnKey)) {
          this.emittedWarningKeys.add(warnKey);
          params.outboxEvents.push(
            this.eventStore.appendEvent({
              type: 'BUDGET_THRESHOLD_REACHED',
              occurredAt: occurredIso,
              projectId: params.projectId,
              workflowRunId: params.workflowRunId,
              taskId: params.taskId,
              actor: params.actor,
              trust: 'CONTROL_PLANE',
              payload: {
                policyId: policy.id,
                scope: policy.scope,
                targetId: policy.targetId,
                limitKind,
                currentValue: projectedVal,
                capValue: capVal,
                ratio: Number(ratio.toFixed(4)),
                thresholdRatio: policy.softWarnRatio,
              },
            }),
          );
        }
      }

      return { breached: false, message: '' };
    };

    for (const policy of params.policies) {
      const totals = this.computeScopedTotals(
        policy.scope,
        policy.projectId,
        policy.targetId,
        policy.countEstimatedTowardsCap,
      );
      const projectedUsd = roundUsd(totals.totalAccountedUsd + params.extraProjectedUsd);
      const projectedTokens = totals.totalAccountedTokens + params.extraProjectedTokens;

      const usdCheck = checkMetric(
        policy,
        'HARD_CAP_USD',
        totals.totalAccountedUsd,
        projectedUsd,
        policy.hardCapUsd,
        'USD',
      );
      if (usdCheck.breached && policy.hardCapUsd !== null) {
        return {
          warnings,
          breach: {
            policy,
            limitKind: 'HARD_CAP_USD',
            currentValue: Math.max(totals.totalAccountedUsd, projectedUsd),
            capValue: policy.hardCapUsd,
            message: usdCheck.message,
          },
        };
      }

      const tokCheck = checkMetric(
        policy,
        'HARD_CAP_TOKENS',
        totals.totalAccountedTokens,
        projectedTokens,
        policy.hardCapTokens,
        'tokens',
      );
      if (tokCheck.breached && policy.hardCapTokens !== null) {
        return {
          warnings,
          breach: {
            policy,
            limitKind: 'HARD_CAP_TOKENS',
            currentValue: Math.max(totals.totalAccountedTokens, projectedTokens),
            capValue: policy.hardCapTokens,
            message: tokCheck.message,
          },
        };
      }

      if (policy.perTaskLimitUsd !== null && params.taskId !== null) {
        const taskUsd = this.computeTaskSpentUsd(
          params.projectId,
          params.taskId,
          policy.countEstimatedTowardsCap,
        );
        const projTaskUsd = roundUsd(taskUsd + params.extraProjectedUsd);
        const taskCheck = checkMetric(
          policy,
          'PER_TASK_LIMIT_USD',
          taskUsd,
          projTaskUsd,
          policy.perTaskLimitUsd,
          'USD',
        );
        if (taskCheck.breached) {
          return {
            warnings,
            breach: {
              policy,
              limitKind: 'PER_TASK_LIMIT_USD',
              currentValue: Math.max(taskUsd, projTaskUsd),
              capValue: policy.perTaskLimitUsd,
              message: taskCheck.message,
            },
          };
        }
      }

      if (policy.dailyLimitUsd !== null) {
        const dailyUsd = this.computeDailySpentUsd(
          params.projectId,
          params.nowMs,
          policy.countEstimatedTowardsCap,
        );
        const projDailyUsd = roundUsd(dailyUsd + params.extraProjectedUsd);
        const dailyCheck = checkMetric(
          policy,
          'DAILY_LIMIT_USD',
          dailyUsd,
          projDailyUsd,
          policy.dailyLimitUsd,
          'USD',
        );
        if (dailyCheck.breached) {
          return {
            warnings,
            breach: {
              policy,
              limitKind: 'DAILY_LIMIT_USD',
              currentValue: Math.max(dailyUsd, projDailyUsd),
              capValue: policy.dailyLimitUsd,
              message: dailyCheck.message,
            },
          };
        }
      }
    }

    return { warnings, breach: null };
  }

  public recordUsage(
    input: RecordBudgetUsageInput,
  ): Result<RecordedUsageOutcome, NexaError> {
    const resolved = this.resolveUsageAndProvenance(input);
    if (!resolved.ok) {
      return err(resolved.error);
    }

    const r = resolved.value;
    const nowMs = input.recordedAt ? Date.parse(input.recordedAt) : this.nowFn();
    if (Number.isNaN(nowMs)) {
      return err(
        createNexaError('E_VALIDATION', `Invalid recordedAt timestamp: ${String(input.recordedAt)}`),
      );
    }
    const recordedIso = new Date(nowMs).toISOString();
    const ledgerId = input.id ?? newId('bud', nowMs);
    const actor = input.actor ?? DEFAULT_BUDGET_ACTOR;

    const attemptRow = this.nexaDb.db
      .prepare('SELECT attempt FROM attempts WHERE id = ?')
      .get(input.attemptId) as { attempt: number } | undefined;
    const retryCount =
      input.retryCount !== undefined
        ? Math.max(0, Math.floor(input.retryCount))
        : attemptRow
          ? Math.max(0, attemptRow.attempt - 1)
          : 0;

    const quotaState: ProviderQuotaState = input.providerQuotaState ?? 'UNKNOWN';
    const quotaResetsMs =
      input.providerQuotaResetsAt !== undefined && input.providerQuotaResetsAt !== null
        ? Date.parse(input.providerQuotaResetsAt)
        : null;
    const validQuotaResetsMs =
      quotaResetsMs !== null && !Number.isNaN(quotaResetsMs) ? quotaResetsMs : null;

    const outboxEvents: EventRecord[] = [];

    try {
      const outcome = this.nexaDb.withImmediateTransaction((db) => {
        db.prepare(
          `INSERT INTO budget_ledger (
            id, project_id, workflow_run_id, task_id, attempt_id, agent_id,
            input_tokens, output_tokens, cost_usd, provenance, calculation_note, recorded_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          ledgerId,
          input.projectId,
          input.workflowRunId,
          input.taskId,
          input.attemptId,
          input.agentId,
          r.inputTokens,
          r.outputTokens,
          r.costUsd,
          r.provenance,
          r.calculationNote,
          nowMs,
        );

        if (this.extensionTablesAvailable) {
          db.prepare(
            `INSERT INTO budget_attempt_metrics (
              ledger_id, wall_ms, retry_count, source, provider, quota_state, quota_resets_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            ledgerId,
            r.wallMs,
            retryCount,
            r.source,
            r.provider,
            quotaState,
            validQuotaResetsMs,
          );

          if (r.provider && quotaState !== 'UNKNOWN') {
            db.prepare(
              `INSERT INTO budget_provider_quotas (project_id, provider, state, resets_at, updated_at)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(project_id, provider) DO UPDATE SET
                 state = excluded.state,
                 resets_at = excluded.resets_at,
                 updated_at = excluded.updated_at`,
            ).run(input.projectId, r.provider, quotaState, validQuotaResetsMs, nowMs);
          }
        }

        if (this.emitEvents) {
          outboxEvents.push(
            this.eventStore.appendEvent({
              type: 'USAGE_RECORDED',
              occurredAt: recordedIso,
              projectId: input.projectId,
              workflowRunId: input.workflowRunId,
              taskId: input.taskId,
              actor,
              trust: 'CONTROL_PLANE',
              payload: {
                ledgerId,
                attemptId: input.attemptId,
                agentId: input.agentId,
                inputTokens: r.inputTokens,
                outputTokens: r.outputTokens,
                costUsd: r.costUsd,
                wallMs: r.wallMs,
                retryCount,
                provenance: r.provenance,
                source: r.source,
                quotaState,
              },
            }),
          );
        }

        const policies = this.collectApplicablePolicies({
          projectId: input.projectId,
          workflowRunId: input.workflowRunId,
          taskId: input.taskId,
          agentId: input.agentId,
        });

        const evalRes = this.evaluateThresholdsForPolicies({
          policies,
          projectId: input.projectId,
          workflowRunId: input.workflowRunId,
          taskId: input.taskId,
          extraProjectedUsd: 0,
          extraProjectedTokens: 0,
          nowMs,
          actor,
          outboxEvents,
        });

        let checkpoint: Checkpoint | null = null;
        if (evalRes.breach !== null) {
          const b = evalRes.breach;
          if (b.policy.onHardCap === 'AUTO_PAUSE_CHECKPOINT') {
            checkpoint = this.writeAutoPauseCheckpoint(
              input.projectId,
              input.workflowRunId,
              actor,
              recordedIso,
              outboxEvents,
              {
                policyId: b.policy.id,
                scope: b.policy.scope,
                targetId: b.policy.targetId,
                limitKind: b.limitKind,
                currentValue: b.currentValue,
                capValue: b.capValue,
                action: b.policy.onHardCap,
              },
            );
          } else if (this.emitEvents) {
            outboxEvents.push(
              this.eventStore.appendEvent({
                type: 'BUDGET_PAUSED',
                occurredAt: recordedIso,
                projectId: input.projectId,
                workflowRunId: input.workflowRunId,
                taskId: input.taskId,
                actor,
                trust: 'CONTROL_PLANE',
                payload: {
                  policyId: b.policy.id,
                  scope: b.policy.scope,
                  targetId: b.policy.targetId,
                  limitKind: b.limitKind,
                  currentValue: b.currentValue,
                  capValue: b.capValue,
                  action: b.policy.onHardCap,
                },
              }),
            );
          }
        }

        const detailedEntry: DetailedBudgetLedgerEntry = {
          ...BudgetLedgerEntry.parse({
            id: ledgerId,
            projectId: input.projectId,
            workflowRunId: input.workflowRunId,
            taskId: input.taskId,
            attemptId: input.attemptId,
            agentId: input.agentId,
            inputTokens: r.inputTokens,
            outputTokens: r.outputTokens,
            costUsd: r.costUsd,
            provenance: r.provenance,
            calculationNote: r.calculationNote,
            recordedAt: recordedIso,
          }),
          wallMs: r.wallMs,
          retryCount,
          source: r.source,
          provider: r.provider,
          quotaState,
          quotaResetsAt:
            validQuotaResetsMs !== null ? new Date(validQuotaResetsMs).toISOString() : null,
        };

        const state: RecordedUsageOutcome['state'] =
          evalRes.breach !== null
            ? 'PAUSED_HARD_CAP'
            : evalRes.warnings.length > 0
              ? 'WARNING'
              : 'OK';

        return {
          entry: detailedEntry,
          state,
          warnings: evalRes.warnings,
          triggeredHardCap:
            evalRes.breach !== null
              ? {
                  limitKind: evalRes.breach.limitKind,
                  scope: evalRes.breach.policy.scope,
                  targetId: evalRes.breach.policy.targetId,
                  action: evalRes.breach.policy.onHardCap,
                }
              : null,
          checkpoint,
        };
      });

      this.publishOutbox(outboxEvents);
      return ok(outcome);
    } catch (error: unknown) {
      return err(
        createNexaError(
          'E_INTERNAL',
          error instanceof Error ? error.message : 'Failed to record budget usage',
        ),
      );
    }
  }

  private countActiveRunningTasks(params: {
    readonly scope: BudgetScope;
    readonly projectId: string;
    readonly targetId: string;
  }): number {
    const activeStates = `'ASSIGNED','RUNNING','REVIEWING','VERIFYING'`;
    if (params.scope === 'WORKFLOW_RUN') {
      const r = this.nexaDb.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM tasks WHERE workflow_run_id = ? AND state IN (${activeStates})`,
        )
        .get(params.targetId) as { cnt: number } | undefined;
      return r?.cnt ?? 0;
    }
    if (params.scope === 'AGENT') {
      const r = this.nexaDb.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM tasks WHERE project_id = ? AND assigned_agent_id = ? AND state IN (${activeStates})`,
        )
        .get(params.projectId, params.targetId) as { cnt: number } | undefined;
      return r?.cnt ?? 0;
    }
    if (params.scope === 'TASK') {
      const r = this.nexaDb.db
        .prepare(`SELECT COUNT(*) AS cnt FROM tasks WHERE id = ? AND state IN (${activeStates})`)
        .get(params.targetId) as { cnt: number } | undefined;
      return r?.cnt ?? 0;
    }
    const r = this.nexaDb.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM tasks WHERE project_id = ? AND state IN (${activeStates})`,
      )
      .get(params.projectId) as { cnt: number } | undefined;
    return r?.cnt ?? 0;
  }

  public evaluatePreDispatchBudget(
    input: EvaluatePreDispatchBudgetInput,
  ): Result<PreDispatchBudgetDecision, NexaError> {
    const nowMs = this.nowFn();
    const occurredIso = new Date(nowMs).toISOString();
    const actor = input.actor ?? DEFAULT_BUDGET_ACTOR;
    const outboxEvents: EventRecord[] = [];

    // 1. Provider quota check
    const provider =
      input.provider ??
      (input.agentId ? (this.lookupAgentMeta(input.agentId).provider ?? undefined) : undefined);

    if (provider) {
      const quota = this.getProviderQuotaState(input.projectId, provider);
      if (quota.state === 'EXHAUSTED') {
        return err(
          createNexaError(
            'E_QUOTA_EXHAUSTED',
            `Provider ${provider} quota is EXHAUSTED`,
            {
              retriable: true,
              details: {
                limitKind: 'PROVIDER_QUOTA_EXHAUSTED' satisfies BudgetLimitKind,
                provider,
                resetsAt: quota.resetsAt,
              },
            },
          ),
        );
      }
    }

    const policies = this.collectApplicablePolicies({
      projectId: input.projectId,
      workflowRunId: input.workflowRunId,
      taskId: input.taskId,
      agentId: input.agentId,
    });

    // 2. Operational concurrency & retry guardrails
    for (const policy of policies) {
      if (policy.maxConcurrency !== null) {
        const runningCount =
          input.activeConcurrentTasks !== undefined
            ? input.activeConcurrentTasks
            : this.countActiveRunningTasks({
                scope: policy.scope,
                projectId: input.projectId,
                targetId: policy.targetId,
              });
        if (runningCount >= policy.maxConcurrency) {
          return err(
            createNexaError(
              'E_BUDGET_EXCEEDED',
              `Max concurrency limit reached on ${policy.scope}(${policy.targetId}): ${runningCount} >= ${policy.maxConcurrency}`,
              {
                retriable: false,
                details: {
                  limitKind: 'MAX_CONCURRENCY' satisfies BudgetLimitKind,
                  scope: policy.scope,
                  targetId: policy.targetId,
                  activeConcurrentTasks: runningCount,
                  maxConcurrency: policy.maxConcurrency,
                  action: 'BLOCK_NEW_DISPATCH',
                  state: 'PAUSED_HARD_CAP',
                },
              },
            ),
          );
        }
      }

      if (policy.maxRetries !== null) {
        let upcomingRetryIndex = input.retryCount;
        if (upcomingRetryIndex === undefined && input.taskId) {
          const priorLedgerRows = this.nexaDb.db
            .prepare('SELECT COUNT(*) AS cnt FROM budget_ledger WHERE task_id = ?')
            .get(input.taskId) as { cnt: number } | undefined;
          // 0 prior ledger attempts => initial run (retry #0); k prior attempts => upcoming retry #k
          upcomingRetryIndex = priorLedgerRows?.cnt ?? 0;
        }
        if (upcomingRetryIndex !== undefined && upcomingRetryIndex > policy.maxRetries) {
          return err(
            createNexaError(
              'E_BUDGET_EXCEEDED',
              `Max retry budget exceeded on ${policy.scope}(${policy.targetId}): retry ${upcomingRetryIndex} > maxRetries ${policy.maxRetries}`,
              {
                retriable: false,
                details: {
                  limitKind: 'MAX_RETRIES' satisfies BudgetLimitKind,
                  scope: policy.scope,
                  targetId: policy.targetId,
                  retryCount: upcomingRetryIndex,
                  maxRetries: policy.maxRetries,
                  action: policy.onHardCap,
                  state: 'PAUSED_HARD_CAP',
                },
              },
            ),
          );
        }
      }
    }

    // 3. Monetary & token caps (including dailyLimitUsd, perTaskLimitUsd, hardCapUsd, hardCapTokens)
    const extraUsd = Math.max(0, input.estimatedCostUsd ?? 0);
    const extraTokens = Math.max(0, Math.floor(input.estimatedTokens ?? 0));

    const evalRes = this.nexaDb.withImmediateTransaction(() => {
      const checked = this.evaluateThresholdsForPolicies({
        policies,
        projectId: input.projectId,
        workflowRunId: input.workflowRunId ?? null,
        taskId: input.taskId ?? null,
        extraProjectedUsd: extraUsd,
        extraProjectedTokens: extraTokens,
        nowMs,
        actor,
        outboxEvents,
      });

      let checkpoint: Checkpoint | null = null;
      if (checked.breach !== null) {
        const b = checked.breach;
        if (b.policy.onHardCap === 'AUTO_PAUSE_CHECKPOINT') {
          checkpoint = this.writeAutoPauseCheckpoint(
            input.projectId,
            input.workflowRunId ?? null,
            actor,
            occurredIso,
            outboxEvents,
            {
              policyId: b.policy.id,
              scope: b.policy.scope,
              targetId: b.policy.targetId,
              limitKind: b.limitKind,
              currentValue: b.currentValue,
              capValue: b.capValue,
              action: b.policy.onHardCap,
            },
          );
        } else if (this.emitEvents) {
          outboxEvents.push(
            this.eventStore.appendEvent({
              type: 'BUDGET_PAUSED',
              occurredAt: occurredIso,
              projectId: input.projectId,
              workflowRunId: input.workflowRunId ?? null,
              taskId: input.taskId ?? null,
              actor,
              trust: 'CONTROL_PLANE',
              payload: {
                policyId: b.policy.id,
                scope: b.policy.scope,
                targetId: b.policy.targetId,
                limitKind: b.limitKind,
                currentValue: b.currentValue,
                capValue: b.capValue,
                action: b.policy.onHardCap,
              },
            }),
          );
        }
      }

      return { ...checked, checkpoint };
    });

    this.publishOutbox(outboxEvents);

    if (evalRes.breach !== null) {
      const b = evalRes.breach;
      return err(
        createNexaError('E_BUDGET_EXCEEDED', b.message, {
          retriable: false,
          details: {
            limitKind: b.limitKind,
            policyId: b.policy.id,
            scope: b.policy.scope,
            targetId: b.policy.targetId,
            currentValue: b.currentValue,
            capValue: b.capValue,
            action: b.policy.onHardCap,
            state: 'PAUSED_HARD_CAP',
            checkpoint: evalRes.checkpoint,
            warnings: evalRes.warnings,
          },
        }),
      );
    }

    const countEstimated = policies.every((p) => p.countEstimatedTowardsCap);
    const dailySpentUsd = this.computeDailySpentUsd(input.projectId, nowMs, countEstimated);
    const taskSpentUsd = input.taskId
      ? this.computeTaskSpentUsd(input.projectId, input.taskId, countEstimated)
      : 0;

    return ok({
      allowed: true,
      state: evalRes.warnings.length > 0 ? 'WARNING' : 'OK',
      warnings: evalRes.warnings,
      evaluatedPolicies: policies,
      dailySpentUsd,
      taskSpentUsd,
      checkpoint: null,
    });
  }

  public getBudgetSummary(
    input: GetBudgetSummaryInput,
  ): Result<DetailedBudgetSummary, NexaError> {
    const scope: BudgetScope =
      input.scope ??
      (input.taskId
        ? 'TASK'
        : input.workflowRunId
          ? 'WORKFLOW_RUN'
          : 'PROJECT');
    const targetId =
      input.targetId ??
      (scope === 'TASK' && input.taskId
        ? input.taskId
        : scope === 'WORKFLOW_RUN' && input.workflowRunId
          ? input.workflowRunId
          : input.projectId);

    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();

    const storedPolicy = this.getPolicy(input.projectId, scope, targetId);
    const effectiveExtendedPolicy: ExtendedBudgetPolicy =
      storedPolicy ?? {
        id: newId('bud', nowMs),
        projectId: input.projectId,
        scope,
        targetId,
        hardCapUsd: null,
        maxBudgetUsd: null,
        softWarnRatio: 0.8,
        warningThresholdRatio: 0.8,
        hardCapTokens: null,
        onHardCap: 'AUTO_PAUSE_CHECKPOINT',
        countEstimatedTowardsCap: true,
        maxConcurrency: null,
        maxRetries: null,
        dailyLimitUsd: null,
        perTaskLimitUsd: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

    const contractPolicy = toContractPolicy(effectiveExtendedPolicy);

    const entries = this.listLedgerEntries({
      projectId: input.projectId,
      ...(scope === 'WORKFLOW_RUN' ? { workflowRunId: targetId } : {}),
      ...(scope === 'TASK' ? { taskId: targetId } : {}),
      ...(scope === 'AGENT' ? { agentId: targetId } : {}),
    });

    const buckets: Record<Provenance, ProvenanceBucketSummary> = {
      MEASURED: createEmptyBucket('MEASURED'),
      ESTIMATED: createEmptyBucket('ESTIMATED'),
      USER_CONFIGURED: createEmptyBucket('USER_CONFIGURED'),
      UNKNOWN: createEmptyBucket('UNKNOWN'),
    };

    let unknownCostEntryCount = 0;
    let totalDurationMs = 0;
    let totalRetries = 0;
    const maxRetryByTask = new Map<string, number>();
    const perTaskCostsUsd: Record<string, number> = {};

    for (const entry of entries) {
      const prevBucket = buckets[entry.provenance];
      const inTok = entry.inputTokens ?? 0;
      const outTok = entry.outputTokens ?? 0;
      const usd = entry.costUsd ?? 0;

      buckets[entry.provenance] = {
        provenance: entry.provenance,
        entryCount: prevBucket.entryCount + 1,
        inputTokens: prevBucket.inputTokens + inTok,
        outputTokens: prevBucket.outputTokens + outTok,
        totalTokens: prevBucket.totalTokens + inTok + outTok,
        costUsd: roundUsd(prevBucket.costUsd + usd),
      };

      if (entry.costUsd === null || entry.provenance === 'UNKNOWN') {
        unknownCostEntryCount += 1;
      } else if (
        entry.provenance !== 'ESTIMATED' ||
        effectiveExtendedPolicy.countEstimatedTowardsCap
      ) {
        perTaskCostsUsd[entry.taskId] = roundUsd(
          (perTaskCostsUsd[entry.taskId] ?? 0) + entry.costUsd,
        );
      }

      totalDurationMs += entry.wallMs;
      const prevMaxRetry = maxRetryByTask.get(entry.taskId) ?? 0;
      if (entry.retryCount > prevMaxRetry) {
        maxRetryByTask.set(entry.taskId, entry.retryCount);
      }
    }

    for (const r of maxRetryByTask.values()) {
      totalRetries += r;
    }

    const measuredUsd = buckets.MEASURED.costUsd;
    const estimatedUsd = buckets.ESTIMATED.costUsd;
    const userConfiguredUsd = buckets.USER_CONFIGURED.costUsd;

    const totalAccountedUsd = roundUsd(
      measuredUsd +
        userConfiguredUsd +
        (effectiveExtendedPolicy.countEstimatedTowardsCap ? estimatedUsd : 0),
    );

    const totalAccountedTokens =
      buckets.MEASURED.totalTokens +
      buckets.USER_CONFIGURED.totalTokens +
      (effectiveExtendedPolicy.countEstimatedTowardsCap ? buckets.ESTIMATED.totalTokens : 0) +
      buckets.UNKNOWN.totalTokens;

    const remainingUsd =
      effectiveExtendedPolicy.hardCapUsd !== null
        ? roundUsd(Math.max(0, effectiveExtendedPolicy.hardCapUsd - totalAccountedUsd))
        : null;

    const remainingTokens =
      effectiveExtendedPolicy.hardCapTokens !== null
        ? Math.max(0, effectiveExtendedPolicy.hardCapTokens - totalAccountedTokens)
        : null;

    const dailySpentUsd = this.computeDailySpentUsd(
      input.projectId,
      nowMs,
      effectiveExtendedPolicy.countEstimatedTowardsCap,
    );
    const dailyRemainingUsd =
      effectiveExtendedPolicy.dailyLimitUsd !== null
        ? roundUsd(Math.max(0, effectiveExtendedPolicy.dailyLimitUsd - dailySpentUsd))
        : null;

    const taskSpentUsd = input.taskId
      ? this.computeTaskSpentUsd(
          input.projectId,
          input.taskId,
          effectiveExtendedPolicy.countEstimatedTowardsCap,
        )
      : scope === 'TASK'
        ? totalAccountedUsd
        : null;

    let state: BudgetStatusSummary['state'] = 'OK';
    const hardUsdHit =
      effectiveExtendedPolicy.hardCapUsd !== null &&
      totalAccountedUsd >= effectiveExtendedPolicy.hardCapUsd;
    const hardTokHit =
      effectiveExtendedPolicy.hardCapTokens !== null &&
      totalAccountedTokens >= effectiveExtendedPolicy.hardCapTokens;
    const dailyHit =
      effectiveExtendedPolicy.dailyLimitUsd !== null &&
      dailySpentUsd >= effectiveExtendedPolicy.dailyLimitUsd;
    const perTaskHit =
      effectiveExtendedPolicy.perTaskLimitUsd !== null &&
      taskSpentUsd !== null &&
      taskSpentUsd >= effectiveExtendedPolicy.perTaskLimitUsd;

    if (hardUsdHit || hardTokHit || dailyHit || perTaskHit) {
      state = 'PAUSED_HARD_CAP';
    } else {
      const warnUsd =
        effectiveExtendedPolicy.hardCapUsd !== null &&
        totalAccountedUsd / effectiveExtendedPolicy.hardCapUsd >=
          effectiveExtendedPolicy.softWarnRatio;
      const warnTok =
        effectiveExtendedPolicy.hardCapTokens !== null &&
        totalAccountedTokens / effectiveExtendedPolicy.hardCapTokens >=
          effectiveExtendedPolicy.softWarnRatio;
      const warnDaily =
        effectiveExtendedPolicy.dailyLimitUsd !== null &&
        dailySpentUsd / effectiveExtendedPolicy.dailyLimitUsd >=
          effectiveExtendedPolicy.softWarnRatio;
      const warnTask =
        effectiveExtendedPolicy.perTaskLimitUsd !== null &&
        taskSpentUsd !== null &&
        taskSpentUsd / effectiveExtendedPolicy.perTaskLimitUsd >=
          effectiveExtendedPolicy.softWarnRatio;

      if (warnUsd || warnTok || warnDaily || warnTask) {
        state = 'WARNING';
      }
    }

    const statusSummary = BudgetStatusSummary.parse({
      policy: contractPolicy,
      measuredUsd,
      estimatedUsd,
      userConfiguredUsd,
      unknownCostEntryCount,
      totalAccountedUsd,
      remainingUsd,
      state,
    });

    return ok({
      ...statusSummary,
      extendedPolicy: effectiveExtendedPolicy,
      statusSummary,
      provenanceBreakdown: buckets,
      measuredInputTokens: buckets.MEASURED.inputTokens,
      measuredOutputTokens: buckets.MEASURED.outputTokens,
      estimatedInputTokens: buckets.ESTIMATED.inputTokens,
      estimatedOutputTokens: buckets.ESTIMATED.outputTokens,
      userConfiguredInputTokens: buckets.USER_CONFIGURED.inputTokens,
      userConfiguredOutputTokens: buckets.USER_CONFIGURED.outputTokens,
      totalAccountedTokens,
      remainingTokens,
      totalDurationMs,
      agentCallCount: entries.length,
      totalRetries,
      dailySpentUsd,
      dailyRemainingUsd,
      perTaskCostsUsd,
      taskSpentUsd,
      providerQuotas: this.listProviderQuotas(input.projectId),
    });
  }

  public listLedgerEntries(
    filter: ListLedgerEntriesFilter = {},
  ): readonly DetailedBudgetLedgerEntry[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter.projectId !== undefined) {
      clauses.push('l.project_id = ?');
      params.push(filter.projectId);
    }
    if (filter.workflowRunId !== undefined) {
      clauses.push('l.workflow_run_id = ?');
      params.push(filter.workflowRunId);
    }
    if (filter.taskId !== undefined) {
      clauses.push('l.task_id = ?');
      params.push(filter.taskId);
    }
    if (filter.agentId !== undefined) {
      clauses.push('l.agent_id = ?');
      params.push(filter.agentId);
    }
    if (filter.provenance !== undefined) {
      clauses.push('l.provenance = ?');
      params.push(filter.provenance);
    }
    if (filter.sinceIso !== undefined) {
      const sinceMs = Date.parse(filter.sinceIso);
      if (!Number.isNaN(sinceMs)) {
        clauses.push('l.recorded_at >= ?');
        params.push(sinceMs);
      }
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limitSql =
      filter.limit !== undefined ? `LIMIT ${Math.max(1, Math.floor(filter.limit))}` : '';

    const sql = this.extensionTablesAvailable
      ? `SELECT l.*,
                m.wall_ms,
                m.retry_count,
                m.source,
                m.provider,
                m.quota_state,
                m.quota_resets_at,
                a.started_at AS att_started_at,
                a.ended_at AS att_ended_at,
                a.attempt AS att_number
           FROM budget_ledger l
           LEFT JOIN budget_attempt_metrics m ON m.ledger_id = l.id
           LEFT JOIN attempts a ON a.id = l.attempt_id
           ${whereSql}
          ORDER BY l.recorded_at ASC, l.id ASC
           ${limitSql}`
      : `SELECT l.*,
                NULL AS wall_ms,
                NULL AS retry_count,
                NULL AS source,
                NULL AS provider,
                NULL AS quota_state,
                NULL AS quota_resets_at,
                a.started_at AS att_started_at,
                a.ended_at AS att_ended_at,
                a.attempt AS att_number
           FROM budget_ledger l
           LEFT JOIN attempts a ON a.id = l.attempt_id
           ${whereSql}
          ORDER BY l.recorded_at ASC, l.id ASC
           ${limitSql}`;

    const rows = this.nexaDb.db
      .prepare(sql)
      .all(...params) as unknown as RawLedgerJoinedRow[];

    return rows.map((r) => hydrateLedgerRow(r));
  }
}

export function createBudgetManager(options: ForgeBudgetManagerOptions): ForgeBudgetManager {
  return new ForgeBudgetManager(options);
}
