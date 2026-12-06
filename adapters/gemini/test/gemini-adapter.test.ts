/**
 * Apache-2.0 — Conformance, fake-CLI shim, and flag tests for @nexaforge/adapter-gemini
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { newId, type StartSessionRequest } from '@nexaforge/contracts';
import { defineAdapterConformanceSuite } from '@nexaforge/sdk/conformance';
import { buildGeminiArgs, createGeminiAdapter, parseGeminiStreamLine } from '../src/index.js';

const FAKE_GEMINI_SCRIPT = `
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('0.9.0-fake-gemini\\n');
  process.exit(0);
}
if (args.includes('-y') || args.includes('--yolo')) {
  process.stderr.write('Error: cannot pass deprecated -y with --approval-mode\\n');
  process.exit(2);
}
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { prompt += c; });
process.stdin.on('end', () => {
  if (prompt.includes('TRIGGER_DELAY')) {
    process.stdout.write(JSON.stringify({ type: 'message', content: 'working...' }) + '\\n');
    const t = setTimeout(() => process.exit(0), 15000);
    process.on('SIGTERM', () => { clearTimeout(t); process.exit(130); });
    return;
  }
  if (prompt.includes('NO_STATS')) {
    process.stderr.write('warn line\\n');
    process.stdout.write(JSON.stringify({ type: 'message', text: 'Done plain' }) + '\\n');
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({
    type: 'result',
    response: 'Gemini finished cleanly.',
    stats: { input_tokens: 150, output_tokens: 40 }
  }) + '\\n');
  process.exit(0);
});
`;

let fakeGeminiBin = '';
let artDir = '';

beforeAll(() => {
  fakeGeminiBin = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-fake-gemini-'));
  fs.writeFileSync(path.join(fakeGeminiBin, 'fake-gemini.mjs'), FAKE_GEMINI_SCRIPT, 'utf8');
  fs.writeFileSync(
    path.join(fakeGeminiBin, 'gemini.cmd'),
    '@echo off\r\nnode "%~dp0\\fake-gemini.mjs" %*\r\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(fakeGeminiBin, 'gemini'),
    '#!/usr/bin/env node\nimport "./fake-gemini.mjs";\n',
    { mode: 0o755 },
  );
  artDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-gemini-art-'));
});

afterAll(() => {
  if (fakeGeminiBin && fs.existsSync(fakeGeminiBin)) {
    fs.rmSync(fakeGeminiBin, { recursive: true, force: true });
  }
  if (artDir && fs.existsSync(artDir)) {
    fs.rmSync(artDir, { recursive: true, force: true });
  }
});

defineAdapterConformanceSuite({
  suiteName: '@nexaforge/adapter-gemini 10-method conformance (real fake-gemini shim)',
  createAdapter: () =>
    createGeminiAdapter({
      env: { ...process.env, PATH: `${fakeGeminiBin}${path.delimiter}${process.env['PATH'] ?? ''}` },
      artifactBaseDir: artDir,
      allowElevated: true,
    }),
  buildCancellableExecuteRequest: () => ({
    prompt: 'TRIGGER_DELAY wait',
    handoff: null,
    outputSchemaPath: null,
  }),
});

describe('@nexaforge/adapter-gemini --approval-mode guard, Unsupported schema, and usage', () => {
  let wtDir = '';

  beforeEach(() => {
    wtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-gemini-wt-'));
  });

  afterEach(() => {
    if (wtDir && fs.existsSync(wtDir)) {
      fs.rmSync(wtDir, { recursive: true, force: true });
    }
  });

  it('uses --approval-mode (never -y), rejects yolo config, and reports UNAVAILABLE when missing', async () => {
    const writeArgs = buildGeminiArgs({
      grantedPermissions: ['fs:read', 'fs:write'],
      model: 'gemini-2.5-pro',
      sandbox: true,
    });
    expect(writeArgs).toEqual([
      '-p',
      '',
      '--output-format',
      'stream-json',
      '--approval-mode',
      'auto_edit',
      '-s',
      '-m',
      'gemini-2.5-pro',
    ]);
    expect(writeArgs).not.toContain('-y');
    expect(writeArgs).not.toContain('--yolo');

    const readArgs = buildGeminiArgs({
      grantedPermissions: ['fs:read'],
      model: null,
      sandbox: false,
    });
    expect(readArgs).toContain('plan');

    const absent = createGeminiAdapter({ env: { PATH: '' } });
    expect((await absent.getHealthStatus()).status).toBe('UNAVAILABLE');
    expect(absent.validateConfig({ yolo: true }).ok).toBe(false);
    expect(absent.validateConfig({ '-y': true }).ok).toBe(false);
    expect(absent.validateConfig({ approvalMode: 'invalid' }).ok).toBe(false);
    expect(parseGeminiStreamLine('not-json')).toBeNull();
  });

  it('rejects outputSchemaPath with E_ADAPTER_UNSUPPORTED and tracks MEASURED vs UNKNOWN usage', async () => {
    const adapter = createGeminiAdapter({
      env: { ...process.env, PATH: `${fakeGeminiBin}${path.delimiter}${process.env['PATH'] ?? ''}` },
      artifactBaseDir: artDir,
      allowElevated: true,
    });
    const startReq: StartSessionRequest = {
      taskId: newId('task'),
      attemptId: newId('att'),
      agent: {
        id: newId('agent'),
        displayName: 'Gemini CLI',
        adapterId: 'gemini',
        provider: 'google',
        model: 'gemini-2.5-flash',
        roles: ['AUTHOR'],
        enabled: true,
        maxConcurrent: 1,
        costModel: {
          inputUsdPerMTok: null,
          outputUsdPerMTok: null,
          flatUsdPerTask: null,
          provenance: 'UNKNOWN',
        },
        settings: { approvalMode: 'auto_edit', sandbox: true },
      },
      worktreePath: wtDir,
      grantedPermissions: ['fs:read', 'fs:write'],
      envAllowlist: ['PATH'],
      timeoutMs: 15_000,
    };

    const sess = await adapter.startSession(startReq);
    expect(sess.ok).toBe(true);
    if (!sess.ok) return;

    const schemaRejected = await adapter.executeTask(sess.value, {
      prompt: 'hi',
      handoff: null,
      outputSchemaPath: 'schema.json',
    });
    expect(schemaRejected.ok).toBe(false);
    if (!schemaRejected.ok) {
      expect(schemaRejected.error.code).toBe('E_ADAPTER_UNSUPPORTED');
    }

    const measured = await adapter.executeTask(sess.value, {
      prompt: 'Standard task',
      handoff: null,
      outputSchemaPath: null,
    });
    expect(measured.ok).toBe(true);
    if (measured.ok) {
      const usage = await adapter.getUsage(measured.value);
      expect(usage.ok && usage.value.provenance === 'MEASURED').toBe(true);
    }

    const unk = await adapter.executeTask(sess.value, {
      prompt: 'NO_STATS',
      handoff: null,
      outputSchemaPath: null,
    });
    expect(unk.ok).toBe(true);
    if (unk.ok) {
      const usage = await adapter.getUsage(unk.value);
      expect(usage.ok && usage.value.provenance === 'UNKNOWN').toBe(true);
      const arts = await adapter.collectArtifacts(unk.value);
      expect(arts.ok && arts.value.some((a) => a.kind === 'STDERR')).toBe(true);
    }
  });
});
