/**
 * Apache-2.0 — Conformance, fake-CLI shim, and live host discovery tests for @nexaforge/adapter-antigravity
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { newId, type AgentProfile, type StartSessionRequest } from '@nexaforge/contracts';
import { defineAdapterConformanceSuite } from '@nexaforge/sdk/conformance';
import {
  buildAntigravityAcpArgs,
  buildAntigravityPrintArgs,
  createAntigravityAdapter,
  parseAntigravityStreamLine,
  selectAntigravityMode,
} from '../src/index.js';

const FAKE_AGY_SCRIPT = `
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('1.5.22-fake\\n');
  process.exit(0);
}
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { prompt += c; });
process.stdin.on('end', () => {
  if (prompt.includes('TRIGGER_DELAY')) {
    process.stdout.write(JSON.stringify({ type: 'start', text: 'working...' }) + '\\n');
    const t = setTimeout(() => process.exit(0), 15000);
    process.on('SIGTERM', () => { clearTimeout(t); process.exit(130); });
    return;
  }
  if (prompt.includes('TRIGGER_QUOTA')) {
    process.stdout.write(JSON.stringify({ type: 'error', error: '429 quota exhausted' }) + '\\n');
    process.exit(1);
  }
  if (prompt.includes('PLAIN_NO_USAGE')) {
    process.stderr.write('minor warning\\n');
    process.stdout.write(JSON.stringify({ type: 'assistant', content: 'Done without usage' }) + '\\n');
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ type: 'result', result: 'Antigravity completed task.', usage: { input_tokens: 80, output_tokens: 30 } }) + '\\n');
  process.exit(0);
});
`;

let fakeAgyBin = '';
let artDir = '';

beforeAll(() => {
  fakeAgyBin = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-fake-agy-'));
  fs.writeFileSync(path.join(fakeAgyBin, 'fake-agy.mjs'), FAKE_AGY_SCRIPT, 'utf8');
  fs.writeFileSync(
    path.join(fakeAgyBin, 'agy.cmd'),
    '@echo off\r\nnode "%~dp0\\fake-agy.mjs" %*\r\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(fakeAgyBin, 'agy'),
    '#!/usr/bin/env node\nimport "./fake-agy.mjs";\n',
    { mode: 0o755 },
  );
  artDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-agy-art-'));
});

afterAll(() => {
  if (fakeAgyBin && fs.existsSync(fakeAgyBin)) {
    fs.rmSync(fakeAgyBin, { recursive: true, force: true });
  }
  if (artDir && fs.existsSync(artDir)) {
    fs.rmSync(artDir, { recursive: true, force: true });
  }
});

function fakeEnv(): Record<string, string | undefined> {
  const sys32 = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32');
  return {
    ...process.env,
    PATH: [fakeAgyBin, path.dirname(process.execPath), sys32].join(path.delimiter),
  };
}

defineAdapterConformanceSuite({
  suiteName: '@nexaforge/adapter-antigravity 10-method conformance (real fake-agy shim)',
  createAdapter: () =>
    createAntigravityAdapter({
      env: fakeEnv(),
      artifactBaseDir: artDir,
      allowElevated: true,
    }),
  buildCancellableExecuteRequest: () => ({
    prompt: 'TRIGGER_DELAY hold open',
    handoff: null,
    outputSchemaPath: null,
  }),
});

function makeAgyStartReq(worktreePath: string): StartSessionRequest {
  const agent: AgentProfile = {
    id: newId('agent'),
    displayName: 'Antigravity Agent',
    adapterId: 'antigravity',
    provider: 'google',
    model: 'gemini-2.5-pro',
    roles: ['AUTHOR', 'REVIEWER'],
    enabled: true,
    maxConcurrent: 1,
    costModel: {
      inputUsdPerMTok: null,
      outputUsdPerMTok: null,
      flatUsdPerTask: null,
      provenance: 'UNKNOWN',
    },
    settings: { effort: 'high', mode: 'accept-edits', sandbox: true },
  };
  return {
    taskId: newId('task'),
    attemptId: newId('att'),
    agent,
    worktreePath,
    grantedPermissions: ['fs:read', 'fs:write'],
    envAllowlist: ['PATH'],
    timeoutMs: 15_000,
  };
}

describe('@nexaforge/adapter-antigravity live discovery, CLI flags, ACP metadata & quota handling', () => {
  let wtDir = '';

  beforeEach(() => {
    wtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-agy-wt-'));
  });

  afterEach(() => {
    if (wtDir && fs.existsSync(wtDir)) {
      fs.rmSync(wtDir, { recursive: true, force: true });
    }
  });

  it('discovers real installed agy.EXE on host when present and reports UNAVAILABLE when absent', async () => {
    const liveAdapter = createAntigravityAdapter();
    const liveDisc = await liveAdapter.discover();
    expect(liveDisc.ok).toBe(true);
    if (liveDisc.ok && liveDisc.value.installed) {
      expect(liveDisc.value.executablePath?.toLowerCase().endsWith('.ps1')).toBe(false);
      const liveHealth = await liveAdapter.getHealthStatus();
      expect(liveHealth.status).toBe('HEALTHY');
    }

    const absent = createAntigravityAdapter({ env: { PATH: '' } });
    expect((await absent.getHealthStatus()).status).toBe('UNAVAILABLE');
    const startRes = await absent.startSession(makeAgyStartReq(wtDir));
    expect(startRes.ok).toBe(false);
    if (!startRes.ok) {
      expect(startRes.error.code).toBe('E_ADAPTER_UNAVAILABLE');
    }
  });

  it('selects permission-appropriate modes, builds print & ACP args, and validates settings', () => {
    expect(selectAntigravityMode(['fs:read'])).toBe('plan');
    expect(selectAntigravityMode(['fs:read', 'fs:write'])).toBe('accept-edits');
    expect(selectAntigravityMode(['fs:read', 'fs:write', 'proc:exec'])).toBe('auto');

    const printArgs = buildAntigravityPrintArgs({
      grantedPermissions: ['fs:read'],
      effort: 'max',
      model: 'gemini-2.5-pro',
      outputSchemaPath: 'schema.json',
      sandbox: true,
      conversationId: 'conv_123',
    });
    expect(printArgs).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--mode',
      'plan',
      '--disable-slash-commands',
      '--sandbox',
      '--effort',
      'max',
      '--model',
      'gemini-2.5-pro',
      '--json-schema',
      'schema.json',
      '--conversation',
      'conv_123',
    ]);

    expect(buildAntigravityAcpArgs()).toEqual([
      'acp',
      '--stdio',
      '--process-per-session',
      '--sandbox',
    ]);

    const adapter = createAntigravityAdapter({ env: { PATH: '' } });
    expect(adapter.validateConfig({ dangerouslySkipPermissions: true }).ok).toBe(false);
    expect(adapter.validateConfig({ effort: 'ultra' }).ok).toBe(false);
    expect(adapter.validateConfig({ mode: 'yolo' }).ok).toBe(false);
    expect(parseAntigravityStreamLine('invalid')).toBeNull();
  });

  it('collects MEASURED vs UNKNOWN usage, stderr artifacts, and quota degradation', async () => {
    const adapter = createAntigravityAdapter({
      env: fakeEnv(),
      artifactBaseDir: artDir,
      allowElevated: true,
    });
    const sess = await adapter.startSession(makeAgyStartReq(wtDir));
    expect(sess.ok).toBe(true);
    if (!sess.ok) return;

    const okExec = await adapter.executeTask(sess.value, {
      prompt: 'Standard run',
      handoff: null,
      outputSchemaPath: null,
    });
    expect(okExec.ok).toBe(true);
    if (okExec.ok) {
      const usage = await adapter.getUsage(okExec.value);
      expect(usage.ok && usage.value.provenance === 'MEASURED').toBe(true);
    }

    const noUsageExec = await adapter.executeTask(sess.value, {
      prompt: 'PLAIN_NO_USAGE',
      handoff: null,
      outputSchemaPath: null,
    });
    expect(noUsageExec.ok).toBe(true);
    if (noUsageExec.ok) {
      const usage = await adapter.getUsage(noUsageExec.value);
      expect(usage.ok && usage.value.provenance === 'UNKNOWN').toBe(true);
      const arts = await adapter.collectArtifacts(noUsageExec.value);
      expect(arts.ok && arts.value.some((a) => a.kind === 'STDERR')).toBe(true);
    }

    const quotaExec = await adapter.executeTask(sess.value, {
      prompt: 'TRIGGER_QUOTA',
      handoff: null,
      outputSchemaPath: null,
    });
    expect(quotaExec.ok).toBe(true);
    if (quotaExec.ok) {
      await adapter.collectArtifacts(quotaExec.value);
      const health = await adapter.getHealthStatus();
      expect(health.status).toBe('DEGRADED');
      expect(health.quota.state).toBe('EXHAUSTED');
    }

    const missing = {
      executionId: 'exec_none',
      sessionId: sess.value.sessionId,
      pid: null,
      pidStartedAt: null,
    };
    expect((await adapter.cancelExecution(missing, { graceful: true, graceMs: 100 })).ok).toBe(false);
    expect((await adapter.collectArtifacts(missing)).ok).toBe(false);
    expect((await adapter.getUsage(missing)).ok).toBe(false);
  });
});
