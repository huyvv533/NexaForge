/**
 * Apache-2.0 — Conformance & scenario tests for @nexaforge/adapter-mock
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newId, sha256Hex, type AgentProfile, type StartSessionRequest } from '@nexaforge/contracts';
import { defineAdapterConformanceSuite } from '@nexaforge/sdk/conformance';
import {
  createMockAdapter,
  encodeMockScenarioPrompt,
  extractMockScenarioFromPrompt,
} from '../src/index.js';

// 1. Run the shared 10-method SDK conformance suite against @nexaforge/adapter-mock
defineAdapterConformanceSuite({
  suiteName: '@nexaforge/adapter-mock conforms to 10-method AgentAdapter contract',
  createAdapter: () => createMockAdapter({ allowMock: true }),
  buildExecuteRequest: () => ({
    prompt: encodeMockScenarioPrompt({
      kind: 'write_files',
      files: [{ path: 'src/fixed.js', content: 'export const ok = true;\n', overwrite: true }],
      stdoutLines: ['Wrote src/fixed.js'],
      finalMessage: 'Applied deterministic fix.',
    }),
    handoff: null,
    outputSchemaPath: null,
  }),
  buildCancellableExecuteRequest: () => ({
    prompt: encodeMockScenarioPrompt({
      kind: 'delay_cancellable',
      delayMs: 10_000,
      initialChunk: 'Waiting for cancellation...',
    }),
    handoff: null,
    outputSchemaPath: null,
  }),
});

function makeAgentProfile(settings: Record<string, unknown> = { allowMock: true }): AgentProfile {
  return {
    id: newId('agent'),
    displayName: 'Mock Test Agent',
    adapterId: 'mock',
    provider: 'nexaforge-mock',
    model: 'mock-deterministic-v1',
    roles: ['AUTHOR', 'REVIEWER'],
    enabled: true,
    maxConcurrent: 2,
    costModel: {
      inputUsdPerMTok: 0,
      outputUsdPerMTok: 0,
      flatUsdPerTask: 0,
      provenance: 'USER_CONFIGURED',
    },
    settings,
  };
}

function makeStartRequest(
  worktreePath: string,
  settings: Record<string, unknown> = { allowMock: true },
): StartSessionRequest {
  return {
    taskId: newId('task'),
    attemptId: newId('att'),
    agent: makeAgentProfile(settings),
    worktreePath,
    grantedPermissions: ['fs:read', 'fs:write'],
    envAllowlist: ['PATH', 'SYSTEMROOT', 'TEMP', 'TMP'],
    timeoutMs: 15_000,
  };
}

describe('@nexaforge/adapter-mock production guard & S1-S6 scripted scenarios', () => {
  let worktreeDir = '';
  let artifactBaseDir = '';

  beforeEach(() => {
    worktreeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-mock-wt-'));
    artifactBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-mock-art-'));
    fs.writeFileSync(path.join(worktreeDir, 'calc.js'), 'export const add = (a, b) => a - b;\n', 'utf8');
  });

  afterEach(() => {
    if (worktreeDir && fs.existsSync(worktreeDir)) {
      fs.rmSync(worktreeDir, { recursive: true, force: true });
    }
    if (artifactBaseDir && fs.existsSync(artifactBaseDir)) {
      fs.rmSync(artifactBaseDir, { recursive: true, force: true });
    }
  });

  it('refuses startSession and reports UNAVAILABLE health when production guard blocks mock', async () => {
    const guarded = createMockAdapter({
      allowMock: false,
      env: { NEXAFORGE_ENV: 'production' },
      artifactBaseDir,
    });

    const health = await guarded.getHealthStatus();
    expect(health.status).toBe('UNAVAILABLE');
    expect(health.reasons.join(' ')).toContain('DEMO/TEST ONLY');

    const denied = await guarded.startSession(makeStartRequest(worktreeDir, {}));
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.error.code).toBe('E_PERMISSION_DENIED');
    }
  });

  it('validates config strictly and parses encoded prompt headers', () => {
    const adapter = createMockAdapter({ allowMock: false, env: {} });
    expect(adapter.validateConfig({ allowMock: 'yes' }).ok).toBe(false);
    expect(adapter.validateConfig({ usageMode: 'FAKE' }).ok).toBe(false);
    expect(adapter.validateConfig({ scenario: { kind: 'invalid' } }).ok).toBe(false);

    const badPrompt = extractMockScenarioFromPrompt('NEXAFORGE_MOCK_SCENARIO:{not-json}');
    expect(badPrompt.ok).toBe(false);
    if (!badPrompt.ok) {
      expect(badPrompt.error.code).toBe('E_ADAPTER_PROTOCOL');
    }
  });

  it('executes apply_patch inside worktree, blocks path traversal, and verifies SHA-256 artifacts', async () => {
    const adapter = createMockAdapter({ allowMock: true, artifactBaseDir });
    const sess = await adapter.startSession(makeStartRequest(worktreeDir));
    expect(sess.ok).toBe(true);
    if (!sess.ok) return;

    const execRes = await adapter.executeTask(sess.value, {
      prompt: encodeMockScenarioPrompt({
        kind: 'apply_patch',
        patches: [{ path: 'calc.js', search: 'a - b', replace: 'a + b' }],
        stdoutLines: ['Patched calc.js cleanly'],
        finalMessage: 'Bug fixed in calc.js',
      }),
      handoff: null,
      outputSchemaPath: null,
    });
    expect(execRes.ok).toBe(true);
    if (!execRes.ok) return;

    const updated = fs.readFileSync(path.join(worktreeDir, 'calc.js'), 'utf8');
    expect(updated).toContain('a + b');

    const arts = await adapter.collectArtifacts(execRes.value);
    expect(arts.ok).toBe(true);
    if (arts.ok) {
      expect(arts.value.some((a) => a.kind === 'STDOUT')).toBe(true);
      expect(arts.value.some((a) => a.kind === 'FINAL_MESSAGE')).toBe(true);
      for (const art of arts.value) {
        const diskBytes = fs.readFileSync(art.path);
        expect(sha256Hex(diskBytes)).toBe(art.sha256);
      }
    }

    // Escape attempt must fail with E_PATH_ESCAPE
    const escapeRes = await adapter.executeTask(sess.value, {
      prompt: encodeMockScenarioPrompt({
        kind: 'write_files',
        files: [{ path: '../escaped.txt', content: 'nope', overwrite: true }],
        stdoutLines: [],
        finalMessage: 'escaped',
      }),
      handoff: null,
      outputSchemaPath: null,
    });
    expect(escapeRes.ok).toBe(false);
    if (!escapeRes.ok) {
      expect(escapeRes.error.code).toBe('E_PATH_ESCAPE');
    }
  });

  it('supports S1 exit_zero_without_fix and S2 out_of_scope_touch', async () => {
    const adapter = createMockAdapter({
      allowMock: true,
      usageMode: 'UNKNOWN',
      artifactBaseDir,
    });
    const sess = await adapter.startSession(
      makeStartRequest(worktreeDir, { allowMock: true, usageMode: 'UNKNOWN' }),
    );
    expect(sess.ok).toBe(true);
    if (!sess.ok) return;

    // S1: exits 0 claiming success while leaving calc.js buggy
    const s1 = await adapter.executeTask(sess.value, {
      prompt: encodeMockScenarioPrompt({
        kind: 'exit_zero_without_fix',
        claimedMessage: '100% tests passed!',
      }),
      handoff: null,
      outputSchemaPath: null,
    });
    expect(s1.ok).toBe(true);
    expect(fs.readFileSync(path.join(worktreeDir, 'calc.js'), 'utf8')).toContain('a - b');
    if (s1.ok) {
      const usage = await adapter.getUsage(s1.value);
      expect(usage.ok).toBe(true);
      if (usage.ok) {
        expect(usage.value.provenance).toBe('UNKNOWN');
      }
    }

    // S2: touches file outside task scope (inside worktree)
    const s2 = await adapter.executeTask(sess.value, {
      prompt: encodeMockScenarioPrompt({
        kind: 'out_of_scope_touch',
        targetPath: 'docs/UNOWNED.md',
        content: 'unowned edit\n',
        stdoutLines: ['Touched docs/UNOWNED.md'],
      }),
      handoff: null,
      outputSchemaPath: null,
    });
    expect(s2.ok).toBe(true);
    expect(fs.existsSync(path.join(worktreeDir, 'docs/UNOWNED.md'))).toBe(true);
  });

  it('supports S3 crash_nonzero, S5 quota_exhausted, and S6 AbortSignal cancellation', async () => {
    const adapter = createMockAdapter({ allowMock: true, artifactBaseDir });
    const sess = await adapter.startSession(makeStartRequest(worktreeDir));
    expect(sess.ok).toBe(true);
    if (!sess.ok) return;

    // S3: non-zero crash -> E_PROCESS_CRASHED
    const s3 = await adapter.executeTask(sess.value, {
      prompt: encodeMockScenarioPrompt({
        kind: 'crash_nonzero',
        exitCode: 42,
        stderrMessage: 'Segmentation fault in simulated worker',
        partialWrite: { path: 'partial.tmp', content: 'half-written', overwrite: true },
        deferFailureToWait: false,
      }),
      handoff: null,
      outputSchemaPath: null,
    });
    expect(s3.ok).toBe(false);
    if (!s3.ok) {
      expect(s3.error.code).toBe('E_PROCESS_CRASHED');
      expect(s3.error.retriable).toBe(true);
      expect(s3.error.details['exitCode']).toBe(42);
    }
    expect(fs.existsSync(path.join(worktreeDir, 'partial.tmp'))).toBe(true);

    // S5: quota exhaustion -> E_QUOTA_EXHAUSTED + DEGRADED health
    const s5 = await adapter.executeTask(sess.value, {
      prompt: encodeMockScenarioPrompt({
        kind: 'quota_exhausted',
        retryAfterMs: 30_000,
        providerMessage: '429 Quota Exceeded',
      }),
      handoff: null,
      outputSchemaPath: null,
    });
    expect(s5.ok).toBe(false);
    if (!s5.ok) {
      expect(s5.error.code).toBe('E_QUOTA_EXHAUSTED');
      expect(s5.error.retriable).toBe(true);
    }
    const degradedHealth = await adapter.getHealthStatus();
    expect(degradedHealth.status).toBe('DEGRADED');
    expect(degradedHealth.quota.state).toBe('EXHAUSTED');

    // S6: AbortSignal cancels an active delayed task cleanly
    const controller = new AbortController();
    const s6 = await adapter.executeTask(
      sess.value,
      {
        prompt: encodeMockScenarioPrompt({
          kind: 'delay_cancellable',
          delayMs: 15_000,
          initialChunk: 'Long task started',
        }),
        handoff: null,
        outputSchemaPath: null,
      },
      { signal: controller.signal },
    );
    expect(s6.ok).toBe(true);
    if (s6.ok) {
      controller.abort();
      const outcome = await adapter.inspectExecutionOutcome(s6.value);
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.value.cancelled).toBe(true);
        expect(outcome.value.mappedOutcome).toBe('CANCELLED');
      }
    }
  });

  it('covers scenario resolution precedence, deferred stderr artifacts, patch errors, and E_NOT_FOUND guards', async () => {
    const startReq = makeStartRequest(worktreeDir, {
      allowMock: true,
      scenario: {
        kind: 'write_files',
        files: [{ path: 'from-agent.txt', content: 'agent\n', overwrite: true }],
        stdoutLines: ['from agent'],
        finalMessage: 'done',
      },
    });

    const adapterWithTaskMap = createMockAdapter({
      allowMock: true,
      artifactBaseDir,
      scenariosByTaskId: {
        [startReq.taskId]: {
          kind: 'write_files',
          files: [{ path: 'from-map.txt', content: 'map\n', overwrite: true }],
          stdoutLines: ['from map'],
          finalMessage: 'map done',
        },
      },
    });

    // Invalid worktree path rejected in startSession
    const badStart = await adapterWithTaskMap.startSession(
      makeStartRequest(path.join(worktreeDir, 'missing-worktree')),
    );
    expect(badStart.ok).toBe(false);

    // Invalid agent settings rejected in startSession
    const badCfgStart = await adapterWithTaskMap.startSession(
      makeStartRequest(worktreeDir, { allowMock: true, usageMode: 'BAD_MODE' }),
    );
    expect(badCfgStart.ok).toBe(false);

    const sess = await adapterWithTaskMap.startSession(startReq);
    expect(sess.ok).toBe(true);
    if (!sess.ok) return;

    // 1. scenariosByTaskId precedence when prompt has no header
    const mapExec = await adapterWithTaskMap.executeTask(sess.value, {
      prompt: 'Plain prompt without header',
      handoff: null,
      outputSchemaPath: null,
    });
    expect(mapExec.ok).toBe(true);
    expect(fs.existsSync(path.join(worktreeDir, 'from-map.txt'))).toBe(true);

    // 2. agent.settings.scenario precedence when task not in map
    const plainAdapter = createMockAdapter({
      allowMock: true,
      artifactBaseDir,
      defaultScenario: {
        kind: 'exit_zero_without_fix',
        claimedMessage: 'default scenario',
      },
    });
    const sess2 = await plainAdapter.startSession(startReq);
    expect(sess2.ok).toBe(true);
    if (sess2.ok) {
      const agentScenarioExec = await plainAdapter.executeTask(sess2.value, {
        prompt: 'Use agent scenario',
        handoff: null,
        outputSchemaPath: null,
      });
      expect(agentScenarioExec.ok).toBe(true);
      expect(fs.existsSync(path.join(worktreeDir, 'from-agent.txt'))).toBe(true);

      // Direct execOpts.scenario + pre-aborted AbortSignal + deferred crash stderr artifact
      const preAborted = new AbortController();
      preAborted.abort();
      const preExec = await plainAdapter.executeTask(
        sess2.value,
        { prompt: 'pre-aborted', handoff: null, outputSchemaPath: null },
        {
          signal: preAborted.signal,
          scenario: {
            kind: 'delay_cancellable',
            delayMs: 5_000,
            initialChunk: 'aborted immediately',
          },
        },
      );
      expect(preExec.ok).toBe(true);

      const deferredCrash = await plainAdapter.executeTask(
        sess2.value,
        { prompt: 'deferred crash', handoff: null, outputSchemaPath: null },
        {
          scenario: {
            kind: 'crash_nonzero',
            exitCode: 2,
            stderrMessage: 'deferred stderr line',
            deferFailureToWait: true,
          },
        },
      );
      expect(deferredCrash.ok).toBe(true);
      if (deferredCrash.ok) {
        const chunks = [];
        for await (const ch of plainAdapter.streamOutput(deferredCrash.value)) {
          chunks.push(ch);
        }
        expect(chunks.some((c) => c.stream === 'stderr')).toBe(true);
        const arts1 = await plainAdapter.collectArtifacts(deferredCrash.value);
        const arts2 = await plainAdapter.collectArtifacts(deferredCrash.value);
        expect(arts1.ok && arts2.ok).toBe(true);
        if (arts1.ok) {
          expect(arts1.value.some((a) => a.kind === 'STDERR')).toBe(true);
        }
      }

      // Patch search miss -> E_ADAPTER_PROTOCOL; missing file -> E_PATH_ESCAPE / error
      const badPatch = await plainAdapter.executeTask(
        sess2.value,
        { prompt: 'bad patch', handoff: null, outputSchemaPath: null },
        {
          scenario: {
            kind: 'apply_patch',
            patches: [{ path: 'calc.js', search: 'DOES_NOT_EXIST', replace: 'x' }],
            stdoutLines: [],
            finalMessage: 'x',
          },
        },
      );
      expect(badPatch.ok).toBe(false);
      if (!badPatch.ok) {
        expect(badPatch.error.code).toBe('E_ADAPTER_PROTOCOL');
      }

      const missingPatchFile = await plainAdapter.executeTask(
        sess2.value,
        { prompt: 'missing file patch', handoff: null, outputSchemaPath: null },
        {
          scenario: {
            kind: 'apply_patch',
            patches: [{ path: 'missing.js', search: 'a', replace: 'b' }],
            stdoutLines: [],
            finalMessage: 'x',
          },
        },
      );
      expect(missingPatchFile.ok).toBe(false);
    }

    // Invalid schema inside encoded prompt -> E_VALIDATION
    const invalidSchemaPrompt = extractMockScenarioFromPrompt(
      'NEXAFORGE_MOCK_SCENARIO:{"kind":"unknown_kind"}',
    );
    expect(invalidSchemaPrompt.ok).toBe(false);
    if (!invalidSchemaPrompt.ok) {
      expect(invalidSchemaPrompt.error.code).toBe('E_VALIDATION');
    }

    // Unknown session & unknown execution guards -> E_NOT_FOUND
    const unknownSessExec = await plainAdapter.executeTask(
      {
        sessionId: newId('sess'),
        adapterId: 'mock',
        nativeSessionId: null,
        startedAt: new Date().toISOString(),
      },
      { prompt: 'hi', handoff: null, outputSchemaPath: null },
    );
    expect(unknownSessExec.ok).toBe(false);

    const bogusHandle = {
      executionId: 'exec_missing',
      sessionId: newId('sess'),
      pid: null,
      pidStartedAt: null,
    };
    const emptyStream = [];
    for await (const c of plainAdapter.streamOutput(bogusHandle)) {
      emptyStream.push(c);
    }
    expect(emptyStream).toHaveLength(0);
    expect((await plainAdapter.cancelExecution(bogusHandle, { graceful: true, graceMs: 100 })).ok).toBe(false);
    expect((await plainAdapter.collectArtifacts(bogusHandle)).ok).toBe(false);
    expect((await plainAdapter.getUsage(bogusHandle)).ok).toBe(false);
    expect((await plainAdapter.inspectExecutionOutcome(bogusHandle)).ok).toBe(false);
  });
});
