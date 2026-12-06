/**
 * Apache-2.0 — Conformance, fake-CLI shim, and capability tests for @nexaforge/adapter-claude-code
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NexaForgeError, newId, type StartSessionRequest } from '@nexaforge/contracts';
import { defineAdapterConformanceSuite } from '@nexaforge/sdk/conformance';
import {
  buildClaudeCodeArgs,
  createClaudeCodeAdapter,
  deriveClaudeAllowedTools,
  parseClaudeStreamLine,
} from '../src/index.js';

const FAKE_CLAUDE_SCRIPT = `
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('1.0.25 (Claude Code fake)\\n');
  process.exit(0);
}
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { prompt += c; });
process.stdin.on('end', () => {
  if (prompt.includes('TRIGGER_DELAY')) {
    process.stdout.write(JSON.stringify({ type: 'assistant', text: 'thinking...' }) + '\\n');
    const t = setTimeout(() => process.exit(0), 15000);
    process.on('SIGTERM', () => { clearTimeout(t); process.exit(130); });
    return;
  }
  if (prompt.includes('NO_USAGE')) {
    process.stderr.write('verbose stderr trace\\n');
    process.stdout.write(JSON.stringify({ type: 'assistant', text: 'completed' }) + '\\n');
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({
    type: 'result',
    result: 'Claude completed analysis.',
    total_cost_usd: 0.0142,
    usage: { input_tokens: 210, output_tokens: 65 }
  }) + '\\n');
  process.exit(0);
});
`;

let fakeClaudeBin = '';
let artDir = '';

beforeAll(() => {
  fakeClaudeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-fake-claude-'));
  fs.writeFileSync(path.join(fakeClaudeBin, 'fake-claude.mjs'), FAKE_CLAUDE_SCRIPT, 'utf8');
  fs.writeFileSync(
    path.join(fakeClaudeBin, 'claude.cmd'),
    '@echo off\r\nnode "%~dp0\\fake-claude.mjs" %*\r\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(fakeClaudeBin, 'claude'),
    '#!/usr/bin/env node\nimport "./fake-claude.mjs";\n',
    { mode: 0o755 },
  );
  artDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-claude-art-'));
});

afterAll(() => {
  if (fakeClaudeBin && fs.existsSync(fakeClaudeBin)) {
    fs.rmSync(fakeClaudeBin, { recursive: true, force: true });
  }
  if (artDir && fs.existsSync(artDir)) {
    fs.rmSync(artDir, { recursive: true, force: true });
  }
});

defineAdapterConformanceSuite({
  suiteName: '@nexaforge/adapter-claude-code 10-method conformance (real fake-claude shim)',
  createAdapter: () =>
    createClaudeCodeAdapter({
      env: { ...process.env, PATH: `${fakeClaudeBin}${path.delimiter}${process.env['PATH'] ?? ''}` },
      artifactBaseDir: artDir,
      allowElevated: true,
    }),
  buildCancellableExecuteRequest: () => ({
    prompt: 'TRIGGER_DELAY please wait',
    handoff: null,
    outputSchemaPath: null,
  }),
});

describe('@nexaforge/adapter-claude-code flags, UNAVAILABLE health, and Unsupported quota', () => {
  let wtDir = '';

  beforeEach(() => {
    wtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-claude-wt-'));
  });

  afterEach(() => {
    if (wtDir && fs.existsSync(wtDir)) {
      fs.rmSync(wtDir, { recursive: true, force: true });
    }
  });

  it('builds scoped --allowedTools, rejects bypassPermissions, and throws E_ADAPTER_UNSUPPORTED on quota query', async () => {
    expect(deriveClaudeAllowedTools(['fs:read'])).toEqual(['Read', 'Glob', 'Grep']);
    expect(deriveClaudeAllowedTools(['fs:read', 'fs:write', 'proc:exec', 'net:outbound'])).toEqual([
      'Read',
      'Glob',
      'Grep',
      'Edit',
      'Write',
      'Bash',
      'WebFetch',
    ]);

    const args = buildClaudeCodeArgs({
      grantedPermissions: ['fs:read', 'fs:write'],
      model: 'claude-sonnet-4-5',
      outputSchemaPath: 'out.schema.json',
      maxTurns: 8,
      resumeSessionId: 'sess_abc',
    });
    expect(args).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-mode',
      'acceptEdits',
      '--allowedTools',
      'Read,Glob,Grep,Edit,Write',
      '--model',
      'claude-sonnet-4-5',
      '--json-schema',
      'out.schema.json',
      '--max-turns',
      '8',
      '--resume',
      'sess_abc',
    ]);

    const absent = createClaudeCodeAdapter({ env: { PATH: '' } });
    expect((await absent.getHealthStatus()).status).toBe('UNAVAILABLE');
    expect(() => absent.queryAccountQuota()).toThrowError(NexaForgeError);
    expect(absent.validateConfig({ bypassPermissions: true }).ok).toBe(false);
    expect(absent.validateConfig({ maxTurns: 0 }).ok).toBe(false);
    expect(parseClaudeStreamLine('plain text')).toBeNull();
  });

  it('reports MEASURED USD & tokens when emitted and UNKNOWN when omitted', async () => {
    const adapter = createClaudeCodeAdapter({
      env: { ...process.env, PATH: `${fakeClaudeBin}${path.delimiter}${process.env['PATH'] ?? ''}` },
      artifactBaseDir: artDir,
      allowElevated: true,
    });
    const req: StartSessionRequest = {
      taskId: newId('task'),
      attemptId: newId('att'),
      agent: {
        id: newId('agent'),
        displayName: 'Claude',
        adapterId: 'claude-code',
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        roles: ['AUTHOR'],
        enabled: true,
        maxConcurrent: 1,
        costModel: {
          inputUsdPerMTok: null,
          outputUsdPerMTok: null,
          flatUsdPerTask: null,
          provenance: 'UNKNOWN',
        },
        settings: { maxTurns: 5 },
      },
      worktreePath: wtDir,
      grantedPermissions: ['fs:read'],
      envAllowlist: ['PATH'],
      timeoutMs: 15_000,
    };
    const sess = await adapter.startSession(req);
    expect(sess.ok).toBe(true);
    if (!sess.ok) return;

    const measured = await adapter.executeTask(sess.value, {
      prompt: 'Analyze',
      handoff: null,
      outputSchemaPath: null,
    });
    expect(measured.ok).toBe(true);
    if (measured.ok) {
      const usage = await adapter.getUsage(measured.value);
      expect(usage.ok).toBe(true);
      if (usage.ok) {
        expect(usage.value.provenance).toBe('MEASURED');
        expect(usage.value.costUsd).toBeCloseTo(0.0142, 5);
        expect(usage.value.inputTokens).toBe(210);
      }
    }

    const unk = await adapter.executeTask(sess.value, {
      prompt: 'NO_USAGE',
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
