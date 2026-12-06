// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BudgetStatusSummary,
  computeIdempotencyKey,
  newId,
  type AgentId,
  type AttemptId,
  type EventRecord,
  type ProjectId,
  type TaskId,
  type TaskSpec,
  type WorkflowRunId,
} from '@nexaforge/contracts';
import {
  CheckpointRepository,
  EventStore,
  closeDatabase,
  createRepositories,
  openDatabase,
  type NexaDatabase,
} from '@nexaforge/database';
import { createEventBus } from '@nexaforge/event-bus';
import {
  BUDGET_LIMIT_KINDS,
  ForgeBudgetManager,
  createBudgetManager,
} from '../src/index.js';

function sampleSpec(key: string): TaskSpec {
  return {
    title: `Task ${key}`,
    goal: `Execute ${key}`,
    kind: 'CODE_CHANGE',
    priority: 50,
    riskTier: 'LOW',
    category: 'BUG_FIX',
    dependsOn: [],
    key,
    ownership: {
      write: [`src/${key}.ts`],
      read: ['**'],
    },
    acceptanceCriteria: [
      { id: 'AC-1', type: 'FILE_EXISTS', description: 'Output exists', path: `src/${key}.ts` },
    ],
    verification: {
      commands: [{ bin: 'node', args: ['-v'], cwd: '.', env: {}, timeoutMs: 10_000 }],
      regressionCommands: [],
      allowSameModelReview: false,
    },
    routing: { policy: 'BALANCED', excludedAgentIds: [] },
    permissions: ['fs:read', 'fs:write'],
    retry: { maxAttempts: 4 },
    timeoutMs: 60_000,
    resources: { cpuSlots: 1, memoryMb: 512 },
    onUpstreamCancel: 'CANCEL',
    onBlocked: 'WAIT',
  };
}

describe('@nexaforge/budget', () => {
  let tempDir = '';
  let dbPath = '';
  let dbHandle: NexaDatabase | null = null;
  let projectId: ProjectId;
  let workflowRunId: WorkflowRunId;
  let task1Id: TaskId;
  let task2Id: TaskId;
  let agentMeasuredId: AgentId;
  let agentConfiguredId: AgentId;
  let agentFlatId: AgentId;
  let currentNowMs = Date.parse('2026-12-05T10:00:00.000Z');

  function mintAttempt(taskId: TaskId, attemptNum: number, agentId: AgentId): AttemptId {
    const repos = createRepositories(dbHandle!);
    const attId = newId('att', currentNowMs + attemptNum);
    repos.attempts.createAttempt({
      id: attId,
      taskId,
      attempt: attemptNum,
      idempotencyKey: computeIdempotencyKey(taskId, attemptNum, 'a'.repeat(64)),
      agentId,
      baseCommit: '1'.repeat(40),
      startedAt: new Date(currentNowMs).toISOString(),
    });
    repos.attempts.updateAttemptOutcome(attId, {
      outcome: 'EXITED',
      exitCode: 0,
      endedAt: new Date(currentNowMs + 1500).toISOString(),
    });
    return attId;
  }

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-budget-test-'));
    dbPath = path.join(tempDir, 'nexaforge.db');
    dbHandle = openDatabase(dbPath);
    currentNowMs = Date.parse('2026-12-05T10:00:00.000Z');

    const repos = createRepositories(dbHandle);
    projectId = newId('proj');
    repos.projects.upsertProject({
      id: projectId,
      name: 'budget-proj',
      rootRealpath: tempDir,
      defaultBranch: 'main',
    });

    agentMeasuredId = newId('agent');
    repos.agents.upsertAgentProfile({
      id: agentMeasuredId,
      displayName: 'Measured CLI Agent',
      adapterId: 'codex',
      provider: 'openai',
      model: 'gpt-5-codex',
      roles: ['AUTHOR'],
      costModel: {
        inputUsdPerMTok: null,
        outputUsdPerMTok: null,
        flatUsdPerTask: null,
        provenance: 'UNKNOWN',
      },
    });

    agentConfiguredId = newId('agent');
    repos.agents.upsertAgentProfile({
      id: agentConfiguredId,
      displayName: 'User Rate Agent',
      adapterId: 'claude-code',
      provider: 'anthropic',
      model: 'claude-sonnet',
      roles: ['AUTHOR', 'REVIEWER'],
      costModel: {
        inputUsdPerMTok: 3.0,
        outputUsdPerMTok: 15.0,
        flatUsdPerTask: null,
        provenance: 'USER_CONFIGURED',
      },
    });

    agentFlatId = newId('agent');
    repos.agents.upsertAgentProfile({
      id: agentFlatId,
      displayName: 'Flat Task Agent',
      adapterId: 'ollama',
      provider: 'local-ollama',
      model: 'qwen2.5-coder',
      roles: ['AUTHOR'],
      costModel: {
        inputUsdPerMTok: null,
        outputUsdPerMTok: null,
        flatUsdPerTask: 0.05,
        provenance: 'USER_CONFIGURED',
      },
    });

    workflowRunId = newId('wfr');
    repos.runs.createRun({
      id: workflowRunId,
      projectId,
      goal: 'Ship multi-agent billing module',
      baseBranch: 'main',
      baseCommitSha: '1'.repeat(40),
      integrationBranch: 'nexaforge/int',
    });

    task1Id = newId('task');
    repos.tasks.createTask({
      id: task1Id,
      projectId,
      workflowRunId,
      key: 'task-1',
      spec: sampleSpec('task-1'),
      state: 'RUNNING',
      createdSeq: 1,
    });

    task2Id = newId('task');
    repos.tasks.createTask({
      id: task2Id,
      projectId,
      workflowRunId,
      key: 'task-2',
      spec: sampleSpec('task-2'),
      state: 'QUEUED',
      createdSeq: 2,
    });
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

  it('strictly separates MEASURED, ESTIMATED, USER_CONFIGURED, and UNKNOWN provenance and rejects conflation', () => {
    const budget = createBudgetManager({
      db: dbHandle!,
      now: () => currentNowMs,
    });

    const polRes = budget.configurePolicy({
      projectId,
      scope: 'PROJECT',
      maxBudgetUsd: 10.0,
      warningThresholdRatio: 0.8,
      countEstimatedTowardsCap: true,
    });
    expect(polRes.ok).toBe(true);

    // 1. Reject conflating ESTIMATED_FROM_CHARS or USER_CONFIGURED_FLAT as MEASURED
    const badConflation = budget.recordUsage({
      projectId,
      workflowRunId,
      taskId: task1Id,
      attemptId: mintAttempt(task1Id, 1, agentMeasuredId),
      agentId: agentMeasuredId,
      inputTokens: 1000,
      outputTokens: 500,
      costUsd: 0.25,
      provenance: 'MEASURED',
      source: 'ESTIMATED_FROM_CHARS',
    });
    expect(badConflation.ok).toBe(false);
    if (!badConflation.ok) {
      expect(badConflation.error.code).toBe('E_VALIDATION');
    }

    // 2. Record real MEASURED adapter usage
    const attMeasured = mintAttempt(task1Id, 2, agentMeasuredId);
    const recMeasured = budget.recordUsage({
      projectId,
      workflowRunId,
      taskId: task1Id,
      attemptId: attMeasured,
      agentId: agentMeasuredId,
      usage: {
        inputTokens: 10_000,
        outputTokens: 2_000,
        costUsd: 1.25,
        wallMs: 4200,
        provenance: 'MEASURED',
        source: 'ADAPTER_REPORTED',
      },
      providerQuotaState: 'OK',
    });
    expect(recMeasured.ok).toBe(true);
    if (recMeasured.ok) {
      expect(recMeasured.value.entry.provenance).toBe('MEASURED');
      expect(recMeasured.value.entry.costUsd).toBe(1.25);
    }

    // 3. Record ESTIMATED usage from character counts + estimated rate model
    const attEstimated = mintAttempt(task1Id, 3, agentMeasuredId);
    const recEstimated = budget.recordUsage({
      projectId,
      workflowRunId,
      taskId: task1Id,
      attemptId: attEstimated,
      agentId: agentMeasuredId,
      estimatedFromChars: {
        inputChars: 40_000, // 10,000 est tokens
        outputChars: 8_000, // 2,000 est tokens
      },
      agentCostModel: {
        inputUsdPerMTok: 50,
        outputUsdPerMTok: 100,
        flatUsdPerTask: null,
        provenance: 'ESTIMATED',
      },
      wallMs: 3100,
    });
    expect(recEstimated.ok).toBe(true);
    if (recEstimated.ok) {
      expect(recEstimated.value.entry.provenance).toBe('ESTIMATED');
      expect(recEstimated.value.entry.costUsd).toBeCloseTo(0.7, 6);
    }

    // 4. Record USER_CONFIGURED usage via rate table on agentConfiguredId
    const attUserRate = mintAttempt(task2Id, 1, agentConfiguredId);
    const recUserRate = budget.recordUsage({
      projectId,
      workflowRunId,
      taskId: task2Id,
      attemptId: attUserRate,
      agentId: agentConfiguredId,
      inputTokens: 100_000,
      outputTokens: 20_000,
      wallMs: 2800,
    });
    expect(recUserRate.ok).toBe(true);
    if (recUserRate.ok) {
      // Never falsely MEASURED when derived from user rate table!
      expect(recUserRate.value.entry.provenance).toBe('USER_CONFIGURED');
      expect(recUserRate.value.entry.costUsd).toBeCloseTo(0.6, 6);
    }

    // 5. Record USER_CONFIGURED flat cost via agentFlatId
    const attFlat = mintAttempt(task2Id, 2, agentFlatId);
    const recFlat = budget.recordUsage({
      projectId,
      workflowRunId,
      taskId: task2Id,
      attemptId: attFlat,
      agentId: agentFlatId,
      wallMs: 900,
    });
    expect(recFlat.ok && recFlat.value.entry.provenance).toBe('USER_CONFIGURED');

    // 6. Record UNKNOWN usage when adapter reports nothing and no cost model exists
    const attUnknown = mintAttempt(task2Id, 3, agentMeasuredId);
    const recUnknown = budget.recordUsage({
      projectId,
      workflowRunId,
      taskId: task2Id,
      attemptId: attUnknown,
      agentId: agentMeasuredId,
      wallMs: 1100,
    });
    expect(recUnknown.ok && recUnknown.value.entry.provenance).toBe('UNKNOWN');

    const sumRes = budget.getBudgetSummary({ projectId });
    expect(sumRes.ok).toBe(true);
    if (sumRes.ok) {
      const s = sumRes.value;
      expect(BudgetStatusSummary.safeParse(s.statusSummary).success).toBe(true);
      expect(s.measuredUsd).toBeCloseTo(1.25, 6);
      expect(s.estimatedUsd).toBeCloseTo(0.7, 6);
      expect(s.userConfiguredUsd).toBeCloseTo(0.65, 6);
      expect(s.unknownCostEntryCount).toBe(1);
      expect(s.totalAccountedUsd).toBeCloseTo(2.6, 6);
      expect(s.measuredInputTokens).toBe(10_000);
      expect(s.estimatedInputTokens).toBe(10_000);
      expect(s.userConfiguredInputTokens).toBe(100_000);
      expect(s.agentCallCount).toBe(5);
      expect(s.totalDurationMs).toBe(4200 + 3100 + 2800 + 900 + 1100);
      expect(s.totalRetries).toBeGreaterThanOrEqual(2);
      expect(s.perTaskCostsUsd[task1Id]).toBeCloseTo(1.95, 6);
      expect(s.perTaskCostsUsd[task2Id]).toBeCloseTo(0.65, 6);
    }

    // Flip countEstimatedTowardsCap: false -> estimatedUsd stays visible in breakdown, excluded from totalAccountedUsd!
    budget.configurePolicy({
      projectId,
      scope: 'PROJECT',
      maxBudgetUsd: 10.0,
      countEstimatedTowardsCap: false,
    });
    const noEstSum = budget.getBudgetSummary({ projectId });
    expect(noEstSum.ok).toBe(true);
    if (noEstSum.ok) {
      expect(noEstSum.value.estimatedUsd).toBeCloseTo(0.7, 6);
      expect(noEstSum.value.totalAccountedUsd).toBeCloseTo(1.9, 6);
    }

    expect(budget.listLedgerEntries({ projectId, provenance: 'MEASURED' })).toHaveLength(1);
    expect(budget.listLedgerEntries({ projectId, provenance: 'ESTIMATED' })).toHaveLength(1);
    expect(budget.listLedgerEntries({ projectId, provenance: 'USER_CONFIGURED' })).toHaveLength(2);
    expect(budget.listLedgerEntries({ projectId, provenance: 'UNKNOWN' })).toHaveLength(1);
  });

  it('emits warning events at warningThresholdRatio and triggers AUTO_PAUSE_CHECKPOINT (E_BUDGET_EXCEEDED) on hard caps', () => {
    const bus = createEventBus();
    const eventsSeen: EventRecord[] = [];
    bus.subscribeAll((evt) => {
      eventsSeen.push(evt);
    });

    const budget = new ForgeBudgetManager({
      db: dbHandle!,
      eventBus: bus,
      now: () => currentNowMs,
    });

    budget.configurePolicy({
      projectId,
      scope: 'WORKFLOW_RUN',
      targetId: workflowRunId,
      maxBudgetUsd: 2.0,
      hardCapTokens: 50_000,
      warningThresholdRatio: 0.75,
      onHardCap: 'AUTO_PAUSE_CHECKPOINT',
      dailyLimitUsd: 5.0,
      perTaskLimitUsd: 1.8,
    });

    // Spend $1.60 (80% of $2.00 -> crosses 0.75 warning threshold!)
    const att1 = mintAttempt(task1Id, 1, agentMeasuredId);
    const warnOutcome = budget.recordUsage({
      projectId,
      workflowRunId,
      taskId: task1Id,
      attemptId: att1,
      agentId: agentMeasuredId,
      inputTokens: 5_000,
      outputTokens: 1_000,
      costUsd: 1.6,
      provenance: 'MEASURED',
      source: 'ADAPTER_REPORTED',
      providerQuotaState: 'LOW',
      providerQuotaResetsAt: new Date(currentNowMs + 30_000).toISOString(),
      wallMs: 2000,
    });

    expect(warnOutcome.ok).toBe(true);
    if (warnOutcome.ok) {
      expect(warnOutcome.value.state).toBe('WARNING');
      expect(warnOutcome.value.warnings.length).toBeGreaterThanOrEqual(1);
      expect(warnOutcome.value.checkpoint).toBeNull();
    }
    expect(eventsSeen.some((e) => e.type === 'BUDGET_THRESHOLD_REACHED')).toBe(true);

    const warnRunSummary = budget.getBudgetSummary({ projectId, workflowRunId });
    expect(warnRunSummary.ok && warnRunSummary.value.state).toBe('WARNING');
    expect(budget.listLedgerEntries().length).toBeGreaterThanOrEqual(1);

    // Pre-dispatch with projected $0.10 for task2 is still allowed (in WARNING state)
    const preOk = budget.evaluatePreDispatchBudget({
      projectId,
      workflowRunId,
      taskId: task2Id,
      agentId: agentMeasuredId,
      estimatedCostUsd: 0.1,
    });
    expect(preOk.ok).toBe(true);
    if (preOk.ok) {
      expect(preOk.value.allowed).toBe(true);
      expect(preOk.value.state).toBe('WARNING');
    }

    // Spend another $0.50 -> total $2.10 >= $2.00 hard cap -> triggers AUTO_PAUSE_CHECKPOINT!
    const att2 = mintAttempt(task2Id, 1, agentMeasuredId);
    const pauseOutcome = budget.recordUsage({
      projectId,
      workflowRunId,
      taskId: task2Id,
      attemptId: att2,
      agentId: agentMeasuredId,
      inputTokens: 4_000,
      outputTokens: 1_000,
      costUsd: 0.5,
      provenance: 'MEASURED',
      source: 'ADAPTER_REPORTED',
      wallMs: 1800,
    });

    expect(pauseOutcome.ok).toBe(true);
    if (pauseOutcome.ok) {
      expect(pauseOutcome.value.state).toBe('PAUSED_HARD_CAP');
      expect(pauseOutcome.value.triggeredHardCap?.action).toBe('AUTO_PAUSE_CHECKPOINT');
      expect(pauseOutcome.value.checkpoint).not.toBeNull();
      expect(pauseOutcome.value.checkpoint?.kind).toBe('BUDGET_PAUSE');
    }

    // Verify real SQLite checkpoint row + tamper-evident event chain
    const ckptRepo = new CheckpointRepository(dbHandle!);
    const latestCkpt = ckptRepo.getLatestCheckpoint(workflowRunId);
    expect(latestCkpt?.kind).toBe('BUDGET_PAUSE');
    expect(eventsSeen.some((e) => e.type === 'BUDGET_PAUSED')).toBe(true);
    expect(new EventStore(dbHandle!).verifyEventChain().valid).toBe(true);

    // Pre-dispatch is now blocked with E_BUDGET_EXCEEDED + checkpoint details
    const blockedDispatch = budget.evaluatePreDispatchBudget({
      projectId,
      workflowRunId,
      taskId: task2Id,
      agentId: agentMeasuredId,
    });
    expect(blockedDispatch.ok).toBe(false);
    if (!blockedDispatch.ok) {
      expect(blockedDispatch.error.code).toBe('E_BUDGET_EXCEEDED');
      expect(blockedDispatch.error.details.state).toBe('PAUSED_HARD_CAP');
      expect(blockedDispatch.error.details.action).toBe('AUTO_PAUSE_CHECKPOINT');
      expect(blockedDispatch.error.details.checkpoint).toBeTruthy();
    }
  });

  it('enforces maxConcurrency, maxRetries, dailyLimitUsd, perTaskLimitUsd, hardCapTokens, provider quotas, validation, and readonly fallback', () => {
    const budget = createBudgetManager({
      db: dbHandle!,
      now: () => currentNowMs,
    });

    // Validation error checks
    expect(
      budget.configurePolicy({ projectId, targetId: '   ' }).ok,
    ).toBe(false);
    expect(
      budget.configurePolicy({ projectId, hardCapUsd: -5 }).ok,
    ).toBe(false);
    expect(
      budget.configurePolicy({ projectId, softWarnRatio: 0.01 }).ok,
    ).toBe(false);
    expect(
      budget.configurePolicy({ projectId, hardCapTokens: 0 }).ok,
    ).toBe(false);
    expect(
      budget.configurePolicy({ projectId, maxConcurrency: 0 }).ok,
    ).toBe(false);
    expect(
      budget.configurePolicy({ projectId, maxRetries: -1 }).ok,
    ).toBe(false);
    expect(
      budget.configurePolicy({ projectId, dailyLimitUsd: 0 }).ok,
    ).toBe(false);
    expect(
      budget.configurePolicy({ projectId, perTaskLimitUsd: -1 }).ok,
    ).toBe(false);

    // Configure operational guardrails
    const cfg = budget.configurePolicy({
      projectId,
      scope: 'PROJECT',
      maxConcurrency: 1,
      maxRetries: 1,
      dailyLimitUsd: 3.0,
      perTaskLimitUsd: 1.0,
      hardCapTokens: 20_000,
      onHardCap: 'BLOCK_NEW_DISPATCH',
    });
    expect(cfg.ok).toBe(true);
    expect(budget.listPolicies(projectId)).toHaveLength(1);

    // 1. maxConcurrency = 1: task1Id is already in state RUNNING in SQLite -> live count = 1 -> blocked!
    const concBlocked = budget.evaluatePreDispatchBudget({
      projectId,
      workflowRunId,
      taskId: task2Id,
      agentId: agentMeasuredId,
    });
    expect(concBlocked.ok).toBe(false);
    if (!concBlocked.ok) {
      expect(concBlocked.error.code).toBe('E_BUDGET_EXCEEDED');
      expect(concBlocked.error.details.limitKind).toBe('MAX_CONCURRENCY');
    }

    // Passing activeConcurrentTasks: 0 allows check to proceed past concurrency
    const retryBlocked = budget.evaluatePreDispatchBudget({
      projectId,
      workflowRunId,
      taskId: task2Id,
      agentId: agentMeasuredId,
      activeConcurrentTasks: 0,
      retryCount: 2, // > maxRetries (1)
    });
    expect(retryBlocked.ok).toBe(false);
    if (!retryBlocked.ok) {
      expect(retryBlocked.error.details.limitKind).toBe('MAX_RETRIES');
    }

    // 2. Provider quota EXHAUSTED blocks dispatch with E_QUOTA_EXHAUSTED until resetsAt expires
    const resetsIso = new Date(currentNowMs + 60_000).toISOString();
    budget.recordProviderQuotaState({
      projectId,
      provider: 'openai',
      state: 'EXHAUSTED',
      resetsAt: resetsIso,
    });

    const quotaBlocked = budget.evaluatePreDispatchBudget({
      projectId,
      workflowRunId,
      taskId: task2Id,
      agentId: agentMeasuredId,
      activeConcurrentTasks: 0,
      retryCount: 0,
    });
    expect(quotaBlocked.ok).toBe(false);
    if (!quotaBlocked.ok) {
      expect(quotaBlocked.error.code).toBe('E_QUOTA_EXHAUSTED');
    }

    // Advance clock past resetsAt -> quota automatically recovers to OK
    currentNowMs += 120_000;
    expect(budget.getProviderQuotaState(projectId, 'openai').state).toBe('OK');

    // 3. perTaskLimitUsd ($1.00) & hardCapTokens (20,000) & dailyLimitUsd ($3.00) checks
    const perTaskBlocked = budget.evaluatePreDispatchBudget({
      projectId,
      workflowRunId,
      taskId: task2Id,
      agentId: agentMeasuredId,
      activeConcurrentTasks: 0,
      retryCount: 0,
      estimatedCostUsd: 1.2,
    });
    expect(perTaskBlocked.ok).toBe(false);
    if (!perTaskBlocked.ok) {
      expect(perTaskBlocked.error.details.limitKind).toBe('PER_TASK_LIMIT_USD');
    }

    const tokBlocked = budget.evaluatePreDispatchBudget({
      projectId,
      workflowRunId,
      taskId: task2Id,
      agentId: agentMeasuredId,
      activeConcurrentTasks: 0,
      retryCount: 0,
      estimatedCostUsd: 0.2,
      estimatedTokens: 25_000,
    });
    expect(tokBlocked.ok).toBe(false);
    if (!tokBlocked.ok) {
      expect(tokBlocked.error.details.limitKind).toBe('HARD_CAP_TOKENS');
    }

    // Raise perTask & token caps to test dailyLimitUsd ($3.00)
    budget.configurePolicy({
      projectId,
      scope: 'PROJECT',
      dailyLimitUsd: 3.0,
      perTaskLimitUsd: 10.0,
      hardCapTokens: 500_000,
      onHardCap: 'BLOCK_NEW_DISPATCH',
    });

    const dailyBlocked = budget.evaluatePreDispatchBudget({
      projectId,
      workflowRunId,
      taskId: task2Id,
      agentId: agentMeasuredId,
      estimatedCostUsd: 3.5,
    });
    expect(dailyBlocked.ok).toBe(false);
    if (!dailyBlocked.ok) {
      expect(dailyBlocked.error.details.limitKind).toBe('DAILY_LIMIT_USD');
    }

    // Read-only SQLite handle test
    closeDatabase(dbHandle!);
    const roDb = openDatabase({ dbPath, readonly: true });
    try {
      const roBudget = createBudgetManager({ db: roDb, now: () => currentNowMs });
      const roSummary = roBudget.getBudgetSummary({ projectId });
      expect(roSummary.ok).toBe(true);
    } finally {
      closeDatabase(roDb);
    }
  });

  it('covers TASK/AGENT/WORKFLOW_RUN scopes, unconfigured summary, raw readonly DB without extension tables, and ledger/usage edge cases', () => {
    expect(BUDGET_LIMIT_KINDS).toContain('HARD_CAP_USD');

    // 1. Test raw readonly DB opened BEFORE ForgeBudgetManager ever created extension tables!
    const rawDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-budget-raw-ro-'));
    const rawDbPath = path.join(rawDir, 'raw.db');
    const writableInit = openDatabase(rawDbPath);
    const rawRepos = createRepositories(writableInit);
    const rawProjId = newId('proj');
    rawRepos.projects.upsertProject({
      id: rawProjId,
      name: 'raw-proj',
      rootRealpath: rawDir,
      defaultBranch: 'main',
    });
    closeDatabase(writableInit);

    const rawRo = openDatabase({ dbPath: rawDbPath, readonly: true });
    try {
      const rawBudget = createBudgetManager({ db: rawRo, now: () => currentNowMs });
      expect(rawBudget.getPolicy(rawProjId, 'PROJECT', rawProjId)).toBeNull();
      expect(rawBudget.listPolicies()).toEqual([]);
      expect(rawBudget.getProviderQuotaState(rawProjId, 'openai').state).toBe('UNKNOWN');
      expect(rawBudget.listProviderQuotas(rawProjId)).toEqual([]);
      expect(rawBudget.listLedgerEntries({ projectId: rawProjId, limit: 5 })).toEqual([]);
      const unconfiguredSum = rawBudget.getBudgetSummary({ projectId: rawProjId });
      expect(unconfiguredSum.ok).toBe(true);
      if (unconfiguredSum.ok) {
        expect(unconfiguredSum.value.remainingUsd).toBeNull();
        expect(unconfiguredSum.value.state).toBe('OK');
      }
    } finally {
      closeDatabase(rawRo);
      fs.rmSync(rawDir, { recursive: true, force: true });
    }

    // 2. Test TASK & AGENT scoped policies, live concurrency counts, ledger-derived retry count, and recordUsage branches
    const budget = createBudgetManager({
      db: dbHandle!,
      now: () => currentNowMs,
    });

    budget.configurePolicy({
      projectId,
      scope: 'TASK',
      targetId: task1Id,
      hardCapUsd: 5.0,
      maxConcurrency: 2,
      maxRetries: 1,
      onHardCap: 'BLOCK_NEW_DISPATCH',
    });
    budget.configurePolicy({
      projectId,
      scope: 'AGENT',
      targetId: agentMeasuredId,
      hardCapUsd: 10.0,
      maxConcurrency: 2,
    });
    budget.configurePolicy({
      projectId,
      scope: 'WORKFLOW_RUN',
      targetId: workflowRunId,
      hardCapUsd: 20.0,
      maxConcurrency: 2,
    });
    expect(budget.listPolicies()).toHaveLength(3);

    // Live concurrency counts across TASK, WORKFLOW_RUN, and AGENT scopes pass when maxConcurrency = 2 (1 running < 2)
    const liveConcOk = budget.evaluatePreDispatchBudget({
      projectId,
      workflowRunId,
      taskId: task1Id,
      agentId: agentMeasuredId,
    });
    expect(liveConcOk.ok).toBe(true);

    // Invalid token/cost/date inputs on recordUsage
    const attInvalid = mintAttempt(task1Id, 1, agentMeasuredId);
    expect(
      budget.recordUsage({
        projectId,
        workflowRunId,
        taskId: task1Id,
        attemptId: attInvalid,
        agentId: agentMeasuredId,
        inputTokens: -1,
      }).ok,
    ).toBe(false);
    expect(
      budget.recordUsage({
        projectId,
        workflowRunId,
        taskId: task1Id,
        attemptId: attInvalid,
        agentId: agentMeasuredId,
        outputTokens: -1,
      }).ok,
    ).toBe(false);
    expect(
      budget.recordUsage({
        projectId,
        workflowRunId,
        taskId: task1Id,
        attemptId: attInvalid,
        agentId: agentMeasuredId,
        costUsd: -0.5,
      }).ok,
    ).toBe(false);
    expect(
      budget.recordUsage({
        projectId,
        workflowRunId,
        taskId: task1Id,
        attemptId: attInvalid,
        agentId: agentMeasuredId,
        recordedAt: 'bad-date',
      }).ok,
    ).toBe(false);

    // Record explicit USER_CONFIGURED cost, explicit ESTIMATED cost, tokens-only without costModel, and breach on BLOCK_NEW_DISPATCH
    expect(
      budget.recordUsage({
        projectId,
        workflowRunId,
        taskId: task1Id,
        attemptId: attInvalid,
        agentId: agentMeasuredId,
        costUsd: 1.0,
        provenance: 'USER_CONFIGURED',
      }).ok,
    ).toBe(true);

    const att2 = mintAttempt(task1Id, 2, agentMeasuredId);
    expect(
      budget.recordUsage({
        projectId,
        workflowRunId,
        taskId: task1Id,
        attemptId: att2,
        agentId: agentMeasuredId,
        inputTokens: 500,
        outputTokens: 200,
        provenance: 'ESTIMATED',
      }).ok,
    ).toBe(true);

    // 2 ledger rows now exist for task1Id -> upcomingRetryIndex = 2 > maxRetries (1) when retryCount is omitted!
    const autoRetryBlocked = budget.evaluatePreDispatchBudget({
      projectId,
      workflowRunId,
      taskId: task1Id,
      agentId: agentMeasuredId,
    });
    expect(autoRetryBlocked.ok).toBe(false);
    if (!autoRetryBlocked.ok) {
      expect(autoRetryBlocked.error.details.limitKind).toBe('MAX_RETRIES');
    }

    // Trigger BLOCK_NEW_DISPATCH hard cap inside recordUsage
    const att3 = mintAttempt(task1Id, 3, agentMeasuredId);
    const blockOutcome = budget.recordUsage({
      projectId,
      workflowRunId,
      taskId: task1Id,
      attemptId: att3,
      agentId: agentMeasuredId,
      costUsd: 4.5,
      provenance: 'MEASURED',
    });
    expect(blockOutcome.ok).toBe(true);
    if (blockOutcome.ok) {
      expect(blockOutcome.value.state).toBe('PAUSED_HARD_CAP');
      expect(blockOutcome.value.checkpoint).toBeNull();
    }

    const taskSum = budget.getBudgetSummary({ projectId, taskId: task1Id });
    expect(taskSum.ok && taskSum.value.state).toBe('PAUSED_HARD_CAP');

    const agentSum = budget.getBudgetSummary({
      projectId,
      scope: 'AGENT',
      targetId: agentMeasuredId,
    });
    expect(agentSum.ok).toBe(true);

    const filteredLedger = budget.listLedgerEntries({
      projectId,
      workflowRunId,
      taskId: task1Id,
      agentId: agentMeasuredId,
      limit: 2,
    });
    expect(filteredLedger).toHaveLength(2);
  });
});
