// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newId, RoutingDecision, TaskSpec, type AgentId, type TaskId } from '@nexaforge/contracts';
import {
  closeDatabase,
  createRepositories,
  EventStore,
  openDatabase,
  type NexaDatabase,
} from '@nexaforge/database';
import { createEventBus } from '@nexaforge/event-bus';
import { createBenchmarkEngine } from '@nexaforge/benchmark';
import { createAgentProfileRegistry, type AgentProfileRegistry } from '@nexaforge/registry';
import {
  createForgeRouter,
  estimateTaskCostUsd,
  ForgeRouter,
  inferTaskComplexity,
  routeTask,
  ROUTING_DIMENSIONS,
  selectFallbackAgent,
} from '../src/index.js';

function buildCodeChangeSpec(overrides?: Partial<Record<string, unknown>>): TaskSpec {
  return TaskSpec.parse({
    title: 'Fix discount rounding logic',
    goal: 'Ensure cart discount rounds half-even in integer cents without regressions.',
    kind: 'CODE_CHANGE',
    priority: 70,
    riskTier: 'MEDIUM',
    category: 'BUG_FIX',
    key: 'fix-discount',
    ownership: {
      write: ['src/pricing.ts'],
      read: ['**'],
    },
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
    permissions: ['fs:read', 'fs:write', 'proc:exec'],
    ...overrides,
  });
}

describe('@nexaforge/router — 11-dimension scoring, modes, hard filters, S5 fallback & SQLite explainability', () => {
  let tmpDir: string;
  let nexaDb: NexaDatabase;
  let eventStore: EventStore;
  let registry: AgentProfileRegistry;
  let router: ForgeRouter;
  let fakeNowMs: number;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-router-test-'));
    nexaDb = openDatabase(path.join(tmpDir, 'nexaforge.db'));
    eventStore = new EventStore(nexaDb);
    fakeNowMs = Date.parse('2026-12-04T19:15:00.000Z');
    registry = createAgentProfileRegistry({
      db: nexaDb,
      now: () => fakeNowMs,
    });
    router = createForgeRouter({
      db: nexaDb,
      registry,
      eventStore,
      eventBus: createEventBus(),
      allowMock: false,
      now: () => fakeNowMs,
    });
  });

  afterEach(() => {
    closeDatabase(nexaDb);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('applies neutral UNRATED priors across seeded profiles, excludes mock in prod, and blocks unsupported capabilities', () => {
    registry.seedDefaultProfiles({ includeMock: true });
    const spec = buildCodeChangeSpec();
    const taskId = newId('task', fakeNowMs);

    const r1 = router.routeTask({ taskId, spec, allowMock: false });
    const r2 = router.routeTask({ taskId, spec, allowMock: false });
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    if (!r1.ok || !r2.ok) return;

    // Deterministic: identical inputs produce identical digest & winner
    expect(r1.value.decision.inputsDigest).toBe(r2.value.decision.inputsDigest);
    expect(r1.value.decision.chosenAgentId).toBe(r2.value.decision.chosenAgentId);
    expect(RoutingDecision.parse(r1.value.decision)).toEqual(r1.value.decision);

    // Every candidate has all 11 dimensions evaluated and UNRATED benchmarkScore = 0.50
    expect(r1.value.candidates.length).toBeGreaterThanOrEqual(5);
    for (const cand of r1.value.candidates) {
      expect(Object.keys(cand.dimensions)).toEqual([...ROUTING_DIMENSIONS]);
      expect(cand.dimensions.benchmarkScore.provenance).toBe('UNRATED');
      expect(cand.dimensions.benchmarkScore.score).toBe(0.5);
    }

    // Mock was disqualified due to allowMock=false, and Ollama was disqualified due to workingDirectory=UNSUPPORTED on CODE_CHANGE
    const disqCodes = r1.value.disqualifiedCandidates.map((d) => `${d.adapterId}:${d.filterCode}`);
    expect(disqCodes).toContain('mock:MOCK_DISALLOWED_IN_PROD');
    expect(disqCodes).toContain('ollama:MISSING_REQUIRED_CAPABILITY');

    // Analysis task under LOCAL_ONLY policy selects Ollama!
    const analysisSpec = TaskSpec.parse({
      title: 'Analyze module structure',
      goal: 'Summarize architecture invariants',
      kind: 'ANALYSIS',
      category: 'CODE_ANALYSIS',
      key: 'analyze-arch',
      acceptanceCriteria: [
        { id: 'AC-1', type: 'FILE_EXISTS', description: 'README exists', path: 'README.md' },
      ],
      verification: { commands: [{ bin: 'node', args: ['-v'] }] },
      permissions: ['fs:read'],
    });
    const localRes = router.routeTask({
      taskId: newId('task', fakeNowMs + 5),
      spec: analysisSpec,
      policy: {
        name: 'COST_FIRST',
        weights: {
          cost: 0.5,
          capabilityFit: 0.2,
          reliability: 0.15,
          quality: 0.1,
          latency: 0.05,
          loadHeadroom: 0,
        },
        hardRules: [{ rule: 'LOCAL_ONLY' }],
      },
      allowMock: false,
    });
    expect(localRes.ok).toBe(true);
    if (localRes.ok) {
      expect(localRes.value.chosenProfile?.profile.adapterId).toBe('ollama');
    }
  });

  it('differentiates QUALITY_FIRST vs COST_FIRST vs BALANCED vs CUSTOM policies deterministically', () => {
    const premiumAgent = registry.upsertProfile({
      id: newId('agent', fakeNowMs + 10),
      displayName: 'Premium Deep Architect',
      adapterId: 'claude-code',
      provider: 'anthropic',
      costModel: {
        inputUsdPerMTok: 15,
        outputUsdPerMTok: 75,
        flatUsdPerTask: null,
        provenance: 'USER_CONFIGURED',
      },
      quotaState: 'OK',
    });

    const budgetAgent = registry.upsertProfile({
      id: newId('agent', fakeNowMs + 11),
      displayName: 'Fast Economy Coder',
      adapterId: 'gemini',
      provider: 'google-gemini',
      costModel: {
        inputUsdPerMTok: 0.25,
        outputUsdPerMTok: 1.0,
        flatUsdPerTask: null,
        provenance: 'USER_CONFIGURED',
      },
      quotaState: 'OK',
    });

    // Seed 10 MEASURED runs on each: Premium = 10/10 (100%, 4000ms), Budget = 6/10 (60%, 2 reworks, 800ms)
    for (let i = 0; i < 10; i += 1) {
      registry.recordRunOutcome({
        agentId: premiumAgent.profile.id,
        category: 'BUG_FIX',
        outcome: 'SUCCESS',
        durationMs: 4000,
      });
      registry.recordRunOutcome({
        agentId: budgetAgent.profile.id,
        category: 'BUG_FIX',
        outcome: i < 6 ? 'SUCCESS' : i < 8 ? 'REWORK' : 'FAILED',
        durationMs: 800,
      });
    }

    const spec = buildCodeChangeSpec();
    const tid = newId('task', fakeNowMs + 20);

    const qFirst = router.routeTask({ taskId: tid, spec, policy: 'QUALITY_FIRST' });
    const cFirst = router.routeTask({ taskId: tid, spec, policy: 'COST_FIRST' });
    const balanced = router.routeTask({ taskId: tid, spec, policy: 'BALANCED' });

    expect(qFirst.ok && cFirst.ok && balanced.ok).toBe(true);
    if (!qFirst.ok || !cFirst.ok || !balanced.ok) return;

    expect(qFirst.value.decision.chosenAgentId).toBe(premiumAgent.profile.id);
    expect(cFirst.value.decision.chosenAgentId).toBe(budgetAgent.profile.id);
    expect(balanced.value.decision.chosenAgentId).toBeDefined();

    // Custom policy registration + taskKind affinity override + invalid weight rejection
    const badCustom = router.registerCustomPolicy({
      id: 'bad-weights',
      policy: {
        name: 'CUSTOM',
        customId: 'bad-weights',
        weights: {
          quality: 0.8,
          reliability: 0.8,
          cost: 0,
          latency: 0,
          capabilityFit: 0,
          loadHeadroom: 0,
        },
        hardRules: [],
      },
    });
    expect(badCustom.ok).toBe(false);
    if (!badCustom.ok) expect(badCustom.error.code).toBe('E_VALIDATION');

    expect(router.routeTask({ taskId: tid, spec, policy: 'CUSTOM' }).ok).toBe(false);
    expect(
      router.routeTask({ taskId: tid, spec, policy: 'CUSTOM', customPolicyId: 'missing-pol' }).ok,
    ).toBe(false);

    const regOk = router.registerCustomPolicy({
      id: 'latency-affinity',
      policy: {
        name: 'CUSTOM',
        customId: 'latency-affinity',
        weights: {
          latency: 0.6,
          capabilityFit: 0.25,
          cost: 0.15,
          quality: 0,
          reliability: 0,
          loadHeadroom: 0,
        },
        hardRules: [{ rule: 'MIN_BENCHMARK_SAMPLES', category: 'BUG_FIX', n: 5 }],
      },
      preferredAdaptersByTaskKind: { CODE_CHANGE: ['gemini'] },
      preferredAdaptersByRole: { AUTHOR: ['gemini'] },
    });
    expect(regOk.ok).toBe(true);

    const customRouted = router.routeTask({
      taskId: tid,
      spec,
      policy: 'CUSTOM',
      customPolicyId: 'latency-affinity',
    });
    expect(customRouted.ok).toBe(true);
    if (customRouted.ok) {
      expect(customRouted.value.decision.chosenAgentId).toBe(budgetAgent.profile.id);
      expect(customRouted.value.decision.customPolicyId).toBe('latency-affinity');
    }
  });

  it('enforces all hard safety, risk, permission, budget, capacity, and reviewer-independence filters', () => {
    const author = registry.upsertProfile({
      id: newId('agent', fakeNowMs + 30),
      displayName: 'Author Codex',
      adapterId: 'codex',
      provider: 'openai',
      maxRiskTier: 'MEDIUM',
      allowedPermissions: ['fs:read', 'fs:write', 'proc:exec'],
      costModel: { flatUsdPerTask: 0.5, provenance: 'USER_CONFIGURED' },
      maxConcurrent: 1,
    });
    const sameProviderReviewer = registry.upsertProfile({
      id: newId('agent', fakeNowMs + 31),
      displayName: 'OpenAI Reviewer 2',
      adapterId: 'codex',
      provider: 'openai',
      roles: ['REVIEWER'],
    });
    const crossProviderReviewer = registry.upsertProfile({
      id: newId('agent', fakeNowMs + 32),
      displayName: 'Antigravity Independent Reviewer',
      adapterId: 'antigravity',
      provider: 'google-antigravity',
      roles: ['REVIEWER'],
    });
    const unhealthyAgent = registry.upsertProfile({
      id: newId('agent', fakeNowMs + 33),
      displayName: 'Broken CLI',
      adapterId: 'opencode',
      provider: 'opencode',
      healthy: false,
    });
    const uninstalledAgent = registry.upsertProfile({
      id: newId('agent', fakeNowMs + 34),
      displayName: 'Missing CLI',
      adapterId: 'cursor',
      provider: 'cursor',
      installed: false,
    });
    const disabledAgent = registry.upsertProfile({
      id: newId('agent', fakeNowMs + 35),
      displayName: 'Disabled CLI',
      adapterId: 'gemini',
      provider: 'google-gemini',
      enabled: false,
    });

    // 1. CRITICAL risk exceeds author's MEDIUM ceiling, and net:outbound exceeds permission ceiling
    const highRiskSpec = buildCodeChangeSpec({
      riskTier: 'CRITICAL',
      permissions: ['fs:read', 'fs:write', 'proc:exec', 'net:outbound'],
      acceptanceCriteria: [
        { id: 'AC-1', type: 'FILE_EXISTS', description: 'a', path: 'a.ts' },
        { id: 'AC-2', type: 'FILE_EXISTS', description: 'b', path: 'b.ts' },
        { id: 'AC-3', type: 'FILE_EXISTS', description: 'c', path: 'c.ts' },
        { id: 'AC-4', type: 'FILE_EXISTS', description: 'd', path: 'd.ts' },
      ],
      ownership: { write: ['a.ts', 'b.ts', 'c.ts', 'd.ts'], read: ['**'] },
    });
    expect(inferTaskComplexity(highRiskSpec)).toBe('HIGH');

    const blockedRes = router.routeTask({
      taskId: newId('task', fakeNowMs + 40),
      spec: highRiskSpec,
    });
    expect(blockedRes.ok).toBe(true);
    if (blockedRes.ok) {
      expect(blockedRes.value.decision.chosenAgentId).toBeNull();
      const byId = new Map(blockedRes.value.disqualifiedCandidates.map((d) => [d.agentId, d.filterCode]));
      expect(byId.get(author.profile.id)).toBe('RISK_TIER_EXCEEDED');
      expect(byId.get(unhealthyAgent.profile.id)).toBe('ADAPTER_UNHEALTHY');
      expect(byId.get(uninstalledAgent.profile.id)).toBe('ADAPTER_NOT_INSTALLED');
      expect(byId.get(disabledAgent.profile.id)).toBe('PROFILE_DISABLED');
    }

    // 2. Permission ceiling check (MEDIUM risk, but requires net:outbound)
    const netSpec = buildCodeChangeSpec({
      riskTier: 'MEDIUM',
      permissions: ['fs:read', 'fs:write', 'net:outbound'],
    });
    const permRes = router.routeTask({ taskId: newId('task', fakeNowMs + 41), spec: netSpec });
    expect(permRes.ok).toBe(true);
    if (permRes.ok) {
      const authorDisq = permRes.value.disqualifiedCandidates.find(
        (d) => d.agentId === author.profile.id,
      );
      expect(authorDisq?.filterCode).toBe('PERMISSION_CEILING_EXCEEDED');
    }

    // 3. Budget hard cap & concurrency capacity checks
    const normalSpec = buildCodeChangeSpec({ riskTier: 'LOW' });
    expect(estimateTaskCostUsd(author, 'LOW').costUsd).toBe(0.5);

    const budgetFail = router.routeTask({
      taskId: newId('task', fakeNowMs + 42),
      spec: normalSpec,
      remainingBudgetUsd: 0.1,
    });
    expect(budgetFail.ok && budgetFail.value.decision.chosenAgentId).toBeNull();

    const capFail = router.routeTask({
      taskId: newId('task', fakeNowMs + 43),
      spec: normalSpec,
      runningCountsByAgent: { [author.profile.id]: 1 },
    });
    expect(capFail.ok && capFail.value.decision.chosenAgentId).toBeNull();

    // 4. Independent REVIEWER blocks self-review and prefers cross-provider reviewer!
    const reviewSpec = TaskSpec.parse({
      title: 'Independent security & logic review',
      goal: 'Review diff against AC-1',
      kind: 'REVIEW',
      category: 'CODE_REVIEW',
      key: 'review-fix',
      acceptanceCriteria: [
        { id: 'AC-1', type: 'FILE_EXISTS', description: 'diff exists', path: 'src/pricing.ts' },
      ],
      verification: { commands: [{ bin: 'node', args: ['-v'] }] },
      permissions: ['fs:read'],
    });

    const revRes = routeTask(
      { db: nexaDb, registry, now: () => fakeNowMs },
      {
        taskId: newId('task', fakeNowMs + 44),
        spec: reviewSpec,
        authorAgentId: author.profile.id,
      },
    );
    expect(revRes.ok).toBe(true);
    if (revRes.ok) {
      // Cross-provider reviewer beats same-provider reviewer when both are UNRATED!
      expect(revRes.value.decision.chosenAgentId).toBe(crossProviderReviewer.profile.id);
      expect(
        revRes.value.candidates.some((c) => c.agentId === sameProviderReviewer.profile.id),
      ).toBe(true);
    }
  });

  it('S5: executes compliant provider quota cooldown fallback without bypassing limits, and persists decisions + events to SQLite', () => {
    const repos = createRepositories(nexaDb);
    const projectId = newId('proj', fakeNowMs);
    const runId = newId('wfr', fakeNowMs);
    const taskId: TaskId = newId('task', fakeNowMs + 1);
    const handoffId = newId('hof', fakeNowMs + 2);

    repos.projects.upsertProject({
      id: projectId,
      name: 'Sample Repo',
      rootRealpath: tmpDir,
      defaultBranch: 'main',
      nowIso: new Date(fakeNowMs).toISOString(),
    });
    repos.runs.createRun({
      id: runId,
      projectId,
      goal: 'Fix bug with fallback',
      baseBranch: 'main',
      baseCommitSha: 'a'.repeat(40),
      integrationBranch: `nexaforge/${runId}/integration`,
      startedAt: new Date(fakeNowMs).toISOString(),
    });

    const spec = buildCodeChangeSpec();
    repos.tasks.createTask({
      id: taskId,
      projectId,
      workflowRunId: runId,
      key: spec.key,
      spec,
      state: 'PLANNED',
      createdSeq: 1,
      createdAt: new Date(fakeNowMs).toISOString(),
    });

    const openaiA = registry.upsertProfile({
      id: newId('agent', fakeNowMs + 100),
      displayName: 'OpenAI Codex Primary',
      adapterId: 'codex',
      provider: 'openai',
      costModel: { flatUsdPerTask: 0.01, provenance: 'USER_CONFIGURED' },
    });
    const openaiB = registry.upsertProfile({
      id: newId('agent', fakeNowMs + 101),
      displayName: 'OpenAI Codex Secondary',
      adapterId: 'codex',
      provider: 'openai',
      costModel: { flatUsdPerTask: 0.02, provenance: 'USER_CONFIGURED' },
    });
    const agyFallback = registry.upsertProfile({
      id: newId('agent', fakeNowMs + 102),
      displayName: 'Antigravity Backup',
      adapterId: 'antigravity',
      provider: 'google-antigravity',
      costModel: { flatUsdPerTask: 0.05, provenance: 'USER_CONFIGURED' },
    });

    // Initial COST_FIRST route selects openaiA and persists to SQLite routing_decisions
    const first = router.routeTask({
      taskId,
      spec,
      policy: 'COST_FIRST',
      projectId,
      workflowRunId: runId,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.persisted).toBe(true);
    expect(first.value.decision.chosenAgentId).toBe(openaiA.profile.id);

    // S5: openaiA hits E_QUOTA_EXHAUSTED -> BOTH openaiA and openaiB enter provider cooldown; router selects agyFallback!
    fakeNowMs += 1_000;
    const fb = selectFallbackAgent(
      { db: nexaDb, registry, eventStore, now: () => fakeNowMs },
      {
        taskId,
        spec,
        policy: 'COST_FIRST',
        failedAgentId: openaiA.profile.id,
        reason: 'E_QUOTA_EXHAUSTED',
        retryAfterMs: 30 * 60_000,
        projectId,
        workflowRunId: runId,
        handoffId,
      },
    );
    expect(fb.ok).toBe(true);
    if (!fb.ok) return;

    expect(fb.value.cooldownApplied).toBe(true);
    expect(fb.value.affectedCooldownAgentIds).toEqual(
      expect.arrayContaining([openaiA.profile.id, openaiB.profile.id]),
    );
    expect(fb.value.routing.decision.chosenAgentId).toBe(agyFallback.profile.id);

    // REWORK fallback escalates COST_FIRST -> BALANCED and E_ADAPTER_UNAVAILABLE marks unhealthy
    fakeNowMs += 1_000;
    const reworkFb = router.selectFallbackAgent({
      taskId,
      spec,
      policy: 'COST_FIRST',
      failedAgentId: agyFallback.profile.id,
      reason: 'REWORK',
      projectId,
      workflowRunId: runId,
    });
    expect(reworkFb.ok).toBe(true);
    if (reworkFb.ok) {
      expect(reworkFb.value.escalatedPolicy).toBe('BALANCED');
      expect(reworkFb.value.routing.decision.chosenAgentId).toBeNull(); // openai cooled down + agy excluded
    }

    const unavailAgent: AgentId = agyFallback.profile.id;
    const unavailFb = router.selectFallbackAgent({
      taskId,
      spec,
      failedAgentId: unavailAgent,
      reason: 'E_ADAPTER_UNAVAILABLE',
    });
    expect(unavailFb.ok).toBe(true);
    expect(registry.getProfile(unavailAgent)?.healthy).toBe(false);

    // Verify SQLite routing_decisions history + EventStore tamper-free hash chain!
    const history = router.listDecisionsForTask(taskId);
    expect(history.length).toBeGreaterThanOrEqual(3);
    expect(router.getDecisionById(first.value.decisionId)?.chosenAgentId).toBe(openaiA.profile.id);
    expect(router.getDecisionById('nonexistent')).toBeNull();

    const chainCheck = eventStore.verifyEventChain();
    expect(chainCheck.valid).toBe(true);
    const events = eventStore.listEvents({ taskId });
    expect(events.map((e) => e.type)).toEqual(
      expect.arrayContaining(['ROUTING_DECIDED', 'ROUTER_FALLBACK']),
    );
  });

  it('covers policy hardRules (ALLOW/DENY_PROVIDERS, MAX_ESTIMATED_COST_USD, REQUIRE_CAPABILITY), pinnedAgentId, DEMO mode, and CRASH/TIMEOUT fallbacks', () => {
    const a1 = registry.upsertProfile({
      id: newId('agent', fakeNowMs + 200),
      displayName: 'OpenAI Agent',
      adapterId: 'codex',
      provider: 'openai',
      costModel: { flatUsdPerTask: 0.2, provenance: 'USER_CONFIGURED' },
      quotaState: 'LOW',
    });
    const a2 = registry.upsertProfile({
      id: newId('agent', fakeNowMs + 201),
      displayName: 'Anthropic Agent',
      adapterId: 'claude-code',
      provider: 'anthropic',
      costModel: { flatUsdPerTask: 0.05, provenance: 'MEASURED' },
      capabilities: { nativeWorktree: 'UNSUPPORTED' },
      quotaState: 'OK',
    });

    // Record INSUFFICIENT_DATA (2 runs) on a1 and DEMO runs on a2
    registry.recordRunOutcome({
      agentId: a1.profile.id,
      category: 'BUG_FIX',
      outcome: 'SUCCESS',
      durationMs: 1200,
    });
    registry.recordRunOutcome({
      agentId: a2.profile.id,
      category: 'BUG_FIX',
      outcome: 'SUCCESS',
      durationMs: 900,
      isDemo: true,
    });

    const spec = buildCodeChangeSpec();
    const tid = newId('task', fakeNowMs + 210);

    // Inline policy with ALLOW_PROVIDERS, DENY_PROVIDERS, MAX_ESTIMATED_COST_USD, REQUIRE_CAPABILITY
    const inlineFiltered = router.routeTask({
      taskId: tid,
      spec,
      isDemoMode: true,
      policy: {
        name: 'BALANCED',
        weights: {
          quality: 0.3,
          cost: 0.25,
          reliability: 0.2,
          capabilityFit: 0.15,
          latency: 0.05,
          loadHeadroom: 0.05,
        },
        hardRules: [
          { rule: 'ALLOW_PROVIDERS', providers: ['openai', 'anthropic'] },
          { rule: 'MAX_ESTIMATED_COST_USD', value: 0.1 },
        ],
      },
    });
    expect(inlineFiltered.ok).toBe(true);
    if (inlineFiltered.ok) {
      expect(inlineFiltered.value.decision.chosenAgentId).toBe(a2.profile.id);
      expect(inlineFiltered.value.candidates[0]?.dimensions.benchmarkScore.provenance).toBe('DEMO');
    }

    const denyFiltered = router.routeTask({
      taskId: tid,
      spec,
      policy: {
        name: 'BALANCED',
        weights: {
          quality: 0.3,
          cost: 0.25,
          reliability: 0.2,
          capabilityFit: 0.15,
          latency: 0.05,
          loadHeadroom: 0.05,
        },
        hardRules: [
          { rule: 'DENY_PROVIDERS', providers: ['openai'] },
          { rule: 'REQUIRE_CAPABILITY', capability: 'nativeWorktree' },
        ],
      },
    });
    expect(denyFiltered.ok && denyFiltered.value.decision.chosenAgentId).toBeNull();

    // Pinned agent + CRASH / TIMEOUT fallback
    const pinnedSpec = buildCodeChangeSpec({
      routing: { policy: 'BALANCED', pinnedAgentId: a1.profile.id, excludedAgentIds: [] },
    });
    const pinnedRes = router.routeTask({ taskId: tid, spec: pinnedSpec });
    expect(pinnedRes.ok && pinnedRes.value.decision.chosenAgentId).toBe(a1.profile.id);

    const crashFb = router.selectFallbackAgent({
      taskId: tid,
      spec,
      policy: 'BALANCED',
      failedAgentId: a1.profile.id,
      reason: 'E_PROCESS_CRASHED',
    });
    expect(crashFb.ok && crashFb.value.routing.decision.chosenAgentId).toBe(a2.profile.id);

    const timeoutFb = router.selectFallbackAgent({
      taskId: tid,
      spec,
      policy: 'QUALITY_FIRST',
      failedAgentId: a1.profile.id,
      priorFailedAgentIds: [a2.profile.id],
      reason: 'E_TIMEOUT',
    });
    expect(timeoutFb.ok && timeoutFb.value.routing.decision.chosenAgentId).toBeNull();

    // Invalid inline policy rejected cleanly on both routeTask & selectFallbackAgent
    const badInline = router.routeTask({
      taskId: tid,
      spec,
      policy: {
        name: 'BALANCED',
        weights: {
          quality: 0.9,
          cost: 0.9,
          reliability: 0,
          capabilityFit: 0,
          latency: 0,
          loadHeadroom: 0,
        },
        hardRules: [],
      },
    });
    expect(badInline.ok).toBe(false);

    const badFb = router.selectFallbackAgent({
      taskId: tid,
      spec,
      failedAgentId: a1.profile.id,
      reason: 'REWORK',
      policy: {
        name: 'BALANCED',
        weights: {
          quality: 0.9,
          cost: 0.9,
          reliability: 0,
          capabilityFit: 0,
          latency: 0,
          loadHeadroom: 0,
        },
        hardRules: [],
      },
    });
    expect(badFb.ok).toBe(false);

    // REWORK escalates BALANCED -> QUALITY_FIRST, and inline valid policy passes through selectFallbackAgent
    const balToQual = router.selectFallbackAgent({
      taskId: tid,
      spec,
      policy: 'BALANCED',
      failedAgentId: a1.profile.id,
      reason: 'REWORK',
      persist: false,
    });
    expect(balToQual.ok && balToQual.value.escalatedPolicy).toBe('QUALITY_FIRST');

    const inlineFb = router.selectFallbackAgent({
      taskId: tid,
      spec,
      failedAgentId: a1.profile.id,
      reason: 'E_TIMEOUT',
      policy: {
        name: 'CUSTOM',
        customId: 'headroom-tiebreak',
        weights: {
          quality: 0,
          cost: 0,
          reliability: 0,
          capabilityFit: 0,
          latency: 0,
          loadHeadroom: 1,
        },
        hardRules: [],
      },
      persist: false,
    });
    expect(inlineFb.ok).toBe(true);

    // Tie-break coverage: identical totalScore (1.0 on loadHeadroom=1) broken by qualityConfidence & crossProviderReviewer
    const a3 = registry.upsertProfile({
      id: newId('agent', fakeNowMs + 202),
      displayName: 'Measured Tiebreaker',
      adapterId: 'antigravity',
      provider: 'google-antigravity',
      roles: ['AUTHOR', 'REVIEWER'],
      quotaState: 'OK',
    });
    for (let i = 0; i < 6; i += 1) {
      registry.recordRunOutcome({
        agentId: a3.profile.id,
        category: 'BUG_FIX',
        outcome: 'SUCCESS',
        durationMs: 1000,
      });
    }
    const medSpec = buildCodeChangeSpec({
      riskTier: 'LOW',
      ownership: { write: ['src/a.ts', 'src/b.ts'], read: ['**'] },
      acceptanceCriteria: [
        { id: 'AC-1', type: 'FILE_EXISTS', description: 'a', path: 'src/a.ts' },
        { id: 'AC-2', type: 'FILE_EXISTS', description: 'b', path: 'src/b.ts' },
      ],
    });
    expect(inferTaskComplexity(medSpec)).toBe('MEDIUM');

    const tieRes = router.routeTask({
      taskId: tid,
      spec: medSpec,
      persist: false,
      policy: {
        name: 'CUSTOM',
        customId: 'pure-headroom',
        weights: {
          quality: 0,
          cost: 0,
          reliability: 0,
          capabilityFit: 0,
          latency: 0,
          loadHeadroom: 1,
        },
        hardRules: [],
      },
    });
    expect(tieRes.ok && tieRes.value.decision.chosenAgentId).toBe(a3.profile.id);

    const revTieSpec = TaskSpec.parse({
      title: 'Review tiebreak',
      goal: 'Check cross-provider tiebreak when capabilityFit weight is 0',
      kind: 'REVIEW',
      category: 'CODE_REVIEW',
      key: 'rev-tie',
      acceptanceCriteria: [{ id: 'AC-1', type: 'FILE_EXISTS', description: 'a', path: 'a.ts' }],
      verification: { commands: [{ bin: 'node', args: ['-v'] }] },
      permissions: ['fs:read'],
    });
    registry.upsertProfile({
      id: newId('agent', fakeNowMs + 203),
      displayName: 'Same Provider Reviewer',
      adapterId: 'codex',
      provider: 'openai',
      roles: ['REVIEWER'],
      quotaState: 'OK',
    });
    const revTie = router.routeTask({
      taskId: tid,
      spec: revTieSpec,
      authorAgentId: a1.profile.id,
      persist: false,
      policy: {
        name: 'CUSTOM',
        customId: 'pure-headroom-rev',
        weights: {
          quality: 0,
          cost: 0,
          reliability: 0,
          capabilityFit: 0,
          latency: 0,
          loadHeadroom: 1,
        },
        hardRules: [],
      },
    });
    expect(revTie.ok && revTie.value.chosenProfile?.profile.provider).not.toBe('openai');
  });

  it('integrates live @nexaforge/benchmark SQLite scores while strictly ignoring DEMO runs in production routing', () => {
    const benchEngine = createBenchmarkEngine({
      db: nexaDb,
      now: () => fakeNowMs,
    });
    expect(router.getBenchmarkEngine()).toBeDefined();

    const demoOnlyAgent = registry.upsertProfile({
      id: newId('agent', fakeNowMs + 301),
      displayName: 'Demo-Only Agent',
      adapterId: 'gemini',
      provider: 'google-gemini',
      quotaState: 'OK',
    });
    const measuredStarAgent = registry.upsertProfile({
      id: newId('agent', fakeNowMs + 302),
      displayName: 'Measured Star Agent',
      adapterId: 'codex',
      provider: 'openai',
      quotaState: 'OK',
    });

    // Seed 13 DEMO runs onto demoOnlyAgent -> MUST be ignored when allowDemoBenchmarks=false!
    expect(benchEngine.seedDemoRunsToDatabase([demoOnlyAgent.profile.id]).ok).toBe(true);

    const spec = buildCodeChangeSpec();
    const tid = newId('task', fakeNowMs + 310);

    const prodCheck = router.routeTask({
      taskId: tid,
      spec,
      policy: 'QUALITY_FIRST',
      allowDemoBenchmarks: false,
      persist: false,
    });
    expect(prodCheck.ok).toBe(true);
    if (prodCheck.ok) {
      const demoCand = prodCheck.value.candidates.find(
        (c) => c.agentId === demoOnlyAgent.profile.id,
      );
      expect(demoCand?.dimensions.benchmarkScore.provenance).toBe('UNRATED');
      expect(demoCand?.dimensions.benchmarkScore.score).toBe(0.5);
    }

    // With allowDemoBenchmarks=true, DEMO provenance is surfaced explicitly
    const demoAllowed = router.routeTask({
      taskId: tid,
      spec,
      policy: 'QUALITY_FIRST',
      allowDemoBenchmarks: true,
      persist: false,
    });
    expect(demoAllowed.ok).toBe(true);
    if (demoAllowed.ok) {
      const demoCand = demoAllowed.value.candidates.find(
        (c) => c.agentId === demoOnlyAgent.profile.id,
      );
      expect(demoCand?.dimensions.benchmarkScore.provenance).toBe('DEMO');
    }

    // Record 6 real MEASURED runs in ForgeBenchmarkEngine on measuredStarAgent (with MEASURED cost & duration)
    for (let i = 0; i < 6; i += 1) {
      fakeNowMs += 200;
      benchEngine.recordBenchmarkRun({
        caseId: 'bench-debugging-01',
        category: 'DEBUGGING',
        agentId: measuredStarAgent.profile.id,
        adapterVersion: '0.166.0',
        model: 'o3',
        durationMs: 900,
        finalDecision: 'ACCEPT',
        verificationLevel: 'INDEPENDENTLY_VERIFIED',
        usage: {
          inputTokens: 3000,
          outputTokens: 900,
          costUsd: 0.018,
          wallMs: 900,
          provenance: 'MEASURED',
          source: 'ADAPTER_REPORTED',
        },
      });
    }

    // MIN_BENCHMARK_SAMPLES hard rule accepts measuredStarAgent (6 real runs) and rejects demoOnlyAgent (0 real runs)!
    const minSampleRoute = router.routeTask({
      taskId: tid,
      spec,
      allowDemoBenchmarks: true,
      persist: false,
      policy: {
        name: 'QUALITY_FIRST',
        weights: {
          quality: 0.55,
          reliability: 0.2,
          capabilityFit: 0.15,
          latency: 0.05,
          cost: 0.05,
          loadHeadroom: 0,
        },
        hardRules: [{ rule: 'MIN_BENCHMARK_SAMPLES', category: 'BUG_FIX', n: 5 }],
      },
    });
    expect(minSampleRoute.ok).toBe(true);
    if (minSampleRoute.ok) {
      expect(minSampleRoute.value.decision.chosenAgentId).toBe(measuredStarAgent.profile.id);
      expect(minSampleRoute.value.candidates[0]?.dimensions.benchmarkScore.provenance).toBe(
        'MEASURED',
      );
      expect(minSampleRoute.value.candidates[0]?.costProvenance).toBe('MEASURED');
    }
  });
});
