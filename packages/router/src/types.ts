// SPDX-License-Identifier: Apache-2.0
import type {
  AdapterId,
  AgentId,
  AgentRole,
  CapabilityName,
  HandoffId,
  ProjectId,
  RoutingDecision,
  RoutingExclusionReason,
  RoutingPolicy,
  RoutingPolicyName,
  ScoreBreakdownEntry,
  ScoreProvenance,
  TaskId,
  TaskKind,
  TaskSpec,
  WorkflowRunId,
} from '@nexaforge/contracts';
import type { RegisteredAgentEntry } from '@nexaforge/registry';

export type TaskComplexity = 'LOW' | 'MEDIUM' | 'HIGH';

export const ROUTING_DIMENSIONS = [
  'taskKind',
  'complexity',
  'requiredCapabilities',
  'benchmarkScore',
  'estimatedCost',
  'availableQuota',
  'executionLatency',
  'historicalSuccessRate',
  'reworkRate',
  'riskTierClearance',
  'permissionCeiling',
] as const;

export type RoutingDimension = (typeof ROUTING_DIMENSIONS)[number];

export interface DimensionEvaluation {
  readonly dimension: RoutingDimension;
  readonly score: number;
  readonly passedHardFilter: boolean;
  readonly provenance: ScoreProvenance;
  readonly note: string;
}

export type DisqualificationFilterCode =
  | 'PROFILE_DISABLED'
  | 'MOCK_DISALLOWED_IN_PROD'
  | 'ADAPTER_NOT_INSTALLED'
  | 'ADAPTER_UNHEALTHY'
  | 'ROLE_MISMATCH'
  | 'MISSING_REQUIRED_CAPABILITY'
  | 'RISK_TIER_EXCEEDED'
  | 'PERMISSION_CEILING_EXCEEDED'
  | 'QUOTA_COOLDOWN_ACTIVE'
  | 'QUOTA_EXHAUSTED'
  | 'BUDGET_HARD_CAP_EXCEEDED'
  | 'POLICY_HARD_RULE_FAILED'
  | 'EXCLUDED_BY_CALLER_OR_PIN'
  | 'SELF_REVIEW_FORBIDDEN'
  | 'AT_MAX_CONCURRENCY';

export interface DisqualifiedCandidate {
  readonly agentId: AgentId;
  readonly adapterId: AdapterId;
  readonly provider: string;
  readonly contractReason: RoutingExclusionReason;
  readonly filterCode: DisqualificationFilterCode;
  readonly detail: string;
}

export interface CandidateEvaluation {
  readonly agentId: AgentId;
  readonly adapterId: AdapterId;
  readonly provider: string;
  readonly totalScore: number;
  readonly estimatedCostUsd: number | null;
  readonly costProvenance: ScoreProvenance;
  readonly breakdown: readonly ScoreBreakdownEntry[];
  readonly dimensions: Readonly<Record<RoutingDimension, DimensionEvaluation>>;
}

export interface CustomRoutingPolicyConfig {
  readonly id: string;
  readonly policy: RoutingPolicy;
  readonly preferredAdaptersByTaskKind?: Partial<Readonly<Record<TaskKind, readonly AdapterId[]>>>;
  readonly preferredAdaptersByRole?: Partial<Readonly<Record<AgentRole, readonly AdapterId[]>>>;
}

export interface TokenEstimateOverride {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface RouteTaskInput {
  readonly taskId: TaskId;
  readonly spec: TaskSpec;
  readonly role?: AgentRole;
  readonly policy?: RoutingPolicyName | RoutingPolicy;
  readonly customPolicyId?: string;
  readonly requiredCapabilities?: readonly CapabilityName[];
  readonly runningCountsByAgent?: Readonly<Record<string, number>>;
  readonly remainingBudgetUsd?: number | null;
  readonly authorAgentId?: AgentId | null;
  readonly excludedAgentIds?: readonly AgentId[];
  readonly allowMock?: boolean;
  readonly isDemoMode?: boolean;
  readonly allowDemoBenchmarks?: boolean;
  readonly minMeasuredSamples?: number;
  readonly tokenEstimate?: TokenEstimateOverride;
  readonly projectId?: ProjectId;
  readonly workflowRunId?: WorkflowRunId | null;
  readonly persist?: boolean;
}

export interface RouteTaskOutput {
  readonly decisionId: string;
  readonly decision: RoutingDecision;
  readonly chosenProfile: RegisteredAgentEntry | null;
  readonly complexity: TaskComplexity;
  readonly requiredCapabilities: readonly CapabilityName[];
  readonly candidates: readonly CandidateEvaluation[];
  readonly disqualifiedCandidates: readonly DisqualifiedCandidate[];
  readonly persisted: boolean;
}

export type FallbackTriggerReason =
  | 'E_QUOTA_EXHAUSTED'
  | 'E_ADAPTER_UNAVAILABLE'
  | 'E_PROCESS_CRASHED'
  | 'E_TIMEOUT'
  | 'REWORK';

export interface SelectFallbackInput extends RouteTaskInput {
  readonly failedAgentId: AgentId;
  readonly reason: FallbackTriggerReason;
  readonly retryAfterMs?: number | null;
  readonly cooldownMs?: number;
  readonly priorFailedAgentIds?: readonly AgentId[];
  readonly handoffId?: HandoffId | null;
}

export interface FallbackSelectionResult {
  readonly reason: FallbackTriggerReason;
  readonly failedAgentId: AgentId;
  readonly cooldownApplied: boolean;
  readonly cooldownUntil: string | null;
  readonly affectedCooldownAgentIds: readonly AgentId[];
  readonly excludedAgentIds: readonly AgentId[];
  readonly escalatedPolicy: RoutingPolicyName;
  readonly routing: RouteTaskOutput;
}

export interface PersistedRoutingDecision {
  readonly id: string;
  readonly taskId: TaskId;
  readonly role: AgentRole;
  readonly policy: RoutingPolicyName;
  readonly chosenAgentId: AgentId | null;
  readonly decision: RoutingDecision;
  readonly inputsDigest: string;
  readonly decidedAt: string;
}
