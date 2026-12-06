import crypto from 'node:crypto';
import { z } from 'zod';
import { NexaError } from './errors.js';
import { Actor, ArtifactId, SystemComponent, TaskId } from './primitives.js';

export const TaskState = z.enum([
  'CREATED',
  'PLANNED',
  'QUEUED',
  'ASSIGNED',
  'RUNNING',
  'BLOCKED',
  'RETRYING',
  'REVIEWING',
  'VERIFYING',
  'AWAITING_APPROVAL',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
]);
export type TaskState = z.infer<typeof TaskState>;

export const TERMINAL_STATES = ['COMPLETED', 'FAILED', 'CANCELLED'] as const satisfies readonly TaskState[];
export const LEASED_STATES = ['ASSIGNED', 'RUNNING', 'REVIEWING', 'VERIFYING'] as const satisfies readonly TaskState[];

export function isTerminalState(state: TaskState): boolean {
  return (TERMINAL_STATES as readonly string[]).includes(state);
}

export function isLeasedState(state: TaskState): boolean {
  return (LEASED_STATES as readonly string[]).includes(state);
}

export const TransitionReason = z.enum([
  'PLAN_ADMITTED',
  'PLAN_REJECTED',
  'USER_CANCEL',
  'UPSTREAM_CANCELLED',
  'UPSTREAM_FAILED',
  'DEPENDENCIES_MET',
  'LEASE_ACQUIRED',
  'LEASE_RELEASED',
  'LEASE_EXPIRED',
  'BUDGET_PAUSED',
  'NO_ELIGIBLE_AGENT',
  'NO_ELIGIBLE_REVIEWER',
  'SESSION_STARTED',
  'SESSION_START_FAILED',
  'APPROVAL_REQUIRED',
  'PREFLIGHT_DENIED',
  'EXECUTION_FINISHED',
  'PROCESS_CRASHED',
  'TIMEOUT',
  'QUOTA_FALLBACK',
  'NON_RETRIABLE_ERROR',
  'ATTEMPTS_EXHAUSTED',
  'ADAPTER_UNAVAILABLE',
  'BLOCKER_CLEARED',
  'BLOCKER_UNRESOLVABLE',
  'DEADLOCK_DETECTED',
  'BACKOFF_ELAPSED',
  'REVIEW_SUBMITTED',
  'VERIFIED_ACCEPT',
  'SIGNOFF_REQUIRED',
  'VERIFIED_REWORK',
  'VERIFIED_REJECT',
  'VERIFICATION_ERROR',
  'MERGE_CONFLICT',
  'PERMISSION_GRANTED',
  'HUMAN_SIGNED_OFF',
  'HUMAN_REQUESTED_REWORK',
  'HUMAN_DENIED',
  'APPROVAL_EXPIRED',
  'HUMAN_REQUEUE',
]);
export type TransitionReason = z.infer<typeof TransitionReason>;

export const TRANSITIONS: Readonly<Record<TaskState, readonly TaskState[]>> = {
  CREATED: ['PLANNED', 'CANCELLED'],
  PLANNED: ['QUEUED', 'BLOCKED', 'CANCELLED'],
  QUEUED: ['ASSIGNED', 'BLOCKED', 'CANCELLED'],
  ASSIGNED: ['RUNNING', 'QUEUED', 'AWAITING_APPROVAL', 'RETRYING', 'FAILED', 'CANCELLED'],
  RUNNING: ['REVIEWING', 'RETRYING', 'FAILED', 'BLOCKED', 'CANCELLED'],
  BLOCKED: ['QUEUED', 'FAILED', 'CANCELLED'],
  RETRYING: ['QUEUED', 'FAILED', 'CANCELLED'],
  REVIEWING: ['VERIFYING', 'BLOCKED', 'CANCELLED'],
  VERIFYING: ['COMPLETED', 'AWAITING_APPROVAL', 'RETRYING', 'FAILED', 'BLOCKED', 'CANCELLED'],
  AWAITING_APPROVAL: ['QUEUED', 'COMPLETED', 'RETRYING', 'FAILED', 'CANCELLED'],
  COMPLETED: [],
  FAILED: ['QUEUED'],
  CANCELLED: [],
} as const;

export type ActorKind = Actor['kind'];

export interface TransitionSpec {
  readonly id: `T${string}`;
  readonly from: TaskState;
  readonly to: TaskState;
  readonly reasons: readonly TransitionReason[];
  readonly allowedActorKinds: readonly ActorKind[];
  readonly requiredSystemComponents?: readonly SystemComponent[];
}

export const TRANSITION_SPECS: readonly TransitionSpec[] = [
  { id: 'T01', from: 'CREATED', to: 'PLANNED', reasons: ['PLAN_ADMITTED'], allowedActorKinds: ['SYSTEM'], requiredSystemComponents: ['scheduler'] },
  { id: 'T02', from: 'CREATED', to: 'CANCELLED', reasons: ['USER_CANCEL', 'PLAN_REJECTED'], allowedActorKinds: ['HUMAN', 'SYSTEM'] },
  { id: 'T03', from: 'PLANNED', to: 'QUEUED', reasons: ['DEPENDENCIES_MET'], allowedActorKinds: ['SYSTEM'], requiredSystemComponents: ['scheduler'] },
  { id: 'T04', from: 'PLANNED', to: 'BLOCKED', reasons: ['UPSTREAM_FAILED', 'UPSTREAM_CANCELLED'], allowedActorKinds: ['SYSTEM'], requiredSystemComponents: ['scheduler'] },
  { id: 'T05', from: 'PLANNED', to: 'CANCELLED', reasons: ['USER_CANCEL', 'UPSTREAM_CANCELLED'], allowedActorKinds: ['HUMAN', 'SYSTEM'] },
  { id: 'T06', from: 'QUEUED', to: 'ASSIGNED', reasons: ['LEASE_ACQUIRED'], allowedActorKinds: ['WORKER'] },
  { id: 'T07', from: 'QUEUED', to: 'BLOCKED', reasons: ['BUDGET_PAUSED', 'NO_ELIGIBLE_AGENT'], allowedActorKinds: ['SYSTEM'], requiredSystemComponents: ['budget', 'router', 'scheduler'] },
  { id: 'T08', from: 'QUEUED', to: 'CANCELLED', reasons: ['USER_CANCEL', 'UPSTREAM_CANCELLED'], allowedActorKinds: ['HUMAN', 'SYSTEM'] },
  { id: 'T09', from: 'ASSIGNED', to: 'RUNNING', reasons: ['SESSION_STARTED'], allowedActorKinds: ['WORKER'] },
  { id: 'T10', from: 'ASSIGNED', to: 'QUEUED', reasons: ['LEASE_RELEASED', 'LEASE_EXPIRED'], allowedActorKinds: ['WORKER', 'SYSTEM'] },
  { id: 'T11', from: 'ASSIGNED', to: 'AWAITING_APPROVAL', reasons: ['APPROVAL_REQUIRED'], allowedActorKinds: ['SYSTEM', 'WORKER'] },
  { id: 'T12', from: 'ASSIGNED', to: 'RETRYING', reasons: ['SESSION_START_FAILED'], allowedActorKinds: ['WORKER', 'SYSTEM'] },
  { id: 'T13', from: 'ASSIGNED', to: 'FAILED', reasons: ['PREFLIGHT_DENIED', 'SESSION_START_FAILED', 'ATTEMPTS_EXHAUSTED'], allowedActorKinds: ['WORKER', 'SYSTEM'] },
  { id: 'T14', from: 'ASSIGNED', to: 'CANCELLED', reasons: ['USER_CANCEL', 'UPSTREAM_CANCELLED'], allowedActorKinds: ['HUMAN', 'SYSTEM'] },
  { id: 'T15', from: 'RUNNING', to: 'REVIEWING', reasons: ['EXECUTION_FINISHED'], allowedActorKinds: ['WORKER'] },
  { id: 'T16', from: 'RUNNING', to: 'RETRYING', reasons: ['PROCESS_CRASHED', 'TIMEOUT', 'LEASE_EXPIRED', 'QUOTA_FALLBACK'], allowedActorKinds: ['WORKER', 'SYSTEM'] },
  { id: 'T17', from: 'RUNNING', to: 'FAILED', reasons: ['NON_RETRIABLE_ERROR', 'ATTEMPTS_EXHAUSTED', 'PROCESS_CRASHED', 'TIMEOUT'], allowedActorKinds: ['WORKER', 'SYSTEM'] },
  { id: 'T18', from: 'RUNNING', to: 'BLOCKED', reasons: ['BUDGET_PAUSED', 'ADAPTER_UNAVAILABLE'], allowedActorKinds: ['SYSTEM', 'WORKER'] },
  { id: 'T19', from: 'RUNNING', to: 'CANCELLED', reasons: ['USER_CANCEL', 'UPSTREAM_CANCELLED'], allowedActorKinds: ['HUMAN', 'SYSTEM'] },
  { id: 'T20', from: 'BLOCKED', to: 'QUEUED', reasons: ['BLOCKER_CLEARED'], allowedActorKinds: ['HUMAN', 'SYSTEM'] },
  { id: 'T21', from: 'BLOCKED', to: 'FAILED', reasons: ['BLOCKER_UNRESOLVABLE', 'DEADLOCK_DETECTED'], allowedActorKinds: ['SYSTEM', 'HUMAN'] },
  { id: 'T22', from: 'BLOCKED', to: 'CANCELLED', reasons: ['USER_CANCEL', 'UPSTREAM_CANCELLED'], allowedActorKinds: ['HUMAN', 'SYSTEM'] },
  { id: 'T23', from: 'RETRYING', to: 'QUEUED', reasons: ['BACKOFF_ELAPSED'], allowedActorKinds: ['SYSTEM'], requiredSystemComponents: ['scheduler'] },
  { id: 'T24', from: 'RETRYING', to: 'FAILED', reasons: ['ATTEMPTS_EXHAUSTED'], allowedActorKinds: ['SYSTEM'], requiredSystemComponents: ['scheduler'] },
  { id: 'T25', from: 'RETRYING', to: 'CANCELLED', reasons: ['USER_CANCEL', 'UPSTREAM_CANCELLED'], allowedActorKinds: ['HUMAN', 'SYSTEM'] },
  { id: 'T26', from: 'REVIEWING', to: 'VERIFYING', reasons: ['REVIEW_SUBMITTED'], allowedActorKinds: ['WORKER', 'SYSTEM'] },
  { id: 'T27', from: 'REVIEWING', to: 'BLOCKED', reasons: ['NO_ELIGIBLE_REVIEWER'], allowedActorKinds: ['SYSTEM'], requiredSystemComponents: ['router', 'scheduler'] },
  { id: 'T28', from: 'REVIEWING', to: 'CANCELLED', reasons: ['USER_CANCEL', 'UPSTREAM_CANCELLED'], allowedActorKinds: ['HUMAN', 'SYSTEM'] },
  { id: 'T29', from: 'VERIFYING', to: 'COMPLETED', reasons: ['VERIFIED_ACCEPT'], allowedActorKinds: ['SYSTEM'], requiredSystemComponents: ['verifier'] },
  { id: 'T30', from: 'VERIFYING', to: 'AWAITING_APPROVAL', reasons: ['SIGNOFF_REQUIRED'], allowedActorKinds: ['SYSTEM'], requiredSystemComponents: ['verifier'] },
  { id: 'T31', from: 'VERIFYING', to: 'RETRYING', reasons: ['VERIFIED_REWORK'], allowedActorKinds: ['SYSTEM'], requiredSystemComponents: ['verifier'] },
  { id: 'T32', from: 'VERIFYING', to: 'FAILED', reasons: ['VERIFIED_REJECT', 'ATTEMPTS_EXHAUSTED'], allowedActorKinds: ['SYSTEM'], requiredSystemComponents: ['verifier'] },
  { id: 'T33', from: 'VERIFYING', to: 'BLOCKED', reasons: ['VERIFICATION_ERROR', 'MERGE_CONFLICT'], allowedActorKinds: ['SYSTEM'], requiredSystemComponents: ['verifier', 'workspace'] },
  { id: 'T34', from: 'VERIFYING', to: 'CANCELLED', reasons: ['USER_CANCEL', 'UPSTREAM_CANCELLED'], allowedActorKinds: ['HUMAN', 'SYSTEM'] },
  { id: 'T35', from: 'AWAITING_APPROVAL', to: 'QUEUED', reasons: ['PERMISSION_GRANTED'], allowedActorKinds: ['HUMAN'] },
  { id: 'T36', from: 'AWAITING_APPROVAL', to: 'COMPLETED', reasons: ['HUMAN_SIGNED_OFF'], allowedActorKinds: ['HUMAN'] },
  { id: 'T37', from: 'AWAITING_APPROVAL', to: 'RETRYING', reasons: ['HUMAN_REQUESTED_REWORK'], allowedActorKinds: ['HUMAN'] },
  { id: 'T38', from: 'AWAITING_APPROVAL', to: 'FAILED', reasons: ['HUMAN_DENIED', 'APPROVAL_EXPIRED'], allowedActorKinds: ['HUMAN', 'SYSTEM'] },
  { id: 'T39', from: 'AWAITING_APPROVAL', to: 'CANCELLED', reasons: ['USER_CANCEL', 'UPSTREAM_CANCELLED'], allowedActorKinds: ['HUMAN', 'SYSTEM'] },
  { id: 'T40', from: 'FAILED', to: 'QUEUED', reasons: ['HUMAN_REQUEUE'], allowedActorKinds: ['HUMAN'] },
] as const;

export function isLegalTransition(from: TaskState, to: TaskState): boolean {
  return TRANSITIONS[from].includes(to);
}

export function findTransitionSpec(
  from: TaskState,
  to: TaskState,
  reason?: TransitionReason,
): TransitionSpec | undefined {
  return TRANSITION_SPECS.find(
    (spec) => spec.from === from && spec.to === to && (reason === undefined || spec.reasons.includes(reason)),
  );
}

export const TransitionCommand = z
  .object({
    taskId: TaskId,
    from: TaskState,
    to: TaskState,
    expectedVersion: z.number().int().nonnegative(),
    reason: TransitionReason,
    actor: Actor,
    fencingToken: z.number().int().positive().optional(),
    error: NexaError.optional(),
    evidenceRefs: z.array(ArtifactId).default([]),
    idempotencyKey: z.string().min(1).max(128).optional(),
  })
  .strict();
export type TransitionCommand = z.infer<typeof TransitionCommand>;

/**
 * Deterministic retry backoff with SHA-256 jitter (`DATA_CONTRACTS.md` §3.4).
 */
export function computeRetryBackoffMs(
  taskId: string,
  attempt: number,
  opts?: { baseMs?: number; capMs?: number; maxJitterMs?: number },
): number {
  const baseMs = opts?.baseMs ?? 2_000;
  const capMs = opts?.capMs ?? 300_000;
  const maxJitterMs = opts?.maxJitterMs ?? 1_000;
  const exp = Math.max(0, Math.floor(attempt) - 1);
  const expDelay = Math.min(capMs, baseMs * Math.pow(2, exp));
  if (maxJitterMs <= 0) return expDelay;
  const digest = crypto.createHash('sha256').update(`${taskId}|${String(attempt)}`).digest();
  const jitter = digest.readUInt32BE(0) % maxJitterMs;
  return expDelay + jitter;
}
