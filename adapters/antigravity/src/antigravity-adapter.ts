/**
 * Apache-2.0 — Google Antigravity CLI (`agy`) Adapter (@nexaforge/adapter-antigravity)
 * Grounded in verified `agy.EXE 1.5.22` flags (`docs/research/TECHNOLOGY_RESEARCH.md` §3.2).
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
  type Permission,
  type Result,
  type StartSessionRequest,
  type ValidatedAdapterConfig,
} from '@nexaforge/contracts';
import {
  ProcessSupervisor,
  type ActiveExecutionHandle,
  type SupervisedExecutionResult,
} from '@nexaforge/sandbox';
import {
  buildCapabilityReport,
  createOutputChunk,
  getHostCliDescriptor,
  probeHostAgentCli,
  unknownUsage,
  writeTextArtifact,
} from '@nexaforge/sdk';
import { resolveInside } from '@nexaforge/security';

export type AntigravityMode = 'plan' | 'accept-edits' | 'auto';
export type AntigravityEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

const VALID_EFFORTS = new Set<AntigravityEffort>(['low', 'medium', 'high', 'xhigh', 'max']);
const VALID_MODES = new Set<AntigravityMode>(['plan', 'accept-edits', 'auto']);

export interface AntigravityAdapterOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly supervisor?: ProcessSupervisor;
  readonly artifactBaseDir?: string;
  readonly allowElevated?: boolean;
}

export function selectAntigravityMode(grantedPermissions: readonly Permission[]): AntigravityMode {
  if (!grantedPermissions.includes('fs:write')) {
    return 'plan';
  }
  if (grantedPermissions.includes('proc:exec')) {
    return 'auto';
  }
  return 'accept-edits';
}

export interface BuildAntigravityPrintArgsInput {
  readonly grantedPermissions: readonly Permission[];
  readonly modeOverride?: AntigravityMode;
  readonly effort: AntigravityEffort | null;
  readonly model: string | null;
  readonly outputSchemaPath: string | null;
  readonly sandbox: boolean;
  readonly conversationId?: string | null;
}

export function buildAntigravityPrintArgs(
  input: BuildAntigravityPrintArgsInput,
): readonly string[] {
  const mode = input.modeOverride ?? selectAntigravityMode(input.grantedPermissions);
  const args: string[] = [
    '-p',
    '--output-format',
    'stream-json',
    '--mode',
    mode,
    '--disable-slash-commands',
  ];
  if (input.sandbox) {
    args.push('--sandbox');
  }
  if (input.effort !== null) {
    args.push('--effort', input.effort);
  }
  if (input.model !== null && input.model.trim().length > 0) {
    args.push('--model', input.model.trim());
  }
  if (input.outputSchemaPath !== null && input.outputSchemaPath.trim().length > 0) {
    args.push('--json-schema', input.outputSchemaPath.trim());
  }
  if (input.conversationId && input.conversationId.trim().length > 0) {
    args.push('--conversation', input.conversationId.trim());
  }
  return args;
}

/**
 * Helper documenting verified `agy acp` stdio transport invocation (`TECHNOLOGY_RESEARCH.md` §3.2).
 */
export function buildAntigravityAcpArgs(opts?: {
  readonly sandbox?: boolean;
  readonly processPerSession?: boolean;
}): readonly string[] {
  const args: string[] = ['acp', '--stdio'];
  if (opts?.processPerSession !== false) {
    args.push('--process-per-session');
  }
  if (opts?.sandbox !== false) {
    args.push('--sandbox');
  }
  return args;
}

export interface ParsedAntigravityStreamFrame {
  readonly type: string;
  readonly text: string | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly isQuotaError: boolean;
  readonly errorMessage: string | null;
}

const AGY_QUOTA_RE = /\b(429|quota|capacity|rate[ _-]?limit|exhausted)\b/i;

export function parseAntigravityStreamLine(line: string): ParsedAntigravityStreamFrame | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return null;
  }
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const type = typeof obj['type'] === 'string' ? obj['type'] : 'event';
    let text: string | null = null;
    if (typeof obj['result'] === 'string') {
      text = obj['result'];
    } else if (typeof obj['text'] === 'string') {
      text = obj['text'];
    } else if (typeof obj['content'] === 'string') {
      text = obj['content'];
    }

    let inputTokens: number | null = null;
    let outputTokens: number | null = null;
    if (typeof obj['usage'] === 'object' && obj['usage'] !== null) {
      const u = obj['usage'] as Record<string, unknown>;
      if (typeof u['input_tokens'] === 'number' && u['input_tokens'] >= 0) {
        inputTokens = Math.floor(u['input_tokens']);
      }
      if (typeof u['output_tokens'] === 'number' && u['output_tokens'] >= 0) {
        outputTokens = Math.floor(u['output_tokens']);
      }
    }

    let errorMessage: string | null = null;
    if (type === 'error' || obj['is_error'] === true) {
      errorMessage =
        typeof obj['error'] === 'string'
          ? obj['error']
          : typeof obj['message'] === 'string'
            ? obj['message']
            : 'Antigravity CLI reported stream error';
    }
    const isQuotaError = errorMessage !== null && AGY_QUOTA_RE.test(errorMessage);
    return {
      type,
      text,
      inputTokens,
      outputTokens,
      isQuotaError,
      errorMessage,
    };
  } catch {
    return null;
  }
}

interface AntigravitySessionRecord {
  readonly handle: SessionHandle;
  readonly request: StartSessionRequest;
  readonly effort: AntigravityEffort | null;
  readonly modeOverride?: AntigravityMode;
  readonly sandbox: boolean;
}

interface AntigravityExecutionRecord {
  readonly handle: ExecutionHandle;
  readonly artifactDir: string;
  readonly activeHandle: ActiveExecutionHandle;
  readonly finalizedCompletion: Promise<SupervisedExecutionResult>;
  readonly chunks: OutputChunk[];
  readonly streamEvents: string[];
  readonly texts: string[];
  readonly state: {
    nextSeq: number;
    remainder: string;
    inputTokens: number | null;
    outputTokens: number | null;
    quotaError: string | null;
    done: boolean;
    supervisedResult: SupervisedExecutionResult | null;
    artifactsCache: readonly ArtifactRef[] | null;
  };
  readonly listeners: Set<() => void>;
}

export class AntigravityAdapter implements AgentAdapter {
  public readonly id = 'antigravity' as const;
  private readonly options: AntigravityAdapterOptions;
  private readonly supervisor: ProcessSupervisor;
  private readonly sessions = new Map<string, AntigravitySessionRecord>();
  private readonly executions = new Map<string, AntigravityExecutionRecord>();
  private quotaErrorNote: string | null = null;

  public constructor(options: AntigravityAdapterOptions = {}) {
    this.options = options;
    this.supervisor = options.supervisor ?? new ProcessSupervisor();
  }

  public async discover(): Promise<Result<DiscoveryResult, NexaError>> {
    const desc = getHostCliDescriptor('antigravity');
    if (!desc) {
      return err(createNexaError('E_INTERNAL', 'Missing antigravity CLI descriptor'));
    }
    const probed = await probeHostAgentCli(desc, {
      ...(this.options.env ? { env: this.options.env } : {}),
    });
    return ok(
      DiscoveryResult.parse({
        installed: probed.installed,
        executablePath: probed.executablePath,
        toolVersion: probed.version,
        authState: 'UNKNOWN',
      }),
    );
  }

  public validateConfig(settings: unknown): Result<ValidatedAdapterConfig, NexaError> {
    if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) {
      return err(
        createNexaError('E_VALIDATION', 'Antigravity settings must be a plain JSON object', {
          retriable: false,
          details: { adapterId: 'antigravity' },
        }),
      );
    }
    const rec = settings as Record<string, unknown>;
    if (rec['dangerouslySkipPermissions'] === true) {
      return err(
        createNexaError(
          'E_PERMISSION_DENIED',
          'AntigravityAdapter forbids automatic --dangerously-skip-permissions',
          { retriable: false },
        ),
      );
    }
    if (
      rec['effort'] !== undefined &&
      (typeof rec['effort'] !== 'string' || !VALID_EFFORTS.has(rec['effort'] as AntigravityEffort))
    ) {
      return err(
        createNexaError(
          'E_VALIDATION',
          'settings.effort must be one of: low, medium, high, xhigh, max',
          { retriable: false },
        ),
      );
    }
    if (
      rec['mode'] !== undefined &&
      (typeof rec['mode'] !== 'string' || !VALID_MODES.has(rec['mode'] as AntigravityMode))
    ) {
      return err(
        createNexaError('E_VALIDATION', 'settings.mode must be one of: plan, accept-edits, auto', {
          retriable: false,
        }),
      );
    }

    return ok(
      ValidatedAdapterConfigSchema.parse({
        adapterId: 'antigravity',
        normalizedSettings: { ...rec },
        warnings: [],
      }),
    );
  }

  public async startSession(req: StartSessionRequest): Promise<Result<SessionHandle, NexaError>> {
    const cfgRes = this.validateConfig(req.agent.settings);
    if (!cfgRes.ok) return cfgRes;

    const rootCheck = resolveInside(req.worktreePath, '.', { mustExist: true, allowRoot: true });
    if (!rootCheck.ok) return rootCheck;

    const disc = await this.discover();
    if (!disc.ok) return disc;
    if (!disc.value.installed) {
      return err(
        createNexaError(
          'E_ADAPTER_UNAVAILABLE',
          'Google Antigravity CLI (agy.exe / agy) is not installed on PATH',
          { retriable: true, details: { adapterId: 'antigravity' } },
        ),
      );
    }

    const sessionId = newId('sess');
    const handle = SessionHandle.parse({
      sessionId,
      adapterId: 'antigravity',
      nativeSessionId: null,
      startedAt: nowIso(),
    });

    const rawEffort = req.agent.settings['effort'];
    const effort: AntigravityEffort | null =
      typeof rawEffort === 'string' && VALID_EFFORTS.has(rawEffort as AntigravityEffort)
        ? (rawEffort as AntigravityEffort)
        : null;
    const rawMode = req.agent.settings['mode'];
    const modeOverride =
      typeof rawMode === 'string' && VALID_MODES.has(rawMode as AntigravityMode)
        ? (rawMode as AntigravityMode)
        : undefined;
    const sandbox = req.agent.settings['sandbox'] !== false;

    this.sessions.set(sessionId, {
      handle,
      request: req,
      effort,
      ...(modeOverride ? { modeOverride } : {}),
      sandbox,
    });
    return ok(handle);
  }

  public async executeTask(
    session: SessionHandle,
    req: ExecuteTaskRequest,
  ): Promise<Result<ExecutionHandle, NexaError>> {
    const sess = this.sessions.get(session.sessionId);
    if (!sess) {
      return err(
        createNexaError('E_NOT_FOUND', `Unknown Antigravity session '${session.sessionId}'`),
      );
    }

    const executionId = `exec_${newId('att')}`;
    const baseArtDir =
      this.options.artifactBaseDir ?? path.join(os.tmpdir(), 'nexaforge-antigravity-artifacts');
    const artifactDir = path.join(baseArtDir, session.sessionId, executionId);
    fs.mkdirSync(artifactDir, { recursive: true });

    const args = buildAntigravityPrintArgs({
      grantedPermissions: sess.request.grantedPermissions,
      ...(sess.modeOverride ? { modeOverride: sess.modeOverride } : {}),
      effort: sess.effort,
      model: sess.request.agent.model,
      outputSchemaPath: req.outputSchemaPath,
      sandbox: sess.sandbox,
    });

    const chunks: OutputChunk[] = [];
    const streamEvents: string[] = [];
    const texts: string[] = [];
    const listeners = new Set<() => void>();
    const notify = (): void => {
      for (const fn of listeners) fn();
      listeners.clear();
    };

    const state = {
      nextSeq: 0,
      remainder: '',
      inputTokens: null as number | null,
      outputTokens: null as number | null,
      quotaError: null as string | null,
      done: false,
      supervisedResult: null as SupervisedExecutionResult | null,
      artifactsCache: null as readonly ArtifactRef[] | null,
    };

    const consumeLines = (raw: string, flush = false): void => {
      state.remainder += raw;
      const lines = state.remainder.split(/\r?\n/);
      state.remainder = flush ? '' : (lines.pop() ?? '');
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parsed = parseAntigravityStreamLine(trimmed);
        if (parsed) {
          streamEvents.push(trimmed);
          chunks.push(createOutputChunk(state.nextSeq, 'event', trimmed));
          state.nextSeq += 1;
          if (parsed.text) texts.push(parsed.text);
          if (parsed.inputTokens !== null) state.inputTokens = parsed.inputTokens;
          if (parsed.outputTokens !== null) state.outputTokens = parsed.outputTokens;
          if (parsed.isQuotaError && parsed.errorMessage) {
            state.quotaError = parsed.errorMessage;
            this.quotaErrorNote = parsed.errorMessage;
          }
        }
      }
    };

    const binaryName = process.platform === 'win32' ? 'agy.exe' : 'agy';
    // Probe whether `agy.cmd` shim is provided instead of `agy.exe` (e.g., in fake-CLI test shims)
    const disc = await this.discover();
    const resolvedBinPath = disc.ok ? disc.value.executablePath : null;
    const effectiveBinary =
      resolvedBinPath && resolvedBinPath.toLowerCase().endsWith('.cmd')
        ? 'agy.cmd'
        : binaryName;

    const started = await this.supervisor.start({
      binary: effectiveBinary,
      args,
      workspaceRoot: sess.request.worktreePath,
      cwd: '.',
      stdinPrompt: req.prompt,
      additionalAllowedEnvKeys: [
        ...sess.request.envAllowlist,
        'GEMINI_API_KEY',
        'GOOGLE_API_KEY',
        'AGY_ACCOUNT',
      ],
      ...(this.options.env ? { baseEnv: this.options.env } : {}),
      allowedBinaries: ['agy', 'agy.exe', 'agy.cmd'],
      allowCmdFallback: true,
      timeoutMs: sess.request.timeoutMs,
      ...(this.options.allowElevated !== undefined
        ? { allowElevated: this.options.allowElevated }
        : {}),
      taskId: sess.request.taskId,
      onChunk: (sc) => {
        chunks.push(createOutputChunk(state.nextSeq, sc.stream, sc.data, sc.at));
        state.nextSeq += 1;
        if (sc.stream === 'stdout') {
          consumeLines(sc.data, false);
        } else if (AGY_QUOTA_RE.test(sc.data)) {
          state.quotaError = sc.data.trim();
          this.quotaErrorNote = sc.data.trim();
        }
        notify();
      },
    });

    if (!started.ok) return started;

    const handle = ExecutionHandle.parse({
      executionId,
      sessionId: session.sessionId,
      pid: started.value.pid,
      pidStartedAt: started.value.pidStartedAt,
    });

    const finalizedCompletion = started.value.completion.then((res) => {
      if (state.remainder.trim().length > 0) {
        consumeLines('\n', true);
      }
      state.supervisedResult = res;
      state.done = true;
      notify();
      return res;
    });

    const rec: AntigravityExecutionRecord = {
      handle,
      artifactDir,
      activeHandle: started.value,
      finalizedCompletion,
      chunks,
      streamEvents,
      texts,
      state,
      listeners,
    };
    this.executions.set(executionId, rec);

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
    opts: { graceful: boolean; graceMs: number },
  ): Promise<Result<CancelResult, NexaError>> {
    const rec = this.executions.get(exec.executionId);
    if (!rec) {
      return err(
        createNexaError('E_NOT_FOUND', `Unknown Antigravity execution '${exec.executionId}'`),
      );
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
    const killRes = await rec.activeHandle.cancel(opts.graceMs);
    await rec.activeHandle.completion;
    return ok(
      CancelResult.parse({
        terminated: killRes.terminated,
        killedPids: [...killRes.killedPids],
        method: killRes.method,
      }),
    );
  }

  public async collectArtifacts(
    exec: ExecutionHandle,
  ): Promise<Result<readonly ArtifactRef[], NexaError>> {
    const rec = this.executions.get(exec.executionId);
    if (!rec) {
      return err(
        createNexaError('E_NOT_FOUND', `Unknown Antigravity execution '${exec.executionId}'`),
      );
    }
    const sup = await rec.finalizedCompletion;
    if (rec.state.artifactsCache !== null) {
      return ok(rec.state.artifactsCache);
    }

    const artifacts: ArtifactRef[] = [];
    const stdoutArt = writeTextArtifact({
      artifactRootDir: rec.artifactDir,
      relativeFileName: 'stdout.log',
      content: sup.stdout,
      kind: 'STDOUT',
    });
    if (!stdoutArt.ok) return stdoutArt;
    artifacts.push(stdoutArt.value);

    if (sup.stderr.length > 0) {
      const stderrArt = writeTextArtifact({
        artifactRootDir: rec.artifactDir,
        relativeFileName: 'stderr.log',
        content: sup.stderr,
        kind: 'STDERR',
      });
      if (!stderrArt.ok) return stderrArt;
      artifacts.push(stderrArt.value);
    }

    if (rec.streamEvents.length > 0) {
      const evArt = writeTextArtifact({
        artifactRootDir: rec.artifactDir,
        relativeFileName: 'stream-events.jsonl',
        content: `${rec.streamEvents.join('\n')}\n`,
        kind: 'EVENT_STREAM',
      });
      if (!evArt.ok) return evArt;
      artifacts.push(evArt.value);
    }

    const lastText = rec.texts.length > 0 ? rec.texts[rec.texts.length - 1] : null;
    if (lastText && lastText.trim().length > 0) {
      const finalArt = writeTextArtifact({
        artifactRootDir: rec.artifactDir,
        relativeFileName: 'final-message.txt',
        content: lastText,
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
      adapterId: 'antigravity',
      adapterVersion: '0.1.0',
      toolVersion,
      networkEgress: 'PROVIDER_API',
      capabilities: {
        nonInteractiveExecution: {
          status: 'SUPPORTED',
          note: 'agy -p --output-format stream-json (plus agy acp --stdio --process-per-session RPC mode)',
        },
        streamingOutput: { status: 'SUPPORTED', note: '--output-format stream-json NDJSON' },
        structuredEvents: {
          status: 'SUPPORTED',
          note: 'NDJSON stream-json frames; ACP stdio server also available via agy acp',
        },
        cancellation: { status: 'SUPPORTED', note: 'ProcessSupervisor tree termination' },
        sessionResume: { status: 'SUPPORTED', note: '--conversation <id> / -c flags' },
        modelSelection: { status: 'SUPPORTED', note: '--model and --effort (low..max)' },
        workingDirectory: { status: 'PARTIAL', note: 'Process cwd + --add-dir confinement' },
        nativeSandbox: { status: 'PARTIAL', note: '--sandbox terminal restrictions' },
        nativeWorktree: { status: 'UNSUPPORTED', note: 'Managed by @nexaforge/workspace' },
        toolPermissionControl: {
          status: 'SUPPORTED',
          note: '--mode plan | accept-edits | auto mapped from grantedPermissions',
        },
        structuredFinalOutput: { status: 'SUPPORTED', note: '--json-schema <file>' },
        usageReporting: {
          status: 'PARTIAL',
          note: 'MEASURED if stream-json emits token usage, else UNKNOWN',
        },
        costReporting: {
          status: 'UNSUPPORTED',
          note: 'Subscription CLI does not emit per-turn USD billing',
        },
        artifactCollection: {
          status: 'SUPPORTED',
          note: 'SHA-256 STDOUT, STDERR, EVENT_STREAM, FINAL_MESSAGE',
        },
        healthCheck: { status: 'SUPPORTED', note: 'agy --version binary probe' },
        quotaReporting: { status: 'PARTIAL', note: 'agy usage CLI + stream quota error detection' },
      },
    });
  }

  public async getUsage(exec: ExecutionHandle): Promise<Result<UsageRecord, NexaError>> {
    const rec = this.executions.get(exec.executionId);
    if (!rec) {
      return err(
        createNexaError('E_NOT_FOUND', `Unknown Antigravity execution '${exec.executionId}'`),
      );
    }
    const sup = await rec.finalizedCompletion;
    if (rec.state.inputTokens !== null || rec.state.outputTokens !== null) {
      return ok(
        UsageRecord.parse({
          inputTokens: rec.state.inputTokens,
          outputTokens: rec.state.outputTokens,
          costUsd: null,
          wallMs: sup.durationMs,
          provenance: 'MEASURED',
          source: 'ADAPTER_REPORTED',
        }),
      );
    }
    return ok(unknownUsage(sup.durationMs));
  }

  public async getHealthStatus(): Promise<HealthStatus> {
    const disc = await this.discover();
    if (!disc.ok || !disc.value.installed) {
      return HealthStatus.parse({
        status: 'UNAVAILABLE',
        reasons: ['Google Antigravity CLI (agy) not found on PATH'],
        quota: { state: 'UNKNOWN', resetsAt: null },
        checkedAt: nowIso(),
      });
    }
    if (this.quotaErrorNote !== null) {
      return HealthStatus.parse({
        status: 'DEGRADED',
        reasons: [`Quota/capacity exhausted: ${this.quotaErrorNote}`],
        quota: { state: 'EXHAUSTED', resetsAt: null },
        checkedAt: nowIso(),
      });
    }
    return HealthStatus.parse({
      status: 'HEALTHY',
      reasons: [
        disc.value.toolVersion ? `Detected agy ${disc.value.toolVersion}` : 'agy executable verified',
      ],
      quota: { state: 'UNKNOWN', resetsAt: null },
      checkedAt: nowIso(),
    });
  }
}

export function createAntigravityAdapter(
  options: AntigravityAdapterOptions = {},
): AntigravityAdapter {
  return new AntigravityAdapter(options);
}
