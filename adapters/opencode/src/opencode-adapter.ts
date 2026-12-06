/**
 * Apache-2.0 — OpenCode CLI Adapter (@nexaforge/adapter-opencode)
 * Grounded in `docs/research/TECHNOLOGY_RESEARCH.md` §3.5 (`opencode run --format json --quiet`).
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

export type OpenCodeAgentMode = 'plan' | 'build';

export interface OpenCodeAdapterOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly supervisor?: ProcessSupervisor;
  readonly artifactBaseDir?: string;
  readonly allowElevated?: boolean;
}

export interface BuildOpenCodeRunArgsInput {
  readonly grantedPermissions: readonly Permission[];
  readonly model: string | null;
  readonly sessionId?: string | null;
}

export function buildOpenCodeRunArgs(input: BuildOpenCodeRunArgsInput): readonly string[] {
  const agentMode: OpenCodeAgentMode = input.grantedPermissions.includes('fs:write')
    ? 'build'
    : 'plan';
  const args: string[] = ['run', '--format', 'json', '--quiet', '--agent', agentMode];
  if (input.model !== null && input.model.trim().length > 0) {
    args.push('--model', input.model.trim());
  }
  if (input.sessionId && input.sessionId.trim().length > 0) {
    args.push('--session', input.sessionId.trim());
  }
  return args;
}

export interface ParsedOpenCodeFrame {
  readonly type: string;
  readonly text: string | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly costUsd: number | null;
}

export function parseOpenCodeJsonLine(line: string): ParsedOpenCodeFrame | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const type = typeof obj['type'] === 'string' ? obj['type'] : 'event';
    const text =
      typeof obj['text'] === 'string'
        ? obj['text']
        : typeof obj['content'] === 'string'
          ? obj['content']
          : null;

    let inputTokens: number | null = null;
    let outputTokens: number | null = null;
    let costUsd: number | null = null;

    if (typeof obj['tokens'] === 'object' && obj['tokens'] !== null) {
      const tok = obj['tokens'] as Record<string, unknown>;
      if (typeof tok['input'] === 'number' && tok['input'] >= 0) {
        inputTokens = Math.floor(tok['input']);
      }
      if (typeof tok['output'] === 'number' && tok['output'] >= 0) {
        outputTokens = Math.floor(tok['output']);
      }
    }
    if (typeof obj['cost'] === 'number' && obj['cost'] >= 0) {
      costUsd = obj['cost'];
    }
    return { type, text, inputTokens, outputTokens, costUsd };
  } catch {
    return null;
  }
}

interface OpenCodeSessionRecord {
  readonly handle: SessionHandle;
  readonly request: StartSessionRequest;
}

interface OpenCodeExecutionRecord {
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
    costUsd: number | null;
    done: boolean;
    supervisedResult: SupervisedExecutionResult | null;
    artifactsCache: readonly ArtifactRef[] | null;
  };
  readonly listeners: Set<() => void>;
}

export class OpenCodeAdapter implements AgentAdapter {
  public readonly id = 'opencode' as const;
  private readonly options: OpenCodeAdapterOptions;
  private readonly supervisor: ProcessSupervisor;
  private readonly sessions = new Map<string, OpenCodeSessionRecord>();
  private readonly executions = new Map<string, OpenCodeExecutionRecord>();

  public constructor(options: OpenCodeAdapterOptions = {}) {
    this.options = options;
    this.supervisor = options.supervisor ?? new ProcessSupervisor();
  }

  public async discover(): Promise<Result<DiscoveryResult, NexaError>> {
    const desc = getHostCliDescriptor('opencode');
    if (!desc) return err(createNexaError('E_INTERNAL', 'Missing opencode CLI descriptor'));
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
        createNexaError('E_VALIDATION', 'OpenCode settings must be a plain JSON object', {
          retriable: false,
          details: { adapterId: 'opencode' },
        }),
      );
    }
    const rec = settings as Record<string, unknown>;
    if (rec['resumeSessionId'] !== undefined && typeof rec['resumeSessionId'] !== 'string') {
      return err(
        createNexaError('E_VALIDATION', 'settings.resumeSessionId must be a string', {
          retriable: false,
        }),
      );
    }
    return ok(
      ValidatedAdapterConfigSchema.parse({
        adapterId: 'opencode',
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
          'OpenCode CLI (opencode) is not installed on PATH',
          { retriable: true, details: { adapterId: 'opencode' } },
        ),
      );
    }

    const sessionId = newId('sess');
    const handle = SessionHandle.parse({
      sessionId,
      adapterId: 'opencode',
      nativeSessionId:
        typeof req.agent.settings['resumeSessionId'] === 'string'
          ? req.agent.settings['resumeSessionId']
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
      return err(createNexaError('E_NOT_FOUND', `Unknown OpenCode session '${session.sessionId}'`));
    }
    if (req.outputSchemaPath !== null) {
      return Unsupported('structuredFinalOutput', 'opencode');
    }

    const executionId = `exec_${newId('att')}`;
    const baseArtDir =
      this.options.artifactBaseDir ?? path.join(os.tmpdir(), 'nexaforge-opencode-artifacts');
    const artifactDir = path.join(baseArtDir, session.sessionId, executionId);
    fs.mkdirSync(artifactDir, { recursive: true });

    const args = buildOpenCodeRunArgs({
      grantedPermissions: sess.request.grantedPermissions,
      model: sess.request.agent.model,
      sessionId: sess.handle.nativeSessionId,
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
      costUsd: null as number | null,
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
        const parsed = parseOpenCodeJsonLine(trimmed);
        if (parsed) {
          streamEvents.push(trimmed);
          chunks.push(createOutputChunk(state.nextSeq, 'event', trimmed));
          state.nextSeq += 1;
          if (parsed.text) texts.push(parsed.text);
          if (parsed.inputTokens !== null) state.inputTokens = parsed.inputTokens;
          if (parsed.outputTokens !== null) state.outputTokens = parsed.outputTokens;
          if (parsed.costUsd !== null) state.costUsd = parsed.costUsd;
        }
      }
    };

    const binaryName = process.platform === 'win32' ? 'opencode.cmd' : 'opencode';
    const started = await this.supervisor.start({
      binary: binaryName,
      args,
      workspaceRoot: sess.request.worktreePath,
      cwd: '.',
      stdinPrompt: req.prompt,
      additionalAllowedEnvKeys: sess.request.envAllowlist,
      ...(this.options.env ? { baseEnv: this.options.env } : {}),
      allowedBinaries: ['opencode', 'opencode.cmd', 'opencode.exe'],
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
      return err(createNexaError('E_NOT_FOUND', `Unknown OpenCode execution '${exec.executionId}'`));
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
      return err(createNexaError('E_NOT_FOUND', `Unknown OpenCode execution '${exec.executionId}'`));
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

    const joinedText = rec.texts.join('').trim();
    if (joinedText.length > 0) {
      const finalArt = writeTextArtifact({
        artifactRootDir: rec.artifactDir,
        relativeFileName: 'final-message.txt',
        content: joinedText,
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
      adapterId: 'opencode',
      adapterVersion: '0.1.0',
      toolVersion,
      networkEgress: 'PROVIDER_API',
      capabilities: {
        nonInteractiveExecution: { status: 'SUPPORTED', note: 'opencode run --format json --quiet' },
        streamingOutput: { status: 'SUPPORTED', note: 'JSON line stream' },
        structuredEvents: { status: 'SUPPORTED', note: 'step_start / text / step_finish frames' },
        cancellation: { status: 'SUPPORTED', note: 'ProcessSupervisor tree termination' },
        sessionResume: { status: 'SUPPORTED', note: '--session <id>' },
        modelSelection: { status: 'SUPPORTED', note: '--model <provider/model>' },
        workingDirectory: { status: 'SUPPORTED', note: 'Process cwd bound to task worktree' },
        nativeSandbox: { status: 'UNSUPPORTED', note: 'No native OS sandbox CLI flag' },
        nativeWorktree: { status: 'UNSUPPORTED', note: 'Managed by @nexaforge/workspace' },
        toolPermissionControl: { status: 'PARTIAL', note: '--agent plan vs build' },
        structuredFinalOutput: { status: 'UNSUPPORTED', note: 'No CLI --json-schema flag' },
        usageReporting: { status: 'PARTIAL', note: 'MEASURED when provider emits step_finish tokens' },
        costReporting: { status: 'PARTIAL', note: 'MEASURED only when provider reports cost' },
        artifactCollection: { status: 'SUPPORTED', note: 'SHA-256 artifacts collected' },
        healthCheck: { status: 'SUPPORTED', note: 'opencode --version binary probe' },
        quotaReporting: { status: 'UNSUPPORTED', note: 'No CLI quota endpoint' },
      },
    });
  }

  public async getUsage(exec: ExecutionHandle): Promise<Result<UsageRecord, NexaError>> {
    const rec = this.executions.get(exec.executionId);
    if (!rec) {
      return err(createNexaError('E_NOT_FOUND', `Unknown OpenCode execution '${exec.executionId}'`));
    }
    const sup = await rec.activeHandle.completion;
    if (
      rec.state.inputTokens !== null ||
      rec.state.outputTokens !== null ||
      rec.state.costUsd !== null
    ) {
      return ok(
        UsageRecord.parse({
          inputTokens: rec.state.inputTokens,
          outputTokens: rec.state.outputTokens,
          costUsd: rec.state.costUsd,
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
        reasons: ['OpenCode CLI (opencode) not found on PATH'],
        quota: { state: 'UNKNOWN', resetsAt: null },
        checkedAt: nowIso(),
      });
    }
    return HealthStatus.parse({
      status: 'HEALTHY',
      reasons: [
        disc.value.toolVersion
          ? `Detected ${disc.value.toolVersion}`
          : 'opencode executable verified',
      ],
      quota: { state: 'UNKNOWN', resetsAt: null },
      checkedAt: nowIso(),
    });
  }
}

export function createOpenCodeAdapter(options: OpenCodeAdapterOptions = {}): OpenCodeAdapter {
  return new OpenCodeAdapter(options);
}
