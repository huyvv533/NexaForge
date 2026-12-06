// SPDX-License-Identifier: Apache-2.0
import {
  createNexaError,
  err,
  ok,
  type NexaError,
  type Result,
} from '@nexaforge/contracts';
import { validateGitRef, validateWorkspaceRoot } from '@nexaforge/security';
import {
  HardenedGitRunner,
  detectMergeConflicts,
  gitFailureDetail,
  gitStdoutOrNull,
  gitSucceeded,
} from '@nexaforge/workspace';

export interface CommitWorktreeOutcome {
  readonly committed: boolean;
  readonly headCommitSha: string;
  readonly treeSha: string;
}

export interface LandWorktreeResult {
  readonly landed: boolean;
  readonly noOp: boolean;
  readonly integrationBranch: string;
  readonly previousIntegrationSha: string;
  readonly landedCommitSha: string;
}

/**
 * Per-run async mutex ensuring parallel task completions serialize cleanly
 * when running `detectMergeConflicts` + `commit-tree` + `update-ref` on the run branch.
 */
export class SerializedLandingMutex {
  private readonly queues = new Map<string, Promise<void>>();

  public async runExclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => gate);
    this.queues.set(key, chained);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.queues.get(key) === chained) {
        this.queues.delete(key);
      }
    }
  }
}

export async function ensureIntegrationBranch(options: {
  readonly repoRoot: string;
  readonly integrationBranch: string;
  readonly baseCommitSha: string;
}): Promise<Result<string, NexaError>> {
  const rootRes = validateWorkspaceRoot(options.repoRoot);
  if (!rootRes.ok) {
    return rootRes;
  }
  const refRes = validateGitRef(options.integrationBranch);
  if (!refRes.ok) {
    return refRes;
  }

  const runner = new HardenedGitRunner(rootRes.value);
  const fullRef = `refs/heads/${refRes.value}`;

  // Check if ref already exists (e.g. during resumeRun)
  const existing = await runner.exec(['rev-parse', '--verify', `${fullRef}^{commit}`], {
    readOnly: true,
  });
  const existingSha = gitStdoutOrNull(existing);
  if (existingSha !== null) {
    return ok(existingSha.toLowerCase());
  }

  const upd = await runner.exec(['update-ref', fullRef, options.baseCommitSha]);
  if (!gitSucceeded(upd)) {
    return err(
      createNexaError(
        'E_INTERNAL',
        `Failed to initialize integration branch '${fullRef}': ${gitFailureDetail(upd)}`,
      ),
    );
  }
  return ok(options.baseCommitSha.toLowerCase());
}

export async function getBranchCommitSha(
  repoRoot: string,
  branchOrRef: string,
): Promise<Result<string, NexaError>> {
  const rootRes = validateWorkspaceRoot(repoRoot);
  if (!rootRes.ok) {
    return rootRes;
  }
  const runner = new HardenedGitRunner(rootRes.value);
  const rev = await runner.exec(['rev-parse', '--verify', `${branchOrRef}^{commit}`], {
    readOnly: true,
  });
  const sha = gitStdoutOrNull(rev);
  if (sha === null) {
    return err(
      createNexaError('E_NOT_FOUND', `Cannot resolve Git ref '${branchOrRef}'`, {
        details: { branchOrRef, error: gitFailureDetail(rev) },
      }),
    );
  }
  return ok(sha.toLowerCase());
}

/**
 * Stages and commits all modifications inside a task worktree (excluding `.nexaforge-lock`
 * and `.nexaforge-run/`) so Gate 2..8 and `git merge-tree --write-tree` inspect immutable commits.
 */
export async function commitWorktreeChanges(options: {
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly taskKey: string;
  readonly taskId: string;
  readonly attempt: number;
}): Promise<Result<CommitWorktreeOutcome, NexaError>> {
  const rootRes = validateWorkspaceRoot(options.repoRoot);
  if (!rootRes.ok) {
    return rootRes;
  }
  const runner = new HardenedGitRunner(rootRes.value);

  const statusRes = await runner.exec(['status', '--porcelain=v1', '-uall'], {
    cwd: options.worktreePath,
    readOnly: true,
  });
  if (!gitSucceeded(statusRes)) {
    return err(
      createNexaError(
        'E_INTERNAL',
        `Failed to inspect worktree status: ${gitFailureDetail(statusRes)}`,
      ),
    );
  }

  const meaningfulLines = statusRes.value.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(
      (l) =>
        l.length > 0 &&
        !l.endsWith('.nexaforge-lock') &&
        !l.includes('.nexaforge-run/'),
    );

  if (meaningfulLines.length > 0) {
    const addRes = await runner.exec(['add', '-A'], { cwd: options.worktreePath });
    if (!gitSucceeded(addRes)) {
      return err(
        createNexaError('E_INTERNAL', `git add failed in worktree: ${gitFailureDetail(addRes)}`),
      );
    }
    // Unstage worktree control lockfile if git add picked it up
    await runner.exec(['reset', '-q', 'HEAD', '--', '.nexaforge-lock'], {
      cwd: options.worktreePath,
    });

    // Check if staged index differs from HEAD
    const cachedDiff = await runner.exec(['diff', '--cached', '--quiet'], {
      cwd: options.worktreePath,
      readOnly: true,
    });
    const hasStagedChanges = cachedDiff.ok && cachedDiff.value.exitCode === 1;

    if (hasStagedChanges) {
      const commitRes = await runner.exec(
        [
          '-c',
          'user.name=NexaForge Control Plane',
          '-c',
          'user.email=nexaforge@local.invalid',
          '-c',
          'commit.gpgsign=false',
          'commit',
          '--no-verify',
          '-m',
          `nexaforge(${options.taskKey}): verified attempt ${String(options.attempt)} [${options.taskId}]`,
        ],
        { cwd: options.worktreePath },
      );
      if (!gitSucceeded(commitRes)) {
        return err(
          createNexaError(
            'E_INTERNAL',
            `git commit failed in worktree: ${gitFailureDetail(commitRes)}`,
          ),
        );
      }

      const headSha = gitStdoutOrNull(
        await runner.exec(['rev-parse', 'HEAD'], { cwd: options.worktreePath, readOnly: true }),
      );
      const treeSha = gitStdoutOrNull(
        await runner.exec(['rev-parse', 'HEAD^{tree}'], {
          cwd: options.worktreePath,
          readOnly: true,
        }),
      );
      if (!headSha || !treeSha) {
        return err(createNexaError('E_INTERNAL', 'Failed to resolve committed worktree SHA'));
      }
      return ok({
        committed: true,
        headCommitSha: headSha.toLowerCase(),
        treeSha: treeSha.toLowerCase(),
      });
    }
  }

  const headSha = gitStdoutOrNull(
    await runner.exec(['rev-parse', 'HEAD'], { cwd: options.worktreePath, readOnly: true }),
  );
  const treeSha = gitStdoutOrNull(
    await runner.exec(['rev-parse', 'HEAD^{tree}'], { cwd: options.worktreePath, readOnly: true }),
  );
  if (!headSha || !treeSha) {
    return err(createNexaError('E_INTERNAL', 'Failed to resolve clean worktree HEAD SHA'));
  }
  return ok({
    committed: false,
    headCommitSha: headSha.toLowerCase(),
    treeSha: treeSha.toLowerCase(),
  });
}

/**
 * Non-destructive atomic landing onto `refs/heads/<integrationBranch>`:
 * 1. Runs `detectMergeConflicts` (`git merge-tree --write-tree`) in Git object storage (`S4`).
 * 2. If conflicted, returns `Err(E_MERGE_CONFLICT)` without touching any branch or working tree.
 * 3. If clean, creates a commit via `git commit-tree` and CAS-updates `refs/heads/<integrationBranch>`
 *    via `git update-ref <ref> <newSha> <expectedOldSha>`.
 */
export async function landWorktreeOntoIntegration(options: {
  readonly repoRoot: string;
  readonly integrationBranch: string;
  readonly worktreeBaseCommitSha: string;
  readonly worktreeHeadCommitSha: string;
  readonly taskKey: string;
  readonly taskId: string;
}): Promise<Result<LandWorktreeResult, NexaError>> {
  const rootRes = validateWorkspaceRoot(options.repoRoot);
  if (!rootRes.ok) {
    return rootRes;
  }
  const runner = new HardenedGitRunner(rootRes.value);
  const fullRef = `refs/heads/${options.integrationBranch}`;

  const currentIntRes = await getBranchCommitSha(rootRes.value, fullRef);
  if (!currentIntRes.ok) {
    return currentIntRes;
  }
  const currentIntSha = currentIntRes.value;

  // Read-only / no-op task made zero commits beyond its base
  if (options.worktreeHeadCommitSha.toLowerCase() === options.worktreeBaseCommitSha.toLowerCase()) {
    return ok({
      landed: false,
      noOp: true,
      integrationBranch: options.integrationBranch,
      previousIntegrationSha: currentIntSha,
      landedCommitSha: currentIntSha,
    });
  }

  // S4: Pure object-store 3-way conflict check
  const mergeCheck = await detectMergeConflicts({
    repoRoot: rootRes.value,
    targetRef: fullRef,
    sourceRef: options.worktreeHeadCommitSha,
  });
  if (!mergeCheck.ok) {
    return mergeCheck;
  }

  // Fast-forward when integration branch has not moved since task branched
  if (currentIntSha === options.worktreeBaseCommitSha.toLowerCase()) {
    const ff = await runner.exec([
      'update-ref',
      fullRef,
      options.worktreeHeadCommitSha,
      currentIntSha,
    ]);
    if (!gitSucceeded(ff)) {
      return err(
        createNexaError(
          'E_VERSION_CONFLICT',
          `CAS update-ref failed while fast-forwarding '${fullRef}': ${gitFailureDetail(ff)}`,
        ),
      );
    }
    return ok({
      landed: true,
      noOp: false,
      integrationBranch: options.integrationBranch,
      previousIntegrationSha: currentIntSha,
      landedCommitSha: options.worktreeHeadCommitSha.toLowerCase(),
    });
  }

  // Clean 3-way merge commit synthesized from resultingTreeSha without touching working copy!
  const commitTreeRes = await runner.exec([
    '-c',
    'user.name=NexaForge Control Plane',
    '-c',
    'user.email=nexaforge@local.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit-tree',
    mergeCheck.value.resultingTreeSha,
    '-p',
    currentIntSha,
    '-p',
    options.worktreeHeadCommitSha,
    '-m',
    `nexaforge: land verified task '${options.taskKey}' (${options.taskId})`,
  ]);
  const mergeCommitSha = gitStdoutOrNull(commitTreeRes);
  if (!mergeCommitSha) {
    return err(
      createNexaError(
        'E_INTERNAL',
        `git commit-tree failed during landing: ${gitFailureDetail(commitTreeRes)}`,
      ),
    );
  }

  const casUpdate = await runner.exec([
    'update-ref',
    fullRef,
    mergeCommitSha.toLowerCase(),
    currentIntSha,
  ]);
  if (!gitSucceeded(casUpdate)) {
    return err(
      createNexaError(
        'E_VERSION_CONFLICT',
        `CAS update-ref failed on '${fullRef}': ${gitFailureDetail(casUpdate)}`,
      ),
    );
  }

  return ok({
    landed: true,
    noOp: false,
    integrationBranch: options.integrationBranch,
    previousIntegrationSha: currentIntSha,
    landedCommitSha: mergeCommitSha.toLowerCase(),
  });
}
