/**
 * Apache-2.0 — Cursor Agent CLI Adapter (@nexaforge/adapter-cursor)
 * Grounded in `docs/research/TECHNOLOGY_RESEARCH.md` §3.6 (`cursor-agent -p --output-format stream-json`).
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
  type UsageRecord,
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
  unsupportedCapability,
  writeTextArtifact,
} from '@nexaforge/sdk';
import { resolveInside } from '@nexaforge/security';

export interface CursorAdapterOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly supervisor?: ProcessSupervisor;
  readonly artifactBaseDir?: string;
  readonly allowElevated?: boolean;
}

export interface BuildCursorAgentArgsInput {
  readonly grantedPermissions: readonly Permission[];
  readonly model: string | null;
  readonly resumeChatId?: string | null;
}

export function buildCursorAgentArgs(input: BuildCursorAgentArgsInput): readonly string[] {
  const args: string[] = ['-p', '--output-format', 'stream-json', '--stream-partial-output'];
  if (input.grantedPermissions.includes('fs:write')) {
    args.push('--force');
  }
  if (input.model !== null && input.model.trim().length > 0) {
    args.push('--model', input.model.trim());
  }
  if (input.resumeChatId && input.resumeChatId.trim().length > 0) {
    args.push('--resume', input.resumeChatId.trim());
  }
  return args;
}

export interface ParsedCursorStreamFrame {
  readonly type: string;
  readonly text: string | null;
}

export function parseCursorStreamLine(line: string): ParsedCursorStreamFrame | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const type = typeof obj['type'] === 'string' ? obj['type'] : 'event';
    const text =
      typeof obj['text'] === 'string'
        ? obj['text']
        : typeof obj['result'] === 'string'
          ? obj['result']
          : null;
    return { type, text };
  } catch {
    return null;
  }
}

interface CursorSessionRecord {
  readonly handle: SessionHandle;
  readonly request: StartSessionRequest;
}

interface CursorExecutionRecord {
  readonly handle: ExecutionHandle;
  readonly artifactDir: string;
  readonly activeHandle: ActiveExecutionHandle;
  readonly chunks: OutputChunk[];
  readonly streamEvents: string[];
  readonly texts: string[];
  readonly state: {
    nextSeq: number;
    remainder: string;
    done: boolean;
    supervisedResult: SupervisedExecutionResult | null;
    artifactsCache: readonly ArtifactRef[] | null;
  };
  readonly listeners: Set<() => void>;
}

export class CursorAdapter implements AgentAdapter {
  public readonly id = 'cursor' as const;
  private readonly options: CursorAdapterOptions;
  private readonly supervisor: ProcessSupervisor;
  private readonly sessions = new Map<string, CursorSessionRecord>();
  private readonly executions = new Map<string, CursorExecutionRecord>();

  public constructor(options: CursorAdapterOptions = {}) {
    this.options = options;
    this.supervisor = options.supervisor ?? new ProcessSupervisor();
  }

  public requireReadOnlyCliSandbox(): never {
    return unsupportedCapability('nativeSandbox', 'cursor');
  }

  public async discover(): Promise<Result<DiscoveryResult, NexaError>> {
    const desc = getHostCliDescriptor('cursor');
    if (!desc) return err(createNexaError('E_INTERNAL', 'Missing cursor CLI descriptor'));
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
        createNexaError('E_VALIDATION', 'Cursor adapter settings must be a plain JSON object', {
          retriable: false,
          details: { adapterId: 'cursor' },
        }),
      );
    }
    const rec = settings as Record<string, unknown>;
    if (rec['resumeChatId'] !== undefined && typeof rec['resumeChatId'] !== 'string') {
      return err(
        createNexaError('E_VALIDATION', 'settings.resumeChatId must be a string', {
          retriable: false,
        }),
      );
    }
    return ok(
      ValidatedAdapterConfigSchema.parse({
        adapterId: 'cursor',
        normalizedSettings: { ...rec },
        warnings: [
          'Cursor Agent CLI lacks a native read-only sandbox flag; NexaForge enforces file-scope confinement post-run at Gate 2.',
        ],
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
          'Cursor Agent CLI (cursor-agent) is not installed on PATH',
          { retriable: true, details: { adapterId: 'cursor' } },
        ),
      );
    }

    const sessionId = newId('sess');
    const handle = SessionHandle.parse({
      sessionId,
      adapterId: 'cursor',
      nativeSessionId:
        typeof req.agent.settings['resumeChatId'] === 'string'
          ? req.agent.settings['resumeChatId']
          : null,
      startedAt: nowIso(),
    });
    this.sessions.set(sessionId, { handle, request: req });
    return ok(handle);
  }

  public async executeTask(
    session: SessionHandle,
    req: ExecuteTaskRequest,
  ): Promise<Result<ExecutionHandle, NexaError>> {
    const sess = this.sessions.get(session.sessionId);
    if (!sess) {
      return err(createNexaError('E_NOT_FOUND', `Unknown Cursor session '${session.sessionId}'`));
    }
    if (req.outputSchemaPath !== null) {
      return Unsupported('structuredFinalOutput', 'cursor');
    }

    const executionId = `exec_${newId('att')}`;
    const baseArtDir =
      this.options.artifactBaseDir ?? path.join(os.tmpdir(), 'nexaforge-cursor-artifacts');
    const artifactDir = path.join(baseArtDir, session.sessionId, executionId);
    fs.mkdirSync(artifactDir, { recursive: true });

    const args = buildCursorAgentArgs({
      grantedPermissions: sess.request.grantedPermissions,
      model: sess.request.agent.model,
      resumeChatId: sess.handle.nativeSessionId,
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
        const parsed = parseCursorStreamLine(trimmed);
        if (parsed) {
          streamEvents.push(trimmed);
          chunks.push(createOutputChunk(state.nextSeq, 'event', trimmed));
          state.nextSeq += 1;
          if (parsed.text) texts.push(parsed.text);
        }
      }
    };

    const binaryName = process.platform === 'win32' ? 'cursor-agent.cmd' : 'cursor-agent';
    const started = await this.supervisor.start({
      binary: binaryName,
      args,
      workspaceRoot: sess.request.worktreePath,
      cwd: '.',
      stdinPrompt: req.prompt,
      additionalAllowedEnvKeys: [...sess.request.envAllowlist, 'CURSOR_API_KEY'],
      ...(this.options.env ? { baseEnv: this.options.env } : {}),
      allowedBinaries: ['cursor-agent', 'cursor-agent.cmd', 'cursor-agent.exe', 'cursor', 'cursor.cmd', 'cursor.exe'],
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
      return err(createNexaError('E_NOT_FOUND', `Unknown Cursor execution '${exec.executionId}'`));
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
      return err(createNexaError('E_NOT_FOUND', `Unknown Cursor execution '${exec.executionId}'`));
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

    const joined = rec.texts.join('').trim();
    if (joined.length > 0) {
      const finalArt = writeTextArtifact({
        artifactRootDir: rec.artifactDir,
        relativeFileName: 'final-message.txt',
        content: joined,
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
      adapterId: 'cursor',
      adapterVersion: '0.1.0',
      toolVersion,
      networkEgress: 'PROVIDER_API',
      capabilities: {
        nonInteractiveExecution: {
          status: 'SUPPORTED',
          note: 'cursor-agent -p --output-format stream-json',
        },
        streamingOutput: { status: 'SUPPORTED', note: '--stream-partial-output NDJSON' },
        structuredEvents: { status: 'SUPPORTED', note: 'stream-json event stream' },
        cancellation: { status: 'SUPPORTED', note: 'ProcessSupervisor tree termination' },
        sessionResume: { status: 'SUPPORTED', note: '--resume <chatId>' },
        modelSelection: { status: 'SUPPORTED', note: '--model <model>' },
        workingDirectory: { status: 'SUPPORTED', note: 'Process cwd bound to task worktree' },
        nativeSandbox: { status: 'UNSUPPORTED', note: 'No granular read-only sandbox CLI flag' },
        nativeWorktree: { status: 'UNSUPPORTED', note: 'Managed by @nexaforge/workspace' },
        toolPermissionControl: {
          status: 'PARTIAL',
          note: '--force omitted unless fs:write granted; enforced at Gate 2',
        },
        structuredFinalOutput: { status: 'UNSUPPORTED', note: 'No CLI --json-schema flag' },
        usageReporting: {
          status: 'UNSUPPORTED',
          note: 'Subscription CLI omits exact token usage; reported honestly as UNKNOWN',
        },
        costReporting: { status: 'UNSUPPORTED', note: 'No per-turn USD billing output' },
        artifactCollection: { status: 'SUPPORTED', note: 'SHA-256 artifacts collected' },
        healthCheck: { status: 'SUPPORTED', note: 'cursor-agent --version binary probe' },
        quotaReporting: { status: 'UNSUPPORTED', note: 'No CLI quota endpoint' },
      },
    });
  }

  public async getUsage(exec: ExecutionHandle): Promise<Result<UsageRecord, NexaError>> {
    const rec = this.executions.get(exec.executionId);
    if (!rec) {
      return err(createNexaError('E_NOT_FOUND', `Unknown Cursor execution '${exec.executionId}'`));
    }
    const sup = await rec.activeHandle.completion;
    return ok(unknownUsage(sup.durationMs));
  }

  public async getHealthStatus(): Promise<HealthStatus> {
    const disc = await this.discover();
    if (!disc.ok || !disc.value.installed) {
      return HealthStatus.parse({
        status: 'UNAVAILABLE',
        reasons: ['Cursor Agent CLI (cursor-agent) not found on PATH'],
        quota: { state: 'UNKNOWN', resetsAt: null },
        checkedAt: nowIso(),
      });
    }
    return HealthStatus.parse({
      status: 'HEALTHY',
      reasons: [
        disc.value.toolVersion
          ? `Detected ${disc.value.toolVersion}`
          : 'cursor-agent executable verified',
      ],
      quota: { state: 'UNKNOWN', resetsAt: null },
      checkedAt: nowIso(),
    });
  }
}

export function createCursorAdapter(options: CursorAdapterOptions = {}): CursorAdapter {
  return new CursorAdapter(options);
}
