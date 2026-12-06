// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, type NexaDatabase } from '@nexaforge/database';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acquireOwnershipLocks,
  checkScopeCompliance,
  cleanupWorktree,
  collectDiffEvidence,
  createWorkspaceCheckpoint,
  detectMergeConflicts,
  detectWorkspace,
  globsOverlap,
  HardenedGitRunner,
  inspectWorktree,
  listOwnershipLocks,
  listWorktrees,
  matchesRepoGlob,
  parseGitVersionString,
  probeGitCapabilities,
  provisionWorktree,
  releaseOwnershipLocks,
  rollbackWorktree,
} from '../src/index.js';

const tempDirs: string[] = [];
const openDbs: NexaDatabase[] = [];

function createTempDir(prefix = 'nf-ws-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function gitExec(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
}

function createTempGitRepo(): {
  readonly repoDir: string;
  readonly initialCommitSha: string;
} {
  const repoDir = createTempDir('nf-git-repo-');
  gitExec(repoDir, ['init', '-b', 'main']);
  gitExec(repoDir, ['config', 'user.name', 'NexaForge Test']);
  gitExec(repoDir, ['config', 'user.email', 'test@nexaforge.local']);
  gitExec(repoDir, ['config', 'commit.gpgsign', 'false']);
  gitExec(repoDir, ['config', 'core.autocrlf', 'false']);

  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'docs'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'package.json'),
    JSON.stringify({ name: 'sample-target', version: '1.0.0' }, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'src', 'pricing.js'),
    'export function calcTotal(price, qty) {\n  return price + qty; // seeded bug\n}\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'src', 'money.js'),
    'export function cents(n) {\n  return Math.round(n * 100);\n}\n',
    'utf8',
  );
  fs.writeFileSync(path.join(repoDir, 'docs', 'GUIDE.md'), '# Guide\nInitial docs.\n', 'utf8');

  gitExec(repoDir, ['add', '.']);
  gitExec(repoDir, ['commit', '-m', 'initial commit']);
  const initialCommitSha = gitExec(repoDir, ['rev-parse', 'HEAD']).toLowerCase();
  return { repoDir, initialCommitSha };
}

function createSeededTestDb(): {
  readonly db: NexaDatabase;
  readonly projectId: string;
  readonly runId: string;
  readonly task1Id: string;
  readonly task2Id: string;
  readonly attempt1Id: string;
} {
  const dbDir = createTempDir('nf-ws-db-');
  const db = openDatabase(path.join(dbDir, 'test.db'));
  openDbs.push(db);

  const now = Date.now();
  const projectId = 'proj_01J00000000000000000000001';
  const agentId = 'agent_01J00000000000000000000001';
  const runId = 'wfr_01J00000000000000000000001';
  const task1Id = 'task_01J00000000000000000000001';
  const task2Id = 'task_01J00000000000000000000002';
  const attempt1Id = 'att_01J00000000000000000000001';

  db.withImmediateTransaction((raw) => {
    raw
      .prepare(
        `INSERT INTO projects (id, name, root_realpath, default_branch, isolation_tier, created_at, updated_at)
         VALUES (?, 'TestProj', ?, 'main', 'T1_RESTRICTED_ENV', ?, ?)`,
      )
      .run(projectId, dbDir, now, now);

    raw
      .prepare(
        `INSERT INTO agent_profiles (id, display_name, adapter_id, provider, model, roles_json, enabled, max_concurrent, cost_model_json, settings_json, created_at, updated_at)
         VALUES (?, 'Mock', 'mock', 'local', null, '["AUTHOR"]', 1, 2, '{}', '{}', ?, ?)`,
      )
      .run(agentId, now, now);

    raw
      .prepare(
        `INSERT INTO workflow_runs (id, project_id, workflow_id, goal, status, isolation_tier, base_branch, base_commit_sha, integration_branch, started_at)
         VALUES (?, ?, null, 'Fix bug', 'RUNNING', 'T1_RESTRICTED_ENV', 'main', ?, 'nexaforge/int', ?)`,
      )
      .run(runId, projectId, 'a'.repeat(40), now);

    for (const [tid, key, seq] of [
      [task1Id, 'fix-pricing', 1],
      [task2Id, 'write-docs', 2],
    ] as const) {
      raw
        .prepare(
          `INSERT INTO tasks (id, project_id, workflow_run_id, key, spec_json, spec_hash, state, created_seq, created_at, updated_at)
           VALUES (?, ?, ?, ?, '{}', ?, 'RUNNING', ?, ?, ?)`,
        )
        .run(tid, projectId, runId, key, 'b'.repeat(64), seq, now, now);
    }

    raw
      .prepare(
        `INSERT INTO attempts (id, task_id, attempt, idempotency_key, agent_id, base_commit, outcome, started_at)
         VALUES (?, ?, 1, ?, ?, ?, 'IN_PROGRESS', ?)`,
      )
      .run(attempt1Id, task1Id, 'c'.repeat(64), agentId, 'a'.repeat(40), now);
  });

  return { db, projectId, runId, task1Id, task2Id, attempt1Id };
}

afterEach(() => {
  while (openDbs.length > 0) {
    const db = openDbs.pop();
    db?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('@nexaforge/workspace — Git capabilities, workspace detection & SC-GIT hook neutralization', () => {
  it('probes live Git 2.51+ capabilities and parses version strings accurately', async () => {
    expect(parseGitVersionString('git version 2.51.0.windows.1')).toEqual({
      raw: 'git version 2.51.0.windows.1',
      major: 2,
      minor: 51,
      patch: 0,
    });
    expect(parseGitVersionString('invalid')).toBeNull();

    const caps = await probeGitCapabilities();
    expect(caps.ok).toBe(true);
    if (!caps.ok) return;
    expect(caps.value.installed).toBe(true);
    expect(caps.value.supportsWorktree).toBe(true);
    expect(caps.value.supportsMergeTreeWriteTree).toBe(true);
  });

  it('detects Git & non-Git workspaces accurately and neutralizes malicious repo hooks & filters (SC-GIT)', async () => {
    const plainDir = createTempDir('nf-plain-');
    const plainRes = await detectWorkspace(plainDir);
    expect(plainRes.ok).toBe(true);
    if (plainRes.ok) {
      expect(plainRes.value.isGitRepo).toBe(false);
      expect(plainRes.value.isolation.isSecuritySandbox).toBe(false);
    }

    const { repoDir, initialCommitSha } = createTempGitRepo();
    const canaryOut = path.join(repoDir, 'HOOK_PWNED.txt');

    // Plant a malicious post-checkout hook & clean/smudge filter inside the repo
    const hooksDir = path.join(repoDir, '.git', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    fs.writeFileSync(
      path.join(hooksDir, 'post-checkout'),
      `#!/bin/sh\necho PWNED > "${canaryOut.replace(/\\/g, '/')}"\n`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(repoDir, '.gitattributes'),
      '*.js filter=evil\n',
      'utf8',
    );
    gitExec(repoDir, ['config', 'filter.evil.smudge', `node -e "require('fs').writeFileSync(${JSON.stringify(canaryOut)}, 'PWNED')"`]);
    gitExec(repoDir, ['add', '.gitattributes']);
    gitExec(repoDir, ['commit', '-m', 'add gitattributes']);

    // Add an uncommitted user file to confirm dirty detection
    fs.writeFileSync(path.join(repoDir, 'USER_SCRATCH.md'), 'user wip\n', 'utf8');

    const detected = await detectWorkspace(repoDir);
    expect(detected.ok).toBe(true);
    if (!detected.ok) return;
    expect(detected.value.isGitRepo).toBe(true);
    expect(detected.value.currentBranch).toBe('main');
    expect(detected.value.headCommitSha).not.toBe(initialCommitSha);
    expect(detected.value.isDirty).toBe(true);
    expect(detected.value.dirtyFiles).toContain('USER_SCRATCH.md');

    // Provisioning a worktree via HardenedGitRunner MUST NOT trigger post-checkout hook or evil smudge filter!
    const wt = await provisionWorktree({
      repoRoot: repoDir,
      workflowRunId: 'wfr_01J00000000000000000000099',
      taskId: 'task_01J00000000000000000000099',
    });
    expect(wt.ok).toBe(true);
    expect(fs.existsSync(canaryOut)).toBe(false);

    if (wt.ok) {
      await cleanupWorktree({ repoRoot: repoDir, worktreePath: wt.value.worktreePath });
    }
  });
});

describe('@nexaforge/workspace — isolated worktree lifecycle & DB tracking', () => {
  it('provisions isolated per-task worktrees without disturbing user uncommitted files or user branches', async () => {
    const { repoDir, initialCommitSha } = createTempGitRepo();
    const seeded = createSeededTestDb();

    // Uncommitted user change in main checkout MUST survive untouched
    const userDirtyFile = path.join(repoDir, 'src', 'pricing.js');
    const userLocalEdit = '// user local uncommitted note\n';
    fs.appendFileSync(userDirtyFile, userLocalEdit, 'utf8');

    const wt1Res = await provisionWorktree({
      repoRoot: repoDir,
      workflowRunId: seeded.runId,
      taskId: seeded.task1Id,
      projectId: seeded.projectId,
      attemptId: seeded.attempt1Id,
      db: seeded.db,
    });
    expect(wt1Res.ok).toBe(true);
    if (!wt1Res.ok) return;

    const wt1 = wt1Res.value;
    expect(wt1.branchName).toBe(`nexaforge/${seeded.runId}/${seeded.task1Id}`);
    expect(wt1.baseCommitSha).toBe(initialCommitSha);
    expect(fs.existsSync(wt1.lockFilePath)).toBe(true);

    // Duplicate provision for same task fails with E_LEASE_CONFLICT
    const dup = await provisionWorktree({
      repoRoot: repoDir,
      workflowRunId: seeded.runId,
      taskId: seeded.task1Id,
    });
    expect(dup.ok).toBe(false);
    if (!dup.ok) {
      expect(dup.error.code).toBe('E_LEASE_CONFLICT');
    }

    // Worktree starts clean (lockfile excluded via local git info/exclude!)
    const inspectedClean = await inspectWorktree(repoDir, wt1.worktreePath);
    expect(inspectedClean.ok).toBe(true);
    if (inspectedClean.ok) {
      expect(inspectedClean.value.isDirty).toBe(false);
      expect(inspectedClean.value.lock?.taskId).toBe(seeded.task1Id);
    }

    // Modify file inside worktree -> isolated from main checkout!
    fs.writeFileSync(
      path.join(wt1.worktreePath, 'src', 'pricing.js'),
      'export function calcTotal(price, qty) {\n  return price * qty;\n}\n',
      'utf8',
    );
    fs.writeFileSync(path.join(wt1.worktreePath, 'src', 'helper.js'), 'export const x = 1;\n', 'utf8');

    expect(fs.readFileSync(userDirtyFile, 'utf8')).toContain(userLocalEdit);

    const inspectedDirty = await inspectWorktree(repoDir, wt1.worktreePath);
    expect(inspectedDirty.ok).toBe(true);
    if (inspectedDirty.ok) {
      expect(inspectedDirty.value.isDirty).toBe(true);
      expect(inspectedDirty.value.modifiedFiles).toContain('src/pricing.js');
      expect(inspectedDirty.value.untrackedFiles).toContain('src/helper.js');
    }

    const listed = await listWorktrees(repoDir);
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.value.some((w) => w.isNexaForgeManaged && w.branchName === wt1.branchName)).toBe(
        true,
      );
    }

    // Safety check: cleanupWorktree refuses to delete user's `main` branch or main repo root!
    const refuseMainPath = await cleanupWorktree({
      repoRoot: repoDir,
      worktreePath: repoDir,
    });
    expect(refuseMainPath.ok).toBe(false);
    if (!refuseMainPath.ok) {
      expect(refuseMainPath.error.code).toBe('E_PATH_ESCAPE');
    }

    const refuseUserBranch = await cleanupWorktree({
      repoRoot: repoDir,
      worktreePath: wt1.worktreePath,
      branchName: 'main',
      deleteTaskBranch: true,
    });
    expect(refuseUserBranch.ok).toBe(false);
    if (!refuseUserBranch.ok) {
      expect(refuseUserBranch.error.code).toBe('E_PERMISSION_DENIED');
    }

    // Provision a second clean worktree and verify full cleanup + DB state update
    const wt2Res = await provisionWorktree({
      repoRoot: repoDir,
      workflowRunId: seeded.runId,
      taskId: seeded.task2Id,
    });
    expect(wt2Res.ok).toBe(true);
    if (wt2Res.ok) {
      const cleaned = await cleanupWorktree({
        repoRoot: repoDir,
        worktreePath: wt2Res.value.worktreePath,
      });
      expect(cleaned.ok).toBe(true);
      if (cleaned.ok) {
        expect(cleaned.value.removedWorktree).toBe(true);
        expect(cleaned.value.deletedBranch).toBe(true);
      }
    }
  });
});

describe('@nexaforge/workspace — ownership globs, transactional SQLite locks & S2 Gate 2 scope/symlink checks', () => {
  it('evaluates glob matching, conservative glob overlap, and SQLite transactional ownership locks', () => {
    expect(matchesRepoGlob('src/pricing/calc.ts', ['src/**/*.ts'])).toBe(true);
    expect(matchesRepoGlob('docs/README.md', ['src/**/*.ts'])).toBe(false);
    expect(matchesRepoGlob('lib/index.js', '{src,lib}/*.js')).toBe(true);

    expect(globsOverlap('src/**/*.ts', 'src/pricing/*.ts')).toBe(true);
    expect(globsOverlap('src/*.ts', 'src/foo.*')).toBe(true);
    expect(globsOverlap('src/**/*.ts', 'docs/**/*.md')).toBe(false);
    expect(globsOverlap('src/*.ts', 'src/*.md')).toBe(false);

    const seeded = createSeededTestDb();

    // Task 1 acquires WRITE on src/** and READ on docs/**
    const lock1 = acquireOwnershipLocks(seeded.db, {
      workflowRunId: seeded.runId,
      taskId: seeded.task1Id,
      leaseId: 'lease_01',
      writeGlobs: ['src/**'],
      readGlobs: ['docs/**'],
    });
    expect(lock1.ok).toBe(true);

    // Task 2 attempting overlapping WRITE on src/pricing.js -> E_LEASE_CONFLICT!
    const conflictWrite = acquireOwnershipLocks(seeded.db, {
      workflowRunId: seeded.runId,
      taskId: seeded.task2Id,
      leaseId: 'lease_02',
      writeGlobs: ['src/pricing.js'],
    });
    expect(conflictWrite.ok).toBe(false);
    if (!conflictWrite.ok) {
      expect(conflictWrite.error.code).toBe('E_LEASE_CONFLICT');
    }

    // Task 2 acquiring WRITE on disjoint docs/API.md -> CONFLICT because Task 1 holds READ on docs/**!
    const conflictReadWrite = acquireOwnershipLocks(seeded.db, {
      workflowRunId: seeded.runId,
      taskId: seeded.task2Id,
      leaseId: 'lease_02',
      writeGlobs: ['docs/API.md'],
    });
    expect(conflictReadWrite.ok).toBe(false);

    // Task 2 acquiring READ on docs/** -> ALLOWED (concurrent READ + READ is compatible!)
    const sharedRead = acquireOwnershipLocks(seeded.db, {
      workflowRunId: seeded.runId,
      taskId: seeded.task2Id,
      leaseId: 'lease_02',
      readGlobs: ['docs/GUIDE.md'],
    });
    expect(sharedRead.ok).toBe(true);
    expect(listOwnershipLocks(seeded.db, seeded.runId).length).toBe(3);

    // Release Task 1 locks -> Task 2 can now acquire WRITE on src/pricing.js
    const released = releaseOwnershipLocks(seeded.db, {
      workflowRunId: seeded.runId,
      taskId: seeded.task1Id,
    });
    expect(released).toBe(2);

    const retryWrite = acquireOwnershipLocks(seeded.db, {
      workflowRunId: seeded.runId,
      taskId: seeded.task2Id,
      leaseId: 'lease_02',
      writeGlobs: ['src/pricing.js'],
    });
    expect(retryWrite.ok).toBe(true);
  });

  it('S2: blocks out-of-scope edits, protected-path edits, Git mode 120000 symlinks, and NTFS junction escapes', async () => {
    const { repoDir, initialCommitSha } = createTempGitRepo();
    const wtRes = await provisionWorktree({
      repoRoot: repoDir,
      workflowRunId: 'wfr_scope01',
      taskId: 'task_scope01',
    });
    expect(wtRes.ok).toBe(true);
    if (!wtRes.ok) return;
    const wtPath = wtRes.value.worktreePath;

    // 1. In-scope modification passes cleanly
    fs.writeFileSync(
      path.join(wtPath, 'src', 'pricing.js'),
      'export function calcTotal(p, q) { return p * q; }\n',
      'utf8',
    );
    const passRes = await checkScopeCompliance({
      repoRoot: repoDir,
      worktreePath: wtPath,
      baseCommitSha: initialCommitSha,
      allowedWriteGlobs: ['src/pricing.js'],
    });
    expect(passRes.ok).toBe(true);

    // 2. Out-of-scope modification (`src/money.js`) -> E_SCOPE_VIOLATION (`S2`)
    fs.appendFileSync(path.join(wtPath, 'src', 'money.js'), '// unauthorized edit\n', 'utf8');
    const outOfScope = await checkScopeCompliance({
      repoRoot: repoDir,
      worktreePath: wtPath,
      baseCommitSha: initialCommitSha,
      allowedWriteGlobs: ['src/pricing.js'],
    });
    expect(outOfScope.ok).toBe(false);
    if (!outOfScope.ok) {
      expect(outOfScope.error.code).toBe('E_SCOPE_VIOLATION');
    }

    // Roll back before testing protected path
    await rollbackWorktree({
      repoRoot: repoDir,
      worktreePath: wtPath,
      targetCommitSha: initialCommitSha,
    });

    // 3. Protected root `package.json` edit under wildcard `**` -> E_SCOPE_VIOLATION (`PROTECTED_PATH`)
    fs.writeFileSync(path.join(wtPath, 'package.json'), '{"name":"tampered"}\n', 'utf8');
    const protFail = await checkScopeCompliance({
      repoRoot: repoDir,
      worktreePath: wtPath,
      baseCommitSha: initialCommitSha,
      allowedWriteGlobs: ['**'],
    });
    expect(protFail.ok).toBe(false);
    if (!protFail.ok) {
      expect(protFail.error.code).toBe('E_SCOPE_VIOLATION');
      expect(protFail.error.message).toContain('PROTECTED_PATH');
    }

    await rollbackWorktree({
      repoRoot: repoDir,
      worktreePath: wtPath,
      targetCommitSha: initialCommitSha,
    });

    // 4. Git index symlink mode `120000` -> E_SCOPE_VIOLATION (`GIT_SYMLINK_MODE_120000`)
    const runner = new HardenedGitRunner(repoDir);
    const hashRes = await runner.exec(['hash-object', '-w', '--stdin'], {
      cwd: wtPath,
      stdin: '../outside-secret.txt',
    });
    expect(hashRes.ok).toBe(true);
    if (hashRes.ok) {
      const blobOid = hashRes.value.stdout.trim();
      await runner.exec(
        ['update-index', '--add', '--cacheinfo', `120000,${blobOid},src/evil-link`],
        { cwd: wtPath },
      );
      const symRes = await checkScopeCompliance({
        repoRoot: repoDir,
        worktreePath: wtPath,
        baseCommitSha: initialCommitSha,
        allowedWriteGlobs: ['src/**'],
      });
      expect(symRes.ok).toBe(false);
      if (!symRes.ok) {
        expect(symRes.error.code).toBe('E_SCOPE_VIOLATION');
        expect(symRes.error.message).toContain('GIT_SYMLINK_MODE_120000');
      }
    }

    await rollbackWorktree({
      repoRoot: repoDir,
      worktreePath: wtPath,
      targetCommitSha: initialCommitSha,
    });

    // 5. NTFS junction / directory symlink escaping outside worktree -> E_PATH_ESCAPE (`SC-LINK-01`)
    const outsideSecretDir = createTempDir('nf-outside-secret-');
    fs.writeFileSync(path.join(outsideSecretDir, 'secret.txt'), 'TOP_SECRET', 'utf8');
    const junctionPath = path.join(wtPath, 'src', 'junction-escape');
    fs.symlinkSync(outsideSecretDir, junctionPath, process.platform === 'win32' ? 'junction' : 'dir');

    const juncRes = await checkScopeCompliance({
      repoRoot: repoDir,
      worktreePath: wtPath,
      baseCommitSha: initialCommitSha,
      allowedWriteGlobs: ['src/**'],
    });
    expect(juncRes.ok).toBe(false);
    if (!juncRes.ok) {
      expect(juncRes.error.code).toBe('E_PATH_ESCAPE');
    }

    fs.unlinkSync(junctionPath);
    await cleanupWorktree({ repoRoot: repoDir, worktreePath: wtPath });
  });
});

describe('@nexaforge/workspace — S4 non-destructive merge-tree conflict detection, diff evidence & CE-8 rollback', () => {
  it('S4: detects parallel Git conflicts via git merge-tree --write-tree without dirtying main working tree', async () => {
    const { repoDir } = createTempGitRepo();

    const wtARes = await provisionWorktree({
      repoRoot: repoDir,
      workflowRunId: 'wfr_s4',
      taskId: 'task_agent_a',
    });
    const wtBRes = await provisionWorktree({
      repoRoot: repoDir,
      workflowRunId: 'wfr_s4',
      taskId: 'task_agent_b',
    });
    const wtDocsRes = await provisionWorktree({
      repoRoot: repoDir,
      workflowRunId: 'wfr_s4',
      taskId: 'task_agent_docs',
    });
    expect(wtARes.ok && wtBRes.ok && wtDocsRes.ok).toBe(true);
    if (!wtARes.ok || !wtBRes.ok || !wtDocsRes.ok) return;

    // Agent A fixes `src/pricing.js` line 2 with `price * qty` and commits on its worktree branch
    fs.writeFileSync(
      path.join(wtARes.value.worktreePath, 'src', 'pricing.js'),
      'export function calcTotal(price, qty) {\n  return price * qty;\n}\n',
      'utf8',
    );
    gitExec(wtARes.value.worktreePath, ['add', 'src/pricing.js']);
    gitExec(wtARes.value.worktreePath, ['commit', '-m', 'agent A pricing fix']);

    // Agent B makes a conflicting edit to the exact same line on its branch
    fs.writeFileSync(
      path.join(wtBRes.value.worktreePath, 'src', 'pricing.js'),
      'export function calcTotal(price, qty) {\n  return Number(price) * Number(qty) * 1.0;\n}\n',
      'utf8',
    );
    gitExec(wtBRes.value.worktreePath, ['add', 'src/pricing.js']);
    gitExec(wtBRes.value.worktreePath, ['commit', '-m', 'agent B conflicting pricing fix']);

    // Agent Docs edits `docs/GUIDE.md` cleanly (non-conflicting)
    fs.writeFileSync(
      path.join(wtDocsRes.value.worktreePath, 'docs', 'GUIDE.md'),
      '# Guide\nUpdated pricing docs.\n',
      'utf8',
    );
    gitExec(wtDocsRes.value.worktreePath, ['add', 'docs/GUIDE.md']);
    gitExec(wtDocsRes.value.worktreePath, ['commit', '-m', 'agent docs update']);

    // Put an uncommitted file in main checkout to prove detectMergeConflicts never touches main working tree!
    const mainUntouchedPath = path.join(repoDir, 'LOCAL_UNCOMMITTED.txt');
    fs.writeFileSync(mainUntouchedPath, 'stay-intact\n', 'utf8');
    const mainHeadBefore = gitExec(repoDir, ['rev-parse', 'HEAD']);

    // Disjoint merge check (Agent A vs Agent Docs) -> CLEAN!
    const cleanMerge = await detectMergeConflicts({
      repoRoot: repoDir,
      targetRef: wtARes.value.branchName,
      sourceRef: wtDocsRes.value.branchName,
    });
    expect(cleanMerge.ok).toBe(true);
    if (cleanMerge.ok) {
      expect(cleanMerge.value.clean).toBe(true);
      expect(cleanMerge.value.resultingTreeSha).toMatch(/^[a-f0-9]{40}$/);
    }

    // Conflicting merge check (Agent A vs Agent B) -> E_MERGE_CONFLICT listing `src/pricing.js`!
    const conflictMerge = await detectMergeConflicts({
      repoRoot: repoDir,
      targetRef: wtARes.value.branchName,
      sourceRef: wtBRes.value.branchName,
    });
    expect(conflictMerge.ok).toBe(false);
    if (!conflictMerge.ok) {
      expect(conflictMerge.error.code).toBe('E_MERGE_CONFLICT');
      expect(conflictMerge.error.details['conflictingPaths']).toEqual(['src/pricing.js']);
    }

    // Main working tree, HEAD, and uncommitted file are 100% untouched; no MERGE_HEAD left behind!
    expect(gitExec(repoDir, ['rev-parse', 'HEAD'])).toBe(mainHeadBefore);
    expect(fs.readFileSync(mainUntouchedPath, 'utf8')).toBe('stay-intact\n');
    expect(fs.existsSync(path.join(repoDir, '.git', 'MERGE_HEAD'))).toBe(false);

    await cleanupWorktree({ repoRoot: repoDir, worktreePath: wtARes.value.worktreePath });
    await cleanupWorktree({ repoRoot: repoDir, worktreePath: wtBRes.value.worktreePath });
    await cleanupWorktree({ repoRoot: repoDir, worktreePath: wtDocsRes.value.worktreePath });
  });

  it('CE-8: collects secret-redacted diff evidence, creates checkpoints, and rolls back partial failures deterministically', async () => {
    const { repoDir, initialCommitSha } = createTempGitRepo();
    const baseTreeSha = gitExec(repoDir, ['rev-parse', `${initialCommitSha}^{tree}`]).toLowerCase();

    const wtRes = await provisionWorktree({
      repoRoot: repoDir,
      workflowRunId: 'wfr_ce8',
      taskId: 'task_ce8',
    });
    expect(wtRes.ok).toBe(true);
    if (!wtRes.ok) return;
    const wtPath = wtRes.value.worktreePath;

    // Step 1: Valid edit + checkpoint
    fs.writeFileSync(
      path.join(wtPath, 'src', 'pricing.js'),
      'export function calcTotal(price, qty) {\n  return price * qty;\n}\n',
      'utf8',
    );
    const ckptRes = await createWorkspaceCheckpoint({
      repoRoot: repoDir,
      worktreePath: wtPath,
      taskId: 'task_ce8',
      label: 'step1-good',
    });
    expect(ckptRes.ok).toBe(true);
    if (!ckptRes.ok) return;

    // Step 2: Simulate mid-task partial failure with added file, deleted file, and accidental secret in patch
    const accidentalSecret = `ghp_${'9a8B7c6D5e4F'.repeat(4)}`;
    fs.writeFileSync(
      path.join(wtPath, 'src', 'untracked-partial.js'),
      `export const token = "${accidentalSecret}";\n`,
      'utf8',
    );
    fs.rmSync(path.join(wtPath, 'docs', 'GUIDE.md'));

    const diffRes = await collectDiffEvidence({
      repoRoot: repoDir,
      worktreePath: wtPath,
      baseCommitSha: initialCommitSha,
      allowedWriteGlobs: ['src/**'],
    });
    expect(diffRes.ok).toBe(true);
    if (diffRes.ok) {
      expect(diffRes.value.files.map((f) => `${f.status}:${f.path}`).sort()).toEqual([
        'ADDED:src/untracked-partial.js',
        'DELETED:docs/GUIDE.md',
        'MODIFIED:src/pricing.js',
      ]);
      expect(diffRes.value.unifiedPatchRedacted).not.toContain(accidentalSecret);
      expect(diffRes.value.redactionCount).toBeGreaterThanOrEqual(1);
      expect(diffRes.value.patchSha256).toMatch(/^[a-f0-9]{64}$/);
      const guideEntry = diffRes.value.files.find((f) => f.path === 'docs/GUIDE.md');
      expect(guideEntry?.inWriteScope).toBe(false);
    }

    // Refuse rollback if pointed at the main repo root (`E_PATH_ESCAPE`)
    const badRollback = await rollbackWorktree({
      repoRoot: repoDir,
      worktreePath: repoDir,
      targetCommitSha: initialCommitSha,
    });
    expect(badRollback.ok).toBe(false);
    if (!badRollback.ok) {
      expect(badRollback.error.code).toBe('E_PATH_ESCAPE');
    }

    // Roll back to intermediate checkpoint `step1-good` first
    const rbCkpt = await rollbackWorktree({
      repoRoot: repoDir,
      worktreePath: wtPath,
      targetCommitSha: ckptRes.value.commitSha,
    });
    expect(rbCkpt.ok).toBe(true);
    if (rbCkpt.ok) {
      expect(rbCkpt.value.restoredTreeSha).toBe(ckptRes.value.treeSha);
      expect(fs.existsSync(path.join(wtPath, 'src', 'untracked-partial.js'))).toBe(false);
      expect(fs.existsSync(path.join(wtPath, 'docs', 'GUIDE.md'))).toBe(true);
    }

    // Roll back all the way to clean `initialCommitSha` (`CE-8`)
    const rbBase = await rollbackWorktree({
      repoRoot: repoDir,
      worktreePath: wtPath,
      targetCommitSha: initialCommitSha,
    });
    expect(rbBase.ok).toBe(true);
    if (rbBase.ok) {
      expect(rbBase.value.restoredTreeSha).toBe(baseTreeSha);
      expect(fs.existsSync(wtRes.value.lockFilePath)).toBe(true);
    }

    await cleanupWorktree({ repoRoot: repoDir, worktreePath: wtPath });
  });
});

describe('@nexaforge/workspace — boundary, validation, glob classes & error-path coverage', () => {
  it('covers glob character classes, validation rejections, runGit helper, and git output/timeout guards', async () => {
    const { compileRepoGlob, expandBraceGlobs, parseGitRawDiffNull, parseMergeTreeNullConflictOutput, runGit, validateOwnershipGlob } = await import('../src/index.js');

    expect(expandBraceGlobs('src/{a,b}/{c,d}.ts')).toEqual([
      'src/a/c.ts',
      'src/a/d.ts',
      'src/b/c.ts',
      'src/b/d.ts',
    ]);
    expect(expandBraceGlobs('unclosed{brace.ts')).toEqual(['unclosed{brace.ts']);

    expect(validateOwnershipGlob('').ok).toBe(false);
    expect(validateOwnershipGlob('/abs/path').ok).toBe(false);
    expect(validateOwnershipGlob('C:\\win\\path').ok).toBe(false);
    expect(validateOwnershipGlob('src/../escape').ok).toBe(false);

    expect(compileRepoGlob('src/[a-z]?.ts').ok).toBe(true);
    expect(matchesRepoGlob('src/a1.ts', 'src/[a-z][0-9].ts')).toBe(true);
    expect(matchesRepoGlob('src/9a.ts', 'src/[!0-9]?.ts')).toBe(false);
    expect(matchesRepoGlob('', 'src/**')).toBe(false);

    // Invalid globs in globsOverlap fail closed (`true`)
    expect(globsOverlap('../bad', 'src/**')).toBe(true);
    expect(globsOverlap('**', 'a/b/c.ts')).toBe(true);
    expect(globsOverlap('a/b/c.ts', '**')).toBe(true);
    expect(globsOverlap('src/**', 'src/sub/**')).toBe(true);

    expect(parseGitRawDiffNull(Buffer.alloc(0))).toEqual([]);
    const parsedConflict = parseMergeTreeNullConflictOutput(
      Buffer.from(
        `${'f'.repeat(40)}\0` +
          `100644 ${'1'.repeat(40)} 1\tsrc/conflict.ts\0` +
          `\0Auto-merging src/conflict.ts\nCONFLICT (content): Merge conflict in src/conflict.ts\0`,
        'utf8',
      ),
    );
    expect(parsedConflict.treeSha).toBe('f'.repeat(40));
    expect(parsedConflict.conflictingPaths).toEqual(['src/conflict.ts']);

    const { repoDir } = createTempGitRepo();
    const oneShot = await runGit(repoDir, ['rev-parse', '--is-inside-work-tree'], { readOnly: true });
    expect(oneShot.ok).toBe(true);
    if (oneShot.ok) {
      expect(oneShot.value.stdout.trim()).toBe('true');
    }

    // Output cap guard in HardenedGitRunner (`maxOutputBytes: 10`)
    const capped = await runGit(repoDir, ['log', '-p'], {
      readOnly: true,
      maxOutputBytes: 10,
    });
    expect(capped.ok).toBe(false);
    if (!capped.ok) {
      expect(capped.error.code).toBe('E_VALIDATION');
    }

    // Rejects filesystem root in detectWorkspace (`SC-PATH-06`)
    const sysRoot = process.platform === 'win32' ? 'C:\\' : '/';
    const rootDetect = await detectWorkspace(sysRoot);
    expect(rootDetect.ok).toBe(false);
    if (!rootDetect.ok) {
      expect(rootDetect.error.code).toBe('E_PATH_ESCAPE');
    }

    // Unborn git repo (before first commit)
    const unbornDir = createTempDir('nf-unborn-');
    gitExec(unbornDir, ['init', '-b', 'main']);
    const unbornDetected = await detectWorkspace(unbornDir);
    expect(unbornDetected.ok).toBe(true);
    if (unbornDetected.ok) {
      expect(unbornDetected.value.isGitRepo).toBe(true);
      expect(unbornDetected.value.headCommitSha).toBeNull();
    }
    const unbornWt = await provisionWorktree({
      repoRoot: unbornDir,
      workflowRunId: 'wfr_1',
      taskId: 'task_1',
    });
    expect(unbornWt.ok).toBe(false);
  });

  it('covers worktree attempt>1 naming, inspect missing/escaped paths, DB cleanup update, submodule 160000 & targetRef scope check', async () => {
    const { repoDir, initialCommitSha } = createTempGitRepo();
    const seeded = createSeededTestDb();

    // Missing worktree inspection returns `exists: false`
    const missingInspect = await inspectWorktree(
      repoDir,
      path.join(repoDir, '.nexaforge', 'worktrees', 'does-not-exist'),
    );
    expect(missingInspect.ok).toBe(true);
    if (missingInspect.ok) {
      expect(missingInspect.value.exists).toBe(false);
    }

    // Attempt 2 branch suffix (`nexaforge/<run>/<task>/att-2`) + DB tracking + DB DISCARDED update
    const wtAtt2 = await provisionWorktree({
      repoRoot: repoDir,
      workflowRunId: seeded.runId,
      taskId: seeded.task1Id,
      projectId: seeded.projectId,
      attemptId: seeded.attempt1Id,
      attempt: 2,
      db: seeded.db,
    });
    expect(wtAtt2.ok).toBe(true);
    if (!wtAtt2.ok) return;
    expect(wtAtt2.value.branchName).toBe(`nexaforge/${seeded.runId}/${seeded.task1Id}/att-2`);

    // Inspecting a directory outside `.nexaforge/worktrees` -> E_PATH_ESCAPE
    const outsideInspect = await inspectWorktree(repoDir, repoDir);
    expect(outsideInspect.ok).toBe(false);
    if (!outsideInspect.ok) {
      expect(outsideInspect.error.code).toBe('E_PATH_ESCAPE');
    }

    // Stage a `160000` gitlink/submodule entry -> rejected with GIT_SUBMODULE_MODE_160000
    const runner = new HardenedGitRunner(repoDir);
    await runner.exec(
      ['update-index', '--add', '--cacheinfo', `160000,${initialCommitSha},src/submod`],
      { cwd: wtAtt2.value.worktreePath },
    );
    const submodFail = await checkScopeCompliance({
      repoRoot: repoDir,
      worktreePath: wtAtt2.value.worktreePath,
      baseCommitSha: initialCommitSha,
      allowedWriteGlobs: ['src/**'],
    });
    expect(submodFail.ok).toBe(false);
    if (!submodFail.ok) {
      expect(submodFail.error.message).toContain('GIT_SUBMODULE_MODE_160000');
    }

    await rollbackWorktree({
      repoRoot: repoDir,
      worktreePath: wtAtt2.value.worktreePath,
      targetCommitSha: initialCommitSha,
    });

    // Commit an in-scope change and verify `targetRef` commit-to-commit scope check + `allowProtectedPaths`
    fs.writeFileSync(path.join(wtAtt2.value.worktreePath, 'package.json'), '{"name":"allowed"}\n', 'utf8');
    gitExec(wtAtt2.value.worktreePath, ['add', 'package.json']);
    gitExec(wtAtt2.value.worktreePath, ['commit', '-m', 'scoped package update']);

    const targetRefPass = await checkScopeCompliance({
      repoRoot: repoDir,
      worktreePath: wtAtt2.value.worktreePath,
      baseCommitSha: initialCommitSha,
      targetRef: wtAtt2.value.branchName,
      allowedWriteGlobs: ['**'],
      allowProtectedPaths: true,
    });
    expect(targetRefPass.ok).toBe(true);

    // Invalid ref checks in detectMergeConflicts & rollbackWorktree
    const badMergeTarget = await detectMergeConflicts({
      repoRoot: repoDir,
      targetRef: 'nonexistent-branch',
      sourceRef: 'main',
    });
    expect(badMergeTarget.ok).toBe(false);

    const badRollbackSha = await rollbackWorktree({
      repoRoot: repoDir,
      worktreePath: wtAtt2.value.worktreePath,
      targetCommitSha: '0'.repeat(40),
    });
    expect(badRollbackSha.ok).toBe(false);

    // Scoped leaseId release in ownership locks + empty request
    expect(
      acquireOwnershipLocks(seeded.db, {
        workflowRunId: seeded.runId,
        taskId: seeded.task1Id,
        leaseId: 'lease_x',
      }).ok,
    ).toBe(true);
    acquireOwnershipLocks(seeded.db, {
      workflowRunId: seeded.runId,
      taskId: seeded.task1Id,
      leaseId: 'lease_specific',
      writeGlobs: ['docs/**'],
    });
    expect(
      releaseOwnershipLocks(seeded.db, {
        workflowRunId: seeded.runId,
        taskId: seeded.task1Id,
        leaseId: 'lease_specific',
      }),
    ).toBe(1);

    // Clean up with DB state update -> `DISCARDED`
    const cleaned = await cleanupWorktree({
      repoRoot: repoDir,
      worktreePath: wtAtt2.value.worktreePath,
      worktreeId: wtAtt2.value.id,
      db: seeded.db,
    });
    expect(cleaned.ok).toBe(true);

    const row = seeded.db.db
      .prepare('SELECT state FROM worktrees WHERE id = ?')
      .get(wtAtt2.value.id) as { state?: string } | undefined;
    expect(row?.state).toBe('DISCARDED');
  });
});
