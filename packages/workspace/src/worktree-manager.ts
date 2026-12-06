// SPDX-License-Identifier: Apache-2.0
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createNexaError,
  err,
  newId,
  nowIso,
  ok,
  type IsolationTier,
  type NexaError,
  type Result,
  type WorktreeRecord,
  type WorktreeState,
} from '@nexaforge/contracts';
import type { NexaDatabase } from '@nexaforge/database';
import {
  isContainedPath,
  resolveInside,
  stripWindowsExtendedPrefix,
  validateGitRef,
  validateWorkspaceRoot,
} from '@nexaforge/security';
import { gitFailureDetail, gitStdoutOrNull, gitSucceeded, HardenedGitRunner } from './git-runner.js';
import { isWorktreeControlFile, parsePorcelainV1Z } from './porcelain.js';

export interface WorktreeLockPayload {
  readonly worktreeId: string;
  readonly workflowRunId: string;
  readonly taskId: string;
  readonly attempt: number;
  readonly fencingToken: number;
  readonly pid: number;
  readonly processStartedAt: string;
  readonly hostname: string;
  readonly nonce: string;
  readonly createdAt: string;
}

export interface ProvisionWorktreeOptions {
  readonly repoRoot: string;
  readonly workflowRunId: string;
  readonly taskId: string;
  readonly projectId?: string;
  readonly attemptId?: string;
  readonly attempt?: number;
  readonly fencingToken?: number;
  readonly baseRef?: string;
  readonly isolationTier?: IsolationTier;
  readonly db?: NexaDatabase;
}

export interface ProvisionedWorktree {
  readonly id: string;
  readonly repoRootReal: string;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly baseBranch: string;
  readonly baseCommitSha: string;
  readonly isolationTier: IsolationTier;
  readonly state: WorktreeState;
  readonly lockFilePath: string;
  readonly createdAt: string;
}

export interface WorktreeInspection {
  readonly worktreePath: string;
  readonly exists: boolean;
  readonly branchName: string | null;
  readonly headCommitSha: string | null;
  readonly isDirty: boolean;
  readonly modifiedFiles: readonly string[];
  readonly untrackedFiles: readonly string[];
  readonly lock: WorktreeLockPayload | null;
}

export interface ManagedWorktreeSummary {
  readonly worktreePath: string;
  readonly headCommitSha: string | null;
  readonly branchName: string | null;
  readonly isMainWorktree: boolean;
  readonly isNexaForgeManaged: boolean;
  readonly lock: WorktreeLockPayload | null;
}

export interface CleanupWorktreeOptions {
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly branchName?: string;
  readonly deleteTaskBranch?: boolean;
  readonly worktreeId?: string;
  readonly db?: NexaDatabase;
}

const SAFE_SEGMENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const WORKTREE_LOCK_FILENAME = '.nexaforge-lock';

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function sanitizeWorktreeFolderName(runId: string, taskId: string, attempt?: number): Result<string, NexaError> {
  if (!SAFE_SEGMENT_ID_RE.test(runId) || !SAFE_SEGMENT_ID_RE.test(taskId)) {
    return err(
      createNexaError('E_VALIDATION', 'Invalid workflowRunId or taskId for worktree path', {
        details: { runId, taskId },
      }),
    );
  }
  if (runId.includes('..') || taskId.includes('..')) {
    return err(createNexaError('E_PATH_ESCAPE', 'Traversal sequence in worktree identifier'));
  }
  const suffix = attempt !== undefined && attempt > 1 ? `-att${String(attempt)}` : '';
  return ok(`${taskId}${suffix}`);
}

export function buildTaskBranchName(
  workflowRunId: string,
  taskId: string,
  attempt?: number,
): Result<string, NexaError> {
  if (!SAFE_SEGMENT_ID_RE.test(workflowRunId) || !SAFE_SEGMENT_ID_RE.test(taskId)) {
    return err(
      createNexaError('E_VALIDATION', 'Invalid workflowRunId or taskId for branch name', {
        details: { workflowRunId, taskId },
      }),
    );
  }
  const branch =
    attempt !== undefined && attempt > 1
      ? `nexaforge/${workflowRunId}/${taskId}/att-${String(attempt)}`
      : `nexaforge/${workflowRunId}/${taskId}`;
  return validateGitRef(branch);
}

async function appendWorktreeLocalExcludes(runner: HardenedGitRunner, worktreeRealPath: string): Promise<void> {
  const gitPathRes = await runner.exec(['rev-parse', '--git-path', 'info/exclude'], {
    cwd: worktreeRealPath,
    readOnly: true,
  });
  const rawExcludePath = gitStdoutOrNull(gitPathRes);
  if (rawExcludePath === null) {
    return;
  }
  // `path.resolve` keeps absolute inputs as-is and anchors relative ones at the worktree.
  const absExcludePath = path.resolve(worktreeRealPath, rawExcludePath);
  try {
    fs.mkdirSync(path.dirname(absExcludePath), { recursive: true });
    const existing = fs.existsSync(absExcludePath) ? fs.readFileSync(absExcludePath, 'utf8') : '';
    const needed = [WORKTREE_LOCK_FILENAME, '.nexaforge-run/'];
    const missing = needed.filter((entry) => !existing.split(/\r?\n/).includes(entry));
    if (missing.length > 0) {
      const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
      fs.appendFileSync(absExcludePath, `${prefix}${missing.join('\n')}\n`, 'utf8');
    }
  } catch {
    // Non-fatal if git info/exclude is read-only.
  }
}

/**
 * Provisions an isolated per-task Git worktree (`nexaforge/<runId>/<taskId>`) under
 * `<repoRoot>/.nexaforge/worktrees/<taskId>` (`SC-CONC-03`, `SC-GIT`, `SC-SBX`):
 * - NEVER modifies or resets uncommitted files in the user's main working tree.
 * - Creates an exclusive `'wx'` `.nexaforge-lock` file inside the worktree.
 * - Excludes `.nexaforge-lock` via Git's local `info/exclude` (never mutating repo `.gitignore`).
 */
export async function provisionWorktree(
  opts: ProvisionWorktreeOptions,
): Promise<Result<ProvisionedWorktree, NexaError>> {
  const validRoot = validateWorkspaceRoot(opts.repoRoot);
  if (!validRoot.ok) {
    return validRoot;
  }
  const repoRootReal = validRoot.value;

  const branchRes = buildTaskBranchName(opts.workflowRunId, opts.taskId, opts.attempt);
  if (!branchRes.ok) {
    return branchRes;
  }
  const branchName = branchRes.value;

  const folderNameRes = sanitizeWorktreeFolderName(opts.workflowRunId, opts.taskId, opts.attempt);
  if (!folderNameRes.ok) {
    return folderNameRes;
  }

  const worktreesBaseDir = path.join(repoRootReal, '.nexaforge', 'worktrees');
  fs.mkdirSync(worktreesBaseDir, { recursive: true, mode: 0o700 });
  const worktreesBaseReal = stripWindowsExtendedPrefix(fs.realpathSync.native(worktreesBaseDir));

  const containedTarget = resolveInside(worktreesBaseReal, folderNameRes.value, {
    mustExist: false,
    allowRoot: false,
    allowContainedSymlinkRead: false,
  });
  if (!containedTarget.ok) {
    return containedTarget;
  }
  const targetWorktreePath = containedTarget.value;

  if (fs.existsSync(targetWorktreePath)) {
    return err(
      createNexaError(
        'E_LEASE_CONFLICT',
        `Worktree directory already exists for task '${opts.taskId}': ${targetWorktreePath}`,
        { retriable: true, details: { taskId: opts.taskId, worktreePath: targetWorktreePath } },
      ),
    );
  }

  const runner = new HardenedGitRunner(repoRootReal);

  if (process.platform === 'win32') {
    await runner.exec(['config', '--local', 'core.longpaths', 'true']);
  }

  const baseRef = opts.baseRef ?? 'HEAD';
  const baseRefCheck = baseRef === 'HEAD' ? ok('HEAD') : validateGitRef(baseRef);
  if (!baseRefCheck.ok) {
    return baseRefCheck;
  }

  const [baseShaRes, symbolicBranchRes] = await Promise.all([
    runner.exec(['rev-parse', '--verify', `${baseRef}^{commit}`], { readOnly: true }),
    runner.exec(['symbolic-ref', '--quiet', '--short', 'HEAD'], { readOnly: true }),
  ]);

  if (!gitSucceeded(baseShaRes)) {
    return err(
      createNexaError(
        'E_VALIDATION',
        `Cannot provision worktree: repository base ref '${baseRef}' has no commits yet.`,
        { details: { baseRef, stderr: gitFailureDetail(baseShaRes) } },
      ),
    );
  }

  const baseCommitSha = baseShaRes.value.stdout.trim().toLowerCase();
  if (!/^[a-f0-9]{40}$/.test(baseCommitSha)) {
    return err(
      createNexaError('E_ADAPTER_PROTOCOL', `git rev-parse returned a non-SHA value for '${baseRef}'`, {
        details: { baseRef },
      }),
    );
  }
  const baseBranch = gitStdoutOrNull(symbolicBranchRes) ?? 'HEAD';

  // Ensure branch does not already exist (never overwrite user or active task branches).
  const existingBranchCheck = await runner.exec(
    ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`],
    { readOnly: true },
  );
  if (gitSucceeded(existingBranchCheck)) {
    return err(
      createNexaError(
        'E_LEASE_CONFLICT',
        `Task branch '${branchName}' already exists; refusing to overwrite.`,
        { retriable: false, details: { branchName } },
      ),
    );
  }

  // Provision isolated worktree (`SC-GIT-03` disables any `.gitattributes` repo filters).
  const addRes = await runner.exec(
    ['worktree', 'add', '--no-track', '-b', branchName, targetWorktreePath, baseCommitSha],
    { disableRepoFilters: true },
  );
  if (!gitSucceeded(addRes)) {
    return err(
      createNexaError('E_INTERNAL', `git worktree add failed: ${gitFailureDetail(addRes)}`, {
        details: { branchName, targetWorktreePath },
      }),
    );
  }

  const worktreeRealPath = stripWindowsExtendedPrefix(fs.realpathSync.native(targetWorktreePath));
  const worktreeId = newId('wt');
  const createdMs = Date.now();
  const createdAt = nowIso(createdMs);

  const lockFilePath = path.join(worktreeRealPath, WORKTREE_LOCK_FILENAME);
  const lockPayload: WorktreeLockPayload = {
    worktreeId,
    workflowRunId: opts.workflowRunId,
    taskId: opts.taskId,
    attempt: opts.attempt ?? 1,
    fencingToken: opts.fencingToken ?? 1,
    pid: process.pid,
    processStartedAt: new Date(Date.now() - Math.floor(process.uptime() * 1000)).toISOString(),
    hostname: os.hostname(),
    nonce: crypto.randomBytes(16).toString('hex'),
    createdAt,
  };

  // Exclusive lockfile creation (`'wx'`, `SC-CONC-03`).
  const lockFd = fs.openSync(lockFilePath, 'wx', 0o600);
  try {
    fs.writeFileSync(lockFd, JSON.stringify(lockPayload, null, 2), 'utf8');
  } finally {
    fs.closeSync(lockFd);
  }

  await appendWorktreeLocalExcludes(runner, worktreeRealPath);

  const tier: IsolationTier = opts.isolationTier ?? 'T1_RESTRICTED_ENV';

  if (opts.db && opts.projectId && opts.attemptId) {
    const projectId = opts.projectId;
    const attemptId = opts.attemptId;
    opts.db.withImmediateTransaction((rawDb) => {
      rawDb
        .prepare(
          `INSERT INTO worktrees (
            id, project_id, workflow_run_id, task_id, attempt_id, path, branch_name,
            base_branch, base_commit_sha, head_commit_sha, landed_commit_sha,
            isolation_tier, state, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'ACTIVE', ?, ?)`,
        )
        .run(
          worktreeId,
          projectId,
          opts.workflowRunId,
          opts.taskId,
          attemptId,
          worktreeRealPath,
          branchName,
          baseBranch,
          baseCommitSha,
          baseCommitSha,
          tier,
          createdMs,
          createdMs,
        );
    });
  }

  return ok({
    id: worktreeId,
    repoRootReal,
    worktreePath: worktreeRealPath,
    branchName,
    baseBranch,
    baseCommitSha,
    isolationTier: tier,
    state: 'ACTIVE',
    lockFilePath,
    createdAt,
  });
}

function isSamePath(a: string, b: string): boolean {
  return isContainedPath(a, b) && isContainedPath(b, a);
}

function readWorktreeLockIfPresent(worktreePath: string): WorktreeLockPayload | null {
  const lockPath = path.join(worktreePath, WORKTREE_LOCK_FILENAME);
  try {
    const st = fs.lstatSync(lockPath);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 32_768) {
      return null;
    }
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as WorktreeLockPayload;
    return typeof parsed === 'object' && parsed !== null && typeof parsed.taskId === 'string'
      ? parsed
      : null;
  } catch {
    return null;
  }
}

/**
 * Inspects an isolated Git worktree's branch, HEAD SHA, modified/untracked files, and lock metadata.
 */
export async function inspectWorktree(
  repoRoot: string,
  worktreePath: string,
): Promise<Result<WorktreeInspection, NexaError>> {
  const validRoot = validateWorkspaceRoot(repoRoot);
  if (!validRoot.ok) {
    return validRoot;
  }
  const repoRootReal = validRoot.value;
  const worktreesBaseDir = path.join(repoRootReal, '.nexaforge', 'worktrees');

  if (!fs.existsSync(worktreePath)) {
    return ok({
      worktreePath,
      exists: false,
      branchName: null,
      headCommitSha: null,
      isDirty: false,
      modifiedFiles: [],
      untrackedFiles: [],
      lock: null,
    });
  }

  const wtReal = stripWindowsExtendedPrefix(fs.realpathSync.native(worktreePath));
  if (fs.existsSync(worktreesBaseDir)) {
    const baseReal = stripWindowsExtendedPrefix(fs.realpathSync.native(worktreesBaseDir));
    if (!isContainedPath(baseReal, wtReal)) {
      return err(
        createNexaError('E_PATH_ESCAPE', 'Worktree path is outside .nexaforge/worktrees boundary', {
          details: { worktreePath: wtReal },
        }),
      );
    }
  }

  const runner = new HardenedGitRunner(repoRootReal);
  const [branchRes, headRes, statusRes] = await Promise.all([
    runner.exec(['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: wtReal, readOnly: true }),
    runner.exec(['rev-parse', '--verify', 'HEAD'], { cwd: wtReal, readOnly: true }),
    runner.exec(['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
      cwd: wtReal,
      readOnly: true,
    }),
  ]);

  const modifiedFiles: string[] = [];
  const untrackedFiles: string[] = [];

  if (gitSucceeded(statusRes)) {
    for (const entry of parsePorcelainV1Z(statusRes.value.stdoutBuffer)) {
      if (isWorktreeControlFile(entry.path)) {
        continue;
      }
      if (entry.xy === '??') {
        untrackedFiles.push(entry.path);
      } else {
        modifiedFiles.push(entry.path);
      }
    }
  }

  const headSha = gitStdoutOrNull(headRes);
  return ok({
    worktreePath: wtReal,
    exists: true,
    branchName: gitStdoutOrNull(branchRes),
    headCommitSha: headSha === null ? null : headSha.toLowerCase(),
    isDirty: modifiedFiles.length > 0 || untrackedFiles.length > 0,
    modifiedFiles,
    untrackedFiles,
    lock: readWorktreeLockIfPresent(wtReal),
  });
}

/**
 * Lists Git worktrees registered on the repository (`git worktree list --porcelain -z`),
 * annotating which ones are NexaForge-managed under `.nexaforge/worktrees/`.
 */
export async function listWorktrees(
  repoRoot: string,
): Promise<Result<readonly ManagedWorktreeSummary[], NexaError>> {
  const validRoot = validateWorkspaceRoot(repoRoot);
  if (!validRoot.ok) {
    return validRoot;
  }
  const repoRootReal = validRoot.value;
  const managedRoot = path.join(repoRootReal, '.nexaforge', 'worktrees');
  const managedRootReal = fs.existsSync(managedRoot)
    ? stripWindowsExtendedPrefix(fs.realpathSync.native(managedRoot))
    : managedRoot;

  const runner = new HardenedGitRunner(repoRootReal);
  const res = await runner.exec(['worktree', 'list', '--porcelain', '-z'], { readOnly: true });
  if (!gitSucceeded(res)) {
    return err(createNexaError('E_INTERNAL', `git worktree list failed: ${gitFailureDetail(res)}`));
  }

  const tokens = res.value.stdoutBuffer.toString('utf8').split('\0');
  const summaries: ManagedWorktreeSummary[] = [];
  let currentPath: string | null = null;
  let currentHead: string | null = null;
  let currentBranch: string | null = null;

  const flushCurrent = (): void => {
    if (!currentPath) return;
    let resolvedPath = currentPath;
    try {
      if (fs.existsSync(currentPath)) {
        resolvedPath = stripWindowsExtendedPrefix(fs.realpathSync.native(currentPath));
      }
    } catch {
      // Keep raw path if pruned/missing on disk
    }
    const isMain = isSamePath(resolvedPath, repoRootReal);
    const isManaged = !isMain && isContainedPath(managedRootReal, resolvedPath);
    summaries.push({
      worktreePath: resolvedPath,
      headCommitSha: currentHead,
      branchName: currentBranch,
      isMainWorktree: isMain,
      isNexaForgeManaged: isManaged,
      lock: isManaged ? readWorktreeLockIfPresent(resolvedPath) : null,
    });
    currentPath = null;
    currentHead = null;
    currentBranch = null;
  };

  for (const token of tokens) {
    if (token === '') {
      flushCurrent();
      continue;
    }
    if (token.startsWith('worktree ')) {
      flushCurrent();
      currentPath = token.slice('worktree '.length);
    } else if (token.startsWith('HEAD ')) {
      currentHead = token.slice('HEAD '.length).toLowerCase();
    } else if (token.startsWith('branch refs/heads/')) {
      currentBranch = token.slice('branch refs/heads/'.length);
    }
  }
  flushCurrent();

  return ok(summaries);
}

/**
 * Safely cleans up an isolated NexaForge worktree and (optionally) its `nexaforge/*` branch:
 * - Strictly refuses to delete the main working tree or any branch outside `nexaforge/*`!
 * - Uses bounded retry backoff on Windows so transient antivirus/indexer file handles release cleanly.
 */
export async function cleanupWorktree(
  opts: CleanupWorktreeOptions,
): Promise<Result<{ readonly removedWorktree: boolean; readonly deletedBranch: boolean }, NexaError>> {
  const validRoot = validateWorkspaceRoot(opts.repoRoot);
  if (!validRoot.ok) {
    return validRoot;
  }
  const repoRootReal = validRoot.value;
  const worktreesBaseDir = path.join(repoRootReal, '.nexaforge', 'worktrees');
  const worktreesBaseReal = fs.existsSync(worktreesBaseDir)
    ? stripWindowsExtendedPrefix(fs.realpathSync.native(worktreesBaseDir))
    : path.resolve(worktreesBaseDir);

  const candidateResolved = fs.existsSync(opts.worktreePath)
    ? stripWindowsExtendedPrefix(fs.realpathSync.native(opts.worktreePath))
    : path.resolve(opts.worktreePath);

  if (
    !isContainedPath(worktreesBaseReal, candidateResolved) ||
    isSamePath(candidateResolved, worktreesBaseReal)
  ) {
    return err(
      createNexaError(
        'E_PATH_ESCAPE',
        `Refusing to clean up path outside .nexaforge/worktrees/: ${opts.worktreePath}`,
        { details: { worktreePath: opts.worktreePath } },
      ),
    );
  }

  const runner = new HardenedGitRunner(repoRootReal);

  let detectedBranch = opts.branchName ?? null;
  if (detectedBranch === null && fs.existsSync(candidateResolved)) {
    detectedBranch = gitStdoutOrNull(
      await runner.exec(['symbolic-ref', '--quiet', '--short', 'HEAD'], {
        cwd: candidateResolved,
        readOnly: true,
      }),
    );
  }

  const shouldDeleteBranch = opts.deleteTaskBranch ?? true;
  // Safety invariant, checked BEFORE anything is removed: NEVER delete user branches — ONLY
  // NexaForge-generated `nexaforge/*` task branches.
  if (shouldDeleteBranch && detectedBranch !== null && !detectedBranch.startsWith('nexaforge/')) {
    return err(
      createNexaError(
        'E_PERMISSION_DENIED',
        `Refusing to delete non-NexaForge user branch '${detectedBranch}'`,
        { details: { branchName: detectedBranch } },
      ),
    );
  }

  const lockFile = path.join(candidateResolved, WORKTREE_LOCK_FILENAME);
  try {
    if (fs.existsSync(lockFile)) {
      fs.rmSync(lockFile, { force: true });
    }
  } catch {
    // Ignore; worktree removal below retries if locked.
  }

  let removed = !fs.existsSync(candidateResolved);
  for (let attempt = 0; attempt < 5 && !removed; attempt += 1) {
    await sleepMs(60 * attempt);
    const rmRes = await runner.exec(['worktree', 'remove', '--force', '--', candidateResolved]);
    if (gitSucceeded(rmRes) && !fs.existsSync(candidateResolved)) {
      removed = true;
      break;
    }
    try {
      fs.rmSync(candidateResolved, { recursive: true, force: true });
      removed = !fs.existsSync(candidateResolved);
    } catch {
      // Retry if transient Windows handle lock is still releasing.
    }
  }

  await runner.exec(['worktree', 'prune']);

  let deletedBranch = false;
  if (shouldDeleteBranch && detectedBranch !== null && validateGitRef(detectedBranch).ok) {
    deletedBranch = gitSucceeded(await runner.exec(['branch', '-D', '--', detectedBranch]));
  }

  if (opts.db && opts.worktreeId) {
    const wtId = opts.worktreeId;
    const nowMs = Date.now();
    opts.db.withImmediateTransaction((rawDb) => {
      rawDb
        .prepare(`UPDATE worktrees SET state = 'DISCARDED', updated_at = ? WHERE id = ?`)
        .run(nowMs, wtId);
    });
  }

  // Verify WorktreeRecord unused import isn't needed; re-export type cleanly via helper if desired.
  return ok({ removedWorktree: removed, deletedBranch });
}

export type { WorktreeRecord };
