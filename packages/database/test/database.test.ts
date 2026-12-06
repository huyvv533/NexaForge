// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newId, type TaskSpec } from '@nexaforge/contracts';
import {
  BUILTIN_MIGRATIONS,
  EventStore,
  GENESIS_PREV_HASH,
  canonicalJsonStringify,
  closeDatabase,
  createRepositories,
  openDatabase,
  runMigrations,
  withImmediateTransaction,
  type NexaDatabase,
} from '../src/index.js';

function sampleTaskSpec(key: string): TaskSpec {
  return {
    title: `Task ${key}`,
    goal: `Implement ${key}`,
    kind: 'CODE_CHANGE',
    priority: 60,
    riskTier: 'MEDIUM',
    category: 'BUG_FIX',
    dependsOn: [],
    key,
    ownership: {
      write: [`src/${key}.ts`],
      read: ['**'],
    },
    acceptanceCriteria: [
      {
        id: 'AC-1',
        type: 'FILE_EXISTS',
        description: 'Output file exists',
        path: `src/${key}.ts`,
      },
    ],
    verification: {
      commands: [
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
      maxAttempts: 3,
    },
    timeoutMs: 60_000,
    resources: {
      cpuSlots: 1,
      memoryMb: 512,
    },
    onUpstreamCancel: 'CANCEL',
    onBlocked: 'WAIT',
  };
}

describe('@nexaforge/database', () => {
  let tempDir = '';
  let dbHandle: NexaDatabase | null = null;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-db-test-'));
  });

  afterEach(() => {
    if (dbHandle && dbHandle.isOpen()) {
      closeDatabase(dbHandle);
    }
    dbHandle = null;
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('opens file-backed WAL SQLite DB, runs migrations idempotently, supports FTS5, and cleans up handles on Windows', () => {
    const dbPath = path.join(tempDir, 'state', 'nexaforge.db');
    dbHandle = openDatabase(dbPath);

    expect(dbHandle.isOpen()).toBe(true);
    expect(dbHandle.closed).toBe(false);
    expect(fs.existsSync(dbPath)).toBe(true);

    const integrity = dbHandle.integrityCheck();
    expect(integrity.ok).toBe(true);

    // Re-running migrations is idempotent
    const applied = runMigrations(dbHandle);
    expect(applied).toHaveLength(1);
    expect(applied[0]?.name).toBe('0001_initial');

    // Tampered migration checksum is rejected
    expect(() =>
      runMigrations(dbHandle!, [
        {
          version: 1,
          name: '0001_initial',
          sql: `${BUILTIN_MIGRATIONS[0]?.sql ?? ''}\n-- tampered`,
        },
      ]),
    ).toThrow(/E_CHECKSUM_MISMATCH/);

    // Verify FTS5 virtual table works on host Node 24 node:sqlite
    const repos = createRepositories(dbHandle);
    const proj = repos.projects.upsertProject({
      id: newId('proj'),
      name: 'demo',
      rootRealpath: tempDir,
      defaultBranch: 'main',
    });

    const memId = newId('mem');
    dbHandle.withImmediateTransaction((raw) => {
      const info = raw
        .prepare(
          `INSERT INTO memory_entries (
            id, project_id, category, scope, workflow_run_id, task_id, key, version,
            supersedes_version, title, body, summary_compressed, tags_text, source_refs_json,
            trust, token_estimate, content_sha256, created_by_json, created_at, deleted_at
          ) VALUES (?, ?, 'BUG_ROOT_CAUSE', 'PROJECT', NULL, NULL, 'cart-rounding', 1, NULL,
            'Cart discount rounding bug', 'Integer cents rounding fix prevents 1 cent drift',
            'Use Math.round on integer cents', 'pricing cents rounding', '[]', 'CONTROL_PLANE',
            24, ?, '{"kind":"SYSTEM","component":"scheduler"}', ?, NULL)`,
        )
        .run(memId, proj.id, 'a'.repeat(64), Date.now());
      raw
        .prepare(
          `INSERT INTO memory_fts(rowid, title, body, summary_compressed, tags_text)
           VALUES (?, 'Cart discount rounding bug', 'Integer cents rounding fix prevents 1 cent drift', 'Use Math.round on integer cents', 'pricing cents rounding')`,
        )
        .run(info.lastInsertRowid);
    });

    const ftsHits = dbHandle.db
      .prepare(`SELECT title FROM memory_fts WHERE memory_fts MATCH 'rounding'`)
      .all() as Array<{ title: string }>;
    expect(ftsHits).toHaveLength(1);
    expect(ftsHits[0]?.title).toContain('rounding');

    dbHandle.checkpointWal('TRUNCATE');
    closeDatabase(dbHandle);
    expect(dbHandle.closed).toBe(true);
  });

  it('supports nested savepoints inside withImmediateTransaction and rolls back cleanly', () => {
    dbHandle = openDatabase(':memory:');
    const repos = createRepositories(dbHandle);
    const projId = newId('proj');

    withImmediateTransaction(dbHandle, () => {
      repos.projects.upsertProject({
        id: projId,
        name: 'outer',
        rootRealpath: '/repo/outer',
        defaultBranch: 'main',
      });

      expect(() =>
        withImmediateTransaction(dbHandle!, () => {
          repos.projects.upsertProject({
            id: newId('proj'),
            name: 'inner-rolled-back',
            rootRealpath: '/repo/inner',
            defaultBranch: 'main',
          });
          throw new Error('abort inner savepoint');
        }),
      ).toThrow('abort inner savepoint');
    });

    expect(repos.projects.getProjectById(projId)?.name).toBe('outer');
    expect(repos.projects.getProjectByRoot('/repo/inner')).toBeNull();
    expect(repos.projects.listProjects()).toHaveLength(1);
  });

  it('enforces append-only triggers, redacts secrets on EventStore.appendEvent, and detects tampering via verifyEventChain', () => {
    const dbPath = path.join(tempDir, 'events.db');
    dbHandle = openDatabase({ dbPath });
    const repos = createRepositories(dbHandle);
    const store = new EventStore(dbHandle);

    expect(store.getHead()).toEqual({ seq: 0, hash: GENESIS_PREV_HASH });
    expect(store.verifyEventChain().valid).toBe(true);

    const proj = repos.projects.upsertProject({
      id: newId('proj'),
      name: 'tamper-test',
      rootRealpath: tempDir,
      defaultBranch: 'main',
    });
    const run = repos.runs.createRun({
      id: newId('wfr'),
      projectId: proj.id,
      goal: 'Test hash chain',
      baseBranch: 'main',
      baseCommitSha: '1'.repeat(40),
      integrationBranch: 'nexaforge/int',
    });

    const fakeSecret = `ghp_${'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2'}`;
    const e1 = store.appendEvent({
      type: 'RUN_CREATED',
      projectId: proj.id,
      workflowRunId: run.id,
      actor: { kind: 'SYSTEM', component: 'scheduler' },
      payload: { note: `token=${fakeSecret}` },
    });
    const e2 = store.appendEvent({
      type: 'GOAL_ANALYZED',
      projectId: proj.id,
      workflowRunId: run.id,
      actor: { kind: 'SYSTEM', component: 'scheduler' },
      payload: { step: 2, nested: ['ok', { count: 2 }] },
    });
    const e3 = store.appendEvent({
      type: 'PLAN_ADMITTED',
      projectId: proj.id,
      workflowRunId: run.id,
      actor: { kind: 'SYSTEM', component: 'scheduler' },
      payload: { taskCount: 3 },
    });

    expect(e1.seq).toBe(1);
    expect(e1.prevHash).toBe(GENESIS_PREV_HASH);
    expect(JSON.stringify(e1.payload)).not.toContain(fakeSecret);
    expect(e2.prevHash).toBe(e1.hash);
    expect(e3.prevHash).toBe(e2.hash);

    expect(
      store.listEvents({
        projectId: proj.id,
        workflowRunId: run.id,
        sinceSeq: 1,
        types: ['GOAL_ANALYZED', 'PLAN_ADMITTED'],
        limit: 5,
      }),
    ).toHaveLength(2);

    const cleanVerify = store.verifyEventChain();
    expect(cleanVerify.valid).toBe(true);
    expect(cleanVerify.totalEvents).toBe(3);
    expect(cleanVerify.headSeq).toBe(3);
    expect(cleanVerify.errorCode).toBeNull();

    // Direct UPDATE and DELETE are blocked by SQLite triggers!
    expect(() =>
      dbHandle!.db.exec(`UPDATE events SET payload_json = '{"step":999}' WHERE seq = 2`),
    ).toThrow(/append-only/);
    expect(() => dbHandle!.db.exec('DELETE FROM events WHERE seq = 2')).toThrow(/append-only/);

    // Simulate offline attacker dropping the trigger and mutating event #2
    dbHandle.db.exec('DROP TRIGGER trg_events_no_update;');
    dbHandle.db.exec(`UPDATE events SET payload_json = '{"step":999}' WHERE seq = 2;`);

    const tamperedVerify = store.verifyEventChain();
    expect(tamperedVerify.valid).toBe(false);
    expect(tamperedVerify.brokenAtSeq).toBe(2);
    expect(tamperedVerify.breakIndex).toBe(1);
    expect(tamperedVerify.errorCode).toBe('E_HASH_CHAIN_BROKEN');
  });

  it('exercises full CRUD across tasks, edges, leases, attempts, checkpoints, locks, and worktrees', () => {
    dbHandle = openDatabase(':memory:');
    const repos = createRepositories(dbHandle);

    const proj = repos.projects.upsertProject({
      id: newId('proj'),
      name: 'repo-crud',
      rootRealpath: '/workspace/repo-crud',
      defaultBranch: 'main',
    });
    // Upsert update branch
    const updatedProj = repos.projects.upsertProject({
      id: proj.id,
      name: 'repo-crud-v2',
      rootRealpath: '/workspace/repo-crud',
      defaultBranch: 'develop',
    });
    expect(updatedProj.defaultBranch).toBe('develop');

    const agentId = newId('agent');
    repos.agents.upsertAgentProfile({
      id: agentId,
      displayName: 'Mock Author',
      adapterId: 'mock',
      provider: 'local',
      roles: ['AUTHOR'],
    });
    repos.agents.upsertAgentProfile({
      id: agentId,
      displayName: 'Mock Author Updated',
      adapterId: 'mock',
      provider: 'local',
      roles: ['AUTHOR', 'REVIEWER'],
    });

    const run = repos.runs.createRun({
      id: newId('wfr'),
      projectId: proj.id,
      goal: 'CRUD validation',
      baseBranch: 'develop',
      baseCommitSha: 'a'.repeat(40),
      integrationBranch: 'nexaforge/int',
    });
    expect(repos.runs.listRuns(proj.id)).toHaveLength(1);

    const t1 = repos.tasks.createTask({
      id: newId('task'),
      projectId: proj.id,
      workflowRunId: run.id,
      key: 'step-1',
      spec: sampleTaskSpec('step-1'),
      state: 'QUEUED',
      criticalPathLen: 1,
      createdSeq: 1,
    });
    const t2 = repos.tasks.createTask({
      id: newId('task'),
      projectId: proj.id,
      workflowRunId: run.id,
      key: 'step-2',
      spec: sampleTaskSpec('step-2'),
      state: 'PLANNED',
      criticalPathLen: 0,
      createdSeq: 2,
    });

    expect(repos.tasks.getTaskByKey(run.id, 'step-1')?.id).toBe(t1.id);
    repos.tasks.setCriticalPathLength(t1.id, 3);
    expect(repos.tasks.incrementEffectivePriority(t1.id, 5)).toBe(65);
    expect(repos.tasks.listReadyQueuedTasks(run.id)).toHaveLength(1);

    repos.dagEdges.insertEdge({
      workflowRunId: run.id as typeof t1.workflowRunId,
      fromTaskId: t1.id,
      toTaskId: t2.id,
      kind: 'HARD',
    });
    expect(repos.dagEdges.listEdgesByRun(run.id)).toHaveLength(1);
    expect(repos.dagEdges.listDependencies(t2.id)).toEqual([t1.id]);
    expect(repos.dagEdges.listDependents(t1.id)).toHaveLength(1);

    const att = repos.attempts.createAttempt({
      id: newId('att'),
      taskId: t1.id,
      attempt: 1,
      idempotencyKey: 'b'.repeat(64),
      agentId,
      baseCommit: 'a'.repeat(40),
      agentPid: 4242,
      agentPidStartedAt: new Date().toISOString(),
    });
    expect(repos.attempts.getAttemptByIdempotencyKey('b'.repeat(64))?.id).toBe(att.id);
    expect(repos.attempts.getAttemptByNumber(t1.id, 1)?.id).toBe(att.id);
    repos.attempts.updateAttemptOutcome(att.id, {
      outcome: 'EXITED',
      exitCode: 0,
      checkpointCommit: 'c'.repeat(40),
    });
    expect(repos.attempts.listAttemptsByTask(t1.id)[0]?.outcome).toBe('EXITED');

    const wt = repos.worktrees.createWorktreeRecord({
      id: newId('wt'),
      projectId: proj.id,
      workflowRunId: run.id,
      taskId: t1.id,
      attemptId: att.id,
      path: '/tmp/wt-1',
      branchName: `nexaforge/${run.id}/step-1/att-1`,
      baseBranch: 'develop',
      baseCommitSha: 'a'.repeat(40),
    });
    repos.worktrees.updateWorktreeRecord(wt.id, {
      state: 'LANDED',
      headCommitSha: 'c'.repeat(40),
      landedCommitSha: 'd'.repeat(40),
    });
    expect(repos.worktrees.listWorktreesByRun(run.id)[0]?.state).toBe('LANDED');
    expect(repos.worktrees.listWorktreesByTask(t1.id)).toHaveLength(1);

    const leaseId = newId('lease');
    const locks = repos.ownershipLocks.acquireLocks({
      workflowRunId: run.id,
      taskId: t1.id,
      leaseId,
      writeGlobs: ['src/step-1.ts'],
      readGlobs: ['**'],
    });
    expect(locks).toHaveLength(2);
    expect(repos.ownershipLocks.listActiveLocksByRun(run.id)).toHaveLength(2);
    expect(repos.ownershipLocks.releaseLocksByLease(leaseId)).toBe(2);

    const ckpt = repos.checkpoints.createCheckpoint({
      id: newId('ckpt'),
      projectId: proj.id,
      workflowRunId: run.id,
      kind: 'RUN_BOUNDARY',
      lastEventSeq: 0,
      lastEventHash: GENESIS_PREV_HASH,
      tasks: [{ id: t1.id, state: 'QUEUED', version: 0, attempt: 0 }],
    });
    expect(repos.checkpoints.getLatestCheckpoint(run.id)?.id).toBe(ckpt.id);
    expect(repos.checkpoints.listCheckpoints(run.id)).toHaveLength(1);

    repos.runs.updateRunStatus(run.id, 'COMPLETED', { landedCommitSha: 'd'.repeat(40) });
    expect(repos.runs.getRunById(run.id)?.status).toBe('COMPLETED');
    expect(canonicalJsonStringify({ z: 1, a: -0, skip: undefined })).toBe('{"a":0,"z":1}');
  });

  it('covers canonicalJson errors, readonly/closed DB guards, raw DatabaseSync migrations, null lookups, and all verifyEventChain failure modes', () => {
    expect(() => canonicalJsonStringify(Number.NaN)).toThrow(TypeError);
    expect(() => canonicalJsonStringify(Symbol('x'))).toThrow(TypeError);
    expect(canonicalJsonStringify([1, undefined, true, null])).toBe('[1,null,true,null]');

    const dbPath = path.join(tempDir, 'edge-cases.db');
    dbHandle = openDatabase(dbPath);
    const repos = createRepositories(dbHandle);
    const store = new EventStore(dbHandle);

    // Null lookups & unfiltered list methods
    expect(repos.projects.getProjectById('proj_missing')).toBeNull();
    expect(repos.projects.getProjectByRoot('/nonexistent')).toBeNull();
    expect(repos.runs.getRunById('wfr_missing')).toBeNull();
    expect(repos.runs.listRuns()).toEqual([]);
    expect(repos.tasks.getTaskById('task_missing')).toBeNull();
    expect(repos.tasks.getTaskByKey('wfr_missing', 'none')).toBeNull();
    expect(repos.leases.getLeaseByTaskId('task_missing')).toBeNull();
    expect(repos.leases.listAllLeases()).toEqual([]);
    expect(repos.leases.listExpiredLeases()).toEqual([]);
    expect(repos.leases.deleteLeaseByTaskId('task_missing')).toBe(false);
    expect(repos.attempts.getAttemptById('att_missing')).toBeNull();
    expect(repos.attempts.getAttemptByIdempotencyKey('missing')).toBeNull();
    expect(repos.attempts.getAttemptByNumber('task_missing', 1)).toBeNull();
    expect(repos.checkpoints.getLatestCheckpoint()).toBeNull();
    expect(repos.checkpoints.listCheckpoints()).toEqual([]);
    expect(repos.worktrees.getWorktreeById('wt_missing')).toBeNull();

    // Conditional edge serialization & readback
    const proj = repos.projects.upsertProject({
      id: newId('proj'),
      name: 'edge-proj',
      rootRealpath: tempDir,
      defaultBranch: 'main',
    });
    const run = repos.runs.createRun({
      id: newId('wfr'),
      projectId: proj.id,
      goal: 'Edge cases',
      baseBranch: 'main',
      baseCommitSha: 'e'.repeat(40),
      integrationBranch: 'nexaforge/edge',
    });
    repos.runs.updateRunStatus(run.id, 'BLOCKED');
    expect(repos.runs.listRuns()).toHaveLength(1);

    const ta = repos.tasks.createTask({
      id: newId('task'),
      projectId: proj.id,
      workflowRunId: run.id,
      key: 'ta',
      spec: sampleTaskSpec('ta'),
      createdSeq: 1,
    });
    const tb = repos.tasks.createTask({
      id: newId('task'),
      projectId: proj.id,
      workflowRunId: run.id,
      key: 'tb',
      spec: sampleTaskSpec('tb'),
      createdSeq: 2,
    });
    repos.dagEdges.insertEdge({
      workflowRunId: run.id as typeof ta.workflowRunId,
      fromTaskId: ta.id,
      toTaskId: tb.id,
      kind: 'CONDITIONAL',
      condition: { on: 'UPSTREAM_COMPLETED' },
    });
    expect(repos.dagEdges.listEdgesByRun(run.id)[0]?.condition).toEqual({
      on: 'UPSTREAM_COMPLETED',
    });
    expect(repos.dagEdges.listDependents(ta.id)[0]?.condition).toEqual({
      on: 'UPSTREAM_COMPLETED',
    });

    // Checkpoint global queries
    repos.checkpoints.createCheckpoint({
      id: newId('ckpt'),
      projectId: proj.id,
      workflowRunId: run.id,
      kind: 'MANUAL',
      lastEventSeq: 0,
      lastEventHash: GENESIS_PREV_HASH,
      tasks: [],
    });
    expect(repos.checkpoints.getLatestCheckpoint()).not.toBeNull();
    expect(repos.checkpoints.listCheckpoints()).toHaveLength(1);

    // Invalid occurredAt throws
    expect(() =>
      store.appendEvent({
        type: 'TASK_CREATED',
        occurredAt: 'not-a-timestamp',
        projectId: proj.id,
        taskId: ta.id,
        actor: { kind: 'SYSTEM', component: 'scheduler' },
        payload: {},
      }),
    ).toThrow(/Invalid occurredAt/);

    const ev1 = store.appendEvent({
      type: 'TASK_CREATED',
      projectId: proj.id,
      workflowRunId: run.id,
      taskId: ta.id,
      actor: { kind: 'SYSTEM', component: 'scheduler' },
      payload: { ok: true, undef: undefined, nul: null },
    });
    store.appendEvent({
      type: 'TASK_CREATED',
      projectId: proj.id,
      workflowRunId: run.id,
      taskId: tb.id,
      actor: { kind: 'SYSTEM', component: 'scheduler' },
      payload: { ok: true },
    });

    expect(store.listEvents({ taskId: ta.id })).toHaveLength(1);
    expect(store.verifyEventChain({ fromSeq: 2 }).valid).toBe(true);
    expect(store.verifyEventChain({ fromSeq: 99 }).valid).toBe(true);

    // Raw DatabaseSync passed directly to runMigrations + rollback on bad SQL
    expect(runMigrations(dbHandle.db)).toHaveLength(1);
    expect(() =>
      runMigrations(dbHandle!.db, [
        ...BUILTIN_MIGRATIONS,
        { version: 2, name: '0002_bad', sql: 'THIS IS INVALID SQL;' },
      ]),
    ).toThrow();

    // Top-level transaction rollback
    expect(() =>
      dbHandle!.withImmediateTransaction(() => {
        throw new Error('top-level rollback');
      }),
    ).toThrow('top-level rollback');

    // Test missing anchor, corrupted JSON, prev_hash mismatch, and sequence gap
    dbHandle.db.exec('DROP TRIGGER trg_events_no_update;');
    dbHandle.db.exec('DROP TRIGGER trg_events_no_delete;');

    // 1. Corrupted JSON at seq 2
    const savedPayload = dbHandle.db
      .prepare('SELECT payload_json FROM events WHERE seq = 2')
      .get() as { payload_json: string };
    dbHandle.db.exec(`UPDATE events SET payload_json = '{bad-json' WHERE seq = 2;`);
    expect(store.verifyEventChain().reason).toContain('Corrupted JSON');

    // 2. prev_hash mismatch at seq 2
    dbHandle.db
      .prepare('UPDATE events SET payload_json = ?, prev_hash = ? WHERE seq = 2')
      .run(savedPayload.payload_json, 'f'.repeat(64));
    expect(store.verifyEventChain().reason).toContain('prev_hash mismatch');

    // 3. Missing anchor when seq 1 deleted and verifying fromSeq: 2
    dbHandle.db.exec('DELETE FROM events WHERE seq = 1;');
    expect(store.verifyEventChain({ fromSeq: 2 }).reason).toContain('Missing anchor');
    // And sequence gap when verifying fromSeq: 1 (first row is seq 2)
    expect(store.verifyEventChain({ fromSeq: 1 }).reason).toContain('Sequence gap');

    // Open a second handle in readonly mode, then close both cleanly
    const roDb = openDatabase({ dbPath, readonly: true });
    expect(roDb.integrityCheck().ok).toBe(true);
    roDb.checkpointWal(); // no-op / safe on readonly
    roDb.close();
    roDb.close(); // idempotent second close
    expect(() => roDb.withImmediateTransaction(() => 1)).toThrow(/closed/);
    expect(ev1.seq).toBe(1);
  });
});
