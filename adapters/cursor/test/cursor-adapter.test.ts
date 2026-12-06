/**
 * Apache-2.0 — Conformance, fake-CLI shim, and capability honesty tests for @nexaforge/adapter-cursor
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NexaForgeError, newId, type StartSessionRequest } from '@nexaforge/contracts';
import { defineAdapterConformanceSuite } from '@nexaforge/sdk/conformance';
import {
  buildCursorAgentArgs,
  createCursorAdapter,
  parseCursorStreamLine,
} from '../src/index.js';

const FAKE_CURSOR_SCRIPT = `
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('cursor-agent 0.48.0-fake\\n');
  process.exit(0);
}
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { prompt += c; });
process.stdin.on('end', () => {
  if (prompt.includes('TRIGGER_DELAY')) {
    process.stdout.write(JSON.stringify({ type: 'partial', text: 'working...' }) + '\\n');
    const t = setTimeout(() => process.exit(0), 15000);
    process.on('SIGTERM', () => { clearTimeout(t); process.exit(130); });
    return;
  }
  process.stderr.write('cursor trace\\n');
  process.stdout.write(JSON.stringify({ type: 'result', result: 'Cursor agent finished.' }) + '\\n');
  process.exit(0);
});
`;

let fakeCursorBin = '';
let artDir = '';

beforeAll(() => {
  fakeCursorBin = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-fake-cursor-'));
  fs.writeFileSync(path.join(fakeCursorBin, 'fake-cursor.mjs'), FAKE_CURSOR_SCRIPT, 'utf8');
  fs.writeFileSync(
    path.join(fakeCursorBin, 'cursor-agent.cmd'),
    '@echo off\r\nnode "%~dp0\\fake-cursor.mjs" %*\r\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(fakeCursorBin, 'cursor-agent'),
    '#!/usr/bin/env node\nimport "./fake-cursor.mjs";\n',
    { mode: 0o755 },
  );
  artDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-cursor-art-'));
});

afterAll(() => {
  if (fakeCursorBin && fs.existsSync(fakeCursorBin)) {
    fs.rmSync(fakeCursorBin, { recursive: true, force: true });
  }
  if (artDir && fs.existsSync(artDir)) {
    fs.rmSync(artDir, { recursive: true, force: true });
  }
});

defineAdapterConformanceSuite({
  suiteName: '@nexaforge/adapter-cursor 10-method conformance (real fake-cursor-agent shim)',
  createAdapter: () =>
    createCursorAdapter({
      env: {
        ...process.env,
        PATH: `${fakeCursorBin}${path.delimiter}${process.env['PATH'] ?? ''}`,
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

describe('@nexaforge/adapter-cursor flags, UNAVAILABLE health, and honest Unsupported flags', () => {
  let wtDir = '';

  beforeEach(() => {
    wtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-cursor-wt-'));
  });

  afterEach(() => {
    if (wtDir && fs.existsSync(wtDir)) {
      fs.rmSync(wtDir, { recursive: true, force: true });
    }
  });

  it('omits --force on read-only tasks, throws E_ADAPTER_UNSUPPORTED on nativeSandbox, and reports UNAVAILABLE when missing', async () => {
    expect(
      buildCursorAgentArgs({
        grantedPermissions: ['fs:read'],
        model: 'claude-3.7-sonnet',
      }),
    ).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--stream-partial-output',
      '--model',
      'claude-3.7-sonnet',
    ]);
    expect(
      buildCursorAgentArgs({
        grantedPermissions: ['fs:read', 'fs:write'],
        model: null,
        resumeChatId: 'chat_1',
      }),
    ).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--stream-partial-output',
      '--force',
      '--resume',
      'chat_1',
    ]);

    const absent = createCursorAdapter({ env: { PATH: '' } });
    expect((await absent.getHealthStatus()).status).toBe('UNAVAILABLE');
    expect(() => absent.requireReadOnlyCliSandbox()).toThrowError(NexaForgeError);
    expect(absent.validateConfig({ resumeChatId: 99 }).ok).toBe(false);
    expect(parseCursorStreamLine('not-json')).toBeNull();
  });

  it('rejects outputSchemaPath with E_ADAPTER_UNSUPPORTED and reports honest UNKNOWN usage', async () => {
    const adapter = createCursorAdapter({
      env: {
        ...process.env,
        PATH: `${fakeCursorBin}${path.delimiter}${process.env['PATH'] ?? ''}`,
      },
      artifactBaseDir: artDir,
      allowElevated: true,
    });
    const req: StartSessionRequest = {
      taskId: newId('task'),
      attemptId: newId('att'),
      agent: {
        id: newId('agent'),
        displayName: 'Cursor CLI',
        adapterId: 'cursor',
        provider: 'cursor',
        model: 'sonnet',
        roles: ['AUTHOR'],
        enabled: true,
        maxConcurrent: 1,
        costModel: {
          inputUsdPerMTok: null,
          outputUsdPerMTok: null,
          flatUsdPerTask: null,
          provenance: 'UNKNOWN',
        },
        settings: { resumeChatId: 'chat_42' },
      },
      worktreePath: wtDir,
      grantedPermissions: ['fs:read'],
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

    const runRes = await adapter.executeTask(sess.value, {
      prompt: 'Inspect',
      handoff: null,
      outputSchemaPath: null,
    });
    expect(runRes.ok).toBe(true);
    if (runRes.ok) {
      const usage = await adapter.getUsage(runRes.value);
      expect(usage.ok && usage.value.provenance === 'UNKNOWN').toBe(true);
      const arts = await adapter.collectArtifacts(runRes.value);
      expect(arts.ok && arts.value.some((a) => a.kind === 'STDERR')).toBe(true);
    }
  });
});
