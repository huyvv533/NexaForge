/**
 * Apache-2.0 — Conformance, fake-CLI shim, and capability tests for @nexaforge/adapter-opencode
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { newId, type StartSessionRequest } from '@nexaforge/contracts';
import { defineAdapterConformanceSuite } from '@nexaforge/sdk/conformance';
import {
  buildOpenCodeRunArgs,
  createOpenCodeAdapter,
  parseOpenCodeJsonLine,
} from '../src/index.js';

const FAKE_OPENCODE_SCRIPT = `
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('0.3.12-fake-opencode\\n');
  process.exit(0);
}
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { prompt += c; });
process.stdin.on('end', () => {
  if (prompt.includes('TRIGGER_DELAY')) {
    process.stdout.write(JSON.stringify({ type: 'step_start' }) + '\\n');
    const t = setTimeout(() => process.exit(0), 15000);
    process.on('SIGTERM', () => { clearTimeout(t); process.exit(130); });
    return;
  }
  if (prompt.includes('NO_TOKENS')) {
    process.stderr.write('opencode note\\n');
    process.stdout.write(JSON.stringify({ type: 'text', text: 'Done without tokens' }) + '\\n');
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ type: 'step_start' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'text', text: 'OpenCode summary.' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'step_finish', tokens: { input: 95, output: 28 }, cost: 0.0021 }) + '\\n');
  process.exit(0);
});
`;

let fakeOpenCodeBin = '';
let artDir = '';

beforeAll(() => {
  fakeOpenCodeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-fake-opencode-'));
  fs.writeFileSync(path.join(fakeOpenCodeBin, 'fake-opencode.mjs'), FAKE_OPENCODE_SCRIPT, 'utf8');
  fs.writeFileSync(
    path.join(fakeOpenCodeBin, 'opencode.cmd'),
    '@echo off\r\nnode "%~dp0\\fake-opencode.mjs" %*\r\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(fakeOpenCodeBin, 'opencode'),
    '#!/usr/bin/env node\nimport "./fake-opencode.mjs";\n',
    { mode: 0o755 },
  );
  artDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-opencode-art-'));
});

afterAll(() => {
  if (fakeOpenCodeBin && fs.existsSync(fakeOpenCodeBin)) {
    fs.rmSync(fakeOpenCodeBin, { recursive: true, force: true });
  }
  if (artDir && fs.existsSync(artDir)) {
    fs.rmSync(artDir, { recursive: true, force: true });
  }
});

defineAdapterConformanceSuite({
  suiteName: '@nexaforge/adapter-opencode 10-method conformance (real fake-opencode shim)',
  createAdapter: () =>
    createOpenCodeAdapter({
      env: {
        ...process.env,
        PATH: `${fakeOpenCodeBin}${path.delimiter}${process.env['PATH'] ?? ''}`,
      },
      artifactBaseDir: artDir,
      allowElevated: true,
    }),
  buildCancellableExecuteRequest: () => ({
    prompt: 'TRIGGER_DELAY wait',
    handoff: null,
    outputSchemaPath: null,
  }),
});

describe('@nexaforge/adapter-opencode flags, UNAVAILABLE health, and usage', () => {
  let wtDir = '';

  beforeEach(() => {
    wtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-opencode-wt-'));
  });

  afterEach(() => {
    if (wtDir && fs.existsSync(wtDir)) {
      fs.rmSync(wtDir, { recursive: true, force: true });
    }
  });

  it('builds run --format json args, validates settings, and reports UNAVAILABLE when missing', async () => {
    expect(
      buildOpenCodeRunArgs({
        grantedPermissions: ['fs:read', 'fs:write'],
        model: 'anthropic/claude-sonnet-4-5',
        sessionId: 'oc_1',
      }),
    ).toEqual([
      'run',
      '--format',
      'json',
      '--quiet',
      '--agent',
      'build',
      '--model',
      'anthropic/claude-sonnet-4-5',
      '--session',
      'oc_1',
    ]);
    expect(
      buildOpenCodeRunArgs({
        grantedPermissions: ['fs:read'],
        model: null,
      }),
    ).toContain('plan');

    const absent = createOpenCodeAdapter({ env: { PATH: '' } });
    expect((await absent.getHealthStatus()).status).toBe('UNAVAILABLE');
    expect(absent.validateConfig({ resumeSessionId: 123 }).ok).toBe(false);
    expect(parseOpenCodeJsonLine('invalid')).toBeNull();
  });

  it('rejects outputSchemaPath with E_ADAPTER_UNSUPPORTED and collects MEASURED vs UNKNOWN usage', async () => {
    const adapter = createOpenCodeAdapter({
      env: {
        ...process.env,
        PATH: `${fakeOpenCodeBin}${path.delimiter}${process.env['PATH'] ?? ''}`,
      },
      artifactBaseDir: artDir,
      allowElevated: true,
    });
    const req: StartSessionRequest = {
      taskId: newId('task'),
      attemptId: newId('att'),
      agent: {
        id: newId('agent'),
        displayName: 'OpenCode',
        adapterId: 'opencode',
        provider: 'opencode',
        model: 'openai/gpt-5',
        roles: ['AUTHOR'],
        enabled: true,
        maxConcurrent: 1,
        costModel: {
          inputUsdPerMTok: null,
          outputUsdPerMTok: null,
          flatUsdPerTask: null,
          provenance: 'UNKNOWN',
        },
        settings: { resumeSessionId: 'oc_prev' },
      },
      worktreePath: wtDir,
      grantedPermissions: ['fs:read', 'fs:write'],
      envAllowlist: ['PATH'],
      timeoutMs: 15_000,
    };

    const sess = await adapter.startSession(req);
    expect(sess.ok).toBe(true);
    if (!sess.ok) return;

    const schemaErr = await adapter.executeTask(sess.value, {
      prompt: 'hi',
      handoff: null,
      outputSchemaPath: 'schema.json',
    });
    expect(schemaErr.ok).toBe(false);
    if (!schemaErr.ok) {
      expect(schemaErr.error.code).toBe('E_ADAPTER_UNSUPPORTED');
    }

    const okExec = await adapter.executeTask(sess.value, {
      prompt: 'Run task',
      handoff: null,
      outputSchemaPath: null,
    });
    expect(okExec.ok).toBe(true);
    if (okExec.ok) {
      const usage = await adapter.getUsage(okExec.value);
      expect(usage.ok && usage.value.provenance === 'MEASURED').toBe(true);
    }

    const unkExec = await adapter.executeTask(sess.value, {
      prompt: 'NO_TOKENS',
      handoff: null,
      outputSchemaPath: null,
    });
    expect(unkExec.ok).toBe(true);
    if (unkExec.ok) {
      const usage = await adapter.getUsage(unkExec.value);
      expect(usage.ok && usage.value.provenance === 'UNKNOWN').toBe(true);
      const arts = await adapter.collectArtifacts(unkExec.value);
      expect(arts.ok && arts.value.some((a) => a.kind === 'STDERR')).toBe(true);
    }
  });
});
