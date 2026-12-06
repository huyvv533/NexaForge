import { z } from 'zod';
import { createNexaError, err, ErrorCode, NexaError, NexaForgeError, Result } from './errors.js';
import {
  Actor,
  AgentId,
  ArtifactId,
  AttemptId,
  BudgetId,
  GitCommitSha,
  HandoffId,
  IsoTimestamp,
  LeaseId,
  MemoryId,
  ProjectId,
  Provenance,
  RepoGlob,
  RepoRelativePath,
  SemVer,
  SessionId,
  Sha256Hex,
  SkillId,
  TaskId,
  WorkflowRunId,
  WorkflowTemplateId,
  WorktreeId,
} from './primitives.js';
import { IsolationTier, Permission, TrustLabel } from './security.js';
import { TaskState } from './task-state.js';
import { BenchmarkCategory, DagEdgeCondition, RoutingPolicyName, TaskSpec } from './tasks.js';
import { FinalDecision, GateId, GateOutcome, VerificationLevel } from './verification.js';

// ============================================================================
// Router & Benchmark
// ============================================================================

export const AdapterId = z.enum([
  'mock',
  'codex',
  'antigravity',
  'claude-code',
  'gemini',
  'opencode',
  'cursor',
  'ollama',
]);
export type AdapterId = z.infer<typeof AdapterId>;

export const CapabilityName = z.enum([
  'nonInteractiveExecution',
  'streamingOutput',
  'structuredEvents',
  'cancellation',
  'sessionResume',
  'modelSelection',
  'workingDirectory',
  'nativeSandbox',
  'nativeWorktree',
  'toolPermissionControl',
  'structuredFinalOutput',
  'usageReporting',
  'costReporting',
  'artifactCollection',
  'healthCheck',
  'quotaReporting',
]);
export type CapabilityName = z.infer<typeof CapabilityName>;

export const CapabilityStatus = z.enum(['SUPPORTED', 'PARTIAL', 'UNSUPPORTED', 'UNVERIFIED']);
export type CapabilityStatus = z.infer<typeof CapabilityStatus>;

export const AgentRole = z.enum(['AUTHOR', 'REVIEWER', 'ANALYST']);
export type AgentRole = z.infer<typeof AgentRole>;

export const AgentProfile = z
  .object({
    id: AgentId,
    displayName: z.string().min(1).max(80),
    adapterId: AdapterId,
    provider: z.string().min(1).max(64),
    model: z.string().max(128).nullable(),
    roles: z.array(AgentRole).min(1),
    enabled: z.boolean().default(true),
    maxConcurrent: z.number().int().min(1).max(16).default(1),
    costModel: z
      .object({
        inputUsdPerMTok: z.number().nonnegative().nullable(),
        outputUsdPerMTok: z.number().nonnegative().nullable(),
        flatUsdPerTask: z.number().nonnegative().nullable(),
        provenance: Provenance,
      })
      .strict(),
    settings: z.record(z.unknown()).default({}),
  })
  .strict();
export type AgentProfile = z.infer<typeof AgentProfile>;

export const ScoreComponent = z.enum([
  'quality',
  'reliability',
  'cost',
  'latency',
  'capabilityFit',
  'loadHeadroom',
]);
export type ScoreComponent = z.infer<typeof ScoreComponent>;

export const RoutingPolicy = z
  .object({
    name: RoutingPolicyName,
    customId: z.string().regex(/^[a-z0-9-]{1,64}$/).optional(),
    weights: z.record(ScoreComponent, z.number().min(0).max(1)),
    hardRules: z
      .array(
        z.discriminatedUnion('rule', [
          z.object({ rule: z.literal('REQUIRE_CAPABILITY'), capability: CapabilityName }).strict(),
          z.object({ rule: z.literal('MAX_ESTIMATED_COST_USD'), value: z.number().positive() }).strict(),
          z.object({ rule: z.literal('ALLOW_PROVIDERS'), providers: z.array(z.string()).min(1) }).strict(),
          z.object({ rule: z.literal('DENY_PROVIDERS'), providers: z.array(z.string()).min(1) }).strict(),
          z.object({ rule: z.literal('LOCAL_ONLY') }).strict(),
          z
            .object({
              rule: z.literal('MIN_BENCHMARK_SAMPLES'),
              category: BenchmarkCategory,
              n: z.number().int().min(1),
            })
            .strict(),
        ]),
      )
      .default([]),
  })
  .strict()
  .refine(
    (p) => Math.abs(Object.values(p.weights).reduce((acc, v) => acc + v, 0) - 1) < 1e-9,
    'RoutingPolicy weights must sum to 1.0',
  );
export type RoutingPolicy = z.infer<typeof RoutingPolicy>;

export const BUILTIN_POLICIES: Readonly<
  Record<Exclude<RoutingPolicyName, 'CUSTOM'>, Readonly<Record<ScoreComponent, number>>>
> = {
  QUALITY_FIRST: {
    quality: 0.55,
    reliability: 0.2,
    capabilityFit: 0.15,
    latency: 0.05,
    cost: 0.05,
    loadHeadroom: 0,
  },
  COST_FIRST: {
    cost: 0.5,
    capabilityFit: 0.2,
    reliability: 0.15,
    quality: 0.1,
    latency: 0.05,
    loadHeadroom: 0,
  },
  BALANCED: {
    quality: 0.3,
    cost: 0.25,
    reliability: 0.2,
    capabilityFit: 0.15,
    latency: 0.05,
    loadHeadroom: 0.05,
  },
} as const;

export const ScoreProvenance = z.enum([
  'MEASURED',
  'ESTIMATED',
  'USER_CONFIGURED',
  'UNKNOWN',
  'UNRATED',
  'INSUFFICIENT_DATA',
  'DEMO',
]);
export type ScoreProvenance = z.infer<typeof ScoreProvenance>;

export const ScoreBreakdownEntry = z
  .object({
    component: ScoreComponent,
    raw: z.number().nullable(),
    score: z.number().min(0).max(1),
    weight: z.number().min(0).max(1),
    contribution: z.number(),
    provenance: ScoreProvenance,
    confidence: z.number().min(0).max(1),
    note: z.string().max(300),
  })
  .strict();
export type ScoreBreakdownEntry = z.infer<typeof ScoreBreakdownEntry>;

export const RoutingExclusionReason = z.enum([
  'DISABLED',
  'NOT_INSTALLED',
  'UNHEALTHY',
  'MISSING_ROLE',
  'MISSING_CAPABILITY',
  'POLICY_RULE',
  'QUOTA_EXHAUSTED',
  'BUDGET_EXCEEDED',
  'EXCLUDED',
  'AT_CAPACITY',
]);
export type RoutingExclusionReason = z.infer<typeof RoutingExclusionReason>;

export const RoutingDecision = z
  .object({
    taskId: TaskId,
    role: AgentRole,
    policy: RoutingPolicyName,
    customPolicyId: z.string().nullable(),
    chosenAgentId: AgentId.nullable(),
    ranked: z.array(
      z
        .object({
          agentId: AgentId,
          total: z.number(),
          breakdown: z.array(ScoreBreakdownEntry),
        })
        .strict(),
    ),
    excluded: z.array(
      z
        .object({
          agentId: AgentId,
          reason: RoutingExclusionReason,
          detail: z.string().max(300),
        })
        .strict(),
    ),
    inputsDigest: Sha256Hex,
    explanation: z.string().max(2000),
    decidedAt: IsoTimestamp,
  })
  .strict();
export type RoutingDecision = z.infer<typeof RoutingDecision>;

export const BenchmarkProvenance = z.enum([
  'MEASURED',
  'INSUFFICIENT_DATA',
  'UNRATED',
  'DEMO',
]);
export type BenchmarkProvenance = z.infer<typeof BenchmarkProvenance>;

export const UsageRecord = z
  .object({
    inputTokens: z.number().int().nonnegative().nullable(),
    outputTokens: z.number().int().nonnegative().nullable(),
    costUsd: z.number().nonnegative().nullable(),
    wallMs: z.number().int().nonnegative(),
    provenance: Provenance,
    source: z.enum(['ADAPTER_REPORTED', 'ESTIMATED_FROM_CHARS', 'USER_CONFIGURED_FLAT', 'NONE']),
  })
  .strict();
export type UsageRecord = z.infer<typeof UsageRecord>;

export const BenchmarkCase = z
  .object({
    id: z.string().regex(/^[a-z0-9-]{3,64}$/),
    category: BenchmarkCategory,
    title: z.string().max(200),
    fixtureRepo: RepoRelativePath,
    taskSpec: TaskSpec,
    expectedGateOutcomes: z.record(GateId, GateOutcome),
    timeoutMs: z.number().int().positive(),
    checksum: Sha256Hex,
  })
  .strict();
export type BenchmarkCase = z.infer<typeof BenchmarkCase>;

export const BenchmarkRun = z
  .object({
    id: z.string().min(1),
    caseId: z.string().min(1),
    agentId: AgentId,
    adapterVersion: z.string(),
    model: z.string().nullable(),
    startedAt: IsoTimestamp,
    durationMs: z.number().int().nonnegative(),
    finalDecision: FinalDecision,
    verificationLevel: VerificationLevel,
    gateOutcomes: z.record(GateId, GateOutcome),
    usage: UsageRecord,
    success: z.boolean(),
    isDemo: z.boolean(),
  })
  .strict();
export type BenchmarkRun = z.infer<typeof BenchmarkRun>;

export const BenchmarkScore = z
  .object({
    agentId: AgentId,
    category: BenchmarkCategory,
    provenance: BenchmarkProvenance,
    n: z.number().int().nonnegative(),
    successRate: z.number().min(0).max(1).nullable(),
    wilsonLower95: z.number().min(0).max(1).nullable(),
    p50DurationMs: z.number().int().nullable(),
    medianCostUsd: z.number().nullable(),
    costProvenance: Provenance,
    lastRunAt: IsoTimestamp.nullable(),
  })
  .strict();
export type BenchmarkScore = z.infer<typeof BenchmarkScore>;

// ============================================================================
// Memory & Secret-Free Handoff Package
// ============================================================================

export const MemoryCategory = z.enum([
  'ARCHITECTURE_DECISION',
  'CODEBASE_FACT',
  'BUG_ROOT_CAUSE',
  'VERIFICATION_LESSON',
  'WORKFLOW_NOTE',
  'USER_PREFERENCE',
]);
export type MemoryCategory = z.infer<typeof MemoryCategory>;

export const MemoryEntry = z
  .object({
    id: MemoryId,
    projectId: ProjectId,
    category: MemoryCategory,
    scope: z.enum(['PROJECT', 'WORKFLOW_RUN', 'TASK']),
    workflowRunId: WorkflowRunId.nullable(),
    taskId: TaskId.nullable(),
    key: z.string().min(1).max(160),
    version: z.number().int().positive(),
    supersedesVersion: z.number().int().positive().nullable(),
    title: z.string().min(1).max(200),
    body: z.string().min(1).max(32_000),
    summaryCompressed: z.string().max(1200).nullable(),
    tags: z.array(z.string().max(48)).max(20).default([]),
    sourceRefs: z.array(ArtifactId).default([]),
    trust: TrustLabel,
    tokenEstimate: z.number().int().nonnegative(),
    contentSha256: Sha256Hex,
    createdBy: Actor,
    createdAt: IsoTimestamp,
    deletedAt: IsoTimestamp.nullable(),
  })
  .strict();
export type MemoryEntry = z.infer<typeof MemoryEntry>;

export const HandoffReason = z.enum([
  'DAG_DOWNSTREAM',
  'VERIFICATION_REWORK',
  'QUOTA_FALLBACK',
  'PROCESS_RECOVERY',
]);
export type HandoffReason = z.infer<typeof HandoffReason>;

export const HandoffPackage = z
  .object({
    id: HandoffId,
    projectId: ProjectId,
    workflowRunId: WorkflowRunId,
    taskId: TaskId,
    fromAttempt: z.number().int().nonnegative(),
    toAttempt: z.number().int().positive(),
    fromAgentId: AgentId.nullable(),
    toAgentId: AgentId.nullable(),
    reason: HandoffReason,
    baseCommitSha: GitCommitSha,
    goalSummary: z.string().max(4000),
    completedUpstreamSummaries: z.array(
      z
        .object({
          taskId: TaskId,
          key: z.string(),
          landedPaths: z.array(RepoRelativePath),
          verificationLevel: VerificationLevel,
          summary: z.string().max(1000),
        })
        .strict(),
    ),
    priorFailureSummary: z
      .object({
        errorCode: ErrorCode.nullable(),
        failedGates: z.array(GateId),
        reworkInstructions: z.string().max(8000),
        failingCommandOutputsRedacted: z.array(z.string().max(2000)),
      })
      .strict()
      .nullable(),
    relevantMemories: z.array(
      z
        .object({
          memoryId: MemoryId,
          version: z.number().int().positive(),
          category: MemoryCategory,
          snippet: z.string().max(1200),
          trust: TrustLabel,
        })
        .strict(),
    ),
    secretScanPassed: z.literal(true),
    redactionCount: z.number().int().nonnegative(),
    packageSha256: Sha256Hex,
    createdAt: IsoTimestamp,
  })
  .strict();
export type HandoffPackage = z.infer<typeof HandoffPackage>;

// ============================================================================
// Unified Adapter SDK Contracts (10 Lifecycle Methods)
// ============================================================================

export const CapabilityReport = z
  .object({
    adapterId: AdapterId,
    adapterVersion: SemVer,
    toolVersion: z.string().nullable(),
    capabilities: z.record(
      CapabilityName,
      z
        .object({
          status: CapabilityStatus,
          note: z.string().max(300),
        })
        .strict(),
    ),
    networkEgress: z.enum(['NONE', 'PROVIDER_API', 'UNKNOWN']),
    checkedAt: IsoTimestamp,
  })
  .strict();
export type CapabilityReport = z.infer<typeof CapabilityReport>;

export function Unsupported(capability: CapabilityName): Result<never, NexaError> {
  return err(
    createNexaError('E_ADAPTER_UNSUPPORTED', `Capability ${capability} is UNSUPPORTED`, {
      retriable: false,
      details: { capability },
    }),
  );
}

export function unsupportedCapability(capability: CapabilityName, adapterId?: string): never {
  throw new NexaForgeError(
    'E_ADAPTER_UNSUPPORTED',
    adapterId
      ? `Adapter ${adapterId} does not support capability: ${capability}`
      : `Capability ${capability} is UNSUPPORTED`,
    {
      retriable: false,
      details: adapterId ? { capability, adapterId } : { capability },
    },
  );
}

export const DiscoveryResult = z
  .object({
    installed: z.boolean(),
    executablePath: z.string().nullable(),
    toolVersion: z.string().nullable(),
    authState: z.enum(['AUTHENTICATED', 'UNAUTHENTICATED', 'UNKNOWN']),
  })
  .strict();
export type DiscoveryResult = z.infer<typeof DiscoveryResult>;

export const ValidatedAdapterConfig = z
  .object({
    adapterId: AdapterId,
    normalizedSettings: z.record(z.unknown()),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type ValidatedAdapterConfig = z.infer<typeof ValidatedAdapterConfig>;

export const StartSessionRequest = z
  .object({
    taskId: TaskId,
    attemptId: AttemptId,
    agent: AgentProfile,
    worktreePath: z.string().min(1),
    grantedPermissions: z.array(Permission),
    envAllowlist: z.array(z.string()),
    timeoutMs: z.number().int().positive(),
  })
  .strict();
export type StartSessionRequest = z.infer<typeof StartSessionRequest>;

export const SessionHandle = z
  .object({
    sessionId: SessionId,
    adapterId: AdapterId,
    nativeSessionId: z.string().nullable(),
    startedAt: IsoTimestamp,
  })
  .strict();
export type SessionHandle = z.infer<typeof SessionHandle>;

export const ExecuteTaskRequest = z
  .object({
    prompt: z.string().max(200_000),
    handoff: HandoffPackage.nullable(),
    outputSchemaPath: z.string().nullable(),
  })
  .strict();
export type ExecuteTaskRequest = z.infer<typeof ExecuteTaskRequest>;

export const ExecutionHandle = z
  .object({
    executionId: z.string().min(1),
    sessionId: SessionId,
    pid: z.number().int().nullable(),
    pidStartedAt: IsoTimestamp.nullable(),
  })
  .strict();
export type ExecutionHandle = z.infer<typeof ExecutionHandle>;

export const OutputChunk = z
  .object({
    seq: z.number().int().nonnegative(),
    stream: z.enum(['stdout', 'stderr', 'event']),
    at: IsoTimestamp,
    data: z.string(),
    trust: z.literal('UNTRUSTED_AGENT_OUTPUT'),
  })
  .strict();
export type OutputChunk = z.infer<typeof OutputChunk>;

export const CancelResult = z
  .object({
    terminated: z.boolean(),
    killedPids: z.array(z.number().int()),
    method: z.string(),
  })
  .strict();
export type CancelResult = z.infer<typeof CancelResult>;

export const ArtifactKind = z.enum([
  'STDOUT',
  'STDERR',
  'EVENT_STREAM',
  'FINAL_MESSAGE',
  'DIFF',
  'TEST_REPORT',
  'REVIEW_REPORT',
  'VERIFICATION_REPORT',
  'HANDOFF',
  'AUDIT_BUNDLE',
  'OTHER',
]);
export type ArtifactKind = z.infer<typeof ArtifactKind>;

export const ArtifactRef = z
  .object({
    id: ArtifactId,
    kind: ArtifactKind,
    path: z.string().min(1),
    sha256: Sha256Hex,
    bytes: z.number().int().nonnegative(),
    trust: TrustLabel,
  })
  .strict();
export type ArtifactRef = z.infer<typeof ArtifactRef>;

export const HealthStatus = z
  .object({
    status: z.enum(['HEALTHY', 'DEGRADED', 'UNAVAILABLE']),
    reasons: z.array(z.string()),
    quota: z
      .object({
        state: z.enum(['OK', 'LOW', 'EXHAUSTED', 'UNKNOWN']),
        resetsAt: IsoTimestamp.nullable(),
      })
      .strict(),
    checkedAt: IsoTimestamp,
  })
  .strict();
export type HealthStatus = z.infer<typeof HealthStatus>;

export interface AgentAdapter {
  readonly id: AdapterId;
  discover(): Promise<Result<DiscoveryResult>>;
  validateConfig(settings: unknown): Result<ValidatedAdapterConfig>;
  startSession(req: StartSessionRequest): Promise<Result<SessionHandle>>;
  executeTask(session: SessionHandle, req: ExecuteTaskRequest): Promise<Result<ExecutionHandle>>;
  streamOutput(exec: ExecutionHandle): AsyncIterable<OutputChunk>;
  cancelExecution(
    exec: ExecutionHandle,
    opts: { graceful: boolean; graceMs: number },
  ): Promise<Result<CancelResult>>;
  collectArtifacts(exec: ExecutionHandle): Promise<Result<readonly ArtifactRef[]>>;
  reportCapabilities(): Promise<CapabilityReport>;
  getUsage(exec: ExecutionHandle): Promise<Result<UsageRecord>>;
  getHealthStatus(): Promise<HealthStatus>;
}

// ============================================================================
// Workspace, Budget, Skills, Workflows, Studio & CLI
// ============================================================================

export const WorktreeState = z.enum([
  'PROVISIONING',
  'ACTIVE',
  'FROZEN',
  'LANDED',
  'DISCARDED',
  'CONFLICTED',
]);
export type WorktreeState = z.infer<typeof WorktreeState>;

export const WorktreeRecord = z
  .object({
    id: WorktreeId,
    projectId: ProjectId,
    workflowRunId: WorkflowRunId,
    taskId: TaskId,
    attemptId: AttemptId,
    path: z.string().min(1),
    branchName: z.string().min(1),
    baseBranch: z.string().min(1),
    baseCommitSha: GitCommitSha,
    headCommitSha: GitCommitSha.nullable(),
    landedCommitSha: GitCommitSha.nullable(),
    isolationTier: IsolationTier,
    state: WorktreeState,
    createdAt: IsoTimestamp,
    updatedAt: IsoTimestamp,
  })
  .strict();
export type WorktreeRecord = z.infer<typeof WorktreeRecord>;

export const OwnershipLock = z
  .object({
    workflowRunId: WorkflowRunId,
    taskId: TaskId,
    leaseId: LeaseId,
    mode: z.enum(['READ', 'WRITE']),
    glob: RepoGlob,
    acquiredAt: IsoTimestamp,
  })
  .strict();
export type OwnershipLock = z.infer<typeof OwnershipLock>;

export const DiffPreview = z
  .object({
    worktreeId: WorktreeId,
    baseCommitSha: GitCommitSha,
    headTreeSha: GitCommitSha,
    files: z.array(
      z
        .object({
          path: RepoRelativePath,
          status: z.enum(['ADDED', 'MODIFIED', 'DELETED', 'RENAMED']),
          oldPath: RepoRelativePath.nullable(),
          additions: z.number().int().nonnegative(),
          deletions: z.number().int().nonnegative(),
          inWriteScope: z.boolean(),
          patchRedacted: z.string().max(100_000),
        })
        .strict(),
    ),
    conflictCheck: z
      .object({
        cleanAgainstTargetHead: z.boolean(),
        conflictingPaths: z.array(RepoRelativePath),
        targetHeadSha: GitCommitSha,
      })
      .strict(),
  })
  .strict();
export type DiffPreview = z.infer<typeof DiffPreview>;

export const BudgetScope = z.enum(['PROJECT', 'WORKFLOW_RUN', 'TASK', 'AGENT']);
export type BudgetScope = z.infer<typeof BudgetScope>;

export const BudgetPolicy = z
  .object({
    id: BudgetId,
    projectId: ProjectId,
    scope: BudgetScope,
    targetId: z.string().min(1),
    hardCapUsd: z.number().positive().nullable(),
    softWarnRatio: z.number().min(0.1).max(0.99).default(0.8),
    hardCapTokens: z.number().int().positive().nullable(),
    onHardCap: z.enum(['AUTO_PAUSE_CHECKPOINT', 'BLOCK_NEW_DISPATCH']).default('AUTO_PAUSE_CHECKPOINT'),
    countEstimatedTowardsCap: z.boolean().default(true),
    createdAt: IsoTimestamp,
    updatedAt: IsoTimestamp,
  })
  .strict();
export type BudgetPolicy = z.infer<typeof BudgetPolicy>;

export const BudgetLedgerEntry = z
  .object({
    id: z.string().min(1),
    projectId: ProjectId,
    workflowRunId: WorkflowRunId,
    taskId: TaskId,
    attemptId: AttemptId,
    agentId: AgentId,
    inputTokens: z.number().int().nonnegative().nullable(),
    outputTokens: z.number().int().nonnegative().nullable(),
    costUsd: z.number().nonnegative().nullable(),
    provenance: Provenance,
    calculationNote: z.string().max(300),
    recordedAt: IsoTimestamp,
  })
  .strict();
export type BudgetLedgerEntry = z.infer<typeof BudgetLedgerEntry>;

export const BudgetStatusSummary = z
  .object({
    policy: BudgetPolicy,
    measuredUsd: z.number().nonnegative(),
    estimatedUsd: z.number().nonnegative(),
    userConfiguredUsd: z.number().nonnegative(),
    unknownCostEntryCount: z.number().int().nonnegative(),
    totalAccountedUsd: z.number().nonnegative(),
    remainingUsd: z.number().nullable(),
    state: z.enum(['OK', 'WARNING', 'PAUSED_HARD_CAP']),
  })
  .strict();
export type BudgetStatusSummary = z.infer<typeof BudgetStatusSummary>;

export const SkillTrustTier = z.enum([
  'BUILTIN',
  'LOCAL_VERIFIED',
  'EXTERNAL_PINNED',
  'UNVERIFIED',
]);
export type SkillTrustTier = z.infer<typeof SkillTrustTier>;

export const SkillManifest = z
  .object({
    id: SkillId,
    name: z.string().min(2).max(80),
    version: SemVer,
    description: z.string().max(1000),
    license: z.string().max(64).default('Apache-2.0'),
    trustTier: SkillTrustTier,
    requiredPermissions: z.array(Permission).default(['fs:read']),
    preferredCategories: z.array(BenchmarkCategory).default([]),
    entrypointPromptFile: RepoRelativePath,
    files: z
      .array(
        z
          .object({
            path: RepoRelativePath,
            sha256: Sha256Hex,
            bytes: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .min(1),
    manifestSha256: Sha256Hex,
  })
  .strict();
export type SkillManifest = z.infer<typeof SkillManifest>;

export const BuiltinWorkflowTemplateId = z.enum([
  'bugfix-verified',
  'feature-delivery',
  'codebase-audit-security',
  'refactor-safe',
  'test-hardening',
  'docs-architecture-sync',
  'dependency-upgrade',
  'incident-root-cause',
  'pr-multi-agent-review',
  'release-readiness-gate',
]);
export type BuiltinWorkflowTemplateId = z.infer<typeof BuiltinWorkflowTemplateId>;

export const WorkflowNodeSpec = z
  .object({
    key: z.string().regex(/^[a-z0-9][a-z0-9-_]{0,63}$/),
    mode: z.enum(['SEQUENTIAL', 'PARALLEL_BRANCH', 'CONDITIONAL', 'APPROVAL_GATE']),
    taskTemplate: TaskSpec,
    when: DagEdgeCondition.optional(),
  })
  .strict();
export type WorkflowNodeSpec = z.infer<typeof WorkflowNodeSpec>;

export const WorkflowDefinition = z
  .object({
    id: WorkflowTemplateId,
    version: SemVer,
    title: z.string().max(120),
    description: z.string().max(1500),
    parameters: z
      .array(
        z
          .object({
            name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,48}$/),
            description: z.string().max(300),
            required: z.boolean().default(true),
            defaultValue: z.string().optional(),
          })
          .strict(),
      )
      .default([]),
    nodes: z.array(WorkflowNodeSpec).min(1).max(64),
    checksum: Sha256Hex,
  })
  .strict();
export type WorkflowDefinition = z.infer<typeof WorkflowDefinition>;

export const StudioViewId = z.enum([
  'overview',
  'dag-graph',
  'tasks',
  'task-detail',
  'verification',
  'approvals',
  'agents',
  'router',
  'benchmarks',
  'workspaces',
  'memory',
  'budget',
  'skills-workflows',
  'audit-settings',
]);
export type StudioViewId = z.infer<typeof StudioViewId>;

export const CANONICAL_CLI_COMMANDS = [
  'init',
  'doctor',
  'agents list',
  'agents check',
  'run',
  'plan',
  'status',
  'tasks list',
  'tasks inspect',
  'logs',
  'verify',
  'resume',
  'cancel',
  'benchmark',
  'memory',
  'skills',
  'workflows',
  'dashboard',
] as const;

export const CLI_EXIT_CODES = {
  OK: 0,
  FAILURE: 1,
  USAGE: 2,
  CONFIG_ENV: 3,
  POLICY_DENIED: 4,
  CONFLICT_BLOCKED: 5,
  INTERRUPTED: 130,
} as const;
export type CliExitCode = (typeof CLI_EXIT_CODES)[keyof typeof CLI_EXIT_CODES];

export const MissionResult = z
  .object({
    workflowRunId: WorkflowRunId,
    projectId: ProjectId,
    status: z.enum(['COMPLETED', 'FAILED', 'BLOCKED', 'CANCELLED', 'AWAITING_APPROVAL']),
    isolationTier: IsolationTier,
    verificationLevel: VerificationLevel.nullable(),
    taskCounts: z.record(TaskState, z.number().int().nonnegative()),
    landedCommitSha: GitCommitSha.nullable(),
    eventChainHead: z
      .object({
        seq: z.number().int().nonnegative(),
        hash: Sha256Hex,
      })
      .strict(),
    budgetSummary: BudgetStatusSummary.nullable(),
    durationMs: z.number().int().nonnegative(),
  })
  .strict();
export type MissionResult = z.infer<typeof MissionResult>;

export const DoctorCheckItem = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1),
    status: z.enum(['PASS', 'WARN', 'FAIL', 'OPTIONAL_MISSING']),
    detail: z.string(),
  })
  .strict();
export type DoctorCheckItem = z.infer<typeof DoctorCheckItem>;

export const DoctorReport = z
  .object({
    ok: z.boolean(),
    platform: z.string(),
    nodeVersion: z.string(),
    isolationTier: IsolationTier,
    checks: z.array(DoctorCheckItem),
    discoveredAgents: z.array(
      z
        .object({
          adapterId: AdapterId,
          installed: z.boolean(),
          executablePath: z.string().nullable(),
          version: z.string().nullable(),
          isDemoOrTestOnly: z.boolean(),
        })
        .strict(),
    ),
    checkedAt: IsoTimestamp,
  })
  .strict();
export type DoctorReport = z.infer<typeof DoctorReport>;

export const InitResult = z
  .object({
    projectId: ProjectId,
    rootDir: z.string().min(1),
    configPath: z.string().min(1),
    databasePath: z.string().min(1),
    isGitRepo: z.boolean(),
    defaultBranch: z.string().nullable(),
    isolationTier: IsolationTier,
    createdAt: IsoTimestamp,
  })
  .strict();
export type InitResult = z.infer<typeof InitResult>;
