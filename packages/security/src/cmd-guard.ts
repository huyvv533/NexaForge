import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { NexaError, Result } from '@nexaforge/contracts';
import { buildChildEnv, filterSafePathEntries } from './env-guard.js';
import { err, makeSecurityError, ok } from './errors.js';
import { isContainedPath, resolveInside, stripWindowsExtendedPrefix } from './path-guard.js';

export const DEFAULT_ALLOWED_BINARIES = [
  'git',
  'node',
  'pnpm',
  'npm',
  'yarn',
  'corepack',
  'codex',
  'agy',
  'claude',
  'gemini',
  'opencode',
  'cursor',
  'cursor-agent',
  'ollama',
  'taskkill',
  'whoami',
] as const;

const SAFE_ARG_FORBIDDEN_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;
const CMD_UNSAFE_ARG_RE = /["%!^&|<>()`\r\n\x00-\x1F\x7F]/;
const GIT_REF_ALLOWED_RE = /^[A-Za-z0-9._/-]{1,200}$/;

export function assertSafeArg(
  arg: string,
  opts: { readonly disallowLeadingDash?: boolean; readonly maxLength?: number } = {},
): Result<string, NexaError> {
  const maxLen = opts.maxLength ?? 32_768;
  if (arg.length > maxLen) {
    return err(makeSecurityError('E_VALIDATION', `Command argument exceeds maximum length (${maxLen})`));
  }
  if (SAFE_ARG_FORBIDDEN_RE.test(arg)) {
    return err(makeSecurityError('E_PERMISSION_DENIED', 'Argument contains NUL or control character'));
  }
  if (opts.disallowLeadingDash && arg.startsWith('-')) {
    return err(
      makeSecurityError('E_PERMISSION_DENIED', `Positional value '${arg}' must not start with '-'`, { arg }),
    );
  }
  return ok(arg);
}

export function assertCmdSafeArg(arg: string): Result<string, NexaError> {
  if (arg.length > 8192) {
    return err(makeSecurityError('E_VALIDATION', 'cmd.exe fallback argument exceeds 8192 characters'));
  }
  if (CMD_UNSAFE_ARG_RE.test(arg)) {
    return err(
      makeSecurityError(
        'E_PERMISSION_DENIED',
        'Argument contains Windows cmd.exe metacharacter and cannot use .cmd fallback',
      ),
    );
  }
  return ok(arg);
}

export function validateGitRef(ref: string): Result<string, NexaError> {
  if (
    !GIT_REF_ALLOWED_RE.test(ref) ||
    ref.startsWith('-') ||
    ref.startsWith('/') ||
    ref.endsWith('/') ||
    ref.endsWith('.') ||
    ref.endsWith('.lock') ||
    ref.includes('..') ||
    ref.includes('//') ||
    ref.includes('@{')
  ) {
    return err(makeSecurityError('E_VALIDATION', `Invalid or unsafe Git reference '${ref}'`, { ref }));
  }
  return ok(ref);
}

export function buildHardenedGitArgs(
  repoRootReal: string,
  emptyHooksDir: string,
  subcommandArgs: readonly string[],
): Result<string[], NexaError> {
  for (const a of subcommandArgs) {
    const check = assertSafeArg(a);
    if (!check.ok) {
      return check;
    }
  }
  const leading = [
    '-c',
    'core.fsmonitor=false',
    '-c',
    `core.hooksPath=${emptyHooksDir}`,
    '-c',
    'core.sshCommand=',
    '-c',
    'protocol.file.allow=never',
    '-c',
    'protocol.ext.allow=never',
    '-c',
    'core.quotepath=false',
    '-c',
    'diff.external=',
    '-c',
    'core.pager=cat',
    '-c',
    'credential.helper=',
    '-c',
    `safe.directory=${repoRootReal}`,
  ];
  return ok([...leading, ...subcommandArgs]);
}

export interface UnwrappedCmdShim {
  readonly nodeExecutable: string;
  readonly scriptPath: string;
  readonly shimRealPath: string;
}

export function unwrapWindowsCmdShim(
  shimPath: string,
  excludedDirs: readonly string[] = [],
): Result<UnwrappedCmdShim, NexaError> {
  let shimRealPath: string;
  try {
    shimRealPath = stripWindowsExtendedPrefix(fs.realpathSync.native(shimPath));
    const st = fs.statSync(shimRealPath);
    if (!st.isFile() || st.size > 16_384) {
      return err(makeSecurityError('E_ADAPTER_UNSUPPORTED', 'Shim file is missing or exceeds 16 KiB'));
    }
  } catch {
    return err(makeSecurityError('E_ADAPTER_UNAVAILABLE', `Cannot inspect Windows shim: ${shimPath}`));
  }

  const content = fs.readFileSync(shimRealPath, 'utf8');
  const shimDir = path.dirname(shimRealPath);

  // Match npm / pnpm / corepack shim target patterns such as:
  //   "%dp0%\node_modules\@openai\codex\bin\codex.js"
  //   "%~dp0\..\pkg\bin\cli.cjs"
  //   "%dp0%\dist\cli.mjs"
  const scriptPattern = /"(%~?dp0%?[\\/][^"\r\n]+?\.(?:m|c)?js)"/gi;
  const matches: string[] = [];
  let match: RegExpExecArray | null = scriptPattern.exec(content);
  while (match !== null) {
    const captured = match[1];
    if (captured) {
      matches.push(captured);
    }
    match = scriptPattern.exec(content);
  }

  const rawTarget = matches[matches.length - 1];
  if (!rawTarget) {
    return err(
      makeSecurityError('E_ADAPTER_UNSUPPORTED', `Could not unwrap JS entrypoint from '${path.basename(shimPath)}'`),
    );
  }

  const relTarget = rawTarget
    .replace(/^%~?dp0%?[\\/]?/i, '')
    .split(/[\\/]+/)
    .filter((segment) => segment.length > 0)
    .join(path.sep);
  const expandedTarget = path.resolve(shimDir, relTarget);
  let scriptRealPath: string;
  try {
    scriptRealPath = stripWindowsExtendedPrefix(fs.realpathSync.native(expandedTarget));
    if (!fs.statSync(scriptRealPath).isFile()) {
      return err(makeSecurityError('E_ADAPTER_UNAVAILABLE', 'Unwrapped shim script is not a file'));
    }
  } catch {
    return err(
      makeSecurityError('E_ADAPTER_UNAVAILABLE', `Unwrapped shim target does not exist: ${expandedTarget}`),
    );
  }

  for (const ex of excludedDirs) {
    if (!ex) continue;
    try {
      const exReal = stripWindowsExtendedPrefix(fs.realpathSync.native(ex));
      if (isContainedPath(exReal, scriptRealPath, process.platform)) {
        return err(
          makeSecurityError('E_PERMISSION_DENIED', 'Refusing to unwrap shim pointing inside workspace directory'),
        );
      }
    } catch {
      // ignore missing excluded dir
    }
  }

  const siblingNode = path.join(shimDir, 'node.exe');
  let nodeExec = process.execPath;
  if (fs.existsSync(siblingNode)) {
    try {
      const sibReal = stripWindowsExtendedPrefix(fs.realpathSync.native(siblingNode));
      if (fs.statSync(sibReal).isFile()) {
        nodeExec = sibReal;
      }
    } catch {
      // fall back to process.execPath
    }
  }

  return ok({
    nodeExecutable: nodeExec,
    scriptPath: scriptRealPath,
    shimRealPath,
  });
}

export interface ResolveExecutableOptions {
  readonly allowedBinaries?: readonly string[];
  readonly allowUnlisted?: boolean;
  readonly allowCmdFallback?: boolean;
  readonly excludedDirs?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
}

export interface ResolvedExecutable {
  readonly requestedName: string;
  readonly executablePath: string;
  readonly prefixArgs: readonly string[];
  readonly originalResolvedPath: string;
  readonly kind: 'native' | 'unwrapped-node-shim' | 'cmd-fallback';
  readonly sha256: string | null;
}

function hashExecutableIfSmallEnough(filePath: string): string | null {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > 150 * 1024 * 1024) {
      return null;
    }
    const bytes = fs.readFileSync(filePath);
    return crypto.createHash('sha256').update(bytes).digest('hex');
  } catch {
    return null;
  }
}

export function resolveExecutable(
  binaryName: string,
  opts: ResolveExecutableOptions = {},
): Result<ResolvedExecutable, NexaError> {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const excludedDirs = opts.excludedDirs ?? [];

  if (!binaryName || SAFE_ARG_FORBIDDEN_RE.test(binaryName)) {
    return err(makeSecurityError('E_PERMISSION_DENIED', 'Invalid binary identifier'));
  }

  const lowerBin = binaryName.toLowerCase();
  if (lowerBin.endsWith('.ps1')) {
    return err(
      makeSecurityError(
        'E_ADAPTER_UNSUPPORTED',
        `PowerShell '.ps1' shims ('${binaryName}') are never executed during binary resolution`,
        { binaryName },
      ),
    );
  }

  const baseStem = path
    .basename(binaryName)
    .replace(/\.(exe|cmd|bat|com)$/i, '')
    .toLowerCase();
  const allowlist = new Set(
    (opts.allowedBinaries ?? DEFAULT_ALLOWED_BINARIES).map((b) =>
      b.replace(/\.(exe|cmd|bat|com)$/i, '').toLowerCase(),
    ),
  );

  if (!opts.allowUnlisted && !allowlist.has(baseStem)) {
    return err(
      makeSecurityError('E_PERMISSION_DENIED', `Binary '${binaryName}' is not in the executable allowlist`, {
        binaryName,
      }),
    );
  }

  const resolvedExcluded: string[] = [];
  for (const d of excludedDirs) {
    if (!d) continue;
    try {
      resolvedExcluded.push(stripWindowsExtendedPrefix(fs.realpathSync.native(d)));
    } catch {
      resolvedExcluded.push(path.resolve(d));
    }
  }

  const checkNotInExcluded = (candidateReal: string): boolean =>
    !resolvedExcluded.some((ex) => isContainedPath(ex, candidateReal, platform));

  const finalizeHit = (hitPath: string): Result<ResolvedExecutable, NexaError> => {
    let realHit: string;
    try {
      realHit = stripWindowsExtendedPrefix(fs.realpathSync.native(hitPath));
      if (!fs.statSync(realHit).isFile()) {
        return err(makeSecurityError('E_ADAPTER_UNAVAILABLE', `Executable '${hitPath}' is not a regular file`));
      }
    } catch {
      return err(makeSecurityError('E_ADAPTER_UNAVAILABLE', `Executable '${hitPath}' could not be resolved`));
    }

    if (!checkNotInExcluded(realHit)) {
      return err(
        makeSecurityError('E_PERMISSION_DENIED', `Refusing to execute binary inside workspace: ${realHit}`, {
          executablePath: realHit,
        }),
      );
    }

    const ext = path.extname(realHit).toLowerCase();
    if (ext === '.ps1') {
      return err(makeSecurityError('E_ADAPTER_UNSUPPORTED', 'PowerShell .ps1 shims are forbidden'));
    }

    if (platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
      const unwrapped = unwrapWindowsCmdShim(realHit, excludedDirs);
      if (unwrapped.ok) {
        return ok({
          requestedName: binaryName,
          executablePath: unwrapped.value.nodeExecutable,
          prefixArgs: [unwrapped.value.scriptPath],
          originalResolvedPath: realHit,
          kind: 'unwrapped-node-shim',
          sha256: hashExecutableIfSmallEnough(unwrapped.value.scriptPath),
        });
      }
      if (opts.allowCmdFallback) {
        const sysRoot = env['SystemRoot'] ?? 'C:\\Windows';
        const cmdExe = path.win32.join(sysRoot, 'System32', 'cmd.exe');
        return ok({
          requestedName: binaryName,
          executablePath: cmdExe,
          prefixArgs: [realHit],
          originalResolvedPath: realHit,
          kind: 'cmd-fallback',
          sha256: hashExecutableIfSmallEnough(realHit),
        });
      }
      return unwrapped;
    }

    return ok({
      requestedName: binaryName,
      executablePath: realHit,
      prefixArgs: [],
      originalResolvedPath: realHit,
      kind: 'native',
      sha256: hashExecutableIfSmallEnough(realHit),
    });
  };

  // Explicit absolute path provided (e.g., process.execPath or System32\taskkill.exe)
  const isExplicitAbs = platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(binaryName) : binaryName.startsWith('/');
  if (isExplicitAbs) {
    if (!fs.existsSync(binaryName)) {
      return err(makeSecurityError('E_ADAPTER_UNAVAILABLE', `Executable not found: ${binaryName}`));
    }
    return finalizeHit(binaryName);
  }

  // Reject relative paths with directory separators (e.g., ./git or bin\git.exe)
  if (binaryName.includes('/') || binaryName.includes('\\')) {
    return err(
      makeSecurityError('E_PERMISSION_DENIED', `Relative executable path '${binaryName}' is forbidden`),
    );
  }

  const rawPath =
    platform === 'win32'
      ? (env['Path'] ?? env['PATH'] ?? Object.entries(env).find(([k]) => k.toLowerCase() === 'path')?.[1])
      : env['PATH'];

  const searchDirs = filterSafePathEntries(rawPath, excludedDirs, platform);
  const hasExplicitExt = platform === 'win32' && /\.(exe|com|cmd|bat)$/i.test(binaryName);
  // Prefer native executables (.exe, .com) over .cmd/.bat shims; NEVER probe .ps1
  const winExtensions = hasExplicitExt ? [''] : ['.exe', '.com', '.cmd', '.bat'];

  for (const dir of searchDirs) {
    if (platform === 'win32') {
      for (const ext of winExtensions) {
        const candidate = path.win32.join(dir, `${binaryName}${ext}`);
        if (fs.existsSync(candidate)) {
          const hit = finalizeHit(candidate);
          if (hit.ok) {
            return hit;
          }
          if (hit.error.code === 'E_PERMISSION_DENIED') {
            continue;
          }
        }
      }
    } else {
      const candidate = path.posix.join(dir, binaryName);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        const hit = finalizeHit(candidate);
        if (hit.ok) {
          return hit;
        }
      } catch {
        // continue searching PATH
      }
    }
  }

  return err(
    makeSecurityError('E_ADAPTER_UNAVAILABLE', `Executable '${binaryName}' was not found on safe PATH`, {
      binaryName,
    }),
  );
}

export const resolveBinary = resolveExecutable;

export type ProcessKillMethod =
  | 'TASKKILL_TREE'
  | 'TASKKILL_TREE_FORCE'
  | 'SIGTERM_PGID'
  | 'SIGKILL_PGID';

export interface KillProcessTreeOptions {
  readonly force?: boolean;
  readonly graceMs?: number;
  readonly isStillRunning?: () => boolean;
  readonly platform?: NodeJS.Platform;
  readonly signalFn?: (pid: number, signal: NodeJS.Signals | 0) => void;
}

export interface KillProcessTreeResult {
  readonly terminated: boolean;
  readonly killedPids: readonly number[];
  readonly method: ProcessKillMethod;
}

function runTaskkillWin32(pid: number, force: boolean): Promise<{ exitCode: number; stdout: string }> {
  const sysRoot = process.env['SystemRoot'] ?? 'C:\\Windows';
  const taskkillPath = path.win32.join(sysRoot, 'System32', 'taskkill.exe');
  const args = force ? ['/PID', String(pid), '/T', '/F'] : ['/PID', String(pid), '/T'];

  return new Promise((resolve) => {
    execFile(
      taskkillPath,
      args,
      { windowsHide: true, timeout: 10_000, env: buildChildEnv() },
      (error, stdout) => {
        if (!error) {
          resolve({ exitCode: 0, stdout: String(stdout) });
          return;
        }
        const code = typeof error.code === 'number' ? error.code : 1;
        resolve({ exitCode: code, stdout: String(stdout) });
      },
    );
  });
}

export async function killProcessTree(
  pid: number,
  opts: KillProcessTreeOptions = {},
): Promise<Result<KillProcessTreeResult, NexaError>> {
  const platform = opts.platform ?? process.platform;
  const sendSignal = opts.signalFn ?? ((targetPid: number, sig: NodeJS.Signals | 0) => process.kill(targetPid, sig));
  const minSafePid = platform === 'win32' ? 5 : 2;
  if (!Number.isSafeInteger(pid) || pid < minSafePid) {
    return err(makeSecurityError('E_VALIDATION', `Refusing to terminate invalid or system PID (${pid})`, { pid }));
  }

  const force = opts.force ?? true;
  const graceMs = opts.graceMs ?? 2_000;

  if (opts.isStillRunning && !opts.isStillRunning()) {
    return ok({
      terminated: true,
      killedPids: [],
      method: platform === 'win32' ? 'TASKKILL_TREE_FORCE' : 'SIGTERM_PGID',
    });
  }

  if (platform === 'win32') {
    if (!force) {
      const gentle = await runTaskkillWin32(pid, false);
      if (gentle.exitCode === 0 || gentle.exitCode === 128) {
        await new Promise((r) => setTimeout(r, Math.min(graceMs, 500)));
        if (opts.isStillRunning && !opts.isStillRunning()) {
          return ok({ terminated: true, killedPids: [pid], method: 'TASKKILL_TREE' });
        }
      }
    }
    const hard = await runTaskkillWin32(pid, true);
    // Exit code 128 = process already gone
    if (hard.exitCode === 0 || hard.exitCode === 128) {
      return ok({
        terminated: true,
        killedPids: hard.exitCode === 0 ? [pid] : [],
        method: 'TASKKILL_TREE_FORCE',
      });
    }
    return err(
      makeSecurityError('E_INTERNAL', `taskkill failed for PID ${pid} with exit code ${hard.exitCode}`, {
        pid,
        exitCode: hard.exitCode,
      }),
    );
  }

  // POSIX process group termination (-pid)
  const signalGroupOrPid = (sig: NodeJS.Signals): boolean => {
    try {
      sendSignal(-pid, sig);
      return true;
    } catch (e: unknown) {
      const code = (e as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ESRCH') {
        try {
          sendSignal(pid, sig);
          return true;
        } catch {
          return false;
        }
      }
      return false;
    }
  };

  if (!force) {
    const sentTerm = signalGroupOrPid('SIGTERM');
    if (!sentTerm) {
      return ok({ terminated: true, killedPids: [], method: 'SIGTERM_PGID' });
    }
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline) {
      if (opts.isStillRunning && !opts.isStillRunning()) {
        return ok({ terminated: true, killedPids: [pid], method: 'SIGTERM_PGID' });
      }
      try {
        sendSignal(pid, 0);
      } catch {
        return ok({ terminated: true, killedPids: [pid], method: 'SIGTERM_PGID' });
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  signalGroupOrPid('SIGKILL');
  return ok({ terminated: true, killedPids: [pid], method: 'SIGKILL_PGID' });
}

export interface SafeSpawnRequest {
  readonly binary: string;
  readonly resolvedExecutable?: ResolvedExecutable;
  readonly args?: readonly string[];
  readonly cwd: string;
  readonly workspaceRoot?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly additionalAllowedEnvKeys?: readonly string[];
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly excludedPathDirs?: readonly string[];
  readonly allowedBinaries?: readonly string[];
  readonly allowUnlistedBinary?: boolean;
  readonly allowCmdFallback?: boolean;
  readonly stdin?: string | Uint8Array;
  readonly taskId?: string;
  readonly runDir?: string;
}

export interface SafeSpawnHandle {
  readonly child: ChildProcessWithoutNullStreams;
  readonly pid: number | null;
  readonly pidStartedAt: string;
  readonly resolved: ResolvedExecutable;
  readonly sanitizedEnv: Readonly<Record<string, string>>;
  readonly cwdRealPath: string;
  terminate(opts?: {
    readonly graceful?: boolean;
    readonly graceMs?: number;
  }): Promise<Result<KillProcessTreeResult, NexaError>>;
}

export function safeSpawn(req: SafeSpawnRequest): Result<SafeSpawnHandle, NexaError> {
  // 1. Confine and resolve cwd
  let cwdRealPath: string;
  if (req.workspaceRoot) {
    const inside = resolveInside(req.workspaceRoot, req.cwd, {
      mustExist: true,
      allowRoot: true,
      allowContainedSymlinkRead: false,
    });
    if (!inside.ok) {
      return inside;
    }
    cwdRealPath = inside.value;
  } else {
    try {
      cwdRealPath = stripWindowsExtendedPrefix(fs.realpathSync.native(req.cwd));
      if (!fs.statSync(cwdRealPath).isDirectory()) {
        return err(makeSecurityError('E_PATH_ESCAPE', 'Spawn cwd is not a directory'));
      }
    } catch {
      return err(makeSecurityError('E_PATH_ESCAPE', `Spawn cwd does not exist: ${req.cwd}`));
    }
  }

  // 2. Validate every argument
  const userArgs = req.args ?? [];
  for (const arg of userArgs) {
    const argCheck = assertSafeArg(arg);
    if (!argCheck.ok) {
      return argCheck;
    }
  }

  // 3. Exclude workspaceRoot & cwd from binary resolution & child PATH (binary hijacking defense T-PROC-02)
  const excludedDirs = [
    ...(req.excludedPathDirs ?? []),
    ...(req.workspaceRoot ? [req.workspaceRoot] : []),
    cwdRealPath,
  ];

  // 4. Resolve allowlisted executable
  let resolved: ResolvedExecutable;
  if (req.resolvedExecutable) {
    resolved = req.resolvedExecutable;
  } else {
    const res = resolveExecutable(req.binary, {
      allowedBinaries: req.allowedBinaries,
      allowUnlisted: req.allowUnlistedBinary ?? false,
      allowCmdFallback: req.allowCmdFallback ?? false,
      excludedDirs,
      env: req.baseEnv ?? process.env,
    });
    if (!res.ok) {
      return res;
    }
    resolved = res.value;
  }

  // 5. Build sanitized child environment (never inheriting raw process.env)
  const sanitizedEnv = buildChildEnv({
    baseEnv: req.baseEnv,
    additionalAllowedKeys: req.additionalAllowedEnvKeys,
    overrides: req.env,
    excludedPathDirs: excludedDirs,
    taskId: req.taskId,
    runDir: req.runDir,
  });

  // 6. Spawn strictly with shell: false (except audited cmd-fallback which invokes System32\cmd.exe directly with shell: false)
  let spawnFile = resolved.executablePath;
  let spawnArgs: string[];
  let verbatim = false;

  if (resolved.kind === 'cmd-fallback') {
    const shimTarget = resolved.prefixArgs[0];
    if (!shimTarget) {
      return err(makeSecurityError('E_INTERNAL', 'Missing shim target for cmd-fallback'));
    }
    const quotedParts: string[] = [`"${shimTarget}"`];
    for (const arg of userArgs) {
      const cmdSafe = assertCmdSafeArg(arg);
      if (!cmdSafe.ok) {
        return cmdSafe;
      }
      quotedParts.push(`"${arg}"`);
    }
    spawnArgs = ['/d', '/s', '/c', `"${quotedParts.join(' ')}"`];
    verbatim = true;
  } else {
    spawnArgs = [...resolved.prefixArgs, ...userArgs];
  }

  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(spawnFile, spawnArgs, {
      cwd: cwdRealPath,
      env: sanitizedEnv,
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: verbatim,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : 'Failed to spawn process';
    return err(makeSecurityError('E_ADAPTER_UNAVAILABLE', message));
  }

  // Prevent unhandled EventEmitter exception on TOCTOU cwd/binary deletion or async uv_spawn ENOENT;
  // Node still invokes any caller-attached 'error' listeners and emits 'close' with negative errno.
  child.on('error', () => {});

  const pidStartedAt = new Date().toISOString();

  child.stdin?.on('error', () => {
    // Ignore EPIPE / destroyed stream errors if child fails to spawn or exits early
  });
  if (req.stdin !== undefined) {
    const payload = typeof req.stdin === 'string' ? Buffer.from(req.stdin, 'utf8') : req.stdin;
    child.stdin?.end(payload);
  } else {
    child.stdin?.end();
  }

  const isStillRunning = (): boolean => child.exitCode === null && child.signalCode === null;

  return ok({
    child,
    pid: child.pid ?? null,
    pidStartedAt,
    resolved,
    sanitizedEnv,
    cwdRealPath,
    terminate: async (termOpts = {}) => {
      if (child.pid === undefined || !isStillRunning()) {
        return ok({
          terminated: true,
          killedPids: [],
          method: process.platform === 'win32' ? 'TASKKILL_TREE_FORCE' : 'SIGTERM_PGID',
        });
      }
      return killProcessTree(child.pid, {
        force: !(termOpts.graceful ?? false),
        graceMs: termOpts.graceMs ?? 2_000,
        isStillRunning,
      });
    },
  });
}

export function parseWhoamiGroupsOutput(stdout: string): {
  readonly elevated: boolean;
  readonly mandatoryLabel: string | null;
} {
  if (stdout.includes('S-1-16-16384')) {
    return { elevated: true, mandatoryLabel: 'S-1-16-16384' };
  }
  if (stdout.includes('S-1-16-12288')) {
    return { elevated: true, mandatoryLabel: 'S-1-16-12288' };
  }
  if (stdout.includes('S-1-16-8192')) {
    return { elevated: false, mandatoryLabel: 'S-1-16-8192' };
  }
  if (stdout.includes('S-1-16-4096')) {
    return { elevated: false, mandatoryLabel: 'S-1-16-4096' };
  }
  return { elevated: false, mandatoryLabel: null };
}

export async function checkHostElevation(opts: {
  readonly platform?: NodeJS.Platform;
  readonly getUidFn?: () => number;
} = {}): Promise<{
  readonly elevated: boolean;
  readonly platform: NodeJS.Platform;
  readonly method: string;
  readonly mandatoryLabel: string | null;
}> {
  const platform = opts.platform ?? process.platform;
  if (platform === 'win32') {
    const sysRoot = process.env['SystemRoot'] ?? 'C:\\Windows';
    const whoamiPath = path.win32.join(sysRoot, 'System32', 'whoami.exe');
    return new Promise((resolve) => {
      execFile(
        whoamiPath,
        ['/groups'],
        { windowsHide: true, timeout: 5_000, env: buildChildEnv() },
        (error, stdout) => {
          if (error) {
            resolve({
              elevated: false,
              platform: 'win32',
              method: 'whoami-error-fallback',
              mandatoryLabel: null,
            });
            return;
          }
          const parsed = parseWhoamiGroupsOutput(String(stdout));
          resolve({
            elevated: parsed.elevated,
            platform: 'win32',
            method: 'whoami-groups',
            mandatoryLabel: parsed.mandatoryLabel,
          });
        },
      );
    });
  }

  const uid = opts.getUidFn
    ? opts.getUidFn()
    : typeof process.geteuid === 'function'
      ? process.geteuid()
      : process.getuid?.();
  return {
    elevated: uid === 0,
    platform,
    method: 'posix-euid',
    mandatoryLabel: uid === 0 ? 'uid=0' : null,
  };
}
