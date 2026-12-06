// SPDX-License-Identifier: Apache-2.0
import {
  GateId,
  VERIFICATION_LEVEL_ORDINAL,
  type FinalDecision,
  type GateOutcome,
  type Provenance,
  type UsageRecord,
  type VerificationLevel,
} from '@nexaforge/contracts';
import type { CostAggregationSummary } from './types.js';

/**
 * Computes Wilson score 95% confidence lower bound (`z = 1.96`).
 */
export function computeBenchmarkWilson95(successes: number, total: number): number {
  if (total <= 0 || successes <= 0) return 0;
  const clamped = Math.min(total, Math.max(0, successes));
  const z = 1.96;
  const z2 = z * z;
  const phat = clamped / total;
  const denom = 1 + z2 / total;
  const center = phat + z2 / (2 * total);
  const halfWidth = z * Math.sqrt((phat * (1 - phat) + z2 / (4 * total)) / total);
  return Math.max(0, Math.min(1, Number(((center - halfWidth) / denom).toFixed(6))));
}

export function computeMedianNumbers(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return Number((sorted[mid] ?? 0).toFixed(6));
  }
  const left = sorted[mid - 1] ?? 0;
  const right = sorted[mid] ?? 0;
  return Number(((left + right) / 2).toFixed(6));
}

export function buildCompleteGateOutcomes(
  partial: Partial<Readonly<Record<GateId, GateOutcome>>> | undefined,
  finalDecision: FinalDecision,
): Readonly<Record<GateId, GateOutcome>> {
  const defaultOutcome: GateOutcome = finalDecision === 'ACCEPT' ? 'PASS' : 'FAIL';
  const out = {} as Record<GateId, GateOutcome>;
  for (const gate of GateId.options) {
    out[gate] = partial?.[gate] ?? defaultOutcome;
  }
  return out;
}

export interface CompositeQualityInput {
  readonly finalDecision: FinalDecision;
  readonly verificationLevel: VerificationLevel;
  readonly testPassRate: number;
  readonly scopeCompliant: boolean;
  readonly retryCount: number;
  readonly errorCount: number;
}

/**
 * Computes deterministic multi-factor run quality in `[0, 1]` from:
 * - correctness (`finalDecision === 'ACCEPT'` + ordinal `verificationLevel`)
 * - test pass rate (`[0, 1]`)
 * - scope compliance (`G2_FILE_SCOPE` clean; non-compliance caps quality at `0`)
 * - retry efficiency (`0` retries = `1.0`, decays by `0.2` per retry)
 * - error hygiene (`0` errors = `1.0`, decays by `0.25` per error)
 */
export function computeCompositeRunQuality(input: CompositeQualityInput): number {
  if (!input.scopeCompliant) {
    return 0;
  }
  const accepted = input.finalDecision === 'ACCEPT' ? 1.0 : 0.0;
  const levelFactor = Math.min(1.0, VERIFICATION_LEVEL_ORDINAL[input.verificationLevel] / 3);
  const correctness = accepted * (0.75 + 0.25 * levelFactor);
  const clampedTestPass = Math.max(0, Math.min(1, input.testPassRate));
  const retryScore = Math.max(0, 1 - 0.2 * Math.max(0, input.retryCount));
  const errorScore = Math.max(0, 1 - 0.25 * Math.max(0, input.errorCount));

  const weighted =
    0.45 * correctness +
    0.25 * clampedTestPass +
    0.15 * retryScore +
    0.15 * errorScore;

  // Rejected/unaccepted runs can never score above 0.35 even if partial tests ran
  const bounded = accepted === 1.0 ? weighted : Math.min(0.35, weighted);
  return Math.max(0, Math.min(1, Number(bounded.toFixed(6))));
}

/**
 * Strictly separates `MEASURED` costs from `ESTIMATED`/`USER_CONFIGURED`/`UNKNOWN` costs.
 * Never labels estimated costs as `MEASURED`.
 */
export function aggregateBenchmarkCosts(usages: readonly UsageRecord[]): CostAggregationSummary {
  const measuredCosts: number[] = [];
  const userConfiguredCosts: number[] = [];
  const estimatedCosts: number[] = [];

  for (const u of usages) {
    if (u.costUsd === null) continue;
    if (u.provenance === 'MEASURED') {
      measuredCosts.push(u.costUsd);
    } else if (u.provenance === 'USER_CONFIGURED') {
      userConfiguredCosts.push(u.costUsd);
    } else if (u.provenance === 'ESTIMATED') {
      estimatedCosts.push(u.costUsd);
    }
  }

  const medianMeasuredCostUsd = computeMedianNumbers(measuredCosts);
  if (measuredCosts.length > 0) {
    return {
      medianCostUsd: medianMeasuredCostUsd,
      medianMeasuredCostUsd,
      costProvenance: 'MEASURED',
    };
  }
  if (userConfiguredCosts.length > 0) {
    return {
      medianCostUsd: computeMedianNumbers(userConfiguredCosts),
      medianMeasuredCostUsd: null,
      costProvenance: 'USER_CONFIGURED',
    };
  }
  if (estimatedCosts.length > 0) {
    return {
      medianCostUsd: computeMedianNumbers(estimatedCosts),
      medianMeasuredCostUsd: null,
      costProvenance: 'ESTIMATED',
    };
  }

  const unknownProv: Provenance = 'UNKNOWN';
  return {
    medianCostUsd: null,
    medianMeasuredCostUsd: null,
    costProvenance: unknownProv,
  };
}
