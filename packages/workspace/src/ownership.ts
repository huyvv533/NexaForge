// SPDX-License-Identifier: Apache-2.0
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
import type { NexaDatabase } from '@nexaforge/database';
import {
  isContainedPath,
  isProtectedRepoPath,
  resolveInside,
  stripWindowsExtendedPrefix,
  validateRepoRelativePath,
  validateWorkspaceRoot,
} from '@nexaforge/security';
import { emptyGitResult, HardenedGitRunner, requireGitSuccess } from './git-runner.js';
import { globsOverlap, matchesRepoGlob, validateOwnershipGlob } from './glob.js';
import { isWorktreeControlFile, parsePorcelainV1Z } from './porcelain.js';

/**
 * Persisted ownership lock row. Mirrors `@nexaforge/contracts#OwnershipLock` field-for-field, but keeps
 * IDs as plain strings because callers (scheduler, CLI, tests) pass IDs already validated upstream.
 */
export interface OwnershipLockRecord {
  readonly workflowRunId: string;
  readonly taskId: string;
  readonly leaseId: string;
  readonly mode: 'READ' | 'WRITE';
  readonly glob: string;
  readonly acquiredAt: string;
}

export interface AcquireOwnershipLocksRequest {
  readonly workflowRunId: string;
  readonly taskId: string;
  readonly leaseId: string;
  readonly writeGlobs?: readonly string[];
  readonly readGlobs?: readonly string[];
}

export interface OwnershipConflictDetail {
  readonly conflictingTaskId: string;
  readonly existingMode: 'READ' | 'WRITE';
  readonly existingGlob: string;
  readonly requestedMode: 'READ' | 'WRITE';
  readonly requestedGlob: string;
}

export interface ScopeViolationOffender {
  readonly path: string;
  readonly reason:
    | 'OUT_OF_WRITE_SCOPE'
    | 'PROTECTED_PATH'
    | 'GIT_SYMLINK_MODE_120000'
    | 'GIT_SUBMODULE_MODE_160000'
    | 'CASE_FOLD_COLLISION';
  readonly gitMode: string | null;
  readonly blobSha256: string | null;
}

export interface CheckScopeComplianceOptions {
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly baseCommitSha: string;
  readonly targetRef?: string;
  readonly allowedWriteGlobs: readonly string[];
  readonly allowProtectedPaths?: boolean;
  readonly allowSymlinks?: boolean;
}

export interface ScopeComplianceReport {
  readonly compliant: true;
  readonly checkedFiles: readonly string[];
  readonly allowedWriteGlobs: readonly string[];
}

interface RawLockRow {
  workflow_run_id: string;
  task_id: string;
  lease_id: string;
  mode: 'READ' | 'WRITE';
  glob: string;
  acquired_at: number;
}

const PROTECTED_ROOT_BUILD_FILES = new Set([
  'package.json',
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lockb',
  '.npmrc',
  '.gitignore',
]);

function isProtectedUnlessExplicitLiteralOrScoped(
  relPosixPath: string,
  allowedWriteGlobs: readonly string[],
  allowProtectedOverride: boolean,
): boolean {
  if (allowProtectedOverride) {
    return false;
  }
  const lower = relPosixPath.toLowerCase();
  if (isProtectedRepoPath(relPosixPath)) {
    // Allow only when an allowedWriteGlob explicitly starts with the protected prefix (e.g. `.github/**`).
    const prefix = lower.split('/')[0] ?? '';
    return !allowedWriteGlobs.some((g) => g.toLowerCase().startsWith(prefix));
  }
  const base = lower.slice(lower.lastIndexOf('/') + 1);
  if (PROTECTED_ROOT_BUILD_FILES.has(base) && !lower.includes('/')) {
    // Allow editing root `package.json` / `.gitignore` ONLY if explicitly listed by exact filename in write scope.
    return !allowedWriteGlobs.some((g) => g.replace(/^\.\//, '').toLowerCase() === lower);
  }
  return false;
}

/**
 * Atomically acquires READ/WRITE file-ownership locks inside a SQLite `BEGIN IMMEDIATE`
 * transaction (`SC-OWN-02`, `SC-CONC-01`).
 * Rejects overlapping concurrent WRITE-vs-WRITE or WRITE-vs-READ locks with `E_LEASE_CONFLICT`.
 */
export function acquireOwnershipLocks(
  db: NexaDatabase,
  req: AcquireOwnershipLocksRequest,
): Result<readonly OwnershipLockRecord[], NexaError> {
  const writeGlobs = req.writeGlobs ?? [];
  const readGlobs = req.readGlobs ?? [];

  const normalizedWrites: string[] = [];
  for (const g of writeGlobs) {
    const v = validateOwnershipGlob(g);
    if (!v.ok) return v;
    normalizedWrites.push(v.value);
  }

  const normalizedReads: string[] = [];
  for (const g of readGlobs) {
    const v = validateOwnershipGlob(g);
    if (!v.ok) return v;
    normalizedReads.push(v.value);
  }

  const requested: Array<{ mode: 'READ' | 'WRITE'; glob: string }> = [
    ...normalizedWrites.map((glob) => ({ mode: 'WRITE' as const, glob })),
    ...normalizedReads.map((glob) => ({ mode: 'READ' as const, glob })),
  ];

  if (requested.length === 0) {
    return ok([]);
  }

  return db.withImmediateTransaction((rawDb) => {
    const existingRows = rawDb
      .prepare(
        `SELECT workflow_run_id, task_id, lease_id, mode, glob, acquired_at
           FROM ownership_locks
          WHERE workflow_run_id = ? AND task_id <> ?`,
      )
      .all(req.workflowRunId, req.taskId) as unknown as RawLockRow[];

    const conflicts: OwnershipConflictDetail[] = [];
    for (const reqItem of requested) {
      for (const ex of existingRows) {
        // READ + READ is compatible; WRITE + READ, READ + WRITE, and WRITE + WRITE conflict if globs overlap.
        const modesConflict = reqItem.mode === 'WRITE' || ex.mode === 'WRITE';
        if (modesConflict && globsOverlap(reqItem.glob, ex.glob)) {
          conflicts.push({
            conflictingTaskId: ex.task_id,
            existingMode: ex.mode,
            existingGlob: ex.glob,
            requestedMode: reqItem.mode,
            requestedGlob: reqItem.glob,
          });
        }
      }
    }

    if (conflicts.length > 0) {
      return err(
        createNexaError(
          'E_LEASE_CONFLICT',
          `File ownership lock conflict for task '${req.taskId}' against active task '${conflicts[0]?.conflictingTaskId ?? 'unknown'}'`,
          {
            retriable: true,
            details: {
              taskId: req.taskId,
              workflowRunId: req.workflowRunId,
              conflicts,
            },
          },
        ),
      );
    }

    const nowMs = Date.now();
    const acquiredIso = nowIso(nowMs);
    const insertStmt = rawDb.prepare(
      `INSERT OR REPLACE INTO ownership_locks (
         workflow_run_id, task_id, lease_id, mode, glob, acquired_at
       ) VALUES (?, ?, ?, ?, ?, ?)`,
    );

    const inserted: OwnershipLockRecord[] = [];
    for (const item of requested) {
      insertStmt.run(
        req.workflowRunId,
        req.taskId,
        req.leaseId,
        item.mode,
        item.glob,
        nowMs,
      );
      inserted.push({
        workflowRunId: req.workflowRunId,
        taskId: req.taskId,
        leaseId: req.leaseId,
        mode: item.mode,
        glob: item.glob,
        acquiredAt: acquiredIso,
      });
    }

    return ok(inserted);
  });
}

/**
 * Releases active file-ownership locks held by a task (and optionally scoped to a specific `leaseId`).
 */
export function releaseOwnershipLocks(
  db: NexaDatabase,
  opts: {
    readonly workflowRunId: string;
    readonly taskId: string;
    readonly leaseId?: string;
  },
): number {
  return db.withImmediateTransaction((rawDb) => {
    if (opts.leaseId !== undefined) {
      const res = rawDb
        .prepare(
          `DELETE FROM ownership_locks
            WHERE workflow_run_id = ? AND task_id = ? AND lease_id = ?`,
        )
        .run(opts.workflowRunId, opts.taskId, opts.leaseId);
      return Number(res.changes);
    }
    const res = rawDb
      .prepare(`DELETE FROM ownership_locks WHERE workflow_run_id = ? AND task_id = ?`)
      .run(opts.workflowRunId, opts.taskId);
    return Number(res.changes);
  });
}

/**
 * Lists currently held ownership locks for a workflow run.
 */
export function listOwnershipLocks(
  db: NexaDatabase,
  workflowRunId: string,
): readonly OwnershipLockRecord[] {
  const rows = db.db
    .prepare(
      `SELECT workflow_run_id, task_id, lease_id, mode, glob, acquired_at
         FROM ownership_locks
        WHERE workflow_run_id = ?
        ORDER BY acquired_at ASC, task_id ASC, mode ASC, glob ASC`,
    )
    .all(workflowRunId) as unknown as RawLockRow[];

  return rows.map((r) => ({
    workflowRunId: r.workflow_run_id,
    taskId: r.task_id,
    leaseId: r.lease_id,
    mode: r.mode,
    glob: r.glob,
    acquiredAt: nowIso(r.acquired_at),
  }));
}

interface ParsedRawDiffItem {
  readonly oldMode: string;
  readonly newMode: string;
  readonly status: string;
  readonly path: string;
}

/**
 * Parses `git diff --raw -z --no-renames` output (`:oldMode newMode oldSha newSha status\0path\0`).
 */
export function parseGitRawDiffNull(buf: Buffer): ParsedRawDiffItem[] {
  const records = buf.toString('utf8').split('\0')[Symbol.iterator]();
  const items: ParsedRawDiffItem[] = [];
  const metaRe = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])/;

  for (let rec = records.next(); !rec.done; rec = records.next()) {
    if (!rec.value.startsWith(':')) {
      continue;
    }
    const pathRec = records.next();
    const filePath = pathRec.done === true ? '' : pathRec.value;
    if (filePath.length === 0) {
      continue;
    }
    // `:100644 100644 <sha1> <sha2> M`. An unparsable header is kept (fail-closed) with unknown modes so
    // the path is still checked against the write scope.
    const m = metaRe.exec(rec.value);
    items.push({
      oldMode: m?.[1] ?? '000000',
      newMode: m?.[2] ?? '000000',
      status: m?.[3] ?? '?',
      path: filePath.replace(/\\/g, '/'),
    });
  }
  return items;
}

function hashDiskFileSha256Safe(absPath: string): string | null {
  try {
    const st = fs.lstatSync(absPath);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 32 * 1024 * 1024) {
      return null;
    }
    return sha256Hex(fs.readFileSync(absPath));
  } catch {
    return null;
  }
}

/**
 * Gate 2 (`G2_FILE_SCOPE`) & `SC-LINK-01..04` / `SC-OWN-03` deterministic compliance verifier:
 * 1. Computes touched files itself via hardened `git diff --raw -z --no-renames` + `git status --porcelain=v1 -z --untracked-files=all`.
 * 2. Inspects on-disk paths for symlinks / NTFS junctions (`lstatSync` + `resolveInside`) -> `E_PATH_ESCAPE`.
 * 3. Rejects Git symlink mode `120000` and submodule mode `160000` -> `E_SCOPE_VIOLATION`.
 * 4. Rejects case-folding collisions, protected paths, and edits outside `allowedWriteGlobs` -> `E_SCOPE_VIOLATION`.
 */
export async function checkScopeCompliance(
  opts: CheckScopeComplianceOptions,
): Promise<Result<ScopeComplianceReport, NexaError>> {
  const validRepo = validateWorkspaceRoot(opts.repoRoot);
  if (!validRepo.ok) {
    return validRepo;
  }
  const validWt = validateWorkspaceRoot(opts.worktreePath);
  if (!validWt.ok) {
    return validWt;
  }
  const repoRootReal = validRepo.value;
  const wtReal = validWt.value;

  for (const g of opts.allowedWriteGlobs) {
    const gv = validateOwnershipGlob(g);
    if (!gv.ok) {
      return gv;
    }
  }

  const runner = new HardenedGitRunner(repoRootReal);

  const diffArgs = opts.targetRef
    ? [
        'diff',
        '--raw',
        '-z',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        opts.baseCommitSha,
        opts.targetRef,
      ]
    : [
        'diff',
        '--raw',
        '-z',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        opts.baseCommitSha,
      ];

  const worktreeMode = opts.targetRef === undefined;
  const [diffRes, cachedDiffRes, statusRes] = await Promise.all([
    runner.exec(diffArgs, { cwd: wtReal, readOnly: true }),
    // Staged index entries (`--cached`) catch `120000` symlinks / `160000` gitlinks that exist only in
    // the index (e.g. Windows with `core.symlinks=false`). Commit-to-commit mode needs neither.
    worktreeMode
      ? runner.exec(
          ['diff', '--cached', '--raw', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', opts.baseCommitSha],
          { cwd: wtReal, readOnly: true },
        )
      : Promise.resolve(emptyGitResult()),
    worktreeMode
      ? runner.exec(['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: wtReal, readOnly: true })
      : Promise.resolve(emptyGitResult()),
  ]);

  // Fail closed: if ANY evidence source is unavailable, Gate 2 cannot prove compliance.
  const evidence = requireGitSuccess([diffRes, cachedDiffRes, statusRes], 'git diff failed during scope check');
  if (!evidence.ok) {
    return evidence;
  }
  const [diffOut, cachedOut, statusOut] = evidence.value;

  const candidateMap = new Map<string, { newMode: string | null; status: string }>();
  for (const item of [...parseGitRawDiffNull(diffOut.stdoutBuffer), ...parseGitRawDiffNull(cachedOut.stdoutBuffer)]) {
    if (isWorktreeControlFile(item.path)) {
      continue;
    }
    const existing = candidateMap.get(item.path);
    // Keep the most dangerous mode seen for a path (link/gitlink beats regular file).
    if (existing === undefined || item.newMode === '120000' || item.newMode === '160000') {
      candidateMap.set(item.path, { newMode: item.newMode, status: item.status });
    }
  }

  for (const entry of parsePorcelainV1Z(statusOut.stdoutBuffer)) {
    if (!isWorktreeControlFile(entry.path) && !candidateMap.has(entry.path)) {
      candidateMap.set(entry.path, { newMode: null, status: entry.xy.trim() });
    }
  }

  const offenders: ScopeViolationOffender[] = [];
  const checkedFiles: string[] = [];
  const caseFoldSeen = new Map<string, string>();

  for (const [relPath, meta] of candidateMap.entries()) {
    // 1. Validate syntactic Windows/POSIX repo-relative path safety (`SC-PATH-03`, `SC-PATH-05`).
    const validRel = validateRepoRelativePath(relPath, { allowDotGit: false });
    if (!validRel.ok) {
      return validRel;
    }

    checkedFiles.push(relPath);

    // 2. Check case-folding collision (`SC-LINK-04`).
    const folded = relPath.normalize('NFC').toLowerCase();
    const priorSameFold = caseFoldSeen.get(folded);
    if (priorSameFold !== undefined && priorSameFold !== relPath) {
      offenders.push({
        path: relPath,
        reason: 'CASE_FOLD_COLLISION',
        gitMode: meta.newMode,
        blobSha256: null,
      });
      continue;
    }
    caseFoldSeen.set(folded, relPath);

    // 3. Check Git mode `160000` (submodule/gitlink) and `120000` (symlink) (`SC-LINK-04`).
    if (meta.newMode === '160000') {
      offenders.push({
        path: relPath,
        reason: 'GIT_SUBMODULE_MODE_160000',
        gitMode: meta.newMode,
        blobSha256: null,
      });
      continue;
    }

    if (meta.newMode === '120000' && !(opts.allowSymlinks ?? false)) {
      offenders.push({
        path: relPath,
        reason: 'GIT_SYMLINK_MODE_120000',
        gitMode: meta.newMode,
        blobSha256: null,
      });
      continue;
    }

    // 4. On-disk symlink / NTFS junction inspection (`SC-LINK-01`, `SC-LINK-04`).
    if (!opts.targetRef) {
      const segments = relPath.split('/');
      let cursor = wtReal;
      for (const seg of segments) {
        cursor = path.join(cursor, seg);
        try {
          const st = fs.lstatSync(cursor);
          if (st.isSymbolicLink()) {
            let linkReal: string | null = null;
            try {
              linkReal = stripWindowsExtendedPrefix(fs.realpathSync.native(cursor));
            } catch {
              linkReal = null;
            }
            if (!linkReal || !isContainedPath(wtReal, linkReal)) {
              return err(
                createNexaError(
                  'E_PATH_ESCAPE',
                  `Symlink or NTFS junction at '${relPath}' points outside worktree boundary`,
                  {
                    retriable: false,
                    details: { path: relPath, resolvedTarget: linkReal },
                  },
                ),
              );
            }
            if (!(opts.allowSymlinks ?? false)) {
              offenders.push({
                path: relPath,
                reason: 'GIT_SYMLINK_MODE_120000',
                gitMode: meta.newMode ?? '120000',
                blobSha256: null,
              });
              break;
            }
          }
        } catch (e: unknown) {
          const code = (e as NodeJS.ErrnoException | undefined)?.code;
          if (code === 'ENOENT') {
            break; // Deleted file is valid to check against write scope below.
          }
          return err(
            createNexaError('E_PATH_ESCAPE', `Failed to inspect path '${relPath}' on disk`),
          );
        }
      }

      const fullDiskPath = path.join(wtReal, ...segments);
      if (fs.existsSync(fullDiskPath) && !(opts.allowSymlinks ?? false)) {
        const inside = resolveInside(wtReal, relPath, {
          mustExist: true,
          allowRoot: false,
          allowContainedSymlinkRead: false,
        });
        if (!inside.ok) {
          return inside;
        }
      }
    }

    const diskPath = path.join(wtReal, ...relPath.split('/'));
    const blobSha = hashDiskFileSha256Safe(diskPath);

    // 5. Protected path enforcement (`SC-OWN-03`).
    if (
      isProtectedUnlessExplicitLiteralOrScoped(
        relPath,
        opts.allowedWriteGlobs,
        opts.allowProtectedPaths ?? false,
      )
    ) {
      offenders.push({
        path: relPath,
        reason: 'PROTECTED_PATH',
        gitMode: meta.newMode,
        blobSha256: blobSha,
      });
      continue;
    }

    // 6. Write ownership glob match (`G2_FILE_SCOPE`).
    if (!matchesRepoGlob(relPath, opts.allowedWriteGlobs)) {
      offenders.push({
        path: relPath,
        reason: 'OUT_OF_WRITE_SCOPE',
        gitMode: meta.newMode,
        blobSha256: blobSha,
      });
    }
  }

  if (offenders.length > 0) {
    return err(
      createNexaError(
        'E_SCOPE_VIOLATION',
        `File scope violation (${String(offenders.length)} offending path(s)): ${offenders.map((o) => `${o.path} [${o.reason}]`).join(', ')}`,
        {
          retriable: false,
          details: {
            offendingPaths: offenders,
            allowedGlobs: opts.allowedWriteGlobs,
          },
        },
      ),
    );
  }

  return ok({
    compliant: true,
    checkedFiles,
    allowedWriteGlobs: opts.allowedWriteGlobs,
  });
}
