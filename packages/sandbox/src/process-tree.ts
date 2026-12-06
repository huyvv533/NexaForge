// SPDX-License-Identifier: Apache-2.0
import { execFile, type ChildProcess } from 'node:child_process';
import { resolveSystem32Exe, resolveWindowsPowerShellExe } from './win-paths.js';

export type KillMethod =
  | 'TASKKILL_TREE'
  | 'TASKKILL_TREE_FORCE'
  | 'SIGTERM_PGID'
  | 'SIGKILL_PGID'
  | 'ALREADY_EXITED'
  | 'INVALID_PID';

export interface KillTreeResult {
  readonly terminated: boolean;
  readonly rootPid: number;
  readonly killedPids: readonly number[];
  readonly method: KillMethod;
  readonly warning: string | null;
}

export interface TerminateTreeOptions {
  readonly graceful?: boolean;
  readonly graceMs?: number;
  readonly expectedStartTimeMs?: number;
  readonly platformOverride?: NodeJS.Platform;
  readonly signalOverride?: (pid: number, signal: NodeJS.Signals) => void;
  readonly isAliveOverride?: (pid: number) => boolean;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function isValidTargetPid(pid: number, platform: NodeJS.Platform = process.platform): boolean {
  if (!Number.isSafeInteger(pid)) {
    return false;
  }
  // Windows PID 0 = System Idle, PID 4 = System; POSIX PID <= 1 = init/process-group hazard (SC-PROC-01).
  return platform === 'win32' ? pid > 4 : pid > 1;
}

/**
 * Checks if an OS process is currently alive (`process.kill(pid, 0)`).
 * `EPERM` means the process exists under another security context; `ESRCH` means dead.
 */
export function isProcessAlive(pid: number): boolean {
  if (!isValidTargetPid(pid)) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === 'EPERM';
  }
}

/** Runs the platform's process start-time query; resolves raw stdout, or `null` if the query failed. */
function queryProcessStartRaw(pid: number, platform: NodeJS.Platform): Promise<string | null> {
  // `pid` is a validated safe integer before it is ever interpolated (`SC-PROC-01`).
  const [file, args] =
    platform === 'win32'
      ? [
          resolveWindowsPowerShellExe(),
          [
            '-NoLogo',
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${String(pid)}' -ErrorAction SilentlyContinue; if ($p -and $p.CreationDate) { [DateTimeOffset]$dto = $p.CreationDate; Write-Output $dto.ToUnixTimeMilliseconds() }`,
          ],
        ]
      : ['/bin/ps', ['-o', 'lstart=', '-p', String(pid)]];
  return new Promise((resolve) => {
    execFile(file, args, { shell: false, windowsHide: true, timeout: 5_000, maxBuffer: 65_536 }, (error, stdout) => {
      resolve(error === null ? String(stdout) : null);
    });
  });
}

/** Parses start-time query output: epoch milliseconds on Windows, an `lstart` date string on POSIX. */
export function parseProcessStartTime(raw: string | null, platform: NodeJS.Platform): number | null {
  const trimmed = (raw ?? '').trim();
  if (trimmed.length === 0) {
    return null;
  }
  const parsed = platform === 'win32' ? Number(trimmed) : Date.parse(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Queries the OS start timestamp (epoch ms) of `pid` for orphan PID-reuse defense (`SC-PROC-01`).
 * Returns `null` if the process no longer exists or cannot be inspected.
 */
export async function getProcessStartTime(
  pid: number,
  opts?: {
    readonly platformOverride?: NodeJS.Platform;
    readonly execPsOverride?: (pid: number) => Promise<string | null>;
  },
): Promise<number | null> {
  const platform = opts?.platformOverride ?? process.platform;
  if (!isValidTargetPid(pid, platform)) {
    return null;
  }
  const query = opts?.execPsOverride ?? ((p: number) => queryProcessStartRaw(p, platform));
  return parseProcessStartTime(await query(pid), platform);
}

/**
 * Parses killed PIDs reported by `taskkill.exe` stdout lines (e.g. `"PID 12345"`).
 */
export function parseTaskkillTerminatedPids(output: string, rootPid: number): number[] {
  const pids = new Set<number>();
  const regex = /\bPID\s+(\d+)\b/gi;
  let match: RegExpExecArray | null = regex.exec(output);
  while (match !== null) {
    const pid = Number(match[1]);
    if (Number.isSafeInteger(pid) && pid > 4) {
      pids.add(pid);
    }
    match = regex.exec(output);
  }
  if (pids.size === 0 && isValidTargetPid(rootPid, 'win32')) {
    pids.add(rootPid);
  }
  return [...pids];
}

function execTaskkill(pid: number, force: boolean): Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}> {
  const taskkillExe = resolveSystem32Exe('taskkill.exe');
  const args = force ? ['/PID', String(pid), '/T', '/F'] : ['/PID', String(pid), '/T'];
  return new Promise((resolve) => {
    execFile(
      taskkillExe,
      args,
      { shell: false, windowsHide: true, timeout: 10_000, maxBuffer: 524_288 },
      (error, stdout, stderr) => {
        resolve({
          // taskkill exit 128 = "process not found"; a spawn failure (string code) counts as exit 1.
          exitCode: error === null ? 0 : typeof error.code === 'number' ? error.code : 1,
          stdout: String(stdout),
          stderr: String(stderr),
        });
      },
    );
  });
}

async function waitForProcessExit(
  pid: number,
  child: ChildProcess | null,
  timeoutMs: number,
): Promise<boolean> {
  if (child && (child.exitCode !== null || child.signalCode !== null)) {
    return true;
  }
  if (!isProcessAlive(pid)) {
    return true;
  }

  const deadline = Date.now() + Math.max(50, timeoutMs);
  if (child) {
    const exitPromise = new Promise<boolean>((resolve) => {
      const onExit = (): void => {
        resolve(true);
      };
      child.once('exit', onExit);
      setTimeout(() => {
        child.removeListener('exit', onExit);
        resolve(child.exitCode !== null || child.signalCode !== null || !isProcessAlive(pid));
      }, Math.max(50, timeoutMs));
    });
    return exitPromise;
  }

  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      return true;
    }
    await sleepMs(25);
  }
  return !isProcessAlive(pid);
}

/**
 * Terminates a child process and its entire descendant tree (`SC-PROC-01`, `CE-4`, `CE-6`).
 * - Windows: verifies process is still live (`child.exitCode === null`), optionally attempts
 *   graceful `taskkill /PID <pid> /T`, then escalates to `taskkill /PID <pid> /T /F`.
 * - POSIX: signals process group `-pid` (`SIGTERM` -> grace -> `SIGKILL`).
 */
export async function terminateProcessTree(
  childOrPid: ChildProcess | number,
  opts?: TerminateTreeOptions,
): Promise<KillTreeResult> {
  const platform = opts?.platformOverride ?? process.platform;
  const checkAlive = opts?.isAliveOverride ?? isProcessAlive;
  const child = typeof childOrPid === 'number' ? null : childOrPid;
  const pid = typeof childOrPid === 'number' ? childOrPid : (childOrPid.pid ?? -1);

  if (!isValidTargetPid(pid, platform)) {
    return {
      terminated: false,
      rootPid: pid,
      killedPids: [],
      method: 'INVALID_PID',
      warning: `Refusing to signal invalid or system PID: ${String(pid)}`,
    };
  }

  // SC-PROC-01 PID-reuse guard: never call taskkill if our ChildProcess already exited.
  if (child && (child.exitCode !== null || child.signalCode !== null)) {
    return {
      terminated: true,
      rootPid: pid,
      killedPids: [],
      method: 'ALREADY_EXITED',
      warning: null,
    };
  }

  if (!child && !checkAlive(pid)) {
    return {
      terminated: true,
      rootPid: pid,
      killedPids: [],
      method: 'ALREADY_EXITED',
      warning: null,
    };
  }

  // Optional start-time verification for crash-recovery orphan sweeps (`SC-PROC-01`).
  if (!child && opts?.expectedStartTimeMs !== undefined) {
    const actualStartMs = await getProcessStartTime(pid, { platformOverride: platform });
    if (actualStartMs !== null && Math.abs(actualStartMs - opts.expectedStartTimeMs) > 5_000) {
      return {
        terminated: false,
        rootPid: pid,
        killedPids: [],
        method: 'ALREADY_EXITED',
        warning: `PID ${String(pid)} start time drifted from recorded start time; skipping kill to prevent PID-reuse collateral damage.`,
      };
    }
  }

  const graceful = opts?.graceful ?? false;
  const graceMs = Math.max(0, opts?.graceMs ?? (graceful ? 1_500 : 0));

  if (platform === 'win32') {
    const collectedPids = new Set<number>();

    if (graceful && graceMs > 0) {
      const softRes = await execTaskkill(pid, false);
      for (const p of parseTaskkillTerminatedPids(`${softRes.stdout}\n${softRes.stderr}`, pid)) {
        collectedPids.add(p);
      }
      const exitedGracefully = await waitForProcessExit(pid, child, graceMs);
      if (exitedGracefully) {
        return {
          terminated: true,
          rootPid: pid,
          killedPids: [...collectedPids],
          method: 'TASKKILL_TREE',
          warning: null,
        };
      }
    }

    let forceRes = await execTaskkill(pid, true);
    for (const p of parseTaskkillTerminatedPids(`${forceRes.stdout}\n${forceRes.stderr}`, pid)) {
      collectedPids.add(p);
    }

    let dead = await waitForProcessExit(pid, child, 2_500);
    if (!dead && forceRes.exitCode !== 0 && forceRes.exitCode !== 128) {
      // SC-PROC-01 step 3: retry once after brief delay.
      await sleepMs(300);
      forceRes = await execTaskkill(pid, true);
      for (const p of parseTaskkillTerminatedPids(`${forceRes.stdout}\n${forceRes.stderr}`, pid)) {
        collectedPids.add(p);
      }
      dead = await waitForProcessExit(pid, child, 2_500);
    }

    return {
      terminated: dead,
      rootPid: pid,
      killedPids: [...collectedPids],
      method: 'TASKKILL_TREE_FORCE',
      warning: dead
        ? null
        : `taskkill /PID ${String(pid)} /T /F completed with exit ${String(forceRes.exitCode)}, process still reported alive.`,
    };
  }

  // POSIX process-group termination (`detached: true` sets pgid === pid).
  const sendSignal = opts?.signalOverride ?? ((target: number, sig: NodeJS.Signals) => process.kill(target, sig));
  const sendGroupOrPid = (sig: NodeJS.Signals): void => {
    try {
      sendSignal(-pid, sig);
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'ESRCH') {
        try {
          sendSignal(pid, sig);
        } catch {
          // Ignore ESRCH race on exit.
        }
      }
    }
  };

  const useSyntheticOverrides =
    opts?.isAliveOverride !== undefined || opts?.signalOverride !== undefined;

  const isPosixGroupAlive = (): boolean => {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      return code === 'EPERM';
    }
  };

  const waitCheck = async (ms: number): Promise<boolean> => {
    if (useSyntheticOverrides) {
      const end = Date.now() + Math.max(20, ms);
      while (Date.now() < end) {
        if (!checkAlive(pid)) return true;
        await sleepMs(15);
      }
      return !checkAlive(pid);
    }
    const deadline = Date.now() + Math.max(50, ms);
    const rootExited = await waitForProcessExit(pid, child, ms);
    if (!rootExited) {
      return false;
    }
    while (Date.now() < deadline) {
      if (!isPosixGroupAlive() && !isProcessAlive(pid)) {
        return true;
      }
      await sleepMs(15);
    }
    return !isPosixGroupAlive() && !isProcessAlive(pid);
  };

  if (graceful && graceMs > 0) {
    sendGroupOrPid('SIGTERM');
    const exitedOnTerm = await waitCheck(graceMs);
    if (exitedOnTerm) {
      return {
        terminated: true,
        rootPid: pid,
        killedPids: [pid],
        method: 'SIGTERM_PGID',
        warning: null,
      };
    }
  }

  sendGroupOrPid('SIGKILL');
  const exitedOnKill = await waitCheck(2_000);
  return {
    terminated: exitedOnKill,
    rootPid: pid,
    killedPids: [pid],
    method: 'SIGKILL_PGID',
    warning: exitedOnKill ? null : `SIGKILL sent to process group -${String(pid)}, process still alive.`,
  };
}
