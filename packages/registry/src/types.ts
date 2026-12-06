// SPDX-License-Identifier: Apache-2.0
import type {
  AdapterId,
  AgentId,
  AgentProfile,
  AgentRole,
  BenchmarkCategory,
  BenchmarkProvenance,
  CapabilityName,
  CapabilityStatus,
  ErrorCode,
  Permission,
  Provenance,
  RiskTier,
  TaskKind,
} from '@nexaforge/contracts';

export const REGISTRY_SCHEMA_VERSION = 1 as const;
export type QuotaState = 'OK' | 'LOW' | 'EXHAUSTED' | 'UNKNOWN';
export type NetworkEgressMode = 'NONE' | 'PROVIDER_API' | 'UNKNOWN';

export interface AgentTelemetryStats {
  readonly totalRuns: number;
  readonly successCount: number;
  readonly reworkCount: number;
  readonly failureCount: number;
  readonly successRate: number | null;
  readonly reworkRate: number | null;
  readonly medianDurationMs: number | null;
  readonly provenance: BenchmarkProvenance;
  readonly durationsWindowMs: readonly number[];
  readonly updatedAt: string | null;
}

export interface CategoryBenchmarkEntry {
  readonly category: BenchmarkCategory;
  readonly sampleCount: number;
  readonly successCount: number;
  readonly score: number | null;
  readonly wilsonLower95: number | null;
  readonly provenance: BenchmarkProvenance;
  readonly durationsWindowMs: readonly number[];
  readonly medianDurationMs: number | null;
  readonly updatedAt: string | null;
}

export interface RegisteredAgentEntry {
  readonly profile: AgentProfile;
  readonly capabilities: Readonly<Record<CapabilityName, CapabilityStatus>>;
  readonly maxRiskTier: RiskTier;
  readonly allowedPermissions: readonly Permission[];
  readonly taskKindAffinity: Partial<Readonly<Record<TaskKind, number>>>;
  readonly quotaState: QuotaState;
  readonly cooldownUntil: string | null;
  readonly cooldownReason: ErrorCode | null;
  readonly healthy: boolean;
  readonly installed: boolean;
  readonly networkEgress: NetworkEgressMode;
  readonly telemetry: AgentTelemetryStats;
  readonly categoryBenchmarks: Partial<Readonly<Record<BenchmarkCategory, CategoryBenchmarkEntry>>>;
  readonly demoCategoryBenchmarks: Partial<Readonly<Record<BenchmarkCategory, CategoryBenchmarkEntry>>>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CostModelInput {
  readonly inputUsdPerMTok?: number | null;
  readonly outputUsdPerMTok?: number | null;
  readonly flatUsdPerTask?: number | null;
  readonly provenance?: Provenance;
}

export interface UpsertRegisteredAgentInput {
  readonly id?: AgentId;
  readonly displayName: string;
  readonly adapterId: AdapterId;
  readonly provider: string;
  readonly model?: string | null;
  readonly roles?: readonly AgentRole[];
  readonly enabled?: boolean;
  readonly maxConcurrent?: number;
  readonly costModel?: CostModelInput;
  readonly settings?: Record<string, unknown>;
  readonly capabilities?: Partial<Readonly<Record<CapabilityName, CapabilityStatus>>>;
  readonly maxRiskTier?: RiskTier;
  readonly allowedPermissions?: readonly Permission[];
  readonly taskKindAffinity?: Partial<Readonly<Record<TaskKind, number>>>;
  readonly quotaState?: QuotaState;
  readonly cooldownUntil?: string | null;
  readonly cooldownReason?: ErrorCode | null;
  readonly healthy?: boolean;
  readonly installed?: boolean;
  readonly networkEgress?: NetworkEgressMode;
}

export interface ListProfilesFilter {
  readonly enabledOnly?: boolean;
  readonly adapterId?: AdapterId;
  readonly provider?: string;
  readonly includeMock?: boolean;
}

export interface MarkQuotaCooldownOptions {
  readonly agentId?: string;
  readonly provider?: string;
  readonly scope?: 'AGENT' | 'PROVIDER';
  readonly cooldownMs?: number;
  readonly retryAfterMs?: number | null;
  readonly reason?: ErrorCode;
  readonly quotaState?: QuotaState;
}

export interface RecordRunTelemetryInput {
  readonly agentId: AgentId;
  readonly category: BenchmarkCategory;
  readonly outcome: 'SUCCESS' | 'REWORK' | 'FAILED';
  readonly durationMs: number;
  readonly minMeasuredSamples?: number;
  readonly isDemo?: boolean;
  readonly recordedAt?: string;
}

export interface SeedDefaultProfilesOptions {
  readonly includeMock?: boolean;
  readonly enabledAdapters?: readonly AdapterId[];
  readonly installedAdapters?: Readonly<Partial<Record<AdapterId, boolean>>>;
}
