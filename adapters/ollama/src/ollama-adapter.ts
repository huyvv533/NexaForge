/**
 * Apache-2.0 — Local Ollama HTTP Runtime Adapter (@nexaforge/adapter-ollama)
 * Grounded in `docs/research/TECHNOLOGY_RESEARCH.md` §3.7 (`http://127.0.0.1:11434/api/tags` & `/api/chat` NDJSON).
 * Explicitly marks `autonomous_file_edit: UNSUPPORTED` (`E_ADAPTER_UNSUPPORTED`) unless hostPatchMode is enabled
 * or the task is read-only analysis / review / classification / structured-output.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CancelResult,
  createNexaError,
  DiscoveryResult,
  err,
  ExecutionHandle,
  HealthStatus,
  newId,
  nowIso,
  ok,
  SessionHandle,
  UsageRecord,
  ValidatedAdapterConfig as ValidatedAdapterConfigSchema,
  type AgentAdapter,
  type ArtifactRef,
  type CapabilityReport,
  type ExecuteTaskRequest,
  type NexaError,
  type OutputChunk,
  type Result,
  type StartSessionRequest,
  type ValidatedAdapterConfig,
} from '@nexaforge/contracts';
import {
  buildCapabilityReport,
  createOutputChunk,
  unknownUsage,
  unsupportedCapability,
  writeTextArtifact,
} from '@nexaforge/sdk';
import { resolveInside, safeReadFileInside } from '@nexaforge/security';

export const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434';

export interface OllamaAdapterOptions {
  readonly baseUrl?: string;
  readonly allowRemoteHost?: boolean;
  readonly defaultModel?: string;
  readonly discoveryTimeoutMs?: number;
  readonly artifactBaseDir?: string;
  readonly fetchImpl?: typeof fetch;
}

export function isLoopbackOllamaUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export interface ParsedOllamaNdjsonFrame {
  readonly contentDelta: string;
  readonly done: boolean;
  readonly promptEvalCount: number | null;
  readonly evalCount: number | null;
  readonly errorMessage: string | null;
}

export function parseOllamaChatNdjsonLine(
  line: string,
): Result<ParsedOllamaNdjsonFrame, NexaError> {
  const trimmed = line.trim();
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof obj['error'] === 'string') {
      return ok({
        contentDelta: '',
        done: true,
        promptEvalCount: null,
        evalCount: null,
        errorMessage: obj['error'],
      });
    }
    let contentDelta = '';
    if (typeof obj['message'] === 'object' && obj['message'] !== null) {
      const msg = obj['message'] as Record<string, unknown>;
      if (typeof msg['content'] === 'string') {
        contentDelta = msg['content'];
      }
    } else if (typeof obj['response'] === 'string') {
      contentDelta = obj['response'];
    }
    const done = obj['done'] === true;
    const promptEvalCount =
      typeof obj['prompt_eval_count'] === 'number' && obj['prompt_eval_count'] >= 0
        ? Math.floor(obj['prompt_eval_count'])
        : null;
    const evalCount =
      typeof obj['eval_count'] === 'number' && obj['eval_count'] >= 0
        ? Math.floor(obj['eval_count'])
        : null;

    return ok({
      contentDelta,
      done,
      promptEvalCount,
      evalCount,
      errorMessage: null,
    });
  } catch (cause) {
    return err(
      createNexaError(
        'E_ADAPTER_PROTOCOL',
        `Malformed NDJSON frame from Ollama /api/chat: ${cause instanceof Error ? cause.message : String(cause)}`,
        { retriable: true, details: { adapterId: 'ollama' } },
      ),
    );
  }
}

interface OllamaSessionRecord {
  readonly handle: SessionHandle;
  readonly request: StartSessionRequest;
  readonly baseUrl: string;
  readonly model: string;
  readonly hostPatchMode: boolean;
}

interface OllamaExecutionRecord {
  readonly handle: ExecutionHandle;
  readonly artifactDir: string;
  readonly abortController: AbortController;
  readonly startedAtMs: number;
  readonly chunks: OutputChunk[];
  readonly ndjsonLines: string[];
  readonly contentParts: string[];
  readonly state: {
    nextSeq: number;
    endedAtMs: number | null;
    cancelled: boolean;
    done: boolean;
    promptTokens: number | null;
    completionTokens: number | null;
    protocolError: NexaError | null;
    artifactsCache: readonly ArtifactRef[] | null;
  };
  readonly listeners: Set<() => void>;
  readonly completionPromise: Promise<void>;
}

export class OllamaAdapter implements AgentAdapter {
  public readonly id = 'ollama' as const;
  private readonly options: OllamaAdapterOptions;
  private readonly fetchFn: typeof fetch;
  private readonly sessions = new Map<string, OllamaSessionRecord>();
  private readonly executions = new Map<string, OllamaExecutionRecord>();

  public constructor(options: OllamaAdapterOptions = {}) {
    this.options = options;
    this.fetchFn = options.fetchImpl ?? globalThis.fetch;
  }

  /**
   * Explicit architectural boundary: Ollama does not have a native autonomous file-editing coding loop.
   */
  public assertAutonomousFileEditUnsupported(): never {
    return unsupportedCapability('autonomous_file_edit', 'ollama');
  }

  private resolveBaseUrl(settings?: Readonly<Record<string, unknown>>): Result<string, NexaError> {
    const candidate =
      typeof settings?.['baseUrl'] === 'string'
        ? settings['baseUrl']
        : (this.options.baseUrl ?? DEFAULT_OLLAMA_BASE_URL);
    const trimmed = candidate.replace(/\/+$/, '');
    const allowRemote =
      settings?.['allowRemoteHost'] === true || this.options.allowRemoteHost === true;

    if (!allowRemote && !isLoopbackOllamaUrl(trimmed)) {
      return err(
        createNexaError(
          'E_PERMISSION_DENIED',
          `Ollama baseUrl '${trimmed}' must be a loopback address (127.0.0.1 / localhost) unless allowRemoteHost: true`,
          { retriable: false, details: { adapterId: 'ollama', baseUrl: trimmed } },
        ),
      );
    }
    try {
      new URL(trimmed);
      return ok(trimmed);
    } catch {
      return err(
        createNexaError('E_VALIDATION', `Invalid Ollama baseUrl '${trimmed}'`, {
          retriable: false,
        }),
      );
    }
  }

  private async probeTagsEndpoint(baseUrl: string): Promise<{
    readonly reachable: boolean;
    readonly models: readonly string[];
    readonly errorDetail: string | null;
  }> {
    const controller = new AbortController();
    const timeoutMs = this.options.discoveryTimeoutMs ?? 2_500;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.fetchFn(`${baseUrl}/api/tags`, {
        method: 'GET',
        signal: controller.signal,
      });
      if (!res.ok) {
        return {
          reachable: false,
          models: [],
          errorDetail: `HTTP ${String(res.status)} from ${baseUrl}/api/tags`,
        };
      }
      const json = (await res.json()) as Record<string, unknown>;
      const rawModels = Array.isArray(json['models']) ? json['models'] : [];
      const modelNames: string[] = [];
      for (const entry of rawModels) {
        if (typeof entry === 'object' && entry !== null) {
          const name = (entry as Record<string, unknown>)['name'];
          if (typeof name === 'string' && name.length > 0) {
            modelNames.push(name);
          }
        }
      }
      return { reachable: true, models: modelNames, errorDetail: null };
    } catch (cause) {
      return {
        reachable: false,
        models: [],
        errorDetail: cause instanceof Error ? cause.message : String(cause),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  public async discover(): Promise<Result<DiscoveryResult, NexaError>> {
    const urlRes = this.resolveBaseUrl();
    if (!urlRes.ok) return urlRes;

    const tags = await this.probeTagsEndpoint(urlRes.value);
    if (!tags.reachable) {
      return ok(
        DiscoveryResult.parse({
          installed: false,
          executablePath: null,
          toolVersion: null,
          authState: 'UNKNOWN',
        }),
      );
    }

    return ok(
      DiscoveryResult.parse({
        installed: true,
        executablePath: urlRes.value,
        toolVersion: `ollama-http (${String(tags.models.length)} local model(s))`,
        authState: 'AUTHENTICATED',
      }),
    );
  }

  public validateConfig(settings: unknown): Result<ValidatedAdapterConfig, NexaError> {
    if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) {
      return err(
        createNexaError('E_VALIDATION', 'Ollama adapter settings must be a plain JSON object', {
          retriable: false,
          details: { adapterId: 'ollama' },
        }),
      );
    }
    const rec = settings as Record<string, unknown>;
    if (rec['hostPatchMode'] !== undefined && typeof rec['hostPatchMode'] !== 'boolean') {
      return err(
        createNexaError('E_VALIDATION', 'settings.hostPatchMode must be a boolean', {
          retriable: false,
        }),
      );
    }
    const urlRes = this.resolveBaseUrl(rec);
    if (!urlRes.ok) return urlRes;

    return ok(
      ValidatedAdapterConfigSchema.parse({
        adapterId: 'ollama',
        normalizedSettings: {
          ...rec,
          baseUrl: urlRes.value,
        },
        warnings: [
          'autonomous_file_edit is UNSUPPORTED natively by Ollama; use read-only analysis/review/structured-output tasks or explicit hostPatchMode.',
        ],
      }),
    );
  }

  public async startSession(req: StartSessionRequest): Promise<Result<SessionHandle, NexaError>> {
    const cfg = this.validateConfig(req.agent.settings);
    if (!cfg.ok) return cfg;

    const rootCheck = resolveInside(req.worktreePath, '.', { mustExist: true, allowRoot: true });
    if (!rootCheck.ok) return rootCheck;

    const hostPatchMode = req.agent.settings['hostPatchMode'] === true;

    // Enforce capability honesty: refuse autonomous file-mutation requests without hostPatchMode
    if (
      req.grantedPermissions.includes('fs:write') &&
      !hostPatchMode
    ) {
      return err(
        createNexaError(
          'E_ADAPTER_UNSUPPORTED',
          'Ollama capability autonomous_file_edit is UNSUPPORTED: Ollama /api/chat cannot autonomously mutate repository files without hostPatchMode. Use Ollama for analysis, independent review, classification, or structured-output tasks.',
          {
            retriable: false,
            details: {
              adapterId: 'ollama',
              capability: 'autonomous_file_edit',
            },
          },
        ),
      );
    }

    const urlRes = this.resolveBaseUrl(req.agent.settings);
    if (!urlRes.ok) return urlRes;

    const tags = await this.probeTagsEndpoint(urlRes.value);
    if (!tags.reachable) {
      return err(
        createNexaError(
          'E_ADAPTER_UNAVAILABLE',
          `Local Ollama HTTP server at ${urlRes.value} is unreachable (${tags.errorDetail ?? 'offline'})`,
          { retriable: true, details: { adapterId: 'ollama', baseUrl: urlRes.value } },
        ),
      );
    }

    const model =
      req.agent.model ??
      (typeof req.agent.settings['model'] === 'string' ? req.agent.settings['model'] : null) ??
      this.options.defaultModel ??
      tags.models[0] ??
      'qwen2.5-coder:7b';

    const sessionId = newId('sess');
    const handle = SessionHandle.parse({
      sessionId,
      adapterId: 'ollama',
      nativeSessionId: `${urlRes.value}#${model}`,
      startedAt: nowIso(),
    });

    this.sessions.set(sessionId, {
      handle,
      request: req,
      baseUrl: urlRes.value,
      model,
      hostPatchMode,
    });
    return ok(handle);
  }

  public async executeTask(
    session: SessionHandle,
    req: ExecuteTaskRequest,
    opts?: { readonly signal?: AbortSignal },
  ): Promise<Result<ExecutionHandle, NexaError>> {
    const sess = this.sessions.get(session.sessionId);
    if (!sess) {
      return err(createNexaError('E_NOT_FOUND', `Unknown Ollama session '${session.sessionId}'`));
    }

    let formatSchema: unknown = undefined;
    if (req.outputSchemaPath !== null && req.outputSchemaPath.trim().length > 0) {
      const schemaRead = safeReadFileInside(sess.request.worktreePath, req.outputSchemaPath);
      if (!schemaRead.ok) {
        return schemaRead;
      }
      try {
        formatSchema = JSON.parse(schemaRead.value.toString('utf8'));
      } catch (cause) {
        return err(
          createNexaError(
            'E_VALIDATION',
            `Invalid JSON schema in outputSchemaPath '${req.outputSchemaPath}': ${cause instanceof Error ? cause.message : String(cause)}`,
            { retriable: false },
          ),
        );
      }
    }

    const executionId = `exec_${newId('att')}`;
    const baseArtDir =
      this.options.artifactBaseDir ?? path.join(os.tmpdir(), 'nexaforge-ollama-artifacts');
    const artifactDir = path.join(baseArtDir, session.sessionId, executionId);
    fs.mkdirSync(artifactDir, { recursive: true });

    const abortController = new AbortController();
    const timeoutTimer = setTimeout(() => {
      abortController.abort();
    }, sess.request.timeoutMs);

    if (opts?.signal) {
      if (opts.signal.aborted) {
        abortController.abort();
      } else {
        opts.signal.addEventListener('abort', () => abortController.abort(), { once: true });
      }
    }

    const chunks: OutputChunk[] = [];
    const ndjsonLines: string[] = [];
    const contentParts: string[] = [];
    const listeners = new Set<() => void>();
    const notify = (): void => {
      for (const fn of listeners) fn();
      listeners.clear();
    };

    const state = {
      nextSeq: 0,
      endedAtMs: null as number | null,
      cancelled: false,
      done: false,
      promptTokens: null as number | null,
      completionTokens: null as number | null,
      protocolError: null as NexaError | null,
      artifactsCache: null as readonly ArtifactRef[] | null,
    };

    const startedIso = nowIso();
    const handle = ExecutionHandle.parse({
      executionId,
      sessionId: session.sessionId,
      pid: process.pid,
      pidStartedAt: startedIso,
    });

    const completionPromise = (async (): Promise<void> => {
      try {
        const bodyPayload: Record<string, unknown> = {
          model: sess.model,
          messages: [{ role: 'user', content: req.prompt }],
          stream: true,
        };
        if (formatSchema !== undefined) {
          bodyPayload['format'] = formatSchema;
        }

        const response = await this.fetchFn(`${sess.baseUrl}/api/chat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(bodyPayload),
          signal: abortController.signal,
        });

        if (!response.ok || !response.body) {
          const errText = await response.text().catch(() => '');
          state.protocolError = createNexaError(
            'E_ADAPTER_PROTOCOL',
            `Ollama /api/chat returned HTTP ${String(response.status)}: ${errText.slice(0, 300)}`,
            { retriable: response.status >= 500, details: { status: response.status } },
          );
          chunks.push(
            createOutputChunk(state.nextSeq, 'stderr', state.protocolError.message),
          );
          state.nextSeq += 1;
          return;
        }

        const decoder = new TextDecoder();
        let remainder = '';
        const reader = response.body.getReader();

        const processLine = (line: string): void => {
          const trimmed = line.trim();
          if (!trimmed) return;
          const parsed = parseOllamaChatNdjsonLine(trimmed);
          if (!parsed.ok) {
            state.protocolError = parsed.error;
            chunks.push(createOutputChunk(state.nextSeq, 'stderr', parsed.error.message));
            state.nextSeq += 1;
            return;
          }
          ndjsonLines.push(trimmed);
          chunks.push(createOutputChunk(state.nextSeq, 'event', trimmed));
          state.nextSeq += 1;

          if (parsed.value.errorMessage !== null) {
            state.protocolError = createNexaError(
              'E_ADAPTER_PROTOCOL',
              `Ollama error: ${parsed.value.errorMessage}`,
              { retriable: false },
            );
            chunks.push(createOutputChunk(state.nextSeq, 'stderr', parsed.value.errorMessage));
            state.nextSeq += 1;
            return;
          }

          if (parsed.value.contentDelta.length > 0) {
            contentParts.push(parsed.value.contentDelta);
            chunks.push(createOutputChunk(state.nextSeq, 'stdout', parsed.value.contentDelta));
            state.nextSeq += 1;
          }
          if (parsed.value.promptEvalCount !== null) {
            state.promptTokens = parsed.value.promptEvalCount;
          }
          if (parsed.value.evalCount !== null) {
            state.completionTokens = parsed.value.evalCount;
          }
        };

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          remainder += decoder.decode(value, { stream: true });
          const lines = remainder.split(/\r?\n/);
          remainder = lines.pop() ?? '';
          for (const line of lines) {
            processLine(line);
          }
          notify();
        }
        remainder += decoder.decode();
        if (remainder.trim().length > 0) {
          for (const line of remainder.split(/\r?\n/)) {
            processLine(line);
          }
        }
      } catch (cause) {
        if (abortController.signal.aborted) {
          state.cancelled = true;
        } else {
          state.protocolError = createNexaError(
            'E_ADAPTER_UNAVAILABLE',
            `Ollama /api/chat request failed: ${cause instanceof Error ? cause.message : String(cause)}`,
            { retriable: true },
          );
          chunks.push(createOutputChunk(state.nextSeq, 'stderr', state.protocolError.message));
          state.nextSeq += 1;
        }
      } finally {
        clearTimeout(timeoutTimer);
        state.endedAtMs = Date.now();
        state.done = true;
        notify();
      }
    })();

    this.executions.set(executionId, {
      handle,
      artifactDir,
      abortController,
      startedAtMs: Date.now(),
      chunks,
      ndjsonLines,
      contentParts,
      state,
      listeners,
      completionPromise,
    });

    return ok(handle);
  }

  public async *streamOutput(exec: ExecutionHandle): AsyncIterable<OutputChunk> {
    const rec = this.executions.get(exec.executionId);
    if (!rec) return;

    let idx = 0;
    while (true) {
      while (idx < rec.chunks.length) {
        const item = rec.chunks[idx];
        idx += 1;
        if (item) yield item;
      }
      if (rec.state.done) break;
      await new Promise<void>((resolve) => {
        rec.listeners.add(resolve);
      });
    }
  }

  public async cancelExecution(
    exec: ExecutionHandle,
    _opts: { graceful: boolean; graceMs: number },
  ): Promise<Result<CancelResult, NexaError>> {
    const rec = this.executions.get(exec.executionId);
    if (!rec) {
      return err(createNexaError('E_NOT_FOUND', `Unknown Ollama execution '${exec.executionId}'`));
    }
    if (rec.state.done) {
      return ok(
        CancelResult.parse({
          terminated: true,
          killedPids: [],
          method: 'ALREADY_EXITED',
        }),
      );
    }
    rec.state.cancelled = true;
    rec.abortController.abort();
    await rec.completionPromise;
    return ok(
      CancelResult.parse({
        terminated: true,
        killedPids: [],
        method: 'FETCH_ABORT_CONTROLLER',
      }),
    );
  }

  public async collectArtifacts(
    exec: ExecutionHandle,
  ): Promise<Result<readonly ArtifactRef[], NexaError>> {
    const rec = this.executions.get(exec.executionId);
    if (!rec) {
      return err(createNexaError('E_NOT_FOUND', `Unknown Ollama execution '${exec.executionId}'`));
    }
    await rec.completionPromise;
    if (rec.state.protocolError !== null) {
      return err(rec.state.protocolError);
    }
    if (rec.state.artifactsCache !== null) {
      return ok(rec.state.artifactsCache);
    }

    const artifacts: ArtifactRef[] = [];
    const fullContent = rec.contentParts.join('');
    const stdoutArt = writeTextArtifact({
      artifactRootDir: rec.artifactDir,
      relativeFileName: 'stdout.log',
      content: fullContent,
      kind: 'STDOUT',
    });
    if (!stdoutArt.ok) return stdoutArt;
    artifacts.push(stdoutArt.value);

    if (rec.ndjsonLines.length > 0) {
      const evArt = writeTextArtifact({
        artifactRootDir: rec.artifactDir,
        relativeFileName: 'chat-stream.ndjson',
        content: `${rec.ndjsonLines.join('\n')}\n`,
        kind: 'EVENT_STREAM',
      });
      if (!evArt.ok) return evArt;
      artifacts.push(evArt.value);
    }

    if (fullContent.trim().length > 0 && !rec.state.cancelled) {
      const finalArt = writeTextArtifact({
        artifactRootDir: rec.artifactDir,
        relativeFileName: 'final-message.txt',
        content: fullContent,
        kind: 'FINAL_MESSAGE',
      });
      if (!finalArt.ok) return finalArt;
      artifacts.push(finalArt.value);
    }

    rec.state.artifactsCache = artifacts;
    return ok(artifacts);
  }

  public async reportCapabilities(): Promise<CapabilityReport> {
    const disc = await this.discover();
    const toolVersion = disc.ok ? disc.value.toolVersion : null;
    return buildCapabilityReport({
      adapterId: 'ollama',
      adapterVersion: '0.1.0',
      toolVersion,
      networkEgress: 'NONE',
      capabilities: {
        nonInteractiveExecution: {
          status: 'SUPPORTED',
          note: 'POST http://127.0.0.1:11434/api/chat for analysis, review, classification, and structured output',
        },
        streamingOutput: { status: 'SUPPORTED', note: 'NDJSON HTTP chunk streaming via fetch' },
        structuredEvents: { status: 'PARTIAL', note: 'NDJSON /api/chat token & completion frames' },
        cancellation: { status: 'SUPPORTED', note: 'Instant AbortController HTTP stream abort' },
        sessionResume: { status: 'UNSUPPORTED', note: 'Stateless /api/chat HTTP endpoint' },
        modelSelection: { status: 'SUPPORTED', note: 'Any local model listed in /api/tags' },
        workingDirectory: {
          status: 'UNSUPPORTED',
          note: 'autonomous_file_edit: UNSUPPORTED — Ollama has no built-in autonomous file-edit loop',
        },
        nativeSandbox: { status: 'UNSUPPORTED', note: 'HTTP inference runtime only' },
        nativeWorktree: { status: 'UNSUPPORTED', note: 'HTTP inference runtime only' },
        toolPermissionControl: {
          status: 'PARTIAL',
          note: 'Rejects fs:write autonomous file mutation unless hostPatchMode is active',
        },
        structuredFinalOutput: {
          status: 'SUPPORTED',
          note: 'JSON Schema passed via /api/chat format field',
        },
        usageReporting: {
          status: 'SUPPORTED',
          note: 'MEASURED hardware token counts via prompt_eval_count + eval_count',
        },
        costReporting: {
          status: 'UNSUPPORTED',
          note: 'Local offline inference ($0 provider API billing)',
        },
        artifactCollection: { status: 'SUPPORTED', note: 'SHA-256 STDOUT, EVENT_STREAM, FINAL_MESSAGE' },
        healthCheck: { status: 'SUPPORTED', note: 'GET /api/tags loopback probe' },
        quotaReporting: { status: 'UNSUPPORTED', note: '100% local runtime; no cloud quota' },
      },
    });
  }

  public async getUsage(exec: ExecutionHandle): Promise<Result<UsageRecord, NexaError>> {
    const rec = this.executions.get(exec.executionId);
    if (!rec) {
      return err(createNexaError('E_NOT_FOUND', `Unknown Ollama execution '${exec.executionId}'`));
    }
    await rec.completionPromise;
    const wallMs = Math.max(0, (rec.state.endedAtMs ?? Date.now()) - rec.startedAtMs);
    if (rec.state.promptTokens !== null || rec.state.completionTokens !== null) {
      return ok(
        UsageRecord.parse({
          inputTokens: rec.state.promptTokens,
          outputTokens: rec.state.completionTokens,
          costUsd: 0,
          wallMs,
          provenance: 'MEASURED',
          source: 'ADAPTER_REPORTED',
        }),
      );
    }
    return ok(unknownUsage(wallMs));
  }

  public async getHealthStatus(): Promise<HealthStatus> {
    const urlRes = this.resolveBaseUrl();
    if (!urlRes.ok) {
      return HealthStatus.parse({
        status: 'UNAVAILABLE',
        reasons: [urlRes.error.message],
        quota: { state: 'UNKNOWN', resetsAt: null },
        checkedAt: nowIso(),
      });
    }
    const tags = await this.probeTagsEndpoint(urlRes.value);
    if (!tags.reachable) {
      return HealthStatus.parse({
        status: 'UNAVAILABLE',
        reasons: [`Local Ollama server at ${urlRes.value} is unreachable`],
        quota: { state: 'UNKNOWN', resetsAt: null },
        checkedAt: nowIso(),
      });
    }
    if (tags.models.length === 0) {
      return HealthStatus.parse({
        status: 'DEGRADED',
        reasons: [`Ollama server at ${urlRes.value} is running but has 0 pulled models`],
        quota: { state: 'OK', resetsAt: null },
        checkedAt: nowIso(),
      });
    }
    return HealthStatus.parse({
      status: 'HEALTHY',
      reasons: [`Ollama healthy at ${urlRes.value} (${tags.models.slice(0, 3).join(', ')})`],
      quota: { state: 'OK', resetsAt: null },
      checkedAt: nowIso(),
    });
  }
}

export function createOllamaAdapter(options: OllamaAdapterOptions = {}): OllamaAdapter {
  return new OllamaAdapter(options);
}
