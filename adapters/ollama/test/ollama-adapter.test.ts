/**
 * Apache-2.0 — Conformance & real loopback HTTP NDJSON integration tests for @nexaforge/adapter-ollama
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NexaForgeError, newId, type AgentProfile, type StartSessionRequest } from '@nexaforge/contracts';
import { defineAdapterConformanceSuite } from '@nexaforge/sdk/conformance';
import {
  createOllamaAdapter,
  isLoopbackOllamaUrl,
  parseOllamaChatNdjsonLine,
} from '../src/index.js';

let server!: http.Server;
let serverBaseUrl = '';
let serveZeroModels = false;
let artDir = '';

beforeAll(async () => {
  artDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-ollama-art-'));

  server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/api/tags') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          models: serveZeroModels
            ? []
            : [{ name: 'qwen2.5-coder:7b' }, { name: 'llama3.2:3b' }],
        }),
      );
      return;
    }

    if (req.method === 'POST' && req.url === '/api/chat') {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        const parsed = JSON.parse(body) as {
          messages?: Array<{ content?: string }>;
          format?: unknown;
        };
        const prompt = parsed.messages?.[0]?.content ?? '';

        if (prompt.includes('TRIGGER_HTTP_500')) {
          res.writeHead(500, { 'content-type': 'text/plain' });
          res.end('internal model runner failure');
          return;
        }

        res.writeHead(200, { 'content-type': 'application/x-ndjson' });

        if (prompt.includes('TRIGGER_DELAY')) {
          res.write(
            `${JSON.stringify({ message: { role: 'assistant', content: 'Streaming...' }, done: false })}\n`,
          );
          const timer = setTimeout(() => {
            res.end(
              `${JSON.stringify({ message: { role: 'assistant', content: 'done' }, done: true, prompt_eval_count: 10, eval_count: 5 })}\n`,
            );
          }, 15_000);
          req.on('close', () => {
            clearTimeout(timer);
          });
          return;
        }

        if (prompt.includes('TRIGGER_MALFORMED_NDJSON')) {
          res.end('{broken-json-line\n');
          return;
        }

        const replyContent = parsed.format
          ? JSON.stringify({ verdict: 'APPROVE', summary: 'Structured Ollama review.' })
          : 'Ollama analysis result: code looks clean.';

        res.write(
          `${JSON.stringify({ message: { role: 'assistant', content: replyContent.slice(0, 12) }, done: false })}\n`,
        );
        res.end(
          `${JSON.stringify({
            message: { role: 'assistant', content: replyContent.slice(12) },
            done: true,
            prompt_eval_count: 64,
            eval_count: 22,
          })}\n`,
        );
      });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  serverBaseUrl = `http://127.0.0.1:${String(addr.port)}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  if (artDir && fs.existsSync(artDir)) {
    fs.rmSync(artDir, { recursive: true, force: true });
  }
});

// Run 10-method conformance against real loopback HTTP NDJSON server (with hostPatchMode=true for conformance's fs:write profile)
defineAdapterConformanceSuite({
  suiteName: '@nexaforge/adapter-ollama 10-method conformance (real local HTTP NDJSON server)',
  createAdapter: () =>
    createOllamaAdapter({
      baseUrl: serverBaseUrl,
      artifactBaseDir: artDir,
    }),
  validSettings: { hostPatchMode: true },
  buildAgentProfile: (): AgentProfile => ({
    id: newId('agent'),
    displayName: 'Ollama Conformance Agent',
    adapterId: 'ollama',
    provider: 'ollama',
    model: 'qwen2.5-coder:7b',
    roles: ['ANALYST', 'REVIEWER'],
    enabled: true,
    maxConcurrent: 2,
    costModel: {
      inputUsdPerMTok: 0,
      outputUsdPerMTok: 0,
      flatUsdPerTask: 0,
      provenance: 'USER_CONFIGURED',
    },
    settings: { hostPatchMode: true },
  }),
  buildCancellableExecuteRequest: () => ({
    prompt: 'TRIGGER_DELAY stream slowly',
    handoff: null,
    outputSchemaPath: null,
  }),
});

describe('@nexaforge/adapter-ollama autonomous_file_edit honesty, structured output & loopback guard', () => {
  let wtDir = '';

  beforeEach(() => {
    serveZeroModels = false;
    wtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-ollama-wt-'));
    fs.writeFileSync(
      path.join(wtDir, 'review.schema.json'),
      JSON.stringify({
        type: 'object',
        properties: { verdict: { type: 'string' }, summary: { type: 'string' } },
        required: ['verdict', 'summary'],
      }),
      'utf8',
    );
  });

  afterEach(() => {
    if (wtDir && fs.existsSync(wtDir)) {
      fs.rmSync(wtDir, { recursive: true, force: true });
    }
  });

  it('rejects autonomous file-edit tasks (fs:write without hostPatchMode) with E_ADAPTER_UNSUPPORTED', async () => {
    const adapter = createOllamaAdapter({ baseUrl: serverBaseUrl, artifactBaseDir: artDir });

    expect(() => adapter.assertAutonomousFileEditUnsupported()).toThrowError(NexaForgeError);
    const caps = await adapter.reportCapabilities();
    expect(caps.capabilities.workingDirectory.status).toBe('UNSUPPORTED');
    expect(caps.capabilities.workingDirectory.note).toContain('autonomous_file_edit: UNSUPPORTED');
    expect(caps.networkEgress).toBe('NONE');

    const writeReq: StartSessionRequest = {
      taskId: newId('task'),
      attemptId: newId('att'),
      agent: {
        id: newId('agent'),
        displayName: 'Ollama Local',
        adapterId: 'ollama',
        provider: 'ollama',
        model: 'qwen2.5-coder:7b',
        roles: ['AUTHOR'],
        enabled: true,
        maxConcurrent: 1,
        costModel: {
          inputUsdPerMTok: 0,
          outputUsdPerMTok: 0,
          flatUsdPerTask: 0,
          provenance: 'USER_CONFIGURED',
        },
        settings: {},
      },
      worktreePath: wtDir,
      grantedPermissions: ['fs:read', 'fs:write'],
      envAllowlist: [],
      timeoutMs: 10_000,
    };

    const rejected = await adapter.startSession(writeReq);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.error.code).toBe('E_ADAPTER_UNSUPPORTED');
      expect(rejected.error.details['capability']).toBe('autonomous_file_edit');
    }
  });

  it('executes read-only analysis/review with structured JSON schema and MEASURED token usage', async () => {
    const adapter = createOllamaAdapter({ baseUrl: serverBaseUrl, artifactBaseDir: artDir });

    const readOnlyReq: StartSessionRequest = {
      taskId: newId('task'),
      attemptId: newId('att'),
      agent: {
        id: newId('agent'),
        displayName: 'Ollama Reviewer',
        adapterId: 'ollama',
        provider: 'ollama',
        model: 'qwen2.5-coder:7b',
        roles: ['REVIEWER', 'ANALYST'],
        enabled: true,
        maxConcurrent: 1,
        costModel: {
          inputUsdPerMTok: 0,
          outputUsdPerMTok: 0,
          flatUsdPerTask: 0,
          provenance: 'USER_CONFIGURED',
        },
        settings: {},
      },
      worktreePath: wtDir,
      grantedPermissions: ['fs:read'],
      envAllowlist: [],
      timeoutMs: 10_000,
    };

    const sess = await adapter.startSession(readOnlyReq);
    expect(sess.ok).toBe(true);
    if (!sess.ok) return;

    const execRes = await adapter.executeTask(sess.value, {
      prompt: 'Review the repository diff and return structured verdict.',
      handoff: null,
      outputSchemaPath: 'review.schema.json',
    });
    expect(execRes.ok).toBe(true);
    if (!execRes.ok) return;

    const chunks = [];
    for await (const ch of adapter.streamOutput(execRes.value)) {
      chunks.push(ch);
    }
    expect(chunks.length).toBeGreaterThan(0);

    const arts = await adapter.collectArtifacts(execRes.value);
    expect(arts.ok).toBe(true);
    if (arts.ok) {
      const finalArt = arts.value.find((a) => a.kind === 'FINAL_MESSAGE');
      expect(finalArt).toBeDefined();
      if (finalArt) {
        const parsedOut = JSON.parse(fs.readFileSync(finalArt.path, 'utf8')) as { verdict: string };
        expect(parsedOut.verdict).toBe('APPROVE');
      }
    }

    const usage = await adapter.getUsage(execRes.value);
    expect(usage.ok).toBe(true);
    if (usage.ok) {
      expect(usage.value.provenance).toBe('MEASURED');
      expect(usage.value.inputTokens).toBe(64);
      expect(usage.value.outputTokens).toBe(22);
      expect(usage.value.costUsd).toBe(0);
    }

    // Malformed NDJSON surfaces E_ADAPTER_PROTOCOL on collectArtifacts
    const badNdjsonExec = await adapter.executeTask(sess.value, {
      prompt: 'TRIGGER_MALFORMED_NDJSON',
      handoff: null,
      outputSchemaPath: null,
    });
    expect(badNdjsonExec.ok).toBe(true);
    if (badNdjsonExec.ok) {
      const badArts = await adapter.collectArtifacts(badNdjsonExec.value);
      expect(badArts.ok).toBe(false);
      if (!badArts.ok) {
        expect(badArts.error.code).toBe('E_ADAPTER_PROTOCOL');
      }
    }

    // HTTP 500 surfaces E_ADAPTER_PROTOCOL
    const http500Exec = await adapter.executeTask(sess.value, {
      prompt: 'TRIGGER_HTTP_500',
      handoff: null,
      outputSchemaPath: null,
    });
    expect(http500Exec.ok).toBe(true);
    if (http500Exec.ok) {
      const errArts = await adapter.collectArtifacts(http500Exec.value);
      expect(errArts.ok).toBe(false);
      if (!errArts.ok) {
        expect(errArts.error.code).toBe('E_ADAPTER_PROTOCOL');
      }
    }
  });

  it('enforces loopback-only baseUrl by default and handles DEGRADED (0 models) & UNAVAILABLE states', async () => {
    expect(isLoopbackOllamaUrl('http://127.0.0.1:11434')).toBe(true);
    expect(isLoopbackOllamaUrl('http://localhost:11434')).toBe(true);
    expect(isLoopbackOllamaUrl('http://192.168.1.50:11434')).toBe(false);

    const remoteBlocked = createOllamaAdapter({ baseUrl: 'http://192.168.1.50:11434' });
    const cfgDenied = remoteBlocked.validateConfig({});
    expect(cfgDenied.ok).toBe(false);
    if (!cfgDenied.ok) {
      expect(cfgDenied.error.code).toBe('E_PERMISSION_DENIED');
    }

    serveZeroModels = true;
    const zeroModelsAdapter = createOllamaAdapter({ baseUrl: serverBaseUrl });
    const degraded = await zeroModelsAdapter.getHealthStatus();
    expect(degraded.status).toBe('DEGRADED');

    const offlineAdapter = createOllamaAdapter({
      baseUrl: 'http://127.0.0.1:1',
      discoveryTimeoutMs: 300,
    });
    const unavail = await offlineAdapter.getHealthStatus();
    expect(unavail.status).toBe('UNAVAILABLE');
    const unavailDisc = await offlineAdapter.discover();
    expect(unavailDisc.ok && !unavailDisc.value.installed).toBe(true);

    const offlineStart = await offlineAdapter.startSession({
      taskId: newId('task'),
      attemptId: newId('att'),
      agent: {
        id: newId('agent'),
        displayName: 'Offline Ollama',
        adapterId: 'ollama',
        provider: 'ollama',
        model: null,
        roles: ['ANALYST'],
        enabled: true,
        maxConcurrent: 1,
        costModel: {
          inputUsdPerMTok: 0,
          outputUsdPerMTok: 0,
          flatUsdPerTask: 0,
          provenance: 'USER_CONFIGURED',
        },
        settings: {},
      },
      worktreePath: wtDir,
      grantedPermissions: ['fs:read'],
      envAllowlist: [],
      timeoutMs: 2_000,
    });
    expect(offlineStart.ok).toBe(false);
    if (!offlineStart.ok) {
      expect(offlineStart.error.code).toBe('E_ADAPTER_UNAVAILABLE');
    }

    expect(offlineAdapter.validateConfig({ hostPatchMode: 'bad' }).ok).toBe(false);
    expect(isLoopbackOllamaUrl('not-a-url')).toBe(false);

    // Invalid JSON inside outputSchemaPath & unknown session/execution E_NOT_FOUND guards
    fs.writeFileSync(path.join(wtDir, 'bad.schema.json'), '{not-valid-json', 'utf8');
    const live = createOllamaAdapter({ baseUrl: serverBaseUrl, artifactBaseDir: artDir });
    serveZeroModels = false;
    const sess = await live.startSession({
      taskId: newId('task'),
      attemptId: newId('att'),
      agent: {
        id: newId('agent'),
        displayName: 'Ollama',
        adapterId: 'ollama',
        provider: 'ollama',
        model: null,
        roles: ['ANALYST'],
        enabled: true,
        maxConcurrent: 1,
        costModel: {
          inputUsdPerMTok: 0,
          outputUsdPerMTok: 0,
          flatUsdPerTask: 0,
          provenance: 'USER_CONFIGURED',
        },
        settings: {},
      },
      worktreePath: wtDir,
      grantedPermissions: ['fs:read'],
      envAllowlist: [],
      timeoutMs: 5_000,
    });
    expect(sess.ok).toBe(true);
    if (sess.ok) {
      const badSchema = await live.executeTask(sess.value, {
        prompt: 'check',
        handoff: null,
        outputSchemaPath: 'bad.schema.json',
      });
      expect(badSchema.ok).toBe(false);
      if (!badSchema.ok) {
        expect(badSchema.error.code).toBe('E_VALIDATION');
      }

      const abortCtrl = new AbortController();
      abortCtrl.abort();
      const preAborted = await live.executeTask(
        sess.value,
        { prompt: 'TRIGGER_DELAY', handoff: null, outputSchemaPath: null },
        { signal: abortCtrl.signal },
      );
      expect(preAborted.ok).toBe(true);
      if (preAborted.ok) {
        const u = await live.getUsage(preAborted.value);
        expect(u.ok && u.value.provenance === 'UNKNOWN').toBe(true);
      }
    }

    const unknownSess = await live.executeTask(
      {
        sessionId: newId('sess'),
        adapterId: 'ollama',
        nativeSessionId: null,
        startedAt: new Date().toISOString(),
      },
      { prompt: 'x', handoff: null, outputSchemaPath: null },
    );
    expect(unknownSess.ok).toBe(false);

    const bogusExec = {
      executionId: 'exec_bogus',
      sessionId: newId('sess'),
      pid: null,
      pidStartedAt: null,
    };
    const items = [];
    for await (const it of live.streamOutput(bogusExec)) items.push(it);
    expect(items).toHaveLength(0);
    expect((await live.cancelExecution(bogusExec, { graceful: true, graceMs: 100 })).ok).toBe(false);
    expect((await live.collectArtifacts(bogusExec)).ok).toBe(false);
    expect((await live.getUsage(bogusExec)).ok).toBe(false);

    const errLine = parseOllamaChatNdjsonLine(JSON.stringify({ error: 'model not found' }));
    expect(errLine.ok && errLine.value.errorMessage === 'model not found').toBe(true);
  });
});
