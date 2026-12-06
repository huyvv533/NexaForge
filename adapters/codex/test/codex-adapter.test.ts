/**
 * Apache-2.0 — Conformance, fake-CLI shim, and live host discovery tests for @nexaforge/adapter-codex
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { newId, type AgentProfile, type StartSessionRequest } from '@nexaforge/contracts';
import { defineAdapterConformanceSuite } from '@nexaforge/sdk/conformance';
import {
  buildCodexExecArgs,
  createCodexAdapter,
  parseCodexJsonlLine,
  selectCodexSandboxMode,
} from '../src/index.js';

function createFakeCliBinDir(binaryBase: string, scriptBody: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexaforge-fake-${binaryBase}-`));
  const scriptFile = path.join(dir, `fake-${binaryBase}.mjs`);
  fs.writeFileSync(scriptFile, scriptBody, 'utf8');
  fs.writeFileSync(
    path.join(dir, `${binaryBase}.cmd`),
    `@echo off\r\nnode "%~dp0\\fake-${binaryBase}.mjs" %*\r\n`,
    'utf8',
  );
  const posixPath = path.join(dir, binaryBase);
  fs.writeFileSync(posixPath, `#!/usr/bin/env node\nimport './fake-${binaryBase}.mjs';\n`, {
    mode: 0o755,
  });
  return dir;
}

const FAKE_CODEX_SCRIPT = `
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('codex-cli 0.166.0-fake\\n');
  process.exit(0);
}
const outIdx = args.indexOf('-o');
const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { prompt += c; });
process.stdin.on('end', () => {
  if (prompt.includes('TRIGGER_DELAY')) {
    process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'th_1' }) + '\\n');
    const t = setTimeout(() => process.exit(0), 15000);
    process.on('SIGTERM', () => { clearTimeout(t); process.exit(130); });
    return;
  }
  if (prompt.includes('TRIGGER_QUOTA')) {
    process.stdout.write(JSON.stringify({ type: 'error', message: '429 usage limit exceeded' }) + '\\n');
    process.exit(1);
  }
  if (prompt.includes('TRIGGER_CRASH')) {
    process.stderr.write('fatal worker crash\\n');
    process.exit(2);
  }
  if (prompt.includes('NO_USAGE_TOKENS')) {
    process.stdout.write(JSON.stringify({ type: 'item.completed', item: { text: 'Plain completion' } }) + '\\n');
    process.exit(0);
  }
  if (outFile) {
    fs.writeFileSync(outFile, 'Final summary written via -o flag.', 'utf8');
  }
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'th_ok' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { text: 'Analyzed repository.' } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 120, output_tokens: 45 } }) + '\\n');
  process.exit(0);
});
`;

let sharedFakeBin = '';
let sharedArtDir = '';

beforeAll(() => {
  sharedFakeBin = createFakeCliBinDir('codex', FAKE_CODEX_SCRIPT);
  sharedArtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-codex-art-'));
});

afterAll(() => {
  if (sharedFakeBin && fs.existsSync(sharedFakeBin)) {
    fs.rmSync(sharedFakeBin, { recursive: true, force: true });
  }
  if (sharedArtDir && fs.existsSync(sharedArtDir)) {
    fs.rmSync(sharedArtDir, { recursive: true, force: true });
  }
});

function buildEnvWithFakeBin(): Record<string, string | undefined> {
  const sys32 = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32');
  return {
    ...process.env,
    PATH: [sharedFakeBin, path.dirname(process.execPath), sys32].join(path.delimiter),
  };
}

defineAdapterConformanceSuite({
  suiteName: '@nexaforge/adapter-codex 10-method conformance (real fake-codex shim)',
  createAdapter: () =>
    createCodexAdapter({
      env: buildEnvWithFakeBin(),
      artifactBaseDir: sharedArtDir,
      allowElevated: true,
    }),
  buildCancellableExecuteRequest: () => ({
    prompt: 'TRIGGER_DELAY please wait',
    handoff: null,
    outputSchemaPath: null,
  }),
});

function makeCodexSessionReq(worktreePath: string, permissions: ('fs:read' | 'fs:write')[] = ['fs:read']): StartSessionRequest {
  const agent: AgentProfile = {
    id: newId('agent'),
    displayName: 'Codex Agent',
    adapterId: 'codex',
    provider: 'openai',
    model: 'gpt-5-codex',
    roles: ['AUTHOR', 'REVIEWER'],
    enabled: true,
    maxConcurrent: 1,
    costModel: {
      inputUsdPerMTok: null,
      outputUsdPerMTok: null,
      flatUsdPerTask: null,
      provenance: 'UNKNOWN',
    },
    settings: { ephemeral: true, configOverrides: ['model_reasoning_effort="high"'] },
  };
  return {
    taskId: newId('task'),
    attemptId: newId('att'),
    agent,
    worktreePath,
    grantedPermissions: permissions,
    envAllowlist: ['PATH'],
    timeoutMs: 15_000,
  };
}

describe('@nexaforge/adapter-codex flags, live host discovery, and error semantics', () => {
  let worktreeDir = '';

  beforeEach(() => {
    worktreeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-codex-wt-'));
  });

  afterEach(() => {
    if (worktreeDir && fs.existsSync(worktreeDir)) {
      fs.rmSync(worktreeDir, { recursive: true, force: true });
    }
  });

  it('discovers real installed codex.cmd on host when present and reports UNAVAILABLE when absent', async () => {
    const liveAdapter = createCodexAdapter();
    const liveDisc = await liveAdapter.discover();
    expect(liveDisc.ok).toBe(true);
    if (liveDisc.ok && liveDisc.value.installed) {
      expect(liveDisc.value.executablePath?.toLowerCase().endsWith('.ps1')).toBe(false);
      const liveHealth = await liveAdapter.getHealthStatus();
      expect(liveHealth.status).toBe('HEALTHY');
    }

    const emptyAdapter = createCodexAdapter({ env: { PATH: '' } });
    const emptyHealth = await emptyAdapter.getHealthStatus();
    expect(emptyHealth.status).toBe('UNAVAILABLE');
    const unavailStart = await emptyAdapter.startSession(makeCodexSessionReq(worktreeDir));
    expect(unavailStart.ok).toBe(false);
    if (!unavailStart.ok) {
      expect(unavailStart.error.code).toBe('E_ADAPTER_UNAVAILABLE');
    }
  });

  it('builds exact verified CLI flags, rejects dangerous bypass settings, and parses JSONL frames', () => {
    expect(selectCodexSandboxMode(['fs:read'])).toBe('read-only');
    expect(selectCodexSandboxMode(['fs:read', 'fs:write'])).toBe('workspace-write');

    const args = buildCodexExecArgs({
      worktreePath: '/tmp/wt',
      grantedPermissions: ['fs:read', 'fs:write'],
      model: 'o3',
      lastMessagePath: '/tmp/last.txt',
      outputSchemaPath: '/tmp/schema.json',
      ephemeral: true,
      extraConfigOverrides: ['foo="bar"'],
    });
    expect(args).toEqual([
      'exec',
      '--json',
      '-C',
      '/tmp/wt',
      '-s',
      'workspace-write',
      '-m',
      'o3',
      '--ephemeral',
      '--output-schema',
      '/tmp/schema.json',
      '-c',
      'foo="bar"',
      '-o',
      '/tmp/last.txt',
      '-',
    ]);

    const adapter = createCodexAdapter({ env: { PATH: '' } });
    expect(adapter.validateConfig({ ephemeral: 'nope' }).ok).toBe(false);
    expect(adapter.validateConfig({ configOverrides: [123] }).ok).toBe(false);
    const bypass = adapter.validateConfig({ dangerouslyBypassApprovals: true });
    expect(bypass.ok).toBe(false);
    if (!bypass.ok) {
      expect(bypass.error.code).toBe('E_PERMISSION_DENIED');
    }

    expect(parseCodexJsonlLine('not json')).toBeNull();
    expect(parseCodexJsonlLine('{broken')).toBeNull();
    const errFrame = parseCodexJsonlLine(
      JSON.stringify({ type: 'turn.failed', error: { message: '429 rate_limit hit' } }),
    );
    expect(errFrame?.isQuotaExhausted).toBe(true);
  });

  it('tracks MEASURED vs UNKNOWN usage and classifies quota & crash failures', async () => {
    const adapter = createCodexAdapter({
      env: buildEnvWithFakeBin(),
      artifactBaseDir: sharedArtDir,
      allowElevated: true,
    });
    const sess = await adapter.startSession(makeCodexSessionReq(worktreeDir, ['fs:read', 'fs:write']));
    expect(sess.ok).toBe(true);
    if (!sess.ok) return;

    // Measured usage run
    const measuredExec = await adapter.executeTask(sess.value, {
      prompt: 'Normal prompt',
      handoff: null,
      outputSchemaPath: null,
    });
    expect(measuredExec.ok).toBe(true);
    if (measuredExec.ok) {
      const usage = await adapter.getUsage(measuredExec.value);
      expect(usage.ok).toBe(true);
      if (usage.ok) {
        expect(usage.value.provenance).toBe('MEASURED');
        expect(usage.value.inputTokens).toBe(120);
        expect(usage.value.outputTokens).toBe(45);
      }
      const outcome = await adapter.inspectOutcome(measuredExec.value);
      expect(outcome.ok && outcome.value.failure === null).toBe(true);
    }

    // Unknown usage fallback
    const unkExec = await adapter.executeTask(sess.value, {
      prompt: 'NO_USAGE_TOKENS',
      handoff: null,
      outputSchemaPath: null,
    });
    expect(unkExec.ok).toBe(true);
    if (unkExec.ok) {
      const usage = await adapter.getUsage(unkExec.value);
      expect(usage.ok && usage.value.provenance === 'UNKNOWN').toBe(true);
      const arts = await adapter.collectArtifacts(unkExec.value);
      expect(arts.ok && arts.value.some((a) => a.kind === 'FINAL_MESSAGE')).toBe(true);
    }

    // Crash inspection
    const crashExec = await adapter.executeTask(sess.value, {
      prompt: 'TRIGGER_CRASH',
      handoff: null,
      outputSchemaPath: null,
    });
    expect(crashExec.ok).toBe(true);
    if (crashExec.ok) {
      const inspected = await adapter.inspectOutcome(crashExec.value);
      expect(inspected.ok && inspected.value.failure?.code === 'E_PROCESS_CRASHED').toBe(true);
      const crashArts = await adapter.collectArtifacts(crashExec.value);
      expect(crashArts.ok && crashArts.value.some((a) => a.kind === 'STDERR')).toBe(true);
    }

    // Quota exhaustion -> DEGRADED health
    const quotaExec = await adapter.executeTask(sess.value, {
      prompt: 'TRIGGER_QUOTA',
      handoff: null,
      outputSchemaPath: null,
    });
    expect(quotaExec.ok).toBe(true);
    if (quotaExec.ok) {
      const inspected = await adapter.inspectOutcome(quotaExec.value);
      expect(inspected.ok && inspected.value.failure?.code === 'E_QUOTA_EXHAUSTED').toBe(true);
      const health = await adapter.getHealthStatus();
      expect(health.status).toBe('DEGRADED');
      expect(health.quota.state).toBe('EXHAUSTED');
    }

    // E_NOT_FOUND guards
    const missingExec = {
      executionId: 'exec_missing',
      sessionId: sess.value.sessionId,
      pid: null,
      pidStartedAt: null,
    };
    expect((await adapter.cancelExecution(missingExec, { graceful: true, graceMs: 100 })).ok).toBe(false);
    expect((await adapter.collectArtifacts(missingExec)).ok).toBe(false);
    expect((await adapter.getUsage(missingExec)).ok).toBe(false);
    expect((await adapter.inspectOutcome(missingExec)).ok).toBe(false);
  });
});
