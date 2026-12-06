// SPDX-License-Identifier: Apache-2.0
import type {
  Actor,
  AgentId,
  AgentProfile,
  AttemptId,
  BudgetId,
  BudgetLedgerEntry,
  BudgetPolicy,
  BudgetScope,
  BudgetStatusSummary,
  Checkpoint,
  ProjectId,
  Provenance,
  TaskId,
  UsageRecord,
  WorkflowRunId,
} from '@nexaforge/contracts';
import type { EventStore, NexaDatabase } from '@nexaforge/database';
import type { EventBus } from '@nexaforge/event-bus';

export type ProviderQuotaState = 'OK' | 'LOW' | 'EXHAUSTED' | 'UNKNOWN';

export const BUDGET_LIMIT_KINDS = [
  'HARD_CAP_USD',
  'HARD_CAP_TOKENS',
  'DAILY_LIMIT_USD',
  'PER_TASK_LIMIT_USD',
  'MAX_CONCURRENCY',
  'MAX_RETRIES',
  'PROVIDER_QUOTA_EXHAUSTED',
] as const;

export type BudgetLimitKind = (typeof BUDGET_LIMIT_KINDS)[number];

export interface ForgeBudgetManagerOptions {
  readonly db: NexaDatabase;
  readonly eventStore?: EventStore;
  readonly eventBus?: EventBus;
  readonly emitEvents?: boolean;
  readonly now?: () => number;
}

export interface ConfigureBudgetPolicyInput {
  readonly id?: BudgetId;
  readonly projectId: ProjectId;
  readonly scope?: BudgetScope;
  readonly targetId?: string;
  readonly hardCapUsd?: number | null;
  readonly maxBudgetUsd?: number | null;
  readonly softWarnRatio?: number;
  readonly warningThresholdRatio?: number;
  readonly hardCapTokens?: number | null;
  readonly onHardCap?: 'AUTO_PAUSE_CHECKPOINT' | 'BLOCK_NEW_DISPATCH';
  readonly countEstimatedTowardsCap?: boolean;
  readonly maxConcurrency?: number | null;
  readonly maxRetries?: number | null;
  readonly dailyLimitUsd?: number | null;
  readonly perTaskLimitUsd?: number | null;
}

export interface ExtendedBudgetPolicy extends BudgetPolicy {
  readonly maxBudgetUsd: number | null;
  readonly warningThresholdRatio: number;
  readonly maxConcurrency: number | null;
  readonly maxRetries: number | null;
  readonly dailyLimitUsd: number | null;
  readonly perTaskLimitUsd: number | null;
}

export interface ProviderQuotaRecord {
  readonly projectId: ProjectId;
  readonly provider: string;
  readonly state: ProviderQuotaState;
  readonly resetsAt: string | null;
  readonly updatedAt: string;
}

export interface RecordBudgetUsageInput {
  readonly id?: string;
  readonly projectId: ProjectId;
  readonly workflowRunId: WorkflowRunId;
  readonly taskId: TaskId;
  readonly attemptId: AttemptId;
  readonly agentId: AgentId;
  readonly usage?: UsageRecord;
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly costUsd?: number | null;
  readonly wallMs?: number;
  readonly provenance?: Provenance;
  readonly source?: UsageRecord['source'];
  readonly estimatedFromChars?: {
    readonly inputChars: number;
    readonly outputChars: number;
  };
  readonly agentCostModel?: AgentProfile['costModel'];
  readonly retryCount?: number;
  readonly provider?: string;
  readonly providerQuotaState?: ProviderQuotaState;
  readonly providerQuotaResetsAt?: string | null;
  readonly calculationNote?: string;
  readonly actor?: Actor;
  readonly recordedAt?: string;
}

export interface DetailedBudgetLedgerEntry extends BudgetLedgerEntry {
  readonly wallMs: number;
  readonly retryCount: number;
  readonly source: UsageRecord['source'];
  readonly provider: string | null;
  readonly quotaState: ProviderQuotaState;
  readonly quotaResetsAt: string | null;
}

export interface BudgetWarningAlert {
  readonly scope: BudgetScope;
  readonly targetId: string;
  readonly limitKind: BudgetLimitKind;
  readonly currentValue: number;
  readonly capValue: number;
  readonly ratio: number;
  readonly thresholdRatio: number;
  readonly message: string;
}

export interface RecordedUsageOutcome {
  readonly entry: DetailedBudgetLedgerEntry;
  readonly state: 'OK' | 'WARNING' | 'PAUSED_HARD_CAP';
  readonly warnings: readonly BudgetWarningAlert[];
  readonly triggeredHardCap: {
    readonly limitKind: BudgetLimitKind;
    readonly scope: BudgetScope;
    readonly targetId: string;
    readonly action: 'AUTO_PAUSE_CHECKPOINT' | 'BLOCK_NEW_DISPATCH';
  } | null;
  readonly checkpoint: Checkpoint | null;
}

export interface EvaluatePreDispatchBudgetInput {
  readonly projectId: ProjectId;
  readonly workflowRunId?: WorkflowRunId;
  readonly taskId?: TaskId;
  readonly agentId?: AgentId;
  readonly provider?: string;
  readonly activeConcurrentTasks?: number;
  readonly retryCount?: number;
  readonly estimatedCostUsd?: number;
  readonly estimatedTokens?: number;
  readonly actor?: Actor;
}

export interface PreDispatchBudgetDecision {
  readonly allowed: true;
  readonly state: 'OK' | 'WARNING';
  readonly warnings: readonly BudgetWarningAlert[];
  readonly evaluatedPolicies: readonly ExtendedBudgetPolicy[];
  readonly dailySpentUsd: number;
  readonly taskSpentUsd: number;
  readonly checkpoint: null;
}

export interface ProvenanceBucketSummary {
  readonly provenance: Provenance;
  readonly entryCount: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly costUsd: number;
}

export interface GetBudgetSummaryInput {
  readonly projectId: ProjectId;
  readonly scope?: BudgetScope;
  readonly targetId?: string;
  readonly workflowRunId?: WorkflowRunId;
  readonly taskId?: TaskId;
}

export interface DetailedBudgetSummary extends BudgetStatusSummary {
  readonly extendedPolicy: ExtendedBudgetPolicy;
  readonly statusSummary: BudgetStatusSummary;
  readonly provenanceBreakdown: Readonly<Record<Provenance, ProvenanceBucketSummary>>;
  readonly measuredInputTokens: number;
  readonly measuredOutputTokens: number;
  readonly estimatedInputTokens: number;
  readonly estimatedOutputTokens: number;
  readonly userConfiguredInputTokens: number;
  readonly userConfiguredOutputTokens: number;
  readonly totalAccountedTokens: number;
  readonly remainingTokens: number | null;
  readonly totalDurationMs: number;
  readonly agentCallCount: number;
  readonly totalRetries: number;
  readonly dailySpentUsd: number;
  readonly dailyRemainingUsd: number | null;
  readonly perTaskCostsUsd: Readonly<Record<string, number>>;
  readonly taskSpentUsd: number | null;
  readonly providerQuotas: readonly ProviderQuotaRecord[];
}

export interface ListLedgerEntriesFilter {
  readonly projectId?: string;
  readonly workflowRunId?: string;
  readonly taskId?: string;
  readonly agentId?: string;
  readonly provenance?: Provenance;
  readonly sinceIso?: string;
  readonly limit?: number;
}
