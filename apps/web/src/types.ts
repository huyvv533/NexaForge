// SPDX-License-Identifier: Apache-2.0
import type {
  AdapterId,
  AgentRole,
  ApprovalKind,
  ApprovalStatus,
  Attempt,
  BenchmarkCase,
  BenchmarkCategory,
  BenchmarkProvenance,
  BudgetLedgerEntry,
  BudgetPolicy,
  BudgetScope,
  BudgetStatusSummary,
  CapabilityName,
  CapabilityStatus,
  Checkpoint,
  DagEdge,
  DoctorReport,
  ErrorCode,
  EventRecord,
  EventType,
  FinalDecision,
  GateId,
  GateOutcome,
  GateResult,
  HandoffPackage,
  IsolationMetadata,
  IsolationTier,
  MemoryCategory,
  MemoryEntry,
  NexaError,
  Permission,
  Provenance,
  RiskTier,
  RoutingDecision,
  RoutingPolicyName,
  ScoreComponent,
  SkillManifest,
  SkillTrustTier,
  Task,
  TaskState,
  UsageRecord,
  VerificationLevel,
  WorkflowDefinition,
  WorktreeState,
} from '@nexaforge/contracts';

export type ForgeViewKey =
  | 'overview'
  | 'projects'
  | 'agents'
  | 'tasks'
  | 'swarm'
  | 'workflows'
  | 'benchmarks'
  | 'verification'
  | 'workspaces'
  | 'memory'
  | 'skills'
  | 'budget'
  | 'logs'
  | 'settings';

export type StudioTheme = 'light' | 'dark';

export interface ViewNavDefinition {
  readonly key: ForgeViewKey;
  readonly label: string;
  readonly shortLabel: string;
  readonly group: 'Control Plane' | 'Execution & Quality' | 'Governance & State';
  readonly description: string;
  readonly shortcutHint?: string;
}

export interface EventChainHead {
  readonly seq: number;
  readonly hash: string;
}

export interface StudioHealthResponse {
  readonly ok: true;
  readonly status: 'ok';
  readonly host: string;
  readonly port: number;
  readonly startedAt: string;
  readonly views: readonly string[];
  readonly eventChainHead: EventChainHead;
}

export interface StudioRunSummary {
  readonly id: string;
  readonly projectId: string;
  readonly workflowId: string | null;
  readonly goal: string;
  readonly status: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'BLOCKED' | 'CANCELLED' | 'AWAITING_APPROVAL';
  readonly isolationTier: IsolationTier;
  readonly baseBranch: string;
  readonly baseCommitSha: string;
  readonly integrationBranch: string;
  readonly landedCommitSha: string | null;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly taskTotal: number;
  readonly completedCount: number;
}

export interface StudioOverviewData {
  readonly projectCount: number;
  readonly runCount: number;
  readonly recentRuns: readonly StudioRunSummary[];
  readonly taskCount: number;
  readonly taskStateCounts: Readonly<Record<TaskState, number>>;
  readonly verificationCounts: Readonly<Record<string, number>>;
  readonly activeLeasesCount: number;
  readonly pendingApprovalsCount: number;
  readonly memoryEntryCount: number;
  readonly agentCount: number;
  readonly healthyAgentCount: number;
  readonly budgetSummary: BudgetStatusSummary | null;
  readonly eventChain: {
    readonly head: EventChainHead;
    readonly valid: boolean;
    readonly brokenAtSeq: number | null;
  };
  readonly views: readonly string[];
}

export interface NormalizedProjectRecord {
  readonly id: string;
  readonly name: string;
  readonly rootRealpath: string;
  readonly defaultBranch: string;
  readonly isolationTier: IsolationTier;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AgentTelemetrySnapshot {
  readonly totalRuns: number;
  readonly successCount: number;
  readonly reworkCount: number;
  readonly failureCount: number;
  readonly successRate: number | null;
  readonly reworkRate: number | null;
  readonly medianDurationMs: number | null;
  readonly provenance: BenchmarkProvenance;
  readonly updatedAt: string | null;
}

export interface StudioRegisteredAgent {
  readonly profile: {
    readonly id: string;
    readonly displayName: string;
    readonly adapterId: AdapterId;
    readonly provider: string;
    readonly model: string | null;
    readonly roles: readonly AgentRole[];
    readonly enabled: boolean;
    readonly maxConcurrent: number;
    readonly costModel: {
      readonly inputUsdPerMTok: number | null;
      readonly outputUsdPerMTok: number | null;
      readonly flatUsdPerTask: number | null;
      readonly provenance: Provenance;
    };
    readonly settings: Readonly<Record<string, unknown>>;
  };
  readonly capabilities: Readonly<Record<CapabilityName, CapabilityStatus>>;
  readonly maxRiskTier: RiskTier;
  readonly allowedPermissions: readonly Permission[];
  readonly quotaState: 'OK' | 'LOW' | 'EXHAUSTED' | 'UNKNOWN';
  readonly cooldownUntil: string | null;
  readonly cooldownReason: ErrorCode | null;
  readonly healthy: boolean;
  readonly installed: boolean;
  readonly networkEgress: 'NONE' | 'PROVIDER_API' | 'UNKNOWN';
  readonly telemetry: AgentTelemetrySnapshot;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface StudioAgentsPayload {
  readonly profiles: readonly StudioRegisteredAgent[];
  readonly builtinPolicies: Readonly<Record<string, Readonly<Record<ScoreComponent, number>>>>;
}

export interface StudioAdapterProbeItem {
  readonly adapterId: AdapterId;
  readonly discovery: {
    readonly installed: boolean;
    readonly executablePath?: string | null;
    readonly toolVersion?: string | null;
    readonly authState?: string;
    readonly error?: string;
  };
  readonly health: {
    readonly status: 'HEALTHY' | 'DEGRADED' | 'UNAVAILABLE';
    readonly reasons: readonly string[];
    readonly quota: {
      readonly state: 'OK' | 'LOW' | 'EXHAUSTED' | 'UNKNOWN';
      readonly resetsAt: string | null;
    };
    readonly checkedAt: string;
  };
}

export interface StudioAdapterProbesPayload {
  readonly probes: readonly StudioAdapterProbeItem[];
  readonly checkedAt: string;
}

export interface NormalizedWorktreeRecord {
  readonly id: string;
  readonly projectId: string;
  readonly workflowRunId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly path: string;
  readonly branchName: string;
  readonly baseBranch: string;
  readonly baseCommitSha: string;
  readonly headCommitSha: string | null;
  readonly landedCommitSha: string | null;
  readonly isolationTier: IsolationTier;
  readonly state: WorktreeState;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface NormalizedOwnershipLock {
  readonly workflowRunId: string;
  readonly taskId: string;
  readonly leaseId: string;
  readonly mode: 'READ' | 'WRITE';
  readonly glob: string;
  readonly acquiredAt: string;
}

export interface NormalizedLeaseRecord {
  readonly id: string;
  readonly taskId: string;
  readonly workerId: string;
  readonly processId: number;
  readonly fencingToken: number;
  readonly acquiredAt: string;
  readonly heartbeatAt: string;
  readonly expiresAt: string;
  readonly ttlMs: number;
}

export interface NormalizedApprovalRecord {
  readonly id: string;
  readonly projectId: string;
  readonly workflowRunId: string;
  readonly taskId: string;
  readonly kind: ApprovalKind;
  readonly requestedPermissions: readonly Permission[];
  readonly reason: string;
  readonly verificationId: string | null;
  readonly status: ApprovalStatus;
  readonly decisionNote: string | null;
  readonly requestedAt: string;
  readonly expiresAt: string;
  readonly decidedAt: string | null;
}

export interface StudioVerificationRecord {
  readonly id: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly gates: readonly GateResult[];
  readonly finalDecision: FinalDecision;
  readonly verificationLevel: VerificationLevel;
  readonly requiredLevel: VerificationLevel;
  readonly reworkInstructions: string | null;
  readonly reportSha256: string;
  readonly decidedAt: string;
}

export interface StudioTaskDetailData {
  readonly task: Task;
  readonly attempts: readonly Attempt[];
  readonly routingDecisions: readonly RoutingDecision[];
  readonly verifications: readonly StudioVerificationRecord[];
  readonly worktrees: readonly NormalizedWorktreeRecord[];
  readonly approvals: readonly NormalizedApprovalRecord[];
  readonly events: readonly EventRecord[];
}

export interface StudioSwarmData {
  readonly run: {
    readonly id: string;
    readonly projectId: string;
    readonly workflowId: string | null;
    readonly goal: string;
    readonly status: string;
    readonly isolationTier: IsolationTier;
    readonly baseBranch: string;
    readonly baseCommitSha: string;
    readonly integrationBranch: string;
    readonly landedCommitSha: string | null;
    readonly startedAt: string;
    readonly endedAt: string | null;
  } | null;
  readonly nodes: readonly Task[];
  readonly edges: readonly DagEdge[];
  readonly activeLeases: readonly NormalizedLeaseRecord[];
  readonly ownershipLocks: readonly NormalizedOwnershipLock[];
  readonly routingDecisions: readonly RoutingDecision[];
}

export interface StudioBenchmarkLeaderboardEntry {
  readonly agentId: string;
  readonly category: BenchmarkCategory;
  readonly directiveDomain: string;
  readonly provenance: BenchmarkProvenance;
  readonly n: number;
  readonly successRate: number | null;
  readonly wilsonLower95: number | null;
  readonly p50DurationMs: number | null;
  readonly medianCostUsd: number | null;
  readonly medianMeasuredCostUsd: number | null;
  readonly costProvenance: Provenance;
  readonly compositeQualityScore: number | null;
  readonly meanTestPassRate: number | null;
  readonly scopeComplianceRate: number | null;
  readonly meanRetryCount: number | null;
  readonly meanErrorCount: number | null;
  readonly isDemoData: boolean;
  readonly lastRunAt: string | null;
}

export interface StudioBenchmarkRunItem {
  readonly id: string;
  readonly caseId: string;
  readonly category: BenchmarkCategory;
  readonly directiveDomain: string;
  readonly agentId: string;
  readonly adapterVersion: string;
  readonly model: string | null;
  readonly startedAt: string;
  readonly durationMs: number;
  readonly finalDecision: FinalDecision;
  readonly verificationLevel: VerificationLevel;
  readonly gateOutcomes: Readonly<Record<GateId, GateOutcome>>;
  readonly usage: UsageRecord;
  readonly success: boolean;
  readonly isDemo: boolean;
  readonly provenance: 'MEASURED' | 'DEMO';
}

export interface StudioBenchmarksPayload {
  readonly includeDemo: boolean;
  readonly leaderboard: readonly StudioBenchmarkLeaderboardEntry[];
  readonly runs: readonly StudioBenchmarkRunItem[];
  readonly cases: readonly (BenchmarkCase & {
    readonly directiveDomain?: string;
    readonly isDemoFixture?: boolean;
  })[];
}

export interface StudioWorkspaceInfo {
  readonly rootDir: string;
  readonly rootRealpath: string;
  readonly isGitRepo: boolean;
  readonly gitRoot: string | null;
  readonly currentBranch: string | null;
  readonly headCommitSha: string | null;
  readonly isDirty: boolean;
  readonly dirtyFiles: readonly string[];
  readonly nexaforgeInitialized: boolean;
  readonly nexaforgeDir: string;
  readonly isolation: IsolationMetadata;
}

export interface StudioWorkspacesPayload {
  readonly workspace: StudioWorkspaceInfo | null;
  readonly isolation: IsolationMetadata;
  readonly worktrees: readonly NormalizedWorktreeRecord[];
  readonly ownershipLocks: readonly NormalizedOwnershipLock[];
}

export interface NormalizedMemoryItem {
  readonly entry: MemoryEntry;
  readonly score: number | null;
  readonly snippet: string | null;
}

export interface StudioInstalledSkill {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly trustTier: SkillTrustTier;
  readonly enabled: boolean;
  readonly approvedForExecution: boolean;
  readonly rootDir: string | null;
  readonly manifest: SkillManifest;
  readonly metadata: {
    readonly name: string;
    readonly version: string;
    readonly description: string;
    readonly author: string;
    readonly license: string;
    readonly capabilities: readonly string[];
    readonly supportedAgents: readonly AdapterId[];
    readonly permissions: readonly Permission[];
    readonly dependencies: readonly string[];
    readonly entryPoint: string;
    readonly integrityChecksum: string;
  };
  readonly installedAt: string;
  readonly updatedAt: string;
}

export interface StudioSkillVerificationResult {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly trustTier: SkillTrustTier;
  readonly valid: boolean;
  readonly verifiedFiles: number;
  readonly bundleSha256: string | null;
  readonly manifestSha256: string;
  readonly errorCode: string | null;
  readonly message: string;
}

export interface StudioBudgetPayload {
  readonly summary: BudgetStatusSummary | null;
  readonly note?: string;
}

export interface StudioEventsPayload {
  readonly events: readonly EventRecord[];
  readonly head: EventChainHead;
  readonly chainValid: boolean;
  readonly brokenAtSeq: number | null;
}

export interface StudioSettingsPayload {
  readonly host: string;
  readonly port: number;
  readonly repoRoot: string;
  readonly nexaforgeDir: string;
  readonly staticDistDir: string | null;
  readonly allowMock: boolean;
  readonly isDemoMode: boolean;
  readonly isolation: IsolationMetadata;
  readonly builtinPolicies: Readonly<Record<string, Readonly<Record<ScoreComponent, number>>>>;
}

export interface StartOrPlanRunInput {
  readonly mode?: 'plan' | 'run';
  readonly async?: boolean;
  readonly templateId?: string;
  readonly params?: Readonly<Record<string, string>>;
  readonly goal?: string;
  readonly allowDirtyRepo?: boolean;
  readonly decompositionMode?: string;
  readonly riskTier?: RiskTier;
  readonly routingPolicy?: RoutingPolicyName;
}

export interface UpdateBudgetPolicyInput {
  readonly projectId?: string;
  readonly scope: BudgetScope;
  readonly targetId?: string;
  readonly hardCapUsd: number | null;
  readonly hardCapTokens?: number | null;
  readonly softWarnRatio: number;
}

export interface CreateMemoryInput {
  readonly projectId?: string;
  readonly key: string;
  readonly title: string;
  readonly body: string;
  readonly category: MemoryCategory;
  readonly tags: readonly string[];
}

export interface DagPositionedNode {
  readonly id: string;
  readonly key: string;
  readonly title: string;
  readonly subtitle: string;
  readonly state: string;
  readonly layer: number;
  readonly row: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface DagPositionedEdge {
  readonly fromId: string;
  readonly toId: string;
  readonly kind: 'HARD' | 'CONDITIONAL';
  readonly pathD: string;
}

export interface DagLayoutResult {
  readonly width: number;
  readonly height: number;
  readonly layers: readonly (readonly string[])[];
  readonly nodes: readonly DagPositionedNode[];
  readonly edges: readonly DagPositionedEdge[];
}

export interface CommandPaletteAction {
  readonly id: string;
  readonly label: string;
  readonly category: 'Navigation' | 'Quick Action' | 'Theme';
  readonly keywords: readonly string[];
  readonly shortcut?: string;
  readonly onSelect: () => void;
}

export type {
  AdapterId,
  AgentRole,
  ApprovalKind,
  ApprovalStatus,
  Attempt,
  BenchmarkCategory,
  BenchmarkProvenance,
  BudgetLedgerEntry,
  BudgetPolicy,
  BudgetScope,
  BudgetStatusSummary,
  CapabilityName,
  CapabilityStatus,
  Checkpoint,
  DagEdge,
  DoctorReport,
  EventRecord,
  EventType,
  FinalDecision,
  GateId,
  GateOutcome,
  GateResult,
  HandoffPackage,
  IsolationMetadata,
  IsolationTier,
  MemoryCategory,
  MemoryEntry,
  NexaError,
  Permission,
  Provenance,
  RiskTier,
  RoutingDecision,
  RoutingPolicyName,
  ScoreComponent,
  SkillTrustTier,
  Task,
  TaskState,
  VerificationLevel,
  WorkflowDefinition,
  WorktreeState,
};
