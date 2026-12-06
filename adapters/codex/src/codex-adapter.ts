/**
 * Apache-2.0 — OpenAI Codex CLI Adapter (@nexaforge/adapter-codex)
 * Grounded in verified `codex-cli 0.166.0` flags (`docs/research/TECHNOLOGY_RESEARCH.md` §3.1).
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

export type CodexSandboxMode = 'read-only' | 'workspace-write';

export interface CodexAdapterOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly supervisor?: ProcessSupervisor;
  readonly artifactBaseDir?: string;
  readonly allowElevated?: boolean;
}

export interface BuildCodexExecArgsInput {
  readonly worktreePath: string;
  readonly grantedPermissions: readonly Permission[];
  readonly model: string | null;
  readonly lastMessagePath: string;
  readonly outputSchemaPath: string | null;
  readonly ephemeral: boolean;
  readonly extraConfigOverrides?: readonly string[];
}

export function selectCodexSandboxMode(grantedPermissions: readonly Permission[]): CodexSandboxMode {
  return grantedPermissions.includes('fs:write') ? 'workspace-write' : 'read-only';
}

export function buildCodexExecArgs(input: BuildCodexExecArgsInput): readonly string[] {
  const sandboxMode = selectCodexSandboxMode(input.grantedPermissions);
  const args: string[] = ['exec', '--json', '-C', input.worktreePath, '-s', sandboxMode];
  if (input.model !== null && input.model.trim().length > 0) {
    args.push('-m', input.model.trim());
  }
  if (input.ephemeral) {
    args.push('--ephemeral');
  }
  if (input.outputSchemaPath !== null && input.outputSchemaPath.trim().length > 0) {
    args.push('--output-schema', input.outputSchemaPath.trim());
  }
  if (input.extraConfigOverrides) {
    for (const override of input.extraConfigOverrides) {
      if (override.trim().length > 0) {
        args.push('-c', override.trim());
      }
    }
  }
  args.push('-o', input.lastMessagePath, '-');
  return args;
}

export interface ParsedCodexJsonlFrame {
  readonly type: string;
  readonly threadId: string | null;
  readonly assistantText: string | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly errorMessage: string | null;
  readonly isQuotaExhausted: boolean;
}

const QUOTA_ERROR_RE = /\b(429|quota|rate[ _-]?limit|usage[ _-]?limit|insufficient_quota)\b/i;

export function parseCodexJsonlLine(line: string): ParsedCodexJsonlFrame | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return null;
  }
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const frameType = typeof obj['type'] === 'string' ? obj['type'] : 'unknown';
    const threadId = typeof obj['thread_id'] === 'string' ? obj['thread_id'] : null;

    let assistantText: string | null = null;
    if (typeof obj['message'] === 'string') {
      assistantText = obj['message'];
    } else if (typeof obj['item'] === 'object' && obj['item'] !== null) {
      const item = obj['item'] as Record<string, unknown>;
      if (typeof item['text'] === 'string') {
        assistantText = item['text'];
      }
    }

    let inputTokens: number | null = null;
    let outputTokens: number | null = null;
    if (typeof obj['usage'] === 'object' && obj['usage'] !== null) {
      const usage = obj['usage'] as Record<string, unknown>;
      if (typeof usage['input_tokens'] === 'number' && usage['input_tokens'] >= 0) {
        inputTokens = Math.floor(usage['input_tokens']);
      }
      if (typeof usage['output_tokens'] === 'number' && usage['output_tokens'] >= 0) {
        outputTokens = Math.floor(usage['output_tokens']);
      }
    }

    let errorMessage: string | null = null;
    if (frameType === 'error' || frameType === 'turn.failed') {
      if (typeof obj['message'] === 'string') {
        errorMessage = obj['message'];
      } else if (typeof obj['error'] === 'object' && obj['error'] !== null) {
        const errObj = obj['error'] as Record<string, unknown>;
        if (typeof errObj['message'] === 'string') {
          errorMessage = errObj['message'];
        }
      }
    }

    const isQuotaExhausted = errorMessage !== null && QUOTA_ERROR_RE.test(errorMessage);
    return {
      type: frameType,
      threadId,
      assistantText,
      inputTokens,
      outputTokens,
      errorMessage,
      isQuotaExhausted,
    };
  } catch {
    return null;
  }
}

interface CodexSessionRecord {
  readonly handle: SessionHandle;
  readonly request: StartSessionRequest;
  readonly ephemeral: boolean;
  readonly configOverrides: readonly string[];
}

interface CodexExecutionRecord {
  readonly handle: ExecutionHandle;
  readonly session: CodexSessionRecord;
  readonly artifactDir: string;
  readonly lastMessagePath: string;
  readonly activeHandle: ActiveExecutionHandle;
  readonly chunks: OutputChunk[];
  nextSeq: number;
  lineRemainder: string;
  readonly jsonlEvents: string[];
  readonly assistantMessages: string[];
  measuredInputTokens: number | null;
  measuredOutputTokens: number | null;
  quotaErrorDetected: string | null;
  readonly listeners: Set<() => void>;
  done: boolean;
  supervisedResult: SupervisedExecutionResult | null;
  artifactsCache: readonly ArtifactRef[] | null;
}

export class CodexAdapter implements AgentAdapter {
  public readonly id = 'codex' as const;
  private readonly options: CodexAdapterOptions;
  private readonly supervisor: ProcessSupervisor;
  private readonly sessions = new Map<string, CodexSessionRecord>();
  private readonly executions = new Map<string, CodexExecutionRecord>();
  private quotaExhaustedReason: string | null = null;

  public constructor(options: CodexAdapterOptions = {}) {
    this.options = options;
    this.supervisor = options.supervisor ?? new ProcessSupervisor();
  }

  public async discover(): Promise<Result<DiscoveryResult, NexaError>> {
    const desc = getHostCliDescriptor('codex');
    if (!desc) {
      return err(createNexaError('E_INTERNAL', 'Missing codex CLI descriptor'));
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
        createNexaError('E_VALIDATION', 'Codex adapter settings must be a plain JSON object', {
          retriable: false,
          details: { adapterId: 'codex' },
        }),
      );
    }
    const rec = settings as Record<string, unknown>;
    if (rec['ephemeral'] !== undefined && typeof rec['ephemeral'] !== 'boolean') {
      return err(
        createNexaError('E_VALIDATION', 'settings.ephemeral must be a boolean', {
          retriable: false,
        }),
      );
    }
    if (
      rec['configOverrides'] !== undefined &&
      (!Array.isArray(rec['configOverrides']) ||
        !rec['configOverrides'].every((x) => typeof x === 'string'))
    ) {
      return err(
        createNexaError('E_VALIDATION', 'settings.configOverrides must be an array of strings', {
          retriable: false,
        }),
      );
    }

    const warnings: string[] = [];
    if (rec['dangerouslyBypassApprovals'] === true) {
      return err(
        createNexaError(
          'E_PERMISSION_DENIED',
          'CodexAdapter forbids automatic --dangerously-bypass-approvals-and-sandbox',
          { retriable: false },
        ),
      );
    }

    return ok(
      ValidatedAdapterConfigSchema.parse({
        adapterId: 'codex',
        normalizedSettings: { ...rec },
        warnings,
      }),
    );
  }

  public async startSession(req: StartSessionRequest): Promise<Result<SessionHandle, NexaError>> {
    const cfgRes = this.validateConfig(req.agent.settings);
    if (!cfgRes.ok) {
      return cfgRes;
    }

    const rootCheck = resolveInside(req.worktreePath, '.', { mustExist: true, allowRoot: true });
    if (!rootCheck.ok) {
      return rootCheck;
    }

    const discovery = await this.discover();
    if (!discovery.ok) {
      return discovery;
    }
    if (!discovery.value.installed) {
      return err(
        createNexaError(
          'E_ADAPTER_UNAVAILABLE',
          'OpenAI Codex CLI (codex.cmd / codex) is not installed on PATH',
          { retriable: true, details: { adapterId: 'codex' } },
        ),
      );
    }

    const sessionId = newId('sess');
    const handle = SessionHandle.parse({
      sessionId,
      adapterId: 'codex',
      nativeSessionId: null,
      startedAt: nowIso(),
    });

    const ephemeral = req.agent.settings['ephemeral'] !== false;
    const rawOverrides = req.agent.settings['configOverrides'];
    const configOverrides = Array.isArray(rawOverrides)
      ? rawOverrides.filter((v): v is string => typeof v === 'string')
      : [];

    this.sessions.set(sessionId, {
      handle,
      request: req,
      ephemeral,
      configOverrides,
    });
    return ok(handle);
  }

  public async executeTask(
    session: SessionHandle,
    req: ExecuteTaskRequest,
  ): Promise<Result<ExecutionHandle, NexaError>> {
    const sessionRec = this.sessions.get(session.sessionId);
    if (!sessionRec) {
      return err(
        createNexaError('E_NOT_FOUND', `Unknown Codex session '${session.sessionId}'`, {
          retriable: false,
        }),
      );
    }

    const executionId = `exec_${newId('att')}`;
    const baseArtDir =
      this.options.artifactBaseDir ?? path.join(os.tmpdir(), 'nexaforge-codex-artifacts');
    const artifactDir = path.join(baseArtDir, session.sessionId, executionId);
    fs.mkdirSync(artifactDir, { recursive: true });
    const lastMessagePath = path.join(artifactDir, 'codex-last-message.txt');

    const args = buildCodexExecArgs({
      worktreePath: sessionRec.request.worktreePath,
      grantedPermissions: sessionRec.request.grantedPermissions,
      model: sessionRec.request.agent.model,
      lastMessagePath,
      outputSchemaPath: req.outputSchemaPath,
      ephemeral: sessionRec.ephemeral,
      extraConfigOverrides: sessionRec.configOverrides,
    });

    const chunks: OutputChunk[] = [];
    const listeners = new Set<() => void>();
    const notify = (): void => {
      for (const fn of listeners) fn();
      listeners.clear();
    };

    interface StreamAccumulator {
      nextSeq: number;
      lineRemainder: string;
      readonly jsonlEvents: string[];
      readonly assistantMessages: string[];
      measuredInputTokens: number | null;
      measuredOutputTokens: number | null;
      quotaErrorDetected: string | null;
    }

    const acc: StreamAccumulator = {
      nextSeq: 0,
      lineRemainder: '',
      jsonlEvents: [],
      assistantMessages: [],
      measuredInputTokens: null,
      measuredOutputTokens: null,
      quotaErrorDetected: null,
    };

    const consumeJsonlLines = (rawStdoutChunk: string, forceFlush = false): void => {
      acc.lineRemainder += rawStdoutChunk;
      const parts = acc.lineRemainder.split(/\r?\n/);
      acc.lineRemainder = forceFlush ? '' : (parts.pop() ?? '');
      for (const line of parts) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parsed = parseCodexJsonlLine(trimmed);
        if (parsed) {
          acc.jsonlEvents.push(trimmed);
          chunks.push(createOutputChunk(acc.nextSeq, 'event', trimmed));
          acc.nextSeq += 1;
          if (parsed.assistantText) {
            acc.assistantMessages.push(parsed.assistantText);
          }
          if (parsed.inputTokens !== null) {
            acc.measuredInputTokens = parsed.inputTokens;
          }
          if (parsed.outputTokens !== null) {
            acc.measuredOutputTokens = parsed.outputTokens;
          }
          if (parsed.isQuotaExhausted && parsed.errorMessage) {
            acc.quotaErrorDetected = parsed.errorMessage;
            this.quotaExhaustedReason = parsed.errorMessage;
          }
        }
      }
    };

    const binaryName = process.platform === 'win32' ? 'codex.cmd' : 'codex';
    const started = await this.supervisor.start({
      binary: binaryName,
      args,
      workspaceRoot: sessionRec.request.worktreePath,
      cwd: '.',
      stdinPrompt: req.prompt,
      additionalAllowedEnvKeys: [
        ...sessionRec.request.envAllowlist,
        'OPENAI_API_KEY',
        'CODEX_HOME',
      ],
      ...(this.options.env ? { baseEnv: this.options.env } : {}),
      allowedBinaries: ['codex', 'codex.cmd', 'codex.exe'],
      allowCmdFallback: true,
      timeoutMs: sessionRec.request.timeoutMs,
      ...(this.options.allowElevated !== undefined
        ? { allowElevated: this.options.allowElevated }
        : {}),
      taskId: sessionRec.request.taskId,
      onChunk: (sc) => {
        chunks.push(createOutputChunk(acc.nextSeq, sc.stream, sc.data, sc.at));
        acc.nextSeq += 1;
        if (sc.stream === 'stdout') {
          consumeJsonlLines(sc.data, false);
        } else if (QUOTA_ERROR_RE.test(sc.data)) {
          acc.quotaErrorDetected = sc.data.trim();
          this.quotaExhaustedReason = sc.data.trim();
        }
        notify();
      },
    });

    if (!started.ok) {
      return started;
    }

    const handle = ExecutionHandle.parse({
      executionId,
      sessionId: session.sessionId,
      pid: started.value.pid,
      pidStartedAt: started.value.pidStartedAt,
    });

    const execRec: CodexExecutionRecord = {
      handle,
      session: sessionRec,
      artifactDir,
      lastMessagePath,
      activeHandle: started.value,
      chunks,
      get nextSeq() {
        return acc.nextSeq;
      },
      set nextSeq(v: number) {
        acc.nextSeq = v;
      },
      get lineRemainder() {
        return acc.lineRemainder;
      },
      set lineRemainder(v: string) {
        acc.lineRemainder = v;
      },
      jsonlEvents: acc.jsonlEvents,
      assistantMessages: acc.assistantMessages,
      get measuredInputTokens() {
        return acc.measuredInputTokens;
      },
      set measuredInputTokens(v: number | null) {
        acc.measuredInputTokens = v;
      },
      get measuredOutputTokens() {
        return acc.measuredOutputTokens;
      },
      set measuredOutputTokens(v: number | null) {
        acc.measuredOutputTokens = v;
      },
      get quotaErrorDetected() {
        return acc.quotaErrorDetected;
      },
      set quotaErrorDetected(v: string | null) {
        acc.quotaErrorDetected = v;
      },
      listeners,
      done: false,
      supervisedResult: null,
      artifactsCache: null,
    };

    this.executions.set(executionId, execRec);

    void started.value.completion.then((res) => {
      if (acc.lineRemainder.trim().length > 0) {
        consumeJsonlLines('\n', true);
      }
      execRec.supervisedResult = res;
      execRec.done = true;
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
      if (rec.done) break;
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
      return err(createNexaError('E_NOT_FOUND', `Unknown Codex execution '${exec.executionId}'`));
    }
    if (rec.done) {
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
      return err(createNexaError('E_NOT_FOUND', `Unknown Codex execution '${exec.executionId}'`));
    }
    const sup = await rec.activeHandle.completion;
    if (rec.artifactsCache !== null) {
      return ok(rec.artifactsCache);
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

    if (rec.jsonlEvents.length > 0) {
      const evArt = writeTextArtifact({
        artifactRootDir: rec.artifactDir,
        relativeFileName: 'events.jsonl',
        content: `${rec.jsonlEvents.join('\n')}\n`,
        kind: 'EVENT_STREAM',
      });
      if (!evArt.ok) return evArt;
      artifacts.push(evArt.value);
    }

    let finalMsgText: string | null = null;
    if (fs.existsSync(rec.lastMessagePath)) {
      finalMsgText = fs.readFileSync(rec.lastMessagePath, 'utf8');
    } else if (rec.assistantMessages.length > 0) {
      finalMsgText = rec.assistantMessages[rec.assistantMessages.length - 1] ?? null;
    }

    if (finalMsgText !== null && finalMsgText.trim().length > 0) {
      const finalArt = writeTextArtifact({
        artifactRootDir: rec.artifactDir,
        relativeFileName: 'final-message.txt',
        content: finalMsgText,
        kind: 'FINAL_MESSAGE',
      });
      if (!finalArt.ok) return finalArt;
      artifacts.push(finalArt.value);
    }

    rec.artifactsCache = artifacts;
    return ok(artifacts);
  }

  public async reportCapabilities(): Promise<CapabilityReport> {
    const disc = await this.discover();
    const toolVersion = disc.ok ? disc.value.toolVersion : null;
    return buildCapabilityReport({
      adapterId: 'codex',
      adapterVersion: '0.1.0',
      toolVersion,
      networkEgress: 'PROVIDER_API',
      capabilities: {
        nonInteractiveExecution: { status: 'SUPPORTED', note: 'codex exec --json -' },
        streamingOutput: { status: 'SUPPORTED', note: 'JSONL event stream over stdout' },
        structuredEvents: { status: 'SUPPORTED', note: 'codex exec --json JSONL frames' },
        cancellation: { status: 'SUPPORTED', note: 'ProcessSupervisor tree termination' },
        sessionResume: { status: 'SUPPORTED', note: 'codex exec resume supported by CLI' },
        modelSelection: { status: 'SUPPORTED', note: '-m / --model flag' },
        workingDirectory: { status: 'SUPPORTED', note: '-C / --cd <worktree>' },
        nativeSandbox: { status: 'SUPPORTED', note: '-s read-only | workspace-write' },
        nativeWorktree: { status: 'SUPPORTED', note: '--worktree supported (NexaForge manages worktrees)' },
        toolPermissionControl: { status: 'PARTIAL', note: 'Mapped via -s read-only vs workspace-write' },
        structuredFinalOutput: { status: 'SUPPORTED', note: '--output-schema <file> and -o <lastMsgFile>' },
        usageReporting: { status: 'PARTIAL', note: 'MEASURED when turn.completed emits usage tokens, else UNKNOWN' },
        costReporting: { status: 'UNSUPPORTED', note: 'Codex CLI JSONL does not report exact USD billing' },
        artifactCollection: { status: 'SUPPORTED', note: 'SHA-256 STDOUT, STDERR, EVENT_STREAM, FINAL_MESSAGE' },
        healthCheck: { status: 'SUPPORTED', note: 'codex --version discovery probe' },
        quotaReporting: { status: 'PARTIAL', note: 'Detects 429/usage-limit error frames for compliant fallback' },
      },
    });
  }

  public async getUsage(exec: ExecutionHandle): Promise<Result<UsageRecord, NexaError>> {
    const rec = this.executions.get(exec.executionId);
    if (!rec) {
      return err(createNexaError('E_NOT_FOUND', `Unknown Codex execution '${exec.executionId}'`));
    }
    const sup = await rec.activeHandle.completion;
    if (rec.measuredInputTokens !== null || rec.measuredOutputTokens !== null) {
      return ok(
        UsageRecord.parse({
          inputTokens: rec.measuredInputTokens,
          outputTokens: rec.measuredOutputTokens,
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
        reasons: ['OpenAI Codex CLI not found on PATH'],
        quota: { state: 'UNKNOWN', resetsAt: null },
        checkedAt: nowIso(),
      });
    }
    if (this.quotaExhaustedReason !== null) {
      return HealthStatus.parse({
        status: 'DEGRADED',
        reasons: [`Quota exhausted: ${this.quotaExhaustedReason}`],
        quota: { state: 'EXHAUSTED', resetsAt: null },
        checkedAt: nowIso(),
      });
    }
    return HealthStatus.parse({
      status: 'HEALTHY',
      reasons: [
        disc.value.toolVersion
          ? `Detected ${disc.value.toolVersion}`
          : 'Codex CLI executable verified',
      ],
      quota: { state: 'UNKNOWN', resetsAt: null },
      checkedAt: nowIso(),
    });
  }

  public async inspectOutcome(exec: ExecutionHandle): Promise<
    Result<
      {
        readonly supervised: SupervisedExecutionResult;
        readonly failure: NexaError | null;
      },
      NexaError
    >
  > {
    const rec = this.executions.get(exec.executionId);
    if (!rec) {
      return err(createNexaError('E_NOT_FOUND', `Unknown Codex execution '${exec.executionId}'`));
    }
    const sup = await rec.activeHandle.completion;
    if (rec.quotaErrorDetected !== null) {
      return ok({
        supervised: sup,
        failure: createNexaError('E_QUOTA_EXHAUSTED', rec.quotaErrorDetected, {
          retriable: true,
          details: { adapterId: 'codex' },
        }),
      });
    }
    if (sup.outcome !== 'EXITED' || sup.exitCode !== 0) {
      return ok({
        supervised: sup,
        failure:
          sup.error ??
          createNexaError(
            'E_PROCESS_CRASHED',
            `Codex CLI exited with code ${String(sup.exitCode)}`,
            { retriable: true, details: { adapterId: 'codex', exitCode: sup.exitCode } },
          ),
      });
    }
    return ok({ supervised: sup, failure: null });
  }
}

export function createCodexAdapter(options: CodexAdapterOptions = {}): CodexAdapter {
  return new CodexAdapter(options);
}
