// SPDX-License-Identifier: Apache-2.0
import {
  createNexaError,
  err,
  nowIso,
  ok,
  type IsolationMetadata,
  type IsolationTier,
  type NexaError,
  type Result,
} from '@nexaforge/contracts';
import {
  redactSecrets,
  resolveInside,
  safeSpawn,
  type RedactSecretsOptions,
  type ResolvedExecutable,
} from '@nexaforge/security';
import { assertNotElevated, type CheckElevationOptions } from './elevation.js';
import { getIsolationMetadata, probeContainerRuntime } from './isolation.js';
import { BoundedOutputCollector } from './output-buffer.js';
import { terminateProcessTree, type KillTreeResult } from './process-tree.js';

export type SupervisedOutcome = 'EXITED' | 'CRASHED' | 'TIMED_OUT' | 'CANCELLED';

export interface SupervisedStreamChunk {
  readonly seq: number;
  readonly stream: 'stdout' | 'stderr';
  readonly at: string;
  readonly data: string;
  readonly trust: 'UNTRUSTED_AGENT_OUTPUT';
}

export interface SupervisedRunRequest {
  readonly binary: string;
  readonly args?: readonly string[];
  readonly workspaceRoot: string;
  readonly cwd?: string;
  readonly stdinPrompt?: string | Uint8Array;
  readonly env?: Readonly<Record<string, string>>;
  readonly additionalAllowedEnvKeys?: readonly string[];
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly allowedBinaries?: readonly string[];
  readonly allowUnlistedBinary?: boolean;
  readonly allowCmdFallback?: boolean;
  readonly timeoutMs: number;
  readonly killGraceMs?: number;
  readonly maxOutputBytes?: number;
  readonly outputMode?: 'cap' | 'ring';
  readonly isolationTier?: IsolationTier;
  readonly allowElevated?: boolean;
  readonly taskId?: string;
  readonly runDir?: string;
  readonly signal?: AbortSignal;
  readonly onChunk?: (chunk: SupervisedStreamChunk) => void;
  readonly redactOpts?: RedactSecretsOptions;
  readonly elevationCheckOpts?: CheckElevationOptions;
}

export interface SupervisedExecutionResult {
  readonly outcome: SupervisedOutcome;
  readonly exitCode: number | null;
  readonly exitSignal: NodeJS.Signals | null;
  readonly pid: number | null;
  readonly pidStartedAt: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly durationMs: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutSha256: string;
  readonly stderrSha256: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly totalStdoutBytes: number;
  readonly totalStderrBytes: number;
  readonly redactionCount: number;
  readonly resolvedExecutable: ResolvedExecutable;
  readonly isolation: IsolationMetadata;
  readonly killResult: KillTreeResult | null;
  readonly error: NexaError | null;
}

export interface ActiveExecutionHandle {
  readonly pid: number | null;
  readonly pidStartedAt: string;
  readonly completion: Promise<SupervisedExecutionResult>;
  cancel(graceMs?: number): Promise<KillTreeResult>;
}

const MAX_ALLOWED_TIMEOUT_MS = 4 * 60 * 60 * 1_000; // 4 hours hard ceiling (`SC-PROC-02`)

/**
 * `ProcessSupervisor` implements `T1_RESTRICTED_ENV` subprocess execution (`SC-CMD`, `SC-PROC`, `SC-SBX`):
 * - Enforces non-elevated execution by default (`SC-PROC-03`).
 * - Confines `cwd` strictly inside `workspaceRoot` via `resolveInside` (`SC-PATH-01`).
 * - Spawns exclusively via `@nexaforge/security#safeSpawn` (`shell: false`, sanitized env allowlist).
 * - Streams stdin prompts safely and closes stdin immediately (`SC-PROC-06`).
 * - Captures bounded, secret-redacted stdout/stderr streams (`SC-PROC-04`, `SC-SECRET-03`).
 * - Reliably kills entire descendant process trees on timeout, cancellation, or shutdown (`CE-4`, `CE-6`).
 */
export class ProcessSupervisor {
  private readonly activeHandles = new Set<{
    cancel: (graceMs?: number) => Promise<KillTreeResult>;
  }>();

  public get activeCount(): number {
    return this.activeHandles.size;
  }

  public async start(
    req: SupervisedRunRequest,
  ): Promise<Result<ActiveExecutionHandle, NexaError>> {
    if (!Number.isFinite(req.timeoutMs) || req.timeoutMs <= 0 || req.timeoutMs > MAX_ALLOWED_TIMEOUT_MS) {
      return err(
        createNexaError(
          'E_VALIDATION',
          `Invalid timeoutMs (${String(req.timeoutMs)}); must be in (0, ${String(MAX_ALLOWED_TIMEOUT_MS)}].`,
          { details: { timeoutMs: req.timeoutMs } },
        ),
      );
    }

    const tier: IsolationTier = req.isolationTier ?? 'T1_RESTRICTED_ENV';
    if (tier === 'T2_CONTAINER' || tier === 'T3_OS_SANDBOX') {
      // Only T0/T1 (host process + worktree) are executable in Wave 1. Running a T2/T3 request on the host
      // would be a silent downgrade, which SC-SBX-03 forbids — refuse with an honest reason instead.
      return err(
        createNexaError(
          'E_ADAPTER_UNSUPPORTED',
          `${tier} execution is not implemented in Wave 1; refusing to run on the host instead (SC-SBX-03). ${getIsolationMetadata(tier, tier === 'T2_CONTAINER' ? await probeContainerRuntime() : undefined).warning}`,
          { retriable: false, details: { tier } },
        ),
      );
    }

    if (!(req.allowElevated ?? false)) {
      const elev = await assertNotElevated(req.elevationCheckOpts);
      if (!elev.ok) {
        return elev;
      }
    }

    // Explicit cwd confinement check inside workspaceRoot (`SC-PATH-01`).
    const targetCwd = req.cwd ?? '.';
    const resolvedCwd = resolveInside(req.workspaceRoot, targetCwd, {
      mustExist: true,
      allowRoot: true,
      allowContainedSymlinkRead: false,
    });
    if (!resolvedCwd.ok) {
      return resolvedCwd;
    }

    if (req.signal?.aborted) {
      return err(
        createNexaError('E_CANCELLED', 'Task execution was already cancelled before process spawn.', {
          retriable: false,
        }),
      );
    }

    const spawned = safeSpawn({
      binary: req.binary,
      args: req.args,
      cwd: resolvedCwd.value,
      workspaceRoot: req.workspaceRoot,
      env: req.env,
      additionalAllowedEnvKeys: req.additionalAllowedEnvKeys,
      baseEnv: req.baseEnv,
      allowedBinaries: req.allowedBinaries,
      allowUnlistedBinary: req.allowUnlistedBinary,
      allowCmdFallback: req.allowCmdFallback,
      stdin: req.stdinPrompt,
      taskId: req.taskId,
      runDir: req.runDir,
    });

    if (!spawned.ok) {
      return spawned;
    }

    const handle = spawned.value;
    const child = handle.child;
    const startedMs = Date.now();
    const startedAt = nowIso(startedMs);
    const isolation = getIsolationMetadata(tier);

    const stdoutCollector = new BoundedOutputCollector({
      maxBytes: req.maxOutputBytes,
      redactOpts: req.redactOpts,
      mode: req.outputMode ?? 'cap',
    });
    const stderrCollector = new BoundedOutputCollector({
      maxBytes: req.maxOutputBytes,
      redactOpts: req.redactOpts,
      mode: req.outputMode ?? 'cap',
    });

    let chunkSeq = 0;
    let timedOut = false;
    let cancelled = false;
    let killPromise: Promise<KillTreeResult> | null = null;
    let lastKillResult: KillTreeResult | null = null;

    const emitLiveChunk = (stream: 'stdout' | 'stderr', raw: Buffer): void => {
      const collector = stream === 'stdout' ? stdoutCollector : stderrCollector;
      collector.push(raw);
      if (req.onChunk) {
        const redacted = redactSecrets(raw.toString('utf8'), req.redactOpts);
        req.onChunk({
          seq: chunkSeq++,
          stream,
          at: nowIso(),
          data: redacted.text,
          trust: 'UNTRUSTED_AGENT_OUTPUT',
        });
      }
    };

    child.stdout.on('data', (buf: Buffer) => {
      emitLiveChunk('stdout', buf);
    });
    child.stderr.on('data', (buf: Buffer) => {
      emitLiveChunk('stderr', buf);
    });

    const triggerTermination = (
      reason: 'timeout' | 'cancel',
      graceMs: number,
    ): Promise<KillTreeResult> => {
      if (reason === 'timeout' && !cancelled) {
        timedOut = true;
      } else if (reason === 'cancel' && !timedOut) {
        cancelled = true;
      }
      if (killPromise === null) {
        killPromise = terminateProcessTree(child, {
          graceful: graceMs > 0,
          graceMs,
        }).then((res) => {
          lastKillResult = res;
          return res;
        });
      }
      return killPromise;
    };

    const defaultGraceMs = req.killGraceMs ?? 500;
    const timeoutTimer = setTimeout(() => {
      void triggerTermination('timeout', defaultGraceMs);
    }, req.timeoutMs);

    const onAbort = (): void => {
      void triggerTermination('cancel', defaultGraceMs);
    };
    if (req.signal) {
      req.signal.addEventListener('abort', onAbort, { once: true });
    }

    const trackerEntry = {
      cancel: (graceMs: number = defaultGraceMs) => triggerTermination('cancel', graceMs),
    };
    this.activeHandles.add(trackerEntry);

    const completion = new Promise<SupervisedExecutionResult>((resolve) => {
      let spawnError: Error | null = null;

      child.once('error', (errObj: Error) => {
        spawnError = errObj;
      });

      // Wait for `close` so stdout/stderr pipes flush completely and file handles release on Windows (`CE-4`).
      child.once('close', (exitCode: number | null, exitSignal: NodeJS.Signals | null) => {
        clearTimeout(timeoutTimer);
        req.signal?.removeEventListener('abort', onAbort);
        this.activeHandles.delete(trackerEntry);

        const finalizeAfterKill = async (): Promise<void> => {
          // terminateProcessTree never rejects; awaiting it guarantees killResult reflects the final tree state.
          lastKillResult = killPromise === null ? lastKillResult : await killPromise;
          const killedPids = lastKillResult?.killedPids ?? [];

          const outFinal = stdoutCollector.finalize();
          const errFinal = stderrCollector.finalize();
          const endedMs = Date.now();
          const durationMs = Math.max(0, endedMs - startedMs);

          let outcome: SupervisedOutcome;
          let errorPayload: NexaError | null = null;

          if (cancelled) {
            outcome = 'CANCELLED';
            errorPayload = createNexaError('E_CANCELLED', 'Subprocess execution cancelled.', {
              retriable: false,
              details: {
                pid: handle.pid,
                durationMs,
                killedPids,
              },
            });
          } else if (timedOut) {
            outcome = 'TIMED_OUT';
            errorPayload = createNexaError(
              'E_TIMEOUT',
              `Subprocess exceeded timeout of ${String(req.timeoutMs)} ms and process tree was terminated.`,
              {
                retriable: true,
                details: {
                  pid: handle.pid,
                  timeoutMs: req.timeoutMs,
                  durationMs,
                  killedPids,
                },
              },
            );
          } else if (spawnError !== null || exitCode !== 0 || exitSignal !== null) {
            outcome = 'CRASHED';
            errorPayload = createNexaError(
              'E_PROCESS_CRASHED',
              spawnError
                ? `Subprocess error: ${spawnError.message}`
                : `Subprocess exited abnormally (code=${String(exitCode)}, signal=${String(exitSignal)}).`,
              {
                retriable: true,
                details: {
                  pid: handle.pid,
                  exitCode,
                  exitSignal,
                },
              },
            );
          } else {
            outcome = 'EXITED';
          }

          resolve({
            outcome,
            exitCode,
            exitSignal,
            pid: handle.pid,
            pidStartedAt: handle.pidStartedAt,
            startedAt,
            endedAt: nowIso(endedMs),
            durationMs,
            stdout: outFinal.text,
            stderr: errFinal.text,
            stdoutSha256: outFinal.sha256,
            stderrSha256: errFinal.sha256,
            stdoutTruncated: outFinal.truncated,
            stderrTruncated: errFinal.truncated,
            totalStdoutBytes: outFinal.totalBytesObserved,
            totalStderrBytes: errFinal.totalBytesObserved,
            redactionCount: outFinal.redactionCount + errFinal.redactionCount,
            resolvedExecutable: handle.resolved,
            isolation,
            killResult: lastKillResult,
            error: errorPayload,
          });
        };

        void finalizeAfterKill();
      });
    });

    return ok({
      pid: handle.pid,
      pidStartedAt: handle.pidStartedAt,
      completion,
      cancel: trackerEntry.cancel,
    });
  }

  /**
   * Convenience one-shot helper awaiting subprocess completion.
   */
  public async run(
    req: SupervisedRunRequest,
  ): Promise<Result<SupervisedExecutionResult, NexaError>> {
    const started = await this.start(req);
    if (!started.ok) {
      return started;
    }
    const result = await started.value.completion;
    return ok(result);
  }

  /**
   * Terminates every live subprocess tree tracked by this supervisor (`SC-PROC-01` shutdown hook).
   */
  public async shutdownAll(graceMs = 500): Promise<readonly KillTreeResult[]> {
    const entries = [...this.activeHandles];
    return Promise.all(entries.map((entry) => entry.cancel(graceMs)));
  }
}
