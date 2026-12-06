/**
 * Apache-2.0 — Google Gemini CLI Adapter (@nexaforge/adapter-gemini)
 * Grounded in `docs/research/TECHNOLOGY_RESEARCH.md` §3.4 (`gemini -p --output-format stream-json --approval-mode auto_edit`, NEVER deprecated `-y`).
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
  Unsupported,
  writeTextArtifact,
} from '@nexaforge/sdk';
import { resolveInside } from '@nexaforge/security';

export type GeminiApprovalMode = 'plan' | 'auto_edit' | 'default';

const VALID_APPROVAL_MODES = new Set<GeminiApprovalMode>(['plan', 'auto_edit', 'default']);

export interface GeminiAdapterOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly supervisor?: ProcessSupervisor;
  readonly artifactBaseDir?: string;
  readonly allowElevated?: boolean;
}

export interface BuildGeminiArgsInput {
  readonly grantedPermissions: readonly Permission[];
  readonly approvalModeOverride?: GeminiApprovalMode;
  readonly model: string | null;
  readonly sandbox: boolean;
}

/**
 * Builds canonical Gemini CLI arguments using `--approval-mode` and NEVER deprecated `-y` / `--yolo`
 * (`TECHNOLOGY_RESEARCH.md` §3.4: passing both `-y` and `--approval-mode` causes a hard CLI error).
 */
export function buildGeminiArgs(input: BuildGeminiArgsInput): readonly string[] {
  const approvalMode: GeminiApprovalMode =
    input.approvalModeOverride ??
    (input.grantedPermissions.includes('fs:write') ? 'auto_edit' : 'plan');

  const args: string[] = [
    '-p',
    '',
    '--output-format',
    'stream-json',
    '--approval-mode',
    approvalMode,
  ];
  if (input.sandbox) {
    args.push('-s');
  }
  if (input.model !== null && input.model.trim().length > 0) {
    args.push('-m', input.model.trim());
  }
  return args;
}

export interface ParsedGeminiStreamFrame {
  readonly type: string;
  readonly text: string | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
}

export function parseGeminiStreamLine(line: string): ParsedGeminiStreamFrame | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const type = typeof obj['type'] === 'string' ? obj['type'] : 'event';
    const text =
      typeof obj['content'] === 'string'
        ? obj['content']
        : typeof obj['text'] === 'string'
          ? obj['text']
          : typeof obj['response'] === 'string'
            ? obj['response']
            : null;

    let inputTokens: number | null = null;
    let outputTokens: number | null = null;
    const statsObj =
      typeof obj['stats'] === 'object' && obj['stats'] !== null
        ? (obj['stats'] as Record<string, unknown>)
        : typeof obj['usage'] === 'object' && obj['usage'] !== null
          ? (obj['usage'] as Record<string, unknown>)
          : null;

    if (statsObj) {
      if (typeof statsObj['input_tokens'] === 'number' && statsObj['input_tokens'] >= 0) {
        inputTokens = Math.floor(statsObj['input_tokens']);
      }
      if (typeof statsObj['output_tokens'] === 'number' && statsObj['output_tokens'] >= 0) {
        outputTokens = Math.floor(statsObj['output_tokens']);
      }
    }

    return { type, text, inputTokens, outputTokens };
  } catch {
    return null;
  }
}

interface GeminiSessionRecord {
  readonly handle: SessionHandle;
  readonly request: StartSessionRequest;
  readonly approvalModeOverride?: GeminiApprovalMode;
  readonly sandbox: boolean;
}

interface GeminiExecutionRecord {
  readonly handle: ExecutionHandle;
  readonly artifactDir: string;
  readonly activeHandle: ActiveExecutionHandle;
  readonly chunks: OutputChunk[];
  readonly streamEvents: string[];
  readonly texts: string[];
  readonly state: {
    nextSeq: number;
    remainder: string;
    inputTokens: number | null;
    outputTokens: number | null;
    done: boolean;
    supervisedResult: SupervisedExecutionResult | null;
    artifactsCache: readonly ArtifactRef[] | null;
  };
  readonly listeners: Set<() => void>;
}

export class GeminiAdapter implements AgentAdapter {
  public readonly id = 'gemini' as const;
  private readonly options: GeminiAdapterOptions;
  private readonly supervisor: ProcessSupervisor;
  private readonly sessions = new Map<string, GeminiSessionRecord>();
  private readonly executions = new Map<string, GeminiExecutionRecord>();

  public constructor(options: GeminiAdapterOptions = {}) {
    this.options = options;
    this.supervisor = options.supervisor ?? new ProcessSupervisor();
  }

  public async discover(): Promise<Result<DiscoveryResult, NexaError>> {
    const desc = getHostCliDescriptor('gemini');
    if (!desc) return err(createNexaError('E_INTERNAL', 'Missing gemini CLI descriptor'));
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
        createNexaError('E_VALIDATION', 'Gemini adapter settings must be a plain JSON object', {
          retriable: false,
          details: { adapterId: 'gemini' },
        }),
      );
    }
    const rec = settings as Record<string, unknown>;
    if (rec['yolo'] !== undefined || rec['-y'] !== undefined) {
      return err(
        createNexaError(
          'E_VALIDATION',
          'Deprecated -y / --yolo flag is forbidden in GeminiAdapter; use approvalMode (plan | auto_edit | default)',
          { retriable: false },
        ),
      );
    }
    if (
      rec['approvalMode'] !== undefined &&
      (typeof rec['approvalMode'] !== 'string' ||
        !VALID_APPROVAL_MODES.has(rec['approvalMode'] as GeminiApprovalMode))
    ) {
      return err(
        createNexaError(
          'E_VALIDATION',
          'settings.approvalMode must be plan, auto_edit, or default',
          { retriable: false },
        ),
      );
    }
    return ok(
      ValidatedAdapterConfigSchema.parse({
        adapterId: 'gemini',
        normalizedSettings: { ...rec },
        warnings: [],
      }),
    );
  }

  public async startSession(req: StartSessionRequest): Promise<Result<SessionHandle, NexaError>> {
    const cfg = this.validateConfig(req.agent.settings);
    if (!cfg.ok) return cfg;

    const rootCheck = resolveInside(req.worktreePath, '.', { mustExist: true, allowRoot: true });
    if (!rootCheck.ok) return rootCheck;

    const disc = await this.discover();
    if (!disc.ok) return disc;
    if (!disc.value.installed) {
      return err(
        createNexaError(
          'E_ADAPTER_UNAVAILABLE',
          'Google Gemini CLI (gemini) is not installed on PATH',
          { retriable: true, details: { adapterId: 'gemini' } },
        ),
      );
    }

    const sessionId = newId('sess');
    const handle = SessionHandle.parse({
      sessionId,
      adapterId: 'gemini',
      nativeSessionId: null,
      startedAt: nowIso(),
    });
    const rawApproval = req.agent.settings['approvalMode'];
    const approvalModeOverride =
      typeof rawApproval === 'string' && VALID_APPROVAL_MODES.has(rawApproval as GeminiApprovalMode)
        ? (rawApproval as GeminiApprovalMode)
        : undefined;

    this.sessions.set(sessionId, {
      handle,
      request: req,
      ...(approvalModeOverride ? { approvalModeOverride } : {}),
      sandbox: req.agent.settings['sandbox'] === true,
    });
    return ok(handle);
  }

  public async executeTask(
    session: SessionHandle,
    req: ExecuteTaskRequest,
  ): Promise<Result<ExecutionHandle, NexaError>> {
    const sess = this.sessions.get(session.sessionId);
    if (!sess) {
      return err(createNexaError('E_NOT_FOUND', `Unknown Gemini session '${session.sessionId}'`));
    }
    if (req.outputSchemaPath !== null) {
      return Unsupported('structuredFinalOutput', 'gemini');
    }

    const executionId = `exec_${newId('att')}`;
    const baseArtDir =
      this.options.artifactBaseDir ?? path.join(os.tmpdir(), 'nexaforge-gemini-artifacts');
    const artifactDir = path.join(baseArtDir, session.sessionId, executionId);
    fs.mkdirSync(artifactDir, { recursive: true });

    const args = buildGeminiArgs({
      grantedPermissions: sess.request.grantedPermissions,
      ...(sess.approvalModeOverride ? { approvalModeOverride: sess.approvalModeOverride } : {}),
      model: sess.request.agent.model,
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
        const parsed = parseGeminiStreamLine(trimmed);
        if (parsed) {
          streamEvents.push(trimmed);
          chunks.push(createOutputChunk(state.nextSeq, 'event', trimmed));
          state.nextSeq += 1;
          if (parsed.text) texts.push(parsed.text);
          if (parsed.inputTokens !== null) state.inputTokens = parsed.inputTokens;
          if (parsed.outputTokens !== null) state.outputTokens = parsed.outputTokens;
        }
      }
    };

    const binaryName = process.platform === 'win32' ? 'gemini.cmd' : 'gemini';
    const started = await this.supervisor.start({
      binary: binaryName,
      args,
      workspaceRoot: sess.request.worktreePath,
      cwd: '.',
      stdinPrompt: req.prompt,
      additionalAllowedEnvKeys: [...sess.request.envAllowlist, 'GEMINI_API_KEY', 'GOOGLE_API_KEY'],
      ...(this.options.env ? { baseEnv: this.options.env } : {}),
      allowedBinaries: ['gemini', 'gemini.cmd', 'gemini.exe'],
      allowCmdFallback: true,
      timeoutMs: sess.request.timeoutMs,
      ...(this.options.allowElevated !== undefined
        ? { allowElevated: this.options.allowElevated }
        : {}),
      taskId: sess.request.taskId,
      onChunk: (sc) => {
        chunks.push(createOutputChunk(state.nextSeq, sc.stream, sc.data, sc.at));
        state.nextSeq += 1;
        if (sc.stream === 'stdout') consumeLines(sc.data, false);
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

    this.executions.set(executionId, {
      handle,
      artifactDir,
      activeHandle: started.value,
      chunks,
      streamEvents,
      texts,
      state,
      listeners,
    });

    void started.value.completion.then((res) => {
      if (state.remainder.trim().length > 0) consumeLines('\n', true);
      state.supervisedResult = res;
      state.done = true;
      notify();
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
    opts: { graceful: boolean; graceMs: number },
  ): Promise<Result<CancelResult, NexaError>> {
    const rec = this.executions.get(exec.executionId);
    if (!rec) {
      return err(createNexaError('E_NOT_FOUND', `Unknown Gemini execution '${exec.executionId}'`));
    }
    if (rec.state.done) {
      return ok(
        CancelResult.parse({ terminated: true, killedPids: [], method: 'ALREADY_EXITED' }),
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
      return err(createNexaError('E_NOT_FOUND', `Unknown Gemini execution '${exec.executionId}'`));
    }
    const sup = await rec.activeHandle.completion;
    if (rec.state.artifactsCache !== null) return ok(rec.state.artifactsCache);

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
      adapterId: 'gemini',
      adapterVersion: '0.1.0',
      toolVersion,
      networkEgress: 'PROVIDER_API',
      capabilities: {
        nonInteractiveExecution: {
          status: 'SUPPORTED',
          note: 'gemini -p --output-format stream-json --approval-mode auto_edit|plan',
        },
        streamingOutput: { status: 'SUPPORTED', note: 'stream-json NDJSON output' },
        structuredEvents: { status: 'SUPPORTED', note: 'stream-json event stream' },
        cancellation: { status: 'SUPPORTED', note: 'ProcessSupervisor tree termination' },
        sessionResume: { status: 'PARTIAL', note: 'Interactive checkpointing only' },
        modelSelection: { status: 'SUPPORTED', note: '-m / --model flag' },
        workingDirectory: { status: 'SUPPORTED', note: 'Process cwd + --include-directories' },
        nativeSandbox: { status: 'PARTIAL', note: '-s / --sandbox when container/seatbelt present' },
        nativeWorktree: { status: 'UNSUPPORTED', note: 'Managed by @nexaforge/workspace' },
        toolPermissionControl: {
          status: 'SUPPORTED',
          note: '--approval-mode plan | auto_edit (deprecated -y forbidden)',
        },
        structuredFinalOutput: {
          status: 'UNSUPPORTED',
          note: 'Base Gemini CLI has no --json-schema flag; validated post-run',
        },
        usageReporting: {
          status: 'PARTIAL',
          note: 'MEASURED when stats JSON emitted, else UNKNOWN',
        },
        costReporting: { status: 'UNSUPPORTED', note: 'Gemini CLI does not emit USD billing' },
        artifactCollection: { status: 'SUPPORTED', note: 'SHA-256 artifacts collected' },
        healthCheck: { status: 'SUPPORTED', note: 'gemini --version binary probe' },
        quotaReporting: { status: 'UNSUPPORTED', note: 'No CLI quota endpoint' },
      },
    });
  }

  public async getUsage(exec: ExecutionHandle): Promise<Result<UsageRecord, NexaError>> {
    const rec = this.executions.get(exec.executionId);
    if (!rec) {
      return err(createNexaError('E_NOT_FOUND', `Unknown Gemini execution '${exec.executionId}'`));
    }
    const sup = await rec.activeHandle.completion;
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
        reasons: ['Google Gemini CLI (gemini) not found on PATH'],
        quota: { state: 'UNKNOWN', resetsAt: null },
        checkedAt: nowIso(),
      });
    }
    return HealthStatus.parse({
      status: 'HEALTHY',
      reasons: [
        disc.value.toolVersion ? `Detected ${disc.value.toolVersion}` : 'gemini executable verified',
      ],
      quota: { state: 'UNKNOWN', resetsAt: null },
      checkedAt: nowIso(),
    });
  }
}

export function createGeminiAdapter(options: GeminiAdapterOptions = {}): GeminiAdapter {
  return new GeminiAdapter(options);
}
