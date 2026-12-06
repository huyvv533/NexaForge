// SPDX-License-Identifier: Apache-2.0
import {
  computeIdempotencyKey,
  createNexaError,
  err,
  isTerminalState,
  newId,
  ok,
  sha256Hex,
  type Actor,
  type Attempt,
  type EventRecord,
  type Lease,
  type NexaError,
  type Result,
  type TaskState,
} from '@nexaforge/contracts';
import {
  EventStore,
  createRepositories,
  type DatabaseRepositories,
  type NexaDatabase,
  type PersistedTaskRow,
} from '@nexaforge/database';
import type { EventBus } from '@nexaforge/event-bus';
import { killProcessTree } from '@nexaforge/security';
import { anyWriteGlobsOverlap, type DagEngine } from './dag-engine.js';
import type { TaskStateMachine } from './state-machine.js';

export interface ClaimLeaseInput {
  readonly workflowRunId: string;
  readonly workerId: string;
  readonly agentId: string;
  readonly processId?: number;
  readonly processStartedAtIso?: string;
  readonly ttlMs?: number;
  readonly nowMs?: number;
  readonly specificTaskId?: string;
}

export interface ClaimedTaskLease {
  readonly task: PersistedTaskRow;
  readonly lease: Lease;
  readonly events: readonly EventRecord[];
}

export interface StartExecutionInput {
  readonly taskId: string;
  readonly workerId: string;
  readonly fencingToken: number;
  readonly agentId: string;
  readonly baseCommit: string;
  readonly sessionId?: string | null;
  readonly worktreeId?: string | null;
  readonly agentPid?: number | null;
  readonly agentPidStartedAt?: string | null;
  readonly nowMs?: number;
}

export interface StartedExecutionResult {
  readonly task: PersistedTaskRow;
  readonly attempt: Attempt;
  readonly events: readonly EventRecord[];
  readonly deduplicated: boolean;
}

export interface ReclaimedLeaseItem {
  readonly taskId: string;
  readonly staleLeaseId: string;
  readonly staleWorkerId: string;
  readonly fromState: TaskState;
  readonly toState: TaskState;
  readonly newFencingSeq: number;
  readonly killedPids: readonly number[];
}

export interface CancelTaskResult {
  readonly taskId: string;
  readonly alreadyTerminal: boolean;
  readonly finalState: TaskState;
  readonly cancelledDependentIds: readonly string[];
  readonly blockedDependentIds: readonly string[];
  readonly killedPids: readonly number[];
  readonly events: readonly EventRecord[];
}

export type ProcessKillerFn = (
  pid: number,
  expectedStartedAtIso: string | null,
) => Promise<{ readonly killedPids: readonly number[]; readonly method: 'TASKKILL_TREE' | 'TASKKILL_TREE_FORCE' | 'SIGTERM_PGID' | 'SIGKILL_PGID' }>;

const DEFAULT_PROCESS_KILLER: ProcessKillerFn = async (pid) => {
  const res = await killProcessTree(pid, {
    force: true,
    graceMs: 1_000,
  });
  if (!res.ok) {
    return {
      killedPids: [],
      method: process.platform === 'win32' ? 'TASKKILL_TREE_FORCE' : 'SIGKILL_PGID',
    };
  }
  return {
    killedPids: res.value.killedPids,
    method: res.value.method,
  };
};

export class LeaseManager {
  private readonly nexaDb: NexaDatabase;
  private readonly repos: DatabaseRepositories;
  private readonly eventStore: EventStore;
  private readonly eventBus: EventBus | undefined;
  private readonly stateMachine: TaskStateMachine;
  private readonly dagEngine: DagEngine;
  private readonly processKiller: ProcessKillerFn;

  public constructor(options: {
    readonly db: NexaDatabase;
    readonly stateMachine: TaskStateMachine;
    readonly dagEngine: DagEngine;
    readonly eventStore?: EventStore;
    readonly eventBus?: EventBus;
    readonly processKiller?: ProcessKillerFn;
  }) {
    this.nexaDb = options.db;
    this.repos = createRepositories(options.db);
    this.stateMachine = options.stateMachine;
    this.dagEngine = options.dagEngine;
    this.eventStore = options.eventStore ?? new EventStore(options.db);
    this.eventBus = options.eventBus;
    this.processKiller = options.processKiller ?? DEFAULT_PROCESS_KILLER;
  }

  /**
   * Atomically claims the highest-priority ready `QUEUED` task inside a single
   * `BEGIN IMMEDIATE` transaction (`CE-3`). Returns `null` if no ready non-conflicting task exists.
   */
  public async claimNextReadyTask(
    input: ClaimLeaseInput,
  ): Promise<Result<ClaimedTaskLease | null, NexaError>> {
    const syncRes = this.claimNextReadyTaskSync(input);
    if (!syncRes.ok || syncRes.value === null) {
      return syncRes;
    }
    if (this.eventBus && syncRes.value.events.length > 0) {
      await this.eventBus.publishBatch(syncRes.value.events);
    }
    return syncRes;
  }

  public claimNextReadyTaskSync(
    input: ClaimLeaseInput,
  ): Result<ClaimedTaskLease | null, NexaError> {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const ttlMs = input.ttlMs ?? 30_000;
    if (ttlMs < 5_000 || ttlMs > 300_000) {
      return err(
        createNexaError('E_VALIDATION', `Invalid lease ttlMs ${ttlMs}; must be in [5000, 300000]`),
      );
    }

    const pid = input.processId ?? process.pid;
    const processStartMs = input.processStartedAtIso
      ? Date.parse(input.processStartedAtIso)
      : nowMs;

    return this.nexaDb.withImmediateTransaction((rawDb): Result<ClaimedTaskLease | null, NexaError> => {
      // Ensure agent profile row exists so FK constraint on tasks.assigned_agent_id holds cleanly
      this.repos.agents.upsertAgentProfile(
        {
          id: input.agentId,
          displayName: input.agentId,
          adapterId: 'mock',
          provider: 'local',
          roles: ['AUTHOR', 'REVIEWER', 'ANALYST'],
        },
        nowMs,
      );

      const activeWriteLocks = this.repos.ownershipLocks
        .listActiveLocksByRun(input.workflowRunId)
        .filter((l) => l.mode === 'WRITE');

      const candidates = input.specificTaskId
        ? (() => {
            const single = this.repos.tasks.getTaskById(input.specificTaskId);
            return single ? [single] : [];
          })()
        : this.repos.tasks.listReadyQueuedTasks(input.workflowRunId, nowMs);

      if (input.specificTaskId && candidates.length === 0) {
        return err(
          createNexaError('E_NOT_FOUND', `Task ${input.specificTaskId} not found`),
        );
      }

      for (const candidate of candidates) {
        if (candidate.state !== 'QUEUED') {
          if (input.specificTaskId) {
            return err(
              createNexaError(
                'E_LEASE_CONFLICT',
                `Task ${candidate.id} is in state ${candidate.state}, not QUEUED`,
                { details: { taskId: candidate.id, state: candidate.state } },
              ),
            );
          }
          continue;
        }
        if (candidate.retryNotBefore !== null && Date.parse(candidate.retryNotBefore) > nowMs) {
          if (input.specificTaskId) {
            return err(
              createNexaError(
                'E_ILLEGAL_TRANSITION',
                `Task ${candidate.id} backoff has not elapsed yet (${candidate.retryNotBefore})`,
              ),
            );
          }
          continue;
        }

        const candidateWriteGlobs = candidate.spec.ownership.write;
        if (candidateWriteGlobs.length > 0) {
          const overlapsActive = activeWriteLocks.some(
            (lock) =>
              lock.taskId !== candidate.id &&
              anyWriteGlobsOverlap(candidateWriteGlobs, [lock.glob]),
          );
          if (overlapsActive) {
            if (input.specificTaskId) {
              return err(
                createNexaError(
                  'E_LEASE_CONFLICT',
                  `Write ownership globs overlap an active task lock`,
                  { details: { taskId: candidate.id, writeGlobs: candidateWriteGlobs } },
                ),
              );
            }
            continue;
          }
        }

        const leaseId = newId('lease', nowMs);
        const nextVersion = candidate.version + 1;
        const nextFencingSeq = candidate.fencingSeq + 1;
        const nextAttempt = candidate.attempt === 0 ? 1 : candidate.attempt;
        const expiresMs = nowMs + ttlMs;

        const upd = rawDb
          .prepare(
            `UPDATE tasks
                SET state = 'ASSIGNED',
                    version = ?,
                    fencing_seq = ?,
                    attempt = ?,
                    assigned_agent_id = ?,
                    lease_id = ?,
                    blocked_reason = NULL,
                    updated_at = ?
              WHERE id = ? AND state = 'QUEUED' AND version = ?`,
          )
          .run(
            nextVersion,
            nextFencingSeq,
            nextAttempt,
            input.agentId,
            leaseId,
            nowMs,
            candidate.id,
            candidate.version,
          );

        if (Number(upd.changes) === 0) {
          if (input.specificTaskId) {
            return err(
              createNexaError(
                'E_VERSION_CONFLICT',
                `Task ${candidate.id} was concurrently claimed`,
              ),
            );
          }
          continue;
        }

        rawDb
          .prepare(
            `INSERT INTO leases (
              task_id, id, worker_id, process_id, process_started_at,
              fencing_token, acquired_at, heartbeat_at, expires_at, ttl_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            candidate.id,
            leaseId,
            input.workerId,
            pid,
            processStartMs,
            nextFencingSeq,
            nowMs,
            nowMs,
            expiresMs,
            ttlMs,
          );

        this.repos.ownershipLocks.acquireLocks({
          workflowRunId: candidate.workflowRunId,
          taskId: candidate.id,
          leaseId,
          writeGlobs: candidateWriteGlobs,
          readGlobs: candidate.spec.ownership.read,
          acquiredAtMs: nowMs,
        });

        const workerActor: Actor = {
          kind: 'WORKER',
          workerId: input.workerId as Extract<Actor, { kind: 'WORKER' }>['workerId'],
        };

        const events: EventRecord[] = [];
        events.push(
          this.eventStore.appendEvent({
            type: 'TASK_TRANSITIONED',
            occurredAt: nowIso,
            projectId: candidate.projectId,
            workflowRunId: candidate.workflowRunId,
            taskId: candidate.id,
            actor: workerActor,
            payload: {
              from: 'QUEUED',
              to: 'ASSIGNED',
              reason: 'LEASE_ACQUIRED',
              versionAfter: nextVersion,
              attempt: nextAttempt,
              fencingToken: nextFencingSeq,
            },
            trust: 'CONTROL_PLANE',
          }),
        );
        events.push(
          this.eventStore.appendEvent({
            type: 'LEASE_ACQUIRED',
            occurredAt: nowIso,
            projectId: candidate.projectId,
            workflowRunId: candidate.workflowRunId,
            taskId: candidate.id,
            actor: workerActor,
            payload: {
              leaseId,
              workerId: input.workerId,
              agentId: input.agentId,
              fencingToken: nextFencingSeq,
              expiresAt: new Date(expiresMs).toISOString(),
            },
            trust: 'CONTROL_PLANE',
          }),
        );

        const updatedTask = this.repos.tasks.getTaskById(candidate.id);
        const lease = this.repos.leases.getLeaseByTaskId(candidate.id);
        if (!updatedTask || !lease) {
          return err(
            createNexaError('E_INTERNAL', 'Failed to read claimed task or lease after insert'),
          );
        }

        return ok({
          task: updatedTask,
          lease,
          events,
        });
      }

      return ok(null);
    });
  }

  /**
   * Starts execution for an `ASSIGNED` task (`T09`), enforcing idempotency per `(taskId, attempt, inputHash)` (`CE-5`).
   */
  public async startExecution(
    input: StartExecutionInput,
  ): Promise<Result<StartedExecutionResult, NexaError>> {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const syncRes = this.nexaDb.withImmediateTransaction(
      (): Result<StartedExecutionResult, NexaError> => {
        const task = this.repos.tasks.getTaskById(input.taskId);
        if (!task) {
          return err(createNexaError('E_NOT_FOUND', `Task ${input.taskId} not found`));
        }

        const inputHash = sha256Hex(`${task.specHash}|${input.baseCommit}`);
        const attemptNumber = Math.max(1, task.attempt);
        const idempotencyKey = computeIdempotencyKey(task.id, attemptNumber, inputHash);

        const existingAttempt = this.repos.attempts.getAttemptByIdempotencyKey(idempotencyKey);
        if (existingAttempt && task.state === 'RUNNING') {
          return ok({
            task,
            attempt: existingAttempt,
            events: [],
            deduplicated: true,
          });
        }
        if (existingAttempt) {
          return err(
            createNexaError(
              'E_VERSION_CONFLICT',
              `Duplicate attempt dispatch blocked by idempotency_key for task ${task.id} attempt ${attemptNumber}`,
              { details: { taskId: task.id, attempt: attemptNumber, idempotencyKey } },
            ),
          );
        }

        if (isTerminalState(task.state)) {
          return err(
            createNexaError(
              'E_ILLEGAL_TRANSITION',
              `Cannot start execution on terminal task ${task.id} (${task.state})`,
            ),
          );
        }

        const workerActor: Actor = {
          kind: 'WORKER',
          workerId: input.workerId as Extract<Actor, { kind: 'WORKER' }>['workerId'],
        };

        const t09 = this.stateMachine.transitionSync({
          taskId: task.id,
          from: 'ASSIGNED',
          to: 'RUNNING',
          expectedVersion: task.version,
          reason: 'SESSION_STARTED',
          actor: workerActor,
          fencingToken: input.fencingToken,
          assignedAgentId: input.agentId,
          nowMs,
        });
        if (!t09.ok) {
          return t09;
        }

        const attemptId = newId('att', nowMs);
        const attempt = this.repos.attempts.createAttempt({
          id: attemptId,
          taskId: task.id,
          attempt: attemptNumber,
          idempotencyKey,
          agentId: input.agentId,
          sessionId: input.sessionId ?? null,
          worktreeId: input.worktreeId ?? null,
          baseCommit: input.baseCommit,
          agentPid: input.agentPid ?? null,
          agentPidStartedAt: input.agentPidStartedAt ?? null,
          startedAt: nowIso,
        });

        const sessionEvent = this.eventStore.appendEvent({
          type: 'SESSION_STARTED',
          occurredAt: nowIso,
          projectId: task.projectId,
          workflowRunId: task.workflowRunId,
          taskId: task.id,
          actor: workerActor,
          payload: {
            attemptId: attempt.id,
            attempt: attemptNumber,
            idempotencyKey,
            agentId: input.agentId,
            agentPid: input.agentPid ?? null,
          },
          trust: 'CONTROL_PLANE',
        });

        return ok({
          task: t09.value.task,
          attempt,
          events: [...t09.value.events, sessionEvent],
          deduplicated: false,
        });
      },
    );

    if (!syncRes.ok) {
      return syncRes;
    }
    if (this.eventBus && !syncRes.value.deduplicated && syncRes.value.events.length > 0) {
      await this.eventBus.publishBatch(syncRes.value.events);
    }
    return syncRes;
  }

  /**
   * Renews an active lease iff `(taskId, workerId, fencingToken)` matches and `expiresAt > nowMs`.
   */
  public heartbeatLease(input: {
    readonly taskId: string;
    readonly workerId: string;
    readonly fencingToken: number;
    readonly nowMs?: number;
  }): Result<Lease, NexaError> {
    const nowMs = input.nowMs ?? Date.now();
    return this.nexaDb.withImmediateTransaction((rawDb): Result<Lease, NexaError> => {
      const current = this.repos.leases.getLeaseByTaskId(input.taskId);
      if (!current) {
        return err(
          createNexaError('E_LEASE_EXPIRED', `No active lease found for task ${input.taskId}`, {
            details: { taskId: input.taskId },
          }),
        );
      }

      const currentExpiresMs = Date.parse(current.expiresAt);
      if (
        current.workerId !== input.workerId ||
        current.fencingToken !== input.fencingToken ||
        currentExpiresMs <= nowMs
      ) {
        return err(
          createNexaError(
            'E_LEASE_EXPIRED',
            `Lease lost or expired for task ${input.taskId} (fencingToken=${input.fencingToken})`,
            {
              details: {
                taskId: input.taskId,
                expectedFencingToken: current.fencingToken,
                providedFencingToken: input.fencingToken,
                expiresAt: current.expiresAt,
              },
            },
          ),
        );
      }

      const nextExpiresMs = nowMs + current.ttlMs;
      rawDb
        .prepare(
          `UPDATE leases
              SET heartbeat_at = ?, expires_at = ?
            WHERE task_id = ? AND worker_id = ? AND fencing_token = ?`,
        )
        .run(nowMs, nextExpiresMs, input.taskId, input.workerId, input.fencingToken);

      const updated = this.repos.leases.getLeaseByTaskId(input.taskId);
      if (!updated) {
        return err(createNexaError('E_INTERNAL', 'Failed to read updated lease after heartbeat'));
      }
      return ok(updated);
    });
  }

  /**
   * Sweeps expired (or crash-orphaned) leases, kills surviving agent process trees,
   * increments `fencing_seq` to fence off zombie workers (`CE-3`), and transitions
   * `ASSIGNED -> QUEUED` or `RUNNING -> RETRYING | FAILED` (`CE-2`, `CE-7`).
   */
  public async reclaimExpiredLeases(options?: {
    readonly nowMs?: number;
    readonly forceOrphanSweep?: boolean;
  }): Promise<Result<readonly ReclaimedLeaseItem[], NexaError>> {
    const nowMs = options?.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const recoveryActor: Actor = { kind: 'SYSTEM', component: 'recovery' };

    const candidates = options?.forceOrphanSweep
      ? this.repos.leases.listAllLeases()
      : this.repos.leases.listExpiredLeases(nowMs);

    const reclaimed: ReclaimedLeaseItem[] = [];
    const postCommitEvents: EventRecord[] = [];

    for (const staleLease of candidates) {
      const taskBefore = this.repos.tasks.getTaskById(staleLease.taskId);
      if (!taskBefore) {
        continue;
      }

      const activeAttempt =
        taskBefore.attempt >= 1
          ? this.repos.attempts.getAttemptByNumber(taskBefore.id, taskBefore.attempt)
          : null;

      let killedPids: readonly number[] = [];
      let killMethod: 'TASKKILL_TREE' | 'TASKKILL_TREE_FORCE' | 'SIGTERM_PGID' | 'SIGKILL_PGID' =
        process.platform === 'win32' ? 'TASKKILL_TREE_FORCE' : 'SIGKILL_PGID';

      if (
        activeAttempt &&
        activeAttempt.outcome === 'IN_PROGRESS' &&
        activeAttempt.agentPid !== null
      ) {
        const killRes = await this.processKiller(
          activeAttempt.agentPid,
          activeAttempt.agentPidStartedAt,
        );
        killedPids = killRes.killedPids;
        killMethod = killRes.method;
      }

      const itemResult = this.nexaDb.withImmediateTransaction(
        (rawDb): Result<{ item: ReclaimedLeaseItem; events: EventRecord[] } | null, NexaError> => {
          const currentLease = this.repos.leases.getLeaseByTaskId(staleLease.taskId);
          const task = this.repos.tasks.getTaskById(staleLease.taskId);
          if (!currentLease || !task || currentLease.id !== staleLease.id) {
            return ok(null);
          }

          if (!options?.forceOrphanSweep && Date.parse(currentLease.expiresAt) > nowMs) {
            return ok(null);
          }

          // Bump fencing_seq immediately so any late write with stale fencingToken fails!
          const bumpedFencingSeq = task.fencingSeq + 1;
          rawDb
            .prepare('UPDATE tasks SET fencing_seq = ? WHERE id = ?')
            .run(bumpedFencingSeq, task.id);

          if (activeAttempt && activeAttempt.outcome === 'IN_PROGRESS') {
            this.repos.attempts.updateAttemptOutcome(activeAttempt.id, {
              outcome: 'LEASE_LOST',
              endedAt: nowIso,
            });
          }

          const txEvents: EventRecord[] = [];
          if (killedPids.length > 0 && activeAttempt?.agentPid !== null && activeAttempt?.agentPid !== undefined) {
            txEvents.push(
              this.eventStore.appendEvent({
                type: 'PROCESS_TREE_KILLED',
                occurredAt: nowIso,
                projectId: task.projectId,
                workflowRunId: task.workflowRunId,
                taskId: task.id,
                actor: recoveryActor,
                payload: {
                  rootPid: activeAttempt.agentPid,
                  killedPids,
                  method: killMethod,
                  reason: 'ORPHAN',
                },
                trust: 'CONTROL_PLANE',
              }),
            );
          }

          txEvents.push(
            this.eventStore.appendEvent({
              type: 'LEASE_EXPIRED',
              occurredAt: nowIso,
              projectId: task.projectId,
              workflowRunId: task.workflowRunId,
              taskId: task.id,
              actor: recoveryActor,
              payload: {
                leaseId: currentLease.id,
                staleWorkerId: currentLease.workerId,
                fencingToken: currentLease.fencingToken,
              },
              trust: 'CONTROL_PLANE',
            }),
          );

          let toState: TaskState = task.state;

          if (task.state === 'ASSIGNED') {
            const t10 = this.stateMachine.transitionSync({
              taskId: task.id,
              from: 'ASSIGNED',
              to: 'QUEUED',
              expectedVersion: task.version,
              reason: 'LEASE_EXPIRED',
              actor: recoveryActor,
              nowMs,
            });
            if (!t10.ok) {
              return t10;
            }
            toState = 'QUEUED';
            txEvents.push(...t10.value.events);
          } else if (task.state === 'RUNNING') {
            const orphanErr = createNexaError(
              'E_LEASE_EXPIRED',
              `Worker ${currentLease.workerId} lease expired while task ${task.id} was RUNNING`,
              { retriable: true, details: { leaseId: currentLease.id } },
            );
            if (task.attempt < task.spec.retry.maxAttempts) {
              const t16 = this.stateMachine.transitionSync({
                taskId: task.id,
                from: 'RUNNING',
                to: 'RETRYING',
                expectedVersion: task.version,
                reason: 'LEASE_EXPIRED',
                actor: recoveryActor,
                error: orphanErr,
                nowMs,
              });
              if (!t16.ok) {
                return t16;
              }
              toState = 'RETRYING';
              txEvents.push(...t16.value.events);
            } else {
              const t17 = this.stateMachine.transitionSync({
                taskId: task.id,
                from: 'RUNNING',
                to: 'FAILED',
                expectedVersion: task.version,
                reason: 'ATTEMPTS_EXHAUSTED',
                actor: recoveryActor,
                error: createNexaError(
                  'E_LEASE_EXPIRED',
                  `Orphaned task ${task.id} exhausted maxAttempts (${task.spec.retry.maxAttempts})`,
                  { retriable: false, details: { leaseId: currentLease.id } },
                ),
                nowMs,
              });
              if (!t17.ok) {
                return t17;
              }
              toState = 'FAILED';
              txEvents.push(...t17.value.events);
              const prop = this.dagEngine.propagateTerminalStateSync(task.id, { nowMs });
              if (!prop.ok) {
                return prop;
              }
              txEvents.push(...prop.value);
            }
          } else {
            // REVIEWING / VERIFYING: release stale lease so another verifier worker can re-claim idempotently
            this.repos.ownershipLocks.releaseLocksByLease(currentLease.id);
            this.repos.leases.deleteLeaseByTaskId(task.id);
            rawDb.prepare('UPDATE tasks SET lease_id = NULL WHERE id = ?').run(task.id);
            txEvents.push(
              this.eventStore.appendEvent({
                type: 'LEASE_RECLAIMED',
                occurredAt: nowIso,
                projectId: task.projectId,
                workflowRunId: task.workflowRunId,
                taskId: task.id,
                actor: recoveryActor,
                payload: {
                  leaseId: currentLease.id,
                  state: task.state,
                  newFencingSeq: bumpedFencingSeq,
                },
                trust: 'CONTROL_PLANE',
              }),
            );
          }

          txEvents.push(
            this.eventStore.appendEvent({
              type: 'RECOVERED_ORPHAN',
              occurredAt: nowIso,
              projectId: task.projectId,
              workflowRunId: task.workflowRunId,
              taskId: task.id,
              actor: recoveryActor,
              payload: {
                leaseId: currentLease.id,
                staleWorkerId: currentLease.workerId,
                killedPids: [...killedPids],
                fromState: task.state,
                toState,
              },
              trust: 'CONTROL_PLANE',
            }),
          );

          return ok({
            item: {
              taskId: task.id,
              staleLeaseId: currentLease.id,
              staleWorkerId: currentLease.workerId,
              fromState: task.state,
              toState,
              newFencingSeq: bumpedFencingSeq,
              killedPids,
            },
            events: txEvents,
          });
        },
      );

      if (!itemResult.ok) {
        return itemResult;
      }
      if (itemResult.value !== null) {
        reclaimed.push(itemResult.value.item);
        postCommitEvents.push(...itemResult.value.events);
      }
    }

    if (this.eventBus && postCommitEvents.length > 0) {
      await this.eventBus.publishBatch(postCommitEvents);
    }

    return ok(reclaimed);
  }

  /**
   * Promotes all `RETRYING` tasks whose `retry_not_before <= nowMs` back to `QUEUED` (`T23`, incrementing `attempt`)
   * or `FAILED` (`T24` if attempts exhausted).
   */
  public async promoteDueRetries(
    workflowRunId: string,
    nowMs: number = Date.now(),
  ): Promise<Result<readonly PersistedTaskRow[], NexaError>> {
    const schedulerActor: Actor = { kind: 'SYSTEM', component: 'scheduler' };
    const tasks = this.repos.tasks
      .listTasksByRun(workflowRunId)
      .filter(
        (t) =>
          t.state === 'RETRYING' &&
          (t.retryNotBefore === null || Date.parse(t.retryNotBefore) <= nowMs),
      );

    const promoted: PersistedTaskRow[] = [];
    for (const task of tasks) {
      if (task.attempt >= task.spec.retry.maxAttempts) {
        const t24 = await this.stateMachine.transition({
          taskId: task.id,
          from: 'RETRYING',
          to: 'FAILED',
          expectedVersion: task.version,
          reason: 'ATTEMPTS_EXHAUSTED',
          actor: schedulerActor,
          error: createNexaError(
            'E_PROCESS_CRASHED',
            `Task ${task.id} exhausted all ${task.spec.retry.maxAttempts} attempts`,
            { retriable: false },
          ),
          nowMs,
        });
        if (!t24.ok) {
          return t24;
        }
        await this.dagEngine.propagateTerminalState(task.id, { nowMs });
        promoted.push(t24.value.task);
      } else {
        const t23 = await this.stateMachine.transition({
          taskId: task.id,
          from: 'RETRYING',
          to: 'QUEUED',
          expectedVersion: task.version,
          reason: 'BACKOFF_ELAPSED',
          actor: schedulerActor,
          nowMs,
        });
        if (!t23.ok) {
          return t23;
        }
        promoted.push(t23.value.task);
      }
    }

    return ok(promoted);
  }

  /**
   * Enforces execution timeout (`CE-4`): kills the entire agent process tree, marks Attempt `TIMED_OUT`,
   * and transitions `RUNNING -> RETRYING` (if attempts remain) or `RUNNING -> FAILED` (`E_TIMEOUT`).
   */
  public async handleTaskTimeout(input: {
    readonly taskId: string;
    readonly elapsedMs: number;
    readonly nowMs?: number;
  }): Promise<Result<{ readonly task: PersistedTaskRow; readonly killedPids: readonly number[] }, NexaError>> {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const schedulerActor: Actor = { kind: 'SYSTEM', component: 'scheduler' };

    const taskBefore = this.repos.tasks.getTaskById(input.taskId);
    if (!taskBefore) {
      return err(createNexaError('E_NOT_FOUND', `Task ${input.taskId} not found`));
    }
    if (taskBefore.state !== 'RUNNING') {
      return err(
        createNexaError(
          'E_ILLEGAL_TRANSITION',
          `Cannot timeout task ${input.taskId} in state ${taskBefore.state}`,
        ),
      );
    }

    const activeAttempt =
      taskBefore.attempt >= 1
        ? this.repos.attempts.getAttemptByNumber(taskBefore.id, taskBefore.attempt)
        : null;

    let killedPids: readonly number[] = [];
    let killMethod: 'TASKKILL_TREE' | 'TASKKILL_TREE_FORCE' | 'SIGTERM_PGID' | 'SIGKILL_PGID' =
      process.platform === 'win32' ? 'TASKKILL_TREE_FORCE' : 'SIGKILL_PGID';

    if (activeAttempt && activeAttempt.agentPid !== null) {
      const killRes = await this.processKiller(
        activeAttempt.agentPid,
        activeAttempt.agentPidStartedAt,
      );
      killedPids = killRes.killedPids;
      killMethod = killRes.method;
    }

    const timeoutErr = createNexaError(
      'E_TIMEOUT',
      `Task ${taskBefore.id} timed out after ${input.elapsedMs}ms (limit ${taskBefore.spec.timeoutMs}ms)`,
      {
        retriable: taskBefore.attempt < taskBefore.spec.retry.maxAttempts,
        details: { elapsedMs: input.elapsedMs, timeoutMs: taskBefore.spec.timeoutMs, killedPids },
      },
    );

    const txRes = this.nexaDb.withImmediateTransaction(
      (rawDb): Result<{ task: PersistedTaskRow; events: EventRecord[] }, NexaError> => {
        const fresh = this.repos.tasks.getTaskById(input.taskId);
        if (!fresh || fresh.state !== 'RUNNING') {
          return err(
            createNexaError('E_VERSION_CONFLICT', `Task ${input.taskId} left RUNNING concurrently`),
          );
        }

        // Fence off previous worker
        rawDb
          .prepare('UPDATE tasks SET fencing_seq = fencing_seq + 1 WHERE id = ?')
          .run(fresh.id);

        if (activeAttempt) {
          this.repos.attempts.updateAttemptOutcome(activeAttempt.id, {
            outcome: 'TIMED_OUT',
            endedAt: nowIso,
          });
        }

        const events: EventRecord[] = [];
        events.push(
          this.eventStore.appendEvent({
            type: 'TIMEOUT_FIRED',
            occurredAt: nowIso,
            projectId: fresh.projectId,
            workflowRunId: fresh.workflowRunId,
            taskId: fresh.id,
            actor: schedulerActor,
            payload: {
              elapsedMs: input.elapsedMs,
              timeoutMs: fresh.spec.timeoutMs,
              killedPids: [...killedPids],
            },
            trust: 'CONTROL_PLANE',
          }),
        );

        if (activeAttempt?.agentPid !== null && activeAttempt?.agentPid !== undefined) {
          events.push(
            this.eventStore.appendEvent({
              type: 'PROCESS_TREE_KILLED',
              occurredAt: nowIso,
              projectId: fresh.projectId,
              workflowRunId: fresh.workflowRunId,
              taskId: fresh.id,
              actor: schedulerActor,
              payload: {
                rootPid: activeAttempt.agentPid,
                killedPids: [...killedPids],
                method: killMethod,
                reason: 'TIMEOUT',
              },
              trust: 'CONTROL_PLANE',
            }),
          );
        }

        if (fresh.attempt < fresh.spec.retry.maxAttempts) {
          const t16 = this.stateMachine.transitionSync({
            taskId: fresh.id,
            from: 'RUNNING',
            to: 'RETRYING',
            expectedVersion: fresh.version,
            reason: 'TIMEOUT',
            actor: schedulerActor,
            error: timeoutErr,
            nowMs,
          });
          if (!t16.ok) {
            return t16;
          }
          events.push(...t16.value.events);
          return ok({ task: t16.value.task, events });
        }

        const t17 = this.stateMachine.transitionSync({
          taskId: fresh.id,
          from: 'RUNNING',
          to: 'FAILED',
          expectedVersion: fresh.version,
          reason: 'TIMEOUT',
          actor: schedulerActor,
          error: timeoutErr,
          nowMs,
        });
        if (!t17.ok) {
          return t17;
        }
        events.push(...t17.value.events);
        const prop = this.dagEngine.propagateTerminalStateSync(fresh.id, { nowMs });
        if (!prop.ok) {
          return prop;
        }
        events.push(...prop.value);
        return ok({ task: t17.value.task, events });
      },
    );

    if (!txRes.ok) {
      return txRes;
    }
    if (this.eventBus && txRes.value.events.length > 0) {
      await this.eventBus.publishBatch(txRes.value.events);
    }
    return ok({ task: txRes.value.task, killedPids });
  }

  /**
   * Idempotently cancels a task (`CE-6`), kills any running child process tree,
   * transitions directly to `CANCELLED` (never passing through `FAILED`), and cascades
   * `UPSTREAM_CANCELLED` to dependents when `cascade !== false`.
   */
  public async cancelTask(input: {
    readonly taskId: string;
    readonly actor: Actor;
    readonly cascade?: boolean;
    readonly nowMs?: number;
  }): Promise<Result<CancelTaskResult, NexaError>> {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const cascade = input.cascade ?? true;

    const initial = this.repos.tasks.getTaskById(input.taskId);
    if (!initial) {
      return err(createNexaError('E_NOT_FOUND', `Task ${input.taskId} not found`));
    }

    if (isTerminalState(initial.state)) {
      return ok({
        taskId: initial.id,
        alreadyTerminal: true,
        finalState: initial.state,
        cancelledDependentIds: [],
        blockedDependentIds: [],
        killedPids: [],
        events: [],
      });
    }

    const activeAttempt =
      initial.attempt >= 1
        ? this.repos.attempts.getAttemptByNumber(initial.id, initial.attempt)
        : null;

    let killedPids: readonly number[] = [];
    let killMethod: 'TASKKILL_TREE' | 'TASKKILL_TREE_FORCE' | 'SIGTERM_PGID' | 'SIGKILL_PGID' =
      process.platform === 'win32' ? 'TASKKILL_TREE_FORCE' : 'SIGKILL_PGID';

    if (
      (initial.state === 'RUNNING' || initial.state === 'REVIEWING' || initial.state === 'VERIFYING') &&
      activeAttempt &&
      activeAttempt.agentPid !== null &&
      activeAttempt.outcome === 'IN_PROGRESS'
    ) {
      const killRes = await this.processKiller(
        activeAttempt.agentPid,
        activeAttempt.agentPidStartedAt,
      );
      killedPids = killRes.killedPids;
      killMethod = killRes.method;
    }

    const txRes = this.nexaDb.withImmediateTransaction(
      (rawDb): Result<CancelTaskResult, NexaError> => {
        const fresh = this.repos.tasks.getTaskById(input.taskId);
        if (!fresh) {
          return err(createNexaError('E_NOT_FOUND', `Task ${input.taskId} not found`));
        }

        // Race-safe idempotency: if another actor completed/failed/cancelled first, return terminal cleanly!
        if (isTerminalState(fresh.state)) {
          return ok({
            taskId: fresh.id,
            alreadyTerminal: true,
            finalState: fresh.state,
            cancelledDependentIds: [],
            blockedDependentIds: [],
            killedPids: [],
            events: [],
          });
        }

        rawDb
          .prepare('UPDATE tasks SET fencing_seq = fencing_seq + 1 WHERE id = ?')
          .run(fresh.id);

        if (activeAttempt && activeAttempt.outcome === 'IN_PROGRESS') {
          this.repos.attempts.updateAttemptOutcome(activeAttempt.id, {
            outcome: 'CANCELLED',
            endedAt: nowIso,
          });
        }

        const cancelActor: Actor =
          input.actor.kind === 'HUMAN' || input.actor.kind === 'SYSTEM'
            ? input.actor
            : { kind: 'SYSTEM', component: 'scheduler' };

        const events: EventRecord[] = [];
        if (killedPids.length > 0 && activeAttempt?.agentPid !== null && activeAttempt?.agentPid !== undefined) {
          events.push(
            this.eventStore.appendEvent({
              type: 'PROCESS_TREE_KILLED',
              occurredAt: nowIso,
              projectId: fresh.projectId,
              workflowRunId: fresh.workflowRunId,
              taskId: fresh.id,
              actor: cancelActor,
              payload: {
                rootPid: activeAttempt.agentPid,
                killedPids: [...killedPids],
                method: killMethod,
                reason: 'CANCEL',
              },
              trust: 'CONTROL_PLANE',
            }),
          );
        }

        const cancelTrans = this.stateMachine.transitionSync({
          taskId: fresh.id,
          from: fresh.state,
          to: 'CANCELLED',
          expectedVersion: fresh.version,
          reason: 'USER_CANCEL',
          actor: cancelActor,
          error: createNexaError('E_CANCELLED', `Task ${fresh.id} cancelled`, {
            retriable: false,
          }),
          nowMs,
        });
        if (!cancelTrans.ok) {
          return cancelTrans;
        }
        events.push(...cancelTrans.value.events);

        const cancelledDependentIds: string[] = [];
        const blockedDependentIds: string[] = [];

        if (cascade) {
          const beforeStates = new Map<string, TaskState>();
          for (const t of this.repos.tasks.listTasksByRun(fresh.workflowRunId)) {
            beforeStates.set(t.id, t.state);
          }

          const prop = this.dagEngine.propagateTerminalStateSync(fresh.id, { nowMs });
          if (!prop.ok) {
            return prop;
          }
          events.push(...prop.value);

          for (const t of this.repos.tasks.listTasksByRun(fresh.workflowRunId)) {
            if (t.id === fresh.id) {
              continue;
            }
            const prev = beforeStates.get(t.id);
            if (prev !== t.state) {
              if (t.state === 'CANCELLED') {
                cancelledDependentIds.push(t.id);
              } else if (t.state === 'BLOCKED') {
                blockedDependentIds.push(t.id);
              }
            }
          }
        }

        const dependentsAffected = [
          ...cancelledDependentIds.map((taskId) => ({
            taskId,
            toState: 'CANCELLED' as const,
          })),
          ...blockedDependentIds.map((taskId) => ({
            taskId,
            toState: 'BLOCKED' as const,
          })),
        ];

        events.push(
          this.eventStore.appendEvent({
            type: 'TASK_CANCELLED',
            occurredAt: nowIso,
            projectId: fresh.projectId,
            workflowRunId: fresh.workflowRunId,
            taskId: fresh.id,
            actor: cancelActor,
            payload: {
              requestedBy: input.actor,
              cascade,
              dependentsAffected,
            },
            trust: 'CONTROL_PLANE',
          }),
        );

        return ok({
          taskId: fresh.id,
          alreadyTerminal: false,
          finalState: 'CANCELLED',
          cancelledDependentIds,
          blockedDependentIds,
          killedPids,
          events,
        });
      },
    );

    if (!txRes.ok) {
      return txRes;
    }
    if (this.eventBus && txRes.value.events.length > 0) {
      await this.eventBus.publishBatch(txRes.value.events);
    }
    return txRes;
  }
}
