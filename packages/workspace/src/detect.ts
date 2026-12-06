// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createNexaError,
  err,
  ok,
  type IsolationMetadata,
  type IsolationTier,
  type NexaError,
  type Result,
} from '@nexaforge/contracts';
import { getIsolationMetadata } from '@nexaforge/sandbox';
import {
  buildHardenedGitEnv,
  resolveExecutable,
  safeSpawn,
  stripWindowsExtendedPrefix,
  validateWorkspaceRoot,
} from '@nexaforge/security';
import { gitStdoutOrNull, gitSucceeded, HardenedGitRunner } from './git-runner.js';
import { isRepoRuntimeStatePath, parsePorcelainV1Z } from './porcelain.js';

export interface GitCapabilities {
  readonly installed: boolean;
  readonly executablePath: string | null;
  readonly version: string | null;
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly supportsWorktree: boolean;
  readonly supportsMergeTreeWriteTree: boolean;
}

export interface WorkspaceInfo {
  readonly rootDir: string;
  readonly rootRealpath: string;
  readonly isGitRepo: boolean;
  readonly gitRoot: string | null;
  readonly currentBranch: string | null;
  readonly headCommitSha: string | null;
  readonly isDirty: boolean;
  readonly dirtyFiles: readonly string[];
  readonly nexaforgeInitialized: boolean;
  readonly nexaforgeDir: string;
  readonly isolation: IsolationMetadata;
}

export function parseGitVersionString(rawVersionOutput: string): {
  readonly raw: string;
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
} | null {
  const trimmed = rawVersionOutput.trim();
  const match = /git\s+version\s+(\d+)\.(\d+)\.(\d+)/i.exec(trimmed);
  if (!match) {
    return null;
  }
  return {
    raw: trimmed,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

/**
 * Probes host `git` installation and verifies support for `git worktree` (>= 2.15)
 * and non-destructive `git merge-tree --write-tree` (>= 2.38).
 */
export async function probeGitCapabilities(opts?: {
  readonly excludedDirs?: readonly string[];
}): Promise<Result<GitCapabilities, NexaError>> {
  const resolved = resolveExecutable('git', {
    excludedDirs: opts?.excludedDirs ?? [],
  });

  if (!resolved.ok) {
    return ok({
      installed: false,
      executablePath: null,
      version: null,
      major: 0,
      minor: 0,
      patch: 0,
      supportsWorktree: false,
      supportsMergeTreeWriteTree: false,
    });
  }

  const spawned = safeSpawn({
    binary: 'git',
    resolvedExecutable: resolved.value,
    args: ['--version'],
    cwd: os.tmpdir(),
    env: buildHardenedGitEnv({ excludedPathDirs: opts?.excludedDirs }),
  });

  if (!spawned.ok) {
    return spawned;
  }

  const { child } = spawned.value;
  const output = await new Promise<{ exitCode: number; stdout: string }>((resolve) => {
    const chunks: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.once('close', (code: number | null) => {
      resolve({ exitCode: code ?? 1, stdout: Buffer.concat(chunks).toString('utf8') });
    });
  });

  if (output.exitCode !== 0) {
    return err(
      createNexaError('E_ADAPTER_UNAVAILABLE', 'Failed to query git --version', {
        details: { executablePath: resolved.value.executablePath, exitCode: output.exitCode },
      }),
    );
  }

  const parsed = parseGitVersionString(output.stdout);
  if (!parsed) {
    return err(
      createNexaError('E_ADAPTER_PROTOCOL', `Unrecognized git --version output: '${output.stdout.trim()}'`),
    );
  }

  const supportsWorktree = parsed.major > 2 || (parsed.major === 2 && parsed.minor >= 15);
  const supportsMergeTreeWriteTree = parsed.major > 2 || (parsed.major === 2 && parsed.minor >= 38);

  return ok({
    installed: true,
    executablePath: resolved.value.executablePath,
    version: parsed.raw,
    major: parsed.major,
    minor: parsed.minor,
    patch: parsed.patch,
    supportsWorktree,
    supportsMergeTreeWriteTree,
  });
}

function parsePorcelainV1NullStatus(buf: Buffer): string[] {
  // Ignore NexaForge internal runtime/state files if they are not gitignored yet.
  return parsePorcelainV1Z(buf)
    .map((entry) => entry.path)
    .filter((p) => !isRepoRuntimeStatePath(p));
}

/**
 * Inspects a directory for safe workspace eligibility (`SC-PATH-06`), Git repository root,
 * current branch, HEAD commit SHA, uncommitted dirty files, and `.nexaforge` initialization.
 */
export async function detectWorkspace(
  targetDir: string,
  opts?: { readonly isolationTier?: IsolationTier },
): Promise<Result<WorkspaceInfo, NexaError>> {
  const validRoot = validateWorkspaceRoot(targetDir);
  if (!validRoot.ok) {
    return validRoot;
  }

  const targetReal = validRoot.value;
  const isolation = getIsolationMetadata(opts?.isolationTier ?? 'T1_RESTRICTED_ENV');
  const runner = new HardenedGitRunner(targetReal);

  const topLevelRes = await runner.exec(['rev-parse', '--show-toplevel'], { readOnly: true });
  const rawGitTop = gitStdoutOrNull(topLevelRes);
  if (rawGitTop === null) {
    const nexaDir = path.join(targetReal, '.nexaforge');
    return ok({
      rootDir: targetDir,
      rootRealpath: targetReal,
      isGitRepo: false,
      gitRoot: null,
      currentBranch: null,
      headCommitSha: null,
      isDirty: false,
      dirtyFiles: [],
      nexaforgeInitialized: fs.existsSync(nexaDir),
      nexaforgeDir: nexaDir,
      isolation,
    });
  }

  const gitRootReal = fs.existsSync(rawGitTop)
    ? stripWindowsExtendedPrefix(fs.realpathSync.native(rawGitTop))
    : targetReal;

  const gitRootValidation = validateWorkspaceRoot(gitRootReal);
  if (!gitRootValidation.ok) {
    return gitRootValidation;
  }

  const repoRunner = new HardenedGitRunner(gitRootReal);

  const [branchRes, headRes, statusRes] = await Promise.all([
    repoRunner.exec(['symbolic-ref', '--quiet', '--short', 'HEAD'], { readOnly: true }),
    repoRunner.exec(['rev-parse', '--verify', 'HEAD'], { readOnly: true }),
    repoRunner.exec(['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
      readOnly: true,
    }),
  ]);

  const currentBranch = gitStdoutOrNull(branchRes);
  const headOut = gitStdoutOrNull(headRes);
  const headCommitSha =
    headOut !== null && /^[a-f0-9]{40}$/i.test(headOut) ? headOut.toLowerCase() : null;

  const dirtyFiles = gitSucceeded(statusRes)
    ? parsePorcelainV1NullStatus(statusRes.value.stdoutBuffer)
    : [];

  const nexaDir = path.join(gitRootReal, '.nexaforge');
  return ok({
    rootDir: targetDir,
    rootRealpath: gitRootReal,
    isGitRepo: true,
    gitRoot: gitRootReal,
    currentBranch,
    headCommitSha,
    isDirty: dirtyFiles.length > 0,
    dirtyFiles,
    nexaforgeInitialized: fs.existsSync(nexaDir),
    nexaforgeDir: nexaDir,
    isolation,
  });
}
