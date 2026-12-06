// SPDX-License-Identifier: Apache-2.0
import {
  createBenchmarkEngine,
  type DetailedBenchmarkScore,
  type ForgeBenchmarkEngine,
} from '@nexaforge/benchmark';
import {
  BUILTIN_POLICIES,
  canonicalJson,
  createNexaError,
  err,
  newId,
  ok,
  RoutingDecision,
  RoutingPolicy,
  sha256Hex,
  type AgentId,
  type AgentRole,
  type NexaError,
  type Result,
  type RoutingPolicyName,
} from '@nexaforge/contracts';
import {
  canonicalJsonStringify,
  type EventStore,
  type NexaDatabase,
} from '@nexaforge/database';
import type { EventBus } from '@nexaforge/event-bus';
import {
  DEFAULT_MIN_MEASURED_SAMPLES,
  type AgentProfileRegistry,
  type RegisteredAgentEntry,
} from '@nexaforge/registry';
import {
  deriveRequiredCapabilities,
  evaluateHardFilters,
  inferRoleForTaskKind,
  inferTaskComplexity,
  scoreEligibleCandidates,
} from './scoring.js';
import type {
  CustomRoutingPolicyConfig,
  DisqualifiedCandidate,
  FallbackSelectionResult,
  FallbackTriggerReason,
  PersistedRoutingDecision,
  RouteTaskInput,
  RouteTaskOutput,
  SelectFallbackInput,
} from './types.js';

export interface ForgeRouterOptions {
  readonly db: NexaDatabase;
  readonly registry: AgentProfileRegistry;
  readonly benchmarkEngine?: ForgeBenchmarkEngine;
  readonly eventStore?: EventStore;
  readonly eventBus?: EventBus;
  readonly allowMock?: boolean;
  readonly allowDemoBenchmarks?: boolean;
  readonly now?: () => number;
}

function defaultAllowMockFromEnv(): boolean {
  const envMode = process.env['NEXAFORGE_ENV'];
  return envMode === 'test' || envMode === 'demo';
}

function escalatePolicyOnRework(current: RoutingPolicyName): RoutingPolicyName {
  if (current === 'COST_FIRST') return 'BALANCED';
  if (current === 'BALANCED') return 'QUALITY_FIRST';
  return current;
}

export class ForgeRouter {
  private readonly nexaDb: NexaDatabase;
  private readonly registry: AgentProfileRegistry;
  private readonly benchmarkEngine: ForgeBenchmarkEngine;
  private readonly eventStore: EventStore | undefined;
  private readonly eventBus: EventBus | undefined;
  private readonly defaultAllowMock: boolean;
  private readonly defaultAllowDemoBenchmarks: boolean;
  private readonly nowFn: () => number;
  private readonly customPolicies = new Map<string, CustomRoutingPolicyConfig>();

  public constructor(options: ForgeRouterOptions) {
    this.nexaDb = options.db;
    this.registry = options.registry;
    this.benchmarkEngine =
      options.benchmarkEngine ??
      createBenchmarkEngine({
        db: options.db,
        ...(options.now ? { now: options.now } : {}),
      });
    this.eventStore = options.eventStore;
    this.eventBus = options.eventBus;
    this.defaultAllowMock = options.allowMock ?? defaultAllowMockFromEnv();
    this.defaultAllowDemoBenchmarks = options.allowDemoBenchmarks ?? false;
    this.nowFn = options.now ?? (() => Date.now());
  }

  public getBenchmarkEngine(): ForgeBenchmarkEngine {
    return this.benchmarkEngine;
  }

  public registerCustomPolicy(
    config: CustomRoutingPolicyConfig,
  ): Result<CustomRoutingPolicyConfig, NexaError> {
    const parsed = RoutingPolicy.safeParse(config.policy);
    if (!parsed.success) {
      return err(
        createNexaError('E_VALIDATION', `Invalid custom RoutingPolicy '${config.id}': ${parsed.error.message}`, {
          details: { issues: parsed.error.issues },
        }),
      );
    }
    const normalized: CustomRoutingPolicyConfig = {
      ...config,
      policy: parsed.data,
    };
    this.customPolicies.set(config.id, normalized);
    return ok(normalized);
  }

  private resolvePolicy(
    input: RouteTaskInput,
  ): Result<{ policy: RoutingPolicy; customConfig: CustomRoutingPolicyConfig | null; customId: string | null }, NexaError> {
    const requested = input.policy ?? input.spec.routing.policy;

    if (typeof requested === 'object' && requested !== null) {
      const parsed = RoutingPolicy.safeParse(requested);
      if (!parsed.success) {
        return err(
          createNexaError('E_VALIDATION', `Invalid inline RoutingPolicy: ${parsed.error.message}`, {
            details: { issues: parsed.error.issues },
          }),
        );
      }
      const cid = parsed.data.customId ?? input.customPolicyId ?? input.spec.routing.customPolicyId ?? null;
      const registered = cid ? (this.customPolicies.get(cid) ?? null) : null;
      return ok({ policy: parsed.data, customConfig: registered, customId: cid });
    }

    if (requested === 'CUSTOM') {
      const cid = input.customPolicyId ?? input.spec.routing.customPolicyId ?? null;
      if (!cid) {
        return err(
          createNexaError('E_VALIDATION', 'RoutingPolicy CUSTOM requires customPolicyId'),
        );
      }
      const found = this.customPolicies.get(cid);
      if (!found) {
        return err(
          createNexaError('E_NOT_FOUND', `Custom routing policy not registered: ${cid}`),
        );
      }
      return ok({ policy: found.policy, customConfig: found, customId: cid });
    }

    const weights = BUILTIN_POLICIES[requested];
    const builtinPolicy = RoutingPolicy.parse({
      name: requested,
      weights,
      hardRules: [],
    });
    return ok({ policy: builtinPolicy, customConfig: null, customId: null });
  }

  public routeTask(input: RouteTaskInput): Result<RouteTaskOutput, NexaError> {
    const nowMs = this.nowFn();
    const decidedAt = new Date(nowMs).toISOString();
    const policyRes = this.resolvePolicy(input);
    if (!policyRes.ok) {
      return policyRes;
    }

    const { policy, customConfig, customId } = policyRes.value;
    const role: AgentRole = input.role ?? inferRoleForTaskKind(input.spec.kind);
    const complexity = inferTaskComplexity(input.spec);
    const requiredCapabilities = deriveRequiredCapabilities(input.spec, input.requiredCapabilities);
    const allowMock = input.allowMock ?? this.defaultAllowMock;
    const isDemoMode = input.isDemoMode ?? false;
    const allowDemoBenchmarks =
      input.allowDemoBenchmarks ?? (isDemoMode ? true : this.defaultAllowDemoBenchmarks);
    const minMeasuredSamples = input.minMeasuredSamples ?? DEFAULT_MIN_MEASURED_SAMPLES;
    const runningCountsByAgent = input.runningCountsByAgent ?? {};
    const remainingBudgetUsd = input.remainingBudgetUsd ?? null;
    const authorAgentId = input.authorAgentId ?? null;
    const authorProfile = authorAgentId ? this.registry.getProfile(authorAgentId) : null;
    const callerExcludedIds = new Set<string>(input.excludedAgentIds ?? []);

    const allProfiles = this.registry.listProfiles({ includeMock: true });
    const liveBenchmarkByAgent = new Map<string, DetailedBenchmarkScore>();
    for (const p of allProfiles) {
      liveBenchmarkByAgent.set(
        p.profile.id,
        this.benchmarkEngine.getCategoryScore(p.profile.id, input.spec.category, {
          includeDemo: allowDemoBenchmarks,
        }),
      );
    }

    const eligibleEntries: RegisteredAgentEntry[] = [];
    const disqualifiedCandidates: DisqualifiedCandidate[] = [];

    for (const entry of allProfiles) {
      const disq = evaluateHardFilters(entry, {
        spec: input.spec,
        role,
        requiredCapabilities,
        policy,
        runningCountsByAgent,
        remainingBudgetUsd,
        authorAgentId,
        callerExcludedIds,
        allowMock,
        complexity,
        tokenEstimate: input.tokenEstimate,
        minMeasuredSamples,
        liveBenchmarkByAgent,
        registry: this.registry,
        nowMs,
      });
      if (disq) {
        disqualifiedCandidates.push(disq);
      } else {
        eligibleEntries.push(entry);
      }
    }

    const scoredInternal = scoreEligibleCandidates({
      eligible: eligibleEntries,
      spec: input.spec,
      role,
      complexity,
      requiredCapabilities,
      policy,
      customConfig,
      runningCountsByAgent,
      authorProvider: authorProfile?.profile.provider ?? null,
      isDemoMode,
      allowDemoBenchmarks,
      liveBenchmarkByAgent,
      minMeasuredSamples,
      tokenEstimate: input.tokenEstimate,
    });

    const winner = scoredInternal[0] ?? null;
    const chosenProfile = winner ? this.registry.getProfile(winner.agentId) : null;

    const digestPayload = {
      taskId: input.taskId,
      specHash: sha256Hex(canonicalJson(input.spec)),
      role,
      policy,
      customId,
      requiredCapabilities,
      allowMock,
      isDemoMode,
      allowDemoBenchmarks,
      remainingBudgetUsd,
      authorAgentId,
      callerExcluded: [...callerExcludedIds].sort(),
      runningCountsByAgent,
      candidatesSnapshot: allProfiles.map((p) => ({
        id: p.profile.id,
        enabled: p.profile.enabled,
        installed: p.installed,
        healthy: p.healthy,
        quotaState: p.quotaState,
        cooldownActive: this.registry.isInCooldown(p, nowMs),
        costModel: p.profile.costModel,
        telemetryRuns: p.telemetry.totalRuns,
        telemetrySuccess: p.telemetry.successCount,
        telemetryRework: p.telemetry.reworkCount,
        catBench: p.categoryBenchmarks[input.spec.category] ?? null,
        liveBench: liveBenchmarkByAgent.get(p.profile.id) ?? null,
      })),
    };
    const inputsDigest = sha256Hex(canonicalJson(digestPayload));

    const explanation = winner
      ? `Selected ${chosenProfile?.profile.displayName ?? winner.agentId} (${winner.adapterId}, score=${winner.totalScore.toFixed(4)}) under ${policy.name}${customId ? `(${customId})` : ''} for ${input.spec.kind} [${complexity} complexity]; ${scoredInternal.length} eligible, ${disqualifiedCandidates.length} disqualified.`
      : `No eligible agent found under ${policy.name} for ${input.spec.kind} (${disqualifiedCandidates.length} candidates disqualified).`;

    const decision = RoutingDecision.parse({
      taskId: input.taskId,
      role,
      policy: policy.name,
      customPolicyId: customId,
      chosenAgentId: winner ? winner.agentId : null,
      ranked: scoredInternal.map((c) => ({
        agentId: c.agentId,
        total: c.totalScore,
        breakdown: [...c.breakdown],
      })),
      excluded: disqualifiedCandidates.map((d) => ({
        agentId: d.agentId,
        reason: d.contractReason,
        detail: `[${d.filterCode}] ${d.detail}`.slice(0, 300),
      })),
      inputsDigest,
      explanation: explanation.slice(0, 2000),
      decidedAt,
    });

    const decisionId = `rdec_${inputsDigest.slice(0, 12)}_${String(nowMs)}`;
    let persisted = false;

    if (input.persist !== false) {
      persisted = this.persistRoutingDecision(decisionId, decision, nowMs, input);
    }

    return ok({
      decisionId,
      decision,
      chosenProfile,
      complexity,
      requiredCapabilities,
      candidates: scoredInternal.map((s) => ({
        agentId: s.agentId,
        adapterId: s.adapterId,
        provider: s.provider,
        totalScore: s.totalScore,
        estimatedCostUsd: s.estimatedCostUsd,
        costProvenance: s.costProvenance,
        breakdown: s.breakdown,
        dimensions: s.dimensions,
      })),
      disqualifiedCandidates,
      persisted,
    });
  }

  private persistRoutingDecision(
    decisionId: string,
    decision: RoutingDecision,
    decidedAtMs: number,
    input: RouteTaskInput,
  ): boolean {
    const saved = this.nexaDb.withImmediateTransaction((db) => {
      const taskRow = db
        .prepare('SELECT id, project_id, workflow_run_id FROM tasks WHERE id = ?')
        .get(decision.taskId) as
        | { id: string; project_id: string; workflow_run_id: string }
        | undefined;
      if (!taskRow) {
        return null;
      }

      db.prepare(
        `INSERT INTO routing_decisions (
          id, task_id, role, policy, chosen_agent_id, decision_json, inputs_digest, decided_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        decisionId,
        decision.taskId,
        decision.role,
        decision.policy,
        decision.chosenAgentId,
        canonicalJsonStringify(decision),
        decision.inputsDigest,
        decidedAtMs,
      );

      return taskRow;
    });

    if (!saved) {
      return false;
    }

    if (this.eventStore) {
      const evt = this.eventStore.appendEvent({
        type: 'ROUTING_DECIDED',
        projectId: (input.projectId ?? saved.project_id) as RouteTaskInput['projectId'] & string,
        workflowRunId: input.workflowRunId ?? saved.workflow_run_id,
        taskId: decision.taskId,
        actor: { kind: 'SYSTEM', component: 'router' },
        payload: { decision },
        trust: 'CONTROL_PLANE',
        occurredAt: decision.decidedAt,
      });
      this.eventBus?.publish(evt);
    }

    return true;
  }

  /**
   * Compliant fallback selector (`S5`, `DATA_CONTRACTS.md` §6.5):
   * - On `E_QUOTA_EXHAUSTED`: marks the exhausted provider into a compliant cool-down window
   *   (`max(retryAfterMs, 15m)`) rather than retrying the same provider or bypassing limits.
   * - On `E_ADAPTER_UNAVAILABLE`: marks the adapter profile unhealthy and routes to an alternative.
   * - On `E_PROCESS_CRASHED` / `E_TIMEOUT`: excludes failed agent(s) for this fallback pass.
   * - On `REWORK`: escalates policy (`COST_FIRST -> BALANCED -> QUALITY_FIRST`) and prefers an alternative agent.
   */
  public selectFallbackAgent(
    input: SelectFallbackInput,
  ): Result<FallbackSelectionResult, NexaError> {
    let cooldownApplied = false;
    let cooldownUntil: string | null = null;
    let affectedCooldownAgentIds: AgentId[] = [];

    if (input.reason === 'E_QUOTA_EXHAUSTED') {
      const affected = this.registry.markQuotaCooldown({
        agentId: input.failedAgentId,
        scope: 'PROVIDER',
        retryAfterMs: input.retryAfterMs ?? null,
        cooldownMs: input.cooldownMs,
        reason: 'E_QUOTA_EXHAUSTED',
        quotaState: 'EXHAUSTED',
      });
      cooldownApplied = affected.length > 0;
      cooldownUntil = affected[0]?.cooldownUntil ?? null;
      affectedCooldownAgentIds = affected.map((a) => a.profile.id);
    } else if (input.reason === 'E_ADAPTER_UNAVAILABLE') {
      const cur = this.registry.getProfile(input.failedAgentId);
      if (cur) {
        this.registry.upsertProfile({
          id: cur.profile.id,
          displayName: cur.profile.displayName,
          adapterId: cur.profile.adapterId,
          provider: cur.profile.provider,
          healthy: false,
        });
      }
    }

    const excludedSet = new Set<AgentId>([
      input.failedAgentId,
      ...(input.priorFailedAgentIds ?? []),
      ...((input.excludedAgentIds ?? []) as readonly AgentId[]),
      ...affectedCooldownAgentIds,
    ]);

    const basePolicyName: RoutingPolicyName =
      typeof input.policy === 'string'
        ? input.policy
        : input.policy?.name ?? input.spec.routing.policy;

    const escalatedPolicyName: RoutingPolicyName =
      input.reason === 'REWORK' ? escalatePolicyOnRework(basePolicyName) : basePolicyName;

    const nextPolicy =
      typeof input.policy === 'object' && input.policy !== null
        ? input.policy
        : escalatedPolicyName;

    const routed = this.routeTask({
      ...input,
      policy: nextPolicy,
      excludedAgentIds: [...excludedSet],
    });
    if (!routed.ok) {
      return routed;
    }

    if (this.eventStore && input.projectId && input.handoffId) {
      const causeCode = input.reason === 'REWORK' ? 'E_VALIDATION' : input.reason;
      const evt = this.eventStore.appendEvent({
        type: 'ROUTER_FALLBACK',
        projectId: input.projectId,
        workflowRunId: input.workflowRunId ?? null,
        taskId: input.taskId,
        actor: { kind: 'SYSTEM', component: 'router' },
        payload: {
          fromAgentId: input.failedAgentId,
          toAgentId: routed.value.decision.chosenAgentId,
          causeCode,
          handoffId: input.handoffId,
          retryAfterMs: input.retryAfterMs ?? null,
        },
        trust: 'CONTROL_PLANE',
        occurredAt: routed.value.decision.decidedAt,
      });
      this.eventBus?.publish(evt);
    }

    return ok({
      reason: input.reason,
      failedAgentId: input.failedAgentId,
      cooldownApplied,
      cooldownUntil,
      affectedCooldownAgentIds,
      excludedAgentIds: [...excludedSet],
      escalatedPolicy: escalatedPolicyName,
      routing: routed.value,
    });
  }

  public getDecisionById(id: string): PersistedRoutingDecision | null {
    const row = this.nexaDb.db
      .prepare(
        `SELECT id, task_id, role, policy, chosen_agent_id, decision_json, inputs_digest, decided_at
           FROM routing_decisions WHERE id = ?`,
      )
      .get(id) as
      | {
          id: string;
          task_id: string;
          role: string;
          policy: string;
          chosen_agent_id: string | null;
          decision_json: string;
          inputs_digest: string;
          decided_at: number;
        }
      | undefined;

    if (!row) return null;
    const parsedDecision = RoutingDecision.parse(JSON.parse(row.decision_json));
    return {
      id: row.id,
      taskId: parsedDecision.taskId,
      role: parsedDecision.role,
      policy: parsedDecision.policy,
      chosenAgentId: parsedDecision.chosenAgentId,
      decision: parsedDecision,
      inputsDigest: row.inputs_digest,
      decidedAt: new Date(row.decided_at).toISOString(),
    };
  }

  public listDecisionsForTask(taskId: string): readonly PersistedRoutingDecision[] {
    const rows = this.nexaDb.db
      .prepare(
        `SELECT id FROM routing_decisions WHERE task_id = ? ORDER BY decided_at ASC, id ASC`,
      )
      .all(taskId) as Array<{ id: string }>;

    return rows
      .map((r) => this.getDecisionById(r.id))
      .filter((d): d is PersistedRoutingDecision => d !== null);
  }
}

export function createForgeRouter(options: ForgeRouterOptions): ForgeRouter {
  return new ForgeRouter(options);
}

export function routeTask(
  options: ForgeRouterOptions,
  input: RouteTaskInput,
): Result<RouteTaskOutput, NexaError> {
  return new ForgeRouter(options).routeTask(input);
}

export function selectFallbackAgent(
  options: ForgeRouterOptions,
  input: SelectFallbackInput,
): Result<FallbackSelectionResult, NexaError> {
  return new ForgeRouter(options).selectFallbackAgent(input);
}
