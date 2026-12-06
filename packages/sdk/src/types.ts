/**
 * Apache-2.0 — NexaForge Unified Adapter SDK (@nexaforge/sdk)
 * Normative types and re-exports aligned with docs/DATA_CONTRACTS.md §8.
 */
import type {
  AdapterId,
  AgentAdapter,
  AgentProfile,
  ArtifactKind,
  ArtifactRef,
  CancelResult,
  CapabilityName,
  CapabilityReport,
  CapabilityStatus,
  DiscoveryResult,
  ExecuteTaskRequest,
  ExecutionHandle,
  HandoffPackage,
  HealthStatus,
  NexaError,
  OutputChunk,
  Permission,
  Provenance,
  Result,
  SessionHandle,
  StartSessionRequest,
  TrustLabel,
  UsageRecord,
  ValidatedAdapterConfig,
} from '@nexaforge/contracts';

export type {
  AdapterId,
  AgentAdapter,
  AgentProfile,
  ArtifactKind,
  ArtifactRef,
  CancelResult,
  CapabilityName,
  CapabilityReport,
  CapabilityStatus,
  DiscoveryResult,
  ExecuteTaskRequest,
  ExecutionHandle,
  HandoffPackage,
  HealthStatus,
  NexaError,
  OutputChunk,
  Permission,
  Provenance,
  Result,
  SessionHandle,
  StartSessionRequest,
  TrustLabel,
  UsageRecord,
  ValidatedAdapterConfig,
};

export interface CancelExecutionOptions {
  readonly graceful: boolean;
  readonly graceMs: number;
}

export type AdapterEnvironmentTier = 'DEMO_TEST' | 'CLOUD_CLI' | 'LOCAL_RUNTIME';

export interface HostCliDescriptor {
  readonly adapterId: Exclude<AdapterId, 'mock'>;
  readonly displayName: string;
  readonly provider: string;
  readonly tier: Exclude<AdapterEnvironmentTier, 'DEMO_TEST'>;
  readonly win32Candidates: readonly string[];
  readonly posixCandidates: readonly string[];
  readonly versionArgs: readonly string[];
  readonly networkEgress: 'NONE' | 'PROVIDER_API' | 'UNKNOWN';
}

export interface HostCliProbeResult {
  readonly adapterId: Exclude<AdapterId, 'mock'>;
  readonly displayName: string;
  readonly provider: string;
  readonly tier: Exclude<AdapterEnvironmentTier, 'DEMO_TEST'>;
  readonly installed: boolean;
  readonly executablePath: string | null;
  readonly version: string | null;
  readonly detail: string;
}

export interface AdapterSummaryEntry {
  readonly adapterId: AdapterId;
  readonly displayName: string;
  readonly provider: string;
  readonly tier: AdapterEnvironmentTier;
  readonly isDemoOrTestOnly: boolean;
  readonly label: string;
  readonly installed: boolean;
  readonly executablePath: string | null;
  readonly version: string | null;
  readonly healthStatus: HealthStatus['status'];
  readonly reasons: readonly string[];
}
