// SPDX-License-Identifier: Apache-2.0
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  createNexaError,
  err,
  nowIso,
  ok,
  sha256Hex,
  type NexaError,
  type Result,
} from '@nexaforge/contracts';
import {
  isContainedPath,
  redactSecrets,
  stripWindowsExtendedPrefix,
  validateGitRef,
  validateWorkspaceRoot,
} from '@nexaforge/security';
import { gitFailureDetail, gitStdoutOrNull, gitSucceeded, HardenedGitRunner, requireGitSuccess } from './git-runner.js';
import { matchesRepoGlob } from './glob.js';

export interface DetectMergeConflictsOptions {
  readonly repoRoot: string;
  readonly targetRef: string;
  readonly sourceRef: string;
}

export interface MergeCheckResult {
  readonly clean: true;
  readonly targetCommitSha: string;
  readonly sourceCommitSha: string;
  readonly resultingTreeSha: string;
  readonly conflictingPaths: readonly [];
}

export interface DiffFileEvidence {
  readonly path: string;
  readonly status: 'ADDED' | 'MODIFIED' | 'DELETED';
  readonly additions: number;
  readonly deletions: number;
  readonly beforeSha256: string | null;
  readonly afterSha256: string | null;
  readonly inWriteScope: boolean;
  readonly patchRedacted: string;
}

export interface CollectedDiffEvidence {
  readonly baseCommitSha: string;
  readonly headTreeSha: string;
  readonly files: readonly DiffFileEvidence[];
  readonly totalAdditions: number;
  readonly totalDeletions: number;
  readonly unifiedPatchRedacted: string;
  readonly patchSha256: string;
  readonly redactionCount: number;
}

export interface CollectDiffEvidenceOptions {
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly baseCommitSha: string;
  readonly allowedWriteGlobs?: readonly string[];
  readonly maxPatchCharsPerFile?: number;
}

export interface WorkspaceCheckpoint {
  readonly checkpointId: string;
  readonly checkpointRef: string;
  readonly commitSha: string;
  readonly treeSha: string;
  readonly createdAt: string;
}

export interface CreateWorkspaceCheckpointOptions {
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly taskId: string;
  readonly label?: string;
  readonly commitUncommittedInWorktree?: boolean;
}

export interface RollbackWorktreeOptions {
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly targetCommitSha: string;
}

export interface RollbackWorktreeResult {
  readonly worktreePath: string;
  readonly previousHeadSha: string | null;
  readonly previousTreeSha: string | null;
  readonly restoredCommitSha: string;
  readonly restoredTreeSha: string;
}

/**
 * Parses `git merge-tree --write-tree --messages -z` conflicted output.
 * Format:
 *   Line 1 (before first NUL): `<tree-oid>`
 *   Subsequent NUL-separated records: `<mode> <oid> <stage>\t<filename>`
 *   Followed by empty NUL separator `\0\0` and conflict informational messages!
 */
export function parseMergeTreeNullConflictOutput(buf: Buffer): {
  readonly treeSha: string | null;
  readonly conflictingPaths: string[];
  readonly messages: string[];
} {
  const records = buf.toString('utf8').split('\0');
  const treeMatch = /^([a-f0-9]{40})/i.exec(records.shift()?.trim() ?? '');
  const treeSha = treeMatch === null ? null : (treeMatch[1] ?? '').toLowerCase();

  const conflictPaths = new Set<string>();
  const messages: string[] = [];
  const stageRecordRe = /^[0-7]{6}\s+[a-f0-9]{40}\s+[123]\t(.+)$/;
  const conflictMsgRe = /CONFLICT \([^)]+\): .*? in (.+)$/m;

  for (const tok of records) {
    const stage = stageRecordRe.exec(tok);
    if (stage?.[1] !== undefined) {
      conflictPaths.add(stage[1].replace(/\\/g, '/'));
      continue;
    }
    if (tok.startsWith('Auto-merging ') || tok.includes('CONFLICT (')) {
      messages.push(tok.trim());
      const match = conflictMsgRe.exec(tok.trim());
      if (match?.[1] !== undefined) {
        conflictPaths.add(match[1].trim().replace(/\\/g, '/'));
      }
    }
  }

  return {
    treeSha,
    conflictingPaths: [...conflictPaths].sort(),
    messages,
  };
}

/**
 * Non-destructive merge-conflict detector (`S4`, `SC-OWN-04`):
 * Uses `git merge-tree --write-tree --messages -z <targetRef> <sourceRef>` (Git >= 2.38, host `2.51.0`),
 * computing the 3-way merge purely in Git object storage WITHOUT touching the index, HEAD, or
 * uncommitted files in the main working tree!
 * Returns `Err(E_MERGE_CONFLICT)` with exact `conflictingPaths` if any conflict exists.
 */
export async function detectMergeConflicts(
  opts: DetectMergeConflictsOptions,
): Promise<Result<MergeCheckResult, NexaError>> {
  const validRoot = validateWorkspaceRoot(opts.repoRoot);
  if (!validRoot.ok) {
    return validRoot;
  }
  const repoRootReal = validRoot.value;

  for (const ref of [opts.targetRef, opts.sourceRef]) {
    const validRef = ref === 'HEAD' ? ok('HEAD') : validateGitRef(ref);
    if (!validRef.ok) return validRef;
  }

  const runner = new HardenedGitRunner(repoRootReal);

  const [targetShaRes, sourceShaRes] = await Promise.all([
    runner.exec(['rev-parse', '--verify', `${opts.targetRef}^{commit}`], { readOnly: true }),
    runner.exec(['rev-parse', '--verify', `${opts.sourceRef}^{commit}`], { readOnly: true }),
  ]);
  const targetOut = gitStdoutOrNull(targetShaRes);
  const sourceOut = gitStdoutOrNull(sourceShaRes);
  if (targetOut === null || sourceOut === null) {
    const badRef = targetOut === null ? opts.targetRef : opts.sourceRef;
    return err(
      createNexaError('E_VALIDATION', `Cannot resolve ref '${badRef}' to a commit`, {
        details: { targetRef: opts.targetRef, sourceRef: opts.sourceRef, unresolvedRef: badRef },
      }),
    );
  }
  const targetCommitSha = targetOut.toLowerCase();
  const sourceCommitSha = sourceOut.toLowerCase();

  const mergeRes = await runner.exec(
    ['merge-tree', '--write-tree', '--messages', '-z', targetCommitSha, sourceCommitSha],
    { readOnly: true },
  );
  if (!mergeRes.ok) {
    return mergeRes;
  }

  if (mergeRes.value.exitCode === 0) {
    const treeSha = parseMergeTreeNullConflictOutput(mergeRes.value.stdoutBuffer).treeSha;
    if (treeSha === null) {
      return err(
        createNexaError('E_INTERNAL', `Unexpected merge-tree output: '${mergeRes.value.stdout.slice(0, 80)}'`),
      );
    }
    return ok({
      clean: true,
      targetCommitSha,
      sourceCommitSha,
      resultingTreeSha: treeSha,
      conflictingPaths: [],
    });
  }

  if (mergeRes.value.exitCode === 1) {
    const parsed = parseMergeTreeNullConflictOutput(mergeRes.value.stdoutBuffer);
    return err(
      createNexaError(
        'E_MERGE_CONFLICT',
        `Merge conflict detected between '${opts.targetRef}' and '${opts.sourceRef}' in ${String(parsed.conflictingPaths.length)} file(s): ${parsed.conflictingPaths.join(', ')}`,
        {
          retriable: false,
          details: {
            targetRef: opts.targetRef,
            sourceRef: opts.sourceRef,
            targetCommitSha,
            sourceCommitSha,
            conflictingPaths: parsed.conflictingPaths,
            messages: parsed.messages,
          },
        },
      ),
    );
  }

  return err(
    createNexaError(
      'E_INTERNAL',
      `git merge-tree exited with unexpected code ${String(mergeRes.value.exitCode)}: ${mergeRes.value.stderr.trim()}`,
      { details: { exitCode: mergeRes.value.exitCode } },
    ),
  );
}

/**
 * Writes the current working-tree state of `worktreeReal` (including untracked files, while
 * honoring `info/exclude` for `.nexaforge-lock` / `.nexaforge-run/`) to a Git tree object,
 * then restores the worktree's index back to its prior tree so the index state is preserved
 * without requiring `GIT_INDEX_FILE` (which is blocked by `SC-ENV-02`).
 */
async function snapshotWorktreeToGitTree(
  runner: HardenedGitRunner,
  worktreeReal: string,
): Promise<Result<string, NexaError>> {
  const priorIndexTree = gitStdoutOrNull(await runner.exec(['write-tree'], { cwd: worktreeReal }));

  try {
    const addRes = await runner.exec(['add', '--all', '--', '.'], {
      cwd: worktreeReal,
    });
    if (!gitSucceeded(addRes)) {
      return err(createNexaError('E_INTERNAL', `Snapshot git add failed: ${gitFailureDetail(addRes)}`));
    }

    // Defensive unstage of control-plane lock/run files in case worktree `info/exclude` was absent.
    await runner.exec(['reset', '-q', 'HEAD', '--', '.nexaforge-lock', '.nexaforge-run'], {
      cwd: worktreeReal,
    });

    const treeSha = (gitStdoutOrNull(await runner.exec(['write-tree'], { cwd: worktreeReal })) ?? '').toLowerCase();
    if (!/^[a-f0-9]{40}$/.test(treeSha)) {
      return err(createNexaError('E_INTERNAL', 'Failed to compute snapshot Git tree SHA'));
    }
    return ok(treeSha);
  } finally {
    // Restore the worktree index exactly as it was before the snapshot.
    await runner.exec(['read-tree', priorIndexTree ?? 'HEAD'], { cwd: worktreeReal });
  }
}

async function hashGitBlobSha256(
  runner: HardenedGitRunner,
  worktreeReal: string,
  revAndPath: string,
): Promise<string | null> {
  const res = await runner.exec(['cat-file', '-p', revAndPath], {
    cwd: worktreeReal,
    readOnly: true,
  });
  return gitSucceeded(res) ? sha256Hex(res.value.stdoutBuffer) : null;
}

/**
 * Collects tamper-evident, secret-redacted diff evidence (`DiffFileEvidence[]`, line counts,
 * before/after SHA-256 content digests, and unified patch SHA-256) between `baseCommitSha`
 * and the current state of `worktreePath` (covering both committed and uncommitted edits).
 */
export async function collectDiffEvidence(
  opts: CollectDiffEvidenceOptions,
): Promise<Result<CollectedDiffEvidence, NexaError>> {
  const validRepo = validateWorkspaceRoot(opts.repoRoot);
  if (!validRepo.ok) return validRepo;
  const validWt = validateWorkspaceRoot(opts.worktreePath);
  if (!validWt.ok) return validWt;

  const repoRootReal = validRepo.value;
  const wtReal = validWt.value;
  const runner = new HardenedGitRunner(repoRootReal);

  const treeRes = await snapshotWorktreeToGitTree(runner, wtReal);
  if (!treeRes.ok) {
    return treeRes;
  }
  const headTreeSha = treeRes.value;

  const [nameStatusRes, numstatRes, unifiedPatchRes] = await Promise.all([
    runner.exec(
      [
        'diff',
        '--name-status',
        '-z',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        opts.baseCommitSha,
        headTreeSha,
      ],
      { cwd: wtReal, readOnly: true },
    ),
    runner.exec(
      [
        'diff',
        '--numstat',
        '-z',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        opts.baseCommitSha,
        headTreeSha,
      ],
      { cwd: wtReal, readOnly: true },
    ),
    runner.exec(
      [
        'diff',
        '--unified=3',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        opts.baseCommitSha,
        headTreeSha,
      ],
      { cwd: wtReal, readOnly: true },
    ),
  ]);

  // Fail closed: evidence that silently came back empty would claim "no changes".
  const diffOutputs = requireGitSuccess(
    [nameStatusRes, numstatRes, unifiedPatchRes],
    'git diff failed while collecting evidence',
  );
  if (!diffOutputs.ok) {
    return diffOutputs;
  }
  const [nameStatusOut, numstatOut, unifiedPatchOut] = diffOutputs.value;

  // Parse `--numstat -z`: `<added>\t<deleted>\t<path>\0` (binary files report `-` counts -> 0).
  const statsByPath = new Map<string, { additions: number; deletions: number }>();
  for (const rec of numstatOut.stdout.split('\0')) {
    const m = /^([0-9-]+)\t([0-9-]+)\t(.+)$/.exec(rec);
    if (m?.[3] !== undefined) {
      statsByPath.set(m[3].replace(/\\/g, '/'), {
        additions: Number(m[1]) || 0,
        deletions: Number(m[2]) || 0,
      });
    }
  }

  // Parse `--name-status -z`: `M\0path\0`
  const nsRecords = nameStatusOut.stdout.split('\0')[Symbol.iterator]();
  const changedItems: Array<{ status: 'ADDED' | 'MODIFIED' | 'DELETED'; path: string }> = [];
  for (let st = nsRecords.next(); !st.done; st = nsRecords.next()) {
    const pathRec = nsRecords.next();
    if (st.value.length === 0 || pathRec.done === true) {
      continue;
    }
    const mapped: 'ADDED' | 'MODIFIED' | 'DELETED' =
      st.value.startsWith('A') ? 'ADDED' : st.value.startsWith('D') ? 'DELETED' : 'MODIFIED';
    changedItems.push({ status: mapped, path: pathRec.value.replace(/\\/g, '/') });
  }

  const maxChars = opts.maxPatchCharsPerFile ?? 100_000;
  const allowedGlobs = opts.allowedWriteGlobs ?? [];
  let totalAdditions = 0;
  let totalDeletions = 0;
  let totalRedactions = 0;
  const files: DiffFileEvidence[] = [];

  for (const item of changedItems) {
    const filePatchRes = await runner.exec(
      [
        'diff',
        '--unified=3',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        opts.baseCommitSha,
        headTreeSha,
        '--',
        item.path,
      ],
      { cwd: wtReal, readOnly: true },
    );

    if (!gitSucceeded(filePatchRes)) {
      return err(
        createNexaError('E_INTERNAL', `git diff failed for '${item.path}': ${gitFailureDetail(filePatchRes)}`),
      );
    }
    const redactedFilePatch = redactSecrets(filePatchRes.value.stdout);
    totalRedactions += redactedFilePatch.redactionCount;

    const beforeSha256 =
      item.status === 'ADDED'
        ? null
        : await hashGitBlobSha256(runner, wtReal, `${opts.baseCommitSha}:${item.path}`);
    const afterSha256 =
      item.status === 'DELETED'
        ? null
        : await hashGitBlobSha256(runner, wtReal, `${headTreeSha}:${item.path}`);

    const st = statsByPath.get(item.path) ?? { additions: 0, deletions: 0 };
    totalAdditions += st.additions;
    totalDeletions += st.deletions;

    files.push({
      path: item.path,
      status: item.status,
      additions: st.additions,
      deletions: st.deletions,
      beforeSha256,
      afterSha256,
      inWriteScope: allowedGlobs.length === 0 ? false : matchesRepoGlob(item.path, allowedGlobs),
      patchRedacted: redactedFilePatch.text.slice(0, maxChars),
    });
  }

  const redactedFull = redactSecrets(unifiedPatchOut.stdout);
  totalRedactions = Math.max(totalRedactions, redactedFull.redactionCount);

  return ok({
    baseCommitSha: opts.baseCommitSha.toLowerCase(),
    headTreeSha,
    files,
    totalAdditions,
    totalDeletions,
    unifiedPatchRedacted: redactedFull.text,
    patchSha256: sha256Hex(redactedFull.text),
    redactionCount: totalRedactions,
  });
}

function assertManagedWorktreePath(
  repoRootReal: string,
  worktreePath: string,
): Result<string, NexaError> {
  const worktreesBaseDir = path.join(repoRootReal, '.nexaforge', 'worktrees');
  if (!fs.existsSync(worktreesBaseDir) || !fs.existsSync(worktreePath)) {
    return err(
      createNexaError('E_NOT_FOUND', `Managed worktree path does not exist: ${worktreePath}`, {
        details: { worktreePath },
      }),
    );
  }
  const baseReal = stripWindowsExtendedPrefix(fs.realpathSync.native(worktreesBaseDir));
  const wtReal = stripWindowsExtendedPrefix(fs.realpathSync.native(worktreePath));
  if (!isContainedPath(baseReal, wtReal) || isContainedPath(wtReal, baseReal)) {
    return err(
      createNexaError(
        'E_PATH_ESCAPE',
        `Refusing destructive workspace operation outside .nexaforge/worktrees/: ${worktreePath}`,
        { details: { worktreePath: wtReal } },
      ),
    );
  }
  return ok(wtReal);
}

/**
 * Creates an immutable Git checkpoint ref (`refs/nexaforge/checkpoints/<taskId>/<id>`) capturing
 * the exact tree of a managed worktree so retries or partial failures can roll back deterministically.
 */
export async function createWorkspaceCheckpoint(
  opts: CreateWorkspaceCheckpointOptions,
): Promise<Result<WorkspaceCheckpoint, NexaError>> {
  const validRepo = validateWorkspaceRoot(opts.repoRoot);
  if (!validRepo.ok) return validRepo;
  const repoRootReal = validRepo.value;

  const wtCheck = assertManagedWorktreePath(repoRootReal, opts.worktreePath);
  if (!wtCheck.ok) return wtCheck;
  const wtReal = wtCheck.value;

  const runner = new HardenedGitRunner(repoRootReal);
  const headRes = await runner.exec(['rev-parse', '--verify', 'HEAD'], {
    cwd: wtReal,
    readOnly: true,
  });
  const parentCommit = gitStdoutOrNull(headRes);
  if (parentCommit === null) {
    return err(createNexaError('E_INTERNAL', 'Cannot resolve worktree HEAD for checkpoint'));
  }

  const treeRes = await snapshotWorktreeToGitTree(runner, wtReal);
  if (!treeRes.ok) return treeRes;
  const treeSha = treeRes.value;

  const label = (opts.label ?? 'ckpt').replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 40);
  const checkpointId = `${label}-${crypto.randomBytes(4).toString('hex')}`;
  const checkpointRef = `refs/nexaforge/checkpoints/${opts.taskId}/${checkpointId}`;
  const validRef = validateGitRef(checkpointRef);
  if (!validRef.ok) return validRef;

  const commitTreeRes = await runner.exec(
    ['commit-tree', treeSha, '-p', parentCommit, '-m', `nexaforge checkpoint ${checkpointId}`],
    {
      cwd: wtReal,
      extraEnv: {
        GIT_AUTHOR_NAME: 'NexaForge Control Plane',
        GIT_AUTHOR_EMAIL: 'control-plane@nexaforge.local',
        GIT_COMMITTER_NAME: 'NexaForge Control Plane',
        GIT_COMMITTER_EMAIL: 'control-plane@nexaforge.local',
      },
    },
  );
  if (!gitSucceeded(commitTreeRes)) {
    return err(
      createNexaError(
        'E_INTERNAL',
        `git commit-tree failed during checkpoint: ${gitFailureDetail(commitTreeRes)}`,
      ),
    );
  }
  const commitSha = commitTreeRes.value.stdout.trim().toLowerCase();

  const updateRefRes = await runner.exec(['update-ref', checkpointRef, commitSha], {
    cwd: wtReal,
  });
  if (!gitSucceeded(updateRefRes)) {
    return err(createNexaError('E_INTERNAL', 'Failed to write checkpoint Git ref'));
  }

  if (opts.commitUncommittedInWorktree === true) {
    await runner.exec(['reset', '--soft', commitSha], { cwd: wtReal });
  }

  return ok({
    checkpointId,
    checkpointRef,
    commitSha,
    treeSha,
    createdAt: nowIso(),
  });
}

/**
 * Deterministically rolls back an isolated NexaForge task worktree to `targetCommitSha` (`CE-8`):
 * - Strictly refuses (`E_PATH_ESCAPE`) if `worktreePath` is the user's main checkout!
 * - Resets index + working tree and cleans untracked files (preserving `.nexaforge-lock`).
 * - Verifies post-rollback Git tree SHA matches `targetCommitSha^{tree}` byte-for-byte.
 */
export async function rollbackWorktree(
  opts: RollbackWorktreeOptions,
): Promise<Result<RollbackWorktreeResult, NexaError>> {
  const validRepo = validateWorkspaceRoot(opts.repoRoot);
  if (!validRepo.ok) return validRepo;
  const repoRootReal = validRepo.value;

  const wtCheck = assertManagedWorktreePath(repoRootReal, opts.worktreePath);
  if (!wtCheck.ok) return wtCheck;
  const wtReal = wtCheck.value;

  const validTarget = validateGitRef(opts.targetCommitSha);
  if (!validTarget.ok) return validTarget;

  const runner = new HardenedGitRunner(repoRootReal);

  const [targetCommitRes, targetTreeRes] = await Promise.all([
    runner.exec(['rev-parse', '--verify', `${opts.targetCommitSha}^{commit}`], {
      cwd: wtReal,
      readOnly: true,
    }),
    runner.exec(['rev-parse', '--verify', `${opts.targetCommitSha}^{tree}`], {
      cwd: wtReal,
      readOnly: true,
    }),
  ]);
  const resolvedCommitSha = gitStdoutOrNull(targetCommitRes);
  const expectedTreeSha = gitStdoutOrNull(targetTreeRes);
  if (resolvedCommitSha === null || expectedTreeSha === null) {
    return err(
      createNexaError(
        'E_VALIDATION',
        `Cannot resolve rollback target '${opts.targetCommitSha}' to a valid commit`,
        { details: { targetCommitSha: opts.targetCommitSha } },
      ),
    );
  }

  // Pre-rollback evidence (index-mutating snapshot runs alone, never concurrently with other git calls).
  const previousHeadSha = gitStdoutOrNull(
    await runner.exec(['rev-parse', '--verify', 'HEAD'], { cwd: wtReal, readOnly: true }),
  );
  const prevTreeRes = await snapshotWorktreeToGitTree(runner, wtReal);

  const resetRes = await runner.exec(['reset', '--hard', resolvedCommitSha], {
    cwd: wtReal,
    disableRepoFilters: true,
  });
  if (!gitSucceeded(resetRes)) {
    return err(
      createNexaError(
        'E_INTERNAL',
        `git reset --hard failed during worktree rollback: ${gitFailureDetail(resetRes)}`,
      ),
    );
  }

  const cleanRes = await runner.exec(
    ['clean', '-fd', '-e', '.nexaforge-lock', '-e', '.nexaforge-run'],
    { cwd: wtReal },
  );
  if (!gitSucceeded(cleanRes)) {
    return err(
      createNexaError(
        'E_INTERNAL',
        `git clean failed during worktree rollback: ${gitFailureDetail(cleanRes)}`,
      ),
    );
  }

  const postTreeRes = await snapshotWorktreeToGitTree(runner, wtReal);
  const actualTreeSha = postTreeRes.ok ? postTreeRes.value : null;
  if (actualTreeSha !== expectedTreeSha) {
    return err(
      createNexaError(
        'E_INTERNAL',
        `Post-rollback tree verification failed (${String(actualTreeSha)} !== ${expectedTreeSha})`,
        { details: { actualTreeSha, expectedTreeSha } },
      ),
    );
  }

  return ok({
    worktreePath: wtReal,
    previousHeadSha,
    previousTreeSha: prevTreeRes.ok ? prevTreeRes.value : null,
    restoredCommitSha: resolvedCommitSha,
    restoredTreeSha: actualTreeSha,
  });
}
