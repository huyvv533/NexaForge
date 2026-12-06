// SPDX-License-Identifier: Apache-2.0
import {
  CapabilityName,
  Permission,
  type AdapterId,
  type AgentRole,
  type CapabilityStatus,
  type RiskTier,
} from '@nexaforge/contracts';
import type { CostModelInput, NetworkEgressMode } from './types.js';

export const DEFAULT_ADAPTER_IDS: readonly AdapterId[] = [
  'codex',
  'claude-code',
  'antigravity',
  'gemini',
  'opencode',
  'cursor',
  'ollama',
  'mock',
] as const;

export const DEFAULT_SAFE_PERMISSIONS: readonly Permission[] = [
  'fs:read',
  'fs:write',
  'proc:exec',
  'git:write',
  'env:read',
] as const;

export const READ_ONLY_PERMISSIONS: readonly Permission[] = ['fs:read', 'env:read'] as const;

export const ALL_PERMISSIONS: readonly Permission[] = Permission.options;

export function buildDefaultCapabilities(
  overrides: Partial<Readonly<Record<CapabilityName, CapabilityStatus>>>,
): Readonly<Record<CapabilityName, CapabilityStatus>> {
  const base = {} as Record<CapabilityName, CapabilityStatus>;
  for (const cap of CapabilityName.options) {
    base[cap] = overrides[cap] ?? 'UNSUPPORTED';
  }
  return base;
}

export interface AdapterSeedTemplate {
  readonly adapterId: AdapterId;
  readonly displayName: string;
  readonly provider: string;
  readonly defaultRoles: readonly AgentRole[];
  readonly maxRiskTier: RiskTier;
  readonly allowedPermissions: readonly Permission[];
  readonly networkEgress: NetworkEgressMode;
  readonly costModel: Required<CostModelInput>;
  readonly capabilities: Readonly<Record<CapabilityName, CapabilityStatus>>;
}

/**
 * Neutral, zero-bias adapter baseline templates (`DATA_CONTRACTS.md` §8.3 & `TECHNOLOGY_RESEARCH.md`).
 * Every adapter starts with `UNRATED` benchmark/telemetry priors; capabilities reflect verified CLI features.
 */
export const ADAPTER_SEED_TEMPLATES: Readonly<Record<AdapterId, AdapterSeedTemplate>> = {
  codex: {
    adapterId: 'codex',
    displayName: 'OpenAI Codex CLI',
    provider: 'openai',
    defaultRoles: ['AUTHOR', 'REVIEWER', 'ANALYST'],
    maxRiskTier: 'CRITICAL',
    allowedPermissions: DEFAULT_SAFE_PERMISSIONS,
    networkEgress: 'PROVIDER_API',
    costModel: {
      inputUsdPerMTok: null,
      outputUsdPerMTok: null,
      flatUsdPerTask: null,
      provenance: 'UNKNOWN',
    },
    capabilities: buildDefaultCapabilities({
      nonInteractiveExecution: 'SUPPORTED',
      streamingOutput: 'SUPPORTED',
      structuredEvents: 'SUPPORTED',
      cancellation: 'SUPPORTED',
      sessionResume: 'SUPPORTED',
      modelSelection: 'SUPPORTED',
      workingDirectory: 'SUPPORTED',
      nativeSandbox: 'SUPPORTED',
      nativeWorktree: 'SUPPORTED',
      toolPermissionControl: 'SUPPORTED',
      structuredFinalOutput: 'SUPPORTED',
      artifactCollection: 'SUPPORTED',
      healthCheck: 'SUPPORTED',
    }),
  },
  'claude-code': {
    adapterId: 'claude-code',
    displayName: 'Anthropic Claude Code CLI',
    provider: 'anthropic',
    defaultRoles: ['AUTHOR', 'REVIEWER', 'ANALYST'],
    maxRiskTier: 'CRITICAL',
    allowedPermissions: DEFAULT_SAFE_PERMISSIONS,
    networkEgress: 'PROVIDER_API',
    costModel: {
      inputUsdPerMTok: null,
      outputUsdPerMTok: null,
      flatUsdPerTask: null,
      provenance: 'UNKNOWN',
    },
    capabilities: buildDefaultCapabilities({
      nonInteractiveExecution: 'SUPPORTED',
      streamingOutput: 'SUPPORTED',
      structuredEvents: 'SUPPORTED',
      cancellation: 'SUPPORTED',
      sessionResume: 'SUPPORTED',
      modelSelection: 'SUPPORTED',
      workingDirectory: 'SUPPORTED',
      toolPermissionControl: 'SUPPORTED',
      structuredFinalOutput: 'PARTIAL',
      usageReporting: 'PARTIAL',
      artifactCollection: 'SUPPORTED',
      healthCheck: 'SUPPORTED',
    }),
  },
  antigravity: {
    adapterId: 'antigravity',
    displayName: 'Google Antigravity CLI (agy)',
    provider: 'google-antigravity',
    defaultRoles: ['AUTHOR', 'REVIEWER', 'ANALYST'],
    maxRiskTier: 'CRITICAL',
    allowedPermissions: DEFAULT_SAFE_PERMISSIONS,
    networkEgress: 'PROVIDER_API',
    costModel: {
      inputUsdPerMTok: null,
      outputUsdPerMTok: null,
      flatUsdPerTask: null,
      provenance: 'UNKNOWN',
    },
    capabilities: buildDefaultCapabilities({
      nonInteractiveExecution: 'SUPPORTED',
      streamingOutput: 'SUPPORTED',
      structuredEvents: 'SUPPORTED',
      cancellation: 'SUPPORTED',
      sessionResume: 'SUPPORTED',
      modelSelection: 'SUPPORTED',
      workingDirectory: 'PARTIAL',
      nativeSandbox: 'PARTIAL',
      toolPermissionControl: 'SUPPORTED',
      structuredFinalOutput: 'SUPPORTED',
      quotaReporting: 'PARTIAL',
      artifactCollection: 'SUPPORTED',
      healthCheck: 'SUPPORTED',
    }),
  },
  gemini: {
    adapterId: 'gemini',
    displayName: 'Google Gemini CLI',
    provider: 'google-gemini',
    defaultRoles: ['AUTHOR', 'REVIEWER', 'ANALYST'],
    maxRiskTier: 'CRITICAL',
    allowedPermissions: DEFAULT_SAFE_PERMISSIONS,
    networkEgress: 'PROVIDER_API',
    costModel: {
      inputUsdPerMTok: null,
      outputUsdPerMTok: null,
      flatUsdPerTask: null,
      provenance: 'UNKNOWN',
    },
    capabilities: buildDefaultCapabilities({
      nonInteractiveExecution: 'SUPPORTED',
      streamingOutput: 'SUPPORTED',
      structuredEvents: 'SUPPORTED',
      cancellation: 'SUPPORTED',
      modelSelection: 'SUPPORTED',
      workingDirectory: 'SUPPORTED',
      toolPermissionControl: 'PARTIAL',
      artifactCollection: 'SUPPORTED',
      healthCheck: 'SUPPORTED',
    }),
  },
  opencode: {
    adapterId: 'opencode',
    displayName: 'OpenCode CLI',
    provider: 'opencode',
    defaultRoles: ['AUTHOR', 'REVIEWER', 'ANALYST'],
    maxRiskTier: 'HIGH',
    allowedPermissions: DEFAULT_SAFE_PERMISSIONS,
    networkEgress: 'PROVIDER_API',
    costModel: {
      inputUsdPerMTok: null,
      outputUsdPerMTok: null,
      flatUsdPerTask: null,
      provenance: 'UNKNOWN',
    },
    capabilities: buildDefaultCapabilities({
      nonInteractiveExecution: 'SUPPORTED',
      streamingOutput: 'SUPPORTED',
      structuredEvents: 'SUPPORTED',
      cancellation: 'SUPPORTED',
      modelSelection: 'SUPPORTED',
      workingDirectory: 'SUPPORTED',
      artifactCollection: 'SUPPORTED',
      healthCheck: 'SUPPORTED',
    }),
  },
  cursor: {
    adapterId: 'cursor',
    displayName: 'Cursor Agent CLI',
    provider: 'cursor',
    defaultRoles: ['AUTHOR', 'REVIEWER', 'ANALYST'],
    maxRiskTier: 'HIGH',
    allowedPermissions: DEFAULT_SAFE_PERMISSIONS,
    networkEgress: 'PROVIDER_API',
    costModel: {
      inputUsdPerMTok: null,
      outputUsdPerMTok: null,
      flatUsdPerTask: null,
      provenance: 'UNKNOWN',
    },
    capabilities: buildDefaultCapabilities({
      nonInteractiveExecution: 'SUPPORTED',
      streamingOutput: 'SUPPORTED',
      structuredEvents: 'SUPPORTED',
      cancellation: 'SUPPORTED',
      workingDirectory: 'SUPPORTED',
      artifactCollection: 'SUPPORTED',
      healthCheck: 'SUPPORTED',
    }),
  },
  ollama: {
    adapterId: 'ollama',
    displayName: 'Ollama Local Runtime',
    provider: 'local-ollama',
    defaultRoles: ['AUTHOR', 'REVIEWER', 'ANALYST'],
    maxRiskTier: 'HIGH',
    allowedPermissions: DEFAULT_SAFE_PERMISSIONS,
    networkEgress: 'NONE',
    costModel: {
      inputUsdPerMTok: 0,
      outputUsdPerMTok: 0,
      flatUsdPerTask: 0,
      provenance: 'USER_CONFIGURED',
    },
    capabilities: buildDefaultCapabilities({
      nonInteractiveExecution: 'SUPPORTED',
      streamingOutput: 'SUPPORTED',
      structuredEvents: 'PARTIAL',
      cancellation: 'SUPPORTED',
      modelSelection: 'SUPPORTED',
      structuredFinalOutput: 'PARTIAL',
      usageReporting: 'SUPPORTED',
      artifactCollection: 'SUPPORTED',
      healthCheck: 'SUPPORTED',
      // workingDirectory is intentionally UNSUPPORTED: native Ollama /api/chat has no autonomous FS loop
    }),
  },
  mock: {
    adapterId: 'mock',
    displayName: 'NexaForge Deterministic Mock Adapter (DEMO/TEST)',
    provider: 'nexaforge-mock',
    defaultRoles: ['AUTHOR', 'REVIEWER', 'ANALYST'],
    maxRiskTier: 'CRITICAL',
    allowedPermissions: ALL_PERMISSIONS,
    networkEgress: 'NONE',
    costModel: {
      inputUsdPerMTok: 0,
      outputUsdPerMTok: 0,
      flatUsdPerTask: 0,
      provenance: 'ESTIMATED',
    },
    capabilities: buildDefaultCapabilities({
      nonInteractiveExecution: 'SUPPORTED',
      streamingOutput: 'SUPPORTED',
      structuredEvents: 'SUPPORTED',
      cancellation: 'SUPPORTED',
      sessionResume: 'SUPPORTED',
      modelSelection: 'SUPPORTED',
      workingDirectory: 'SUPPORTED',
      toolPermissionControl: 'SUPPORTED',
      structuredFinalOutput: 'SUPPORTED',
      usageReporting: 'SUPPORTED',
      costReporting: 'SUPPORTED',
      artifactCollection: 'SUPPORTED',
      healthCheck: 'SUPPORTED',
      quotaReporting: 'SUPPORTED',
    }),
  },
} as const;
