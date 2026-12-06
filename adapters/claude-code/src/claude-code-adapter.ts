/**
 * Apache-2.0 — Anthropic Claude Code CLI Adapter (@nexaforge/adapter-claude-code)
 * Grounded in `docs/research/TECHNOLOGY_RESEARCH.md` §3.3 (`claude -p --output-format stream-json --verbose`).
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
  unsupportedCapability,
  writeTextArtifact,
} from '@nexaforge/sdk';
import { resolveInside } from '@nexaforge/security';

export type ClaudePermissionMode = 'plan' | 'acceptEdits';

export interface ClaudeCodeAdapterOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly supervisor?: ProcessSupervisor;
  readonly artifactBaseDir?: string;
  readonly allowElevated?: boolean;
}

export interface BuildClaudeCodeArgsInput {
  readonly grantedPermissions: readonly Permission[];
  readonly model: string | null;
  readonly outputSchemaPath: string | null;
  readonly maxTurns?: number;
  readonly resumeSessionId?: string | null;
}

export function deriveClaudeAllowedTools(grantedPermissions: readonly Permission[]): readonly string[] {
  const tools: string[] = ['Read', 'Glob', 'Grep'];
  if (grantedPermissions.includes('fs:write')) {
    tools.push('Edit', 'Write');
  }
  if (grantedPermissions.includes('proc:exec')) {
    tools.push('Bash');
  }
  if (grantedPermissions.includes('net:outbound')) {
    tools.push('WebFetch');
  }
  return tools;
}

export function buildClaudeCodeArgs(input: BuildClaudeCodeArgsInput): readonly string[] {
  const permissionMode: ClaudePermissionMode = input.grantedPermissions.includes('fs:write')
    ? 'acceptEdits'
    : 'plan';
  const allowedTools = deriveClaudeAllowedTools(input.grantedPermissions);
  const args: string[] = [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--permission-mode',
    permissionMode,
    '--allowedTools',
    allowedTools.join(','),
  ];
  if (input.model !== null && input.model.trim().length > 0) {
    args.push('--model', input.model.trim());
  }
  if (input.outputSchemaPath !== null && input.outputSchemaPath.trim().length > 0) {
    args.push('--json-schema', input.outputSchemaPath.trim());
  }
  if (typeof input.maxTurns === 'number' && input.maxTurns > 0) {
    args.push('--max-turns', String(Math.floor(input.maxTurns)));
  }
  if (input.resumeSessionId && input.resumeSessionId.trim().length > 0) {
    args.push('--resume', input.resumeSessionId.trim());
  }
  return args;
}

export interface ParsedClaudeStreamFrame {
  readonly type: string;
  readonly text: string | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly totalCostUsd: number | null;
  readonly isQuotaError: boolean;
  readonly errorMessage: string | null;
}

const CLAUDE_QUOTA_RE = /\b(429|rate[ _-]?limit|usage[ _-]?limit|quota|credit[s]? balance)\b/i;

export function parseClaudeStreamLine(line: string): ParsedClaudeStreamFrame | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const type = typeof obj['type'] === 'string' ? obj['type'] : 'event';
    let text: string | null = null;
    if (typeof obj['result'] === 'string') {
      text = obj['result'];
    } else if (typeof obj['text'] === 'string') {
      text = obj['text'];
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

    const totalCostUsd =
      typeof obj['total_cost_usd'] === 'number' && obj['total_cost_usd'] >= 0
        ? obj['total_cost_usd']
        : null;

    let errorMessage: string | null = null;
    if (type === 'error' || obj['is_error'] === true) {
      errorMessage =
        typeof obj['error'] === 'string'
          ? obj['error']
          : typeof obj['result'] === 'string'
            ? obj['result']
            : 'Claude Code CLI reported stream error';
    }
    const isQuotaError = errorMessage !== null && CLAUDE_QUOTA_RE.test(errorMessage);
    return {
      type,
      text,
      inputTokens,
      outputTokens,
      totalCostUsd,
      isQuotaError,
      errorMessage,
    };
  } catch {
    return null;
  }
}

interface ClaudeSessionRecord {
  readonly handle: SessionHandle;
  readonly request: StartSessionRequest;
  readonly maxTurns?: number;
}

interface ClaudeExecutionRecord {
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
    totalCostUsd: number | null;
    done: boolean;
    supervisedResult: SupervisedExecutionResult | null;
    artifactsCache: readonly ArtifactRef[] | null;
  };
  readonly listeners: Set<() => void>;
}

export class ClaudeCodeAdapter implements AgentAdapter {
  public readonly id = 'claude-code' as const;
  private readonly options: ClaudeCodeAdapterOptions;
  private readonly supervisor: ProcessSupervisor;
  private readonly sessions = new Map<string, ClaudeSessionRecord>();
  private readonly executions = new Map<string, ClaudeExecutionRecord>();

  public constructor(options: ClaudeCodeAdapterOptions = {}) {
    this.options = options;
    this.supervisor = options.supervisor ?? new ProcessSupervisor();
  }

  /**
   * Explicit capability guard: Claude Code CLI exposes no programmatic account quota inspection command.
   */
  public queryAccountQuota(): never {
    return unsupportedCapability('quotaReporting', 'claude-code');
  }

  public async discover(): Promise<Result<DiscoveryResult, NexaError>> {
    const desc = getHostCliDescriptor('claude-code');
    if (!desc) {
      return err(createNexaError('E_INTERNAL', 'Missing claude-code CLI descriptor'));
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
        createNexaError('E_VALIDATION', 'Claude Code settings must be a plain JSON object', {
          retriable: false,
          details: { adapterId: 'claude-code' },
        }),
      );
    }
    const rec = settings as Record<string, unknown>;
    if (rec['bypassPermissions'] === true) {
      return err(
        createNexaError(
          'E_PERMISSION_DENIED',
          'ClaudeCodeAdapter forbids automatic bypassPermissions on host runs',
          { retriable: false },
        ),
      );
    }
    if (
      rec['maxTurns'] !== undefined &&
      (typeof rec['maxTurns'] !== 'number' || !Number.isInteger(rec['maxTurns']) || rec['maxTurns'] < 1)
    ) {
      return err(
        createNexaError('E_VALIDATION', 'settings.maxTurns must be a positive integer', {
          retriable: false,
        }),
      );
    }
    return ok(
      ValidatedAdapterConfigSchema.parse({
        adapterId: 'claude-code',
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
          'Anthropic Claude Code CLI (claude) is not installed on PATH',
          { retriable: true, details: { adapterId: 'claude-code' } },
        ),
      );
    }

    const sessionId = newId('sess');
    const handle = SessionHandle.parse({
      sessionId,
      adapterId: 'claude-code',
      nativeSessionId: null,
      startedAt: nowIso(),
    });
    const maxTurns =
      typeof req.agent.settings['maxTurns'] === 'number'
        ? req.agent.settings['maxTurns']
        : undefined;

    this.sessions.set(sessionId, {
      handle,
      request: req,
      ...(maxTurns !== undefined ? { maxTurns } : {}),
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
        createNexaError('E_NOT_FOUND', `Unknown Claude Code session '${session.sessionId}'`),
      );
    }

    const executionId = `exec_${newId('att')}`;
    const baseArtDir =
      this.options.artifactBaseDir ?? path.join(os.tmpdir(), 'nexaforge-claude-artifacts');
    const artifactDir = path.join(baseArtDir, session.sessionId, executionId);
    fs.mkdirSync(artifactDir, { recursive: true });

    const args = buildClaudeCodeArgs({
      grantedPermissions: sess.request.grantedPermissions,
      model: sess.request.agent.model,
      outputSchemaPath: req.outputSchemaPath,
      ...(sess.maxTurns !== undefined ? { maxTurns: sess.maxTurns } : {}),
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
      totalCostUsd: null as number | null,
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
        const parsed = parseClaudeStreamLine(trimmed);
        if (parsed) {
          streamEvents.push(trimmed);
          chunks.push(createOutputChunk(state.nextSeq, 'event', trimmed));
          state.nextSeq += 1;
          if (parsed.text) texts.push(parsed.text);
          if (parsed.inputTokens !== null) state.inputTokens = parsed.inputTokens;
          if (parsed.outputTokens !== null) state.outputTokens = parsed.outputTokens;
          if (parsed.totalCostUsd !== null) state.totalCostUsd = parsed.totalCostUsd;
        }
      }
    };

    const binaryName = process.platform === 'win32' ? 'claude.cmd' : 'claude';
    const started = await this.supervisor.start({
      binary: binaryName,
      args,
      workspaceRoot: sess.request.worktreePath,
      cwd: '.',
      stdinPrompt: req.prompt,
      additionalAllowedEnvKeys: [...sess.request.envAllowlist, 'ANTHROPIC_API_KEY'],
      ...(this.options.env ? { baseEnv: this.options.env } : {}),
      allowedBinaries: ['claude', 'claude.cmd', 'claude.exe'],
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
      return err(
        createNexaError('E_NOT_FOUND', `Unknown Claude Code execution '${exec.executionId}'`),
      );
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
      return err(
        createNexaError('E_NOT_FOUND', `Unknown Claude Code execution '${exec.executionId}'`),
      );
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
      adapterId: 'claude-code',
      adapterVersion: '0.1.0',
      toolVersion,
      networkEgress: 'PROVIDER_API',
      capabilities: {
        nonInteractiveExecution: {
          status: 'SUPPORTED',
          note: 'claude -p --output-format stream-json --verbose',
        },
        streamingOutput: { status: 'SUPPORTED', note: 'stream-json NDJSON output' },
        structuredEvents: { status: 'SUPPORTED', note: 'stream-json assistant/tool/result frames' },
        cancellation: { status: 'SUPPORTED', note: 'ProcessSupervisor tree termination' },
        sessionResume: { status: 'SUPPORTED', note: '--resume <sessionId>' },
        modelSelection: { status: 'SUPPORTED', note: '--model <model>' },
        workingDirectory: { status: 'SUPPORTED', note: 'Process cwd bound to task worktree' },
        nativeSandbox: { status: 'PARTIAL', note: 'Permission-mode + --allowedTools scoping' },
        nativeWorktree: { status: 'UNSUPPORTED', note: 'Managed by @nexaforge/workspace' },
        toolPermissionControl: {
          status: 'SUPPORTED',
          note: '--permission-mode (plan|acceptEdits) + --allowedTools',
        },
        structuredFinalOutput: { status: 'SUPPORTED', note: '--json-schema' },
        usageReporting: { status: 'SUPPORTED', note: 'MEASURED tokens in final result frame' },
        costReporting: { status: 'SUPPORTED', note: 'MEASURED total_cost_usd in final result frame' },
        artifactCollection: { status: 'SUPPORTED', note: 'SHA-256 artifacts collected' },
        healthCheck: { status: 'SUPPORTED', note: 'claude --version binary probe' },
        quotaReporting: {
          status: 'UNSUPPORTED',
          note: 'Claude Code CLI exposes no programmatic quota query flag',
        },
      },
    });
  }

  public async getUsage(exec: ExecutionHandle): Promise<Result<UsageRecord, NexaError>> {
    const rec = this.executions.get(exec.executionId);
    if (!rec) {
      return err(
        createNexaError('E_NOT_FOUND', `Unknown Claude Code execution '${exec.executionId}'`),
      );
    }
    const sup = await rec.activeHandle.completion;
    if (
      rec.state.inputTokens !== null ||
      rec.state.outputTokens !== null ||
      rec.state.totalCostUsd !== null
    ) {
      return ok(
        UsageRecord.parse({
          inputTokens: rec.state.inputTokens,
          outputTokens: rec.state.outputTokens,
          costUsd: rec.state.totalCostUsd,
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
        reasons: ['Anthropic Claude Code CLI (claude) not found on PATH'],
        quota: { state: 'UNKNOWN', resetsAt: null },
        checkedAt: nowIso(),
      });
    }
    return HealthStatus.parse({
      status: 'HEALTHY',
      reasons: [
        disc.value.toolVersion ? `Detected ${disc.value.toolVersion}` : 'claude executable verified',
      ],
      quota: { state: 'UNKNOWN', resetsAt: null },
      checkedAt: nowIso(),
    });
  }
}

export function createClaudeCodeAdapter(
  options: ClaudeCodeAdapterOptions = {},
): ClaudeCodeAdapter {
  return new ClaudeCodeAdapter(options);
}
