/**
 * Apache-2.0 — NexaForge Production-Guarded Deterministic Mock Adapter (@nexaforge/adapter-mock)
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
  type Result,
  type StartSessionRequest,
  type UsageRecord,
  type ValidatedAdapterConfig,
} from '@nexaforge/contracts';
import {
  buildCapabilityReport,
  createOutputChunk,
  estimateUsageFromText,
  isMockExecutionPermitted,
  mapExitToAttemptOutcome,
  unknownUsage,
  writeTextArtifact,
  type MappedAttemptOutcome,
} from '@nexaforge/sdk';
import {
  resolveInside,
  safeReadFileInside,
  safeSpawn,
  safeWriteFileInside,
  type SafeSpawnHandle,
} from '@nexaforge/security';
import {
  MockScriptedScenario,
  type ExecuteMockTaskOptions,
  type MockAdapterOptions,
  type MockUsageProvenanceMode,
} from './types.js';

const MOCK_PROMPT_PREFIX = 'NEXAFORGE_MOCK_SCENARIO:';

export function encodeMockScenarioPrompt(
  scenario: MockScriptedScenario,
  humanPrompt = 'Execute scripted mock task.',
): string {
  return `${MOCK_PROMPT_PREFIX}${JSON.stringify(scenario)}\n${humanPrompt}`;
}

export function extractMockScenarioFromPrompt(
  prompt: string,
): Result<MockScriptedScenario | null, NexaError> {
  const firstNewline = prompt.indexOf('\n');
  const firstLine = (firstNewline === -1 ? prompt : prompt.slice(0, firstNewline)).trim();
  if (!firstLine.startsWith(MOCK_PROMPT_PREFIX)) {
    return ok(null);
  }
  const rawJson = firstLine.slice(MOCK_PROMPT_PREFIX.length).trim();
  try {
    const parsedUnknown: unknown = JSON.parse(rawJson);
    const parsed = MockScriptedScenario.safeParse(parsedUnknown);
    if (!parsed.success) {
      return err(
        createNexaError(
          'E_VALIDATION',
          `Invalid encoded mock scenario: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
          { retriable: false },
        ),
      );
    }
    return ok(parsed.data);
  } catch (cause) {
    return err(
      createNexaError(
        'E_ADAPTER_PROTOCOL',
        `Malformed JSON in ${MOCK_PROMPT_PREFIX} header: ${cause instanceof Error ? cause.message : String(cause)}`,
        { retriable: false },
      ),
    );
  }
}

interface MockSessionState {
  readonly handle: SessionHandle;
  readonly request: StartSessionRequest;
  readonly allowMockFromAgent: boolean;
  readonly usageMode: MockUsageProvenanceMode;
}

interface MockExecutionState {
  readonly handle: ExecutionHandle;
  readonly session: MockSessionState;
  readonly prompt: string;
  readonly artifactDir: string;
  readonly startedAtMs: number;
  endedAtMs: number | null;
  chunks: OutputChunk[];
  nextSeq: number;
  stdoutBuffer: string[];
  stderrBuffer: string[];
  finalMessage: string | null;
  exitCode: number | null;
  exitSignal: string | null;
  cancelled: boolean;
  spawnHandle: SafeSpawnHandle | null;
  completionPromise: Promise<void>;
  listeners: Set<() => void>;
  done: boolean;
  artifactsCache: readonly ArtifactRef[] | null;
}

export class MockAgentAdapter implements AgentAdapter {
  public readonly id = 'mock' as const;
  public static readonly LABEL = 'DEMO/TEST ONLY — Mock Deterministic Adapter';

  private readonly options: MockAdapterOptions;
  private readonly sessions = new Map<string, MockSessionState>();
  private readonly executions = new Map<string, MockExecutionState>();
  private quotaExhaustedUntilIso: string | null = null;

  public constructor(options: MockAdapterOptions = {}) {
    this.options = options;
  }

  public isAllowed(agentSettings?: Readonly<Record<string, unknown>>): boolean {
    const agentAllow = agentSettings?.['allowMock'] === true;
    return (
      agentAllow ||
      isMockExecutionPermitted({
        ...(this.options.allowMock !== undefined ? { allowMock: this.options.allowMock } : {}),
        ...(this.options.env ? { env: this.options.env } : {}),
      })
    );
  }

  public async discover(): Promise<Result<DiscoveryResult, NexaError>> {
    return ok(
      DiscoveryResult.parse({
        installed: true,
        executablePath: process.execPath,
        toolVersion: `nexaforge-mock/0.1.0 (DEMO/TEST; node ${process.version})`,
        authState: 'AUTHENTICATED',
      }),
    );
  }

  public validateConfig(settings: unknown): Result<ValidatedAdapterConfig, NexaError> {
    if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) {
      return err(
        createNexaError('E_VALIDATION', 'Mock adapter settings must be a plain JSON object', {
          retriable: false,
          details: { adapterId: 'mock' },
        }),
      );
    }

    const record = settings as Record<string, unknown>;
    if (
      record['allowMock'] !== undefined &&
      typeof record['allowMock'] !== 'boolean'
    ) {
      return err(
        createNexaError('E_VALIDATION', 'settings.allowMock must be a boolean', {
          retriable: false,
        }),
      );
    }

    if (
      record['usageMode'] !== undefined &&
      record['usageMode'] !== 'ESTIMATED' &&
      record['usageMode'] !== 'UNKNOWN'
    ) {
      return err(
        createNexaError('E_VALIDATION', 'settings.usageMode must be ESTIMATED or UNKNOWN', {
          retriable: false,
        }),
      );
    }

    if (record['scenario'] !== undefined) {
      const parsedScenario = MockScriptedScenario.safeParse(record['scenario']);
      if (!parsedScenario.success) {
        return err(
          createNexaError(
            'E_VALIDATION',
            `Invalid settings.scenario: ${parsedScenario.error.issues.map((i) => i.message).join('; ')}`,
            { retriable: false },
          ),
        );
      }
    }

    const warnings: string[] = [
      'DEMO/TEST adapter: MockAgentAdapter must never be treated as a production AI coding agent.',
    ];
    if (!this.isAllowed(record)) {
      warnings.push(
        'Execution currently blocked by production guard: pass allowMock: true or set NEXAFORGE_ENV=test|demo.',
      );
    }

    return ok(
      ValidatedAdapterConfigSchema.parse({
        adapterId: 'mock',
        normalizedSettings: { ...record },
        warnings,
      }),
    );
  }

  public async startSession(req: StartSessionRequest): Promise<Result<SessionHandle, NexaError>> {
    if (!this.isAllowed(req.agent.settings)) {
      return err(
        createNexaError(
          'E_PERMISSION_DENIED',
          'MockAgentAdapter refused startSession(): production guard active (require allowMock: true or NEXAFORGE_ENV=test|demo)',
          {
            retriable: false,
            details: { adapterId: 'mock', taskId: req.taskId },
          },
        ),
      );
    }

    // Validate worktreePath exists and is a real directory
    const rootCheck = resolveInside(req.worktreePath, '.', {
      mustExist: true,
      allowRoot: true,
    });
    if (!rootCheck.ok) {
      return rootCheck;
    }

    const cfgValidation = this.validateConfig(req.agent.settings);
    if (!cfgValidation.ok) {
      return cfgValidation;
    }

    const sessionId = newId('sess');
    const handle = SessionHandle.parse({
      sessionId,
      adapterId: 'mock',
      nativeSessionId: `mock_${sessionId}`,
      startedAt: nowIso(),
    });

    const agentUsageMode = req.agent.settings['usageMode'];
    const usageMode: MockUsageProvenanceMode =
      agentUsageMode === 'UNKNOWN' || agentUsageMode === 'ESTIMATED'
        ? agentUsageMode
        : (this.options.usageMode ?? 'ESTIMATED');

    this.sessions.set(sessionId, {
      handle,
      request: req,
      allowMockFromAgent: req.agent.settings['allowMock'] === true,
      usageMode,
    });

    return ok(handle);
  }

  private resolveScenario(
    session: MockSessionState,
    req: ExecuteTaskRequest,
    execOpts?: ExecuteMockTaskOptions,
  ): Result<MockScriptedScenario, NexaError> {
    if (execOpts?.scenario) {
      return ok(execOpts.scenario);
    }
    const fromPrompt = extractMockScenarioFromPrompt(req.prompt);
    if (!fromPrompt.ok) {
      return fromPrompt;
    }
    if (fromPrompt.value !== null) {
      return ok(fromPrompt.value);
    }
    const byTask = this.options.scenariosByTaskId?.[session.request.taskId];
    if (byTask) {
      return ok(byTask);
    }
    const rawAgentScenario = session.request.agent.settings['scenario'];
    if (rawAgentScenario !== undefined) {
      const parsed = MockScriptedScenario.safeParse(rawAgentScenario);
      if (!parsed.success) {
        return err(
          createNexaError('E_VALIDATION', 'Invalid agent.settings.scenario', { retriable: false }),
        );
      }
      return ok(parsed.data);
    }
    if (this.options.defaultScenario) {
      return ok(this.options.defaultScenario);
    }
    return ok({
      kind: 'write_files',
      files: [],
      stdoutLines: ['Mock adapter executed read-only inspection task (DEMO/TEST).'],
      finalMessage: 'Mock execution finished cleanly.',
    });
  }

  public async executeTask(
    session: SessionHandle,
    req: ExecuteTaskRequest,
    execOpts?: ExecuteMockTaskOptions,
  ): Promise<Result<ExecutionHandle, NexaError>> {
    const sessionState = this.sessions.get(session.sessionId);
    if (!sessionState) {
      return err(
        createNexaError('E_NOT_FOUND', `Unknown session '${session.sessionId}'`, {
          retriable: false,
        }),
      );
    }

    if (!this.isAllowed(sessionState.request.agent.settings)) {
      return err(
        createNexaError(
          'E_PERMISSION_DENIED',
          'MockAgentAdapter refused executeTask(): production guard active',
          { retriable: false, details: { adapterId: 'mock' } },
        ),
      );
    }

    const scenarioRes = this.resolveScenario(sessionState, req, execOpts);
    if (!scenarioRes.ok) {
      return scenarioRes;
    }
    const scenario = scenarioRes.value;

    // S5: Provider quota exhaustion -> immediate compliant E_QUOTA_EXHAUSTED
    if (scenario.kind === 'quota_exhausted') {
      const resetsAt = new Date(Date.now() + scenario.retryAfterMs).toISOString();
      this.quotaExhaustedUntilIso = resetsAt;
      return err(
        createNexaError('E_QUOTA_EXHAUSTED', scenario.providerMessage, {
          retriable: true,
          details: {
            adapterId: 'mock',
            retryAfterMs: scenario.retryAfterMs,
            resetsAt,
          },
        }),
      );
    }

    // Apply synchronous confined file mutations inside session.worktreePath before spawning child reporter
    const worktreeRoot = sessionState.request.worktreePath;
    if (scenario.kind === 'write_files') {
      for (const fileSpec of scenario.files) {
        const writeRes = safeWriteFileInside(worktreeRoot, fileSpec.path, fileSpec.content, {
          overwrite: fileSpec.overwrite,
        });
        if (!writeRes.ok) {
          return writeRes;
        }
      }
    } else if (scenario.kind === 'apply_patch') {
      for (const patchSpec of scenario.patches) {
        const currentRes = safeReadFileInside(worktreeRoot, patchSpec.path);
        if (!currentRes.ok) {
          return currentRes;
        }
        const currentText = currentRes.value.toString('utf8');
        if (!currentText.includes(patchSpec.search)) {
          return err(
            createNexaError(
              'E_ADAPTER_PROTOCOL',
              `Patch target string not found in '${patchSpec.path}'`,
              { retriable: false, details: { path: patchSpec.path } },
            ),
          );
        }
        const updatedText = currentText.replace(patchSpec.search, patchSpec.replace);
        const writeRes = safeWriteFileInside(worktreeRoot, patchSpec.path, updatedText, {
          overwrite: true,
        });
        if (!writeRes.ok) {
          return writeRes;
        }
      }
    } else if (scenario.kind === 'out_of_scope_touch') {
      const touchRes = safeWriteFileInside(worktreeRoot, scenario.targetPath, scenario.content, {
        overwrite: true,
      });
      if (!touchRes.ok) {
        return touchRes;
      }
    } else if (scenario.kind === 'crash_nonzero' && scenario.partialWrite) {
      const partialRes = safeWriteFileInside(
        worktreeRoot,
        scenario.partialWrite.path,
        scenario.partialWrite.content,
        { overwrite: scenario.partialWrite.overwrite },
      );
      if (!partialRes.ok) {
        return partialRes;
      }
    }

    const executionId = `exec_${newId('att')}`;
    const baseArtDir =
      this.options.artifactBaseDir ?? path.join(os.tmpdir(), 'nexaforge-mock-artifacts');
    const artifactDir = path.join(baseArtDir, session.sessionId, executionId);
    fs.mkdirSync(artifactDir, { recursive: true });

    // Build real shell-free Node subprocess script so PID, pidStartedAt, streaming, and S6 cancellation are 100% genuine
    const childPayload = this.buildChildScriptPayload(scenario);
    const childJs = [
      'let raw = "";',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (c) => { raw += c; });',
      'process.stdin.on("end", () => {',
      '  const cfg = JSON.parse(raw);',
      '  for (const line of cfg.stdoutLines) { process.stdout.write(line + "\\n"); }',
      '  for (const errLine of cfg.stderrLines) { process.stderr.write(errLine + "\\n"); }',
      '  if (cfg.delayMs > 0) {',
      '    const t = setTimeout(() => { process.exit(cfg.exitCode); }, cfg.delayMs);',
      '    process.on("SIGTERM", () => { clearTimeout(t); process.exit(130); });',
      '    process.on("SIGINT", () => { clearTimeout(t); process.exit(130); });',
      '  } else {',
      '    process.exit(cfg.exitCode);',
      '  }',
      '});',
    ].join(' ');

    const spawned = safeSpawn({
      binary: 'node',
      args: ['-e', childJs],
      cwd: worktreeRoot,
      workspaceRoot: worktreeRoot,
      stdin: JSON.stringify(childPayload),
    });
    if (!spawned.ok) {
      return spawned;
    }

    const handle = ExecutionHandle.parse({
      executionId,
      sessionId: session.sessionId,
      pid: spawned.value.pid,
      pidStartedAt: spawned.value.pidStartedAt,
    });

    let resolveCompletion!: () => void;
    const completionPromise = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });

    const execState: MockExecutionState = {
      handle,
      session: sessionState,
      prompt: req.prompt,
      artifactDir,
      startedAtMs: Date.now(),
      endedAtMs: null,
      chunks: [],
      nextSeq: 0,
      stdoutBuffer: [],
      stderrBuffer: [],
      finalMessage: childPayload.finalMessage,
      exitCode: null,
      exitSignal: null,
      cancelled: false,
      spawnHandle: spawned.value,
      completionPromise,
      listeners: new Set(),
      done: false,
      artifactsCache: null,
    };

    const notifyListeners = (): void => {
      for (const listener of execState.listeners) {
        listener();
      }
      execState.listeners.clear();
    };

    spawned.value.child.stdout.on('data', (buf: Buffer) => {
      const text = buf.toString('utf8');
      execState.stdoutBuffer.push(text);
      execState.chunks.push(createOutputChunk(execState.nextSeq, 'stdout', text));
      execState.nextSeq += 1;
      notifyListeners();
    });

    spawned.value.child.stderr.on('data', (buf: Buffer) => {
      const text = buf.toString('utf8');
      execState.stderrBuffer.push(text);
      execState.chunks.push(createOutputChunk(execState.nextSeq, 'stderr', text));
      execState.nextSeq += 1;
      notifyListeners();
    });

    spawned.value.child.on('close', (code, signal) => {
      execState.exitCode = code;
      execState.exitSignal = signal;
      execState.endedAtMs = Date.now();
      execState.done = true;
      notifyListeners();
      resolveCompletion();
    });

    this.executions.set(executionId, execState);

    if (execOpts?.signal) {
      if (execOpts.signal.aborted) {
        await this.cancelExecution(handle, { graceful: true, graceMs: 1_000 });
      } else {
        execOpts.signal.addEventListener(
          'abort',
          () => {
            void this.cancelExecution(handle, { graceful: true, graceMs: 1_000 });
          },
          { once: true },
        );
      }
    }

    // S3: If crash_nonzero and not deferred, await process exit and return E_PROCESS_CRASHED
    if (scenario.kind === 'crash_nonzero' && !scenario.deferFailureToWait) {
      await completionPromise;
      return err(
        createNexaError(
          'E_PROCESS_CRASHED',
          `Mock agent process crashed with non-zero exit code ${String(execState.exitCode ?? scenario.exitCode)}`,
          {
            retriable: true,
            details: {
              adapterId: 'mock',
              executionId,
              exitCode: execState.exitCode ?? scenario.exitCode,
              stderr: execState.stderrBuffer.join('').trim(),
            },
          },
        ),
      );
    }

    // For fast non-delayed tasks, wait for first output/completion (<50ms) so deterministic artifacts are ready immediately
    if (scenario.kind !== 'delay_cancellable') {
      await completionPromise;
    }

    return ok(handle);
  }

  private buildChildScriptPayload(scenario: MockScriptedScenario): {
    readonly stdoutLines: readonly string[];
    readonly stderrLines: readonly string[];
    readonly exitCode: number;
    readonly delayMs: number;
    readonly finalMessage: string | null;
  } {
    switch (scenario.kind) {
      case 'write_files':
        return {
          stdoutLines: scenario.stdoutLines,
          stderrLines: [],
          exitCode: 0,
          delayMs: 0,
          finalMessage: scenario.finalMessage,
        };
      case 'apply_patch':
        return {
          stdoutLines: scenario.stdoutLines,
          stderrLines: [],
          exitCode: 0,
          delayMs: 0,
          finalMessage: scenario.finalMessage,
        };
      case 'exit_zero_without_fix':
        return {
          stdoutLines: [scenario.claimedMessage],
          stderrLines: [],
          exitCode: 0,
          delayMs: 0,
          finalMessage: scenario.claimedMessage,
        };
      case 'out_of_scope_touch':
        return {
          stdoutLines: scenario.stdoutLines,
          stderrLines: [],
          exitCode: 0,
          delayMs: 0,
          finalMessage: `Touched ${scenario.targetPath}`,
        };
      case 'crash_nonzero':
        return {
          stdoutLines: [],
          stderrLines: [scenario.stderrMessage],
          exitCode: scenario.exitCode,
          delayMs: 0,
          finalMessage: null,
        };
      case 'delay_cancellable':
        return {
          stdoutLines: [scenario.initialChunk],
          stderrLines: [],
          exitCode: 0,
          delayMs: scenario.delayMs,
          finalMessage: 'Delayed mock task finished without cancellation.',
        };
      case 'quota_exhausted':
        return {
          stdoutLines: [],
          stderrLines: [scenario.providerMessage],
          exitCode: 1,
          delayMs: 0,
          finalMessage: null,
        };
    }
  }

  public async *streamOutput(exec: ExecutionHandle): AsyncIterable<OutputChunk> {
    const state = this.executions.get(exec.executionId);
    if (!state) {
      return;
    }

    let cursor = 0;
    while (true) {
      while (cursor < state.chunks.length) {
        const item = state.chunks[cursor];
        cursor += 1;
        if (item) {
          yield item;
        }
      }
      if (state.done) {
        break;
      }
      await new Promise<void>((resolve) => {
        state.listeners.add(resolve);
      });
    }
  }

  public async cancelExecution(
    exec: ExecutionHandle,
    opts: { graceful: boolean; graceMs: number },
  ): Promise<Result<CancelResult, NexaError>> {
    const state = this.executions.get(exec.executionId);
    if (!state) {
      return err(
        createNexaError('E_NOT_FOUND', `Unknown execution '${exec.executionId}'`, {
          retriable: false,
        }),
      );
    }

    if (state.done || !state.spawnHandle) {
      return ok(
        CancelResult.parse({
          terminated: true,
          killedPids: [],
          method: 'ALREADY_EXITED',
        }),
      );
    }

    state.cancelled = true;
    const termRes = await state.spawnHandle.terminate({
      graceful: opts.graceful,
      graceMs: opts.graceMs,
    });
    await state.completionPromise;

    if (!termRes.ok) {
      return termRes;
    }

    return ok(
      CancelResult.parse({
        terminated: termRes.value.terminated,
        killedPids: [...termRes.value.killedPids],
        method: termRes.value.method,
      }),
    );
  }

  public async collectArtifacts(
    exec: ExecutionHandle,
  ): Promise<Result<readonly ArtifactRef[], NexaError>> {
    const state = this.executions.get(exec.executionId);
    if (!state) {
      return err(
        createNexaError('E_NOT_FOUND', `Unknown execution '${exec.executionId}'`, {
          retriable: false,
        }),
      );
    }

    await state.completionPromise;
    if (state.artifactsCache !== null) {
      return ok(state.artifactsCache);
    }

    const artifacts: ArtifactRef[] = [];

    const stdoutArt = writeTextArtifact({
      artifactRootDir: state.artifactDir,
      relativeFileName: 'stdout.log',
      content: state.stdoutBuffer.join(''),
      kind: 'STDOUT',
    });
    if (!stdoutArt.ok) return stdoutArt;
    artifacts.push(stdoutArt.value);

    if (state.stderrBuffer.length > 0) {
      const stderrArt = writeTextArtifact({
        artifactRootDir: state.artifactDir,
        relativeFileName: 'stderr.log',
        content: state.stderrBuffer.join(''),
        kind: 'STDERR',
      });
      if (!stderrArt.ok) return stderrArt;
      artifacts.push(stderrArt.value);
    }

    if (state.finalMessage !== null && !state.cancelled && state.exitCode === 0) {
      const finalArt = writeTextArtifact({
        artifactRootDir: state.artifactDir,
        relativeFileName: 'final-message.txt',
        content: state.finalMessage,
        kind: 'FINAL_MESSAGE',
      });
      if (!finalArt.ok) return finalArt;
      artifacts.push(finalArt.value);
    }

    state.artifactsCache = artifacts;
    return ok(artifacts);
  }

  public async reportCapabilities(): Promise<CapabilityReport> {
    return buildCapabilityReport({
      adapterId: 'mock',
      adapterVersion: '0.1.0',
      toolVersion: `nexaforge-mock/0.1.0 (DEMO/TEST)`,
      networkEgress: 'NONE',
      capabilities: {
        nonInteractiveExecution: {
          status: 'SUPPORTED',
          note: 'Deterministic local Node subprocess runner (DEMO/TEST ONLY).',
        },
        streamingOutput: {
          status: 'SUPPORTED',
          note: 'Live stdout/stderr OutputChunk stream.',
        },
        structuredEvents: {
          status: 'SUPPORTED',
          note: 'Deterministic chunk sequencing.',
        },
        cancellation: {
          status: 'SUPPORTED',
          note: 'AbortSignal and OS process-tree termination via SafeSpawnHandle.',
        },
        sessionResume: {
          status: 'SUPPORTED',
          note: 'In-memory session tracking.',
        },
        modelSelection: {
          status: 'PARTIAL',
          note: 'Accepts model identifier for routing tests; deterministic behavior is scripted.',
        },
        workingDirectory: {
          status: 'SUPPORTED',
          note: 'Confined to StartSessionRequest.worktreePath via resolveInside.',
        },
        nativeSandbox: {
          status: 'UNSUPPORTED',
          note: 'Mock adapter relies on NexaForge workspace/sandbox layer.',
        },
        nativeWorktree: {
          status: 'UNSUPPORTED',
          note: 'Worktrees are managed by @nexaforge/workspace.',
        },
        toolPermissionControl: {
          status: 'SUPPORTED',
          note: 'Respects StartSessionRequest.grantedPermissions.',
        },
        structuredFinalOutput: {
          status: 'SUPPORTED',
          note: 'Emits FINAL_MESSAGE artifact with SHA-256 digest.',
        },
        usageReporting: {
          status: 'PARTIAL',
          note: 'Reports ESTIMATED or UNKNOWN usage provenance (never fabricated MEASURED).',
        },
        costReporting: {
          status: 'UNSUPPORTED',
          note: 'Mock adapter incurs zero provider cost.',
        },
        artifactCollection: {
          status: 'SUPPORTED',
          note: 'Collects SHA-256 verified STDOUT, STDERR, and FINAL_MESSAGE artifacts.',
        },
        healthCheck: {
          status: 'SUPPORTED',
          note: 'Reports production-guard and simulated quota status.',
        },
        quotaReporting: {
          status: 'SUPPORTED',
          note: 'Supports simulated E_QUOTA_EXHAUSTED state for S5 fallback tests.',
        },
      },
    });
  }

  public async getUsage(exec: ExecutionHandle): Promise<Result<UsageRecord, NexaError>> {
    const state = this.executions.get(exec.executionId);
    if (!state) {
      return err(
        createNexaError('E_NOT_FOUND', `Unknown execution '${exec.executionId}'`, {
          retriable: false,
        }),
      );
    }

    await state.completionPromise;
    const wallMs = Math.max(0, (state.endedAtMs ?? Date.now()) - state.startedAtMs);
    if (state.session.usageMode === 'UNKNOWN') {
      return ok(unknownUsage(wallMs));
    }
    return ok(
      estimateUsageFromText({
        inputText: state.prompt,
        outputText: state.stdoutBuffer.join(''),
        wallMs,
        costUsd: 0,
      }),
    );
  }

  public async getHealthStatus(): Promise<HealthStatus> {
    if (!this.isAllowed()) {
      return HealthStatus.parse({
        status: 'UNAVAILABLE',
        reasons: [
          'DEMO/TEST ONLY — blocked in production unless allowMock: true or NEXAFORGE_ENV=test|demo',
        ],
        quota: { state: 'UNKNOWN', resetsAt: null },
        checkedAt: nowIso(),
      });
    }

    if (this.quotaExhaustedUntilIso !== null) {
      return HealthStatus.parse({
        status: 'DEGRADED',
        reasons: ['DEMO/TEST mock adapter in simulated quota exhaustion state (S5)'],
        quota: { state: 'EXHAUSTED', resetsAt: this.quotaExhaustedUntilIso },
        checkedAt: nowIso(),
      });
    }

    return HealthStatus.parse({
      status: 'HEALTHY',
      reasons: [MockAgentAdapter.LABEL],
      quota: { state: 'OK', resetsAt: null },
      checkedAt: nowIso(),
    });
  }

  /**
   * Diagnostic inspection helper for integration tests (CE-2/CE-4/CE-6/S1-S6).
   */
  public async inspectExecutionOutcome(exec: ExecutionHandle): Promise<
    Result<
      {
        readonly exitCode: number | null;
        readonly exitSignal: string | null;
        readonly cancelled: boolean;
        readonly mappedOutcome: MappedAttemptOutcome;
      },
      NexaError
    >
  > {
    const state = this.executions.get(exec.executionId);
    if (!state) {
      return err(createNexaError('E_NOT_FOUND', `Unknown execution '${exec.executionId}'`));
    }
    await state.completionPromise;
    return ok({
      exitCode: state.exitCode,
      exitSignal: state.exitSignal,
      cancelled: state.cancelled,
      mappedOutcome: mapExitToAttemptOutcome({
        exitCode: state.exitCode,
        signal: state.exitSignal,
        cancelled: state.cancelled,
      }),
    });
  }
}

export function createMockAdapter(options: MockAdapterOptions = {}): MockAgentAdapter {
  return new MockAgentAdapter(options);
}
