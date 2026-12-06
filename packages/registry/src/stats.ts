// SPDX-License-Identifier: Apache-2.0
import type { BenchmarkCategory, BenchmarkProvenance, RiskTier } from '@nexaforge/contracts';
import type { AgentTelemetryStats, CategoryBenchmarkEntry } from './types.js';

export const DEFAULT_MIN_MEASURED_SAMPLES = 5;
export const MAX_DURATION_WINDOW_SIZE = 50;

export const RISK_TIER_ORDINAL: Readonly<Record<RiskTier, 0 | 1 | 2 | 3>> = {
  LOW: 0,
  MEDIUM: 1,
  HIGH: 2,
  CRITICAL: 3,
} as const;

export function createNeutralTelemetry(): AgentTelemetryStats {
  return {
    totalRuns: 0,
    successCount: 0,
    reworkCount: 0,
    failureCount: 0,
    successRate: null,
    reworkRate: null,
    medianDurationMs: null,
    provenance: 'UNRATED',
    durationsWindowMs: [],
    updatedAt: null,
  };
}

/**
 * Computes Wilson score 95% confidence lower bound (`z = 1.96`) for Bernoulli trials.
 * Prevents 1/1 = 100% small-sample flukes from outranking 45/50 = 90% measured agents.
 */
export function computeWilsonLower95(successes: number, total: number): number {
  if (total <= 0 || successes <= 0) return 0;
  const clampedSuccesses = Math.min(total, Math.max(0, successes));
  const z = 1.96;
  const z2 = z * z;
  const phat = clampedSuccesses / total;
  const denominator = 1 + z2 / total;
  const center = phat + z2 / (2 * total);
  const spread = z * Math.sqrt((phat * (1 - phat) + z2 / (4 * total)) / total);
  const lower = (center - spread) / denominator;
  return Math.max(0, Math.min(1, Number(lower.toFixed(6))));
}

export function computeMedian(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] ?? null;
  }
  const left = sorted[mid - 1] ?? 0;
  const right = sorted[mid] ?? 0;
  return Math.round((left + right) / 2);
}

export function deriveProvenance(
  sampleCount: number,
  minMeasuredSamples: number = DEFAULT_MIN_MEASURED_SAMPLES,
  isDemo: boolean = false,
): BenchmarkProvenance {
  if (isDemo) return 'DEMO';
  if (sampleCount <= 0) return 'UNRATED';
  if (sampleCount < minMeasuredSamples) return 'INSUFFICIENT_DATA';
  return 'MEASURED';
}

export function appendWindow(
  existing: readonly number[],
  nextDurationMs: number,
  maxLen: number = MAX_DURATION_WINDOW_SIZE,
): readonly number[] {
  const sanitized = Math.max(0, Math.round(nextDurationMs));
  const combined = [...existing, sanitized];
  return combined.length > maxLen ? combined.slice(combined.length - maxLen) : combined;
}

export function advanceTelemetryStats(
  prev: AgentTelemetryStats,
  outcome: 'SUCCESS' | 'REWORK' | 'FAILED',
  durationMs: number,
  recordedAtIso: string,
  minMeasuredSamples: number = DEFAULT_MIN_MEASURED_SAMPLES,
): AgentTelemetryStats {
  const totalRuns = prev.totalRuns + 1;
  const successCount = prev.successCount + (outcome === 'SUCCESS' ? 1 : 0);
  const reworkCount = prev.reworkCount + (outcome === 'REWORK' ? 1 : 0);
  const failureCount = prev.failureCount + (outcome === 'FAILED' ? 1 : 0);
  const durationsWindowMs = appendWindow(prev.durationsWindowMs, durationMs);
  return {
    totalRuns,
    successCount,
    reworkCount,
    failureCount,
    successRate: Number((successCount / totalRuns).toFixed(6)),
    reworkRate: Number((reworkCount / totalRuns).toFixed(6)),
    medianDurationMs: computeMedian(durationsWindowMs),
    provenance: deriveProvenance(totalRuns, minMeasuredSamples, false),
    durationsWindowMs,
    updatedAt: recordedAtIso,
  };
}

export function advanceCategoryBenchmark(
  prev: CategoryBenchmarkEntry | undefined,
  category: BenchmarkCategory,
  succeeded: boolean,
  durationMs: number,
  recordedAtIso: string,
  minMeasuredSamples: number = DEFAULT_MIN_MEASURED_SAMPLES,
  isDemo: boolean = false,
): CategoryBenchmarkEntry {
  const sampleCount = (prev?.sampleCount ?? 0) + 1;
  const successCount = (prev?.successCount ?? 0) + (succeeded ? 1 : 0);
  const durationsWindowMs = appendWindow(prev?.durationsWindowMs ?? [], durationMs);
  return {
    category,
    sampleCount,
    successCount,
    score: Number((successCount / sampleCount).toFixed(6)),
    wilsonLower95: computeWilsonLower95(successCount, sampleCount),
    provenance: deriveProvenance(sampleCount, minMeasuredSamples, isDemo),
    durationsWindowMs,
    medianDurationMs: computeMedian(durationsWindowMs),
    updatedAt: recordedAtIso,
  };
}
