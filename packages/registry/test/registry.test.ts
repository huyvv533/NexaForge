// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CapabilityName, CapabilityReport, newId } from '@nexaforge/contracts';
import { closeDatabase, openDatabase, type NexaDatabase } from '@nexaforge/database';
import {
  AgentProfileRegistry,
  computeMedian,
  computeWilsonLower95,
  createAgentProfileRegistry,
  DEFAULT_ADAPTER_IDS,
  DEFAULT_QUOTA_COOLDOWN_MS,
  deriveProvenance,
} from '../src/index.js';

describe('@nexaforge/registry — AgentProfileRegistry & neutral telemetry', () => {
  let tmpDir: string;
  let nexaDb: NexaDatabase;
  let fakeNowMs: number;
  let registry: AgentProfileRegistry;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-registry-test-'));
    nexaDb = openDatabase(path.join(tmpDir, 'nexaforge.db'));
    fakeNowMs = Date.parse('2026-12-04T19:00:00.000Z');
    registry = createAgentProfileRegistry({
      db: nexaDb,
      now: () => fakeNowMs,
    });
  });

  afterEach(() => {
    closeDatabase(nexaDb);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('seeds all 8 adapters with neutral UNRATED priors and zero hardcoded winner bias', () => {
    const withoutMock = registry.seedDefaultProfiles({ includeMock: false });
    expect(withoutMock).toHaveLength(7);
    expect(registry.listProfiles({ includeMock: false })).toHaveLength(7);

    // Idempotent second call + adding mock
    const withMock = registry.seedDefaultProfiles({
      includeMock: true,
      enabledAdapters: ['codex', 'antigravity', 'ollama'],
      installedAdapters: { codex: true, antigravity: true, 'claude-code': false },
    });
    expect(withMock).toHaveLength(8);
    expect(DEFAULT_ADAPTER_IDS).toHaveLength(8);

    for (const entry of withMock) {
      expect(entry.telemetry.totalRuns).toBe(0);
      expect(entry.telemetry.successRate).toBeNull();
      expect(entry.telemetry.reworkRate).toBeNull();
      expect(entry.telemetry.medianDurationMs).toBeNull();
      expect(entry.telemetry.provenance).toBe('UNRATED');
      expect(Object.keys(entry.categoryBenchmarks)).toHaveLength(0);
    }

    const ollama = registry.listProfiles({ adapterId: 'ollama' })[0];
    expect(ollama?.networkEgress).toBe('NONE');
    expect(ollama?.capabilities.workingDirectory).toBe('UNSUPPORTED');

    const enabledOnly = registry.listProfiles({ enabledOnly: true, includeMock: true });
    expect(enabledOnly.length).toBeGreaterThanOrEqual(7);
  });

  it('upserts custom user settings cleanly, toggles enabled state, and updates capabilities', () => {
    const agentId = newId('agent', fakeNowMs);
    const created = registry.upsertProfile({
      id: agentId,
      displayName: 'Custom Codex o3',
      adapterId: 'codex',
      provider: 'openai',
      model: 'o3',
      maxConcurrent: 2,
      costModel: {
        inputUsdPerMTok: 2.0,
        outputUsdPerMTok: 8.0,
        flatUsdPerTask: null,
        provenance: 'USER_CONFIGURED',
      },
      settings: { reasoningEffort: 'high' },
      maxRiskTier: 'HIGH',
      allowedPermissions: ['fs:read', 'fs:write', 'proc:exec'],
      taskKindAffinity: { CODE_CHANGE: 0.85 },
    });

    expect(created.profile.settings).toEqual({ reasoningEffort: 'high' });
    expect(created.maxRiskTier).toBe('HIGH');
    expect(created.taskKindAffinity.CODE_CHANGE).toBe(0.85);

    const disabled = registry.setEnabled(agentId, false);
    expect(disabled.ok).toBe(true);
    if (disabled.ok) {
      expect(disabled.value.profile.enabled).toBe(false);
    }
    expect(registry.setEnabled(newId('agent', fakeNowMs + 99), true).ok).toBe(false);

    // Partial capability map update
    const capMapRes = registry.updateCapabilities(
      agentId,
      { quotaReporting: 'SUPPORTED' },
      { healthy: false, installed: true },
    );
    expect(capMapRes.ok).toBe(true);
    if (capMapRes.ok) {
      expect(capMapRes.value.capabilities.quotaReporting).toBe('SUPPORTED');
      expect(capMapRes.value.healthy).toBe(false);
    }

    // Full CapabilityReport update
    const fullCaps = Object.fromEntries(
      CapabilityName.options.map((c) => [c, { status: 'SUPPORTED' as const, note: 'verified' }]),
    );
    const report = CapabilityReport.parse({
      adapterId: 'codex',
      adapterVersion: '0.1.0',
      toolVersion: 'codex-cli 0.166.0',
      capabilities: fullCaps,
      networkEgress: 'PROVIDER_API',
      checkedAt: new Date(fakeNowMs).toISOString(),
    });
    const fullRes = registry.updateCapabilities(agentId, report, { healthy: true });
    expect(fullRes.ok).toBe(true);
    if (fullRes.ok) {
      expect(fullRes.value.capabilities.costReporting).toBe('SUPPORTED');
      expect(fullRes.value.healthy).toBe(true);
    }

    expect(
      registry.updateCapabilities(newId('agent', fakeNowMs + 500), { healthCheck: 'SUPPORTED' }).ok,
    ).toBe(false);
  });

  it('manages provider-scoped and agent-scoped quota cooldowns with deterministic expiry', () => {
    const p1 = registry.upsertProfile({
      id: newId('agent', fakeNowMs + 1),
      displayName: 'OpenAI Codex Fast',
      adapterId: 'codex',
      provider: 'openai',
    });
    const p2 = registry.upsertProfile({
      id: newId('agent', fakeNowMs + 2),
      displayName: 'OpenAI Codex Deep',
      adapterId: 'codex',
      provider: 'openai',
    });
    const p3 = registry.upsertProfile({
      id: newId('agent', fakeNowMs + 3),
      displayName: 'Antigravity Pro',
      adapterId: 'antigravity',
      provider: 'google-antigravity',
    });

    // Provider-scoped cooldown propagates across all openai profiles (never letting router hop keys/profiles)
    const cooled = registry.markQuotaCooldown({
      agentId: p1.profile.id,
      scope: 'PROVIDER',
      retryAfterMs: 20 * 60_000,
    });
    expect(cooled).toHaveLength(2);

    const p1After = registry.getProfile(p1.profile.id)!;
    const p2After = registry.getProfile(p2.profile.id)!;
    const p3After = registry.getProfile(p3.profile.id)!;

    expect(registry.isInCooldown(p1After, fakeNowMs)).toBe(true);
    expect(registry.isInCooldown(p2After, fakeNowMs)).toBe(true);
    expect(registry.isInCooldown(p3After, fakeNowMs)).toBe(false);
    expect(Date.parse(p1After.cooldownUntil!)).toBe(fakeNowMs + 20 * 60_000);

    // Advance clock past 20 minutes -> cooldown automatically expires!
    fakeNowMs += 20 * 60_000 + 1_000;
    const p1Expired = registry.getProfile(p1.profile.id)!;
    expect(p1Expired.cooldownUntil).toBeNull();
    expect(p1Expired.quotaState).toBe('OK');
    expect(registry.isInCooldown(p1Expired, fakeNowMs)).toBe(false);

    // Agent-only cooldown + manual clear
    const singleCool = registry.markQuotaCooldown({
      agentId: p3.profile.id,
      scope: 'AGENT',
    });
    expect(singleCool).toHaveLength(1);
    expect(Date.parse(singleCool[0]!.cooldownUntil!)).toBe(fakeNowMs + DEFAULT_QUOTA_COOLDOWN_MS);

    const cleared = registry.clearQuotaCooldown(p3.profile.id);
    expect(cleared.ok).toBe(true);
    if (cleared.ok) {
      expect(cleared.value.cooldownUntil).toBeNull();
      expect(cleared.value.quotaState).toBe('OK');
    }
    expect(registry.clearQuotaCooldown(newId('agent', fakeNowMs + 999)).ok).toBe(false);
  });

  it('tracks rolling telemetry, Wilson-95 progression (UNRATED -> INSUFFICIENT_DATA -> MEASURED), and segregates DEMO runs', () => {
    expect(computeWilsonLower95(0, 0)).toBe(0);
    expect(computeWilsonLower95(5, 5)).toBeGreaterThan(0.5);
    expect(computeMedian([])).toBeNull();
    expect(computeMedian([100, 300])).toBe(200);
    expect(computeMedian([400, 100, 250])).toBe(250);
    expect(deriveProvenance(0, 5, false)).toBe('UNRATED');
    expect(deriveProvenance(3, 5, false)).toBe('INSUFFICIENT_DATA');
    expect(deriveProvenance(5, 5, false)).toBe('MEASURED');
    expect(deriveProvenance(10, 5, true)).toBe('DEMO');

    const agent = registry.upsertProfile({
      id: newId('agent', fakeNowMs + 10),
      displayName: 'Measured Agent',
      adapterId: 'antigravity',
      provider: 'google-antigravity',
    });

    // Demo run must NOT pollute production telemetry or categoryBenchmarks
    const demoRes = registry.recordRunOutcome({
      agentId: agent.profile.id,
      category: 'BUG_FIX',
      outcome: 'SUCCESS',
      durationMs: 900,
      isDemo: true,
    });
    expect(demoRes.ok).toBe(true);
    if (demoRes.ok) {
      expect(demoRes.value.telemetry.totalRuns).toBe(0);
      expect(demoRes.value.categoryBenchmarks.BUG_FIX).toBeUndefined();
      expect(demoRes.value.demoCategoryBenchmarks.BUG_FIX?.provenance).toBe('DEMO');
    }

    // 3 real runs -> INSUFFICIENT_DATA
    registry.recordRunOutcome({
      agentId: agent.profile.id,
      category: 'BUG_FIX',
      outcome: 'SUCCESS',
      durationMs: 1200,
    });
    registry.recordRunOutcome({
      agentId: agent.profile.id,
      category: 'BUG_FIX',
      outcome: 'REWORK',
      durationMs: 1800,
    });
    const after3 = registry.recordRunOutcome({
      agentId: agent.profile.id,
      category: 'BUG_FIX',
      outcome: 'SUCCESS',
      durationMs: 1500,
    });
    expect(after3.ok).toBe(true);
    if (after3.ok) {
      expect(after3.value.telemetry.provenance).toBe('INSUFFICIENT_DATA');
      expect(after3.value.categoryBenchmarks.BUG_FIX?.provenance).toBe('INSUFFICIENT_DATA');
    }

    // 2 more runs (total 5) -> MEASURED!
    registry.recordRunOutcome({
      agentId: agent.profile.id,
      category: 'BUG_FIX',
      outcome: 'SUCCESS',
      durationMs: 1100,
    });
    const after5 = registry.recordRunOutcome({
      agentId: agent.profile.id,
      category: 'BUG_FIX',
      outcome: 'FAILED',
      durationMs: 2000,
    });
    expect(after5.ok).toBe(true);
    if (after5.ok) {
      expect(after5.value.telemetry.totalRuns).toBe(5);
      expect(after5.value.telemetry.provenance).toBe('MEASURED');
      expect(after5.value.telemetry.successRate).toBe(0.6);
      expect(after5.value.telemetry.reworkRate).toBe(0.2);
      expect(after5.value.telemetry.medianDurationMs).toBe(1500);
      expect(after5.value.categoryBenchmarks.BUG_FIX?.provenance).toBe('MEASURED');
      expect(after5.value.categoryBenchmarks.BUG_FIX?.wilsonLower95).toBeGreaterThan(0);
    }

    expect(
      registry.recordRunOutcome({
        agentId: newId('agent', fakeNowMs + 888),
        category: 'BUG_FIX',
        outcome: 'SUCCESS',
        durationMs: 100,
      }).ok,
    ).toBe(false);
  });
});
