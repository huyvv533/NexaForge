import { describe, expect, it } from 'vitest';
import {
  Actor,
  AdapterId,
  AgentProfile,
  ApprovalRequest,
  BenchmarkCase,
  BenchmarkCategory,
  BenchmarkProvenance,
  BenchmarkRun,
  BenchmarkScore,
  BudgetLedgerEntry,
  BudgetPolicy,
  BudgetStatusSummary,
  BUILTIN_POLICIES,
  BuiltinWorkflowTemplateId,
  CANONICAL_CLI_COMMANDS,
  canonicalJson,
  CapabilityName,
  CapabilityReport,
  Checkpoint,
  CLI_EXIT_CODES,
  compareVerificationLevels,
  computeEventHash,
  computeIdempotencyKey,
  computeRetryBackoffMs,
  createNexaError,
  DagEdge,
  DiffPreview,
  DoctorReport,
  err,
  ErrorCode,
  EventPayloads,
  EventRecord,
  EventType,
  findTransitionSpec,
  GATE_ORDER,
  GateId,
  GENESIS_EVENT_HASH,
  HandoffPackage,
  InitResult,
  isDefaultRetriable,
  isLeasedState,
  isLegalTransition,
  isNexaError,
  isTerminalState,
  isValidPrefixedId,
  isValidUlid,
  Lease,
  LEASED_STATES,
  meetsVerificationLevel,
  MemoryEntry,
  MissionResult,
  newId,
  newUlid,
  NexaError,
  NexaForgeError,
  nowIso,
  ok,
  OwnershipLock,
  Permission,
  RepoGlob,
  RepoRelativePath,
  requiredVerificationLevel,
  ReviewReport,
  RoutingDecision,
  RoutingPolicy,
  sha256Hex,
  SkillManifest,
  StudioViewId,
  Task,
  TaskSpec,
  TaskState,
  TERMINAL_STATES,
  TRANSITION_SPECS,
  TransitionCommand,
  TRANSITIONS,
  Unsupported,
  unsupportedCapability,
  VERIFICATION_LEVEL_ORDINAL,
  VerificationLevel,
  VerificationReport,
  WorkflowDefinition,
  WorktreeRecord,
} from '../src/index.js';

describe('@nexaforge/contracts — Primitives, ULID, Canonical JSON & Paths', () => {
  it('generates monotonic, valid Crockford ULIDs and prefixed IDs', () => {
    const fixedTime = 1_764_844_273_000;
    const u1 = newUlid(fixedTime);
    const u2 = newUlid(fixedTime);
    const u3 = newUlid(fixedTime + 10);
    expect(isValidUlid(u1)).toBe(true);
    expect(isValidUlid(u2)).toBe(true);
    expect(u2 > u1).toBe(true);
    expect(u3 > u2).toBe(true);
    expect(isValidUlid('invalid-ulid')).toBe(false);

    const tid = newId('task', fixedTime + 20);
    expect(isValidPrefixedId('task', tid)).toBe(true);
    expect(isValidPrefixedId('proj', tid)).toBe(false);
    expect(isValidPrefixedId('task', 'task_notvalid')).toBe(false);
    expect(nowIso(fixedTime)).toBe(new Date(fixedTime).toISOString());
  });

  it('serializes canonical JSON deterministically regardless of key order', () => {
    const a = { z: [1, undefined, true, null, -0], a: { d: 'hi', b: 2 }, u: undefined };
    const b = { a: { b: 2, d: 'hi' }, z: [1, null, true, null, 0] };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(canonicalJson(a)).toBe('{"a":{"b":2,"d":"hi"},"z":[1,null,true,null,0]}');
    expect(() => canonicalJson(Number.NaN)).toThrow(TypeError);
    expect(() => canonicalJson(Symbol('x'))).toThrow(TypeError);

    const h = sha256Hex('hello');
    expect(h).toHaveLength(64);
    expect(computeIdempotencyKey('task_1', 2, h)).toHaveLength(64);
  });

  it('enforces RepoRelativePath and RepoGlob security refinements', () => {
    expect(RepoRelativePath.parse('src\\core\\index.ts')).toBe('src/core/index.ts');
    expect(() => RepoRelativePath.parse('/etc/passwd')).toThrow();
    expect(() => RepoRelativePath.parse('C:\\Windows\\System32')).toThrow();
    expect(() => RepoRelativePath.parse('\\\\server\\share\\x')).toThrow();
    expect(() => RepoRelativePath.parse('src/../secret')).toThrow();
    expect(() => RepoRelativePath.parse('src/CON.txt')).toThrow();
    expect(() => RepoRelativePath.parse('bad\0file')).toThrow();

    expect(RepoGlob.parse('packages\\**\\*.ts')).toBe('packages/**/*.ts');
    expect(() => RepoGlob.parse('../outside/**')).toThrow();
    expect(() => RepoGlob.parse('D:/abs/**')).toThrow();
  });
});

describe('@nexaforge/contracts — Error Model & Result helpers', () => {
  it('supports typed NexaError, NexaForgeError, retriability defaults, and Result helpers', () => {
    expect(ErrorCode.options.length).toBeGreaterThanOrEqual(28);
    expect(isDefaultRetriable('E_TIMEOUT')).toBe(true);
    expect(isDefaultRetriable('E_SCOPE_VIOLATION')).toBe(false);

    const cause = createNexaError('E_PROCESS_CRASHED', 'Process exited 137');
    const wrapped = createNexaError('E_TIMEOUT', 'Timed out waiting for worker', {
      retriable: false,
      details: { timeoutMs: 1500 },
      cause,
    });
    expect(NexaError.parse(wrapped)).toEqual(wrapped);
    expect(isNexaError(wrapped)).toBe(true);
    expect(isNexaError({ nope: true })).toBe(false);

    const thrown = new NexaForgeError('E_HASH_CHAIN_BROKEN', 'Broken at seq 4', {
      details: { brokenSeq: 4 },
      cause,
    });
    expect(isNexaError(thrown)).toBe(true);
    expect(thrown.toJSON().code).toBe('E_HASH_CHAIN_BROKEN');
    expect(thrown.retriable).toBe(false);

    const plainErr = new NexaForgeError('E_LEASE_EXPIRED', 'Stale fencing token');
    expect(plainErr.retriable).toBe(true);

    const good = ok(42);
    const bad = err(plainErr.toNexaError());
    expect(good).toEqual({ ok: true, value: 42 });
    expect(bad.ok).toBe(false);
  });
});

describe('@nexaforge/contracts — 13-State Task Machine & 40 Transitions', () => {
  it('defines exact 13 states and 40 legal transitions matching TRANSITION_SPECS', () => {
    expect(TaskState.options).toHaveLength(13);
    expect(TERMINAL_STATES).toEqual(['COMPLETED', 'FAILED', 'CANCELLED']);
    expect(LEASED_STATES).toEqual(['ASSIGNED', 'RUNNING', 'REVIEWING', 'VERIFYING']);

    const edgeCount = Object.values(TRANSITIONS).reduce((sum, list) => sum + list.length, 0);
    expect(edgeCount).toBe(40);
    expect(TRANSITION_SPECS).toHaveLength(40);

    expect(isTerminalState('COMPLETED')).toBe(true);
    expect(isTerminalState('RUNNING')).toBe(false);
    expect(isLeasedState('RUNNING')).toBe(true);
    expect(isLeasedState('QUEUED')).toBe(false);

    expect(isLegalTransition('VERIFYING', 'COMPLETED')).toBe(true);
    expect(isLegalTransition('RUNNING', 'COMPLETED')).toBe(false);
    expect(isLegalTransition('COMPLETED', 'QUEUED')).toBe(false);
    expect(isLegalTransition('FAILED', 'QUEUED')).toBe(true);

    const t29 = findTransitionSpec('VERIFYING', 'COMPLETED', 'VERIFIED_ACCEPT');
    expect(t29?.id).toBe('T29');
    expect(t29?.requiredSystemComponents).toEqual(['verifier']);
    expect(findTransitionSpec('RUNNING', 'COMPLETED')).toBeUndefined();

    const b1 = computeRetryBackoffMs('task_abc', 1);
    const b1Repeat = computeRetryBackoffMs('task_abc', 1);
    const b2 = computeRetryBackoffMs('task_abc', 2, { maxJitterMs: 0 });
    expect(b1).toBe(b1Repeat);
    expect(b1).toBeGreaterThanOrEqual(2000);
    expect(b1).toBeLessThan(3000);
    expect(b2).toBe(4000);

    const cmd = TransitionCommand.parse({
      taskId: newId('task'),
      from: 'VERIFYING',
      to: 'COMPLETED',
      expectedVersion: 5,
      reason: 'VERIFIED_ACCEPT',
      actor: { kind: 'SYSTEM', component: 'verifier' },
    });
    expect(cmd.to).toBe('COMPLETED');
  });
});

describe('@nexaforge/contracts — Forge Verify (8 Gates & 5 Ordinal Levels)', () => {
  it('enforces ordinal comparison and risk-tiered required levels', () => {
    expect(GateId.options).toHaveLength(8);
    expect(GATE_ORDER).toHaveLength(8);
    expect(VerificationLevel.options).toHaveLength(5);
    expect(VERIFICATION_LEVEL_ORDINAL.AGENT_REPORTED_SUCCESS).toBe(0);
    expect(VERIFICATION_LEVEL_ORDINAL.HUMAN_APPROVED).toBe(4);

    expect(compareVerificationLevels('TESTS_PASSED', 'AGENT_REPORTED_SUCCESS')).toBeGreaterThan(0);
    expect(meetsVerificationLevel(null, 'TESTS_PASSED')).toBe(false);
    expect(meetsVerificationLevel('AGENT_REPORTED_SUCCESS', 'INDEPENDENTLY_VERIFIED')).toBe(false);
    expect(meetsVerificationLevel('INDEPENDENTLY_VERIFIED', 'INDEPENDENTLY_VERIFIED')).toBe(true);

    expect(requiredVerificationLevel('LOW')).toBe('INDEPENDENTLY_VERIFIED');
    expect(requiredVerificationLevel('MEDIUM')).toBe('INDEPENDENTLY_VERIFIED');
    expect(requiredVerificationLevel('HIGH')).toBe('HUMAN_APPROVED');
    expect(requiredVerificationLevel('CRITICAL')).toBe('HUMAN_APPROVED');

    const now = nowIso();
    const taskId = newId('task');
    const attemptId = newId('att');
    const review = ReviewReport.parse({
      id: newId('art'),
      taskId,
      attemptId,
      authorAgentId: newId('agent'),
      reviewerAgentId: newId('agent'),
      independence: 'DIFFERENT_PROVIDER',
      verdict: 'APPROVE',
      summary: 'Clean patch and regression test.',
      findings: [],
      criteriaChecks: [{ criterionId: 'AC-1', passed: true, rationale: 'Verified by npm test' }],
      createdAt: now,
    });
    expect(review.verdict).toBe('APPROVE');

    const gates = GATE_ORDER.map((gate) => ({
      gate,
      outcome: 'PASS' as const,
      startedAt: now,
      endedAt: now,
      durationMs: 12,
      summary: `${gate} passed`,
      evidenceRefs: [newId('art')],
    }));
    const report = VerificationReport.parse({
      id: newId('ver'),
      taskId,
      attemptId,
      gates,
      finalDecision: 'ACCEPT',
      verificationLevel: 'INDEPENDENTLY_VERIFIED',
      requiredLevel: 'INDEPENDENTLY_VERIFIED',
      reworkInstructions: null,
      reportSha256: sha256Hex('report'),
      decidedAt: now,
    });
    expect(report.gates).toHaveLength(8);
  });
});

describe('@nexaforge/contracts — Tasks, Events, Router, Adapters & Subsystems', () => {
  it('validates TaskSpec invariants, DAG self-edge rejection, and hash-chained EventRecord', () => {
    const validSpec = TaskSpec.parse({
      title: 'Fix cart discount rounding bug',
      goal: 'Ensure discount rounding uses integer cents',
      kind: 'CODE_CHANGE',
      category: 'BUG_FIX',
      key: 'fix-pricing',
      ownership: { write: ['src/pricing.js'], read: ['**'] },
      acceptanceCriteria: [
        {
          id: 'AC-1',
          type: 'COMMAND',
          description: 'Unit tests pass',
          command: { bin: 'node', args: ['--test'] },
        },
      ],
      verification: {
        commands: [{ bin: 'node', args: ['--test'] }],
      },
    });
    expect(validSpec.riskTier).toBe('MEDIUM');

    // CODE_CHANGE without write globs must fail
    expect(() =>
      TaskSpec.parse({
        ...validSpec,
        ownership: { write: [], read: ['**'] },
      }),
    ).toThrow();

    // Non-APPROVAL without verification commands must fail
    expect(() =>
      TaskSpec.parse({
        ...validSpec,
        verification: { commands: [] },
      }),
    ).toThrow();

    // Non-APPROVAL with ONLY REVIEWER_CHECK criteria must fail
    expect(() =>
      TaskSpec.parse({
        ...validSpec,
        acceptanceCriteria: [{ id: 'AC-1', type: 'REVIEWER_CHECK', description: 'Looks good' }],
      }),
    ).toThrow();

    // APPROVAL task is exempt from commands & deterministic AC
    const approvalSpec = TaskSpec.parse({
      title: 'Production release sign-off',
      goal: 'Human signoff before merge',
      kind: 'APPROVAL',
      category: 'CODE_REVIEW',
      key: 'release-approval',
      acceptanceCriteria: [{ id: 'AC-1', type: 'REVIEWER_CHECK', description: 'Signed off' }],
      verification: { commands: [] },
    });
    expect(approvalSpec.kind).toBe('APPROVAL');

    const wfrId = newId('wfr');
    const tA = newId('task');
    const tB = newId('task');
    expect(DagEdge.parse({ workflowRunId: wfrId, fromTaskId: tA, toTaskId: tB }).kind).toBe('HARD');
    expect(() => DagEdge.parse({ workflowRunId: wfrId, fromTaskId: tA, toTaskId: tA })).toThrow();

    const projId = newId('proj');
    const now = nowIso();
    const taskRow = Task.parse({
      id: tA,
      projectId: projId,
      workflowRunId: wfrId,
      key: 'fix-pricing',
      spec: validSpec,
      specHash: sha256Hex(canonicalJson(validSpec)),
      state: 'PLANNED',
      version: 1,
      attempt: 0,
      manualRequeueCount: 0,
      priority: 50,
      effectivePriority: 50,
      assignedAgentId: null,
      leaseId: null,
      verificationLevel: null,
      blockedReason: null,
      lastError: null,
      retryNotBefore: null,
      cancelRequestedAt: null,
      createdSeq: 1,
      createdAt: now,
      updatedAt: now,
    });
    expect(taskRow.state).toBe('PLANNED');

    const lease = Lease.parse({
      id: newId('lease'),
      taskId: tA,
      workerId: newId('wrk'),
      processId: process.pid,
      processStartedAt: now,
      fencingToken: 1,
      acquiredAt: now,
      heartbeatAt: now,
      expiresAt: now,
    });
    expect(lease.ttlMs).toBe(30_000);

    // Event hash chain
    expect(EventType.options.length).toBeGreaterThanOrEqual(45);
    const actor = Actor.parse({ kind: 'SYSTEM', component: 'scheduler' });
    const payload = EventPayloads.TASK_TRANSITIONED.parse({
      from: 'CREATED',
      to: 'PLANNED',
      reason: 'PLAN_ADMITTED',
      versionAfter: 1,
      attempt: 0,
    });
    const envNoHash = {
      seq: 1,
      id: newId('evt'),
      type: 'TASK_TRANSITIONED' as const,
      schemaVersion: 1 as const,
      occurredAt: now,
      projectId: projId,
      workflowRunId: wfrId,
      taskId: tA,
      actor,
      payload,
      trust: 'CONTROL_PLANE' as const,
      prevHash: GENESIS_EVENT_HASH,
    };
    const hash = computeEventHash(GENESIS_EVENT_HASH, envNoHash);
    const evt = EventRecord.parse({ ...envNoHash, hash });
    expect(evt.hash).toBe(hash);

    const ckpt = Checkpoint.parse({
      id: newId('ckpt'),
      projectId: projId,
      workflowRunId: wfrId,
      kind: 'RUN_BOUNDARY',
      lastEventSeq: 1,
      lastEventHash: hash,
      tasksDigest: sha256Hex('tasks'),
      snapshot: { tasks: [{ id: tA, state: 'PLANNED', version: 1, attempt: 0 }] },
      createdAt: now,
    });
    expect(ckpt.lastEventSeq).toBe(1);
  });

  it('validates Router, Benchmark, Adapter SDK, Memory, Handoff, Workspace, Budget, Skills, Workflows, Studio & CLI schemas', () => {
    expect(BenchmarkCategory.options).toHaveLength(13);
    expect(BenchmarkProvenance.options).toEqual(['MEASURED', 'INSUFFICIENT_DATA', 'UNRATED', 'DEMO']);
    expect(AdapterId.options).toEqual([
      'mock',
      'codex',
      'antigravity',
      'claude-code',
      'gemini',
      'opencode',
      'cursor',
      'ollama',
    ]);
    expect(BuiltinWorkflowTemplateId.options).toHaveLength(10);
    expect(StudioViewId.options).toHaveLength(14);
    expect(CANONICAL_CLI_COMMANDS).toHaveLength(18);
    expect(CLI_EXIT_CODES.INTERRUPTED).toBe(130);
    expect(Permission.options).toHaveLength(6);

    const pol = RoutingPolicy.parse({
      name: 'BALANCED',
      weights: BUILTIN_POLICIES.BALANCED,
      hardRules: [{ rule: 'LOCAL_ONLY' }],
    });
    expect(pol.name).toBe('BALANCED');
    expect(() =>
      RoutingPolicy.parse({
        name: 'BALANCED',
        weights: { ...BUILTIN_POLICIES.BALANCED, quality: 0.9 },
      }),
    ).toThrow();

    const unsup = Unsupported('nativeWorktree');
    expect(unsup.ok).toBe(false);
    if (!unsup.ok) expect(unsup.error.code).toBe('E_ADAPTER_UNSUPPORTED');
    expect(() => unsupportedCapability('nativeWorktree', 'ollama')).toThrow(NexaForgeError);
    expect(() => unsupportedCapability('nativeSandbox')).toThrow(NexaForgeError);

    const now = nowIso();
    const projId = newId('proj');
    const wfrId = newId('wfr');
    const taskId = newId('task');
    const agentId = newId('agent');
    const attId = newId('att');
    const sha40 = 'a'.repeat(40);
    const sha64 = sha256Hex('demo');

    expect(
      AgentProfile.parse({
        id: agentId,
        displayName: 'Codex Local',
        adapterId: 'codex',
        provider: 'openai',
        model: 'o3',
        roles: ['AUTHOR'],
        costModel: {
          inputUsdPerMTok: 2,
          outputUsdPerMTok: 8,
          flatUsdPerTask: null,
          provenance: 'USER_CONFIGURED',
        },
      }).adapterId,
    ).toBe('codex');

    const capMap = Object.fromEntries(
      CapabilityName.options.map((c) => [c, { status: 'SUPPORTED', note: 'ok' }]),
    );
    expect(
      CapabilityReport.parse({
        adapterId: 'mock',
        adapterVersion: '0.1.0',
        toolVersion: 'mock 0.1.0',
        capabilities: capMap,
        networkEgress: 'NONE',
        checkedAt: now,
      }).networkEgress,
    ).toBe('NONE');

    expect(
      RoutingDecision.parse({
        taskId,
        role: 'AUTHOR',
        policy: 'BALANCED',
        customPolicyId: null,
        chosenAgentId: agentId,
        ranked: [{ agentId, total: 0.85, breakdown: [] }],
        excluded: [],
        inputsDigest: sha64,
        explanation: 'Selected highest balanced score',
        decidedAt: now,
      }).chosenAgentId,
    ).toBe(agentId);

    const gateOutcomes = Object.fromEntries(GateId.options.map((g) => [g, 'PASS']));
    expect(
      BenchmarkRun.parse({
        id: 'brun_1',
        caseId: 'fix-rounding',
        agentId,
        adapterVersion: '0.1.0',
        model: null,
        startedAt: now,
        durationMs: 500,
        finalDecision: 'ACCEPT',
        verificationLevel: 'INDEPENDENTLY_VERIFIED',
        gateOutcomes,
        usage: {
          inputTokens: 100,
          outputTokens: 50,
          costUsd: 0.01,
          wallMs: 500,
          provenance: 'ESTIMATED',
          source: 'ESTIMATED_FROM_CHARS',
        },
        success: true,
        isDemo: false,
      }).success,
    ).toBe(true);

    expect(
      BenchmarkScore.parse({
        agentId,
        category: 'BUG_FIX',
        provenance: 'MEASURED',
        n: 5,
        successRate: 0.8,
        wilsonLower95: 0.37,
        p50DurationMs: 500,
        medianCostUsd: 0.01,
        costProvenance: 'ESTIMATED',
        lastRunAt: now,
      }).n,
    ).toBe(5);

    const mem = MemoryEntry.parse({
      id: newId('mem'),
      projectId: projId,
      category: 'CODEBASE_FACT',
      scope: 'PROJECT',
      workflowRunId: null,
      taskId: null,
      key: 'test-runner',
      version: 1,
      supersedesVersion: null,
      title: 'Uses node --test',
      body: 'Run node --test for zero-dep tests',
      summaryCompressed: null,
      trust: 'UNTRUSTED_REPO',
      tokenEstimate: 12,
      contentSha256: sha64,
      createdBy: { kind: 'SYSTEM', component: 'workspace' },
      createdAt: now,
      deletedAt: null,
    });
    expect(mem.version).toBe(1);

    const handoff = HandoffPackage.parse({
      id: newId('hof'),
      projectId: projId,
      workflowRunId: wfrId,
      taskId,
      fromAttempt: 1,
      toAttempt: 2,
      fromAgentId: agentId,
      toAgentId: null,
      reason: 'VERIFICATION_REWORK',
      baseCommitSha: sha40,
      goalSummary: 'Fix pricing bug',
      completedUpstreamSummaries: [],
      priorFailureSummary: {
        errorCode: null,
        failedGates: ['G3_TEST_EXECUTION'],
        reworkInstructions: 'Fix rounding edge case',
        failingCommandOutputsRedacted: ['AssertionError: expected 100 to equal 99'],
      },
      relevantMemories: [],
      secretScanPassed: true,
      redactionCount: 0,
      packageSha256: sha64,
      createdAt: now,
    });
    expect(handoff.secretScanPassed).toBe(true);

    const wtId = newId('wt');
    expect(
      WorktreeRecord.parse({
        id: wtId,
        projectId: projId,
        workflowRunId: wfrId,
        taskId,
        attemptId: attId,
        path: '.nexaforge/worktrees/wt1',
        branchName: 'nexaforge/run/t1',
        baseBranch: 'main',
        baseCommitSha: sha40,
        headCommitSha: sha40,
        landedCommitSha: null,
        isolationTier: 'T1_RESTRICTED_ENV',
        state: 'ACTIVE',
        createdAt: now,
        updatedAt: now,
      }).state,
    ).toBe('ACTIVE');

    expect(
      OwnershipLock.parse({
        workflowRunId: wfrId,
        taskId,
        leaseId: newId('lease'),
        mode: 'WRITE',
        glob: 'src/**',
        acquiredAt: now,
      }).mode,
    ).toBe('WRITE');

    expect(
      DiffPreview.parse({
        worktreeId: wtId,
        baseCommitSha: sha40,
        headTreeSha: sha40,
        files: [],
        conflictCheck: {
          cleanAgainstTargetHead: true,
          conflictingPaths: [],
          targetHeadSha: sha40,
        },
      }).conflictCheck.cleanAgainstTargetHead,
    ).toBe(true);

    const budPolicy = BudgetPolicy.parse({
      id: newId('bud'),
      projectId: projId,
      scope: 'PROJECT',
      targetId: projId,
      hardCapUsd: 10,
      hardCapTokens: null,
      createdAt: now,
      updatedAt: now,
    });
    expect(
      BudgetLedgerEntry.parse({
        id: 'led_1',
        projectId: projId,
        workflowRunId: wfrId,
        taskId,
        attemptId: attId,
        agentId,
        inputTokens: 100,
        outputTokens: 20,
        costUsd: 0.02,
        provenance: 'ESTIMATED',
        calculationNote: 'Profile rate',
        recordedAt: now,
      }).provenance,
    ).toBe('ESTIMATED');

    const budSummary = BudgetStatusSummary.parse({
      policy: budPolicy,
      measuredUsd: 0,
      estimatedUsd: 0.02,
      userConfiguredUsd: 0,
      unknownCostEntryCount: 0,
      totalAccountedUsd: 0.02,
      remainingUsd: 9.98,
      state: 'OK',
    });

    expect(
      SkillManifest.parse({
        id: 'systematic-bugfix@1.0.0',
        name: 'Systematic Bugfix',
        version: '1.0.0',
        description: 'Repro test first',
        trustTier: 'BUILTIN',
        entrypointPromptFile: 'skills/bugfix/PROMPT.md',
        files: [{ path: 'skills/bugfix/PROMPT.md', sha256: sha64, bytes: 128 }],
        manifestSha256: sha64,
      }).trustTier,
    ).toBe('BUILTIN');

    const sampleTaskSpec = TaskSpec.parse({
      title: 'Analyze bug',
      goal: 'Inspect pricing',
      kind: 'ANALYSIS',
      category: 'CODE_ANALYSIS',
      key: 'analyze',
      acceptanceCriteria: [{ id: 'AC-1', type: 'FILE_EXISTS', description: 'src exists', path: 'src/index.ts' }],
      verification: { commands: [{ bin: 'node', args: ['-v'] }] },
    });

    expect(
      BenchmarkCase.parse({
        id: 'case-001',
        category: 'CODE_ANALYSIS',
        title: 'Analyze repo',
        fixtureRepo: 'examples/sample-buggy-repo',
        taskSpec: sampleTaskSpec,
        expectedGateOutcomes: gateOutcomes,
        timeoutMs: 30_000,
        checksum: sha64,
      }).id,
    ).toBe('case-001');

    expect(
      WorkflowDefinition.parse({
        id: 'bugfix-verified',
        version: '1.0.0',
        title: 'Verified Bugfix',
        description: 'End-to-end verified bugfix',
        nodes: [{ key: 'analyze', mode: 'SEQUENTIAL', taskTemplate: sampleTaskSpec }],
        checksum: sha64,
      }).nodes,
    ).toHaveLength(1);

    expect(
      ApprovalRequest.parse({
        id: newId('appr'),
        projectId: projId,
        workflowRunId: wfrId,
        taskId,
        kind: 'PERMISSION_GRANT',
        requestedPermissions: ['net:outbound'],
        reason: 'Needs npm registry check',
        diffArtifactId: null,
        verificationId: null,
        status: 'PENDING',
        decidedBy: null,
        decisionNote: null,
        requestedAt: now,
        expiresAt: now,
        decidedAt: null,
      }).status,
    ).toBe('PENDING');

    const zeroCounts = Object.fromEntries(TaskState.options.map((s) => [s, 0]));
    expect(
      MissionResult.parse({
        workflowRunId: wfrId,
        projectId: projId,
        status: 'COMPLETED',
        isolationTier: 'T1_RESTRICTED_ENV',
        verificationLevel: 'INDEPENDENTLY_VERIFIED',
        taskCounts: { ...zeroCounts, COMPLETED: 1 },
        landedCommitSha: sha40,
        eventChainHead: { seq: 1, hash: sha64 },
        budgetSummary: budSummary,
        durationMs: 1200,
      }).status,
    ).toBe('COMPLETED');

    expect(
      DoctorReport.parse({
        ok: true,
        platform: process.platform,
        nodeVersion: process.version,
        isolationTier: 'T1_RESTRICTED_ENV',
        checks: [{ id: 'sqlite', label: 'node:sqlite WAL + FTS5', status: 'PASS', detail: '3.50.4' }],
        discoveredAgents: [
          { adapterId: 'mock', installed: true, executablePath: null, version: '0.1.0', isDemoOrTestOnly: true },
        ],
        checkedAt: now,
      }).ok,
    ).toBe(true);

    expect(
      InitResult.parse({
        projectId: projId,
        rootDir: 'D:/tu-kiem-tien/NexaForge',
        configPath: '.nexaforge/config.json',
        databasePath: '.nexaforge/state/nexaforge.db',
        isGitRepo: true,
        defaultBranch: 'main',
        isolationTier: 'T1_RESTRICTED_ENV',
        createdAt: now,
      }).isGitRepo,
    ).toBe(true);
  });
});
