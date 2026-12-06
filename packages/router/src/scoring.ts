// SPDX-License-Identifier: Apache-2.0
import type { DetailedBenchmarkScore } from '@nexaforge/benchmark';
import type {
  AgentRole,
  CapabilityName,
  RoutingPolicy,
  ScoreBreakdownEntry,
  ScoreComponent,
  ScoreProvenance,
  TaskKind,
  TaskSpec,
} from '@nexaforge/contracts';
import {
  DEFAULT_MIN_MEASURED_SAMPLES,
  RISK_TIER_ORDINAL,
  type AgentProfileRegistry,
  type RegisteredAgentEntry,
} from '@nexaforge/registry';
import type {
  CandidateEvaluation,
  CustomRoutingPolicyConfig,
  DimensionEvaluation,
  DisqualifiedCandidate,
  RoutingDimension,
  TaskComplexity,
  TokenEstimateOverride,
} from './types.js';

const COMPLEXITY_TOKEN_BUDGETS: Readonly<
  Record<TaskComplexity, { readonly inputTokens: number; readonly outputTokens: number }>
> = {
  LOW: { inputTokens: 4_000, outputTokens: 1_500 },
  MEDIUM: { inputTokens: 12_000, outputTokens: 4_000 },
  HIGH: { inputTokens: 30_000, outputTokens: 10_000 },
} as const;

export function inferRoleForTaskKind(kind: TaskKind): AgentRole {
  if (kind === 'REVIEW') return 'REVIEWER';
  if (kind === 'ANALYSIS') return 'ANALYST';
  return 'AUTHOR';
}

/**
 * Deterministically derives task complexity (`LOW` | `MEDIUM` | `HIGH`) from structural TaskSpec facts.
 */
export function inferTaskComplexity(spec: TaskSpec): TaskComplexity {
  let points = 0;
  if (spec.ownership.write.length > 3) points += 2;
  else if (spec.ownership.write.length > 1) points += 1;

  if (spec.acceptanceCriteria.length >= 4) points += 2;
  else if (spec.acceptanceCriteria.length >= 2) points += 1;

  if (spec.verification.commands.length >= 3) points += 1;
  if (spec.goal.length >= 1_000) points += 1;

  if (spec.riskTier === 'CRITICAL') points += 3;
  else if (spec.riskTier === 'HIGH') points += 2;
  else if (spec.riskTier === 'MEDIUM') points += 1;

  if (points >= 4) return 'HIGH';
  if (points >= 2) return 'MEDIUM';
  return 'LOW';
}

export function deriveRequiredCapabilities(
  spec: TaskSpec,
  explicitRequired?: readonly CapabilityName[],
): readonly CapabilityName[] {
  const set = new Set<CapabilityName>(['nonInteractiveExecution']);
  const needsWorkspaceWrite =
    spec.kind === 'CODE_CHANGE' ||
    spec.kind === 'TEST_AUTHORING' ||
    spec.kind === 'DOCUMENTATION' ||
    spec.ownership.write.length > 0;
  if (needsWorkspaceWrite) {
    set.add('workingDirectory');
  }
  for (const cap of explicitRequired ?? []) {
    set.add(cap);
  }
  return [...set].sort();
}

export function derivePreferredCapabilities(
  spec: TaskSpec,
  complexity: TaskComplexity,
): readonly CapabilityName[] {
  const preferred: CapabilityName[] = [
    'streamingOutput',
    'structuredEvents',
    'cancellation',
    'artifactCollection',
  ];
  if (spec.kind === 'REVIEW' || spec.kind === 'ANALYSIS') {
    preferred.push('structuredFinalOutput');
  }
  if (complexity === 'HIGH' || spec.riskTier === 'HIGH' || spec.riskTier === 'CRITICAL') {
    preferred.push('toolPermissionControl');
  }
  return preferred;
}

export function estimateTaskCostUsd(
  entry: RegisteredAgentEntry,
  complexity: TaskComplexity,
  tokensOverride?: TokenEstimateOverride,
): { readonly costUsd: number | null; readonly provenance: ScoreProvenance; readonly note: string } {
  const cm = entry.profile.costModel;
  const tokens = tokensOverride ?? COMPLEXITY_TOKEN_BUDGETS[complexity];

  if (cm.flatUsdPerTask !== null) {
    const cost = Number(cm.flatUsdPerTask.toFixed(6));
    return {
      costUsd: cost,
      provenance: cm.provenance,
      note: `Flat ${cost.toFixed(4)} USD/task (${cm.provenance})`,
    };
  }

  if (cm.inputUsdPerMTok !== null && cm.outputUsdPerMTok !== null) {
    const raw =
      (tokens.inputTokens / 1_000_000) * cm.inputUsdPerMTok +
      (tokens.outputTokens / 1_000_000) * cm.outputUsdPerMTok;
    const cost = Number(raw.toFixed(6));
    const prov: ScoreProvenance = cm.provenance === 'MEASURED' ? 'MEASURED' : 'ESTIMATED';
    return {
      costUsd: cost,
      provenance: prov,
      note: `Estimated ${cost.toFixed(6)} USD for ${tokens.inputTokens}in/${tokens.outputTokens}out tokens (${cm.provenance} rates)`,
    };
  }

  return {
    costUsd: null,
    provenance: 'UNKNOWN',
    note: 'No token/task cost rates configured; neutral 0.50 prior applied',
  };
}

export interface HardFilterContext {
  readonly spec: TaskSpec;
  readonly role: AgentRole;
  readonly requiredCapabilities: readonly CapabilityName[];
  readonly policy: RoutingPolicy;
  readonly runningCountsByAgent: Readonly<Record<string, number>>;
  readonly remainingBudgetUsd: number | null;
  readonly authorAgentId: string | null;
  readonly callerExcludedIds: ReadonlySet<string>;
  readonly allowMock: boolean;
  readonly complexity: TaskComplexity;
  readonly tokenEstimate?: TokenEstimateOverride;
  readonly minMeasuredSamples: number;
  readonly liveBenchmarkByAgent?: ReadonlyMap<string, DetailedBenchmarkScore>;
  readonly registry: AgentProfileRegistry;
  readonly nowMs: number;
}

/**
 * Applies deterministic ordered hard eligibility filters (`DATA_CONTRACTS.md` §6.3 + Directive §6).
 * Returns `null` when eligible, or a `DisqualifiedCandidate` with exact reason when rejected.
 */
export function evaluateHardFilters(
  entry: RegisteredAgentEntry,
  ctx: HardFilterContext,
): DisqualifiedCandidate | null {
  const { profile } = entry;

  // 1. Enabled check
  if (!profile.enabled) {
    return {
      agentId: profile.id,
      adapterId: profile.adapterId,
      provider: profile.provider,
      contractReason: 'DISABLED',
      filterCode: 'PROFILE_DISABLED',
      detail: `Agent profile ${profile.displayName} is disabled`,
    };
  }

  // 2. Production mock guard
  if (profile.adapterId === 'mock' && !ctx.allowMock) {
    return {
      agentId: profile.id,
      adapterId: profile.adapterId,
      provider: profile.provider,
      contractReason: 'POLICY_RULE',
      filterCode: 'MOCK_DISALLOWED_IN_PROD',
      detail: 'Mock adapter is strictly excluded when allowMock=false (production mode)',
    };
  }

  // 3. Installed & Health checks
  if (!entry.installed) {
    return {
      agentId: profile.id,
      adapterId: profile.adapterId,
      provider: profile.provider,
      contractReason: 'NOT_INSTALLED',
      filterCode: 'ADAPTER_NOT_INSTALLED',
      detail: `Adapter ${profile.adapterId} executable is not installed on host`,
    };
  }

  if (!entry.healthy) {
    return {
      agentId: profile.id,
      adapterId: profile.adapterId,
      provider: profile.provider,
      contractReason: 'UNHEALTHY',
      filterCode: 'ADAPTER_UNHEALTHY',
      detail: `Adapter ${profile.adapterId} reported UNHEALTHY/UNAVAILABLE status`,
    };
  }

  // 4. Role match
  if (!profile.roles.includes(ctx.role)) {
    return {
      agentId: profile.id,
      adapterId: profile.adapterId,
      provider: profile.provider,
      contractReason: 'MISSING_ROLE',
      filterCode: 'ROLE_MISMATCH',
      detail: `Profile roles [${profile.roles.join(',')}] do not include required role ${ctx.role}`,
    };
  }

  // 5. Independent reviewer separation of duties
  if (ctx.role === 'REVIEWER' && ctx.authorAgentId !== null && profile.id === ctx.authorAgentId) {
    return {
      agentId: profile.id,
      adapterId: profile.adapterId,
      provider: profile.provider,
      contractReason: 'EXCLUDED',
      filterCode: 'SELF_REVIEW_FORBIDDEN',
      detail: `Independent REVIEWER cannot be the same agent (${profile.id}) that authored the change`,
    };
  }

  // 6. Pinned / excluded agent checks
  if (ctx.spec.routing.pinnedAgentId && ctx.spec.routing.pinnedAgentId !== profile.id) {
    return {
      agentId: profile.id,
      adapterId: profile.adapterId,
      provider: profile.provider,
      contractReason: 'EXCLUDED',
      filterCode: 'EXCLUDED_BY_CALLER_OR_PIN',
      detail: `Task is pinned to ${ctx.spec.routing.pinnedAgentId}`,
    };
  }

  if (
    ctx.callerExcludedIds.has(profile.id) ||
    ctx.spec.routing.excludedAgentIds.includes(profile.id)
  ) {
    return {
      agentId: profile.id,
      adapterId: profile.adapterId,
      provider: profile.provider,
      contractReason: 'EXCLUDED',
      filterCode: 'EXCLUDED_BY_CALLER_OR_PIN',
      detail: `Agent ${profile.id} is explicitly excluded for this routing pass`,
    };
  }

  // 7. Required capabilities (UNSUPPORTED and UNVERIFIED both fail per DATA_CONTRACTS.md §8.1)
  for (const reqCap of ctx.requiredCapabilities) {
    const capStatus = entry.capabilities[reqCap] ?? 'UNSUPPORTED';
    if (capStatus === 'UNSUPPORTED' || capStatus === 'UNVERIFIED') {
      return {
        agentId: profile.id,
        adapterId: profile.adapterId,
        provider: profile.provider,
        contractReason: 'MISSING_CAPABILITY',
        filterCode: 'MISSING_REQUIRED_CAPABILITY',
        detail: `Required capability '${reqCap}' is ${capStatus} on ${profile.adapterId}`,
      };
    }
  }

  // 8. Risk tier clearance (hard filter)
  if (RISK_TIER_ORDINAL[ctx.spec.riskTier] > RISK_TIER_ORDINAL[entry.maxRiskTier]) {
    return {
      agentId: profile.id,
      adapterId: profile.adapterId,
      provider: profile.provider,
      contractReason: 'POLICY_RULE',
      filterCode: 'RISK_TIER_EXCEEDED',
      detail: `Task riskTier ${ctx.spec.riskTier} exceeds profile maxRiskTier ${entry.maxRiskTier}`,
    };
  }

  // 9. Permission ceiling (hard filter)
  const missingPerm = ctx.spec.permissions.find((p) => !entry.allowedPermissions.includes(p));
  if (missingPerm !== undefined) {
    return {
      agentId: profile.id,
      adapterId: profile.adapterId,
      provider: profile.provider,
      contractReason: 'POLICY_RULE',
      filterCode: 'PERMISSION_CEILING_EXCEEDED',
      detail: `Task requires permission '${missingPerm}' outside profile ceiling [${entry.allowedPermissions.join(',')}]`,
    };
  }

  // 10. Quota cooldown / exhaustion (hard filter)
  if (ctx.registry.isInCooldown(entry, ctx.nowMs)) {
    return {
      agentId: profile.id,
      adapterId: profile.adapterId,
      provider: profile.provider,
      contractReason: 'QUOTA_EXHAUSTED',
      filterCode: entry.cooldownUntil ? 'QUOTA_COOLDOWN_ACTIVE' : 'QUOTA_EXHAUSTED',
      detail: entry.cooldownUntil
        ? `Provider/agent in compliant quota cooldown until ${entry.cooldownUntil}`
        : `Provider/agent quota state is EXHAUSTED`,
    };
  }

  // 11. Policy hard rules
  const costEst = estimateTaskCostUsd(entry, ctx.complexity, ctx.tokenEstimate);
  for (const hr of ctx.policy.hardRules) {
    if (hr.rule === 'REQUIRE_CAPABILITY') {
      const st = entry.capabilities[hr.capability] ?? 'UNSUPPORTED';
      if (st === 'UNSUPPORTED' || st === 'UNVERIFIED') {
        return {
          agentId: profile.id,
          adapterId: profile.adapterId,
          provider: profile.provider,
          contractReason: 'MISSING_CAPABILITY',
          filterCode: 'MISSING_REQUIRED_CAPABILITY',
          detail: `Policy REQUIRE_CAPABILITY(${hr.capability}) failed (${st})`,
        };
      }
    } else if (hr.rule === 'MAX_ESTIMATED_COST_USD') {
      if (costEst.costUsd !== null && costEst.costUsd > hr.value) {
        return {
          agentId: profile.id,
          adapterId: profile.adapterId,
          provider: profile.provider,
          contractReason: 'POLICY_RULE',
          filterCode: 'POLICY_HARD_RULE_FAILED',
          detail: `Estimated cost ${costEst.costUsd.toFixed(6)} USD > policy max ${hr.value} USD`,
        };
      }
    } else if (hr.rule === 'ALLOW_PROVIDERS') {
      if (!hr.providers.includes(profile.provider)) {
        return {
          agentId: profile.id,
          adapterId: profile.adapterId,
          provider: profile.provider,
          contractReason: 'POLICY_RULE',
          filterCode: 'POLICY_HARD_RULE_FAILED',
          detail: `Provider '${profile.provider}' not in ALLOW_PROVIDERS [${hr.providers.join(',')}]`,
        };
      }
    } else if (hr.rule === 'DENY_PROVIDERS') {
      if (hr.providers.includes(profile.provider)) {
        return {
          agentId: profile.id,
          adapterId: profile.adapterId,
          provider: profile.provider,
          contractReason: 'POLICY_RULE',
          filterCode: 'POLICY_HARD_RULE_FAILED',
          detail: `Provider '${profile.provider}' blocked by DENY_PROVIDERS`,
        };
      }
    } else if (hr.rule === 'LOCAL_ONLY') {
      if (entry.networkEgress !== 'NONE') {
        return {
          agentId: profile.id,
          adapterId: profile.adapterId,
          provider: profile.provider,
          contractReason: 'POLICY_RULE',
          filterCode: 'POLICY_HARD_RULE_FAILED',
          detail: `Policy LOCAL_ONLY requires networkEgress=NONE (got ${entry.networkEgress})`,
        };
      }
    } else if (hr.rule === 'MIN_BENCHMARK_SAMPLES') {
      const catStats = entry.categoryBenchmarks[hr.category];
      const liveBench =
        hr.category === ctx.spec.category
          ? ctx.liveBenchmarkByAgent?.get(profile.id)
          : undefined;
      const liveRealCount = liveBench && !liveBench.isDemoData ? liveBench.n : 0;
      const count = Math.max(catStats?.sampleCount ?? 0, liveRealCount);
      if (count < hr.n) {
        return {
          agentId: profile.id,
          adapterId: profile.adapterId,
          provider: profile.provider,
          contractReason: 'POLICY_RULE',
          filterCode: 'POLICY_HARD_RULE_FAILED',
          detail: `Category ${hr.category} has ${count} samples (< required ${hr.n})`,
        };
      }
    }
  }

  // 12. Remaining hard budget check
  if (
    ctx.remainingBudgetUsd !== null &&
    costEst.costUsd !== null &&
    costEst.costUsd > ctx.remainingBudgetUsd
  ) {
    return {
      agentId: profile.id,
      adapterId: profile.adapterId,
      provider: profile.provider,
      contractReason: 'BUDGET_EXCEEDED',
      filterCode: 'BUDGET_HARD_CAP_EXCEEDED',
      detail: `Estimated cost ${costEst.costUsd.toFixed(6)} USD exceeds remaining budget ${ctx.remainingBudgetUsd.toFixed(6)} USD`,
    };
  }

  // 13. Concurrency cap
  const running = ctx.runningCountsByAgent[profile.id] ?? 0;
  if (running >= profile.maxConcurrent) {
    return {
      agentId: profile.id,
      adapterId: profile.adapterId,
      provider: profile.provider,
      contractReason: 'AT_CAPACITY',
      filterCode: 'AT_MAX_CONCURRENCY',
      detail: `Agent is running ${running}/${profile.maxConcurrent} concurrent tasks`,
    };
  }

  return null;
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, Number(v.toFixed(6))));
}

function normalizeInverseMinMax(value: number, allValues: readonly number[]): number {
  if (allValues.length <= 1) return 1.0;
  const minVal = Math.min(...allValues);
  const maxVal = Math.max(...allValues);
  if (Math.abs(maxVal - minVal) < 1e-12) return 1.0;
  return clamp01(1 - (value - minVal) / (maxVal - minVal));
}

export interface ScoringBatchInput {
  readonly eligible: readonly RegisteredAgentEntry[];
  readonly spec: TaskSpec;
  readonly role: AgentRole;
  readonly complexity: TaskComplexity;
  readonly requiredCapabilities: readonly CapabilityName[];
  readonly policy: RoutingPolicy;
  readonly customConfig: CustomRoutingPolicyConfig | null;
  readonly runningCountsByAgent: Readonly<Record<string, number>>;
  readonly authorProvider: string | null;
  readonly isDemoMode: boolean;
  readonly allowDemoBenchmarks?: boolean;
  readonly liveBenchmarkByAgent?: ReadonlyMap<string, DetailedBenchmarkScore>;
  readonly minMeasuredSamples?: number;
  readonly tokenEstimate?: TokenEstimateOverride;
}

export interface ScoredCandidateInternal extends CandidateEvaluation {
  readonly qualityConfidence: number;
  readonly crossProviderReviewer: boolean;
}

/**
 * Scores all eligible candidates deterministically across all 11 dimensions and produces
 * 6-component `ScoreBreakdownEntry[]` aligned 1:1 with `DATA_CONTRACTS.md` §6.3.
 */
export function scoreEligibleCandidates(
  input: ScoringBatchInput,
): readonly ScoredCandidateInternal[] {
  const minSamples = input.minMeasuredSamples ?? DEFAULT_MIN_MEASURED_SAMPLES;
  const preferredCaps = derivePreferredCapabilities(input.spec, input.complexity);

  // Pre-compute cost and measured latencies across eligible candidates for fair min-max normalization
  const costEstimates = new Map<
    string,
    { readonly costUsd: number | null; readonly provenance: ScoreProvenance; readonly note: string }
  >();
  const knownCosts: number[] = [];
  const measuredLatencies: number[] = [];

  for (const entry of input.eligible) {
    const baseEst = estimateTaskCostUsd(entry, input.complexity, input.tokenEstimate);
    const liveBench = input.liveBenchmarkByAgent?.get(entry.profile.id);
    const est =
      baseEst.costUsd === null &&
      liveBench?.provenance === 'MEASURED' &&
      liveBench.medianMeasuredCostUsd !== null
        ? {
            costUsd: liveBench.medianMeasuredCostUsd,
            provenance: 'MEASURED' as const,
            note: `Measured benchmark median ${liveBench.medianMeasuredCostUsd.toFixed(6)} USD/task (${liveBench.n} runs)`,
          }
        : baseEst;
    costEstimates.set(entry.profile.id, est);
    if (est.costUsd !== null) {
      knownCosts.push(est.costUsd);
    }
    const catBench = entry.categoryBenchmarks[input.spec.category];
    const measuredDur =
      liveBench && liveBench.provenance === 'MEASURED' && liveBench.p50DurationMs !== null
        ? liveBench.p50DurationMs
        : catBench && catBench.provenance === 'MEASURED' && catBench.medianDurationMs !== null
          ? catBench.medianDurationMs
          : entry.telemetry.provenance === 'MEASURED' && entry.telemetry.medianDurationMs !== null
            ? entry.telemetry.medianDurationMs
            : null;
    if (measuredDur !== null) {
      measuredLatencies.push(measuredDur);
    }
  }

  const scored: ScoredCandidateInternal[] = input.eligible.map((entry) => {
    const { profile } = entry;
    const costInfo = costEstimates.get(profile.id) ?? {
      costUsd: null,
      provenance: 'UNKNOWN' as const,
      note: 'Unknown cost',
    };

    // --- Dimension 1: taskKind ---
    const profileKindAffinity = entry.taskKindAffinity[input.spec.kind];
    const customKindPreferred =
      input.customConfig?.preferredAdaptersByTaskKind?.[input.spec.kind]?.includes(
        profile.adapterId,
      ) ?? false;
    const customRolePreferred =
      input.customConfig?.preferredAdaptersByRole?.[input.role]?.includes(profile.adapterId) ??
      false;
    const taskKindScore = clamp01(
      (profileKindAffinity ?? 0.5) +
        (customKindPreferred ? 0.25 : 0) +
        (customRolePreferred ? 0.25 : 0),
    );
    const dimTaskKind: DimensionEvaluation = {
      dimension: 'taskKind',
      score: taskKindScore,
      passedHardFilter: true,
      provenance:
        profileKindAffinity !== undefined || customKindPreferred || customRolePreferred
          ? 'USER_CONFIGURED'
          : 'UNRATED',
      note:
        profileKindAffinity !== undefined || customKindPreferred || customRolePreferred
          ? `Configured affinity for ${input.spec.kind}/${input.role}`
          : `Neutral 0.50 taskKind prior (${input.spec.kind})`,
    };

    // --- Dimension 2: complexity ---
    const capFitPreferredHits = preferredCaps.reduce((acc, cap) => {
      const st = entry.capabilities[cap] ?? 'UNSUPPORTED';
      return acc + (st === 'SUPPORTED' ? 1 : st === 'PARTIAL' ? 0.5 : 0);
    }, 0);
    const preferredCapRatio =
      preferredCaps.length > 0 ? clamp01(capFitPreferredHits / preferredCaps.length) : 1.0;
    const dimComplexity: DimensionEvaluation = {
      dimension: 'complexity',
      score: preferredCapRatio,
      passedHardFilter: true,
      provenance: 'MEASURED',
      note: `Task complexity ${input.complexity}; preferred capability readiness ${(preferredCapRatio * 100).toFixed(0)}%`,
    };

    // --- Dimension 3: requiredCapabilities ---
    const reqCapScore =
      input.requiredCapabilities.reduce((acc, cap) => {
        const st = entry.capabilities[cap] ?? 'UNSUPPORTED';
        return acc + (st === 'SUPPORTED' ? 1 : 0.75);
      }, 0) / Math.max(1, input.requiredCapabilities.length);
    const dimRequiredCaps: DimensionEvaluation = {
      dimension: 'requiredCapabilities',
      score: clamp01(reqCapScore),
      passedHardFilter: true,
      provenance: 'MEASURED',
      note: `All ${input.requiredCapabilities.length} required capabilities satisfied`,
    };

    // --- Dimension 4: benchmarkScore (neutral 0.5 prior if UNRATED / INSUFFICIENT_DATA!) ---
    const liveBench = input.liveBenchmarkByAgent?.get(profile.id);
    const prodCatBench = entry.categoryBenchmarks[input.spec.category];
    const allowDemo = input.allowDemoBenchmarks ?? input.isDemoMode;
    const demoCatBench = allowDemo
      ? entry.demoCategoryBenchmarks[input.spec.category]
      : undefined;

    let qualityRaw: number | null = null;
    let qualityScore = 0.5;
    let qualityProv: ScoreProvenance = 'UNRATED';
    let qualityConfidence = 0;
    let qualityNote = `Category ${input.spec.category} is UNRATED (0 samples) -> neutral 0.50 prior`;

    if (
      liveBench &&
      liveBench.provenance === 'MEASURED' &&
      liveBench.wilsonLower95 !== null
    ) {
      qualityRaw = liveBench.wilsonLower95;
      const compQ = liveBench.compositeQualityScore ?? liveBench.wilsonLower95;
      const meanRate = liveBench.successRate ?? liveBench.wilsonLower95;
      qualityScore = clamp01(0.55 * liveBench.wilsonLower95 + 0.3 * compQ + 0.15 * meanRate);
      qualityProv = 'MEASURED';
      qualityConfidence = clamp01(liveBench.n / 20);
      qualityNote = `ForgeBench MEASURED on ${liveBench.n} ${liveBench.directiveDomain} (${input.spec.category}) runs (wilson95=${liveBench.wilsonLower95.toFixed(2)}, composite=${compQ.toFixed(2)})`;
    } else if (
      prodCatBench &&
      prodCatBench.sampleCount >= minSamples &&
      prodCatBench.wilsonLower95 !== null
    ) {
      qualityRaw = prodCatBench.wilsonLower95;
      qualityScore = clamp01(
        0.7 * prodCatBench.wilsonLower95 + 0.3 * (prodCatBench.score ?? prodCatBench.wilsonLower95),
      );
      qualityProv = 'MEASURED';
      qualityConfidence = clamp01(prodCatBench.sampleCount / 20);
      qualityNote = `Measured on ${prodCatBench.sampleCount} ${input.spec.category} runs (mean=${(prodCatBench.score ?? 0).toFixed(2)}, wilson95=${prodCatBench.wilsonLower95.toFixed(2)})`;
    } else if (liveBench && liveBench.provenance === 'INSUFFICIENT_DATA') {
      qualityRaw = liveBench.successRate;
      qualityScore = 0.5;
      qualityProv = 'INSUFFICIENT_DATA';
      qualityConfidence = 0;
      qualityNote = `ForgeBench INSUFFICIENT_DATA (${liveBench.n}/${minSamples} samples in ${input.spec.category}) -> neutral 0.50 prior`;
    } else if (prodCatBench && prodCatBench.sampleCount > 0) {
      qualityRaw = prodCatBench.score;
      qualityScore = 0.5;
      qualityProv = 'INSUFFICIENT_DATA';
      qualityConfidence = 0;
      qualityNote = `Only ${prodCatBench.sampleCount}/${minSamples} samples in ${input.spec.category} (INSUFFICIENT_DATA) -> neutral 0.50 prior`;
    } else if (allowDemo && liveBench && liveBench.provenance === 'DEMO' && liveBench.wilsonLower95 !== null) {
      qualityRaw = liveBench.wilsonLower95;
      qualityScore = clamp01(liveBench.wilsonLower95);
      qualityProv = 'DEMO';
      qualityConfidence = 0.1;
      qualityNote = `ForgeBench DEMO fixture score (${liveBench.n} demo samples)`;
    } else if (demoCatBench && demoCatBench.wilsonLower95 !== null) {
      qualityRaw = demoCatBench.wilsonLower95;
      qualityScore = clamp01(demoCatBench.wilsonLower95);
      qualityProv = 'DEMO';
      qualityConfidence = 0.1;
      qualityNote = `DEMO mode fixture score (${demoCatBench.sampleCount} demo samples)`;
    }

    const dimBenchmark: DimensionEvaluation = {
      dimension: 'benchmarkScore',
      score: qualityScore,
      passedHardFilter: true,
      provenance: qualityProv,
      note: qualityNote,
    };

    // --- Dimension 5: estimatedCost ---
    const costScore =
      costInfo.costUsd !== null ? normalizeInverseMinMax(costInfo.costUsd, knownCosts) : 0.5;
    const dimCost: DimensionEvaluation = {
      dimension: 'estimatedCost',
      score: costScore,
      passedHardFilter: true,
      provenance: costInfo.provenance,
      note: costInfo.note,
    };

    // --- Dimension 6: availableQuota ---
    const quotaScore =
      entry.quotaState === 'OK' ? 1.0 : entry.quotaState === 'LOW' ? 0.35 : 0.5;
    const dimQuota: DimensionEvaluation = {
      dimension: 'availableQuota',
      score: quotaScore,
      passedHardFilter: true,
      provenance: entry.quotaState === 'UNKNOWN' ? 'UNKNOWN' : 'MEASURED',
      note: `Quota state: ${entry.quotaState}`,
    };

    // --- Dimension 7: executionLatency ---
    const measuredDuration =
      liveBench && liveBench.provenance === 'MEASURED' && liveBench.p50DurationMs !== null
        ? liveBench.p50DurationMs
        : prodCatBench && prodCatBench.provenance === 'MEASURED' && prodCatBench.medianDurationMs !== null
          ? prodCatBench.medianDurationMs
          : entry.telemetry.provenance === 'MEASURED' && entry.telemetry.medianDurationMs !== null
            ? entry.telemetry.medianDurationMs
            : null;
    const latencyScore =
      measuredDuration !== null ? normalizeInverseMinMax(measuredDuration, measuredLatencies) : 0.5;
    const latencyProv: ScoreProvenance =
      measuredDuration !== null
        ? 'MEASURED'
        : entry.telemetry.totalRuns > 0 || (liveBench && !liveBench.isDemoData && liveBench.n > 0)
          ? 'INSUFFICIENT_DATA'
          : 'UNRATED';
    const dimLatency: DimensionEvaluation = {
      dimension: 'executionLatency',
      score: latencyScore,
      passedHardFilter: true,
      provenance: latencyProv,
      note:
        measuredDuration !== null
          ? `Median duration ${measuredDuration} ms`
          : 'No measured latency baseline -> neutral 0.50 prior',
    };

    // --- Dimension 8 & 9: historicalSuccessRate & reworkRate ---
    const hasMeasuredTelemetry =
      entry.telemetry.totalRuns >= minSamples &&
      entry.telemetry.successRate !== null &&
      entry.telemetry.reworkRate !== null;

    const successScore = hasMeasuredTelemetry ? clamp01(entry.telemetry.successRate ?? 0.5) : 0.5;
    const reworkCleanScore = hasMeasuredTelemetry
      ? clamp01(1 - (entry.telemetry.reworkRate ?? 0))
      : 0.5;
    const reliabilityProv: ScoreProvenance = hasMeasuredTelemetry
      ? 'MEASURED'
      : entry.telemetry.totalRuns > 0
        ? 'INSUFFICIENT_DATA'
        : 'UNRATED';

    const dimSuccessRate: DimensionEvaluation = {
      dimension: 'historicalSuccessRate',
      score: successScore,
      passedHardFilter: true,
      provenance: reliabilityProv,
      note: hasMeasuredTelemetry
        ? `Historical success rate ${((entry.telemetry.successRate ?? 0) * 100).toFixed(1)}% (${entry.telemetry.totalRuns} runs)`
        : `Telemetry ${reliabilityProv} (${entry.telemetry.totalRuns}/${minSamples} runs) -> neutral 0.50 prior`,
    };

    const dimReworkRate: DimensionEvaluation = {
      dimension: 'reworkRate',
      score: reworkCleanScore,
      passedHardFilter: true,
      provenance: reliabilityProv,
      note: hasMeasuredTelemetry
        ? `Historical rework rate ${((entry.telemetry.reworkRate ?? 0) * 100).toFixed(1)}%`
        : `Telemetry ${reliabilityProv} -> neutral 0.50 prior`,
    };

    // --- Dimension 10: riskTierClearance ---
    const dimRisk: DimensionEvaluation = {
      dimension: 'riskTierClearance',
      score: 1.0,
      passedHardFilter: true,
      provenance: 'USER_CONFIGURED',
      note: `Cleared for ${input.spec.riskTier} (ceiling ${entry.maxRiskTier})`,
    };

    // --- Dimension 11: permissionCeiling ---
    const dimPerms: DimensionEvaluation = {
      dimension: 'permissionCeiling',
      score: 1.0,
      passedHardFilter: true,
      provenance: 'USER_CONFIGURED',
      note: `Cleared for permissions [${input.spec.permissions.join(', ')}]`,
    };

    const dimensions: Readonly<Record<RoutingDimension, DimensionEvaluation>> = {
      taskKind: dimTaskKind,
      complexity: dimComplexity,
      requiredCapabilities: dimRequiredCaps,
      benchmarkScore: dimBenchmark,
      estimatedCost: dimCost,
      availableQuota: dimQuota,
      executionLatency: dimLatency,
      historicalSuccessRate: dimSuccessRate,
      reworkRate: dimReworkRate,
      riskTierClearance: dimRisk,
      permissionCeiling: dimPerms,
    };

    // Combine into the 6 contract ScoreComponents
    const crossProviderReviewer =
      input.role === 'REVIEWER' &&
      input.authorProvider !== null &&
      profile.provider !== input.authorProvider;

    const reliabilityComposite = clamp01(0.6 * successScore + 0.4 * reworkCleanScore);
    const capabilityFitComposite = clamp01(
      0.5 * preferredCapRatio +
        0.3 * taskKindScore +
        0.2 * reqCapScore +
        (crossProviderReviewer ? 0.05 : 0),
    );
    const running = input.runningCountsByAgent[profile.id] ?? 0;
    const quotaPenalty = entry.quotaState === 'LOW' ? 0.25 : 0;
    const loadHeadroomScore = clamp01(1 - running / profile.maxConcurrent - quotaPenalty);

    const componentMap: Readonly<
      Record<
        ScoreComponent,
        {
          readonly raw: number | null;
          readonly score: number;
          readonly provenance: ScoreProvenance;
          readonly confidence: number;
          readonly note: string;
        }
      >
    > = {
      quality: {
        raw: qualityRaw,
        score: qualityScore,
        provenance: qualityProv,
        confidence: qualityConfidence,
        note: qualityNote,
      },
      reliability: {
        raw: hasMeasuredTelemetry ? reliabilityComposite : null,
        score: reliabilityComposite,
        provenance: reliabilityProv,
        confidence: hasMeasuredTelemetry ? clamp01(entry.telemetry.totalRuns / 25) : 0,
        note: `${dimSuccessRate.note}; ${dimReworkRate.note}`,
      },
      cost: {
        raw: costInfo.costUsd,
        score: costScore,
        provenance: costInfo.provenance,
        confidence: costInfo.costUsd !== null ? 0.9 : 0,
        note: costInfo.note,
      },
      latency: {
        raw: measuredDuration,
        score: latencyScore,
        provenance: latencyProv,
        confidence: measuredDuration !== null ? 0.8 : 0,
        note: dimLatency.note,
      },
      capabilityFit: {
        raw: capabilityFitComposite,
        score: capabilityFitComposite,
        provenance: dimTaskKind.provenance === 'USER_CONFIGURED' ? 'USER_CONFIGURED' : 'MEASURED',
        confidence: 1.0,
        note: `${dimComplexity.note}; ${dimTaskKind.note}${crossProviderReviewer ? '; cross-provider reviewer bonus' : ''}`,
      },
      loadHeadroom: {
        raw: profile.maxConcurrent - running,
        score: loadHeadroomScore,
        provenance: 'MEASURED',
        confidence: 1.0,
        note: `Load ${running}/${profile.maxConcurrent}, quota=${entry.quotaState}`,
      },
    };

    const componentOrder: readonly ScoreComponent[] = [
      'quality',
      'reliability',
      'cost',
      'latency',
      'capabilityFit',
      'loadHeadroom',
    ];

    let total = 0;
    const breakdown: ScoreBreakdownEntry[] = componentOrder.map((comp) => {
      const weight = input.policy.weights[comp] ?? 0;
      const info = componentMap[comp];
      const contribution = Number((weight * info.score).toFixed(6));
      total += contribution;
      return {
        component: comp,
        raw: info.raw,
        score: info.score,
        weight,
        contribution,
        provenance: info.provenance,
        confidence: info.confidence,
        note: info.note,
      };
    });

    const totalRounded = Number(total.toFixed(6));

    return {
      agentId: profile.id,
      adapterId: profile.adapterId,
      provider: profile.provider,
      totalScore: totalRounded,
      estimatedCostUsd: costInfo.costUsd,
      costProvenance: costInfo.provenance,
      breakdown,
      dimensions,
      qualityConfidence,
      crossProviderReviewer,
    };
  });

  // Deterministic total order: totalScore DESC -> crossProviderReviewer DESC -> qualityConfidence DESC -> agentId ASC
  return [...scored].sort((a, b) => {
    if (b.totalScore !== a.totalScore) return b.totalScore - a.totalScore;
    if (a.crossProviderReviewer !== b.crossProviderReviewer) {
      return a.crossProviderReviewer ? -1 : 1;
    }
    if (b.qualityConfidence !== a.qualityConfidence) {
      return b.qualityConfidence - a.qualityConfidence;
    }
    return a.agentId.localeCompare(b.agentId);
  });
}
