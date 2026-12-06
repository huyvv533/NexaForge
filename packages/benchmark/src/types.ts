// SPDX-License-Identifier: Apache-2.0
import type {
  AgentId,
  BenchmarkCase,
  BenchmarkCategory,
  BenchmarkProvenance,
  BenchmarkScore,
  FinalDecision,
  GateId,
  GateOutcome,
  Provenance,
  UsageRecord,
  VerificationLevel,
} from '@nexaforge/contracts';
import type { AnyBenchmarkCategory, DirectiveBenchmarkDomain } from './categories.js';

export const BENCHMARK_SCHEMA_VERSION = 1 as const;
export const DEFAULT_BENCHMARK_MIN_SAMPLES = 5 as const;

export interface HostEnvironmentRecord {
  readonly osPlatform: string;
  readonly osRelease: string;
  readonly arch: string;
  readonly nodeVersion: string;
}

export interface BenchmarkRunTelemetryMeta {
  readonly dataSource: 'LIVE_EXECUTION' | 'VERIFIED_RUN_IMPORT' | 'DEMO_SEED_FIXTURE';
  readonly directiveDomain: DirectiveBenchmarkDomain;
  readonly hostEnvironment: HostEnvironmentRecord;
  readonly retryCount: number;
  readonly errorCount: number;
  readonly testPassRate: number;
  readonly scopeCompliant: boolean;
  readonly compositeQuality: number;
}

export interface LoadedBenchmarkCase extends BenchmarkCase {
  readonly directiveDomain: DirectiveBenchmarkDomain;
  readonly isDemoFixture: boolean;
}

export interface PersistedBenchmarkRun {
  readonly id: string;
  readonly caseId: string;
  readonly category: BenchmarkCategory;
  readonly directiveDomain: DirectiveBenchmarkDomain;
  readonly agentId: AgentId;
  readonly adapterVersion: string;
  readonly model: string | null;
  readonly startedAt: string;
  readonly durationMs: number;
  readonly finalDecision: FinalDecision;
  readonly verificationLevel: VerificationLevel;
  readonly gateOutcomes: Readonly<Record<GateId, GateOutcome>>;
  readonly usage: UsageRecord;
  readonly success: boolean;
  readonly isDemo: boolean;
  readonly provenance: 'MEASURED' | 'DEMO';
  readonly meta: BenchmarkRunTelemetryMeta;
}

export interface RecordBenchmarkRunInput {
  readonly id?: string;
  readonly caseId: string;
  readonly category: AnyBenchmarkCategory;
  readonly agentId: AgentId;
  readonly adapterVersion: string;
  readonly model?: string | null;
  readonly startedAt?: string;
  readonly durationMs: number;
  readonly finalDecision: FinalDecision;
  readonly verificationLevel: VerificationLevel;
  readonly gateOutcomes?: Partial<Readonly<Record<GateId, GateOutcome>>>;
  readonly usage?: Partial<UsageRecord>;
  readonly retryCount?: number;
  readonly errorCount?: number;
  readonly testPassRate?: number;
  readonly scopeCompliant?: boolean;
  readonly isDemo?: boolean;
  readonly dataSource?: BenchmarkRunTelemetryMeta['dataSource'];
  readonly hostEnvironment?: HostEnvironmentRecord;
}

export interface DetailedBenchmarkScore extends BenchmarkScore {
  readonly directiveDomain: DirectiveBenchmarkDomain;
  readonly compositeQualityScore: number | null;
  readonly meanTestPassRate: number | null;
  readonly scopeComplianceRate: number | null;
  readonly meanRetryCount: number | null;
  readonly meanErrorCount: number | null;
  readonly medianMeasuredCostUsd: number | null;
  readonly isDemoData: boolean;
}

export interface AgentBenchmarkScorecard {
  readonly agentId: AgentId;
  readonly overallProvenance: BenchmarkProvenance;
  readonly measuredCategoriesCount: number;
  readonly totalMeasuredRuns: number;
  readonly overallCompositeQuality: number | null;
  readonly overallWilsonLower95: number | null;
  readonly categories: readonly DetailedBenchmarkScore[];
  readonly generatedAt: string;
}

export interface BenchmarkCaseExecutionOutcome {
  readonly adapterVersion: string;
  readonly model?: string | null;
  readonly durationMs: number;
  readonly finalDecision: FinalDecision;
  readonly verificationLevel: VerificationLevel;
  readonly gateOutcomes?: Partial<Readonly<Record<GateId, GateOutcome>>>;
  readonly usage?: Partial<UsageRecord>;
  readonly retryCount?: number;
  readonly errorCount?: number;
  readonly testPassRate?: number;
  readonly scopeCompliant?: boolean;
}

export type BenchmarkCaseExecutor = (
  benchCase: LoadedBenchmarkCase,
  agentId: AgentId,
) => Promise<BenchmarkCaseExecutionOutcome>;

export interface RunBenchmarkSuiteInput {
  readonly agentId: AgentId;
  readonly category?: AnyBenchmarkCategory;
  readonly caseIds?: readonly string[];
  readonly mode?: 'LIVE' | 'DEMO';
  readonly executor?: BenchmarkCaseExecutor;
  readonly adapterVersion?: string;
  readonly model?: string | null;
}

export interface DemoSeedRunSpec {
  readonly caseId: string;
  readonly category: BenchmarkCategory;
  readonly directiveDomain: DirectiveBenchmarkDomain;
  readonly adapterId: string;
  readonly model: string;
  readonly durationMs: number;
  readonly finalDecision: FinalDecision;
  readonly verificationLevel: VerificationLevel;
  readonly retryCount: number;
  readonly errorCount: number;
  readonly testPassRate: number;
  readonly scopeCompliant: boolean;
  readonly estimatedCostUsd: number;
}

export interface BenchmarkSuiteCatalog {
  readonly suiteVersion: string;
  readonly cases: readonly LoadedBenchmarkCase[];
  readonly demoSeeds: readonly DemoSeedRunSpec[];
}

export interface ListBenchmarkRunsFilter {
  readonly agentId?: string;
  readonly category?: AnyBenchmarkCategory;
  readonly caseId?: string;
  readonly includeDemo?: boolean;
  readonly limit?: number;
}

export interface LeaderboardQueryOptions {
  readonly category?: AnyBenchmarkCategory;
  readonly agentIds?: readonly AgentId[];
  readonly includeDemo?: boolean;
}

export interface CostAggregationSummary {
  readonly medianCostUsd: number | null;
  readonly medianMeasuredCostUsd: number | null;
  readonly costProvenance: Provenance;
}
