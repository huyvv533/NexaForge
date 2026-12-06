/**
 * Apache-2.0 — Unit & integration tests for @nexaforge/sdk
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NexaForgeError, newId } from '@nexaforge/contracts';
import {
  AdapterRegistry,
  ALL_CAPABILITY_NAMES,
  buildCapabilityReport,
  collectFileArtifact,
  createHostDiscoveryAdapters,
  createOutputChunk,
  estimateUsageFromText,
  ExternalCliDiscoveryAdapter,
  getHostCliDescriptor,
  HOST_CLI_DESCRIPTORS,
  isMockExecutionPermitted,
  mapAdapterProcessError,
  mapExitToAttemptOutcome,
  probeAllHostAgentClis,
  probeHostAgentCli,
  unknownUsage,
  Unsupported,
  unsupportedCapability,
  writeTextArtifact,
} from '../src/index.js';
import { defineAdapterConformanceSuite } from '@nexaforge/sdk/conformance';

defineAdapterConformanceSuite({
  suiteName: 'ExternalCliDiscoveryAdapter conformance with skipExecutionIfUninstalled',
  createAdapter: () => {
    const desc = getHostCliDescriptor('claude-code');
    if (!desc) throw new Error('missing claude-code descriptor');
    return new ExternalCliDiscoveryAdapter(desc, { env: { PATH: '' } });
  },
  skipExecutionIfUninstalled: true,
});

describe('@nexaforge/sdk helpers & error semantics', () => {
  let tempDir = '';

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-sdk-test-'));
  });

  afterEach(() => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('unsupportedCapability() throws NexaForgeError with E_ADAPTER_UNSUPPORTED and retriable=false', () => {
    expect(() => unsupportedCapability('nativeWorktree')).toThrowError(NexaForgeError);
    try {
      unsupportedCapability('nativeWorktree', 'ollama');
    } catch (err) {
      expect(err).toBeInstanceOf(NexaForgeError);
      const nexa = err as NexaForgeError;
      expect(nexa.code).toBe('E_ADAPTER_UNSUPPORTED');
      expect(nexa.retriable).toBe(false);
      expect(nexa.details).toEqual({ capability: 'nativeWorktree', adapterId: 'ollama' });
    }

    const resNoAdapter = Unsupported('costReporting');
    expect(resNoAdapter.ok).toBe(false);
    if (!resNoAdapter.ok) {
      expect(resNoAdapter.error.code).toBe('E_ADAPTER_UNSUPPORTED');
    }

    const resWithAdapter = Unsupported('costReporting', 'codex');
    expect(resWithAdapter.ok).toBe(false);
    if (!resWithAdapter.ok) {
      expect(resWithAdapter.error.code).toBe('E_ADAPTER_UNSUPPORTED');
      expect(resWithAdapter.error.details['adapterId']).toBe('codex');
    }
  });

  it('buildCapabilityReport populates all 16 capabilities deterministically', () => {
    const report = buildCapabilityReport({
      adapterId: 'codex',
      adapterVersion: '0.1.0',
      toolVersion: 'codex-cli 0.166.0',
      networkEgress: 'PROVIDER_API',
      capabilities: {
        nonInteractiveExecution: { status: 'SUPPORTED', note: 'codex exec' },
        costReporting: { status: 'UNSUPPORTED', note: 'No USD field' },
      },
      defaultStatus: 'UNVERIFIED',
    });

    expect(Object.keys(report.capabilities)).toHaveLength(ALL_CAPABILITY_NAMES.length);
    expect(report.capabilities.nonInteractiveExecution.status).toBe('SUPPORTED');
    expect(report.capabilities.costReporting.status).toBe('UNSUPPORTED');
    expect(report.capabilities.sessionResume.status).toBe('UNVERIFIED');
  });

  it('createOutputChunk strips ANSI control codes, redacts secrets, and tags UNTRUSTED_AGENT_OUTPUT', () => {
    const fakeKey = `sk-${'A'.repeat(48)}`;
    const chunk = createOutputChunk(0, 'stdout', `\u001b[31mLeak: ${fakeKey}\u001b[0m`);
    expect(chunk.trust).toBe('UNTRUSTED_AGENT_OUTPUT');
    expect(chunk.data).not.toContain('\u001b[31m');
    expect(chunk.data).not.toContain(fakeKey);
  });

  it('writeTextArtifact & collectFileArtifact hash files inside workspace and reject traversal', () => {
    const written = writeTextArtifact({
      artifactRootDir: tempDir,
      relativeFileName: 'logs/stdout.txt',
      content: 'hello deterministic artifact',
      kind: 'STDOUT',
    });
    expect(written.ok).toBe(true);
    if (!written.ok) return;
    expect(written.value.bytes).toBeGreaterThan(0);

    const collected = collectFileArtifact({
      workspaceRoot: tempDir,
      candidatePath: 'logs/stdout.txt',
      kind: 'STDOUT',
    });
    expect(collected.ok).toBe(true);
    if (collected.ok) {
      expect(collected.value.sha256).toBe(written.value.sha256);
    }

    const escaped = collectFileArtifact({
      workspaceRoot: tempDir,
      candidatePath: '../outside.txt',
      kind: 'OTHER',
    });
    expect(escaped.ok).toBe(false);
    if (!escaped.ok) {
      expect(escaped.error.code).toBe('E_PATH_ESCAPE');
    }
  });

  it('estimateUsageFromText & unknownUsage emit honest ESTIMATED and UNKNOWN provenance', () => {
    const est = estimateUsageFromText({
      inputText: '12345678',
      outputText: '1234',
      wallMs: 42,
    });
    expect(est.provenance).toBe('ESTIMATED');
    expect(est.source).toBe('ESTIMATED_FROM_CHARS');
    expect(est.inputTokens).toBe(2);
    expect(est.outputTokens).toBe(1);

    const unk = unknownUsage(15);
    expect(unk.provenance).toBe('UNKNOWN');
    expect(unk.source).toBe('NONE');
    expect(unk.inputTokens).toBeNull();
  });

  it('mapExitToAttemptOutcome & mapAdapterProcessError map codes deterministically', () => {
    expect(mapExitToAttemptOutcome({ exitCode: 0, signal: null })).toBe('EXITED');
    expect(mapExitToAttemptOutcome({ exitCode: 1, signal: null })).toBe('CRASHED');
    expect(mapExitToAttemptOutcome({ exitCode: 0, signal: 'SIGKILL' })).toBe('CRASHED');
    expect(mapExitToAttemptOutcome({ exitCode: null, signal: null, timedOut: true })).toBe('TIMED_OUT');
    expect(mapExitToAttemptOutcome({ exitCode: null, signal: null, cancelled: true })).toBe('CANCELLED');
    expect(mapExitToAttemptOutcome({ exitCode: null, signal: null, leaseLost: true })).toBe('LEASE_LOST');

    const enoent = mapAdapterProcessError({ code: 'ENOENT', message: 'spawn missing' }, 'claude-code', 'claude');
    expect(enoent.code).toBe('E_ADAPTER_UNAVAILABLE');
    expect(enoent.retriable).toBe(true);

    const eperm = mapAdapterProcessError({ code: 'EACCES', message: 'denied' }, 'codex');
    expect(eperm.code).toBe('E_PERMISSION_DENIED');
    expect(eperm.retriable).toBe(false);

    const proto = mapAdapterProcessError(new Error('malformed json line'), 'gemini');
    expect(proto.code).toBe('E_ADAPTER_PROTOCOL');

    const passthrough = mapAdapterProcessError(
      new NexaForgeError('E_QUOTA_EXHAUSTED', 'limit hit'),
      'codex',
    );
    expect(passthrough.code).toBe('E_QUOTA_EXHAUSTED');
  });
});

describe('@nexaforge/sdk AdapterRegistry & Host CLI Prober', () => {
  it('enforces mock adapter production guard and lists real vs mock adapters cleanly', async () => {
    expect(isMockExecutionPermitted({ env: {} })).toBe(false);
    expect(isMockExecutionPermitted({ allowMock: true, env: {} })).toBe(true);
    expect(isMockExecutionPermitted({ env: { NEXAFORGE_ENV: 'test' } })).toBe(true);
    expect(isMockExecutionPermitted({ env: { NEXAFORGE_ENV: 'demo' } })).toBe(true);

    const registry = new AdapterRegistry();
    for (const adapter of createHostDiscoveryAdapters({ env: { PATH: '' } })) {
      registry.register(adapter);
    }

    expect(registry.has('codex')).toBe(true);
    expect(registry.list()).toHaveLength(HOST_CLI_DESCRIPTORS.length);

    // Duplicate registration throws unless replace=true
    const codexDesc = getHostCliDescriptor('codex');
    expect(codexDesc).toBeDefined();
    if (!codexDesc) return;
    const dup = new ExternalCliDiscoveryAdapter(codexDesc, { env: { PATH: '' } });
    expect(() => registry.register(dup)).toThrowError(NexaForgeError);
    registry.register(dup, { replace: true });

    const missing = registry.resolve('mock', { env: {} });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('E_PERMISSION_DENIED');
    }

    const missingAllowed = registry.resolve('mock', { allowMock: true, env: {} });
    expect(missingAllowed.ok).toBe(false);
    if (!missingAllowed.ok) {
      expect(missingAllowed.error.code).toBe('E_ADAPTER_UNAVAILABLE');
    }

    const discovered = await registry.discoverAll();
    expect(discovered).toHaveLength(7);
    expect(discovered.every((d) => d.discovery.ok && !d.discovery.value.installed)).toBe(true);

    const health = await registry.checkHealthAll();
    expect(health).toHaveLength(7);
    expect(health.every((h) => h.health.status === 'UNAVAILABLE')).toBe(true);

    const caps = await registry.reportAllCapabilities();
    expect(caps.size).toBe(7);

    // Validate ExternalCliDiscoveryAdapter unsupported execution methods return E_ADAPTER_UNSUPPORTED
    const badCfg = dup.validateConfig('bad');
    expect(badCfg.ok).toBe(false);
    const okCfg = dup.validateConfig({ model: 'o3' });
    expect(okCfg.ok).toBe(true);

    const unavailUsage = await dup.getUsage({
      executionId: 'exec_1',
      sessionId: 'sess_01J00000000000000000000000',
      pid: null,
      pidStartedAt: null,
    });
    expect(unavailUsage.ok).toBe(false);
    if (!unavailUsage.ok) {
      expect(unavailUsage.error.code).toBe('E_ADAPTER_UNSUPPORTED');
    }

    const dummyExec = {
      executionId: 'exec_1',
      sessionId: newId('sess'),
      pid: null,
      pidStartedAt: null,
    };
    const startUnsupported = await dup.startSession({
      taskId: newId('task'),
      attemptId: newId('att'),
      agent: {
        id: newId('agent'),
        displayName: 'Codex',
        adapterId: 'codex',
        provider: 'openai',
        model: null,
        roles: ['AUTHOR'],
        enabled: true,
        maxConcurrent: 1,
        costModel: {
          inputUsdPerMTok: null,
          outputUsdPerMTok: null,
          flatUsdPerTask: null,
          provenance: 'UNKNOWN',
        },
        settings: {},
      },
      worktreePath: os.tmpdir(),
      grantedPermissions: ['fs:read'],
      envAllowlist: [],
      timeoutMs: 5_000,
    });
    expect(startUnsupported.ok).toBe(false);
    expect(
      (
        await dup.executeTask(
          {
            sessionId: dummyExec.sessionId,
            adapterId: 'codex',
            nativeSessionId: null,
            startedAt: new Date().toISOString(),
          },
          { prompt: 'x', handoff: null, outputSchemaPath: null },
        )
      ).ok,
    ).toBe(false);
    expect((await dup.cancelExecution(dummyExec, { graceful: true, graceMs: 100 })).ok).toBe(false);
    expect((await dup.collectArtifacts(dummyExec)).ok).toBe(false);
    const streamItems = [];
    for await (const item of dup.streamOutput(dummyExec)) {
      streamItems.push(item);
    }
    expect(streamItems).toHaveLength(0);

    expect(registry.unregister('ollama')).toBe(true);
    expect(registry.has('ollama')).toBe(false);
    registry.clear();
    expect(registry.list()).toHaveLength(0);
  });

  it('probes real host AI CLIs safely without shell interpolation', async () => {
    const codexDesc = getHostCliDescriptor('codex');
    expect(codexDesc).toBeDefined();
    if (!codexDesc) return;
    const single = await probeHostAgentCli(codexDesc);
    expect(single.adapterId).toBe('codex');
    if (single.installed && single.executablePath) {
      expect(single.executablePath.toLowerCase().endsWith('.ps1')).toBe(false);
    }

    const allEmptyPath = await probeAllHostAgentClis({ env: { PATH: '' } });
    expect(allEmptyPath).toHaveLength(7);
    expect(allEmptyPath.every((p) => !p.installed && p.detail === 'NOT_FOUND')).toBe(true);
  });
});
