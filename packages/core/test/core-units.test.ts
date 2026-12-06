// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MockAgentAdapter } from '@nexaforge/adapter-mock';
import {
  CommandSpec,
  TaskSpec,
  createNexaError,
  newId,
  nowIso,
  ok,
  type AgentAdapter,
} from '@nexaforge/contracts';
import {
  EventStore,
  closeDatabase,
  createRepositories,
  openDatabase,
  type NexaDatabase,
} from '@nexaforge/database';
import { AdapterRegistry, Unsupported } from '@nexaforge/sdk';
import {
  PlanValidator,
  SerializedLandingMutex,
  TaskDecomposer,
  commitWorktreeChanges,
  createOrchestrator,
  ensureIntegrationBranch,
  exportAuditBundle,
  getBranchCommitSha,
  landWorktreeOntoIntegration,
  verifyAuditBundle,
} from '../src/index.js';

function initSmallGitRepo(baseDir: string): {
  readonly repoDir: string;
  git(args: readonly string[]): string;
} {
  const repoDir = path.join(baseDir, 'repo');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'docs'), { recursive: true });

  const git = (args: readonly string[]): string =>
    execFileSync('git', args, {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();

  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Unit User']);
  git(['config', 'user.email', 'unit@example.invalid']);
  git(['config', 'commit.gpgsign', 'false']);
  git(['config', 'core.autocrlf', 'false']);
  git(['config', 'core.longpaths', 'true']);

  fs.writeFileSync(path.join(repoDir, 'src', 'app.mjs'), 'export const v = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'docs', 'README.md'), '# Docs\n', 'utf8');
  git(['add', '-A']);
  git(['commit', '-m', 'init']);

  return { repoDir, git };
}

function fastNodeCmd(): CommandSpec {
  return CommandSpec.parse({
    bin: 'node',
    args: ['-e', 'process.exit(0)'],
    cwd: '.',
    env: {},
    timeoutMs: 15_000,
  });
}

describe('@nexaforge/core unit & fast integration coverage (decomposer, landing, audit-bundle, orchestrator edge paths)', () => {
  let tempBase = '';
  let db: NexaDatabase | null = null;

  beforeEach(() => {
    tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-core-units-'));
    db = openDatabase(path.join(tempBase, 'state', 'nexaforge.db'));
  });

  afterEach(() => {
    if (db && db.isOpen()) {
      closeDatabase(db);
    }
    db = null;
    if (tempBase && fs.existsSync(tempBase)) {
      fs.rmSync(tempBase, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    }
  });

  it('validates PlanValidator & TaskDecomposer invalid specs, cycles, conditional edges, and auto-serialized overlapping globs', () => {
    const validator = new PlanValidator();
    const decomposer = new TaskDecomposer();

    // Invalid TaskSpec (CODE_CHANGE with empty write globs)
    const badRaw = {
      key: 'bad',
      title: 'Bad task',
      goal: 'Fail validation',
      kind: 'CODE_CHANGE',
      priority: 50,
      riskTier: 'LOW',
      category: 'BUG_FIX',
      dependsOn: [],
      ownership: { write: [], read: ['**'] },
      acceptanceCriteria: [{ id: 'AC-1', type: 'FILE_EXISTS', description: 'f', path: 'a.txt' }],
      verification: { commands: [fastNodeCmd()], regressionCommands: [], allowSameModelReview: false },
      routing: { policy: 'BALANCED', excludedAgentIds: [] },
      permissions: ['fs:read'],
      retry: { maxAttempts: 1 },
      timeoutMs: 10_000,
      resources: { cpuSlots: 1, memoryMb: 256 },
      onUpstreamCancel: 'CANCEL',
      onBlocked: 'WAIT',
    } as unknown as TaskSpec;

    expect(validator.validate('', [badRaw]).ok).toBe(false);
    expect(validator.validate('goal', []).ok).toBe(false);
    expect(validator.validate('goal', [badRaw]).ok).toBe(false);

    // Valid conditional edge + diamond DAG (exercises isReachable visited.has(curr) & conditional edge output)
    const dRoot = TaskSpec.parse({
      key: 'd-root',
      title: 'Root',
      goal: 'Root',
      kind: 'CODE_CHANGE',
      category: 'BUG_FIX',
      dependsOn: [],
      ownership: { write: ['src/root/**'], read: ['**'] },
      acceptanceCriteria: [{ id: 'AC-1', type: 'FILE_EXISTS', description: 'f', path: 'a.txt' }],
      verification: { commands: [fastNodeCmd()], regressionCommands: [] },
    });
    const dLeft = TaskSpec.parse({
      ...dRoot,
      key: 'd-left',
      dependsOn: ['d-root'],
      ownership: { write: ['src/left/**'], read: ['**'] },
    });
    const dRight = TaskSpec.parse({
      ...dRoot,
      key: 'd-right',
      dependsOn: ['d-root'],
      ownership: { write: ['src/right/**'], read: ['**'] },
    });
    const dJoin = TaskSpec.parse({
      ...dRoot,
      key: 'd-join',
      dependsOn: ['d-left'],
      ownership: { write: ['src/join/**'], read: ['**'] },
    });
    const diamondValid = validator.validate('diamond with conditional edge', [dRoot, dLeft, dRight, dJoin], [
      {
        fromKey: 'd-right',
        toKey: 'd-join',
        condition: { on: 'UPSTREAM_COMPLETED' },
      },
    ]);
    expect(diamondValid.ok && diamondValid.value.edges.some((e) => e.kind === 'CONDITIONAL')).toBe(true);

    // Default single-fix decomposition (omitting mode and testCommands)
    expect(decomposer.decompose({ goal: '   ' }).ok).toBe(false);
    const defaultMode = decomposer.decompose({ goal: 'Default single-fix mode' });
    expect(defaultMode.ok && defaultMode.value.specs.length === 1).toBe(true);

    // Conditional edge & cycle rejection
    const tA = TaskSpec.parse({
      key: 'node-a',
      title: 'Node A',
      goal: 'A',
      kind: 'ANALYSIS',
      category: 'CODE_ANALYSIS',
      dependsOn: ['node-b'],
      ownership: { write: [], read: ['**'] },
      acceptanceCriteria: [{ id: 'AC-1', type: 'FILE_EXISTS', description: 'f', path: 'a.txt' }],
      verification: { commands: [fastNodeCmd()], regressionCommands: [] },
    });
    const tB = TaskSpec.parse({
      key: 'node-b',
      title: 'Node B',
      goal: 'B',
      kind: 'ANALYSIS',
      category: 'CODE_ANALYSIS',
      dependsOn: [],
      ownership: { write: [], read: ['**'] },
      acceptanceCriteria: [{ id: 'AC-1', type: 'FILE_EXISTS', description: 'f', path: 'b.txt' }],
      verification: { commands: [fastNodeCmd()], regressionCommands: [] },
    });

    const cycleViaCond = validator.validate('cycle check', [tA, tB], [
      {
        fromKey: 'node-a',
        toKey: 'node-b',
        condition: { on: 'UPSTREAM_COMPLETED' },
      },
    ]);
    expect(!cycleViaCond.ok && cycleViaCond.error.code === 'E_DAG_CYCLE').toBe(true);

    // Overlapping targetFiles + testFiles + docFiles WITHOUT allowParallelWriteOverlap auto-chains safely
    const chained = decomposer.decompose({
      goal: 'Overlapping files chained deterministically',
      mode: 'bugfix-verified',
      targetFiles: ['src/**'],
      testFiles: ['src/app.test.mjs'],
      docFiles: ['src/README.md'],
      regressionCommands: [fastNodeCmd()],
    });
    expect(chained.ok).toBe(true);
    if (chained.ok) {
      const writeTests = chained.value.specs.find((s) => s.key === 'write-tests')!;
      const updateDocs = chained.value.specs.find((s) => s.key === 'update-docs')!;
      expect(writeTests.dependsOn).toEqual(['implement-fix']);
      expect(updateDocs.dependsOn).toEqual(['write-tests']);
      expect(chained.value.parallelOverlapWarnings).toHaveLength(0);
    }
  });

  it('exercises landing.ts: idempotent ensureIntegrationBranch, invalid refs, no-op commit, fast-forward, and 3-way merge commit-tree', async () => {
    const { repoDir, git } = initSmallGitRepo(tempBase);
    const baseSha = git(['rev-parse', 'HEAD']);
    const mutex = new SerializedLandingMutex();

    // Mutex serializes exclusive tasks
    const order: number[] = [];
    await Promise.all([
      mutex.runExclusive('k1', async () => {
        await new Promise((r) => setTimeout(r, 15));
        order.push(1);
      }),
      mutex.runExclusive('k1', async () => {
        order.push(2);
      }),
    ]);
    expect(order).toEqual([1, 2]);

    // Invalid root & ref checks
    expect(
      (await ensureIntegrationBranch({
        repoRoot: path.join(tempBase, 'missing-dir'),
        integrationBranch: 'nexaforge/int',
        baseCommitSha: baseSha,
      })).ok,
    ).toBe(false);
    expect(
      (await ensureIntegrationBranch({
        repoRoot: repoDir,
        integrationBranch: '../bad-ref',
        baseCommitSha: baseSha,
      })).ok,
    ).toBe(false);
    expect((await getBranchCommitSha(path.join(tempBase, 'missing-dir'), 'HEAD')).ok).toBe(false);
    expect((await getBranchCommitSha(repoDir, 'refs/heads/nonexistent')).ok).toBe(false);
    expect(
      (
        await ensureIntegrationBranch({
          repoRoot: repoDir,
          integrationBranch: 'nexaforge/invalid-sha',
          baseCommitSha: 'deadbeef'.repeat(5),
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await commitWorktreeChanges({
          repoRoot: path.join(tempBase, 'missing-dir'),
          worktreePath: repoDir,
          taskKey: 'err',
          taskId: 'task_err',
          attempt: 1,
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await commitWorktreeChanges({
          repoRoot: repoDir,
          worktreePath: path.join(tempBase, 'missing-wt-dir'),
          taskKey: 'err',
          taskId: 'task_err',
          attempt: 1,
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await landWorktreeOntoIntegration({
          repoRoot: path.join(tempBase, 'missing-dir'),
          integrationBranch: 'nexaforge/int',
          worktreeBaseCommitSha: baseSha,
          worktreeHeadCommitSha: baseSha,
          taskKey: 'err',
          taskId: 'task_err',
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await landWorktreeOntoIntegration({
          repoRoot: repoDir,
          integrationBranch: 'nexaforge/nonexistent-int',
          worktreeBaseCommitSha: baseSha,
          worktreeHeadCommitSha: baseSha,
          taskKey: 'err',
          taskId: 'task_err',
        })
      ).ok,
    ).toBe(false);

    // Create & re-ensure integration branch idempotently
    const init1 = await ensureIntegrationBranch({
      repoRoot: repoDir,
      integrationBranch: 'nexaforge/integration/wfr_test',
      baseCommitSha: baseSha,
    });
    const init2 = await ensureIntegrationBranch({
      repoRoot: repoDir,
      integrationBranch: 'nexaforge/integration/wfr_test',
      baseCommitSha: baseSha,
    });
    expect(init1.ok && init2.ok && init1.value === init2.value).toBe(true);

    // Create two worktrees from baseSha touching disjoint files -> first fast-forwards, second performs 3-way commit-tree merge!
    const wt1 = path.join(tempBase, 'wt1');
    const wt2 = path.join(tempBase, 'wt2');
    git(['worktree', 'add', '-b', 'wt-b1', wt1, baseSha]);
    git(['worktree', 'add', '-b', 'wt-b2', wt2, baseSha]);

    // Clean worktree commit returns committed: false
    const cleanCommit = await commitWorktreeChanges({
      repoRoot: repoDir,
      worktreePath: wt1,
      taskKey: 'noop',
      taskId: 'task_1',
      attempt: 1,
    });
    expect(cleanCommit.ok && !cleanCommit.value.committed).toBe(true);

    // No-op land returns landed: false, noOp: true
    const noopLand = await landWorktreeOntoIntegration({
      repoRoot: repoDir,
      integrationBranch: 'nexaforge/integration/wfr_test',
      worktreeBaseCommitSha: baseSha,
      worktreeHeadCommitSha: baseSha,
      taskKey: 'noop',
      taskId: 'task_1',
    });
    expect(noopLand.ok && noopLand.value.noOp).toBe(true);

    // Edit file in wt1 and land (fast-forward)
    fs.writeFileSync(path.join(wt1, 'src', 'app.mjs'), 'export const v = 2;\n', 'utf8');
    const c1 = await commitWorktreeChanges({
      repoRoot: repoDir,
      worktreePath: wt1,
      taskKey: 't1',
      taskId: 'task_1',
      attempt: 1,
    });
    if (!c1.ok) throw new Error('c1');

    const land1 = await landWorktreeOntoIntegration({
      repoRoot: repoDir,
      integrationBranch: 'nexaforge/integration/wfr_test',
      worktreeBaseCommitSha: baseSha,
      worktreeHeadCommitSha: c1.value.headCommitSha,
      taskKey: 't1',
      taskId: 'task_1',
    });
    expect(land1.ok && land1.value.landed).toBe(true);

    // Edit disjoint file in wt2 (branched from baseSha!) and land -> exercises 3-way commit-tree merge!
    fs.writeFileSync(path.join(wt2, 'docs', 'README.md'), '# Docs v2\n', 'utf8');
    const c2 = await commitWorktreeChanges({
      repoRoot: repoDir,
      worktreePath: wt2,
      taskKey: 't2',
      taskId: 'task_2',
      attempt: 1,
    });
    if (!c2.ok) throw new Error('c2');

    const land2 = await landWorktreeOntoIntegration({
      repoRoot: repoDir,
      integrationBranch: 'nexaforge/integration/wfr_test',
      worktreeBaseCommitSha: baseSha,
      worktreeHeadCommitSha: c2.value.headCommitSha,
      taskKey: 't2',
      taskId: 'task_2',
    });
    expect(land2.ok && land2.value.landed).toBe(true);

    // Conflicting edit on src/app.mjs from baseSha -> landWorktreeOntoIntegration returns E_MERGE_CONFLICT without mutating ref
    const wt3 = path.join(tempBase, 'wt3');
    git(['worktree', 'add', '-b', 'wt-b3', wt3, baseSha]);
    fs.writeFileSync(path.join(wt3, 'src', 'app.mjs'), 'export const v = 999;\n', 'utf8');
    const c3 = await commitWorktreeChanges({
      repoRoot: repoDir,
      worktreePath: wt3,
      taskKey: 't3',
      taskId: 'task_3',
      attempt: 1,
    });
    if (!c3.ok) throw new Error('c3');
    const conflictLand = await landWorktreeOntoIntegration({
      repoRoot: repoDir,
      integrationBranch: 'nexaforge/integration/wfr_test',
      worktreeBaseCommitSha: baseSha,
      worktreeHeadCommitSha: c3.value.headCommitSha,
      taskKey: 't3',
      taskId: 'task_3',
    });
    expect(!conflictLand.ok && conflictLand.error.code === 'E_MERGE_CONFLICT').toBe(true);

    git(['worktree', 'remove', '--force', wt1]);
    git(['worktree', 'remove', '--force', wt2]);
    git(['worktree', 'remove', '--force', wt3]);
  }, 120_000);

  it('exercises audit-bundle.ts tamper & error branches (broken live chain, missing artifact file fallback, corrupted JSON, seq/hash/head/missing-evidence failures)', () => {
    const repos = createRepositories(db!);
    const store = new EventStore(db!);

    const proj = repos.projects.upsertProject({
      id: newId('proj'),
      name: 'audit-unit',
      rootRealpath: tempBase,
      defaultBranch: 'main',
    });
    const run = repos.runs.createRun({
      id: newId('wfr'),
      projectId: proj.id,
      goal: 'Audit unit checks',
      baseBranch: 'main',
      baseCommitSha: 'a'.repeat(40),
      integrationBranch: 'nexaforge/int',
    });

    // Insert an artifact row pointing to an already-cleaned-up file path to cover metadata-fallback export
    const artId = newId('art');
    db!.db
      .prepare(
        `INSERT INTO artifacts (id, project_id, task_id, attempt_id, kind, rel_path, sha256, bytes, trust, created_at)
         VALUES (?, ?, NULL, NULL, 'STDOUT', ?, ?, 12, 'UNTRUSTED_AGENT_OUTPUT', ?)`,
      )
      .run(artId, proj.id, path.join(tempBase, 'deleted-stdout.txt'), 'b'.repeat(64), Date.now());

    store.appendEvent({
      type: 'RUN_CREATED',
      projectId: proj.id,
      workflowRunId: run.id,
      actor: { kind: 'SYSTEM', component: 'scheduler' },
      payload: { ok: true },
    });

    const out1 = path.join(tempBase, 'bundle-1');
    expect(
      exportAuditBundle({ db: db!, workflowRunId: 'wfr_missing', outDir: out1 }).ok,
    ).toBe(false);
    expect(verifyAuditBundle(path.join(tempBase, 'missing-bundle-dir')).ok).toBe(false);

    const exp = exportAuditBundle({ db: db!, workflowRunId: run.id, outDir: out1 });
    expect(exp.ok).toBe(true);
    if (!exp.ok) return;
    expect(verifyAuditBundle(out1).ok).toBe(true);

    // 0. Tamper evidence bundleRelativePath outside root ('../outside.txt')
    const rawJson = fs.readFileSync(exp.value.jsonReportPath, 'utf8');
    const parsed0 = JSON.parse(rawJson) as Record<string, unknown>;
    (parsed0['evidenceFiles'] as Array<Record<string, unknown>>)[0]!['bundleRelativePath'] =
      '../outside.txt';
    fs.writeFileSync(exp.value.jsonReportPath, JSON.stringify(parsed0), 'utf8');
    expect(verifyAuditBundle(out1).ok).toBe(false);

    // 1. Tamper event payload hash in copy
    const parsed1 = JSON.parse(rawJson) as Record<string, unknown>;
    const eventsArr = parsed1['events'] as Array<Record<string, unknown>>;
    eventsArr[0]!['payload'] = { ok: false };
    fs.writeFileSync(exp.value.jsonReportPath, JSON.stringify(parsed1), 'utf8');
    expect(verifyAuditBundle(out1).ok).toBe(false);

    // 2. Tamper event seq gap
    const parsed2 = JSON.parse(rawJson) as Record<string, unknown>;
    (parsed2['events'] as Array<Record<string, unknown>>)[0]!['seq'] = 99;
    fs.writeFileSync(exp.value.jsonReportPath, JSON.stringify(parsed2), 'utf8');
    expect(verifyAuditBundle(out1).ok).toBe(false);

    // 3. Tamper eventChainHead
    const parsed3 = JSON.parse(rawJson) as Record<string, unknown>;
    parsed3['eventChainHead'] = { seq: 999, hash: '0'.repeat(64) };
    fs.writeFileSync(exp.value.jsonReportPath, JSON.stringify(parsed3), 'utf8');
    expect(verifyAuditBundle(out1).ok).toBe(false);

    // 4. Delete evidence file while restoring valid report JSON
    fs.writeFileSync(exp.value.jsonReportPath, rawJson, 'utf8');
    fs.rmSync(path.join(out1, 'evidence', `${artId}.txt`), { force: true });
    const missingEv = verifyAuditBundle(out1);
    expect(!missingEv.ok && missingEv.error.code === 'E_CHECKSUM_MISMATCH').toBe(true);

    // 5. Corrupted JSON in audit-report.json
    fs.writeFileSync(exp.value.jsonReportPath, '{corrupted-json', 'utf8');
    expect(verifyAuditBundle(out1).ok).toBe(false);

    // 6. Broken live SQLite event chain blocks exportAuditBundle!
    db!.db.exec('DROP TRIGGER trg_events_no_update;');
    db!.db.exec(`UPDATE events SET payload_json = '{"tampered":true}' WHERE seq = 1;`);
    const blockedExp = exportAuditBundle({
      db: db!,
      workflowRunId: run.id,
      outDir: path.join(tempBase, 'bundle-blocked'),
    });
    expect(!blockedExp.ok && blockedExp.error.code === 'E_HASH_CHAIN_BROKEN').toBe(true);
  });

  it('exercises orchestrator defaultPromptBuilder, non-git/dirty workspace guards, APPROVAL decisions, and cancelRun', async () => {
    const nonGitDir = path.join(tempBase, 'not-a-git-repo');
    fs.mkdirSync(nonGitDir, { recursive: true });

    const adapters = new AdapterRegistry();
    adapters.register(
      new MockAgentAdapter({
        allowMock: true,
        defaultScenario: {
          kind: 'write_files',
          files: [],
          stdoutLines: ['Default prompt scenario executed'],
          finalMessage: 'ok',
        },
      }),
    );

    const badRepoOrch = createOrchestrator({
      db: db!,
      repoRoot: nonGitDir,
      adapterRegistry: adapters,
      allowMock: true,
    });
    expect((await badRepoOrch.planWorkflow({ goal: 'Non-git check' })).ok).toBe(false);

    const missingPathOrch = createOrchestrator({
      db: db!,
      repoRoot: path.join(tempBase, 'does-not-exist-dir'),
      adapterRegistry: adapters,
      allowMock: true,
    });
    expect((await missingPathOrch.planWorkflow({ goal: 'Missing dir' })).ok).toBe(false);

    const { repoDir } = initSmallGitRepo(tempBase);
    const orch = createOrchestrator({
      db: db!,
      repoRoot: repoDir,
      adapterRegistry: adapters,
      allowMock: true,
      retryBackoffOverrideMs: 1,
      independentReviewer: async (req) =>
        ok({
          id: newId('art'),
          taskId: req.task.id,
          attemptId: req.attempt.id,
          authorAgentId: req.authorAgentId,
          reviewerAgentId: req.reviewerAgentId,
          independence: req.independence,
          verdict: 'APPROVE',
          summary: 'Custom independent reviewer callback approved',
          findings: [],
          criteriaChecks: req.task.spec.acceptanceCriteria.map((ac) => ({
            criterionId: ac.id,
            passed: true,
            rationale: 'Verified',
          })),
          createdAt: nowIso(),
        }),
    });

    const reg = orch.getProfileRegistry();
    expect(orch.getEventBus()).toBeDefined();
    expect(orch.getRouter()).toBeDefined();
    expect(orch.getVerifier()).toBeDefined();

    // Missing run / task guard checks + dirty workspace guard
    expect((await orch.executeWorkflowRun('wfr_missing')).ok).toBe(false);
    expect((await orch.resumeRun('wfr_missing')).ok).toBe(false);
    expect(
      (
        await orch.approveTask({
          taskId: 'task_missing',
          actor: { kind: 'HUMAN', userLabel: 'mgr', channel: 'cli' },
          decision: 'APPROVE',
        })
      ).ok,
    ).toBe(false);

    const dirtyFile = path.join(repoDir, 'untracked-dirty.tmp');
    fs.writeFileSync(dirtyFile, 'dirty', 'utf8');
    const dirtyRes = await orch.planWorkflow({ goal: 'Dirty check' });
    expect(!dirtyRes.ok && dirtyRes.error.code === 'E_WORKSPACE_DIRTY').toBe(true);
    fs.rmSync(dirtyFile, { force: true });

    // Empty goal planWorkflow & runWorkflow error branches + conditionalEdges in planWorkflow
    expect((await orch.planWorkflow({ goal: '   ' })).ok).toBe(false);
    expect((await orch.runWorkflow({ goal: '   ' })).ok).toBe(false);
    const condPlan = await orch.planWorkflow({
      goal: 'Conditional plan admission',
      explicitTasks: [
        TaskSpec.parse({
          key: 'c1',
          title: 'Cond Task 1',
          goal: 'Cond Goal 1',
          kind: 'ANALYSIS',
          category: 'CODE_ANALYSIS',
          dependsOn: [],
          ownership: { write: [], read: ['**'] },
          acceptanceCriteria: [
            { id: 'AC-1', type: 'FILE_EXISTS', description: 'ok', path: 'src/app.mjs' },
          ],
          verification: { commands: [fastNodeCmd()], regressionCommands: [] },
        }),
        TaskSpec.parse({
          key: 'c2',
          title: 'Cond Task 2',
          goal: 'Cond Goal 2',
          kind: 'ANALYSIS',
          category: 'CODE_ANALYSIS',
          dependsOn: [],
          ownership: { write: [], read: ['**'] },
          acceptanceCriteria: [
            { id: 'AC-1', type: 'FILE_EXISTS', description: 'ok', path: 'src/app.mjs' },
          ],
          verification: { commands: [fastNodeCmd()], regressionCommands: [] },
        }),
      ],
      conditionalEdges: [{ fromKey: 'c1', toKey: 'c2', condition: { on: 'UPSTREAM_COMPLETED' } }],
    });
    expect(condPlan.ok).toBe(true);
    if (condPlan.ok) {
      // Cancel via live AbortSignal listener (signal NOT pre-aborted on entry!)
      const liveAbort = new AbortController();
      setTimeout(() => liveAbort.abort(), 5);
      const liveCancel = await orch.executeWorkflowRun(condPlan.value.workflowRunId, {
        signal: liveAbort.signal,
        concurrencyCaps: { maxConcurrentTasks: 1 },
      });
      expect(liveCancel.ok).toBe(true);
    }

    // APPROVAL task on empty profile registry (exercises fallbackAgentId = newId('agent')) + DENY without note + REWORK without backoff override
    const orchEmptyReg = createOrchestrator({
      db: db!,
      repoRoot: repoDir,
      adapterRegistry: adapters,
      allowMock: false,
    });
    const emptyApprRun = await orchEmptyReg.runWorkflow({
      goal: 'Approval with empty registry and deny without note',
      explicitTasks: [
        TaskSpec.parse({
          key: 'gate-no-note',
          title: 'Gate no note',
          goal: 'Check deny without note',
          kind: 'APPROVAL',
          riskTier: 'HIGH',
          category: 'SECURITY_AUDIT',
          dependsOn: [],
          ownership: { write: [], read: ['**'] },
          acceptanceCriteria: [{ id: 'AC-1', type: 'REVIEWER_CHECK', description: 'check' }],
          verification: { commands: [], regressionCommands: [] },
        }),
      ],
    });
    if (!emptyApprRun.ok) throw new Error('emptyApprRun');
    const deniedNoNote = await orchEmptyReg.approveTask({
      taskId: emptyApprRun.value.tasks[0]!.id,
      actor: { kind: 'HUMAN', userLabel: 'sec', channel: 'cli' },
      decision: 'DENY',
    });
    expect(deniedNoNote.ok && deniedNoNote.value.state === 'FAILED').toBe(true);

    const reworkNoOverrideRun = await orchEmptyReg.runWorkflow({
      goal: 'Rework without retryBackoffOverrideMs',
      explicitTasks: [
        TaskSpec.parse({
          key: 'gate-rework-default-backoff',
          title: 'Gate rework default backoff',
          goal: 'Check rework without override',
          kind: 'APPROVAL',
          riskTier: 'HIGH',
          category: 'CODE_REVIEW',
          dependsOn: [],
          ownership: { write: [], read: ['**'] },
          acceptanceCriteria: [{ id: 'AC-1', type: 'REVIEWER_CHECK', description: 'check' }],
          verification: { commands: [], regressionCommands: [] },
        }),
      ],
    });
    if (!reworkNoOverrideRun.ok) throw new Error('reworkNoOverrideRun');
    const reworkedDefault = await orchEmptyReg.approveTask({
      taskId: reworkNoOverrideRun.value.tasks[0]!.id,
      actor: { kind: 'HUMAN', userLabel: 'sec', channel: 'cli' },
      decision: 'REWORK',
    });
    expect(reworkedDefault.ok && reworkedDefault.value.state === 'RETRYING').toBe(true);
    const mockAuthor = reg.upsertProfile({
      displayName: 'Mock Default Author',
      adapterId: 'mock',
      provider: 'prov-mock-a',
      roles: ['AUTHOR', 'ANALYST'],
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });
    reg.upsertProfile({
      displayName: 'Mock Default Reviewer',
      adapterId: 'mock',
      provider: 'prov-mock-b',
      roles: ['REVIEWER'],
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });

    // 1. Run using defaultBuildTaskPrompt (no custom promptBuilder!) on analysis-only mode
    const defPromptRun = await orch.runWorkflow({
      goal: 'Test default prompt builder and custom independentReviewer',
      mode: 'analysis-only',
      testCommands: [fastNodeCmd()],
    });
    expect(defPromptRun.ok && defPromptRun.value.mission.status === 'COMPLETED').toBe(true);

    // 2. approveTask('REWORK') on APPROVAL gate + illegal state guard
    const gatePlan = await orch.runWorkflow({
      goal: 'Rework approval test',
      explicitTasks: [
        TaskSpec.parse({
          key: 'gate-rework',
          title: 'Gate rework',
          goal: 'Check rework decision',
          kind: 'APPROVAL',
          riskTier: 'HIGH',
          category: 'CODE_REVIEW',
          dependsOn: [],
          ownership: { write: [], read: ['**'] },
          acceptanceCriteria: [{ id: 'AC-1', type: 'REVIEWER_CHECK', description: 'check' }],
          verification: { commands: [], regressionCommands: [] },
        }),
      ],
    });
    if (!gatePlan.ok) throw new Error('gatePlan');
    const gTask = gatePlan.value.tasks[0]!;
    const reworked = await orch.approveTask({
      taskId: gTask.id,
      actor: { kind: 'HUMAN', userLabel: 'mgr', channel: 'cli' },
      decision: 'REWORK',
      note: 'Re-check before signoff',
    });
    expect(reworked.ok && reworked.value.state === 'RETRYING').toBe(true);

    // Calling approveTask again now that state is RETRYING -> E_ILLEGAL_TRANSITION
    const notAwaiting = await orch.approveTask({
      taskId: gTask.id,
      actor: { kind: 'HUMAN', userLabel: 'mgr', channel: 'cli' },
      decision: 'APPROVE',
    });
    expect(!notAwaiting.ok && notAwaiting.error.code === 'E_ILLEGAL_TRANSITION').toBe(true);

    // 2b. approveTask('DENY') transitions AWAITING_APPROVAL -> FAILED (T38)
    const denyPlan = await orch.runWorkflow({
      goal: 'Deny approval test',
      explicitTasks: [
        TaskSpec.parse({
          key: 'gate-deny',
          title: 'Gate deny',
          goal: 'Check deny decision',
          kind: 'APPROVAL',
          riskTier: 'HIGH',
          category: 'SECURITY_AUDIT',
          dependsOn: [],
          ownership: { write: [], read: ['**'] },
          acceptanceCriteria: [{ id: 'AC-1', type: 'REVIEWER_CHECK', description: 'check' }],
          verification: { commands: [], regressionCommands: [] },
        }),
      ],
    });
    if (!denyPlan.ok) throw new Error('denyPlan');
    const deniedTask = await orch.approveTask({
      taskId: denyPlan.value.tasks[0]!.id,
      actor: { kind: 'HUMAN', userLabel: 'sec-lead', channel: 'cli' },
      decision: 'DENY',
      note: 'Security sign-off denied',
    });
    expect(deniedTask.ok && deniedTask.value.state === 'FAILED').toBe(true);

    // 3. cancelRun directly on a planned run
    const toCancel = await orch.planWorkflow({
      goal: 'Cancel entire run',
      mode: 'analysis-only',
      testCommands: [fastNodeCmd()],
    });
    if (!toCancel.ok) throw new Error('toCancel');
    const cancelledSummary = await orch.cancelRun(toCancel.value.workflowRunId, {
      kind: 'HUMAN',
      userLabel: 'user',
      channel: 'cli',
    });
    expect(cancelledSummary.ok && cancelledSummary.value.mission.status === 'CANCELLED').toBe(true);
    void mockAuthor;
  }, 120_000);

  it('exercises single-agent quota exhaustion block, non-retriable startSession denial, and unregistered adapter failure', async () => {
    const { repoDir } = initSmallGitRepo(tempBase);
    const adapters = new AdapterRegistry();
    adapters.register(
      new MockAgentAdapter({
        allowMock: true,
        defaultScenario: {
          kind: 'write_files',
          files: [],
          stdoutLines: ['Default prompt scenario executed'],
          finalMessage: 'ok',
        },
      }),
    );
    const orch = createOrchestrator({
      db: db!,
      repoRoot: repoDir,
      adapterRegistry: adapters,
      allowMock: true,
      retryBackoffOverrideMs: 1,
    });
    const reg = orch.getProfileRegistry();
    const mockAuthor = reg.upsertProfile({
      displayName: 'Mock Default Author',
      adapterId: 'mock',
      provider: 'prov-mock-a',
      roles: ['AUTHOR', 'ANALYST'],
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });
    reg.upsertProfile({
      displayName: 'Mock Default Reviewer',
      adapterId: 'mock',
      provider: 'prov-mock-b',
      roles: ['REVIEWER'],
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });

    // 4. Single-agent quota exhaustion with ZERO backup agents -> transitions RUNNING -> BLOCKED
    const quotaOnlyRun = await orch.runWorkflow({
      goal: 'Single provider quota exhausted with zero fallbacks',
      mode: 'analysis-only',
      testCommands: [fastNodeCmd()],
      maxAttempts: 2,
      promptBuilder: () =>
        `NEXAFORGE_MOCK_SCENARIO:${JSON.stringify({
          kind: 'quota_exhausted',
          retryAfterMs: 60_000,
          providerMessage: 'Sole provider out of quota',
        })}\nRun`,
    });
    expect(quotaOnlyRun.ok && quotaOnlyRun.value.mission.status === 'BLOCKED').toBe(true);

    // Clear cooldown and test non-retriable startSession failure (E_PERMISSION_DENIED) via a custom failing adapter!
    reg.clearQuotaCooldown(mockAuthor.profile.id);
    reg.setEnabled(mockAuthor.profile.id, false);

    const failingCodexStub: AgentAdapter = {
      id: 'codex',
      discover: async () =>
        ok({
          installed: true,
          executablePath: 'codex',
          toolVersion: '0.166.0',
          authState: 'AUTHENTICATED',
        }),
      validateConfig: () =>
        ok({ adapterId: 'codex', normalizedSettings: {}, warnings: [] }),
      startSession: async () => ({
        ok: false,
        error: createNexaError('E_PERMISSION_DENIED', 'Session denied by policy', {
          retriable: false,
        }),
      }),
      executeTask: async () => Unsupported('nonInteractiveExecution'),
      async *streamOutput() {
        // empty
      },
      cancelExecution: async () =>
        ok({ terminated: true, killedPids: [], method: 'NONE' }),
      collectArtifacts: async () => ({
        ok: false,
        error: createNexaError('E_INTERNAL', 'No extra artifacts'),
      }),
      reportCapabilities: async () => {
        throw new Error('unused');
      },
      getUsage: async () => Unsupported('usageReporting'),
      getHealthStatus: async () => ({
        status: 'HEALTHY',
        reasons: [],
        quota: { state: 'OK', resetsAt: null },
        checkedAt: nowIso(),
      }),
    };
    adapters.register(failingCodexStub);
    reg.upsertProfile({
      displayName: 'Denied Session Profile',
      adapterId: 'codex',
      provider: 'openai-stub',
      roles: ['AUTHOR', 'ANALYST'],
      enabled: true,
      installed: true,
      healthy: true,
    });

    const deniedSessionRun = await orch.runWorkflow({
      goal: 'Non-retriable startSession denial',
      mode: 'analysis-only',
      testCommands: [fastNodeCmd()],
    });
    expect(deniedSessionRun.ok && deniedSessionRun.value.mission.status === 'FAILED').toBe(true);

    // 5. Unregistered adapter ('gemini' profile enabled, but 'gemini' adapter not registered in AdapterRegistry) -> ASSIGNED failure path!
    adapters.unregister('codex');
    for (const p of reg.listProfiles({ includeMock: true })) {
      reg.setEnabled(p.profile.id, false);
    }
    reg.upsertProfile({
      displayName: 'Unregistered Gemini Profile',
      adapterId: 'gemini',
      provider: 'google-unreg',
      roles: ['AUTHOR', 'ANALYST'],
      enabled: true,
      installed: true,
      healthy: true,
    });
    const unregRun = await orch.runWorkflow({
      goal: 'Unregistered adapter in registry',
      mode: 'analysis-only',
      testCommands: [fastNodeCmd()],
      maxAttempts: 1,
    });
    expect(unregRun.ok && unregRun.value.mission.status === 'FAILED').toBe(true);
  }, 120_000);

  it('exercises pre-aborted AbortSignal, E_TIMEOUT PROCESS_RECOVERY handoff with defaultPromptBuilder, and verifier infra error block', async () => {
    const { repoDir } = initSmallGitRepo(tempBase);
    const adapters = new AdapterRegistry();
    const orchBase = createOrchestrator({
      db: db!,
      repoRoot: repoDir,
      adapterRegistry: adapters,
      retryBackoffOverrideMs: 1,
    });
    const reg = orchBase.getProfileRegistry();
    reg.upsertProfile({
      displayName: 'Disabled Alt Reviewer Fallback',
      adapterId: 'codex',
      provider: 'openai-alt',
      roles: ['AUTHOR'],
      enabled: false,
      installed: true,
      healthy: true,
    });

    // 6. E_TIMEOUT from executeTask + pre-aborted AbortSignal + verifier infrastructure error (VERIFICATION_ERROR -> BLOCKED) + defaultPromptBuilder with handoff!
    let flipTimeoutToOk = false;
    const timeoutThenOkStub: AgentAdapter = {
      id: 'opencode',
      discover: async () =>
        ok({
          installed: true,
          executablePath: 'opencode',
          toolVersion: '1.0.0',
          authState: 'AUTHENTICATED',
        }),
      validateConfig: () =>
        ok({ adapterId: 'opencode', normalizedSettings: {}, warnings: [] }),
      startSession: async (req) =>
        ok({
          sessionId: newId('sess'),
          adapterId: 'opencode',
          nativeSessionId: null,
          startedAt: nowIso(),
        }),
      executeTask: async (sess) => {
        if (!flipTimeoutToOk) {
          flipTimeoutToOk = true;
          return {
            ok: false,
            error: createNexaError('E_TIMEOUT', 'Adapter timed out', { retriable: true }),
          };
        }
        return ok({
          executionId: 'exec_ok',
          sessionId: sess.sessionId,
          pid: null,
          pidStartedAt: null,
        });
      },
      async *streamOutput() {
        // empty stdout exercises stdoutCombined === '' branch
      },
      cancelExecution: async () =>
        ok({ terminated: true, killedPids: [], method: 'NONE' }),
      collectArtifacts: async () => ({
        ok: false,
        error: createNexaError('E_INTERNAL', 'No extra artifacts'),
      }),
      reportCapabilities: async () => {
        throw new Error('unused');
      },
      getUsage: async () => Unsupported('usageReporting'),
      getHealthStatus: async () => ({
        status: 'HEALTHY',
        reasons: [],
        quota: { state: 'OK', resetsAt: null },
        checkedAt: nowIso(),
      }),
    };
    adapters.register(timeoutThenOkStub);
    reg.upsertProfile({
      displayName: 'OpenCode Stub',
      adapterId: 'opencode',
      provider: 'opencode-prov',
      roles: ['AUTHOR', 'ANALYST'],
      enabled: true,
      installed: true,
      healthy: true,
    });

    const orchStrictBins = createOrchestrator({
      db: db!,
      repoRoot: repoDir,
      adapterRegistry: adapters,
      profileRegistry: reg,
      retryBackoffOverrideMs: 1,
      allowedTestBinaries: ['node', 'node.exe'],
      allowUnlistedTestBinary: false,
      independentReviewer: async (req) =>
        ok({
          id: newId('art'),
          taskId: req.task.id,
          attemptId: req.attempt.id,
          authorAgentId: req.authorAgentId,
          reviewerAgentId: req.reviewerAgentId,
          independence: req.independence,
          verdict: 'APPROVE',
          summary: 'Approved after timeout retry with handoff',
          findings: [],
          criteriaChecks: req.task.spec.acceptanceCriteria.map((ac) => ({
            criterionId: ac.id,
            passed: true,
            rationale: 'Verified',
          })),
          createdAt: nowIso(),
        }),
    });

    // Pre-aborted signal test
    const prePlanned = await orchStrictBins.planWorkflow({
      goal: 'Pre-aborted signal run',
      mode: 'analysis-only',
      testCommands: [fastNodeCmd()],
    });
    if (!prePlanned.ok) throw new Error('prePlanned');
    const preAbort = new AbortController();
    preAbort.abort();
    const abortedSummary = await orchStrictBins.executeWorkflowRun(
      prePlanned.value.workflowRunId,
      { signal: preAbort.signal },
    );
    expect(abortedSummary.ok && abortedSummary.value.mission.status === 'CANCELLED').toBe(true);

    // Attempt 1 hits E_TIMEOUT -> creates PROCESS_RECOVERY handoff -> Attempt 2 uses defaultBuildTaskPrompt(handoff !== null) and hits no-reviewer fallback!
    const timeoutRetryRun = await orchStrictBins.runWorkflow({
      goal: 'Timeout then defaultPromptBuilder with handoff',
      mode: 'analysis-only',
      testCommands: [fastNodeCmd()],
      maxAttempts: 2,
    });
    expect(timeoutRetryRun.ok).toBe(true);
    if (timeoutRetryRun.ok) {
      expect(timeoutRetryRun.value.tasks[0]!.attempt).toBe(2);
      expect(timeoutRetryRun.value.mission.status).toBe('COMPLETED');
    }

    // Verifier infrastructure error -> VERIFYING -> BLOCKED (VERIFICATION_ERROR)
    const { ForgeVerifier } = await import('@nexaforge/verifier');
    const errVerifier = {
      verifyTask: async () => ({
        ok: false as const,
        error: createNexaError('E_INTERNAL', 'Simulated test runner infra error'),
      }),
    } as unknown as InstanceType<typeof ForgeVerifier>;

    const orchVerErr = createOrchestrator({
      db: db!,
      repoRoot: repoDir,
      adapterRegistry: adapters,
      profileRegistry: reg,
      verifier: errVerifier,
    });
    const verBlocked = await orchVerErr.runWorkflow({
      goal: 'Verifier error blocks task cleanly',
      mode: 'analysis-only',
      testCommands: [fastNodeCmd()],
    });
    expect(verBlocked.ok && verBlocked.value.mission.status === 'BLOCKED').toBe(true);
  }, 120_000);

  it('exercises single-profile null reviewer rework exhaustion and HIGH-risk pending worktree rework', async () => {
    const { repoDir } = initSmallGitRepo(tempBase);
    const adapters = new AdapterRegistry();
    const okOpenCodeStub: AgentAdapter = {
      id: 'opencode',
      discover: async () =>
        ok({
          installed: true,
          executablePath: 'opencode',
          toolVersion: '1.0.0',
          authState: 'AUTHENTICATED',
        }),
      validateConfig: () =>
        ok({ adapterId: 'opencode', normalizedSettings: {}, warnings: [] }),
      startSession: async () =>
        ok({
          sessionId: newId('sess'),
          adapterId: 'opencode',
          nativeSessionId: null,
          startedAt: nowIso(),
        }),
      executeTask: async (sess) =>
        ok({
          executionId: 'exec_ok',
          sessionId: sess.sessionId,
          pid: null,
          pidStartedAt: null,
        }),
      async *streamOutput() {
        // empty stdout exercises stdoutCombined === ''
      },
      cancelExecution: async () =>
        ok({ terminated: true, killedPids: [], method: 'NONE' }),
      collectArtifacts: async () => ({
        ok: false,
        error: createNexaError('E_INTERNAL', 'No extra artifacts'),
      }),
      reportCapabilities: async () => {
        throw new Error('unused');
      },
      getUsage: async () => Unsupported('usageReporting'),
      getHealthStatus: async () => ({
        status: 'HEALTHY',
        reasons: [],
        quota: { state: 'OK', resetsAt: null },
        checkedAt: nowIso(),
      }),
    };
    adapters.register(okOpenCodeStub);

    const { ForgeVerifier } = await import('@nexaforge/verifier');
    // 7. Single-profile registry (reviewerProfile === null) + REWORK with null failureErrorCode & null reworkInstructions -> retries once with GATE_FAIL handoff then hits ATTEMPTS_EXHAUSTED!
    const reworkNullVerifier = {
      verifyTask: async (vIn: { readonly task: { readonly id: string }; readonly attempt: { readonly id: string } }) =>
        ok({
          report: {
            id: newId('ver'),
            taskId: vIn.task.id as ReturnType<typeof newId<'task'>>,
            attemptId: vIn.attempt.id as ReturnType<typeof newId<'att'>>,
            gates: [
              {
                gate: 'G3_TEST_EXECUTION' as const,
                outcome: 'FAIL' as const,
                summary: 'Simulated gate fail',
                evidenceArtifactIds: [],
                metrics: {},
                evaluatedAt: nowIso(),
              },
            ],
            finalDecision: 'REWORK' as const,
            verificationLevel: 'PROCESS_EXITED_OK' as const,
            requiredLevel: 'INDEPENDENTLY_VERIFIED' as const,
            reworkInstructions: null,
            reportSha256: 'c'.repeat(64),
            decidedAt: nowIso(),
          },
          finalDecision: 'REWORK' as const,
          verificationLevel: 'PROCESS_EXITED_OK' as const,
          requiredLevel: 'INDEPENDENTLY_VERIFIED' as const,
          requiresHumanApproval: false,
          nonRetriableFailure: false,
          failureErrorCode: null,
          recommendedNextState: 'RETRYING' as const,
          diffEvidence: null,
          testTamperReport: null,
          reviewReport: null,
          persistedArtifacts: [],
        }),
    } as unknown as InstanceType<typeof ForgeVerifier>;

    const orchSingleProfileRework = createOrchestrator({
      db: db!,
      repoRoot: repoDir,
      adapterRegistry: adapters,
      retryBackoffOverrideMs: 1,
      verifier: reworkNullVerifier,
    });
    orchSingleProfileRework.getProfileRegistry().upsertProfile({
      displayName: 'Solo OpenCode Author',
      adapterId: 'opencode',
      provider: 'solo-prov',
      roles: ['AUTHOR', 'ANALYST'],
      enabled: true,
      installed: true,
      healthy: true,
    });
    const exhaustedRework = await orchSingleProfileRework.runWorkflow({
      goal: 'Rework with null instructions and null reviewer until attempts exhausted',
      mode: 'analysis-only',
      testCommands: [fastNodeCmd()],
      maxAttempts: 2,
    });
    expect(exhaustedRework.ok).toBe(true);
    if (exhaustedRework.ok) {
      expect({
        attempt: exhaustedRework.value.tasks[0]!.attempt,
        status: exhaustedRework.value.mission.status,
      }).toEqual({ attempt: 2, status: 'FAILED' });
    }

    // 8. HIGH-risk task reaching AWAITING_APPROVAL with pendingWt, then approveTask('REWORK') discards pendingWt cleanly!
    const acceptHighRiskVerifier = {
      verifyTask: async (vIn: { readonly task: { readonly id: string }; readonly attempt: { readonly id: string } }) =>
        ok({
          report: {
            id: newId('ver'),
            taskId: vIn.task.id as ReturnType<typeof newId<'task'>>,
            attemptId: vIn.attempt.id as ReturnType<typeof newId<'att'>>,
            gates: [],
            finalDecision: 'ACCEPT' as const,
            verificationLevel: 'INDEPENDENTLY_VERIFIED' as const,
            requiredLevel: 'HUMAN_APPROVED' as const,
            reworkInstructions: null,
            reportSha256: 'd'.repeat(64),
            decidedAt: nowIso(),
          },
          finalDecision: 'ACCEPT' as const,
          verificationLevel: 'INDEPENDENTLY_VERIFIED' as const,
          requiredLevel: 'HUMAN_APPROVED' as const,
          requiresHumanApproval: true,
          nonRetriableFailure: false,
          failureErrorCode: null,
          recommendedNextState: 'AWAITING_APPROVAL' as const,
          diffEvidence: null,
          testTamperReport: null,
          reviewReport: null,
          persistedArtifacts: [],
        }),
    } as unknown as InstanceType<typeof ForgeVerifier>;

    const orchHighRework = createOrchestrator({
      db: db!,
      repoRoot: repoDir,
      adapterRegistry: adapters,
      retryBackoffOverrideMs: 1,
      verifier: acceptHighRiskVerifier,
    });
    orchHighRework.getProfileRegistry().upsertProfile({
      displayName: 'Solo HighRisk Author',
      adapterId: 'opencode',
      provider: 'solo-high-prov',
      roles: ['AUTHOR', 'ANALYST'],
      enabled: true,
      installed: true,
      healthy: true,
    });
    const highAwaitRun = await orchHighRework.runWorkflow({
      goal: 'High risk awaiting signoff then human requests rework',
      mode: 'analysis-only',
      riskTier: 'HIGH',
      testCommands: [fastNodeCmd()],
    });
    if (!highAwaitRun.ok) throw new Error('highAwaitRun');
    expect(highAwaitRun.value.mission.status).toBe('AWAITING_APPROVAL');
    const highReworked = await orchHighRework.approveTask({
      taskId: highAwaitRun.value.tasks[0]!.id,
      actor: { kind: 'HUMAN', userLabel: 'lead', channel: 'cli' },
      decision: 'REWORK',
      note: 'Add one more check',
    });
    expect(highReworked.ok && highReworked.value.state === 'RETRYING').toBe(true);
  }, 120_000);
});
