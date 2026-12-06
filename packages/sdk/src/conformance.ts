/**
 * Apache-2.0 — NexaForge Unified Adapter SDK (@nexaforge/sdk)
 * Reusable 10-method AgentAdapter lifecycle conformance suite for Vitest
 * (aligned with docs/testing/TEST_STRATEGY.md §2.3 & docs/DATA_CONTRACTS.md §8.2).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ArtifactRef,
  CancelResult,
  CapabilityName,
  CapabilityReport,
  DiscoveryResult,
  ExecutionHandle,
  HealthStatus,
  newId,
  OutputChunk,
  SessionHandle,
  UsageRecord,
  ValidatedAdapterConfig,
  type AgentAdapter,
  type AgentProfile,
  type ExecuteTaskRequest,
  type StartSessionRequest,
} from '@nexaforge/contracts';

export interface ConformanceFixtureContext {
  readonly worktreeDir: string;
  readonly adapter: AgentAdapter;
}

export interface DefineAdapterConformanceOptions {
  readonly suiteName?: string;
  readonly createAdapter: (worktreeDir: string) => AgentAdapter | Promise<AgentAdapter>;
  readonly validSettings?: Record<string, unknown>;
  readonly invalidSettings?: unknown;
  readonly buildAgentProfile?: (adapter: AgentAdapter) => AgentProfile;
  readonly buildExecuteRequest?: (ctx: ConformanceFixtureContext) => ExecuteTaskRequest;
  readonly buildCancellableExecuteRequest?: (ctx: ConformanceFixtureContext) => ExecuteTaskRequest | null;
  readonly skipExecutionIfUninstalled?: boolean;
}

function defaultAgentProfile(adapter: AgentAdapter): AgentProfile {
  return {
    id: newId('agent'),
    displayName: `Conformance ${adapter.id}`,
    adapterId: adapter.id,
    provider: adapter.id === 'mock' ? 'nexaforge-mock' : adapter.id,
    model: null,
    roles: ['AUTHOR', 'REVIEWER'],
    enabled: true,
    maxConcurrent: 2,
    costModel: {
      inputUsdPerMTok: null,
      outputUsdPerMTok: null,
      flatUsdPerTask: null,
      provenance: 'UNKNOWN',
    },
    settings: adapter.id === 'mock' ? { allowMock: true } : {},
  };
}

export function defineAdapterConformanceSuite(
  factoryOrOptions:
    | ((worktreeDir: string) => AgentAdapter | Promise<AgentAdapter>)
    | DefineAdapterConformanceOptions,
): void {
  const options: DefineAdapterConformanceOptions =
    typeof factoryOrOptions === 'function'
      ? { createAdapter: factoryOrOptions }
      : factoryOrOptions;

  const label = options.suiteName ?? 'AgentAdapter 10-method lifecycle conformance';

  describe(label, () => {
    let tempWorktreeDir = '';
    let adapter!: AgentAdapter;

    beforeEach(async () => {
      tempWorktreeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-conformance-'));
      fs.writeFileSync(path.join(tempWorktreeDir, 'README.md'), '# Conformance Fixture\n', 'utf8');
      adapter = await options.createAdapter(tempWorktreeDir);
    });

    afterEach(() => {
      if (tempWorktreeDir && fs.existsSync(tempWorktreeDir)) {
        fs.rmSync(tempWorktreeDir, { recursive: true, force: true });
      }
    });

    it('1. discover() returns schema-valid DiscoveryResult and never points to a .ps1 shim', async () => {
      const res = await adapter.discover();
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      const parsed = DiscoveryResult.safeParse(res.value);
      expect(parsed.success).toBe(true);
      if (res.value.executablePath !== null) {
        expect(res.value.executablePath.toLowerCase().endsWith('.ps1')).toBe(false);
      }
    });

    it('2. validateConfig() validates good config and rejects malformed non-object settings', () => {
      const validInput =
        options.validSettings ?? (adapter.id === 'mock' ? { allowMock: true } : {});
      const okRes = adapter.validateConfig(validInput);
      expect(okRes.ok).toBe(true);
      if (okRes.ok) {
        expect(ValidatedAdapterConfig.safeParse(okRes.value).success).toBe(true);
        expect(okRes.value.adapterId).toBe(adapter.id);
      }

      const badInput = options.invalidSettings !== undefined ? options.invalidSettings : 'not-an-object';
      const badRes = adapter.validateConfig(badInput);
      expect(badRes.ok).toBe(false);
      if (!badRes.ok) {
        expect(badRes.error.code).toBe('E_VALIDATION');
      }
    });

    it('3. reportCapabilities() covers all 16 canonical CapabilityName entries', async () => {
      const report = await adapter.reportCapabilities();
      const parsed = CapabilityReport.safeParse(report);
      expect(parsed.success).toBe(true);
      expect(report.adapterId).toBe(adapter.id);
      for (const cap of CapabilityName.options) {
        expect(report.capabilities[cap]).toBeDefined();
      }
    });

    it('4. getHealthStatus() returns schema-valid HealthStatus', async () => {
      const health = await adapter.getHealthStatus();
      const parsed = HealthStatus.safeParse(health);
      expect(parsed.success).toBe(true);
    });

    it('5-9. startSession -> executeTask -> streamOutput -> collectArtifacts -> getUsage conform to contracts', async () => {
      const discovery = await adapter.discover();
      if (
        options.skipExecutionIfUninstalled === true &&
        (!discovery.ok || !discovery.value.installed)
      ) {
        expect(discovery.ok).toBe(true);
        return;
      }

      const startReq: StartSessionRequest = {
        taskId: newId('task'),
        attemptId: newId('att'),
        agent: options.buildAgentProfile ? options.buildAgentProfile(adapter) : defaultAgentProfile(adapter),
        worktreePath: tempWorktreeDir,
        grantedPermissions: ['fs:read', 'fs:write'],
        envAllowlist: ['PATH', 'SYSTEMROOT', 'TEMP', 'TMP'],
        timeoutMs: 15_000,
      };

      const sessionRes = await adapter.startSession(startReq);
      expect(sessionRes.ok).toBe(true);
      if (!sessionRes.ok) return;
      expect(SessionHandle.safeParse(sessionRes.value).success).toBe(true);

      const execReq: ExecuteTaskRequest = options.buildExecuteRequest
        ? options.buildExecuteRequest({ worktreeDir: tempWorktreeDir, adapter })
        : {
            prompt: 'Inspect README.md and report summary.',
            handoff: null,
            outputSchemaPath: null,
          };

      const execRes = await adapter.executeTask(sessionRes.value, execReq);
      expect(execRes.ok).toBe(true);
      if (!execRes.ok) return;
      expect(ExecutionHandle.safeParse(execRes.value).success).toBe(true);

      const chunks: OutputChunk[] = [];
      for await (const chunk of adapter.streamOutput(execRes.value)) {
        expect(OutputChunk.safeParse(chunk).success).toBe(true);
        expect(chunk.trust).toBe('UNTRUSTED_AGENT_OUTPUT');
        if (chunks.length > 0) {
          const prev = chunks[chunks.length - 1];
          if (prev) {
            expect(chunk.seq).toBeGreaterThan(prev.seq);
          }
        }
        chunks.push(chunk);
      }
      expect(chunks.length).toBeGreaterThan(0);

      const artifactsRes = await adapter.collectArtifacts(execRes.value);
      expect(artifactsRes.ok).toBe(true);
      if (artifactsRes.ok) {
        for (const art of artifactsRes.value) {
          expect(ArtifactRef.safeParse(art).success).toBe(true);
          expect(fs.existsSync(art.path)).toBe(true);
        }
      }

      const usageRes = await adapter.getUsage(execRes.value);
      if (usageRes.ok) {
        expect(UsageRecord.safeParse(usageRes.value).success).toBe(true);
      } else {
        expect(usageRes.error.code).toBe('E_ADAPTER_UNSUPPORTED');
      }

      // Idempotent post-completion cancelExecution check
      const postCancel = await adapter.cancelExecution(execRes.value, {
        graceful: true,
        graceMs: 1_000,
      });
      expect(postCancel.ok).toBe(true);
      if (postCancel.ok) {
        expect(CancelResult.safeParse(postCancel.value).success).toBe(true);
      }
    });

    it('10. cancelExecution() cleanly cancels an active execution when supported', async () => {
      if (!options.buildCancellableExecuteRequest) {
        const caps = await adapter.reportCapabilities();
        expect(caps.capabilities.cancellation).toBeDefined();
        return;
      }

      const cancellableReq = options.buildCancellableExecuteRequest({
        worktreeDir: tempWorktreeDir,
        adapter,
      });
      if (cancellableReq === null) {
        expect(cancellableReq).toBeNull();
        return;
      }

      const sessionRes = await adapter.startSession({
        taskId: newId('task'),
        attemptId: newId('att'),
        agent: options.buildAgentProfile ? options.buildAgentProfile(adapter) : defaultAgentProfile(adapter),
        worktreePath: tempWorktreeDir,
        grantedPermissions: ['fs:read'],
        envAllowlist: ['PATH'],
        timeoutMs: 15_000,
      });
      expect(sessionRes.ok).toBe(true);
      if (!sessionRes.ok) return;

      const execRes = await adapter.executeTask(sessionRes.value, cancellableReq);
      expect(execRes.ok).toBe(true);
      if (!execRes.ok) return;

      const cancelRes = await adapter.cancelExecution(execRes.value, {
        graceful: true,
        graceMs: 2_000,
      });
      expect(cancelRes.ok).toBe(true);
      if (cancelRes.ok) {
        expect(CancelResult.safeParse(cancelRes.value).success).toBe(true);
        expect(cancelRes.value.terminated).toBe(true);
      }
    });
  });
}

export const runAdapterConformance = defineAdapterConformanceSuite;
