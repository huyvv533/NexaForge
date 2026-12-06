// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  TRANSITION_SPECS,
  computeRetryBackoffMs,
  createNexaError,
  newId,
  type Actor,
  type RiskTier,
  type TaskSpec,
} from '@nexaforge/contracts';
import {
  EventStore,
  closeDatabase,
  createRepositories,
  openDatabase,
  type NexaDatabase,
} from '@nexaforge/database';
import { createEventBus, type EventBus } from '@nexaforge/event-bus';
import {
  DagEngine,
  LeaseManager,
  TaskStateMachine,
  planDispatch,
  recoverWorkflowState,
  replayTaskProjections,
  validateAndAnalyzeDag,
  writeGlobsOverlap,
  writeRunCheckpoint,
} from '../src/index.js';

function makeSpec(
  key: string,
  overrides: {
    readonly dependsOn?: readonly string[];
    readonly priority?: number;
    readonly riskTier?: RiskTier;
    readonly writeGlobs?: readonly string[];
    readonly maxAttempts?: number;
    readonly onUpstreamCancel?: 'CANCEL' | 'BLOCK';
    readonly kind?: TaskSpec['kind'];
  } = {},
): TaskSpec {
  const kind = overrides.kind ?? 'CODE_CHANGE';
  return {
    title: `Task ${key}`,
    goal: `Goal for ${key}`,
    kind,
    priority: overrides.priority ?? 50,
    riskTier: overrides.riskTier ?? 'MEDIUM',
    category: 'BUG_FIX',
    dependsOn: [...(overrides.dependsOn ?? [])],
    key,
    ownership: {
      write:
        overrides.writeGlobs !== undefined
          ? [...overrides.writeGlobs]
          : kind === 'APPROVAL' || kind === 'REVIEW' || kind === 'ANALYSIS'
            ? []
            : [`src/${key}.ts`],
      read: ['**'],
    },
    acceptanceCriteria: [
      {
        id: 'AC-1',
        type: kind === 'APPROVAL' ? 'REVIEWER_CHECK' : 'FILE_EXISTS',
        description: `Verify ${key}`,
        ...(kind === 'APPROVAL' ? {} : { path: `src/${key}.ts` }),
      } as TaskSpec['acceptanceCriteria'][number],
    ],
    verification: {
      commands:
        kind === 'APPROVAL'
          ? []
          : [
              {
                bin: 'node',
                args: ['--version'],
                cwd: '.',
                env: {},
                timeoutMs: 30_000,
              },
            ],
      regressionCommands: [],
      allowSameModelReview: false,
    },
    routing: {
      policy: 'BALANCED',
      excludedAgentIds: [],
    },
    permissions: ['fs:read', 'fs:write'],
    retry: {
      maxAttempts: overrides.maxAttempts ?? 3,
    },
    timeoutMs: 10_000,
    resources: {
      cpuSlots: 1,
      memoryMb: 512,
    },
    onUpstreamCancel: overrides.onUpstreamCancel ?? 'CANCEL',
    onBlocked: 'WAIT',
  };
}

describe('@nexaforge/scheduler (StateMachine, DagEngine, LeaseManager, Recovery)', () => {
  let tempDir = '';
  let db: NexaDatabase | null = null;
  let bus: EventBus;
  let eventStore: EventStore;
  let stateMachine: TaskStateMachine;
  let dagEngine: DagEngine;
  let leaseManager: LeaseManager;
  let killedPidCalls: Array<{ pid: number; startedAt: string | null }>;
  let projectId = '';
  let runId = '';

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-sched-test-'));
    db = openDatabase(path.join(tempDir, 'nexaforge.db'));
    bus = createEventBus();
    eventStore = new EventStore(db);
    stateMachine = new TaskStateMachine({ db, eventStore, eventBus: bus });
    dagEngine = new DagEngine({ db, stateMachine, eventStore, eventBus: bus });
    killedPidCalls = [];
    leaseManager = new LeaseManager({
      db,
      stateMachine,
      dagEngine,
      eventStore,
      eventBus: bus,
      processKiller: async (pid, startedAt) => {
        killedPidCalls.push({ pid, startedAt });
        return { killedPids: [pid, pid + 100], method: 'TASKKILL_TREE_FORCE' };
      },
    });

    const repos = createRepositories(db);
    projectId = newId('proj');
    runId = newId('wfr');
    repos.projects.upsertProject({
      id: projectId,
      name: 'sched-project',
      rootRealpath: tempDir,
      defaultBranch: 'main',
    });
    repos.runs.createRun({
      id: runId,
      projectId,
      goal: 'Wave 1 scheduler suite',
      baseBranch: 'main',
      baseCommitSha: '0'.repeat(40),
      integrationBranch: 'nexaforge/int',
    });
  });

  afterEach(() => {
    if (db && db.isOpen()) {
      closeDatabase(db);
    }
    db = null;
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('CE-1: rejects self-loops, 2-cycles, diamond 3-cycles, missing deps, duplicate keys, and 1,000-node back-edges BEFORE writing rows', async () => {
    const repos = createRepositories(db!);

    // 1. Self-loop A -> A
    const selfLoop = await dagEngine.admitPlan({
      projectId,
      workflowRunId: runId,
      specs: [makeSpec('alpha', { dependsOn: ['alpha'] })],
    });
    expect(selfLoop.ok).toBe(false);
    if (!selfLoop.ok) {
      expect(selfLoop.error.code).toBe('E_DAG_CYCLE');
      expect(selfLoop.error.details['cyclePath']).toEqual(['alpha', 'alpha']);
    }
    expect(repos.tasks.listTasksByRun(runId)).toHaveLength(0);

    // 2. Hidden 3-cycle inside a 5-node graph
    const diamondCycle = await dagEngine.admitPlan({
      projectId,
      workflowRunId: runId,
      specs: [
        makeSpec('root'),
        makeSpec('n1', { dependsOn: ['root', 'n3'] }),
        makeSpec('n2', { dependsOn: ['n1'] }),
        makeSpec('n3', { dependsOn: ['n2'] }),
        makeSpec('sink', { dependsOn: ['n3'] }),
      ],
    });
    expect(diamondCycle.ok).toBe(false);
    if (!diamondCycle.ok) {
      expect(diamondCycle.error.code).toBe('E_DAG_CYCLE');
      const cyclePath = diamondCycle.error.details['cyclePath'] as string[];
      expect(cyclePath.length).toBeGreaterThanOrEqual(4);
      expect(cyclePath[0]).toBe(cyclePath[cyclePath.length - 1]);
    }
    expect(repos.tasks.listTasksByRun(runId)).toHaveLength(0);

    // 3. Missing dependency & duplicate key
    const missingDep = await dagEngine.admitPlan({
      projectId,
      workflowRunId: runId,
      specs: [makeSpec('a', { dependsOn: ['nonexistent'] })],
    });
    expect(missingDep.ok).toBe(false);
    if (!missingDep.ok) {
      expect(missingDep.error.code).toBe('E_DAG_INVALID');
    }

    const dupKey = validateAndAnalyzeDag([
      { key: 'dup', dependsOn: [] },
      { key: 'dup', dependsOn: [] },
    ]);
    expect(dupKey.ok).toBe(false);

    // 4. 1,000-node chain + 1 back-edge completes in < 100ms
    const nodes1000 = Array.from({ length: 1000 }, (_, i) => ({
      key: `n-${i}`,
      dependsOn: i === 0 ? ['n-999'] : [`n-${i - 1}`],
    }));
    const t0 = performance.now();
    const res1000 = validateAndAnalyzeDag(nodes1000);
    const elapsed = performance.now() - t0;
    expect(res1000.ok).toBe(false);
    expect(elapsed).toBeLessThan(100);
    expect(repos.tasks.listTasksByRun(runId)).toHaveLength(0);
  });

  it('enforces all 40 transition specs, strict INV-1 completion authority (T29/T30/T36), optimistic locking, and idempotent commands', async () => {
    expect(stateMachine.getAllTransitionSpecs()).toHaveLength(40);

    const admitted = await dagEngine.admitPlan({
      projectId,
      workflowRunId: runId,
      specs: [
        makeSpec('med-task', { riskTier: 'MEDIUM' }),
        makeSpec('high-task', { riskTier: 'HIGH', writeGlobs: ['src/high.ts'] }),
      ],
      nowMs: 1_000_000,
    });
    expect(admitted.ok).toBe(true);
    if (!admitted.ok) return;

    const medTask = admitted.value.tasks.find((t) => t.key === 'med-task')!;
    const highTask = admitted.value.tasks.find((t) => t.key === 'high-task')!;
    expect(medTask.state).toBe('QUEUED');

    // Illegal jump QUEUED -> COMPLETED rejected even for verifier!
    const illegalJump = await stateMachine.transition({
      taskId: medTask.id,
      from: 'QUEUED',
      to: 'COMPLETED',
      expectedVersion: medTask.version,
      reason: 'VERIFIED_ACCEPT',
      actor: { kind: 'SYSTEM', component: 'verifier' },
    });
    expect(illegalJump.ok).toBe(false);
    if (!illegalJump.ok) {
      expect(illegalJump.error.code).toBe('E_ILLEGAL_TRANSITION');
    }

    // Claim + start + finish + review -> VERIFYING
    const workerId = newId('wrk');
    const agentId = newId('agent');
    const claim = await leaseManager.claimNextReadyTask({
      workflowRunId: runId,
      workerId,
      agentId,
      specificTaskId: medTask.id,
      nowMs: 1_001_000,
    });
    expect(claim.ok && claim.value !== null).toBe(true);
    if (!claim.ok || !claim.value) return;

    // Stale optimistic version check -> E_VERSION_CONFLICT
    const staleVersion = await stateMachine.transition({
      taskId: medTask.id,
      from: 'QUEUED',
      to: 'CANCELLED',
      expectedVersion: 0,
      reason: 'USER_CANCEL',
      actor: { kind: 'HUMAN', userLabel: 'huy', channel: 'cli' },
    });
    expect(staleVersion.ok).toBe(false);
    if (!staleVersion.ok) {
      expect(staleVersion.error.code).toBe('E_VERSION_CONFLICT');
    }

    const started = await leaseManager.startExecution({
      taskId: medTask.id,
      workerId,
      fencingToken: claim.value.lease.fencingToken,
      agentId,
      baseCommit: '0'.repeat(40),
      nowMs: 1_002_000,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const workerActor: Actor = { kind: 'WORKER', workerId: workerId as Extract<Actor, { kind: 'WORKER' }>['workerId'] };
    const t15 = await stateMachine.transition({
      taskId: medTask.id,
      from: 'RUNNING',
      to: 'REVIEWING',
      expectedVersion: started.value.task.version,
      reason: 'EXECUTION_FINISHED',
      actor: workerActor,
      fencingToken: claim.value.lease.fencingToken,
      idempotencyKey: 'idem-t15-med',
      nowMs: 1_003_000,
    });
    expect(t15.ok).toBe(true);
    if (!t15.ok) return;

    // Duplicate idempotencyKey returns deduplicated result without bumping version
    const t15Dup = await stateMachine.transition({
      taskId: medTask.id,
      from: 'RUNNING',
      to: 'REVIEWING',
      expectedVersion: started.value.task.version,
      reason: 'EXECUTION_FINISHED',
      actor: workerActor,
      fencingToken: claim.value.lease.fencingToken,
      idempotencyKey: 'idem-t15-med',
      nowMs: 1_003_100,
    });
    expect(t15Dup.ok && t15Dup.value.deduplicated).toBe(true);

    const t26 = await stateMachine.transition({
      taskId: medTask.id,
      from: 'REVIEWING',
      to: 'VERIFYING',
      expectedVersion: t15.value.task.version,
      reason: 'REVIEW_SUBMITTED',
      actor: workerActor,
      fencingToken: claim.value.lease.fencingToken,
      nowMs: 1_004_000,
    });
    expect(t26.ok).toBe(true);
    if (!t26.ok) return;

    // Worker CANNOT emit T29 -> COMPLETED
    const workerComplete = await stateMachine.transition({
      taskId: medTask.id,
      from: 'VERIFYING',
      to: 'COMPLETED',
      expectedVersion: t26.value.task.version,
      reason: 'VERIFIED_ACCEPT',
      actor: workerActor,
      verificationDecision: 'ACCEPT',
      verificationLevel: 'INDEPENDENTLY_VERIFIED',
    });
    expect(workerComplete.ok).toBe(false);

    // Verifier with AGENT_REPORTED_SUCCESS or TESTS_PASSED CANNOT emit T29 -> COMPLETED on MEDIUM risk
    const weakLevel = await stateMachine.transition({
      taskId: medTask.id,
      from: 'VERIFYING',
      to: 'COMPLETED',
      expectedVersion: t26.value.task.version,
      reason: 'VERIFIED_ACCEPT',
      actor: { kind: 'SYSTEM', component: 'verifier' },
      verificationDecision: 'ACCEPT',
      verificationLevel: 'AGENT_REPORTED_SUCCESS',
    });
    expect(weakLevel.ok).toBe(false);

    // Verifier with INDEPENDENTLY_VERIFIED + ACCEPT succeeds on MEDIUM task
    const validComplete = await stateMachine.transition({
      taskId: medTask.id,
      from: 'VERIFYING',
      to: 'COMPLETED',
      expectedVersion: t26.value.task.version,
      reason: 'VERIFIED_ACCEPT',
      actor: { kind: 'SYSTEM', component: 'verifier' },
      verificationDecision: 'ACCEPT',
      verificationLevel: 'INDEPENDENTLY_VERIFIED',
      nowMs: 1_005_000,
    });
    expect(validComplete.ok).toBe(true);
    if (validComplete.ok) {
      expect(validComplete.value.task.state).toBe('COMPLETED');
      expect(validComplete.value.task.verificationLevel).toBe('INDEPENDENTLY_VERIFIED');
    }

    // HIGH risk task: T29 blocked; MUST route T30 -> AWAITING_APPROVAL -> T36 HUMAN_SIGNED_OFF!
    const highClaim = await leaseManager.claimNextReadyTask({
      workflowRunId: runId,
      workerId,
      agentId,
      specificTaskId: highTask.id,
      nowMs: 1_010_000,
    });
    if (!highClaim.ok || !highClaim.value) throw new Error('expected highClaim');
    const highStart = await leaseManager.startExecution({
      taskId: highTask.id,
      workerId,
      fencingToken: highClaim.value.lease.fencingToken,
      agentId,
      baseCommit: '0'.repeat(40),
      nowMs: 1_011_000,
    });
    if (!highStart.ok) throw new Error('expected highStart');
    const highRev = await stateMachine.transition({
      taskId: highTask.id,
      from: 'RUNNING',
      to: 'REVIEWING',
      expectedVersion: highStart.value.task.version,
      reason: 'EXECUTION_FINISHED',
      actor: workerActor,
      fencingToken: highClaim.value.lease.fencingToken,
      nowMs: 1_012_000,
    });
    if (!highRev.ok) throw new Error('expected highRev');
    const highVer = await stateMachine.transition({
      taskId: highTask.id,
      from: 'REVIEWING',
      to: 'VERIFYING',
      expectedVersion: highRev.value.task.version,
      reason: 'REVIEW_SUBMITTED',
      actor: workerActor,
      fencingToken: highClaim.value.lease.fencingToken,
      nowMs: 1_013_000,
    });
    if (!highVer.ok) throw new Error('expected highVer');

    const highDirectComplete = await stateMachine.transition({
      taskId: highTask.id,
      from: 'VERIFYING',
      to: 'COMPLETED',
      expectedVersion: highVer.value.task.version,
      reason: 'VERIFIED_ACCEPT',
      actor: { kind: 'SYSTEM', component: 'verifier' },
      verificationDecision: 'ACCEPT',
      verificationLevel: 'INDEPENDENTLY_VERIFIED',
    });
    expect(highDirectComplete.ok).toBe(false);

    const t30 = await stateMachine.transition({
      taskId: highTask.id,
      from: 'VERIFYING',
      to: 'AWAITING_APPROVAL',
      expectedVersion: highVer.value.task.version,
      reason: 'SIGNOFF_REQUIRED',
      actor: { kind: 'SYSTEM', component: 'verifier' },
      verificationDecision: 'ACCEPT',
      verificationLevel: 'INDEPENDENTLY_VERIFIED',
      nowMs: 1_014_000,
    });
    expect(t30.ok).toBe(true);
    if (!t30.ok) return;

    const t36 = await stateMachine.transition({
      taskId: highTask.id,
      from: 'AWAITING_APPROVAL',
      to: 'COMPLETED',
      expectedVersion: t30.value.task.version,
      reason: 'HUMAN_SIGNED_OFF',
      actor: { kind: 'HUMAN', userLabel: 'reviewer-lead', channel: 'studio' },
      verificationDecision: 'ACCEPT',
      nowMs: 1_015_000,
    });
    expect(t36.ok).toBe(true);
    if (t36.ok) {
      expect(t36.value.task.state).toBe('COMPLETED');
      expect(t36.value.task.verificationLevel).toBe('HUMAN_APPROVED');
    }
  });

  it('CE-2 & CE-3: enforces atomic single-winner lease contention, DB uniqueness, heartbeat expiry, orphan reclaim, and stale fencing-token rejection', async () => {
    const admitted = await dagEngine.admitPlan({
      projectId,
      workflowRunId: runId,
      specs: [makeSpec('race-target', { maxAttempts: 3 })],
      nowMs: 2_000_000,
    });
    if (!admitted.ok) throw new Error('admit failed');
    const target = admitted.value.tasks[0]!;

    const workerA = newId('wrk');
    const workerB = newId('wrk');
    const agentA = newId('agent');
    const agentB = newId('agent');

    // Concurrent race on the exact same specificTaskId -> only ONE wins!
    const [resA, resB] = await Promise.all([
      leaseManager.claimNextReadyTask({
        workflowRunId: runId,
        workerId: workerA,
        agentId: agentA,
        specificTaskId: target.id,
        ttlMs: 10_000,
        nowMs: 2_000_100,
      }),
      leaseManager.claimNextReadyTask({
        workflowRunId: runId,
        workerId: workerB,
        agentId: agentB,
        specificTaskId: target.id,
        ttlMs: 10_000,
        nowMs: 2_000_100,
      }),
    ]);

    const successes = [resA, resB].filter((r) => r.ok && r.value !== null);
    const conflicts = [resA, resB].filter((r) => !r.ok);
    expect(successes).toHaveLength(1);
    expect(conflicts).toHaveLength(1);
    if (!resA.ok || !resA.value) throw new Error('expected workerA to win deterministic order');

    const tokenA = resA.value.lease.fencingToken;
    expect(tokenA).toBe(1);

    // Direct DB insert of a second lease for the same task_id fails PRIMARY KEY constraint
    expect(() =>
      db!.db
        .prepare(
          `INSERT INTO leases (task_id, id, worker_id, process_id, process_started_at, fencing_token, acquired_at, heartbeat_at, expires_at, ttl_ms)
           VALUES (?, ?, ?, 1, 1, 99, 1, 1, 999999999, 10000)`,
        )
        .run(target.id, newId('lease'), workerB),
    ).toThrow();

    // Valid heartbeat extends expiry
    const hbOk = leaseManager.heartbeatLease({
      taskId: target.id,
      workerId: workerA,
      fencingToken: tokenA,
      nowMs: 2_005_000,
    });
    expect(hbOk.ok).toBe(true);

    // Start execution with fake orphan PID 8888
    const execA = await leaseManager.startExecution({
      taskId: target.id,
      workerId: workerA,
      fencingToken: tokenA,
      agentId: agentA,
      baseCommit: 'a'.repeat(40),
      agentPid: 8888,
      agentPidStartedAt: new Date(2_005_000).toISOString(),
      nowMs: 2_006_000,
    });
    expect(execA.ok).toBe(true);

    // Let lease expire (2_005_000 + 10_000 = 2_015_000) -> sweep at 2_020_000
    const reclaimed = await leaseManager.reclaimExpiredLeases({ nowMs: 2_020_000 });
    expect(reclaimed.ok).toBe(true);
    if (!reclaimed.ok) return;
    expect(reclaimed.value).toHaveLength(1);
    expect(reclaimed.value[0]?.fromState).toBe('RUNNING');
    expect(reclaimed.value[0]?.toState).toBe('RETRYING');
    expect(killedPidCalls).toEqual([
      { pid: 8888, startedAt: new Date(2_005_000).toISOString() },
    ]);

    // Late heartbeat & late transition from Worker A with stale fencingToken=1 MUST fail with E_LEASE_EXPIRED!
    const lateHb = leaseManager.heartbeatLease({
      taskId: target.id,
      workerId: workerA,
      fencingToken: tokenA,
      nowMs: 2_020_100,
    });
    expect(lateHb.ok).toBe(false);
    if (!lateHb.ok) {
      expect(lateHb.error.code).toBe('E_LEASE_EXPIRED');
    }

    // Advance past backoff -> promote RETRYING -> QUEUED -> Worker B claims with strictly higher fencingToken!
    const backoffMs = computeRetryBackoffMs(target.id, 1);
    const promoted = await leaseManager.promoteDueRetries(runId, 2_020_000 + backoffMs + 10);
    expect(promoted.ok).toBe(true);
    if (promoted.ok) {
      expect(promoted.value[0]?.state).toBe('QUEUED');
      expect(promoted.value[0]?.attempt).toBe(2);
    }

    const claimB = await leaseManager.claimNextReadyTask({
      workflowRunId: runId,
      workerId: workerB,
      agentId: agentB,
      specificTaskId: target.id,
      nowMs: 2_020_000 + backoffMs + 20,
    });
    expect(claimB.ok && claimB.value !== null).toBe(true);
    if (claimB.ok && claimB.value) {
      expect(claimB.value.lease.fencingToken).toBeGreaterThan(tokenA);
    }

    // Even now while task is ASSIGNED to Worker B, Worker A trying T09 with stale tokenA gets E_LEASE_EXPIRED!
    const staleWriteA = await stateMachine.transition({
      taskId: target.id,
      from: 'ASSIGNED',
      to: 'RUNNING',
      expectedVersion: claimB.ok && claimB.value ? claimB.value.task.version : 99,
      reason: 'SESSION_STARTED',
      actor: { kind: 'WORKER', workerId: workerA as Extract<Actor, { kind: 'WORKER' }>['workerId'] },
      fencingToken: tokenA,
      nowMs: 2_020_000 + backoffMs + 30,
    });
    expect(staleWriteA.ok).toBe(false);
    if (!staleWriteA.ok) {
      expect(staleWriteA.error.code).toBe('E_LEASE_EXPIRED');
    }
  });

  it('CE-4 & CE-5: enforces task timeout tree termination, idempotent attempt keys, maxAttempts exhaustion, and manual human requeue (T40)', async () => {
    const admitted = await dagEngine.admitPlan({
      projectId,
      workflowRunId: runId,
      specs: [
        makeSpec('timeout-task', { maxAttempts: 2 }),
        makeSpec('downstream-task', { dependsOn: ['timeout-task'], writeGlobs: ['src/down.ts'] }),
      ],
      nowMs: 3_000_000,
    });
    if (!admitted.ok) throw new Error('admit failed');
    const t = admitted.value.tasks.find((x) => x.key === 'timeout-task')!;
    const down = admitted.value.tasks.find((x) => x.key === 'downstream-task')!;

    const workerId = newId('wrk');
    const agentId = newId('agent');

    // Attempt 1 claim + start
    const c1 = await leaseManager.claimNextReadyTask({
      workflowRunId: runId,
      workerId,
      agentId,
      specificTaskId: t.id,
      nowMs: 3_001_000,
    });
    if (!c1.ok || !c1.value) throw new Error('claim 1 failed');

    const s1 = await leaseManager.startExecution({
      taskId: t.id,
      workerId,
      fencingToken: c1.value.lease.fencingToken,
      agentId,
      baseCommit: 'b'.repeat(40),
      agentPid: 5500,
      agentPidStartedAt: new Date(3_001_000).toISOString(),
      nowMs: 3_001_500,
    });
    expect(s1.ok && !s1.value.deduplicated).toBe(true);

    // CE-5: Duplicate startExecution with same (taskId, attempt, baseCommit) is deduplicated without creating a second attempt row!
    const s1Dup = await leaseManager.startExecution({
      taskId: t.id,
      workerId,
      fencingToken: c1.value.lease.fencingToken,
      agentId,
      baseCommit: 'b'.repeat(40),
      nowMs: 3_001_600,
    });
    expect(s1Dup.ok && s1Dup.value.deduplicated).toBe(true);

    // CE-4: Timeout on attempt 1 -> kills PID tree, transitions RUNNING -> RETRYING
    const to1 = await leaseManager.handleTaskTimeout({
      taskId: t.id,
      elapsedMs: 12_000,
      nowMs: 3_013_500,
    });
    expect(to1.ok).toBe(true);
    if (!to1.ok) return;
    expect(to1.value.task.state).toBe('RETRYING');
    expect(to1.value.killedPids).toEqual([5500, 5600]);

    // Promote to attempt 2 -> claim -> start -> timeout again (attempt 2 == maxAttempts 2) -> FAILED + upstream propagation!
    const waitMs = computeRetryBackoffMs(t.id, 1);
    await leaseManager.promoteDueRetries(runId, 3_013_500 + waitMs + 5);

    const c2 = await leaseManager.claimNextReadyTask({
      workflowRunId: runId,
      workerId,
      agentId,
      specificTaskId: t.id,
      nowMs: 3_013_500 + waitMs + 10,
    });
    if (!c2.ok || !c2.value) throw new Error('claim 2 failed');

    await leaseManager.startExecution({
      taskId: t.id,
      workerId,
      fencingToken: c2.value.lease.fencingToken,
      agentId,
      baseCommit: 'b'.repeat(40),
      agentPid: 5700,
      nowMs: 3_013_500 + waitMs + 20,
    });

    const to2 = await leaseManager.handleTaskTimeout({
      taskId: t.id,
      elapsedMs: 11_000,
      nowMs: 3_013_500 + waitMs + 12_000,
    });
    expect(to2.ok).toBe(true);
    if (to2.ok) {
      expect(to2.value.task.state).toBe('FAILED');
      expect(to2.value.task.lastError?.code).toBe('E_TIMEOUT');
    }

    // Downstream dependent automatically transitioned PLANNED -> BLOCKED(UPSTREAM_FAILED)
    expect(stateMachine.getTask(down.id)?.state).toBe('BLOCKED');

    // Human manual requeue (T40) resets attempt=0 and increments manualRequeueCount
    const failedSnapshot = stateMachine.getTask(t.id)!;
    const t40 = await stateMachine.transition({
      taskId: t.id,
      from: 'FAILED',
      to: 'QUEUED',
      expectedVersion: failedSnapshot.version,
      reason: 'HUMAN_REQUEUE',
      actor: { kind: 'HUMAN', userLabel: 'ops', channel: 'cli' },
      nowMs: 3_500_000,
    });
    expect(t40.ok).toBe(true);
    if (t40.ok) {
      expect(t40.value.task.attempt).toBe(0);
      expect(t40.value.task.manualRequeueCount).toBe(1);
    }
  });

  it('CE-6: cancels actively running task, kills process tree, cascades CANCELLED/BLOCKED to dependents, and is idempotent on repeat calls', async () => {
    const admitted = await dagEngine.admitPlan({
      projectId,
      workflowRunId: runId,
      specs: [
        makeSpec('active-root'),
        makeSpec('dep-cancel', {
          dependsOn: ['active-root'],
          writeGlobs: ['src/dep-cancel.ts'],
          onUpstreamCancel: 'CANCEL',
        }),
        makeSpec('dep-block', {
          dependsOn: ['active-root'],
          writeGlobs: ['src/dep-block.ts'],
          onUpstreamCancel: 'BLOCK',
        }),
      ],
      nowMs: 4_000_000,
    });
    if (!admitted.ok) throw new Error('admit failed');
    const root = admitted.value.tasks.find((x) => x.key === 'active-root')!;
    const depCancel = admitted.value.tasks.find((x) => x.key === 'dep-cancel')!;
    const depBlock = admitted.value.tasks.find((x) => x.key === 'dep-block')!;

    const workerId = newId('wrk');
    const agentId = newId('agent');
    const claimed = await leaseManager.claimNextReadyTask({
      workflowRunId: runId,
      workerId,
      agentId,
      specificTaskId: root.id,
      nowMs: 4_001_000,
    });
    if (!claimed.ok || !claimed.value) throw new Error('claim failed');

    await leaseManager.startExecution({
      taskId: root.id,
      workerId,
      fencingToken: claimed.value.lease.fencingToken,
      agentId,
      baseCommit: 'c'.repeat(40),
      agentPid: 9100,
      nowMs: 4_002_000,
    });

    const humanActor: Actor = { kind: 'HUMAN', userLabel: 'dev', channel: 'cli' };
    const cancel1 = await leaseManager.cancelTask({
      taskId: root.id,
      actor: humanActor,
      nowMs: 4_003_000,
    });
    expect(cancel1.ok).toBe(true);
    if (!cancel1.ok) return;
    expect(cancel1.value.alreadyTerminal).toBe(false);
    expect(cancel1.value.finalState).toBe('CANCELLED');
    expect(cancel1.value.killedPids).toEqual([9100, 9200]);
    expect(cancel1.value.cancelledDependentIds).toEqual([depCancel.id]);
    expect(cancel1.value.blockedDependentIds).toEqual([depBlock.id]);

    expect(stateMachine.getTask(depCancel.id)?.state).toBe('CANCELLED');
    expect(stateMachine.getTask(depBlock.id)?.state).toBe('BLOCKED');
    expect(stateMachine.getTask(depBlock.id)?.blockedReason).toBe('UPSTREAM_CANCELLED');

    // Second cancel call is idempotent -> exit ok, alreadyTerminal: true, zero new events
    const headBefore = eventStore.getHead().seq;
    const cancel2 = await leaseManager.cancelTask({
      taskId: root.id,
      actor: humanActor,
      nowMs: 4_004_000,
    });
    expect(cancel2.ok && cancel2.value.alreadyTerminal).toBe(true);
    expect(eventStore.getHead().seq).toBe(headBefore);
  });

  it('CE-7 & CE-9: recovers deterministically from SQLite checkpoint + event tail, repairs drifted projections, sweeps orphans, and never re-runs COMPLETED tasks', async () => {
    const admitted = await dagEngine.admitPlan({
      projectId,
      workflowRunId: runId,
      specs: [
        makeSpec('t1-done', { priority: 90, writeGlobs: ['src/t1.ts'] }),
        makeSpec('t2-orphan', {
          dependsOn: ['t1-done'],
          priority: 70,
          writeGlobs: ['src/t2.ts'],
        }),
      ],
      nowMs: 5_000_000,
    });
    if (!admitted.ok) throw new Error('admit failed');
    const t1 = admitted.value.tasks.find((x) => x.key === 't1-done')!;
    const t2 = admitted.value.tasks.find((x) => x.key === 't2-orphan')!;

    // Drive t1 all the way to COMPLETED and propagate to unblock t2 -> QUEUED
    const workerId = newId('wrk');
    const agentId = newId('agent');
    const c1 = await leaseManager.claimNextReadyTask({
      workflowRunId: runId,
      workerId,
      agentId,
      specificTaskId: t1.id,
      nowMs: 5_001_000,
    });
    if (!c1.ok || !c1.value) throw new Error('c1');
    const s1 = await leaseManager.startExecution({
      taskId: t1.id,
      workerId,
      fencingToken: c1.value.lease.fencingToken,
      agentId,
      baseCommit: 'd'.repeat(40),
      nowMs: 5_002_000,
    });
    if (!s1.ok) throw new Error('s1');
    const workerActor: Actor = { kind: 'WORKER', workerId: workerId as Extract<Actor, { kind: 'WORKER' }>['workerId'] };
    const r1 = await stateMachine.transition({
      taskId: t1.id,
      from: 'RUNNING',
      to: 'REVIEWING',
      expectedVersion: s1.value.task.version,
      reason: 'EXECUTION_FINISHED',
      actor: workerActor,
      fencingToken: c1.value.lease.fencingToken,
      nowMs: 5_003_000,
    });
    if (!r1.ok) throw new Error('r1');
    const v1 = await stateMachine.transition({
      taskId: t1.id,
      from: 'REVIEWING',
      to: 'VERIFYING',
      expectedVersion: r1.value.task.version,
      reason: 'REVIEW_SUBMITTED',
      actor: workerActor,
      fencingToken: c1.value.lease.fencingToken,
      nowMs: 5_004_000,
    });
    if (!v1.ok) throw new Error('v1');
    const comp1 = await stateMachine.transition({
      taskId: t1.id,
      from: 'VERIFYING',
      to: 'COMPLETED',
      expectedVersion: v1.value.task.version,
      reason: 'VERIFIED_ACCEPT',
      actor: { kind: 'SYSTEM', component: 'verifier' },
      verificationDecision: 'ACCEPT',
      verificationLevel: 'INDEPENDENTLY_VERIFIED',
      nowMs: 5_005_000,
    });
    if (!comp1.ok) throw new Error('comp1');
    await dagEngine.propagateTerminalState(t1.id, { nowMs: 5_005_100 });

    // Write SQLite checkpoint after t1 COMPLETED & t2 QUEUED
    const ckpt = await writeRunCheckpoint({
      db: db!,
      projectId,
      workflowRunId: runId,
      kind: 'PERIODIC',
      eventStore,
      eventBus: bus,
      nowMs: 5_006_000,
    });
    expect(ckpt.lastEventSeq).toBeGreaterThan(0);

    // Start t2 after the checkpoint, then simulate process crash mid-run + projection corruption!
    const c2 = await leaseManager.claimNextReadyTask({
      workflowRunId: runId,
      workerId,
      agentId,
      specificTaskId: t2.id,
      nowMs: 5_007_000,
    });
    if (!c2.ok || !c2.value) throw new Error('c2');
    await leaseManager.startExecution({
      taskId: t2.id,
      workerId,
      fencingToken: c2.value.lease.fencingToken,
      agentId,
      baseCommit: 'd'.repeat(40),
      agentPid: 7777,
      nowMs: 5_008_000,
    });

    // Verify full replay == checkpoint + tail replay
    const allEvents = eventStore.listEvents({ workflowRunId: runId });
    const tailEvents = eventStore.listEvents({
      workflowRunId: runId,
      sinceSeq: ckpt.lastEventSeq,
    });
    expect(replayTaskProjections(allEvents).tasksDigest).toBe(
      replayTaskProjections(tailEvents, ckpt).tasksDigest,
    );

    // Corrupt projection row in `tasks` table to verify deterministic projection repair from EventStore!
    db!.db.prepare(`UPDATE tasks SET state = 'QUEUED', version = 1 WHERE id = ?`).run(t1.id);

    const recovery = await recoverWorkflowState({
      db: db!,
      projectId,
      workflowRunId: runId,
      leaseManager,
      eventStore,
      eventBus: bus,
      nowMs: 5_010_000,
    });
    expect(recovery.ok).toBe(true);
    if (!recovery.ok) return;

    expect(recovery.value.mode).toBe('REPAIR');
    expect(recovery.value.repairedTaskIds).toContain(t1.id);
    expect(recovery.value.completedTaskIdsPreserved).toEqual([t1.id]);
    expect(recovery.value.reclaimedLeases).toHaveLength(1);
    expect(recovery.value.reclaimedLeases[0]?.taskId).toBe(t2.id);
    expect(recovery.value.reclaimedLeases[0]?.toState).toBe('RETRYING');

    // t1 remains COMPLETED and is NEVER re-queued!
    expect(stateMachine.getTask(t1.id)?.state).toBe('COMPLETED');
    expect(stateMachine.getTask(t2.id)?.state).toBe('RETRYING');
    expect(eventStore.verifyEventChain().valid).toBe(true);
  });

  it('validates deterministic planDispatch caps, write-glob disjointness, conditional edges, and deadlock victim selection', async () => {
    expect(writeGlobsOverlap('src/a.ts', 'src/b.ts')).toBe(false);
    expect(writeGlobsOverlap('src/auth/**', 'src/auth/login.ts')).toBe(true);
    expect(writeGlobsOverlap('**', 'docs/README.md')).toBe(true);

    const admitted = await dagEngine.admitPlan({
      projectId,
      workflowRunId: runId,
      specs: [
        makeSpec('hi-prio', { priority: 90, writeGlobs: ['src/shared/**'] }),
        makeSpec('conflict-prio', { priority: 80, writeGlobs: ['src/shared/sub.ts'] }),
        makeSpec('disjoint-prio', { priority: 60, writeGlobs: ['src/other.ts'] }),
      ],
      conditionalEdges: [
        {
          fromKey: 'disjoint-prio',
          toKey: 'conflict-prio',
          condition: { on: 'UPSTREAM_COMPLETED' },
        },
      ],
      nowMs: 6_000_000,
    });
    expect(admitted.ok).toBe(true);
    if (!admitted.ok) return;

    const ready = dagEngine.listReadyQueue(runId, 6_000_000);
    const plan = planDispatch({
      now: 6_000_000,
      queued: ready,
      running: [],
      caps: {
        maxConcurrentTasks: 4,
        maxPerAgent: {},
        maxPerProvider: {},
        cpuSlots: 4,
        memoryMb: 4096,
      },
    });
    expect(plan.map((p) => p.key)).toEqual(['hi-prio', 'disjoint-prio']);

    // Deadlock resolution test on two BLOCKED tasks waiting on each other
    const b1 = admitted.value.tasks.find((x) => x.key === 'hi-prio')!;
    const b2 = admitted.value.tasks.find((x) => x.key === 'disjoint-prio')!;
    await stateMachine.transition({
      taskId: b1.id,
      from: 'QUEUED',
      to: 'BLOCKED',
      expectedVersion: b1.version,
      reason: 'NO_ELIGIBLE_AGENT',
      actor: { kind: 'SYSTEM', component: 'router' },
      error: createNexaError('E_ADAPTER_UNAVAILABLE', 'none'),
    });
    await stateMachine.transition({
      taskId: b2.id,
      from: 'QUEUED',
      to: 'BLOCKED',
      expectedVersion: b2.version,
      reason: 'NO_ELIGIBLE_AGENT',
      actor: { kind: 'SYSTEM', component: 'router' },
      error: createNexaError('E_ADAPTER_UNAVAILABLE', 'none'),
    });

    const deadlock = await dagEngine.detectAndResolveDeadlock(runId, [
      { waiterTaskId: b1.id, holderTaskId: b2.id },
      { waiterTaskId: b2.id, holderTaskId: b1.id },
    ]);
    expect(deadlock.ok).toBe(true);
    if (deadlock.ok) {
      expect(deadlock.value.detected).toBe(true);
      // b2 has lower priority (60 vs 90) so b2 is deterministically chosen as victim!
      expect(deadlock.value.victimTaskId).toBe(b2.id);
      expect(stateMachine.getTask(b2.id)?.state).toBe('FAILED');
      expect(stateMachine.getTask(b1.id)?.state).toBe('BLOCKED');
    }
  });

  it('exercises guard edge cases across StateMachine, DagEngine, LeaseManager, and Recovery', async () => {
    // 1. DagEngine validation errors (empty plan & invalid TaskSpec)
    const emptyPlan = await dagEngine.admitPlan({
      projectId,
      workflowRunId: runId,
      specs: [],
    });
    expect(!emptyPlan.ok && emptyPlan.error.code === 'E_VALIDATION').toBe(true);

    const badSpec = makeSpec('bad-code-spec', { writeGlobs: [] });
    const invalidPlan = await dagEngine.admitPlan({
      projectId,
      workflowRunId: runId,
      specs: [badSpec],
    });
    expect(!invalidPlan.ok && invalidPlan.error.code === 'E_VALIDATION').toBe(true);

    // 2. Admit plan with APPROVAL task, conditional edge, duplicate dependsOn, and overlapping globs
    const pinAgentId = newId('agent');
    const specA = makeSpec('root-a', { priority: 70, writeGlobs: ['src/overlap/**'] });
    const specOverlap = makeSpec('root-overlap', {
      priority: 65,
      writeGlobs: ['src/overlap/file.ts'],
    });
    const specPinned = {
      ...makeSpec('root-pinned', { priority: 60, writeGlobs: ['src/pinned.ts'] }),
      routing: { policy: 'BALANCED' as const, pinnedAgentId: pinAgentId, excludedAgentIds: [] },
    };
    const specBigRam = {
      ...makeSpec('root-bigram', { priority: 55, writeGlobs: ['src/ram.ts'] }),
      resources: { cpuSlots: 1, memoryMb: 65_536 },
    };
    const specApproval = makeSpec('approval-gate', {
      kind: 'APPROVAL',
      dependsOn: ['root-a', 'root-a'],
    });
    const specCondTarget = makeSpec('cond-target', {
      dependsOn: ['root-a'],
      writeGlobs: ['src/cond.ts'],
    });

    const admitted = await dagEngine.admitPlan({
      projectId,
      workflowRunId: runId,
      specs: [specA, specOverlap, specPinned, specBigRam, specApproval, specCondTarget],
      conditionalEdges: [
        {
          fromKey: 'root-a',
          toKey: 'cond-target',
          condition: { on: 'ARTIFACT_FIELD_EQUALS', artifactKind: 'REPORT', equals: true },
        },
      ],
      nowMs: 7_000_000,
    });
    expect(admitted.ok).toBe(true);
    if (!admitted.ok) return;

    // Dispatch plan checks CPU/RAM filter, maxPerAgent cap, maxConcurrentTasks cap, and overlap skip
    const dispatch1 = dagEngine.computeDispatchPlan(
      runId,
      [
        {
          taskId: newId('task'),
          agentId: pinAgentId,
          provider: 'local',
          cpuSlots: 1,
          memoryMb: 512,
          writeGlobs: ['src/other-running.ts'],
        },
      ],
      {
        maxConcurrentTasks: 2,
        maxPerAgent: { [pinAgentId]: 1 },
        maxPerProvider: {},
        cpuSlots: 4,
        memoryMb: 4096,
      },
      7_000_000,
    );
    // root-a picked; root-overlap skipped (overlaps root-a); root-pinned skipped (agent at cap); root-bigram skipped (65536 > 4096)
    expect(dispatch1.map((d) => d.key)).toEqual(['root-a']);

    // StateMachine guard rejections
    const missingTrans = await stateMachine.transition({
      taskId: newId('task'),
      from: 'CREATED',
      to: 'PLANNED',
      expectedVersion: 0,
      reason: 'PLAN_ADMITTED',
      actor: { kind: 'SYSTEM', component: 'scheduler' },
    });
    expect(!missingTrans.ok && missingTrans.error.code === 'E_NOT_FOUND').toBe(true);

    const rootA = admitted.value.tasks.find((t) => t.key === 'root-a')!;
    const rootOverlap = admitted.value.tasks.find((t) => t.key === 'root-overlap')!;
    const approvalTask = admitted.value.tasks.find((t) => t.key === 'approval-gate')!;
    const condTask = admitted.value.tasks.find((t) => t.key === 'cond-target')!;

    // Wrong SYSTEM component rejected (router cannot emit T08/T01 scheduler-only transitions)
    const wrongComp = await stateMachine.transition({
      taskId: approvalTask.id,
      from: 'PLANNED',
      to: 'QUEUED',
      expectedVersion: approvalTask.version,
      reason: 'DEPENDENCIES_MET',
      actor: { kind: 'SYSTEM', component: 'router' },
    });
    expect(!wrongComp.ok && wrongComp.error.code === 'E_ILLEGAL_TRANSITION').toBe(true);

    // LeaseManager validation & conflict guards
    const badTtl = await leaseManager.claimNextReadyTask({
      workflowRunId: runId,
      workerId: newId('wrk'),
      agentId: newId('agent'),
      ttlMs: 1_000,
    });
    expect(!badTtl.ok && badTtl.error.code === 'E_VALIDATION').toBe(true);

    const missingClaim = await leaseManager.claimNextReadyTask({
      workflowRunId: runId,
      workerId: newId('wrk'),
      agentId: newId('agent'),
      specificTaskId: newId('task'),
    });
    expect(!missingClaim.ok && missingClaim.error.code === 'E_NOT_FOUND').toBe(true);

    const notQueuedClaim = await leaseManager.claimNextReadyTask({
      workflowRunId: runId,
      workerId: newId('wrk'),
      agentId: newId('agent'),
      specificTaskId: approvalTask.id,
    });
    expect(!notQueuedClaim.ok && notQueuedClaim.error.code === 'E_LEASE_CONFLICT').toBe(true);

    // Claim root-a, then test overlapping write lock rejection on root-overlap!
    const workerId = newId('wrk');
    const agentId = newId('agent');
    const claimA = await leaseManager.claimNextReadyTask({
      workflowRunId: runId,
      workerId,
      agentId,
      specificTaskId: rootA.id,
      ttlMs: 10_000,
      nowMs: 7_001_000,
    });
    if (!claimA.ok || !claimA.value) throw new Error('claimA');

    const overlapSpecific = await leaseManager.claimNextReadyTask({
      workflowRunId: runId,
      workerId: newId('wrk'),
      agentId: newId('agent'),
      specificTaskId: rootOverlap.id,
      nowMs: 7_001_100,
    });
    expect(!overlapSpecific.ok && overlapSpecific.error.code === 'E_LEASE_CONFLICT').toBe(true);

    // General claim skips root-overlap and claims root-pinned instead!
    const nextDisjoint = await leaseManager.claimNextReadyTask({
      workflowRunId: runId,
      workerId: newId('wrk'),
      agentId: newId('agent'),
      ttlMs: 10_000,
      nowMs: 7_001_200,
    });
    expect(nextDisjoint.ok && nextDisjoint.value?.task.key === 'root-pinned').toBe(true);
    if (!nextDisjoint.ok || !nextDisjoint.value) throw new Error('nextDisjoint');
    const pinnedTaskId = nextDisjoint.value.task.id;

    // Let root-pinned expire while still in ASSIGNED -> reclaim transitions ASSIGNED -> QUEUED (T10)!
    const reclaimAssigned = await leaseManager.reclaimExpiredLeases({ nowMs: 7_012_000 });
    expect(reclaimAssigned.ok).toBe(true);
    if (reclaimAssigned.ok) {
      const pinnedReclaim = reclaimAssigned.value.find(
        (r) => r.taskId === pinnedTaskId,
      );
      expect(pinnedReclaim?.fromState).toBe('ASSIGNED');
      expect(pinnedReclaim?.toState).toBe('QUEUED');
    }

    // Re-claim root-a, drive to REVIEWING, let lease expire -> LEASE_RECLAIMED while staying REVIEWING!
    const claimA2 = await leaseManager.claimNextReadyTask({
      workflowRunId: runId,
      workerId,
      agentId,
      specificTaskId: rootA.id,
      ttlMs: 10_000,
      nowMs: 7_013_000,
    });
    if (!claimA2.ok || !claimA2.value) throw new Error('claimA2');
    const startA2 = await leaseManager.startExecution({
      taskId: rootA.id,
      workerId,
      fencingToken: claimA2.value.lease.fencingToken,
      agentId,
      baseCommit: 'f'.repeat(40),
      nowMs: 7_013_500,
    });
    if (!startA2.ok) throw new Error('startA2');
    const workerActor: Actor = { kind: 'WORKER', workerId: workerId as Extract<Actor, { kind: 'WORKER' }>['workerId'] };
    const revA2 = await stateMachine.transition({
      taskId: rootA.id,
      from: 'RUNNING',
      to: 'REVIEWING',
      expectedVersion: startA2.value.task.version,
      reason: 'EXECUTION_FINISHED',
      actor: workerActor,
      fencingToken: claimA2.value.lease.fencingToken,
      nowMs: 7_014_000,
    });
    if (!revA2.ok) throw new Error('revA2');

    const reclaimReviewing = await leaseManager.reclaimExpiredLeases({ nowMs: 7_025_000 });
    expect(reclaimReviewing.ok && reclaimReviewing.value[0]?.fromState === 'REVIEWING').toBe(true);
    expect(stateMachine.getTask(rootA.id)?.state).toBe('REVIEWING');

    // SYSTEM transition REVIEWING -> VERIFYING -> COMPLETED on rootA
    const verA = await stateMachine.transition({
      taskId: rootA.id,
      from: 'REVIEWING',
      to: 'VERIFYING',
      expectedVersion: stateMachine.getTask(rootA.id)!.version,
      reason: 'REVIEW_SUBMITTED',
      actor: { kind: 'SYSTEM', component: 'verifier' },
      nowMs: 7_026_000,
    });
    if (!verA.ok) throw new Error('verA');

    // T30 rejected if verificationDecision != ACCEPT
    const badT30 = await stateMachine.transition({
      taskId: rootA.id,
      from: 'VERIFYING',
      to: 'AWAITING_APPROVAL',
      expectedVersion: verA.value.task.version,
      reason: 'SIGNOFF_REQUIRED',
      actor: { kind: 'SYSTEM', component: 'verifier' },
      verificationDecision: 'REJECT',
    });
    expect(badT30.ok).toBe(false);

    const compA = await stateMachine.transition({
      taskId: rootA.id,
      from: 'VERIFYING',
      to: 'COMPLETED',
      expectedVersion: verA.value.task.version,
      reason: 'VERIFIED_ACCEPT',
      actor: { kind: 'SYSTEM', component: 'verifier' },
      verificationDecision: 'ACCEPT',
      verificationLevel: 'INDEPENDENTLY_VERIFIED',
      nowMs: 7_027_000,
    });
    expect(compA.ok).toBe(true);

    // Propagate with evaluateCondition returning false -> condTask becomes CANCELLED, approvalTask becomes QUEUED!
    await dagEngine.propagateTerminalState(rootA.id, {
      nowMs: 7_027_100,
      evaluateCondition: () => false,
    });
    expect(stateMachine.getTask(condTask.id)?.state).toBe('CANCELLED');
    expect(stateMachine.getTask(approvalTask.id)?.state).toBe('QUEUED');

    // Drive approvalTask QUEUED -> ASSIGNED -> AWAITING_APPROVAL (T11) -> COMPLETED (T36)!
    const claimAppr = await leaseManager.claimNextReadyTask({
      workflowRunId: runId,
      workerId,
      agentId,
      specificTaskId: approvalTask.id,
      nowMs: 7_028_000,
    });
    if (!claimAppr.ok || !claimAppr.value) throw new Error('claimAppr');
    const t11 = await stateMachine.transition({
      taskId: approvalTask.id,
      from: 'ASSIGNED',
      to: 'AWAITING_APPROVAL',
      expectedVersion: claimAppr.value.task.version,
      reason: 'APPROVAL_REQUIRED',
      actor: { kind: 'SYSTEM', component: 'security' },
      nowMs: 7_028_500,
    });
    if (!t11.ok) throw new Error('t11');
    const t36Appr = await stateMachine.transition({
      taskId: approvalTask.id,
      from: 'AWAITING_APPROVAL',
      to: 'COMPLETED',
      expectedVersion: t11.value.task.version,
      reason: 'HUMAN_SIGNED_OFF',
      actor: { kind: 'HUMAN', userLabel: 'approver', channel: 'cli' },
      nowMs: 7_029_000,
    });
    expect(t36Appr.ok).toBe(true);

    // Timeout & startExecution & cancel error branches
    expect(
      (await leaseManager.startExecution({
        taskId: newId('task'),
        workerId,
        fencingToken: 1,
        agentId,
        baseCommit: '0'.repeat(40),
      })).ok,
    ).toBe(false);
    expect(
      (await leaseManager.startExecution({
        taskId: rootA.id,
        workerId,
        fencingToken: 1,
        agentId,
        baseCommit: '0'.repeat(40),
      })).ok,
    ).toBe(false);
    expect(
      (await leaseManager.handleTaskTimeout({ taskId: newId('task'), elapsedMs: 100 })).ok,
    ).toBe(false);
    expect(
      (await leaseManager.handleTaskTimeout({ taskId: rootOverlap.id, elapsedMs: 100 })).ok,
    ).toBe(false);
    expect(
      (await leaseManager.cancelTask({
        taskId: newId('task'),
        actor: { kind: 'HUMAN', userLabel: 'u', channel: 'cli' },
      })).ok,
    ).toBe(false);

    // Clean recovery mode ('CLEAN') followed by tampered hash chain rejection ('E_HASH_CHAIN_BROKEN')
    const cleanRec = await recoverWorkflowState({
      db: db!,
      projectId,
      workflowRunId: runId,
      leaseManager,
      eventStore,
      eventBus: bus,
      nowMs: 7_030_000,
    });
    expect(cleanRec.ok && cleanRec.value.mode === 'CLEAN').toBe(true);

    db!.db.exec('DROP TRIGGER trg_events_no_update;');
    db!.db.exec(`UPDATE events SET payload_json = '{"tampered":1}' WHERE seq = 1;`);
    const brokenRec = await recoverWorkflowState({
      db: db!,
      projectId,
      workflowRunId: runId,
      leaseManager,
      eventStore,
      eventBus: bus,
      nowMs: 7_031_000,
    });
    expect(!brokenRec.ok && brokenRec.error.code === 'E_HASH_CHAIN_BROKEN').toBe(true);
  });

  it('covers remaining retry/guard branches, real subprocess killer default, empty queue, and tie-breakers', async () => {
    const { spawn } = await import('node:child_process');
    const repos = createRepositories(db!);

    // Empty queue returns ok(null)
    const emptyClaim = await leaseManager.claimNextReadyTask({
      workflowRunId: runId,
      workerId: newId('wrk'),
      agentId: newId('agent'),
    });
    expect(emptyClaim.ok && emptyClaim.value === null).toBe(true);

    // Heartbeat on non-existent lease returns E_LEASE_EXPIRED
    const noLeaseHb = leaseManager.heartbeatLease({
      taskId: newId('task'),
      workerId: newId('wrk'),
      fencingToken: 1,
    });
    expect(!noLeaseHb.ok && noLeaseHb.error.code === 'E_LEASE_EXPIRED').toBe(true);

    // writeGlobsOverlap static directory prefix & **/* branches
    expect(writeGlobsOverlap('src/mod', 'src/mod/index.ts')).toBe(true);
    expect(writeGlobsOverlap('**/*', 'a.ts')).toBe(true);
    expect(writeGlobsOverlap('*.ts', 'a.ts')).toBe(true);

    // Admit graph testing tie-breakers (equal priority -> cpl -> createdSeq) and maxAttempts=1 orphan failure
    const admitted = await dagEngine.admitPlan({
      projectId,
      workflowRunId: runId,
      specs: [
        makeSpec('tie-chain-root', { priority: 50, writeGlobs: ['src/tie1.ts'], maxAttempts: 1 }),
        makeSpec('tie-chain-leaf', {
          dependsOn: ['tie-chain-root'],
          priority: 50,
          writeGlobs: ['src/tie2.ts'],
        }),
        makeSpec('tie-single-1', { priority: 50, writeGlobs: ['src/tie3.ts'], maxAttempts: 2 }),
        makeSpec('tie-single-2', { priority: 50, writeGlobs: ['src/tie4.ts'], maxAttempts: 2 }),
      ],
      nowMs: 8_000_000,
    });
    if (!admitted.ok) throw new Error('admit failed');

    const ready = dagEngine.listReadyQueue(runId, 8_000_000);
    const ordered = planDispatch({
      now: 8_000_000,
      queued: ready,
      running: [],
      caps: {
        maxConcurrentTasks: 10,
        maxPerAgent: {},
        maxPerProvider: {},
        cpuSlots: 10,
        memoryMb: 16_384,
      },
    });
    // tie-chain-root has cpl=1 > tie-single-1 (cpl=0, seq=3) > tie-single-2 (cpl=0, seq=4)
    expect(ordered.map((o) => o.key)).toEqual([
      'tie-chain-root',
      'tie-single-1',
      'tie-single-2',
    ]);

    const tMax1 = admitted.value.tasks.find((t) => t.key === 'tie-chain-root')!;
    const tLeaf = admitted.value.tasks.find((t) => t.key === 'tie-chain-leaf')!;
    const tSingle1 = admitted.value.tasks.find((t) => t.key === 'tie-single-1')!;
    const tSingle2 = admitted.value.tasks.find((t) => t.key === 'tie-single-2')!;

    // Test DEFAULT_PROCESS_KILLER on a real spawned child `node` process!
    const realLeaseManager = new LeaseManager({
      db: db!,
      stateMachine,
      dagEngine,
      eventStore,
    });

    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    const childPid = child.pid ?? null;

    const workerId = newId('wrk');
    const agentId = newId('agent');
    const cMax1 = await realLeaseManager.claimNextReadyTask({
      workflowRunId: runId,
      workerId,
      agentId,
      specificTaskId: tMax1.id,
      ttlMs: 5_000,
      nowMs: 8_001_000,
    });
    if (!cMax1.ok || !cMax1.value) throw new Error('cMax1');

    await realLeaseManager.startExecution({
      taskId: tMax1.id,
      workerId,
      fencingToken: cMax1.value.lease.fencingToken,
      agentId,
      baseCommit: '1'.repeat(40),
      agentPid: childPid,
      nowMs: 8_001_500,
    });

    // T16 rejected when attempt (1) >= maxAttempts (1)
    const badT16 = await stateMachine.transition({
      taskId: tMax1.id,
      from: 'RUNNING',
      to: 'RETRYING',
      expectedVersion: stateMachine.getTask(tMax1.id)!.version,
      reason: 'PROCESS_CRASHED',
      actor: { kind: 'SYSTEM', component: 'recovery' },
      error: createNexaError('E_PROCESS_CRASHED', 'boom'),
    });
    expect(badT16.ok).toBe(false);

    // Expire lease on maxAttempts=1 RUNNING task -> DEFAULT_PROCESS_KILLER kills real childPid, transitions RUNNING -> FAILED, and blocks tLeaf!
    const recMax1 = await realLeaseManager.reclaimExpiredLeases({ nowMs: 8_010_000 });
    expect(recMax1.ok).toBe(true);
    if (recMax1.ok) {
      expect(recMax1.value[0]?.toState).toBe('FAILED');
    }
    expect(stateMachine.getTask(tLeaf.id)?.state).toBe('BLOCKED');

    // Test T23 before retry_not_before, T24 before exhaustion, T24 at exhaustion, and Worker without lease
    const cS1 = await leaseManager.claimNextReadyTask({
      workflowRunId: runId,
      workerId,
      agentId,
      specificTaskId: tSingle1.id,
      nowMs: 8_011_000,
    });
    if (!cS1.ok || !cS1.value) throw new Error('cS1');

    // Delete lease directly to test WORKER missing-lease guard in StateMachine
    repos.leases.deleteLeaseByTaskId(tSingle1.id);
    const missingLeaseMove = await stateMachine.transition({
      taskId: tSingle1.id,
      from: 'ASSIGNED',
      to: 'RUNNING',
      expectedVersion: cS1.value.task.version,
      reason: 'SESSION_STARTED',
      actor: { kind: 'WORKER', workerId: workerId as Extract<Actor, { kind: 'WORKER' }>['workerId'] },
      fencingToken: cS1.value.lease.fencingToken,
    });
    expect(!missingLeaseMove.ok && missingLeaseMove.error.code === 'E_LEASE_EXPIRED').toBe(true);

    // Move ASSIGNED -> RETRYING (T12) via SYSTEM
    const t12 = await stateMachine.transition({
      taskId: tSingle1.id,
      from: 'ASSIGNED',
      to: 'RETRYING',
      expectedVersion: cS1.value.task.version,
      reason: 'SESSION_START_FAILED',
      actor: { kind: 'SYSTEM', component: 'scheduler' },
      error: createNexaError('E_ADAPTER_UNAVAILABLE', 'temp'),
      retryBackoffOverrideMs: 50_000,
      nowMs: 8_012_000,
    });
    expect(t12.ok).toBe(true);
    if (!t12.ok) return;

    // Early T23 before backoff -> E_ILLEGAL_TRANSITION
    const earlyT23 = await stateMachine.transition({
      taskId: tSingle1.id,
      from: 'RETRYING',
      to: 'QUEUED',
      expectedVersion: t12.value.task.version,
      reason: 'BACKOFF_ELAPSED',
      actor: { kind: 'SYSTEM', component: 'scheduler' },
      nowMs: 8_013_000,
    });
    expect(earlyT23.ok).toBe(false);

    // Early T24 when attempt (1) < maxAttempts (2) -> E_ILLEGAL_TRANSITION
    const earlyT24 = await stateMachine.transition({
      taskId: tSingle1.id,
      from: 'RETRYING',
      to: 'FAILED',
      expectedVersion: t12.value.task.version,
      reason: 'ATTEMPTS_EXHAUSTED',
      actor: { kind: 'SYSTEM', component: 'scheduler' },
    });
    expect(earlyT24.ok).toBe(false);

    // Force attempt=2 in DB to test promoteDueRetries T24 branch cleanly
    db!.db.prepare('UPDATE tasks SET attempt = 2 WHERE id = ?').run(tSingle1.id);
    const promotedExhausted = await leaseManager.promoteDueRetries(runId, 8_100_000);
    expect(promotedExhausted.ok && promotedExhausted.value[0]?.state === 'FAILED').toBe(true);

    // Cancel QUEUED task with cascade: false
    const cancelNoCascade = await leaseManager.cancelTask({
      taskId: tSingle2.id,
      actor: { kind: 'HUMAN', userLabel: 'dev', channel: 'cli' },
      cascade: false,
      nowMs: 8_101_000,
    });
    expect(cancelNoCascade.ok && cancelNoCascade.value.finalState === 'CANCELLED').toBe(true);

    // Deadlock detector with <2 blocked tasks & acyclic wait edges
    const noDeadlock = await dagEngine.detectAndResolveDeadlock(runId, []);
    expect(noDeadlock.ok && !noDeadlock.value.detected).toBe(true);

    // Test diamond join (2 upstream deps: first finishes -> stays PLANNED; second finishes -> QUEUED),
    // conditional-true edge, planDispatch per-agent cap + RAM skip + pinned admit, and equal-priority deadlock tie-break!
    const run2 = repos.runs.createRun({
      id: newId('wfr'),
      projectId,
      goal: 'Diamond & caps',
      baseBranch: 'main',
      baseCommitSha: '2'.repeat(40),
      integrationBranch: 'nexaforge/int2',
    });
    const pinnedAgent = newId('agent');
    const adm2 = await dagEngine.admitPlan({
      projectId,
      workflowRunId: run2.id,
      specs: [
        {
          ...makeSpec('d-left', { priority: 80, writeGlobs: ['src/left.ts'] }),
          routing: { policy: 'BALANCED', pinnedAgentId: pinnedAgent, excludedAgentIds: [] },
        },
        {
          ...makeSpec('d-right', { priority: 80, writeGlobs: ['src/right.ts'] }),
          routing: { policy: 'BALANCED', pinnedAgentId: pinnedAgent, excludedAgentIds: [] },
        },
        {
          ...makeSpec('d-heavy', { priority: 75, writeGlobs: ['src/heavy.ts'] }),
          resources: { cpuSlots: 8, memoryMb: 512 },
        },
        makeSpec('d-join', {
          dependsOn: ['d-left', 'd-right'],
          priority: 50,
          writeGlobs: ['src/join.ts'],
        }),
      ],
      conditionalEdges: [
        {
          fromKey: 'd-left',
          toKey: 'd-join',
          condition: { on: 'UPSTREAM_COMPLETED' },
        },
      ],
      nowMs: 9_000_000,
    });
    expect(adm2.ok).toBe(true);
    if (!adm2.ok) return;

    // With maxConcurrentTasks=5, cpuSlots=4, maxPerAgent[pinnedAgent]=1:
    // d-left is chosen (pinnedAgent count becomes 1), d-right skipped (maxPerAgent=1), d-heavy skipped (cpuSlots 8 > 4)
    const plan2 = dagEngine.computeDispatchPlan(
      run2.id,
      [],
      {
        maxConcurrentTasks: 5,
        maxPerAgent: { [pinnedAgent]: 1 },
        maxPerProvider: {},
        cpuSlots: 4,
        memoryMb: 4096,
      },
      9_000_000,
    );
    expect(plan2.map((p) => p.key)).toEqual(['d-left']);

    // Complete d-left -> d-join still waits on d-right (stays PLANNED), evaluateCondition returns true
    const dLeft = adm2.value.tasks.find((t) => t.key === 'd-left')!;
    const dRight = adm2.value.tasks.find((t) => t.key === 'd-right')!;
    const dHeavy = adm2.value.tasks.find((t) => t.key === 'd-heavy')!;
    const dJoin = adm2.value.tasks.find((t) => t.key === 'd-join')!;

    for (const [idx, node] of [dLeft, dRight].entries()) {
      const baseT = 9_010_000 + idx * 10_000;
      const cl = await leaseManager.claimNextReadyTask({
        workflowRunId: run2.id,
        workerId,
        agentId,
        specificTaskId: node.id,
        nowMs: baseT,
      });
      if (!cl.ok || !cl.value) throw new Error('cl');
      const st = await leaseManager.startExecution({
        taskId: node.id,
        workerId,
        fencingToken: cl.value.lease.fencingToken,
        agentId,
        baseCommit: '2'.repeat(40),
        nowMs: baseT + 100,
      });
      if (!st.ok) throw new Error('st');
      const wk: Actor = { kind: 'WORKER', workerId: workerId as Extract<Actor, { kind: 'WORKER' }>['workerId'] };
      const rv = await stateMachine.transition({
        taskId: node.id,
        from: 'RUNNING',
        to: 'REVIEWING',
        expectedVersion: st.value.task.version,
        reason: 'EXECUTION_FINISHED',
        actor: wk,
        fencingToken: cl.value.lease.fencingToken,
        nowMs: baseT + 200,
      });
      if (!rv.ok) throw new Error('rv');
      const vf = await stateMachine.transition({
        taskId: node.id,
        from: 'REVIEWING',
        to: 'VERIFYING',
        expectedVersion: rv.value.task.version,
        reason: 'REVIEW_SUBMITTED',
        actor: wk,
        fencingToken: cl.value.lease.fencingToken,
        nowMs: baseT + 300,
      });
      if (!vf.ok) throw new Error('vf');
      await stateMachine.transition({
        taskId: node.id,
        from: 'VERIFYING',
        to: 'COMPLETED',
        expectedVersion: vf.value.task.version,
        reason: 'VERIFIED_ACCEPT',
        actor: { kind: 'SYSTEM', component: 'verifier' },
        verificationDecision: 'ACCEPT',
        verificationLevel: 'INDEPENDENTLY_VERIFIED',
        nowMs: baseT + 400,
      });
      await dagEngine.propagateTerminalState(node.id, {
        nowMs: baseT + 500,
        evaluateCondition: () => true,
      });
      if (idx === 0) {
        expect(stateMachine.getTask(dJoin.id)?.state).toBe('PLANNED');
      } else {
        expect(stateMachine.getTask(dJoin.id)?.state).toBe('QUEUED');
      }
    }

    // Equal-priority deadlock victim tie-break (newest createdSeq chosen) + acyclic wait-for check
    await stateMachine.transition({
      taskId: dHeavy.id,
      from: 'QUEUED',
      to: 'BLOCKED',
      expectedVersion: stateMachine.getTask(dHeavy.id)!.version,
      reason: 'BUDGET_PAUSED',
      actor: { kind: 'SYSTEM', component: 'budget' },
    });
    // Lower dHeavy effective_priority to 50 so dHeavy and dJoin tie on priority!
    db!.db.prepare('UPDATE tasks SET effective_priority = 50 WHERE id = ?').run(dHeavy.id);
    await stateMachine.transition({
      taskId: dJoin.id,
      from: 'QUEUED',
      to: 'BLOCKED',
      expectedVersion: stateMachine.getTask(dJoin.id)!.version,
      reason: 'BUDGET_PAUSED',
      actor: { kind: 'SYSTEM', component: 'budget' },
    });

    // Acyclic wait edge -> detected: false
    const acyclicWait = await dagEngine.detectAndResolveDeadlock(run2.id, [
      { waiterTaskId: dJoin.id, holderTaskId: dHeavy.id },
    ]);
    expect(acyclicWait.ok && !acyclicWait.value.detected).toBe(true);

    // Cyclic wait edge with equal priority -> victim is newest createdSeq (dJoin)
    const cyclicTie = await dagEngine.detectAndResolveDeadlock(run2.id, [
      { waiterTaskId: dJoin.id, holderTaskId: dHeavy.id },
      { waiterTaskId: dHeavy.id, holderTaskId: dJoin.id },
    ]);
    expect(cyclicTie.ok && cyclicTie.value.victimTaskId === dJoin.id).toBe(true);

    // Additional LeaseManager & StateMachine branches:
    // 1. UNBLOCK dHeavy (T20 BLOCKED -> QUEUED), set retry_not_before in future, test specificTaskId backoff guard
    const unblocked = await stateMachine.transition({
      taskId: dHeavy.id,
      from: 'BLOCKED',
      to: 'QUEUED',
      expectedVersion: stateMachine.getTask(dHeavy.id)!.version,
      reason: 'BLOCKER_CLEARED',
      actor: { kind: 'SYSTEM', component: 'scheduler' },
      nowMs: 9_100_000,
    });
    expect(unblocked.ok).toBe(true);

    // planDispatch skips candidate overlapping an already-running writeGlob & respects maxConcurrentTasks=1
    const overlapWithRunning = planDispatch({
      now: 9_100_000,
      queued: [stateMachine.getTask(dHeavy.id)!],
      running: [
        {
          taskId: newId('task'),
          agentId: pinnedAgent,
          provider: 'local',
          cpuSlots: 1,
          memoryMb: 128,
          writeGlobs: ['src/heavy.ts'],
        },
      ],
      caps: {
        maxConcurrentTasks: 4,
        maxPerAgent: {},
        maxPerProvider: {},
        cpuSlots: 16,
        memoryMb: 16_384,
      },
    });
    expect(overlapWithRunning).toEqual([]);

    const capOne = planDispatch({
      now: 9_100_000,
      queued: [stateMachine.getTask(dHeavy.id)!],
      running: [
        {
          taskId: newId('task'),
          agentId: pinnedAgent,
          provider: 'local',
          cpuSlots: 1,
          memoryMb: 128,
          writeGlobs: ['src/unrelated.ts'],
        },
      ],
      caps: {
        maxConcurrentTasks: 1,
        maxPerAgent: {},
        maxPerProvider: {},
        cpuSlots: 16,
        memoryMb: 16_384,
      },
    });
    expect(capOne).toEqual([]);

    // 2. Claim dHeavy, startExecution (attempt 1), simulate T10 / re-assign at attempt 1, and prove duplicate idempotency_key is rejected with E_VERSION_CONFLICT!
    const ch1 = await leaseManager.claimNextReadyTask({
      workflowRunId: run2.id,
      workerId,
      agentId,
      specificTaskId: dHeavy.id,
      nowMs: 9_101_000,
    });
    if (!ch1.ok || !ch1.value) throw new Error('ch1');
    const sh1 = await leaseManager.startExecution({
      taskId: dHeavy.id,
      workerId,
      fencingToken: ch1.value.lease.fencingToken,
      agentId,
      baseCommit: '9'.repeat(40),
      agentPid: null,
      nowMs: 9_102_000,
    });
    expect(sh1.ok).toBe(true);

    // Timeout with agentPid === null (exercises no-PID timeout branch)
    const toNoPid = await leaseManager.handleTaskTimeout({
      taskId: dHeavy.id,
      elapsedMs: 15_000,
      nowMs: 9_120_000,
    });
    expect(toNoPid.ok && toNoPid.value.task.state === 'RETRYING').toBe(true);

    // Force state back to ASSIGNED at attempt 1 to verify DB-backed duplicate idempotency_key guard when not RUNNING
    db!.db.prepare(`UPDATE tasks SET state = 'ASSIGNED' WHERE id = ?`).run(dHeavy.id);
    const dupNonRunning = await leaseManager.startExecution({
      taskId: dHeavy.id,
      workerId,
      fencingToken: ch1.value.lease.fencingToken,
      agentId,
      baseCommit: '9'.repeat(40),
      nowMs: 9_121_000,
    });
    expect(!dupNonRunning.ok && dupNonRunning.error.code === 'E_VERSION_CONFLICT').toBe(true);

    // Put QUEUED with future retry_not_before and verify specificTaskId backoff rejection
    db!.db
      .prepare(`UPDATE tasks SET state = 'QUEUED', retry_not_before = ? WHERE id = ?`)
      .run(9_999_999, dHeavy.id);
    const earlyClaim = await leaseManager.claimNextReadyTask({
      workflowRunId: run2.id,
      workerId,
      agentId,
      specificTaskId: dHeavy.id,
      nowMs: 9_122_000,
    });
    expect(!earlyClaim.ok && earlyClaim.error.code === 'E_ILLEGAL_TRANSITION').toBe(true);

    // T36 rejected on CODE_CHANGE task if verificationDecision === 'REJECT'
    db!.db.prepare(`UPDATE tasks SET state = 'AWAITING_APPROVAL' WHERE id = ?`).run(dHeavy.id);
    const badT36 = await stateMachine.transition({
      taskId: dHeavy.id,
      from: 'AWAITING_APPROVAL',
      to: 'COMPLETED',
      expectedVersion: stateMachine.getTask(dHeavy.id)!.version,
      reason: 'HUMAN_SIGNED_OFF',
      actor: { kind: 'HUMAN', userLabel: 'lead', channel: 'cli' },
      verificationDecision: 'REJECT',
    });
    expect(!badT36.ok && badT36.error.code === 'E_ILLEGAL_TRANSITION').toBe(true);

    // 3. Test heartbeatLease mismatches while lease row IS still active in SQLite (wrong worker, wrong fencingToken, expired timestamp)
    const run3 = repos.runs.createRun({
      id: newId('wfr'),
      projectId,
      goal: 'Heartbeat & cancel-worker',
      baseBranch: 'main',
      baseCommitSha: '3'.repeat(40),
      integrationBranch: 'nexaforge/int3',
    });
    const adm3 = await dagEngine.admitPlan({
      projectId,
      workflowRunId: run3.id,
      specs: [
        makeSpec('hb-task', { writeGlobs: ['src/hb.ts'] }),
        makeSpec('hb-queued', { writeGlobs: ['src/hbq.ts'] }),
      ],
      nowMs: 9_200_000,
    });
    if (!adm3.ok) throw new Error('adm3');
    const hbTask = adm3.value.tasks.find((t) => t.key === 'hb-task')!;
    const hbQueued = adm3.value.tasks.find((t) => t.key === 'hb-queued')!;

    const hbClaim = await leaseManager.claimNextReadyTask({
      workflowRunId: run3.id,
      workerId,
      agentId,
      specificTaskId: hbTask.id,
      ttlMs: 10_000,
      nowMs: 9_201_000,
    });
    if (!hbClaim.ok || !hbClaim.value) throw new Error('hbClaim');

    expect(
      leaseManager.heartbeatLease({
        taskId: hbTask.id,
        workerId: newId('wrk'),
        fencingToken: hbClaim.value.lease.fencingToken,
        nowMs: 9_202_000,
      }).ok,
    ).toBe(false);
    expect(
      leaseManager.heartbeatLease({
        taskId: hbTask.id,
        workerId,
        fencingToken: 999,
        nowMs: 9_202_000,
      }).ok,
    ).toBe(false);
    expect(
      leaseManager.heartbeatLease({
        taskId: hbTask.id,
        workerId,
        fencingToken: hbClaim.value.lease.fencingToken,
        nowMs: 9_220_000,
      }).ok,
    ).toBe(false);

    // Cancel by WORKER actor maps cleanly to SYSTEM(scheduler) cancel actor
    const workerCancel = await leaseManager.cancelTask({
      taskId: hbQueued.id,
      actor: { kind: 'WORKER', workerId: workerId as Extract<Actor, { kind: 'WORKER' }>['workerId'] },
      nowMs: 9_221_000,
    });
    expect(workerCancel.ok && workerCancel.value.finalState === 'CANCELLED').toBe(true);

    // 4. Standalone scheduler components without optional eventStore / eventBus + BLOCKED -> QUEUED propagation
    const standaloneSm = new TaskStateMachine({ db: db! });
    const standaloneDag = new DagEngine({ db: db!, stateMachine: standaloneSm });
    const standaloneLm = new LeaseManager({
      db: db!,
      stateMachine: standaloneSm,
      dagEngine: standaloneDag,
    });

    const run4 = repos.runs.createRun({
      id: newId('wfr'),
      projectId,
      goal: 'Standalone no-bus run',
      baseBranch: 'main',
      baseCommitSha: '4'.repeat(40),
      integrationBranch: 'nexaforge/int4',
    });
    const adm4 = await standaloneDag.admitPlan({
      projectId,
      workflowRunId: run4.id,
      specs: [
        makeSpec('s4-up', { writeGlobs: ['src/s4u.ts'] }),
        makeSpec('s4-down', { dependsOn: ['s4-up'], writeGlobs: ['src/s4d.ts'] }),
      ],
    });
    expect(adm4.ok).toBe(true);
    if (!adm4.ok) return;
    const s4Up = adm4.value.tasks.find((t) => t.key === 's4-up')!;
    const s4Down = adm4.value.tasks.find((t) => t.key === 's4-down')!;

    // Put s4Down into BLOCKED, then complete s4Up and verify propagateTerminalState unblocks BLOCKED -> QUEUED!
    await standaloneSm.transition({
      taskId: s4Down.id,
      from: 'PLANNED',
      to: 'BLOCKED',
      expectedVersion: s4Down.version,
      reason: 'UPSTREAM_FAILED',
      actor: { kind: 'SYSTEM', component: 'scheduler' },
    });

    const cl4 = await standaloneLm.claimNextReadyTask({
      workflowRunId: run4.id,
      workerId,
      agentId,
      specificTaskId: s4Up.id,
    });
    if (!cl4.ok || !cl4.value) throw new Error('cl4');
    const st4 = await standaloneLm.startExecution({
      taskId: s4Up.id,
      workerId,
      fencingToken: cl4.value.lease.fencingToken,
      agentId,
      baseCommit: '4'.repeat(40),
    });
    if (!st4.ok) throw new Error('st4');
    const wk4: Actor = { kind: 'WORKER', workerId: workerId as Extract<Actor, { kind: 'WORKER' }>['workerId'] };
    const rv4 = await standaloneSm.transition({
      taskId: s4Up.id,
      from: 'RUNNING',
      to: 'REVIEWING',
      expectedVersion: st4.value.task.version,
      reason: 'EXECUTION_FINISHED',
      actor: wk4,
      fencingToken: cl4.value.lease.fencingToken,
    });
    if (!rv4.ok) throw new Error('rv4');
    const vf4 = await standaloneSm.transition({
      taskId: s4Up.id,
      from: 'REVIEWING',
      to: 'VERIFYING',
      expectedVersion: rv4.value.task.version,
      reason: 'REVIEW_SUBMITTED',
      actor: wk4,
      fencingToken: cl4.value.lease.fencingToken,
    });
    if (!vf4.ok) throw new Error('vf4');
    await standaloneSm.transition({
      taskId: s4Up.id,
      from: 'VERIFYING',
      to: 'COMPLETED',
      expectedVersion: vf4.value.task.version,
      reason: 'VERIFIED_ACCEPT',
      actor: { kind: 'SYSTEM', component: 'verifier' },
      verificationDecision: 'ACCEPT',
      verificationLevel: 'INDEPENDENTLY_VERIFIED',
    });
    await standaloneDag.propagateTerminalState(s4Up.id);
    expect(standaloneSm.getTask(s4Down.id)?.state).toBe('QUEUED');

    const ckpt4 = await writeRunCheckpoint({
      db: db!,
      projectId,
      workflowRunId: run4.id,
    });
    expect(ckpt4.kind).toBe('PERIODIC');

    const rec4 = await recoverWorkflowState({
      db: db!,
      projectId,
      workflowRunId: run4.id,
      leaseManager: standaloneLm,
    });
    expect(rec4.ok && rec4.value.mode === 'CLEAN').toBe(true);
    await standaloneLm.cancelTask({
      taskId: s4Down.id,
      actor: { kind: 'HUMAN', userLabel: 'h', channel: 'cli' },
    });
  });
});
