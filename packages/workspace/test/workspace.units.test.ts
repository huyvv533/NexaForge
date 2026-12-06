// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkScopeCompliance,
  cleanupWorktree,
  collectDiffEvidence,
  compileRepoGlob,
  createWorkspaceCheckpoint,
  detectMergeConflicts,
  emptyGitResult,
  ensureEmptyHooksDir,
  expandBraceGlobs,
  extractGitAttributesFilterNames,
  gitFailureDetail,
  gitStdoutOrNull,
  gitSucceeded,
  globsOverlap,
  inspectWorktree,
  isRepoRuntimeStatePath,
  isWorktreeControlFile,
  listWorktrees,
  matchesRepoGlob,
  parseGitRawDiffNull,
  parseMergeTreeNullConflictOutput,
  parsePorcelainV1Z,
  provisionWorktree,
  requireGitSuccess,
  rollbackWorktree,
  runGit,
  buildTaskBranchName,
} from '../src/index.js';

const tempDirs: string[] = [];
function mkTemp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}
afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
  }
});

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function makeRepo(): { repo: string; base: string } {
  const repo = mkTemp('nf-unit-repo-');
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.name', 'Unit']);
  git(repo, ['config', 'user.email', 'unit@nexaforge.local']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  fs.mkdirSync(path.join(repo, 'src'));
  fs.writeFileSync(path.join(repo, 'src', 'a.txt'), 'one\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'b.txt'), 'two\n', 'utf8');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'init']);
  return { repo, base: git(repo, ['rev-parse', 'HEAD']) };
}

const MISSING_ROOT = path.join(os.tmpdir(), 'nf-definitely-missing-root-9f3c1a');

describe('porcelain & raw-diff parsers (pure, SC-PATH-05)', () => {
  it('parses -z porcelain records including renames, truncated renames, and malformed short records', () => {
    const buf = Buffer.from(
      [' M src/a.txt', 'R  src/new.txt', 'src/old.txt', '?? dir/', 'x', '?? .nexaforge-lock', 'C  src/copy.txt'].join('\0'),
      'utf8',
    );
    const entries = parsePorcelainV1Z(buf);
    expect(entries).toEqual([
      { xy: ' M', path: 'src/a.txt', origPath: null },
      { xy: 'R ', path: 'src/new.txt', origPath: 'src/old.txt' },
      { xy: '??', path: 'dir', origPath: null },
      { xy: '??', path: '.nexaforge-lock', origPath: null },
      { xy: 'C ', path: 'src/copy.txt', origPath: null },
    ]);
    expect(parsePorcelainV1Z('')).toEqual([]);

    expect(isWorktreeControlFile('.nexaforge-lock')).toBe(true);
    expect(isWorktreeControlFile('.nexaforge-run')).toBe(true);
    expect(isWorktreeControlFile('.nexaforge-run/prompt.md')).toBe(true);
    expect(isWorktreeControlFile('src/a.txt')).toBe(false);
    expect(isRepoRuntimeStatePath('.nexaforge/state/nexaforge.db')).toBe(true);
    expect(isRepoRuntimeStatePath('.nexaforge/runtime/session.token')).toBe(true);
    expect(isRepoRuntimeStatePath('.nexaforge/worktrees/t1/x')).toBe(true);
    expect(isRepoRuntimeStatePath('.nexaforge/PROJECT_STATE.json')).toBe(false);
  });

  it('parses git diff --raw -z, keeping unparsable headers fail-closed and skipping pathless records', () => {
    const sha = 'a'.repeat(40);
    const buf = Buffer.from(
      [`:100644 120000 ${sha} ${sha} M`, 'src\\link', ':garbage-header', 'src/odd.txt', 'noise', `:100644 100644 ${sha} ${sha} M`].join('\0'),
      'utf8',
    );
    expect(parseGitRawDiffNull(buf)).toEqual([
      { oldMode: '100644', newMode: '120000', status: 'M', path: 'src/link' },
      { oldMode: '000000', newMode: '000000', status: '?', path: 'src/odd.txt' },
    ]);
    expect(parseGitRawDiffNull(Buffer.alloc(0))).toEqual([]);
  });

  it('parses merge-tree output: clean tree, stage records, and conflict messages without a tree line', () => {
    expect(parseMergeTreeNullConflictOutput(Buffer.from(`${'C'.repeat(40)}\0`)).treeSha).toBe('c'.repeat(40));
    const noTree = parseMergeTreeNullConflictOutput(
      Buffer.from('not-a-tree\0CONFLICT (modify/delete): Merge conflict in docs\\x.md\0Auto-merging y\0', 'utf8'),
    );
    expect(noTree.treeSha).toBeNull();
    expect(noTree.conflictingPaths).toEqual(['docs/x.md']);
    expect(noTree.messages.length).toBe(2);
  });
});

describe('git result helpers & hardened runner edges', () => {
  it('classifies git results and aggregates fail-closed', async () => {
    const okRes = emptyGitResult();
    expect(gitSucceeded(okRes)).toBe(true);
    expect(gitStdoutOrNull(okRes)).toBeNull();
    const nonZero = { ok: true as const, value: { exitCode: 3, stdout: 'x', stdoutBuffer: Buffer.from('x'), stderr: ' boom ', durationMs: 1 } };
    expect(gitSucceeded(nonZero)).toBe(false);
    expect(gitStdoutOrNull(nonZero)).toBeNull();
    expect(gitFailureDetail(nonZero)).toBe('boom');
    const spawnErr = { ok: false as const, error: { code: 'E_ADAPTER_UNAVAILABLE' as const, message: 'no git', retriable: true, details: {} } };
    expect(gitFailureDetail(spawnErr)).toBe('no git');

    const all = requireGitSuccess([okRes, okRes], 'ctx');
    expect(all.ok && all.value.length).toBe(2);
    const failed = requireGitSuccess([okRes, nonZero], 'ctx');
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error.message).toBe('ctx: boom');

    const { repo } = makeRepo();
    // Control characters in argv are refused before any process is spawned (SC-CMD-05).
    const badArg = await runGit(repo, ['log', 'bad\u0001arg']);
    expect(badArg.ok).toBe(false);
    if (!badArg.ok) expect(badArg.error.code).toBe('E_PERMISSION_DENIED');
  });

  it('keeps the hooks dir empty and only trusts a regular, bounded .gitattributes', () => {
    const custom = mkTemp('nf-hooks-');
    fs.writeFileSync(path.join(custom, 'post-checkout'), 'evil', 'utf8');
    fs.mkdirSync(path.join(custom, 'nested'));
    const hooks = ensureEmptyHooksDir(custom);
    expect(fs.readdirSync(hooks)).toEqual([]);
    expect(ensureEmptyHooksDir()).toBe(ensureEmptyHooksDir());

    const repo = mkTemp('nf-attr-');
    expect(extractGitAttributesFilterNames(repo)).toEqual([]);
    fs.mkdirSync(path.join(repo, '.gitattributes'));
    expect(extractGitAttributesFilterNames(repo)).toEqual([]);
    fs.rmSync(path.join(repo, '.gitattributes'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.gitattributes'), `*.js filter=lfs\n*.bin filter=lfs\n*.x filter=evil-1\n`, 'utf8');
    expect(extractGitAttributesFilterNames(repo).sort()).toEqual(['evil-1', 'lfs']);
    fs.writeFileSync(path.join(repo, '.gitattributes'), 'x'.repeat(300_000), 'utf8');
    expect(extractGitAttributesFilterNames(repo)).toEqual([]);
  });
});

describe('glob engine edge branches', () => {
  it('handles empty braces, expansion caps, case sensitivity, and literal/wildcard segment intersection', () => {
    expect(expandBraceGlobs('a{}b')).toEqual(['ab']);
    expect(expandBraceGlobs('{a,b,c}{d,e,f}', 4)).toHaveLength(4);

    expect(compileRepoGlob('../x').ok).toBe(false);
    expect(matchesRepoGlob('SRC/A.TS', 'src/*.ts', false)).toBe(false);
    expect(matchesRepoGlob('SRC/A.TS', 'src/*.ts', true)).toBe(true);
    expect(matchesRepoGlob('src/a.ts', ['../bad', 'src/*.ts'])).toBe(true);

    expect(globsOverlap('Src/a.ts', 'src/a.ts', false)).toBe(false);
    expect(globsOverlap('Src/a.ts', 'src/a.ts', true)).toBe(true);
    expect(globsOverlap('src/a.ts', 'src/*.ts')).toBe(true);
    expect(globsOverlap('src/*.ts', 'src/a.ts')).toBe(true);
    expect(globsOverlap('src/a.md', 'src/*.ts')).toBe(false);
    expect(globsOverlap('src/a*.ts', 'src/b*.ts')).toBe(false);
    expect(globsOverlap('src/a?', 'src/a*')).toBe(true);
    expect(globsOverlap('**/x.ts', '**/x.ts')).toBe(true);
    expect(globsOverlap('a/**/b/c', 'a/b/**')).toBe(true);
    expect(globsOverlap('a/b', 'a/b/c')).toBe(false);
  });
});

describe('workspace API input validation (no git invoked)', () => {
  it('rejects missing roots, invalid identifiers, and invalid refs with typed errors', async () => {
    const { repo, base } = makeRepo();

    expect(buildTaskBranchName('../evil', 'task').ok).toBe(false);
    expect((await provisionWorktree({ repoRoot: MISSING_ROOT, workflowRunId: 'w', taskId: 't' })).ok).toBe(false);
    expect((await provisionWorktree({ repoRoot: repo, workflowRunId: 'bad id!', taskId: 't' })).ok).toBe(false);
    expect((await provisionWorktree({ repoRoot: repo, workflowRunId: 'w1', taskId: 'a..b' })).ok).toBe(false);
    const badBase = await provisionWorktree({ repoRoot: repo, workflowRunId: 'w1', taskId: 't1', baseRef: 'bad..ref' });
    expect(badBase.ok).toBe(false);

    // Explicit, valid non-HEAD base ref works end-to-end.
    const named = await provisionWorktree({ repoRoot: repo, workflowRunId: 'w1', taskId: 't2', baseRef: 'main' });
    expect(named.ok).toBe(true);
    if (named.ok) {
      expect(named.value.baseCommitSha).toBe(base);
      expect(named.value.baseBranch).toBe('main');
    }

    expect((await inspectWorktree(MISSING_ROOT, repo)).ok).toBe(false);
    expect((await listWorktrees(MISSING_ROOT)).ok).toBe(false);
    expect((await cleanupWorktree({ repoRoot: MISSING_ROOT, worktreePath: repo })).ok).toBe(false);

    expect((await detectMergeConflicts({ repoRoot: MISSING_ROOT, targetRef: 'main', sourceRef: 'main' })).ok).toBe(false);
    const badTarget = await detectMergeConflicts({ repoRoot: repo, targetRef: '-x', sourceRef: 'main' });
    expect(badTarget.ok).toBe(false);
    const badSource = await detectMergeConflicts({ repoRoot: repo, targetRef: 'HEAD', sourceRef: 'a..b' });
    expect(badSource.ok).toBe(false);
    const unresolvedSource = await detectMergeConflicts({ repoRoot: repo, targetRef: 'HEAD', sourceRef: 'no-such-branch' });
    expect(unresolvedSource.ok).toBe(false);
    if (!unresolvedSource.ok) expect(unresolvedSource.error.details['unresolvedRef']).toBe('no-such-branch');
    const selfMerge = await detectMergeConflicts({ repoRoot: repo, targetRef: 'HEAD', sourceRef: 'HEAD' });
    expect(selfMerge.ok).toBe(true);

    expect((await collectDiffEvidence({ repoRoot: MISSING_ROOT, worktreePath: repo, baseCommitSha: base })).ok).toBe(false);
    expect((await collectDiffEvidence({ repoRoot: repo, worktreePath: MISSING_ROOT, baseCommitSha: base })).ok).toBe(false);
    expect((await checkScopeCompliance({ repoRoot: MISSING_ROOT, worktreePath: repo, baseCommitSha: base, allowedWriteGlobs: [] })).ok).toBe(false);
    expect((await checkScopeCompliance({ repoRoot: repo, worktreePath: MISSING_ROOT, baseCommitSha: base, allowedWriteGlobs: [] })).ok).toBe(false);
    expect((await checkScopeCompliance({ repoRoot: repo, worktreePath: repo, baseCommitSha: base, allowedWriteGlobs: ['../x'] })).ok).toBe(false);

    expect((await createWorkspaceCheckpoint({ repoRoot: MISSING_ROOT, worktreePath: repo, taskId: 't' })).ok).toBe(false);
    const ckptMissing = await createWorkspaceCheckpoint({ repoRoot: repo, worktreePath: path.join(repo, 'nope'), taskId: 't' });
    expect(ckptMissing.ok).toBe(false);
    if (!ckptMissing.ok) expect(ckptMissing.error.code).toBe('E_NOT_FOUND');
    expect((await rollbackWorktree({ repoRoot: MISSING_ROOT, worktreePath: repo, targetCommitSha: base })).ok).toBe(false);
    if (named.ok) {
      const badRef = await rollbackWorktree({ repoRoot: repo, worktreePath: named.value.worktreePath, targetCommitSha: 'bad..ref' });
      expect(badRef.ok).toBe(false);
      // Checkpoint label sanitisation + soft-reset option.
      fs.writeFileSync(path.join(named.value.worktreePath, 'src', 'a.txt'), 'changed\n', 'utf8');
      const ck = await createWorkspaceCheckpoint({
        repoRoot: repo,
        worktreePath: named.value.worktreePath,
        taskId: 't2',
        label: 'has spaces & symbols!',
        commitUncommittedInWorktree: true,
      });
      expect(ck.ok).toBe(true);
      if (ck.ok) {
        expect(ck.value.checkpointId.startsWith('has-spaces---symbols-')).toBe(true);
        expect(git(named.value.worktreePath, ['rev-parse', 'HEAD'])).toBe(ck.value.commitSha);
      }
      await cleanupWorktree({ repoRoot: repo, worktreePath: named.value.worktreePath });
    }
  });

  it('collects numstat for binary files and detects staged renames without trusting agent claims', async () => {
    const { repo, base } = makeRepo();
    const wt = await provisionWorktree({ repoRoot: repo, workflowRunId: 'w9', taskId: 'bin' });
    expect(wt.ok).toBe(true);
    if (!wt.ok) return;
    fs.writeFileSync(path.join(wt.value.worktreePath, 'src', 'blob.bin'), Buffer.from([0, 1, 2, 0, 255, 0]));
    git(wt.value.worktreePath, ['mv', 'src/b.txt', 'src/renamed.txt']);

    const diff = await collectDiffEvidence({ repoRoot: repo, worktreePath: wt.value.worktreePath, baseCommitSha: base });
    expect(diff.ok).toBe(true);
    if (diff.ok) {
      const bin = diff.value.files.find((f) => f.path === 'src/blob.bin');
      expect(bin?.additions).toBe(0);
      expect(bin?.inWriteScope).toBe(false);
      expect(diff.value.files.map((f) => f.path).sort()).toEqual(['src/b.txt', 'src/blob.bin', 'src/renamed.txt']);
    }

    const insp = await inspectWorktree(repo, wt.value.worktreePath);
    expect(insp.ok).toBe(true);
    if (insp.ok) {
      expect(insp.value.modifiedFiles).toContain('src/renamed.txt');
      expect(insp.value.untrackedFiles).toContain('src/blob.bin');
    }

    // Rename source and destination are BOTH scope-checked (`--no-renames`).
    const scope = await checkScopeCompliance({
      repoRoot: repo,
      worktreePath: wt.value.worktreePath,
      baseCommitSha: base,
      allowedWriteGlobs: ['src/renamed.txt', 'src/blob.bin'],
    });
    expect(scope.ok).toBe(false);
    if (!scope.ok) expect(scope.error.message).toContain('src/b.txt [OUT_OF_WRITE_SCOPE]');

    await cleanupWorktree({ repoRoot: repo, worktreePath: wt.value.worktreePath });
  });
});
