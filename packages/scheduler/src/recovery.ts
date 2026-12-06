// SPDX-License-Identifier: Apache-2.0
import {
  canonicalJson,
  createNexaError,
  err,
  newId,
  ok,
  sha256Hex,
  type Actor,
  type Checkpoint,
  type CheckpointKind,
  type EventRecord,
  type NexaError,
  type Result,
  type TaskState,
} from '@nexaforge/contracts';
import {
  EventStore,
  createRepositories,
  type NexaDatabase,
} from '@nexaforge/database';
import type { EventBus } from '@nexaforge/event-bus';
import type { LeaseManager, ReclaimedLeaseItem } from './lease-manager.js';

export interface ReplayedTaskProjection {
  readonly id: string;
  readonly state: TaskState;
  readonly version: number;
  readonly attempt: number;
}

export interface RecoveryReport {
  readonly mode: 'CLEAN' | 'REPAIR';
  readonly eventChainValid: boolean;
  readonly repairedTaskIds: readonly string[];
  readonly reclaimedLeases: readonly ReclaimedLeaseItem[];
  readonly completedTaskIdsPreserved: readonly string[];
  readonly checkpointUsed: Checkpoint | null;
}

const RECOVERY_ACTOR: Actor = { kind: 'SYSTEM', component: 'recovery' };

/**
 * Pure deterministic reducer (`CE-9`): replays `TASK_CREATED` and `TASK_TRANSITIONED` events
 * onto an optional checkpoint snapshot to compute the exact expected task projection digest.
 */
export function replayTaskProjections(
  events: readonly EventRecord[],
  anchorCheckpoint?: Checkpoint | null,
): {
  readonly tasks: readonly ReplayedTaskProjection[];
  readonly tasksDigest: string;
} {
  const map = new Map<string, ReplayedTaskProjection>();

  if (anchorCheckpoint) {
    for (const item of anchorCheckpoint.snapshot.tasks) {
      map.set(item.id, {
        id: item.id,
        state: item.state,
        version: item.version,
        attempt: item.attempt,
      });
    }
  }

  const startAfterSeq = anchorCheckpoint?.lastEventSeq ?? 0;
  for (const evt of events) {
    if (evt.seq <= startAfterSeq) {
      continue;
    }
    if (evt.type === 'TASK_CREATED' && evt.taskId !== null) {
      if (!map.has(evt.taskId)) {
        map.set(evt.taskId, {
          id: evt.taskId,
          state: 'CREATED',
          version: 0,
          attempt: 0,
        });
      }
    } else if (evt.type === 'TASK_TRANSITIONED' && evt.taskId !== null) {
      const toState = evt.payload['to'] as TaskState | undefined;
      const versionAfter = evt.payload['versionAfter'] as number | undefined;
      const attempt = evt.payload['attempt'] as number | undefined;
      if (toState !== undefined && versionAfter !== undefined && attempt !== undefined) {
        map.set(evt.taskId, {
          id: evt.taskId,
          state: toState,
          version: versionAfter,
          attempt,
        });
      }
    }
  }

  const sorted = [...map.values()].sort((a, b) => a.id.localeCompare(b.id));
  const tasksDigest = sha256Hex(canonicalJson({ tasks: sorted }));
  return { tasks: sorted, tasksDigest };
}

/**
 * Writes a deterministic SQLite checkpoint recording the current event-chain head
 * and sorted task projection digest (`DATA_CONTRACTS.md` §5.3).
 */
export async function writeRunCheckpoint(options: {
  readonly db: NexaDatabase;
  readonly projectId: string;
  readonly workflowRunId: string;
  readonly kind?: CheckpointKind;
  readonly eventStore?: EventStore;
  readonly eventBus?: EventBus;
  readonly nowMs?: number;
}): Promise<Checkpoint> {
  const repos = createRepositories(options.db);
  const eventStore = options.eventStore ?? new EventStore(options.db);
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const kind: CheckpointKind = options.kind ?? 'PERIODIC';

  const { checkpoint, evt } = options.db.withImmediateTransaction(() => {
    const head = eventStore.getHead();
    const tasks = repos.tasks.listTasksByRun(options.workflowRunId).map((t) => ({
      id: t.id,
      state: t.state,
      version: t.version,
      attempt: t.attempt,
    }));

    const ckpt = repos.checkpoints.createCheckpoint({
      id: newId('ckpt', nowMs),
      projectId: options.projectId,
      workflowRunId: options.workflowRunId,
      kind,
      lastEventSeq: head.seq,
      lastEventHash: head.hash,
      tasks,
      createdAt: nowIso,
    });

    const ckptEvent = eventStore.appendEvent({
      type: 'CHECKPOINT_WRITTEN',
      occurredAt: nowIso,
      projectId: options.projectId,
      workflowRunId: options.workflowRunId,
      taskId: null,
      actor: { kind: 'SYSTEM', component: 'scheduler' },
      payload: {
        checkpointId: ckpt.id,
        kind: ckpt.kind,
        lastEventSeq: ckpt.lastEventSeq,
        tasksDigest: ckpt.tasksDigest,
      },
      trust: 'CONTROL_PLANE',
    });

    return { checkpoint: ckpt, evt: ckptEvent };
  });

  if (options.eventBus) {
    await options.eventBus.publish(evt);
  }

  return checkpoint;
}

/**
 * Full deterministic startup crash recovery (`CE-7`, `CE-9`):
 * 1. Verifies SQLite integrity & SHA-256 `EventStore` hash chain.
 * 2. Compares live `tasks` table against `checkpoint + tail event replay`; if any projection
 *    row drifted (e.g. out-of-band edit or simulated projection loss), deterministically repairs
 *    `(state, version, attempt)` from the event log (`mode = 'REPAIR'`).
 * 3. Sweeps all orphaned leases (`forceOrphanSweep: true`), killing leftover agent PIDs and
 *    transitioning `RUNNING` orphans to `RETRYING`/`FAILED` while preserving `COMPLETED` tasks untouched.
 */
export async function recoverWorkflowState(options: {
  readonly db: NexaDatabase;
  readonly projectId: string;
  readonly workflowRunId: string;
  readonly leaseManager: LeaseManager;
  readonly eventStore?: EventStore;
  readonly eventBus?: EventBus;
  readonly nowMs?: number;
}): Promise<Result<RecoveryReport, NexaError>> {
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const repos = createRepositories(options.db);
  const eventStore = options.eventStore ?? new EventStore(options.db);

  const integrity = options.db.integrityCheck();
  if (!integrity.ok) {
    return err(
      createNexaError(
        'E_INTERNAL',
        `SQLite integrity_check failed: ${integrity.messages.join('; ')}`,
      ),
    );
  }

  const chainCheck = eventStore.verifyEventChain();
  if (!chainCheck.valid) {
    return err(
      createNexaError(
        'E_HASH_CHAIN_BROKEN',
        chainCheck.reason ?? 'Event hash chain verification failed during recovery',
        {
          retriable: false,
          details: {
            brokenAtSeq: chainCheck.brokenAtSeq,
            breakIndex: chainCheck.breakIndex,
          },
        },
      ),
    );
  }

  const latestCheckpoint = repos.checkpoints.getLatestCheckpoint(options.workflowRunId);
  const runEvents = eventStore.listEvents({
    workflowRunId: options.workflowRunId,
    ...(latestCheckpoint ? { sinceSeq: latestCheckpoint.lastEventSeq } : {}),
  });

  const replayed = replayTaskProjections(runEvents, latestCheckpoint);
  const liveTasks = repos.tasks.listTasksByRun(options.workflowRunId);
  const liveDigest = sha256Hex(
    canonicalJson({
      tasks: [...liveTasks]
        .map((t) => ({ id: t.id, state: t.state, version: t.version, attempt: t.attempt }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    }),
  );

  const mode: 'CLEAN' | 'REPAIR' = liveDigest === replayed.tasksDigest ? 'CLEAN' : 'REPAIR';
  const repairedTaskIds: string[] = [];

  const startEvt = eventStore.appendEvent({
    type: 'RECOVERY_STARTED',
    occurredAt: nowIso,
    projectId: options.projectId,
    workflowRunId: options.workflowRunId,
    taskId: null,
    actor: RECOVERY_ACTOR,
    payload: {
      mode,
      checkpointId: latestCheckpoint?.id ?? null,
    },
    trust: 'CONTROL_PLANE',
  });
  if (options.eventBus) {
    await options.eventBus.publish(startEvt);
  }

  if (mode === 'REPAIR') {
    const liveMap = new Map(liveTasks.map((t) => [t.id, t]));
    options.db.withImmediateTransaction((rawDb) => {
      for (const expected of replayed.tasks) {
        const actual = liveMap.get(expected.id as typeof liveTasks[number]['id']);
        if (
          actual &&
          (actual.state !== expected.state ||
            actual.version !== expected.version ||
            actual.attempt !== expected.attempt)
        ) {
          rawDb
            .prepare(
              'UPDATE tasks SET state = ?, version = ?, attempt = ?, updated_at = ? WHERE id = ?',
            )
            .run(expected.state, expected.version, expected.attempt, nowMs, expected.id);
          repairedTaskIds.push(expected.id);
        }
      }
    });
  }

  const completedTaskIdsPreserved = repos.tasks
    .listTasksByRun(options.workflowRunId)
    .filter((t) => t.state === 'COMPLETED')
    .map((t) => t.id);

  const reclaimRes = await options.leaseManager.reclaimExpiredLeases({
    nowMs,
    forceOrphanSweep: true,
  });
  if (!reclaimRes.ok) {
    return reclaimRes;
  }

  const endEvt = eventStore.appendEvent({
    type: 'RECOVERY_COMPLETED',
    occurredAt: nowIso,
    projectId: options.projectId,
    workflowRunId: options.workflowRunId,
    taskId: null,
    actor: RECOVERY_ACTOR,
    payload: {
      mode,
      repairedTaskIds,
      recoveredOrphanCount: reclaimRes.value.length,
      completedPreservedCount: completedTaskIdsPreserved.length,
    },
    trust: 'CONTROL_PLANE',
  });
  if (options.eventBus) {
    await options.eventBus.publish(endEvt);
  }

  return ok({
    mode,
    eventChainValid: true,
    repairedTaskIds,
    reclaimedLeases: reclaimRes.value,
    completedTaskIdsPreserved,
    checkpointUsed: latestCheckpoint,
  });
}
