import { z } from 'zod';
import { ErrorCode, NexaError } from './errors.js';
import {
  Actor,
  AgentId,
  ArtifactId,
  AttemptId,
   canonicalJson,
  CheckpointId,
  EventId,
  HandoffId,
  IsoTimestamp,
  LeaseId,
  ProjectId,
  RepoGlob,
  RepoRelativePath,
  sha256Hex,
  Sha256Hex,
  TaskId,
  VerificationId,
  WorkerId,
  WorkflowRunId,
} from './primitives.js';
import { Permission, TrustLabel } from './security.js';
import { TaskState, TransitionReason } from './task-state.js';
import { GateId } from './verification.js';

export const GENESIS_EVENT_HASH = '0'.repeat(64);

export const EventType = z.enum([
  'RUN_CREATED',
  'GOAL_ANALYZED',
  'PLAN_ADMITTED',
  'PLAN_REJECTED',
  'RUN_COMPLETED',
  'RUN_FAILED',
  'RUN_CANCELLED',
  'TASK_CREATED',
  'TASK_TRANSITIONED',
  'CANCEL_REQUESTED',
  'TASK_CANCELLED',
  'RETRY_SCHEDULED',
  'PRIORITY_AGED',
  'DEADLOCK_DETECTED',
  'LEASE_ACQUIRED',
  'LEASE_RELEASED',
  'LEASE_EXPIRED',
  'LEASE_RECLAIMED',
  'RECOVERY_STARTED',
  'RECOVERED_ORPHAN',
  'RECOVERY_COMPLETED',
  'ROUTING_DECIDED',
  'ROUTER_FALLBACK',
  'SESSION_STARTED',
  'AGENT_EXITED',
  'AGENT_CRASHED',
  'TIMEOUT_FIRED',
  'PROCESS_TREE_KILLED',
  'ARTIFACT_COLLECTED',
  'USAGE_RECORDED',
  'REVIEW_SUBMITTED',
  'GATE_STARTED',
  'GATE_PASSED',
  'GATE_FAILED',
  'GATE_ERROR',
  'GATE_NOT_APPLICABLE',
  'VERIFICATION_DECIDED',
  'SCOPE_VIOLATION',
  'PATH_ESCAPE_BLOCKED',
  'PERMISSION_DENIED',
  'APPROVAL_REQUESTED',
  'APPROVAL_DECIDED',
  'SECRET_REDACTED',
  'WORKTREE_CREATED',
  'WORKTREE_CHECKPOINTED',
  'WORKTREE_ROLLED_BACK',
  'WORKTREE_DISCARDED',
  'MERGE_CONFLICT_DETECTED',
  'CHANGES_LANDED',
  'BUDGET_THRESHOLD_REACHED',
  'BUDGET_PAUSED',
  'MEMORY_WRITTEN',
  'MEMORY_DELETED',
  'HANDOFF_CREATED',
  'SKILL_INSTALLED',
  'SKILL_REJECTED',
  'CHECKPOINT_WRITTEN',
]);
export type EventType = z.infer<typeof EventType>;

export const EventRecord = z
  .object({
    seq: z.number().int().positive(),
    id: EventId,
    type: EventType,
    schemaVersion: z.literal(1),
    occurredAt: IsoTimestamp,
    projectId: ProjectId,
    workflowRunId: WorkflowRunId.nullable(),
    taskId: TaskId.nullable(),
    actor: Actor,
    payload: z.record(z.unknown()),
    trust: TrustLabel,
    prevHash: Sha256Hex,
    hash: Sha256Hex,
  })
  .strict();
export type EventRecord = z.infer<typeof EventRecord>;

export type EventEnvelopeWithoutHash = Omit<EventRecord, 'hash'>;

export function computeEventHash(prevHash: string, envelopeWithoutHash: EventEnvelopeWithoutHash): string {
  const normalized: EventEnvelopeWithoutHash = {
    ...envelopeWithoutHash,
    prevHash,
  };
  return sha256Hex(`${prevHash}${canonicalJson(normalized)}`);
}

export const EventPayloads = {
  TASK_TRANSITIONED: z
    .object({
      from: TaskState,
      to: TaskState,
      reason: TransitionReason,
      versionAfter: z.number().int().nonnegative(),
      attempt: z.number().int().nonnegative(),
      error: NexaError.optional(),
      fencingToken: z.number().int().positive().optional(),
    })
    .strict(),
  RETRY_SCHEDULED: z
    .object({
      attempt: z.number().int().positive(),
      retryNotBefore: IsoTimestamp,
      backoffMs: z.number().int().nonnegative(),
      causeCode: ErrorCode,
    })
    .strict(),
  RECOVERED_ORPHAN: z
    .object({
      leaseId: LeaseId,
      staleWorkerId: WorkerId,
      killedPids: z.array(z.number().int()),
      fromState: TaskState,
      toState: TaskState,
    })
    .strict(),
  AGENT_CRASHED: z
    .object({
      attemptId: AttemptId,
      exitCode: z.number().int().nullable(),
      signal: z.string().nullable(),
      stderrTailRef: ArtifactId.nullable(),
    })
    .strict(),
  PROCESS_TREE_KILLED: z
    .object({
      rootPid: z.number().int(),
      killedPids: z.array(z.number().int()),
      method: z.enum(['TASKKILL_TREE', 'TASKKILL_TREE_FORCE', 'SIGTERM_PGID', 'SIGKILL_PGID']),
      reason: z.enum(['TIMEOUT', 'CANCEL', 'ORPHAN', 'BUDGET']),
    })
    .strict(),
  GATE_FAILED: z
    .object({
      verificationId: VerificationId,
      gate: GateId,
      summary: z.string().max(2000),
      evidenceRefs: z.array(ArtifactId),
    })
    .strict(),
  SCOPE_VIOLATION: z
    .object({
      attemptId: AttemptId,
      offendingPaths: z.array(
        z
          .object({
            path: RepoRelativePath,
            blobSha: z.string(),
          })
          .strict(),
      ),
      allowedGlobs: z.array(RepoGlob),
    })
    .strict(),
  PERMISSION_DENIED: z
    .object({
      subject: z.enum(['TASK', 'SKILL', 'ADAPTER', 'PROCESS']),
      subjectId: z.string(),
      permission: Permission,
      decision: z.enum(['DENIED', 'APPROVAL_REQUIRED']),
    })
    .strict(),
  ROUTER_FALLBACK: z
    .object({
      fromAgentId: AgentId,
      toAgentId: AgentId.nullable(),
      causeCode: ErrorCode,
      handoffId: HandoffId,
      retryAfterMs: z.number().int().nullable(),
    })
    .strict(),
  TASK_CANCELLED: z
    .object({
      requestedBy: Actor,
      cascade: z.boolean(),
      dependentsAffected: z.array(
        z
          .object({
            taskId: TaskId,
            toState: z.enum(['CANCELLED', 'BLOCKED']),
          })
          .strict(),
      ),
    })
    .strict(),
} as const;

export const CheckpointKind = z.enum([
  'PERIODIC',
  'RUN_BOUNDARY',
  'BUDGET_PAUSE',
  'MANUAL',
  'PRE_LANDING',
]);
export type CheckpointKind = z.infer<typeof CheckpointKind>;

export const Checkpoint = z
  .object({
    id: CheckpointId,
    projectId: ProjectId,
    workflowRunId: WorkflowRunId.nullable(),
    kind: CheckpointKind,
    lastEventSeq: z.number().int().nonnegative(),
    lastEventHash: Sha256Hex,
    tasksDigest: Sha256Hex,
    snapshot: z
      .object({
        tasks: z.array(
          z
            .object({
              id: TaskId,
              state: TaskState,
              version: z.number().int().nonnegative(),
              attempt: z.number().int().nonnegative(),
            })
            .strict(),
        ),
      })
      .strict(),
    createdAt: IsoTimestamp,
  })
  .strict();
export type Checkpoint = z.infer<typeof Checkpoint>;
