// SPDX-License-Identifier: Apache-2.0
import {
  AgentProfile,
  CapabilityName,
  createNexaError,
  err,
  newId,
  ok,
  type AdapterId,
  type BenchmarkCategory,
  type CapabilityReport,
  type CapabilityStatus,
  type ErrorCode,
  type NexaError,
  type Permission,
  type Result,
  type RiskTier,
  type TaskKind,
} from '@nexaforge/contracts';
import { canonicalJsonStringify, type NexaDatabase } from '@nexaforge/database';
import { ADAPTER_SEED_TEMPLATES, buildDefaultCapabilities, DEFAULT_ADAPTER_IDS } from './defaults.js';
import {
  advanceCategoryBenchmark,
  advanceTelemetryStats,
  createNeutralTelemetry,
  DEFAULT_MIN_MEASURED_SAMPLES,
} from './stats.js';
import type {
  AgentTelemetryStats,
  CategoryBenchmarkEntry,
  ListProfilesFilter,
  MarkQuotaCooldownOptions,
  NetworkEgressMode,
  QuotaState,
  RecordRunTelemetryInput,
  RegisteredAgentEntry,
  SeedDefaultProfilesOptions,
  UpsertRegisteredAgentInput,
} from './types.js';

const REGISTRY_META_KEY = '__nexaforgeRegistryMeta';
export const DEFAULT_QUOTA_COOLDOWN_MS = 15 * 60_000;

interface StoredRegistryMeta {
  readonly capabilities: Readonly<Record<CapabilityName, CapabilityStatus>>;
  readonly maxRiskTier: RiskTier;
  readonly allowedPermissions: readonly Permission[];
  readonly taskKindAffinity: Partial<Readonly<Record<TaskKind, number>>>;
  readonly quotaState: QuotaState;
  readonly cooldownReason: ErrorCode | null;
  readonly healthy: boolean;
  readonly installed: boolean;
  readonly networkEgress: NetworkEgressMode;
  readonly telemetry: AgentTelemetryStats;
  readonly categoryBenchmarks: Partial<Readonly<Record<BenchmarkCategory, CategoryBenchmarkEntry>>>;
  readonly demoCategoryBenchmarks: Partial<Readonly<Record<BenchmarkCategory, CategoryBenchmarkEntry>>>;
}

interface RawAgentProfileRow {
  readonly id: string;
  readonly display_name: string;
  readonly adapter_id: string;
  readonly provider: string;
  readonly model: string | null;
  readonly roles_json: string;
  readonly enabled: number;
  readonly max_concurrent: number;
  readonly cost_model_json: string;
  readonly settings_json: string;
  readonly cooldown_until: number | null;
  readonly created_at: number;
  readonly updated_at: number;
}

function stripRegistryMeta(rawSettings: Record<string, unknown>): {
  userSettings: Record<string, unknown>;
  meta: StoredRegistryMeta | null;
} {
  const copy: Record<string, unknown> = {};
  let meta: StoredRegistryMeta | null = null;
  for (const [k, v] of Object.entries(rawSettings)) {
    if (k === REGISTRY_META_KEY && v !== null && typeof v === 'object') {
      meta = v as StoredRegistryMeta;
    } else {
      copy[k] = v;
    }
  }
  return { userSettings: copy, meta };
}

function packSettingsWithMeta(
  userSettings: Record<string, unknown>,
  meta: StoredRegistryMeta,
): Record<string, unknown> {
  const cleanUser: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(userSettings)) {
    if (k !== REGISTRY_META_KEY) {
      cleanUser[k] = v;
    }
  }
  return {
    ...cleanUser,
    [REGISTRY_META_KEY]: meta,
  };
}

export interface AgentProfileRegistryOptions {
  readonly db: NexaDatabase;
  readonly now?: () => number;
}

export class AgentProfileRegistry {
  private readonly nexaDb: NexaDatabase;
  private readonly nowFn: () => number;

  public constructor(options: AgentProfileRegistryOptions) {
    this.nexaDb = options.db;
    this.nowFn = options.now ?? (() => Date.now());
  }

  private hydrateRow(row: RawAgentProfileRow): RegisteredAgentEntry {
    const nowMs = this.nowFn();
    const adapterId = row.adapter_id as AdapterId;
    const template = ADAPTER_SEED_TEMPLATES[adapterId] ?? ADAPTER_SEED_TEMPLATES.codex;
    const parsedSettings = JSON.parse(row.settings_json) as Record<string, unknown>;
    const { userSettings, meta } = stripRegistryMeta(parsedSettings);
    const parsedRoles = JSON.parse(row.roles_json) as unknown;
    const parsedCostModel = JSON.parse(row.cost_model_json) as unknown;

    const profile = AgentProfile.parse({
      id: row.id,
      displayName: row.display_name,
      adapterId,
      provider: row.provider,
      model: row.model,
      roles: parsedRoles,
      enabled: row.enabled === 1,
      maxConcurrent: row.max_concurrent,
      costModel: parsedCostModel,
      settings: userSettings,
    });

    const cooldownActive = row.cooldown_until !== null && row.cooldown_until > nowMs;
    const cooldownUntilIso =
      row.cooldown_until !== null && row.cooldown_until > nowMs
        ? new Date(row.cooldown_until).toISOString()
        : null;

    const storedQuota = meta?.quotaState ?? 'UNKNOWN';
    const effectiveQuotaState: QuotaState =
      cooldownActive
        ? meta?.quotaState === 'EXHAUSTED'
          ? 'EXHAUSTED'
          : 'EXHAUSTED'
        : row.cooldown_until !== null && row.cooldown_until <= nowMs && storedQuota === 'EXHAUSTED'
          ? 'OK'
          : storedQuota;

    return {
      profile,
      capabilities: meta?.capabilities ?? template.capabilities,
      maxRiskTier: meta?.maxRiskTier ?? template.maxRiskTier,
      allowedPermissions: meta?.allowedPermissions ?? template.allowedPermissions,
      taskKindAffinity: meta?.taskKindAffinity ?? {},
      quotaState: effectiveQuotaState,
      cooldownUntil: cooldownUntilIso,
      cooldownReason: cooldownActive ? (meta?.cooldownReason ?? null) : null,
      healthy: meta?.healthy ?? true,
      installed: meta?.installed ?? true,
      networkEgress: meta?.networkEgress ?? template.networkEgress,
      telemetry: meta?.telemetry ?? createNeutralTelemetry(),
      categoryBenchmarks: meta?.categoryBenchmarks ?? {},
      demoCategoryBenchmarks: meta?.demoCategoryBenchmarks ?? {},
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }

  public getProfile(agentId: string): RegisteredAgentEntry | null {
    const row = this.nexaDb.db
      .prepare(
        `SELECT id, display_name, adapter_id, provider, model, roles_json, enabled,
                max_concurrent, cost_model_json, settings_json, cooldown_until, created_at, updated_at
           FROM agent_profiles WHERE id = ?`,
      )
      .get(agentId) as unknown as RawAgentProfileRow | undefined;
    return row ? this.hydrateRow(row) : null;
  }

  public listProfiles(filter?: ListProfilesFilter): readonly RegisteredAgentEntry[] {
    const rows = this.nexaDb.db
      .prepare(
        `SELECT id, display_name, adapter_id, provider, model, roles_json, enabled,
                max_concurrent, cost_model_json, settings_json, cooldown_until, created_at, updated_at
           FROM agent_profiles
          ORDER BY id ASC`,
      )
      .all() as unknown as RawAgentProfileRow[];

    return rows
      .map((r) => this.hydrateRow(r))
      .filter((entry) => {
        if (filter?.includeMock === false && entry.profile.adapterId === 'mock') {
          return false;
        }
        if (filter?.enabledOnly && !entry.profile.enabled) {
          return false;
        }
        if (filter?.adapterId && entry.profile.adapterId !== filter.adapterId) {
          return false;
        }
        if (filter?.provider && entry.profile.provider !== filter.provider) {
          return false;
        }
        return true;
      });
  }

  public upsertProfile(input: UpsertRegisteredAgentInput): RegisteredAgentEntry {
    const nowMs = this.nowFn();
    const template = ADAPTER_SEED_TEMPLATES[input.adapterId];
    const id = input.id ?? newId('agent', nowMs);

    return this.nexaDb.withImmediateTransaction((db) => {
      const existingRow = db
        .prepare(
          `SELECT id, display_name, adapter_id, provider, model, roles_json, enabled,
                  max_concurrent, cost_model_json, settings_json, cooldown_until, created_at, updated_at
             FROM agent_profiles WHERE id = ?`,
        )
        .get(id) as unknown as RawAgentProfileRow | undefined;

      const existing = existingRow ? this.hydrateRow(existingRow) : null;

      const validatedProfile = AgentProfile.parse({
        id,
        displayName: input.displayName,
        adapterId: input.adapterId,
        provider: input.provider,
        model: input.model !== undefined ? input.model : (existing?.profile.model ?? null),
        roles: input.roles ?? existing?.profile.roles ?? template.defaultRoles,
        enabled: input.enabled ?? existing?.profile.enabled ?? true,
        maxConcurrent: input.maxConcurrent ?? existing?.profile.maxConcurrent ?? 1,
        costModel: {
          inputUsdPerMTok:
            input.costModel?.inputUsdPerMTok !== undefined
              ? input.costModel.inputUsdPerMTok
              : (existing?.profile.costModel.inputUsdPerMTok ?? template.costModel.inputUsdPerMTok),
          outputUsdPerMTok:
            input.costModel?.outputUsdPerMTok !== undefined
              ? input.costModel.outputUsdPerMTok
              : (existing?.profile.costModel.outputUsdPerMTok ?? template.costModel.outputUsdPerMTok),
          flatUsdPerTask:
            input.costModel?.flatUsdPerTask !== undefined
              ? input.costModel.flatUsdPerTask
              : (existing?.profile.costModel.flatUsdPerTask ?? template.costModel.flatUsdPerTask),
          provenance:
            input.costModel?.provenance ??
            existing?.profile.costModel.provenance ??
            template.costModel.provenance,
        },
        settings: input.settings ?? existing?.profile.settings ?? {},
      });

      const mergedCapabilities = input.capabilities
        ? buildDefaultCapabilities({
            ...(existing?.capabilities ?? template.capabilities),
            ...input.capabilities,
          })
        : (existing?.capabilities ?? template.capabilities);

      const cooldownMs =
        input.cooldownUntil !== undefined
          ? input.cooldownUntil !== null
            ? Date.parse(input.cooldownUntil)
            : null
          : (existingRow?.cooldown_until ?? null);

      const meta: StoredRegistryMeta = {
        capabilities: mergedCapabilities,
        maxRiskTier: input.maxRiskTier ?? existing?.maxRiskTier ?? template.maxRiskTier,
        allowedPermissions:
          input.allowedPermissions ?? existing?.allowedPermissions ?? template.allowedPermissions,
        taskKindAffinity: input.taskKindAffinity ?? existing?.taskKindAffinity ?? {},
        quotaState: input.quotaState ?? existing?.quotaState ?? 'UNKNOWN',
        cooldownReason:
          input.cooldownReason !== undefined ? input.cooldownReason : (existing?.cooldownReason ?? null),
        healthy: input.healthy ?? existing?.healthy ?? true,
        installed: input.installed ?? existing?.installed ?? true,
        networkEgress: input.networkEgress ?? existing?.networkEgress ?? template.networkEgress,
        telemetry: existing?.telemetry ?? createNeutralTelemetry(),
        categoryBenchmarks: existing?.categoryBenchmarks ?? {},
        demoCategoryBenchmarks: existing?.demoCategoryBenchmarks ?? {},
      };

      const packedSettings = packSettingsWithMeta(validatedProfile.settings, meta);

      if (existingRow) {
        db.prepare(
          `UPDATE agent_profiles
              SET display_name = ?, adapter_id = ?, provider = ?, model = ?, roles_json = ?,
                  enabled = ?, max_concurrent = ?, cost_model_json = ?, settings_json = ?,
                  cooldown_until = ?, updated_at = ?
            WHERE id = ?`,
        ).run(
          validatedProfile.displayName,
          validatedProfile.adapterId,
          validatedProfile.provider,
          validatedProfile.model,
          canonicalJsonStringify(validatedProfile.roles),
          validatedProfile.enabled ? 1 : 0,
          validatedProfile.maxConcurrent,
          canonicalJsonStringify(validatedProfile.costModel),
          canonicalJsonStringify(packedSettings),
          cooldownMs,
          nowMs,
          id,
        );
      } else {
        db.prepare(
          `INSERT INTO agent_profiles (
            id, display_name, adapter_id, provider, model, roles_json, enabled, max_concurrent,
            cost_model_json, settings_json, cooldown_until, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          validatedProfile.displayName,
          validatedProfile.adapterId,
          validatedProfile.provider,
          validatedProfile.model,
          canonicalJsonStringify(validatedProfile.roles),
          validatedProfile.enabled ? 1 : 0,
          validatedProfile.maxConcurrent,
          canonicalJsonStringify(validatedProfile.costModel),
          canonicalJsonStringify(packedSettings),
          cooldownMs,
          nowMs,
          nowMs,
        );
      }

      const fresh = this.getProfile(id);
      if (!fresh) {
        throw new Error(`Failed to load upserted agent profile ${id}`);
      }
      return fresh;
    });
  }

  /**
   * Seeds neutral, zero-bias profiles across all 8 supported adapters (`UNRATED` priors).
   * Idempotent by `adapterId`: existing adapter profiles are preserved rather than overwritten.
   */
  public seedDefaultProfiles(options?: SeedDefaultProfilesOptions): readonly RegisteredAgentEntry[] {
    const existingByAdapter = new Map<AdapterId, RegisteredAgentEntry>();
    for (const entry of this.listProfiles({ includeMock: true })) {
      if (!existingByAdapter.has(entry.profile.adapterId)) {
        existingByAdapter.set(entry.profile.adapterId, entry);
      }
    }

    const adaptersToSeed = DEFAULT_ADAPTER_IDS.filter(
      (adapterId) => adapterId !== 'mock' || (options?.includeMock ?? false),
    );

    const results: RegisteredAgentEntry[] = [];
    let tickOffset = 0;
    const baseNow = this.nowFn();

    for (const adapterId of adaptersToSeed) {
      const existing = existingByAdapter.get(adapterId);
      if (existing) {
        results.push(existing);
        continue;
      }
      const tpl = ADAPTER_SEED_TEMPLATES[adapterId];
      const enabled = options?.enabledAdapters
        ? options.enabledAdapters.includes(adapterId)
        : true;
      const installed =
        options?.installedAdapters?.[adapterId] ?? (adapterId === 'mock' ? true : true);

      const seeded = this.upsertProfile({
        id: newId('agent', baseNow + tickOffset),
        displayName: tpl.displayName,
        adapterId,
        provider: tpl.provider,
        model: null,
        roles: tpl.defaultRoles,
        enabled,
        maxConcurrent: 1,
        costModel: tpl.costModel,
        capabilities: tpl.capabilities,
        maxRiskTier: tpl.maxRiskTier,
        allowedPermissions: tpl.allowedPermissions,
        networkEgress: tpl.networkEgress,
        installed,
        healthy: installed,
        quotaState: 'UNKNOWN',
      });
      tickOffset += 1;
      results.push(seeded);
    }

    return results;
  }

  public setEnabled(agentId: string, enabled: boolean): Result<RegisteredAgentEntry, NexaError> {
    const current = this.getProfile(agentId);
    if (!current) {
      return err(createNexaError('E_NOT_FOUND', `Agent profile not found: ${agentId}`));
    }
    const updated = this.upsertProfile({
      id: current.profile.id,
      displayName: current.profile.displayName,
      adapterId: current.profile.adapterId,
      provider: current.profile.provider,
      enabled,
    });
    return ok(updated);
  }

  public updateCapabilities(
    agentId: string,
    reportOrMap: CapabilityReport | Partial<Readonly<Record<CapabilityName, CapabilityStatus>>>,
    meta?: {
      readonly installed?: boolean;
      readonly healthy?: boolean;
      readonly networkEgress?: NetworkEgressMode;
    },
  ): Result<RegisteredAgentEntry, NexaError> {
    const current = this.getProfile(agentId);
    if (!current) {
      return err(createNexaError('E_NOT_FOUND', `Agent profile not found: ${agentId}`));
    }

    const capPatch: Partial<Record<CapabilityName, CapabilityStatus>> = {};
    let reportEgress: NetworkEgressMode | undefined;
    if ('capabilities' in reportOrMap && 'adapterId' in reportOrMap) {
      const report = reportOrMap as CapabilityReport;
      for (const cap of CapabilityName.options) {
        const entry = report.capabilities[cap];
        if (entry) {
          capPatch[cap] = entry.status;
        }
      }
      reportEgress = report.networkEgress;
    } else {
      Object.assign(capPatch, reportOrMap);
    }

    const updated = this.upsertProfile({
      id: current.profile.id,
      displayName: current.profile.displayName,
      adapterId: current.profile.adapterId,
      provider: current.profile.provider,
      capabilities: capPatch,
      installed: meta?.installed ?? current.installed,
      healthy: meta?.healthy ?? current.healthy,
      networkEgress: meta?.networkEgress ?? reportEgress ?? current.networkEgress,
    });
    return ok(updated);
  }

  /**
   * Marks an agent profile (and optionally all profiles sharing its provider) into a compliant
   * quota cool-down window (`DATA_CONTRACTS.md` §6.5 — default minimum 15 minutes).
   */
  public markQuotaCooldown(options: MarkQuotaCooldownOptions): readonly RegisteredAgentEntry[] {
    const nowMs = this.nowFn();
    const minWindow = options.cooldownMs ?? DEFAULT_QUOTA_COOLDOWN_MS;
    const effectiveCooldownMs = Math.max(options.retryAfterMs ?? 0, minWindow);
    const untilMs = nowMs + effectiveCooldownMs;
    const untilIso = new Date(untilMs).toISOString();
    const reason: ErrorCode = options.reason ?? 'E_QUOTA_EXHAUSTED';
    const quotaState: QuotaState = options.quotaState ?? 'EXHAUSTED';

    return this.nexaDb.withImmediateTransaction(() => {
      let targetProvider = options.provider;
      const targetIds = new Set<string>();

      if (options.agentId) {
        const direct = this.getProfile(options.agentId);
        if (direct) {
          targetIds.add(direct.profile.id);
          if (!targetProvider && (options.scope ?? 'PROVIDER') === 'PROVIDER') {
            targetProvider = direct.profile.provider;
          }
        }
      }

      if (targetProvider && (options.scope ?? 'PROVIDER') === 'PROVIDER') {
        for (const entry of this.listProfiles({ provider: targetProvider, includeMock: true })) {
          targetIds.add(entry.profile.id);
        }
      }

      const affected: RegisteredAgentEntry[] = [];
      for (const id of targetIds) {
        const cur = this.getProfile(id);
        if (!cur) continue;
        affected.push(
          this.upsertProfile({
            id: cur.profile.id,
            displayName: cur.profile.displayName,
            adapterId: cur.profile.adapterId,
            provider: cur.profile.provider,
            quotaState,
            cooldownUntil: untilIso,
            cooldownReason: reason,
          }),
        );
      }
      return affected;
    });
  }

  public clearQuotaCooldown(agentId: string): Result<RegisteredAgentEntry, NexaError> {
    const current = this.getProfile(agentId);
    if (!current) {
      return err(createNexaError('E_NOT_FOUND', `Agent profile not found: ${agentId}`));
    }
    const updated = this.upsertProfile({
      id: current.profile.id,
      displayName: current.profile.displayName,
      adapterId: current.profile.adapterId,
      provider: current.profile.provider,
      quotaState: 'OK',
      cooldownUntil: null,
      cooldownReason: null,
    });
    return ok(updated);
  }

  public isInCooldown(entry: RegisteredAgentEntry, nowMs: number = this.nowFn()): boolean {
    if (entry.cooldownUntil !== null) {
      const until = Date.parse(entry.cooldownUntil);
      if (Number.isFinite(until) && until > nowMs) {
        return true;
      }
    }
    return entry.quotaState === 'EXHAUSTED' && entry.cooldownUntil === null;
  }

  /**
   * Records a verified run outcome, advancing rolling telemetry & category Wilson-95 scores.
   * Demo runs (`isDemo: true`) are strictly segregated so they never pollute production routing!
   */
  public recordRunOutcome(input: RecordRunTelemetryInput): Result<RegisteredAgentEntry, NexaError> {
    const nowMs = this.nowFn();
    const recordedAtIso = input.recordedAt ?? new Date(nowMs).toISOString();
    const minSamples = input.minMeasuredSamples ?? DEFAULT_MIN_MEASURED_SAMPLES;
    const isDemo = input.isDemo ?? false;

    return this.nexaDb.withImmediateTransaction((db) => {
      const raw = db
        .prepare(
          `SELECT id, display_name, adapter_id, provider, model, roles_json, enabled,
                  max_concurrent, cost_model_json, settings_json, cooldown_until, created_at, updated_at
             FROM agent_profiles WHERE id = ?`,
        )
        .get(input.agentId) as unknown as RawAgentProfileRow | undefined;

      if (!raw) {
        return err(createNexaError('E_NOT_FOUND', `Agent profile not found: ${input.agentId}`));
      }

      const current = this.hydrateRow(raw);
      const succeeded = input.outcome === 'SUCCESS';

      const nextTelemetry = isDemo
        ? current.telemetry
        : advanceTelemetryStats(
            current.telemetry,
            input.outcome,
            input.durationMs,
            recordedAtIso,
            minSamples,
          );

      const nextCategoryBenchmarks = isDemo
        ? current.categoryBenchmarks
        : {
            ...current.categoryBenchmarks,
            [input.category]: advanceCategoryBenchmark(
              current.categoryBenchmarks[input.category],
              input.category,
              succeeded,
              input.durationMs,
              recordedAtIso,
              minSamples,
              false,
            ),
          };

      const nextDemoBenchmarks = isDemo
        ? {
            ...current.demoCategoryBenchmarks,
            [input.category]: advanceCategoryBenchmark(
              current.demoCategoryBenchmarks[input.category],
              input.category,
              succeeded,
              input.durationMs,
              recordedAtIso,
              minSamples,
              true,
            ),
          }
        : current.demoCategoryBenchmarks;

      const meta: StoredRegistryMeta = {
        capabilities: current.capabilities,
        maxRiskTier: current.maxRiskTier,
        allowedPermissions: current.allowedPermissions,
        taskKindAffinity: current.taskKindAffinity,
        quotaState: current.quotaState,
        cooldownReason: current.cooldownReason,
        healthy: current.healthy,
        installed: current.installed,
        networkEgress: current.networkEgress,
        telemetry: nextTelemetry,
        categoryBenchmarks: nextCategoryBenchmarks,
        demoCategoryBenchmarks: nextDemoBenchmarks,
      };

      const packed = packSettingsWithMeta(current.profile.settings, meta);
      db.prepare('UPDATE agent_profiles SET settings_json = ?, updated_at = ? WHERE id = ?').run(
        canonicalJsonStringify(packed),
        nowMs,
        input.agentId,
      );

      const refreshed = this.getProfile(input.agentId);
      if (!refreshed) {
        return err(createNexaError('E_INTERNAL', `Failed to reload profile ${input.agentId}`));
      }
      return ok(refreshed);
    });
  }
}

export function createAgentProfileRegistry(
  options: AgentProfileRegistryOptions,
): AgentProfileRegistry {
  return new AgentProfileRegistry(options);
}
