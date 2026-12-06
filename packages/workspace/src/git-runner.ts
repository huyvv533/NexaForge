// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createNexaError, err, ok, type NexaError, type Result } from '@nexaforge/contracts';
import {
  buildHardenedGitArgs,
  buildHardenedGitEnv,
  resolveExecutable,
  safeSpawn,
  stripWindowsExtendedPrefix,
  type ResolvedExecutable,
} from '@nexaforge/security';

export interface GitCommandOptions {
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly readOnly?: boolean;
  readonly disableRepoFilters?: boolean;
  readonly stdin?: string | Uint8Array;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly maxOutputBytes?: number;
}

export interface GitCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stdoutBuffer: Buffer;
  readonly stderr: string;
  readonly durationMs: number;
}

const DEFAULT_GIT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_GIT_OUTPUT_BYTES = 32 * 1024 * 1024;

type GitOk = Extract<Result<GitCommandResult, NexaError>, { ok: true }>;

/** True only when git was spawned AND exited 0. */
export function gitSucceeded(res: Result<GitCommandResult, NexaError>): res is GitOk {
  return res.ok && res.value.exitCode === 0;
}

/** Trimmed stdout of a successful git call, or `null` on spawn failure / non-zero exit / empty output. */
export function gitStdoutOrNull(res: Result<GitCommandResult, NexaError>): string | null {
  if (!gitSucceeded(res)) {
    return null;
  }
  const trimmed = res.value.stdout.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Human-readable diagnostic for a failed git call (stderr, or the spawn error message). */
export function gitFailureDetail(res: Result<GitCommandResult, NexaError>): string {
  return res.ok ? res.value.stderr.trim() : res.error.message;
}

/** A successful, empty git result — used where a git query is not applicable for the current mode. */
export function emptyGitResult(): Result<GitCommandResult, NexaError> {
  return ok({ exitCode: 0, stdout: '', stdoutBuffer: Buffer.alloc(0), stderr: '', durationMs: 0 });
}

/**
 * Fail-closed aggregation: returns every result's output only if ALL git calls spawned and exited 0;
 * otherwise an `E_INTERNAL` error naming the first failure.
 */
export function requireGitSuccess<const T extends readonly Result<GitCommandResult, NexaError>[]>(
  results: T,
  context: string,
): Result<{ -readonly [K in keyof T]: GitCommandResult }, NexaError> {
  const values: GitCommandResult[] = [];
  for (const res of results) {
    if (!gitSucceeded(res)) {
      return err(createNexaError('E_INTERNAL', `${context}: ${gitFailureDetail(res)}`));
    }
    values.push(res.value);
  }
  return ok(values as unknown as { -readonly [K in keyof T]: GitCommandResult });
}

let cachedEmptyHooksDir: string | null = null;

/**
 * Ensures an empty, control-plane-owned hooks directory exists so repository `.git/hooks/*`
 * or malicious `.gitconfig` `core.hooksPath` entries NEVER execute (`SC-GIT-01`).
 */
export function ensureEmptyHooksDir(customBaseDir?: string): string {
  if (!customBaseDir && cachedEmptyHooksDir && fs.existsSync(cachedEmptyHooksDir)) {
    return cachedEmptyHooksDir;
  }
  const base = customBaseDir ?? path.join(os.tmpdir(), 'nexaforge-empty-git-hooks');
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  // Ensure directory stays completely empty of executable hooks.
  for (const entry of fs.readdirSync(base)) {
    fs.rmSync(path.join(base, entry), { recursive: true, force: true });
  }
  const real = stripWindowsExtendedPrefix(fs.realpathSync.native(base));
  if (!customBaseDir) {
    cachedEmptyHooksDir = real;
  }
  return real;
}

/**
 * Extracts filter names declared in `<repoRoot>/.gitattributes` (read-only, bounded)
 * so NexaForge checkouts/worktrees neutralize clean/smudge/process filters (`SC-GIT-03`).
 */
export function extractGitAttributesFilterNames(repoRootReal: string): string[] {
  const attrPath = path.join(repoRootReal, '.gitattributes');
  try {
    const stat = fs.lstatSync(attrPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 262_144) {
      return [];
    }
    const content = fs.readFileSync(attrPath, 'utf8');
    const names = new Set<string>();
    const regex = /\bfilter=([A-Za-z0-9_.-]{1,64})\b/g;
    let match: RegExpExecArray | null = regex.exec(content);
    while (match !== null) {
      if (match[1]) {
        names.add(match[1]);
      }
      match = regex.exec(content);
    }
    return [...names];
  } catch {
    return [];
  }
}

/**
 * Hardened Git subprocess runner (`SC-GIT-01..03`):
 * - Resolves absolute `git` binary outside workspace (`shell: false`).
 * - Forces empty `core.hooksPath`, `protocol.file.allow=never`, `protocol.ext.allow=never`,
 *   `core.fsmonitor=false`, `core.quotepath=false`, `diff.external=`, `credential.helper=`.
 * - Scrubs dangerous `GIT_*` environment variables via `buildHardenedGitEnv`.
 * - Neutralizes repository `.gitattributes` clean/smudge filters when provisioning checkouts.
 */
export class HardenedGitRunner {
  public readonly repoRootReal: string;
  private readonly emptyHooksDir: string;
  private cachedGitExecutable: ResolvedExecutable | null = null;

  public constructor(repoRoot: string, opts?: { readonly emptyHooksDir?: string }) {
    this.repoRootReal = stripWindowsExtendedPrefix(fs.realpathSync.native(repoRoot));
    this.emptyHooksDir = ensureEmptyHooksDir(opts?.emptyHooksDir);
  }

  public resolveGit(): Result<ResolvedExecutable, NexaError> {
    if (this.cachedGitExecutable) {
      return ok(this.cachedGitExecutable);
    }
    const res = resolveExecutable('git', {
      excludedDirs: [this.repoRootReal],
    });
    if (res.ok) {
      this.cachedGitExecutable = res.value;
    }
    return res;
  }

  public async exec(
    subcommandArgs: readonly string[],
    opts?: GitCommandOptions,
  ): Promise<Result<GitCommandResult, NexaError>> {
    const resolvedGit = this.resolveGit();
    if (!resolvedGit.ok) {
      return resolvedGit;
    }

    const filterFlags: string[] = [];
    if (opts?.disableRepoFilters ?? false) {
      for (const filterName of extractGitAttributesFilterNames(this.repoRootReal)) {
        filterFlags.push(
          '-c',
          `filter.${filterName}.clean=`,
          '-c',
          `filter.${filterName}.smudge=`,
          '-c',
          `filter.${filterName}.process=`,
          '-c',
          `filter.${filterName}.required=false`,
        );
      }
    }

    const fullArgsRes = buildHardenedGitArgs(this.repoRootReal, this.emptyHooksDir, [
      ...filterFlags,
      ...subcommandArgs,
    ]);
    if (!fullArgsRes.ok) {
      return fullArgsRes;
    }

    const gitEnv = buildHardenedGitEnv({
      excludedPathDirs: [this.repoRootReal],
      overrides: {
        ...(opts?.readOnly ? { GIT_OPTIONAL_LOCKS: '0' } : {}),
        ...(opts?.extraEnv ?? {}),
      },
    });

    const targetCwd = opts?.cwd ?? this.repoRootReal;
    const spawned = safeSpawn({
      binary: 'git',
      resolvedExecutable: resolvedGit.value,
      args: fullArgsRes.value,
      cwd: targetCwd,
      env: gitEnv,
      excludedPathDirs: [this.repoRootReal],
      stdin: opts?.stdin,
    });

    if (!spawned.ok) {
      return spawned;
    }

    const handle = spawned.value;
    const child = handle.child;
    const timeoutMs = opts?.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
    const maxBytes = opts?.maxOutputBytes ?? DEFAULT_MAX_GIT_OUTPUT_BYTES;
    const startedMs = Date.now();

    return new Promise<Result<GitCommandResult, NexaError>>((resolve) => {
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let outLen = 0;
      let errLen = 0;
      let overflowed = false;
      let timedOut = false;

      child.stdout.on('data', (chunk: Buffer) => {
        if (outLen + chunk.byteLength <= maxBytes) {
          outChunks.push(chunk);
          outLen += chunk.byteLength;
        } else {
          overflowed = true;
        }
      });

      child.stderr.on('data', (chunk: Buffer) => {
        if (errLen + chunk.byteLength <= maxBytes) {
          errChunks.push(chunk);
          errLen += chunk.byteLength;
        }
      });

      const timer = setTimeout(() => {
        timedOut = true;
        void handle.terminate({ graceful: false });
      }, timeoutMs);

      child.once('close', (code: number | null) => {
        clearTimeout(timer);
        const durationMs = Math.max(0, Date.now() - startedMs);
        if (timedOut) {
          resolve(
            err(
              createNexaError('E_TIMEOUT', `Git command timed out after ${String(timeoutMs)} ms`, {
                retriable: true,
                details: { subcommand: subcommandArgs[0] ?? 'git', timeoutMs },
              }),
            ),
          );
          return;
        }
        if (overflowed) {
          resolve(
            err(
              createNexaError(
                'E_VALIDATION',
                `Git command output exceeded ${String(maxBytes)} bytes cap`,
                { details: { subcommand: subcommandArgs[0] ?? 'git', maxBytes } },
              ),
            ),
          );
          return;
        }

        const stdoutBuffer = Buffer.concat(outChunks);
        const stderr = Buffer.concat(errChunks).toString('utf8');
        resolve(
          ok({
            exitCode: code ?? 1,
            stdout: stdoutBuffer.toString('utf8'),
            stdoutBuffer,
            stderr,
            durationMs,
          }),
        );
      });
    });
  }
}

/**
 * Convenience one-shot hardened Git execution helper.
 */
export async function runGit(
  repoRoot: string,
  args: readonly string[],
  opts?: GitCommandOptions,
): Promise<Result<GitCommandResult, NexaError>> {
  const runner = new HardenedGitRunner(repoRoot);
  return runner.exec(args, opts);
}
