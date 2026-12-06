import { z } from 'zod';
import { NexaError } from './errors.js';
import {
  AgentId,
  AttemptId,
  GitCommitSha,
  IsoTimestamp,
  LeaseId,
  ProjectId,
  RepoGlob,
  RepoRelativePath,
  SessionId,
  Sha256Hex,
  SkillId,
  TaskId,
  WorkerId,
  WorkflowRunId,
  WorktreeId,
} from './primitives.js';
import { Permission, RiskTier } from './security.js';
import { TaskState, TransitionReason } from './task-state.js';
import { VerificationLevel } from './verification.js';

export const BenchmarkCategory = z.enum([
  'BUG_FIX',
  'FEATURE_IMPLEMENTATION',
  'REFACTORING',
  'TEST_GENERATION',
  'CODE_REVIEW',
  'DOCUMENTATION',
  'CODE_ANALYSIS',
  'SECURITY_AUDIT',
  'DEPENDENCY_UPGRADE',
  'UI_FRONTEND',
  'DEVOPS_CI',
  'DATA_MIGRATION',
  'PERFORMANCE_OPTIMIZATION',
]);
export type BenchmarkCategory = z.infer<typeof BenchmarkCategory>;

export const RoutingPolicyName = z.enum(['QUALITY_FIRST', 'COST_FIRST', 'BALANCED', 'CUSTOM']);
export type RoutingPolicyName = z.infer<typeof RoutingPolicyName>;

export const TaskKind = z.enum([
  'ANALYSIS',
  'CODE_CHANGE',
  'TEST_AUTHORING',
  'DOCUMENTATION',
  'REVIEW',
  'APPROVAL',
]);
export type TaskKind = z.infer<typeof TaskKind>;

export const CommandSpec = z
  .object({
    bin: z.string().min(1).max(260),
    args: z.array(z.string().max(8192)).max(256).default([]),
    cwd: RepoRelativePath.default('.'),
    env: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/), z.string()).default({}),
    timeoutMs: z.number().int().positive().max(6 * 3_600_000).default(600_000),
  })
  .strict();
export type CommandSpec = z.infer<typeof CommandSpec>;

export const AcceptanceCriterion = z.discriminatedUnion('type', [
  z
    .object({
      id: z.string().regex(/^AC-\d{1,3}$/),
      type: z.literal('COMMAND'),
      description: z.string().max(500),
      command: CommandSpec,
      expectExitCode: z.number().int().default(0),
    })
    .strict(),
  z
    .object({
      id: z.string().regex(/^AC-\d{1,3}$/),
      type: z.literal('FILE_EXISTS'),
      description: z.string().max(500),
      path: RepoRelativePath,
    })
    .strict(),
  z
    .object({
      id: z.string().regex(/^AC-\d{1,3}$/),
      type: z.literal('FILE_CONTAINS'),
      description: z.string().max(500),
      path: RepoRelativePath,
      pattern: z.string().max(500),
      isRegex: z.boolean().default(false),
    })
    .strict(),
  z
    .object({
      id: z.string().regex(/^AC-\d{1,3}$/),
      type: z.literal('ARTIFACT_SCHEMA'),
      description: z.string().max(500),
      artifactKind: z.string().min(1).max(64),
      jsonSchemaRef: z.string().min(1).max(256),
    })
    .strict(),
  z
    .object({
      id: z.string().regex(/^AC-\d{1,3}$/),
      type: z.literal('REVIEWER_CHECK'),
      description: z.string().max(500),
    })
    .strict(),
]);
export type AcceptanceCriterion = z.infer<typeof AcceptanceCriterion>;

export const TaskSpec = z
  .object({
    title: z.string().min(3).max(200),
    goal: z.string().min(1).max(20_000),
    kind: TaskKind,
    priority: z.number().int().min(0).max(100).default(50),
    riskTier: RiskTier.default('MEDIUM'),
    category: BenchmarkCategory,
    dependsOn: z.array(z.string()).default([]),
    key: z.string().regex(/^[a-z0-9][a-z0-9-_]{0,63}$/),
    ownership: z
      .object({
        write: z.array(RepoGlob).default([]),
        read: z.array(RepoGlob).default(['**']),
      })
      .strict()
      .default({ write: [], read: ['**'] }),
    acceptanceCriteria: z.array(AcceptanceCriterion).min(1).max(50),
    verification: z
      .object({
        commands: z.array(CommandSpec).max(20).default([]),
        regressionCommands: z.array(CommandSpec).max(20).default([]),
        allowSameModelReview: z.boolean().default(false),
      })
      .strict(),
    routing: z
      .object({
        policy: RoutingPolicyName.default('BALANCED'),
        customPolicyId: z.string().optional(),
        pinnedAgentId: AgentId.optional(),
        excludedAgentIds: z.array(AgentId).default([]),
      })
      .strict()
      .default({ policy: 'BALANCED', excludedAgentIds: [] }),
    permissions: z.array(Permission).default(['fs:read']),
    retry: z
      .object({
        maxAttempts: z.number().int().min(1).max(10).default(3),
      })
      .strict()
      .default({ maxAttempts: 3 }),
    timeoutMs: z.number().int().positive().max(6 * 3_600_000).default(1_800_000),
    resources: z
      .object({
        cpuSlots: z.number().int().min(1).max(64).default(1),
        memoryMb: z.number().int().min(64).max(262_144).default(1024),
      })
      .strict()
      .default({ cpuSlots: 1, memoryMb: 1024 }),
    onUpstreamCancel: z.enum(['CANCEL', 'BLOCK']).default('CANCEL'),
    onBlocked: z
      .union([z.literal('WAIT'), z.object({ failAfterMs: z.number().int().positive() }).strict()])
      .default('WAIT'),
    skillId: SkillId.optional(),
  })
  .strict()
  .superRefine((spec, ctx) => {
    if (spec.kind !== 'APPROVAL' && spec.verification.commands.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['verification', 'commands'],
        message: 'Non-APPROVAL tasks must specify at least one verification command',
      });
    }
    if (
      spec.kind !== 'APPROVAL' &&
      !spec.acceptanceCriteria.some((ac) => ac.type !== 'REVIEWER_CHECK')
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['acceptanceCriteria'],
        message: 'Non-APPROVAL tasks require at least one deterministic acceptance criterion',
      });
    }
    if (
      (spec.kind === 'CODE_CHANGE' || spec.kind === 'TEST_AUTHORING' || spec.kind === 'DOCUMENTATION') &&
      spec.ownership.write.length === 0
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ownership', 'write'],
        message: `${spec.kind} tasks must declare non-empty ownership.write globs`,
      });
    }
  });
export type TaskSpec = z.infer<typeof TaskSpec>;

export const Task = z
  .object({
    id: TaskId,
    projectId: ProjectId,
    workflowRunId: WorkflowRunId,
    key: z.string().regex(/^[a-z0-9][a-z0-9-_]{0,63}$/),
    spec: TaskSpec,
    specHash: Sha256Hex,
    state: TaskState,
    version: z.number().int().nonnegative(),
    fencingSeq: z.number().int().nonnegative().default(0),
    attempt: z.number().int().nonnegative(),
    manualRequeueCount: z.number().int().nonnegative(),
    priority: z.number().int().min(0).max(100),
    effectivePriority: z.number().int().min(0).max(100),
    criticalPathLen: z.number().int().nonnegative().default(0),
    assignedAgentId: AgentId.nullable(),
    leaseId: LeaseId.nullable(),
    verificationLevel: VerificationLevel.nullable(),
    blockedReason: TransitionReason.nullable(),
    lastError: NexaError.nullable(),
    retryNotBefore: IsoTimestamp.nullable(),
    cancelRequestedAt: IsoTimestamp.nullable(),
    createdSeq: z.number().int().positive(),
    createdAt: IsoTimestamp,
    updatedAt: IsoTimestamp,
  })
  .strict();
export type Task = z.infer<typeof Task>;

export const DagEdgeCondition = z
  .object({
    on: z.enum(['UPSTREAM_COMPLETED', 'ARTIFACT_FIELD_EQUALS']),
    artifactKind: z.string().optional(),
    jsonPointer: z.string().optional(),
    equals: z.union([z.string(), z.number(), z.boolean()]).optional(),
  })
  .strict();
export type DagEdgeCondition = z.infer<typeof DagEdgeCondition>;

export const DagEdge = z
  .object({
    workflowRunId: WorkflowRunId,
    fromTaskId: TaskId,
    toTaskId: TaskId,
    kind: z.enum(['HARD', 'CONDITIONAL']).default('HARD'),
    condition: DagEdgeCondition.optional(),
  })
  .strict()
  .refine((e) => e.fromTaskId !== e.toTaskId, 'Self-edge is not allowed');
export type DagEdge = z.infer<typeof DagEdge>;

export const Lease = z
  .object({
    id: LeaseId,
    taskId: TaskId,
    workerId: WorkerId,
    processId: z.number().int(),
    processStartedAt: IsoTimestamp,
    fencingToken: z.number().int().positive(),
    acquiredAt: IsoTimestamp,
    heartbeatAt: IsoTimestamp,
    expiresAt: IsoTimestamp,
    ttlMs: z.number().int().min(5_000).max(300_000).default(30_000),
  })
  .strict();
export type Lease = z.infer<typeof Lease>;

export const AttemptOutcome = z.enum([
  'IN_PROGRESS',
  'EXITED',
  'CRASHED',
  'TIMED_OUT',
  'CANCELLED',
  'LEASE_LOST',
]);
export type AttemptOutcome = z.infer<typeof AttemptOutcome>;

export const Attempt = z
  .object({
    id: AttemptId,
    taskId: TaskId,
    attempt: z.number().int().positive(),
    idempotencyKey: Sha256Hex,
    agentId: AgentId,
    sessionId: SessionId.nullable(),
    worktreeId: WorktreeId.nullable(),
    baseCommit: GitCommitSha,
    checkpointCommit: GitCommitSha.nullable(),
    agentPid: z.number().int().nullable(),
    agentPidStartedAt: IsoTimestamp.nullable(),
    exitCode: z.number().int().nullable(),
    exitSignal: z.string().nullable(),
    startedAt: IsoTimestamp.nullable(),
    endedAt: IsoTimestamp.nullable(),
    outcome: AttemptOutcome,
  })
  .strict();
export type Attempt = z.infer<typeof Attempt>;

export const ConcurrencyCaps = z
  .object({
    maxConcurrentTasks: z.number().int().min(1).max(64).default(4),
    maxPerAgent: z.record(z.number().int().min(1)).default({}),
    maxPerProvider: z.record(z.number().int().min(1)).default({}),
    cpuSlots: z.number().int().min(1).default(4),
    memoryMb: z.number().int().min(256).default(8192),
  })
  .strict();
export type ConcurrencyCaps = z.infer<typeof ConcurrencyCaps>;

export interface RunningTaskSummary {
  readonly taskId: TaskId;
  readonly agentId: AgentId;
  readonly provider: string;
  readonly cpuSlots: number;
  readonly memoryMb: number;
  readonly writeGlobs: readonly string[];
}

export interface SchedulerSnapshot {
  readonly now: number;
  readonly queued: readonly Task[];
  readonly running: readonly RunningTaskSummary[];
  readonly caps: ConcurrencyCaps;
}
