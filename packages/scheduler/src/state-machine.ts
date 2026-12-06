// SPDX-License-Identifier: Apache-2.0
import {
  TRANSITION_SPECS,
  canonicalJson,
  computeRetryBackoffMs,
  createNexaError,
  err,
  findTransitionSpec,
  isLeasedState,
  meetsVerificationLevel,
  ok,
  requiredVerificationLevel,
  sha256Hex,
  type Actor,
  type ArtifactId,
  type EventRecord,
  type FinalDecision,
  type NexaError,
  type Result,
  type Task,
  type TaskState,
  type TransitionReason,
  type VerificationLevel,
} from '@nexaforge/contracts';
import {
  EventStore,
  createRepositories,
  type DatabaseRepositories,
  type NexaDatabase,
  type PersistedTaskRow,
} from '@nexaforge/database';
import type { EventBus } from '@nexaforge/event-bus';

export interface ExecuteTransitionInput {
  readonly taskId: string;
  readonly from: TaskState;
  readonly to: TaskState;
  readonly expectedVersion: number;
  readonly reason: TransitionReason;
  readonly actor: Actor;
  readonly fencingToken?: number;
  readonly error?: NexaError;
  readonly evidenceRefs?: readonly ArtifactId[];
  readonly idempotencyKey?: string;
  readonly nowMs?: number;
  readonly assignedAgentId?: string | null;
  readonly verificationDecision?: FinalDecision;
  readonly verificationLevel?: VerificationLevel;
  readonly retryBackoffOverrideMs?: number;
}

export interface TransitionOutcome {
  readonly task: PersistedTaskRow;
  readonly transitionId: string;
  readonly events: readonly EventRecord[];
  readonly deduplicated: boolean;
}

interface CachedIdempotentTransition {
  readonly outcomeHash: string;
  readonly taskId: string;
  readonly versionAfter: number;
  readonly toState: TaskState;
  readonly transitionId: string;
}

export class TaskStateMachine {
  private readonly nexaDb: NexaDatabase;
  private readonly repos: DatabaseRepositories;
  private readonly eventStore: EventStore;
  private readonly eventBus: EventBus | undefined;
  private readonly idempotencyCache = new Map<string, CachedIdempotentTransition>();

  public constructor(options: {
    readonly db: NexaDatabase;
    readonly eventStore?: EventStore;
    readonly eventBus?: EventBus;
  }) {
    this.nexaDb = options.db;
    this.repos = createRepositories(options.db);
    this.eventStore = options.eventStore ?? new EventStore(options.db);
    this.eventBus = options.eventBus;
  }

  public getAllTransitionSpecs(): typeof TRANSITION_SPECS {
    return TRANSITION_SPECS;
  }

  public async transition(
    input: ExecuteTransitionInput,
  ): Promise<Result<TransitionOutcome, NexaError>> {
    const syncResult = this.transitionSync(input);
    if (!syncResult.ok) {
      return syncResult;
    }
    if (this.eventBus && !syncResult.value.deduplicated && syncResult.value.events.length > 0) {
      await this.eventBus.publishBatch(syncResult.value.events);
    }
    return syncResult;
  }

  public transitionSync(
    input: ExecuteTransitionInput,
  ): Result<TransitionOutcome, NexaError> {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();

    if (input.idempotencyKey !== undefined) {
      const existing = this.idempotencyCache.get(input.idempotencyKey);
      if (existing) {
        const currentTask = this.repos.tasks.getTaskById(existing.taskId);
        if (currentTask) {
          return ok({
            task: currentTask,
            transitionId: existing.transitionId,
            events: [],
            deduplicated: true,
          });
        }
      }
    }

    const txResult = this.nexaDb.withImmediateTransaction(
      (rawDb): Result<TransitionOutcome, NexaError> => {
        const task = this.repos.tasks.getTaskById(input.taskId);
        if (!task) {
          return err(
            createNexaError('E_NOT_FOUND', `Task ${input.taskId} not found`, {
              details: { taskId: input.taskId },
            }),
          );
        }

        if (task.version !== input.expectedVersion || task.state !== input.from) {
          return err(
            createNexaError(
              'E_VERSION_CONFLICT',
              `Optimistic concurrency conflict on task ${input.taskId}: expected (${input.from}, v${input.expectedVersion}), actual (${task.state}, v${task.version})`,
              {
                details: {
                  taskId: input.taskId,
                  expectedState: input.from,
                  actualState: task.state,
                  expectedVersion: input.expectedVersion,
                  actualVersion: task.version,
                },
              },
            ),
          );
        }

        const spec = findTransitionSpec(input.from, input.to, input.reason);
        if (!spec) {
          return err(
            createNexaError(
              'E_ILLEGAL_TRANSITION',
              `Illegal state transition ${input.from} -> ${input.to} (${input.reason})`,
              {
                details: {
                  taskId: input.taskId,
                  from: input.from,
                  to: input.to,
                  reason: input.reason,
                },
              },
            ),
          );
        }

        // Validate actor permissions against normative table T01..T40
        if (!spec.allowedActorKinds.includes(input.actor.kind)) {
          return err(
            createNexaError(
              'E_ILLEGAL_TRANSITION',
              `Actor kind ${input.actor.kind} is not permitted to perform ${spec.id} (${input.from} -> ${input.to})`,
              {
                details: {
                  transitionId: spec.id,
                  actorKind: input.actor.kind,
                  allowedActorKinds: spec.allowedActorKinds,
                },
              },
            ),
          );
        }

        if (
          input.actor.kind === 'SYSTEM' &&
          spec.requiredSystemComponents !== undefined &&
          !spec.requiredSystemComponents.includes(input.actor.component)
        ) {
          return err(
            createNexaError(
              'E_ILLEGAL_TRANSITION',
              `SYSTEM(${input.actor.component}) cannot execute ${spec.id}; requires ${spec.requiredSystemComponents.join('|')}`,
              {
                details: {
                  transitionId: spec.id,
                  component: input.actor.component,
                  required: spec.requiredSystemComponents,
                },
              },
            ),
          );
        }

        // Fencing check when a WORKER leaves a LEASED state
        if (isLeasedState(input.from) && input.actor.kind === 'WORKER') {
          const lease = this.repos.leases.getLeaseByTaskId(task.id);
          if (!lease) {
            return err(
              createNexaError(
                'E_LEASE_EXPIRED',
                `Task ${task.id} has no active lease for worker ${input.actor.workerId}`,
                { details: { taskId: task.id, workerId: input.actor.workerId } },
              ),
            );
          }
          const expiresMs = Date.parse(lease.expiresAt);
          if (
            input.fencingToken === undefined ||
            lease.fencingToken !== input.fencingToken ||
            expiresMs <= nowMs
          ) {
            return err(
              createNexaError(
                'E_LEASE_EXPIRED',
                `Stale or expired lease fencing token on task ${task.id}`,
                {
                  details: {
                    taskId: task.id,
                    providedFencingToken: input.fencingToken ?? null,
                    activeFencingToken: lease.fencingToken,
                    expiresAt: lease.expiresAt,
                    nowIso,
                  },
                },
              ),
            );
          }
        }

        // Guard checks per specific transition
        const maxAttempts = task.spec.retry.maxAttempts;
        let nextAttempt = task.attempt;
        let nextManualRequeueCount = task.manualRequeueCount;
        let nextVerificationLevel: VerificationLevel | null = task.verificationLevel;
        let nextBlockedReason: TransitionReason | null =
          input.to === 'BLOCKED' ? input.reason : null;
        let nextRetryNotBeforeMs: number | null = null;
        let nextCancelRequestedAtMs: number | null =
          task.cancelRequestedAt !== null ? Date.parse(task.cancelRequestedAt) : null;
        let nextAssignedAgentId: string | null =
          input.assignedAgentId !== undefined ? input.assignedAgentId : task.assignedAgentId;
        let nextLeaseId: string | null = task.leaseId;
        const nextErrorJson: string | null = input.error
          ? canonicalJson(input.error)
          : input.to === 'QUEUED' || input.to === 'COMPLETED'
            ? null
            : task.lastError
              ? canonicalJson(task.lastError)
              : null;

        // INV-1: Strict completion authority (T29 & T36 ONLY)
        if (spec.id === 'T29') {
          const reqLevel = requiredVerificationLevel(task.spec.riskTier);
          if (reqLevel === 'HUMAN_APPROVED') {
            return err(
              createNexaError(
                'E_ILLEGAL_TRANSITION',
                `RiskTier ${task.spec.riskTier} requires HUMAN_APPROVED via T30 -> AWAITING_APPROVAL -> T36`,
                { details: { taskId: task.id, riskTier: task.spec.riskTier } },
              ),
            );
          }
          if (
            input.verificationDecision !== 'ACCEPT' ||
            !meetsVerificationLevel(input.verificationLevel, reqLevel)
          ) {
            return err(
              createNexaError(
                'E_ILLEGAL_TRANSITION',
                `T29 VERIFIED_ACCEPT requires finalDecision=ACCEPT and verificationLevel >= ${reqLevel}`,
                {
                  details: {
                    taskId: task.id,
                    verificationDecision: input.verificationDecision ?? null,
                    verificationLevel: input.verificationLevel ?? null,
                    requiredLevel: reqLevel,
                  },
                },
              ),
            );
          }
          nextVerificationLevel = input.verificationLevel ?? reqLevel;
        }

        if (spec.id === 'T30') {
          if (input.verificationDecision !== 'ACCEPT') {
            return err(
              createNexaError(
                'E_ILLEGAL_TRANSITION',
                'T30 SIGNOFF_REQUIRED requires verificationDecision=ACCEPT',
                { details: { taskId: task.id } },
              ),
            );
          }
          if (input.verificationLevel !== undefined) {
            nextVerificationLevel = input.verificationLevel;
          }
        }

        if (spec.id === 'T36') {
          if (
            task.spec.kind !== 'APPROVAL' &&
            input.verificationDecision !== undefined &&
            input.verificationDecision !== 'ACCEPT'
          ) {
            return err(
              createNexaError(
                'E_ILLEGAL_TRANSITION',
                'T36 HUMAN_SIGNED_OFF requires an accepted verification report or APPROVAL task kind',
                { details: { taskId: task.id } },
              ),
            );
          }
          nextVerificationLevel = 'HUMAN_APPROVED';
        }

        // Retry guards & deterministic backoff calculation
        if (
          spec.id === 'T12' ||
          spec.id === 'T16' ||
          spec.id === 'T31' ||
          spec.id === 'T37'
        ) {
          const effectiveAttempt = Math.max(1, task.attempt);
          if (effectiveAttempt >= maxAttempts) {
            return err(
              createNexaError(
                'E_ILLEGAL_TRANSITION',
                `Cannot transition to RETRYING on ${spec.id}: attempt ${effectiveAttempt} >= maxAttempts ${maxAttempts}`,
                { details: { taskId: task.id, attempt: effectiveAttempt, maxAttempts } },
              ),
            );
          }
          nextAttempt = effectiveAttempt;
          const backoffMs =
            input.retryBackoffOverrideMs ?? computeRetryBackoffMs(task.id, effectiveAttempt);
          nextRetryNotBeforeMs = nowMs + backoffMs;
        }

        if (spec.id === 'T23') {
          if (task.retryNotBefore !== null && Date.parse(task.retryNotBefore) > nowMs) {
            return err(
              createNexaError(
                'E_ILLEGAL_TRANSITION',
                `Cannot execute T23 BACKOFF_ELAPSED before retry_not_before (${task.retryNotBefore})`,
                { details: { taskId: task.id, retryNotBefore: task.retryNotBefore, nowIso } },
              ),
            );
          }
          if (task.attempt >= maxAttempts) {
            return err(
              createNexaError(
                'E_ILLEGAL_TRANSITION',
                `Cannot execute T23 BACKOFF_ELAPSED: attempt ${task.attempt} >= maxAttempts ${maxAttempts}`,
                { details: { taskId: task.id, attempt: task.attempt, maxAttempts } },
              ),
            );
          }
          nextAttempt = task.attempt + 1;
          nextRetryNotBeforeMs = null;
          nextAssignedAgentId = null;
        }

        if (spec.id === 'T24') {
          if (task.attempt < maxAttempts) {
            return err(
              createNexaError(
                'E_ILLEGAL_TRANSITION',
                `T24 ATTEMPTS_EXHAUSTED requires attempt (${task.attempt}) >= maxAttempts (${maxAttempts})`,
                { details: { taskId: task.id, attempt: task.attempt, maxAttempts } },
              ),
            );
          }
        }

        if (spec.id === 'T40') {
          nextAttempt = 0;
          nextManualRequeueCount = task.manualRequeueCount + 1;
          nextRetryNotBeforeMs = null;
          nextAssignedAgentId = null;
          nextBlockedReason = null;
        }

        if (input.to === 'CANCELLED') {
          nextCancelRequestedAtMs = nextCancelRequestedAtMs ?? nowMs;
        }

        // Release active lease & ownership locks whenever leaving LEASED_STATES into a non-LEASED state
        if (isLeasedState(input.from) && !isLeasedState(input.to)) {
          this.repos.ownershipLocks.releaseLocksByTask(task.workflowRunId, task.id);
          this.repos.leases.deleteLeaseByTaskId(task.id);
          nextLeaseId = null;
        }

        const nextVersion = task.version + 1;
        const upd = rawDb
          .prepare(
            `UPDATE tasks
                SET state = ?,
                    version = ?,
                    attempt = ?,
                    manual_requeue_count = ?,
                    assigned_agent_id = ?,
                    lease_id = ?,
                    verification_level = ?,
                    blocked_reason = ?,
                    last_error_json = ?,
                    retry_not_before = ?,
                    cancel_requested_at = ?,
                    updated_at = ?
              WHERE id = ? AND version = ? AND state = ?`,
          )
          .run(
            input.to,
            nextVersion,
            nextAttempt,
            nextManualRequeueCount,
            nextAssignedAgentId,
            nextLeaseId,
            nextVerificationLevel,
            nextBlockedReason,
            nextErrorJson,
            nextRetryNotBeforeMs,
            nextCancelRequestedAtMs,
            nowMs,
            task.id,
            input.expectedVersion,
            input.from,
          );

        if (Number(upd.changes) === 0) {
          return err(
            createNexaError(
              'E_VERSION_CONFLICT',
              `Concurrent update detected on task ${task.id}`,
              { details: { taskId: task.id } },
            ),
          );
        }

        const emittedEvents: EventRecord[] = [];
        const transitionPayload: Record<string, unknown> = {
          from: input.from,
          to: input.to,
          reason: input.reason,
          versionAfter: nextVersion,
          attempt: nextAttempt,
          ...(input.error ? { error: input.error } : {}),
          ...(input.fencingToken !== undefined ? { fencingToken: input.fencingToken } : {}),
        };

        emittedEvents.push(
          this.eventStore.appendEvent({
            type: 'TASK_TRANSITIONED',
            occurredAt: nowIso,
            projectId: task.projectId,
            workflowRunId: task.workflowRunId,
            taskId: task.id,
            actor: input.actor,
            payload: transitionPayload,
            trust: 'CONTROL_PLANE',
          }),
        );

        if (input.to === 'RETRYING' && nextRetryNotBeforeMs !== null) {
          emittedEvents.push(
            this.eventStore.appendEvent({
              type: 'RETRY_SCHEDULED',
              occurredAt: nowIso,
              projectId: task.projectId,
              workflowRunId: task.workflowRunId,
              taskId: task.id,
              actor: input.actor,
              payload: {
                attempt: nextAttempt,
                retryNotBefore: new Date(nextRetryNotBeforeMs).toISOString(),
                backoffMs: nextRetryNotBeforeMs - nowMs,
                causeCode: input.error?.code ?? 'E_PROCESS_CRASHED',
              },
              trust: 'CONTROL_PLANE',
            }),
          );
        }

        const updatedTask = this.repos.tasks.getTaskById(task.id);
        if (!updatedTask) {
          return err(
            createNexaError('E_INTERNAL', `Updated task ${task.id} disappeared inside transaction`),
          );
        }

        if (input.idempotencyKey !== undefined) {
          this.idempotencyCache.set(input.idempotencyKey, {
            outcomeHash: sha256Hex(`${task.id}|${nextVersion}|${input.to}`),
            taskId: task.id,
            versionAfter: nextVersion,
            toState: input.to,
            transitionId: spec.id,
          });
        }

        return ok({
          task: updatedTask,
          transitionId: spec.id,
          events: emittedEvents,
          deduplicated: false,
        });
      },
    );

    return txResult;
  }

  public getTask(taskId: string): Task | null {
    return this.repos.tasks.getTaskById(taskId);
  }
}
