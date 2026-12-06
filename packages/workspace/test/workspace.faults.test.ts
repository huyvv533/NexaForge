// SPDX-License-Identifier: Apache-2.0
//
// Fault-injection suite: replaces `git` on PATH with a real subprocess shim (`git.cmd` on Windows,
// executable `git` on POSIX) that either fails, emits garbage, hangs, or forwards to the real Git
// binary per sub-command. This exercises every defensive error path of @nexaforge/workspace against
// real process boundaries instead of mocking the runner.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveExecutable } from '@nexaforge/security';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  checkScopeCompliance,
  cleanupWorktree,
  collectDiffEvidence,
  createWorkspaceCheckpoint,
  detectMergeConflicts,
  detectWorkspace,
  inspectWorktree,
  listWorktrees,
  probeGitCapabilities,
  provisionWorktree,
  rollbackWorktree,
  runGit,
} from '../src/index.js';

interface FakeRule {
  readonly exit?: number;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly hangMs?: number;
  readonly passthrough?: boolean;
}

const FAKE_GIT_SCRIPT = `import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const dir = path.dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'mode.json'), 'utf8'));
const args = process.argv.slice(2);
let sub = '';
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '-c') { i += 1; continue; }
  sub = args[i];
  break;
}
const rule = cfg.rules[sub] ?? cfg.rules['*'] ?? { passthrough: true };
if (rule.passthrough) {
  const r = spawnSync(cfg.realGit, args, { stdio: 'inherit', windowsHide: true });
  process.exit(r.status ?? 1);
}
if (rule.hangMs) {
  setTimeout(() => process.exit(0), rule.hangMs);
} else {
  if (rule.stdout) process.stdout.write(rule.stdout);
  if (rule.stderr) process.stderr.write(rule.stderr);
  process.exitCode = rule.exit ?? 0;
}
`;

let fakeDir = '';
let emptyPathDir = '';
let realGitPath = '';
let originalPath: string | undefined;
const tempDirs: string[] = [];

function mkTemp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function realGit(cwd: string, args: readonly string[]): string {
  return execFileSync(realGitPath, [...args], { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function setRules(rules: Readonly<Record<string, FakeRule>>): void {
  fs.writeFileSync(
    path.join(fakeDir, 'mode.json'),
    JSON.stringify({ realGit: realGitPath, rules }),
    'utf8',
  );
}

function useFakeGit(): void {
  process.env['PATH'] = `${fakeDir}${path.delimiter}${path.dirname(process.execPath)}`;
}

function useNoGit(): void {
  process.env['PATH'] = emptyPathDir;
}

function restorePath(): void {
  process.env['PATH'] = originalPath;
}

function makeRepoWithWorktree(): { repo: string; base: string } {
  const repo = mkTemp('nf-fault-repo-');
  realGit(repo, ['init', '-b', 'main']);
  realGit(repo, ['config', 'user.name', 'Fault Test']);
  realGit(repo, ['config', 'user.email', 'fault@nexaforge.local']);
  realGit(repo, ['config', 'commit.gpgsign', 'false']);
  realGit(repo, ['config', 'core.autocrlf', 'false']);
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'export const a = 1;\n', 'utf8');
  realGit(repo, ['add', '.']);
  realGit(repo, ['commit', '-m', 'init']);
  return { repo, base: realGit(repo, ['rev-parse', 'HEAD']).toLowerCase() };
}

beforeAll(() => {
  originalPath = process.env['PATH'];
  const resolved = resolveExecutable('git');
  if (!resolved.ok) {
    throw new Error('real git is required for the fault-injection suite');
  }
  realGitPath = resolved.value.executablePath;

  fakeDir = mkTemp('nf-fake-git-');
  emptyPathDir = mkTemp('nf-empty-path-');
  fs.writeFileSync(path.join(fakeDir, 'fake-git.mjs'), FAKE_GIT_SCRIPT, 'utf8');
  if (process.platform === 'win32') {
    fs.writeFileSync(
      path.join(fakeDir, 'git.cmd'),
      '@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\fake-git.mjs" %*\r\n',
      'utf8',
    );
  } else {
    const posixShim = path.join(fakeDir, 'git');
    fs.writeFileSync(
      posixShim,
      "#!/usr/bin/env node\nconst p=require('node:path');const u=require('node:url');import(u.pathToFileURL(p.join(__dirname,'fake-git.mjs')).href);\n",
      'utf8',
    );
    fs.chmodSync(posixShim, 0o755);
  }
  setRules({ '*': { passthrough: true } });
});

afterAll(() => {
  restorePath();
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});

describe('@nexaforge/workspace — fault injection: git binary missing from PATH', () => {
  it('every API degrades to a typed Result error (never throws) when git cannot be resolved', async () => {
    const { repo, base } = makeRepoWithWorktree();
    const wt = await provisionWorktree({ repoRoot: repo, workflowRunId: 'wfr_nogit', taskId: 'task_nogit' });
    expect(wt.ok).toBe(true);
    if (!wt.ok) return;

    useNoGit();
    try {
      const caps = await probeGitCapabilities();
      expect(caps.ok && caps.value.installed).toBe(false);

      const det = await detectWorkspace(repo);
      expect(det.ok && det.value.isGitRepo).toBe(false);

      const prov = await provisionWorktree({ repoRoot: repo, workflowRunId: 'wfr_nogit', taskId: 'task_nogit2' });
      expect(prov.ok).toBe(false);

      const insp = await inspectWorktree(repo, wt.value.worktreePath);
      expect(insp.ok).toBe(true);
      if (insp.ok) {
        expect(insp.value.branchName).toBeNull();
        expect(insp.value.headCommitSha).toBeNull();
      }

      expect((await listWorktrees(repo)).ok).toBe(false);
      expect(
        (await checkScopeCompliance({ repoRoot: repo, worktreePath: wt.value.worktreePath, baseCommitSha: base, allowedWriteGlobs: ['src/**'] })).ok,
      ).toBe(false);
      expect((await detectMergeConflicts({ repoRoot: repo, targetRef: 'main', sourceRef: wt.value.branchName })).ok).toBe(false);
      expect((await collectDiffEvidence({ repoRoot: repo, worktreePath: wt.value.worktreePath, baseCommitSha: base })).ok).toBe(false);
      expect((await createWorkspaceCheckpoint({ repoRoot: repo, worktreePath: wt.value.worktreePath, taskId: 'task_nogit' })).ok).toBe(false);
      expect((await rollbackWorktree({ repoRoot: repo, worktreePath: wt.value.worktreePath, targetCommitSha: base })).ok).toBe(false);
      expect((await runGit(repo, ['status'])).ok).toBe(false);

      // Cleanup still removes the managed directory via the filesystem fallback.
      const cleaned = await cleanupWorktree({ repoRoot: repo, worktreePath: wt.value.worktreePath, branchName: wt.value.branchName });
      expect(cleaned.ok).toBe(true);
      if (cleaned.ok) {
        expect(cleaned.value.removedWorktree).toBe(true);
        expect(cleaned.value.deletedBranch).toBe(false);
      }
    } finally {
      restorePath();
    }
  });
});

describe('@nexaforge/workspace — fault injection: git fails or returns garbage', () => {
  it('every git sub-command failing (exit 128) yields typed errors / safe fallbacks', async () => {
    const { repo, base } = makeRepoWithWorktree();
    const wt = await provisionWorktree({ repoRoot: repo, workflowRunId: 'wfr_fail', taskId: 'task_fail' });
    expect(wt.ok).toBe(true);
    if (!wt.ok) return;

    setRules({ '*': { exit: 128, stderr: 'fatal: injected failure\n' } });
    useFakeGit();
    try {
      const caps = await probeGitCapabilities();
      expect(caps.ok).toBe(false);
      if (!caps.ok) expect(caps.error.code).toBe('E_ADAPTER_UNAVAILABLE');

      const det = await detectWorkspace(repo);
      expect(det.ok && det.value.isGitRepo).toBe(false);

      const prov = await provisionWorktree({ repoRoot: repo, workflowRunId: 'wfr_fail', taskId: 'task_fail2' });
      expect(prov.ok).toBe(false);
      if (!prov.ok) expect(prov.error.code).toBe('E_VALIDATION');

      const insp = await inspectWorktree(repo, wt.value.worktreePath);
      expect(insp.ok && insp.value.isDirty).toBe(false);

      const lst = await listWorktrees(repo);
      expect(lst.ok).toBe(false);
      if (!lst.ok) expect(lst.error.code).toBe('E_INTERNAL');

      const scope = await checkScopeCompliance({ repoRoot: repo, worktreePath: wt.value.worktreePath, baseCommitSha: base, allowedWriteGlobs: ['src/**'] });
      expect(scope.ok).toBe(false);
      if (!scope.ok) expect(scope.error.code).toBe('E_INTERNAL');

      const merge = await detectMergeConflicts({ repoRoot: repo, targetRef: 'main', sourceRef: wt.value.branchName });
      expect(merge.ok).toBe(false);
      if (!merge.ok) expect(merge.error.code).toBe('E_VALIDATION');

      const diff = await collectDiffEvidence({ repoRoot: repo, worktreePath: wt.value.worktreePath, baseCommitSha: base });
      expect(diff.ok).toBe(false);

      const ckpt = await createWorkspaceCheckpoint({ repoRoot: repo, worktreePath: wt.value.worktreePath, taskId: 'task_fail' });
      expect(ckpt.ok).toBe(false);

      const rb = await rollbackWorktree({ repoRoot: repo, worktreePath: wt.value.worktreePath, targetCommitSha: base });
      expect(rb.ok).toBe(false);
      if (!rb.ok) expect(rb.error.code).toBe('E_VALIDATION');
    } finally {
      restorePath();
    }
  });

  it('garbage git output is rejected as protocol/internal errors instead of being trusted', async () => {
    const { repo } = makeRepoWithWorktree();
    const wt = await provisionWorktree({ repoRoot: repo, workflowRunId: 'wfr_garb', taskId: 'task_garb' });
    expect(wt.ok).toBe(true);
    if (!wt.ok) return;

    setRules({ '*': { exit: 0, stdout: 'garbage-output\n' } });
    useFakeGit();
    try {
      const caps = await probeGitCapabilities();
      expect(caps.ok).toBe(false);
      if (!caps.ok) expect(caps.error.code).toBe('E_ADAPTER_PROTOCOL');

      const det = await detectWorkspace(repo);
      expect(det.ok).toBe(true);
      if (det.ok) {
        expect(det.value.isGitRepo).toBe(true);
        expect(det.value.headCommitSha).toBeNull();
      }

      // A non-SHA `rev-parse` result is never used as a worktree base.
      const prov = await provisionWorktree({ repoRoot: repo, workflowRunId: 'wfr_garb', taskId: 'task_garb2' });
      expect(prov.ok).toBe(false);
      if (!prov.ok) expect(prov.error.code).toBe('E_ADAPTER_PROTOCOL');

      const merge = await detectMergeConflicts({ repoRoot: repo, targetRef: 'main', sourceRef: wt.value.branchName });
      expect(merge.ok).toBe(false);
      if (!merge.ok) expect(merge.error.code).toBe('E_INTERNAL');

      const ckpt = await createWorkspaceCheckpoint({ repoRoot: repo, worktreePath: wt.value.worktreePath, taskId: 'task_garb' });
      expect(ckpt.ok).toBe(false);
      if (!ckpt.ok) expect(ckpt.error.code).toBe('E_INTERNAL');
    } finally {
      restorePath();
    }
  });
});

describe('@nexaforge/workspace — fault injection: targeted sub-command failures over real git', () => {
  it('surfaces precise errors for worktree add, merge-tree, commit-tree, update-ref, reset, clean, add, and timeouts', async () => {
    const { repo, base } = makeRepoWithWorktree();
    const wt = await provisionWorktree({ repoRoot: repo, workflowRunId: 'wfr_tgt', taskId: 'task_tgt' });
    expect(wt.ok).toBe(true);
    if (!wt.ok) return;
    const wtPath = wt.value.worktreePath;
    fs.writeFileSync(path.join(wtPath, 'src', 'a.js'), 'export const a = 2;\n', 'utf8');

    useFakeGit();
    try {
      // show-ref claims the task branch already exists -> refuse to overwrite it.
      setRules({ '*': { passthrough: true }, 'show-ref': { exit: 0 } });
      const exists = await provisionWorktree({ repoRoot: repo, workflowRunId: 'wfr_tgt', taskId: 'task_tgt3' });
      expect(exists.ok).toBe(false);
      if (!exists.ok) expect(exists.error.code).toBe('E_LEASE_CONFLICT');
      setRules({ '*': { passthrough: true }, worktree: { exit: 1, stderr: 'fatal: worktree add injected\n' } });
      const prov = await provisionWorktree({ repoRoot: repo, workflowRunId: 'wfr_tgt', taskId: 'task_tgt2' });
      expect(prov.ok).toBe(false);
      if (!prov.ok) expect(prov.error.code).toBe('E_INTERNAL');

      setRules({ '*': { passthrough: true }, 'merge-tree': { exit: 2, stderr: 'fatal: weird\n' } });
      const merge = await detectMergeConflicts({ repoRoot: repo, targetRef: 'main', sourceRef: wt.value.branchName });
      expect(merge.ok).toBe(false);
      if (!merge.ok) expect(merge.error.message).toContain('unexpected code 2');

      setRules({ '*': { passthrough: true }, 'commit-tree': { exit: 1, stderr: 'fatal: commit-tree injected\n' } });
      const ck1 = await createWorkspaceCheckpoint({ repoRoot: repo, worktreePath: wtPath, taskId: 'task_tgt' });
      expect(ck1.ok).toBe(false);
      if (!ck1.ok) expect(ck1.error.message).toContain('commit-tree');

      setRules({ '*': { passthrough: true }, 'update-ref': { exit: 1 } });
      const ck2 = await createWorkspaceCheckpoint({ repoRoot: repo, worktreePath: wtPath, taskId: 'task_tgt' });
      expect(ck2.ok).toBe(false);
      if (!ck2.ok) expect(ck2.error.message).toContain('checkpoint Git ref');

      setRules({ '*': { passthrough: true }, add: { exit: 1, stderr: 'fatal: add injected\n' } });
      const df = await collectDiffEvidence({ repoRoot: repo, worktreePath: wtPath, baseCommitSha: base });
      expect(df.ok).toBe(false);
      if (!df.ok) expect(df.error.message).toContain('Snapshot git add failed');

      setRules({ '*': { passthrough: true }, reset: { exit: 1, stderr: 'fatal: reset injected\n' } });
      const rb1 = await rollbackWorktree({ repoRoot: repo, worktreePath: wtPath, targetCommitSha: base });
      expect(rb1.ok).toBe(false);
      if (!rb1.ok) expect(rb1.error.message).toContain('reset --hard');

      setRules({ '*': { passthrough: true }, clean: { exit: 1, stderr: 'fatal: clean injected\n' } });
      const rb2 = await rollbackWorktree({ repoRoot: repo, worktreePath: wtPath, targetCommitSha: base });
      expect(rb2.ok).toBe(false);
      if (!rb2.ok) expect(rb2.error.message).toContain('git clean');

      setRules({ '*': { passthrough: true }, diff: { exit: 1, stderr: 'fatal: diff injected\n' } });
      const sc = await checkScopeCompliance({ repoRoot: repo, worktreePath: wtPath, baseCommitSha: base, allowedWriteGlobs: ['src/**'] });
      expect(sc.ok).toBe(false);
      if (!sc.ok) expect(sc.error.message).toContain('git diff failed');

      setRules({ '*': { passthrough: true }, log: { hangMs: 5_000 } });
      const slow = await runGit(repo, ['log'], { timeoutMs: 300 });
      expect(slow.ok).toBe(false);
      if (!slow.ok) expect(slow.error.code).toBe('E_TIMEOUT');

      // Branch deletion failure is reported as `deletedBranch: false` rather than an exception.
      setRules({ '*': { passthrough: true }, branch: { exit: 1 } });
      const cleaned = await cleanupWorktree({ repoRoot: repo, worktreePath: wtPath });
      expect(cleaned.ok).toBe(true);
      if (cleaned.ok) {
        expect(cleaned.value.removedWorktree).toBe(true);
        expect(cleaned.value.deletedBranch).toBe(false);
      }
    } finally {
      restorePath();
      setRules({ '*': { passthrough: true } });
    }
  });
});
