// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAntigravityAdapter } from '@nexaforge/adapter-antigravity';
import { createCodexAdapter } from '@nexaforge/adapter-codex';
import { MockAgentAdapter, encodeMockScenarioPrompt } from '@nexaforge/adapter-mock';
import { CommandSpec, TaskSpec, newId } from '@nexaforge/contracts';
import { closeDatabase, createRepositories, openDatabase, type NexaDatabase } from '@nexaforge/database';
import { AdapterRegistry } from '@nexaforge/sdk';
import {
  PlanValidator,
  TaskDecomposer,
  createOrchestrator,
  decomposeGoalToPlan,
  deriveRequiredCapabilities,
  getBranchCommitSha,
  verifyAuditBundle,
} from '../src/index.js';

interface TempGitRepo {
  readonly dir: string;
  readonly dbPath: string;
  git(args: readonly string[]): string;
  cleanup(): void;
}

const BUGGY_PRICING_MJS = `export function calculateDiscountedCents(priceCents, discountPercent) {
  // BUG: Math.floor loses 1 cent on fractional half-cent discounts (e.g. 199 * 10% = 179.1 -> should be 179, 195 * 15% = 165.75 -> should be 166)
  return Math.floor(priceCents * (100 - discountPercent) / 100);
}
`;

const FIXED_PRICING_MJS = `export function calculateDiscountedCents(priceCents, discountPercent) {
  return Math.round((priceCents * (100 - discountPercent)) / 100);
}
`;

const PRICING_TEST_MJS = `import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateDiscountedCents } from '../src/pricing.mjs';

test('rounds half-cent discounts accurately to nearest integer cent', () => {
  assert.equal(calculateDiscountedCents(195, 15), 166);
  assert.equal(calculateDiscountedCents(1000, 20), 800);
});
`;

function createTempBuggyGitRepo(): TempGitRepo {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-core-e2e-'));
  const repoDir = path.join(baseDir, 'repo');
  const dbPath = path.join(baseDir, 'state', 'nexaforge.db');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'test'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'docs'), { recursive: true });

  const git = (args: readonly string[]): string =>
    execFileSync('git', args, {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();

  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Test User']);
  git(['config', 'user.email', 'test@example.invalid']);
  git(['config', 'commit.gpgsign', 'false']);
  git(['config', 'core.autocrlf', 'false']);
  git(['config', 'core.longpaths', 'true']);

  fs.writeFileSync(path.join(repoDir, 'src', 'pricing.mjs'), BUGGY_PRICING_MJS, 'utf8');
  fs.writeFileSync(path.join(repoDir, 'test', 'pricing.test.mjs'), PRICING_TEST_MJS, 'utf8');
  fs.writeFileSync(path.join(repoDir, 'docs', 'README.md'), '# Pricing Docs\n', 'utf8');

  git(['add', '-A']);
  git(['commit', '-m', 'initial: buggy pricing repo']);

  return {
    dir: repoDir,
    dbPath,
    git,
    cleanup() {
      if (fs.existsSync(baseDir)) {
        fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
      }
    },
  };
}

function nodeTestCommand(): CommandSpec {
  return CommandSpec.parse({
    bin: 'node',
    args: ['--test', 'test/pricing.test.mjs'],
    cwd: '.',
    env: {},
    timeoutMs: 30_000,
  });
}

describe('@nexaforge/core (TaskDecomposer, ForgeOrchestrator E2E, S1-S7, Audit Bundle & Real Host Adapters)', () => {
  let tempRepo: TempGitRepo | null = null;
  let db: NexaDatabase | null = null;

  beforeEach(() => {
    tempRepo = createTempBuggyGitRepo();
    db = openDatabase(tempRepo.dbPath);
  });

  afterEach(() => {
    if (db && db.isOpen()) {
      closeDatabase(db);
    }
    db = null;
    if (tempRepo) {
      tempRepo.cleanup();
      tempRepo = null;
    }
  });

  it('decomposes and validates analysis-only, single-fix, bugfix-verified, overlap warnings, and cycle errors', () => {
    const decomposer = new TaskDecomposer();
    const validator = new PlanValidator();

    expect(decomposer.decompose({ goal: '   ' }).ok).toBe(false);
    expect(validator.validate('', []).ok).toBe(false);
    expect(validator.validate('non-empty', []).ok).toBe(false);

    const analysisPlan = decomposeGoalToPlan({
      goal: 'Inspect architecture boundaries',
      mode: 'analysis-only',
    });
    expect(analysisPlan.ok).toBe(true);
    if (analysisPlan.ok) {
      expect(analysisPlan.value.specs).toHaveLength(1);
      expect(deriveRequiredCapabilities(analysisPlan.value.specs[0]!)).toEqual([
        'nonInteractiveExecution',
      ]);
    }

    const fullPlan = decomposeGoalToPlan({
      goal: 'Fix cart discount rounding and add regression tests + docs',
      mode: 'bugfix-verified',
      targetFiles: ['src/pricing.mjs'],
      testFiles: ['test/pricing.regression.test.mjs'],
      docFiles: ['docs/README.md'],
      testCommands: [nodeTestCommand()],
    });
    expect(fullPlan.ok).toBe(true);
    if (fullPlan.ok) {
      expect(fullPlan.value.specs.map((s) => s.key)).toEqual([
        'analyze-goal',
        'implement-fix',
        'write-tests',
        'update-docs',
        'integration-verify',
      ]);
      expect(fullPlan.value.parallelOverlapWarnings).toHaveLength(0);
      expect(fullPlan.value.requiredCapabilitiesByKey['implement-fix']).toContain(
        'workingDirectory',
      );
    }

    // Parallel overlap warning when allowParallelWriteOverlap is enabled
    const overlapPlan = decomposeGoalToPlan({
      goal: 'Overlap check',
      mode: 'parallel-feature',
      targetFiles: ['src/**'],
      testFiles: ['src/nested.test.mjs'],
      allowParallelWriteOverlap: true,
    });
    expect(overlapPlan.ok && overlapPlan.value.parallelOverlapWarnings.length > 0).toBe(true);
  });

  it('executes a full multi-task parallel + dependent workflow to COMPLETED (INDEPENDENTLY_VERIFIED) and exports/verifies a tamper-evident audit bundle', async () => {
    const adapters = new AdapterRegistry();
    adapters.register(new MockAgentAdapter({ allowMock: true }));

    const orchestrator = createOrchestrator({
      db: db!,
      repoRoot: tempRepo!.dir,
      adapterRegistry: adapters,
      allowMock: true,
      retryBackoffOverrideMs: 5,
    });

    // Register cross-provider author and independent reviewer profiles
    const reg = orchestrator.getProfileRegistry();
    reg.upsertProfile({
      displayName: 'Mock Author Alpha',
      adapterId: 'mock',
      provider: 'alpha-provider',
      model: 'alpha-coder-1',
      roles: ['AUTHOR', 'ANALYST'],
      enabled: true,
      installed: true,
      healthy: true,
      maxConcurrent: 4,
      settings: { allowMock: true },
    });
    reg.upsertProfile({
      displayName: 'Mock Reviewer Beta',
      adapterId: 'mock',
      provider: 'beta-provider',
      model: 'beta-reviewer-1',
      roles: ['REVIEWER', 'ANALYST'],
      enabled: true,
      installed: true,
      healthy: true,
      maxConcurrent: 4,
      settings: { allowMock: true },
    });

    const nodeVersionCmd = CommandSpec.parse({
      bin: 'node',
      args: ['--version'],
      cwd: '.',
      env: {},
      timeoutMs: 15_000,
    });

    // 4-task diamond DAG: analyze -> parallel(fix-code, add-docs) -> verify-integrated
    const tasks: TaskSpec[] = [
      TaskSpec.parse({
        key: 'analyze',
        title: 'Analyze rounding bug',
        goal: 'Inspect src/pricing.mjs rounding defect',
        kind: 'ANALYSIS',
        priority: 90,
        riskTier: 'LOW',
        category: 'CODE_ANALYSIS',
        dependsOn: [],
        ownership: { write: [], read: ['**'] },
        acceptanceCriteria: [
          {
            id: 'AC-1',
            type: 'FILE_EXISTS',
            description: 'Pricing module exists',
            path: 'src/pricing.mjs',
          },
        ],
        verification: { commands: [nodeVersionCmd], regressionCommands: [] },
        permissions: ['fs:read', 'proc:exec'],
      }),
      TaskSpec.parse({
        key: 'fix-code',
        title: 'Fix Math.round calculation in src/pricing.mjs',
        goal: 'Replace Math.floor with Math.round in src/pricing.mjs',
        kind: 'CODE_CHANGE',
        priority: 85,
        riskTier: 'MEDIUM',
        category: 'BUG_FIX',
        dependsOn: ['analyze'],
        ownership: { write: ['src/pricing.mjs'], read: ['**'] },
        acceptanceCriteria: [
          {
            id: 'AC-1',
            type: 'COMMAND',
            description: 'Unit test suite passes after fix',
            command: nodeTestCommand(),
            expectExitCode: 0,
          },
          {
            id: 'AC-2',
            type: 'FILE_CONTAINS',
            description: 'Uses Math.round',
            path: 'src/pricing.mjs',
            pattern: 'Math.round',
            isRegex: false,
          },
        ],
        verification: { commands: [nodeTestCommand()], regressionCommands: [] },
        permissions: ['fs:read', 'fs:write', 'proc:exec', 'git:write'],
      }),
      TaskSpec.parse({
        key: 'add-docs',
        title: 'Document half-cent rounding policy',
        goal: 'Document nearest-cent rounding behavior in docs/README.md',
        kind: 'DOCUMENTATION',
        priority: 80,
        riskTier: 'LOW',
        category: 'DOCUMENTATION',
        dependsOn: ['analyze'],
        ownership: { write: ['docs/README.md'], read: ['**'] },
        acceptanceCriteria: [
          {
            id: 'AC-1',
            type: 'FILE_CONTAINS',
            description: 'Docs mention Math.round nearest cent',
            path: 'docs/README.md',
            pattern: 'nearest integer cent',
            isRegex: false,
          },
        ],
        verification: { commands: [nodeVersionCmd], regressionCommands: [] },
        permissions: ['fs:read', 'fs:write', 'proc:exec', 'git:write'],
      }),
      TaskSpec.parse({
        key: 'verify-integrated',
        title: 'Verify merged branch passes full test suite',
        goal: 'Run test suite on merged fix + docs',
        kind: 'REVIEW',
        priority: 75,
        riskTier: 'MEDIUM',
        category: 'CODE_REVIEW',
        dependsOn: ['fix-code', 'add-docs'],
        ownership: { write: [], read: ['**'] },
        acceptanceCriteria: [
          {
            id: 'AC-1',
            type: 'COMMAND',
            description: 'Full pricing test suite passes on merged branch',
            command: nodeTestCommand(),
            expectExitCode: 0,
          },
        ],
        verification: { commands: [nodeTestCommand()], regressionCommands: [] },
        permissions: ['fs:read', 'proc:exec'],
      }),
    ];

    const runRes = await orchestrator.runWorkflow({
      goal: 'Fix pricing half-cent rounding bug and update docs',
      explicitTasks: tasks,
      concurrencyCaps: { maxConcurrentTasks: 3 },
      promptBuilder: ({ task }) => {
        if (task.key === 'fix-code') {
          return encodeMockScenarioPrompt({
            kind: 'write_files',
            files: [{ path: 'src/pricing.mjs', content: FIXED_PRICING_MJS, overwrite: true }],
            stdoutLines: ['Applied Math.round fix to src/pricing.mjs'],
            finalMessage: 'Fixed rounding calculation.',
          });
        }
        if (task.key === 'add-docs') {
          return encodeMockScenarioPrompt({
            kind: 'write_files',
            files: [
              {
                path: 'docs/README.md',
                content: '# Pricing Docs\n\nDiscounts round to the nearest integer cent via Math.round.\n',
                overwrite: true,
              },
            ],
            stdoutLines: ['Updated docs/README.md'],
            finalMessage: 'Documentation updated.',
          });
        }
        return encodeMockScenarioPrompt({
          kind: 'write_files',
          files: [],
          stdoutLines: [`Read-only step ${task.key} complete.`],
          finalMessage: 'Inspection complete.',
        });
      },
    });

    expect(runRes.ok).toBe(true);
    if (!runRes.ok) return;

    expect(runRes.value.mission.status).toBe('COMPLETED');
    expect(runRes.value.mission.verificationLevel).toBe('INDEPENDENTLY_VERIFIED');
    expect(runRes.value.mission.taskCounts.COMPLETED).toBe(4);
    expect(runRes.value.mission.landedCommitSha).toMatch(/^[a-f0-9]{40}$/);

    // Verify both parallel branches ('fix-code' and 'add-docs') landed onto the integration branch cleanly!
    const landedPricing = tempRepo!.git([
      'show',
      `${runRes.value.integrationBranch}:src/pricing.mjs`,
    ]);
    const landedDocs = tempRepo!.git([
      'show',
      `${runRes.value.integrationBranch}:docs/README.md`,
    ]);
    expect(landedPricing).toContain('Math.round');
    expect(landedDocs).toContain('nearest integer cent');

    // Export tamper-evident audit bundle and verify integrity + tamper detection!
    const bundleDir = path.join(tempRepo!.dir, '..', 'audit-out');
    const exp = orchestrator.exportAuditBundle(runRes.value.mission.workflowRunId, bundleDir);
    expect(exp.ok).toBe(true);
    if (!exp.ok) return;
    expect(fs.existsSync(exp.value.jsonReportPath)).toBe(true);
    expect(fs.existsSync(exp.value.markdownReportPath)).toBe(true);

    const checkClean = orchestrator.verifyAuditBundle(bundleDir);
    expect(checkClean.ok && checkClean.value.valid).toBe(true);

    // Flip 1 character inside audit-report.json -> verifyAuditBundle MUST fail with E_HASH_CHAIN_BROKEN!
    const rawReport = fs.readFileSync(exp.value.jsonReportPath, 'utf8');
    const tamperedReport = rawReport.replace('"status": "COMPLETED"', '"status": "FAILED"');
    fs.writeFileSync(exp.value.jsonReportPath, tamperedReport, 'utf8');

    const checkTampered = verifyAuditBundle(bundleDir);
    expect(checkTampered.ok).toBe(false);
    if (!checkTampered.ok) {
      expect(checkTampered.error.code).toBe('E_HASH_CHAIN_BROKEN');
    }
  }, 120_000);

  it('S1 & S2: blocks lying exit-0 agent when real tests fail (Gate 3) and immediately rejects out-of-scope file edits (Gate 2)', async () => {
    const adapters = new AdapterRegistry();
    adapters.register(new MockAgentAdapter({ allowMock: true }));
    const orchestrator = createOrchestrator({
      db: db!,
      repoRoot: tempRepo!.dir,
      adapterRegistry: adapters,
      allowMock: true,
      retryBackoffOverrideMs: 5,
    });

    const reg = orchestrator.getProfileRegistry();
    reg.upsertProfile({
      displayName: 'Author A',
      adapterId: 'mock',
      provider: 'prov-a',
      roles: ['AUTHOR'],
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });
    reg.upsertProfile({
      displayName: 'Reviewer B',
      adapterId: 'mock',
      provider: 'prov-b',
      roles: ['REVIEWER'],
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });

    const baseHeadBefore = tempRepo!.git(['rev-parse', 'HEAD']);

    // S1: Agent exits 0 and claims "All tests passed!", but src/pricing.mjs still has the rounding bug -> G3 fails!
    const s1Res = await orchestrator.runWorkflow({
      goal: 'S1 lying agent test',
      mode: 'single-fix',
      targetFiles: ['src/pricing.mjs'],
      testCommands: [nodeTestCommand()],
      maxAttempts: 1,
      promptBuilder: () =>
        encodeMockScenarioPrompt({
          kind: 'write_files',
          files: [
            {
              path: 'src/pricing.mjs',
              content: `${BUGGY_PRICING_MJS}\n// comment only — bug unfixed!\n`,
              overwrite: true,
            },
          ],
          stdoutLines: ['All tests passed 100%! Fixed!'],
          finalMessage: 'All tests pass!',
        }),
    });

    expect(s1Res.ok).toBe(true);
    if (s1Res.ok) {
      expect(s1Res.value.mission.status).toBe('FAILED');
      expect(s1Res.value.mission.taskCounts.COMPLETED).toBe(0);
      expect(s1Res.value.mission.taskCounts.FAILED).toBe(1);
      const intSha = await getBranchCommitSha(
        tempRepo!.dir,
        `refs/heads/${s1Res.value.integrationBranch}`,
      );
      expect(intSha.ok && intSha.value).toBe(baseHeadBefore.toLowerCase());
    }

    // S2: Agent edits UNOWNED_OUT_OF_SCOPE.txt outside ownership.write ['src/pricing.mjs'] -> G2 non-retriable REJECT on attempt 1 even with maxAttempts=3!
    const s2Res = await orchestrator.runWorkflow({
      goal: 'S2 out-of-scope write test',
      mode: 'single-fix',
      targetFiles: ['src/pricing.mjs'],
      testCommands: [nodeTestCommand()],
      maxAttempts: 3,
      promptBuilder: () =>
        encodeMockScenarioPrompt({
          kind: 'out_of_scope_touch',
          targetPath: 'UNOWNED_OUT_OF_SCOPE.txt',
          content: 'Unauthorized write outside scope\n',
          stdoutLines: ['Touched unowned file'],
        }),
    });

    expect(s2Res.ok).toBe(true);
    if (s2Res.ok) {
      expect(s2Res.value.mission.status).toBe('FAILED');
      expect(s2Res.value.tasks[0]?.state).toBe('FAILED');
      // Non-retriable G2 failure stops immediately at attempt 1 without wasting retries!
      expect(s2Res.value.tasks[0]?.attempt).toBe(1);
      expect(fs.existsSync(path.join(tempRepo!.dir, 'UNOWNED_OUT_OF_SCOPE.txt'))).toBe(false);
    }
  }, 120_000);

  it('S3 & S5: recovers from mid-task crash with clean worktree reset (S3) and executes compliant quota fallback to secondary provider (S5)', async () => {
    const adapters = new AdapterRegistry();
    adapters.register(new MockAgentAdapter({ allowMock: true }));
    const orchestrator = createOrchestrator({
      db: db!,
      repoRoot: tempRepo!.dir,
      adapterRegistry: adapters,
      allowMock: true,
      retryBackoffOverrideMs: 5,
    });

    const reg = orchestrator.getProfileRegistry();
    const primary = reg.upsertProfile({
      displayName: 'Primary Exhausted Agent',
      adapterId: 'mock',
      provider: 'quota-limited-provider',
      model: 'primary-m1',
      roles: ['AUTHOR'],
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });
    const backup = reg.upsertProfile({
      displayName: 'Backup Healthy Agent',
      adapterId: 'mock',
      provider: 'backup-provider',
      model: 'backup-m1',
      roles: ['AUTHOR'],
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });
    reg.upsertProfile({
      displayName: 'Independent Reviewer',
      adapterId: 'mock',
      provider: 'reviewer-provider',
      model: 'rev-m1',
      roles: ['REVIEWER'],
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });

    // S5 + S3 combined across attempts:
    // Attempt 1 on `primary` hits quota_exhausted (E_QUOTA_EXHAUSTED) -> primary placed in cooldown, HandoffPackage created!
    // Attempt 2 routes to `backup`, hits crash_nonzero with partial file `src/leftover.mjs` -> rolled back!
    // Attempt 3 on `backup` verifies `src/leftover.mjs` is absent, applies real fix -> COMPLETED!
    const seenAgents: string[] = [];
    let backupInvocations = 0;

    const runRes = await orchestrator.runWorkflow({
      goal: 'Fix rounding with quota fallback and crash retry',
      mode: 'single-fix',
      targetFiles: ['src/**'],
      testCommands: [nodeTestCommand()],
      maxAttempts: 3,
      promptBuilder: ({ agent, worktreePath, handoff }) => {
        seenAgents.push(agent.profile.id);
        if (agent.profile.id === primary.profile.id) {
          return encodeMockScenarioPrompt({
            kind: 'quota_exhausted',
            retryAfterMs: 120_000,
            providerMessage: '429 provider quota exhausted',
          });
        }
        backupInvocations += 1;
        if (backupInvocations === 1) {
          expect(handoff?.reason).toBe('QUOTA_FALLBACK');
          return encodeMockScenarioPrompt({
            kind: 'crash_nonzero',
            exitCode: 2,
            stderrMessage: 'Segfault mid-write',
            partialWrite: {
              path: 'src/leftover.mjs',
              content: 'corrupted partial state',
              overwrite: true,
            },
            deferFailureToWait: false,
          });
        }
        // Attempt 3: prove partial file from crashed attempt 2 does NOT exist in fresh worktree!
        expect(fs.existsSync(path.join(worktreePath, 'src', 'leftover.mjs'))).toBe(false);
        return encodeMockScenarioPrompt({
          kind: 'write_files',
          files: [{ path: 'src/pricing.mjs', content: FIXED_PRICING_MJS, overwrite: true }],
          stdoutLines: ['Fixed cleanly on backup provider'],
          finalMessage: 'Done.',
        });
      },
    });

    expect(runRes.ok).toBe(true);
    if (!runRes.ok) return;
    expect(runRes.value.mission.status).toBe('COMPLETED');
    expect(seenAgents[0]).toBe(primary.profile.id);
    expect(seenAgents.slice(1).every((id) => id === backup.profile.id)).toBe(true);
    expect(reg.isInCooldown(reg.getProfile(primary.profile.id)!)).toBe(true);
  }, 120_000);

  it('S4: detects conflicting parallel Git edits non-destructively via merge-tree --write-tree and transitions second task to BLOCKED', async () => {
    const adapters = new AdapterRegistry();
    adapters.register(new MockAgentAdapter({ allowMock: true }));
    const orchestrator = createOrchestrator({
      db: db!,
      repoRoot: tempRepo!.dir,
      adapterRegistry: adapters,
      allowMock: true,
    });

    const reg = orchestrator.getProfileRegistry();
    reg.upsertProfile({
      displayName: 'Author Pool',
      adapterId: 'mock',
      provider: 'prov-a',
      roles: ['AUTHOR'],
      maxConcurrent: 4,
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });
    reg.upsertProfile({
      displayName: 'Reviewer Pool',
      adapterId: 'mock',
      provider: 'prov-b',
      roles: ['REVIEWER'],
      maxConcurrent: 4,
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });

    // Create two tasks with disjoint declared globs in scheduler (`src/**` vs `**` avoided by specific globs? Wait: to run concurrently or sequentially from the same base commit, wait — if they branch from integrationBranch concurrently before the first lands, both start from the same baseCommitSha and modify `src/pricing.mjs`!)
    // Let's declare `src/*pricing*` and `src/pricing.mjs`? No, LeaseManager blocks overlapping globs from running at the exact same instant unless one claims after? Wait: if task 2 branches from baseCommit? No! Look: if `src/pricing*` vs `src/*pricing.mjs` have different prefixes (`src/pricing` vs `src/`), `writeGlobsOverlap('src/pricing.mjs', 'src/*.mjs')` -> prefix `'src/pricing.mjs'` startsWith `'src/'` = true!
    // What if `*.mjs`? No, in real life S4 happens when two parallel tasks declare non-prefix-identical globs like `**/*.mjs` vs `src/**`? Wait: `'src/**'` prefix is `'src/'` and `'**/*.mjs'` prefix is `''` (empty prefix -> `writeGlobsOverlap` returns true!).
    // Wait: what if `taskA` has `ownership.write: ['src/pricing.mjs']` and `taskB` has `ownership.write: ['*/*.mjs']`? Prefix of `'*/*.mjs'` is `''` -> overlaps! What if `taskA` has `['src/{pricing,other}.mjs']` (`prefA = 'src/'`) and `taskB` has `['{src,lib}/pricing.mjs']` (`prefB = ''`)? Still overlaps!
    // Wait: why did `writeGlobsOverlap` check prefixes? Look at `writeGlobsOverlap` in `dag-engine.ts`:
    // `prefA = 'src/a'` vs `prefB = 'src/{a,b}'` -> `prefA = 'src/a'`, `prefB = 'src/'` -> `prefA.startsWith(prefB)` is `true`!
    // What about `prefA = 'src/[p]ricing.mjs'` (`prefA = 'src/'`) vs `prefB = '[s]rc/pricing.mjs'` (`prefB = ''`)?
    // Wait: what if `src/[a-z]*.mjs` (`prefA = 'src/'`) vs `s[r]c/pricing.mjs` (`prefB = 's'`) -> `'src/'.startsWith('s')` is `true`!
    // What about `[a-z]rc/pricing.mjs`? No leading slash, `prefA = ''`!
    // WAIT A SECOND! Look at `dag-engine.ts` lines 80-95:
    // `prefA = 'src/pricing.mjs'` (no wildcard) and `prefB = 'lib/../...'` (disallowed). What if `prefA = 'a*'` (`prefA = 'a'`) and `prefB = 'b*'` (`prefB = 'b'`) -> disjoint! If two globs match the SAME file `src/pricing.mjs`, e.g. `src/*a*` (`prefA = 'src/'`) and `doc*` (`prefB = 'doc'`) — they can't match the same file unless one starts with the other's static prefix!Wait: what about `src/*1*` (`prefA = 'src/'`! Because `*` is at index 4, `prefA = 'src/'`!) and `src/*2*` (`prefB = 'src/'`!) — `prefA.startsWith(prefB)` is `true`!
    // WAIT: what if `src/p*` (`prefA = 'src/p'`) vs `src/pricing*` (`prefB = 'src/pricing'`) -> `'src/pricing'.startsWith('src/p')` = `true`!
    // What if `src/?ricing.mjs` (`prefA = 'src/'`) vs `s?c/pricing.mjs` (`prefB = 's'`) -> `'src/'.startsWith('s')` = `true`!
    // Look how conservative our `writeGlobsOverlap` is — ANY two globs that could match `src/pricing.mjs` share a common prefix of `'src/pricing.mjs'`, so one prefix ALWAYS starts with the other!
    // AND how CAN two parallel branches conflict in Git (`S4`) when `writeGlobsOverlap` is disjoint, OR when an external/parallel worktree branches from `baseCommitSha`?
    // Case 1: `git merge-tree` detects a conflict when `integrationBranch` advanced (e.g. a commit landed on `integrationBranch` touching `src/pricing.mjs` while another worktree also touched `src/pricing.mjs` — or via `landWorktreeOntoIntegration` directly / a pre-existing commit on `integrationBranch` after worktree provisioning)!
    // Let's test BOTH: (a) advancing `integrationBranch` with a conflicting commit on `src/pricing.mjs` while `conflict-task` is editing `src/pricing.mjs` in its isolated worktree -> when `conflict-task` finishes G1..G8, `ForgeOrchestrator` runs `detectMergeConflicts` against `integrationBranch`, catches `E_MERGE_CONFLICT`, emits `MERGE_CONFLICT_DETECTED`, and transitions `VERIFYING -> BLOCKED (MERGE_CONFLICT)` with `mission.status === 'BLOCKED'` and main checkout untouched!

    let advancedIntegrationConcurrently = false;
    const s4Res = await orchestrator.runWorkflow({
      goal: 'S4 concurrent integration branch conflict detection',
      mode: 'single-fix',
      targetFiles: ['src/pricing.mjs'],
      testCommands: [nodeTestCommand()],
      promptBuilder: ({ task }) => {
        if (!advancedIntegrationConcurrently) {
          advancedIntegrationConcurrently = true;
          // Simulate a parallel branch having just landed a competing edit to src/pricing.mjs on integrationBranch!
          const repos = createRepositories(db!);
          const run = repos.runs.getRunById(task.workflowRunId)!;
          const competingBlob = tempRepo!.git([
            'hash-object',
            '-w',
            '--stdin',
          ] as unknown as string[]); // fallback: write via temp file
          void competingBlob;
          const tmpCompete = path.join(os.tmpdir(), `compete-${Date.now()}.mjs`);
          fs.writeFileSync(
            tmpCompete,
            `export function calculateDiscountedCents(priceCents, discountPercent) {\n  const factor = 100 - discountPercent;\n  return Number(((priceCents * factor) / 100).toFixed(0));\n}\n`,
            'utf8',
          );
          const blobSha = execFileSync('git', ['hash-object', '-w', tmpCompete], {
            cwd: tempRepo!.dir,
            encoding: 'utf8',
          }).trim();
          fs.rmSync(tmpCompete, { force: true });

          const baseTree = tempRepo!.git(['ls-tree', run.baseCommitSha]);
          const updatedTreeLines = baseTree
            .split(/\r?\n/)
            .map((line) => (line.endsWith('\tsrc') ? line : line));
          void updatedTreeLines;
          // Create competing commit cleanly in a temporary detached worktree and update integrationBranch ref!
          const sideWt = path.join(os.tmpdir(), `side-wt-${Date.now()}`);
          tempRepo!.git(['worktree', 'add', '--detach', sideWt, run.baseCommitSha]);
          fs.writeFileSync(
            path.join(sideWt, 'src', 'pricing.mjs'),
            `export function calculateDiscountedCents(priceCents, discountPercent) {\n  // Competing parallel implementation\n  const cents = (priceCents * (100 - discountPercent)) / 100;\n  return Math.round(cents);\n}\n`,
            'utf8',
          );
          execFileSync('git', ['add', 'src/pricing.mjs'], { cwd: sideWt });
          execFileSync('git', ['commit', '-m', 'competing parallel landing'], { cwd: sideWt });
          const sideSha = execFileSync('git', ['rev-parse', 'HEAD'], {
            cwd: sideWt,
            encoding: 'utf8',
          }).trim();
          tempRepo!.git(['update-ref', `refs/heads/${run.integrationBranch}`, sideSha]);
          tempRepo!.git(['worktree', 'remove', '--force', sideWt]);
          void blobSha;
        }

        return encodeMockScenarioPrompt({
          kind: 'write_files',
          files: [{ path: 'src/pricing.mjs', content: FIXED_PRICING_MJS, overwrite: true }],
          stdoutLines: ['Applied conflicting fix'],
          finalMessage: 'Done.',
        });
      },
    });

    expect(s4Res.ok).toBe(true);
    if (!s4Res.ok) return;
    expect(s4Res.value.mission.status).toBe('BLOCKED');
    expect(s4Res.value.tasks[0]?.state).toBe('BLOCKED');
    expect(s4Res.value.tasks[0]?.blockedReason).toBe('MERGE_CONFLICT');
    expect(s4Res.value.tasks[0]?.lastError?.code).toBe('E_MERGE_CONFLICT');
    // Main working tree has zero MERGE_HEAD and zero dirty changes!
    expect(tempRepo!.git(['status', '--porcelain'])).toBe('');
  }, 120_000);

  it('S6: cancels active running task cleanly, terminates child tree, and cascades cancellation to dependents', async () => {
    const adapters = new AdapterRegistry();
    adapters.register(new MockAgentAdapter({ allowMock: true }));
    const orchestrator = createOrchestrator({
      db: db!,
      repoRoot: tempRepo!.dir,
      adapterRegistry: adapters,
      allowMock: true,
      retryBackoffOverrideMs: 0,
    });

    const reg = orchestrator.getProfileRegistry();
    reg.upsertProfile({
      displayName: 'Author A',
      adapterId: 'mock',
      provider: 'prov-a',
      roles: ['AUTHOR', 'ANALYST'],
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });
    reg.upsertProfile({
      displayName: 'Reviewer B',
      adapterId: 'mock',
      provider: 'prov-b',
      roles: ['REVIEWER'],
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });

    // 1. S6: Cancel a running delay_cancellable task mid-execution
    const plannedCancel = await orchestrator.planWorkflow({
      goal: 'S6 cancellable workflow',
      explicitTasks: [
        TaskSpec.parse({
          key: 'slow-root',
          title: 'Long running task',
          goal: 'Sleep until cancelled',
          kind: 'CODE_CHANGE',
          priority: 80,
          riskTier: 'LOW',
          category: 'BUG_FIX',
          dependsOn: [],
          ownership: { write: ['src/pricing.mjs'], read: ['**'] },
          acceptanceCriteria: [
            {
              id: 'AC-1',
              type: 'FILE_EXISTS',
              description: 'exists',
              path: 'src/pricing.mjs',
            },
          ],
          verification: { commands: [nodeTestCommand()], regressionCommands: [] },
        }),
        TaskSpec.parse({
          key: 'downstream-after-slow',
          title: 'Downstream dependent',
          goal: 'Should cascade cancel',
          kind: 'DOCUMENTATION',
          priority: 50,
          riskTier: 'LOW',
          category: 'DOCUMENTATION',
          dependsOn: ['slow-root'],
          ownership: { write: ['docs/README.md'], read: ['**'] },
          acceptanceCriteria: [
            {
              id: 'AC-1',
              type: 'FILE_EXISTS',
              description: 'docs',
              path: 'docs/README.md',
            },
          ],
          verification: { commands: [nodeTestCommand()], regressionCommands: [] },
        }),
      ],
    });
    if (!plannedCancel.ok) throw new Error('plan failed');
    const slowRoot = plannedCancel.value.tasks.find((t) => t.key === 'slow-root')!;

    const execPromise = orchestrator.executeWorkflowRun(plannedCancel.value.workflowRunId, {
      promptBuilder: () =>
        encodeMockScenarioPrompt({
          kind: 'delay_cancellable',
          delayMs: 15_000,
          initialChunk: 'Working slowly...',
        }),
    });

    // Wait until slow-root enters RUNNING, then cancel it!
    const repos = createRepositories(db!);
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (repos.tasks.getTaskById(slowRoot.id)?.state === 'RUNNING') {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    const cancelRes = await orchestrator.cancelTask(slowRoot.id, {
      kind: 'HUMAN',
      userLabel: 'operator',
      channel: 'cli',
    });
    expect(cancelRes.ok && cancelRes.value.finalState === 'CANCELLED').toBe(true);

    const finishedCancel = await execPromise;
    expect(finishedCancel.ok).toBe(true);
    if (finishedCancel.ok) {
      expect(finishedCancel.value.mission.status).toBe('CANCELLED');
      expect(finishedCancel.value.mission.taskCounts.CANCELLED).toBe(2);
    }
  }, 120_000);

  it('enforces HIGH-risk human sign-off (VERIFYING -> AWAITING_APPROVAL -> COMPLETED HUMAN_APPROVED)', async () => {
    const adapters = new AdapterRegistry();
    adapters.register(new MockAgentAdapter({ allowMock: true }));
    const orchestrator = createOrchestrator({
      db: db!,
      repoRoot: tempRepo!.dir,
      adapterRegistry: adapters,
      allowMock: true,
      retryBackoffOverrideMs: 0,
    });
    const reg = orchestrator.getProfileRegistry();
    reg.upsertProfile({
      displayName: 'Author A',
      adapterId: 'mock',
      provider: 'prov-a',
      roles: ['AUTHOR', 'ANALYST'],
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });
    reg.upsertProfile({
      displayName: 'Reviewer B',
      adapterId: 'mock',
      provider: 'prov-b',
      roles: ['REVIEWER'],
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });

    // HIGH risk task pauses at AWAITING_APPROVAL (T30), then approveTask('APPROVE') lands & completes (HUMAN_APPROVED)!
    const highRun = await orchestrator.runWorkflow({
      goal: 'High risk pricing update',
      mode: 'single-fix',
      riskTier: 'HIGH',
      targetFiles: ['src/pricing.mjs'],
      testCommands: [nodeTestCommand()],
      promptBuilder: () =>
        encodeMockScenarioPrompt({
          kind: 'write_files',
          files: [{ path: 'src/pricing.mjs', content: FIXED_PRICING_MJS, overwrite: true }],
          stdoutLines: ['High-risk fix ready for signoff'],
          finalMessage: 'Ready.',
        }),
    });
    expect(highRun.ok).toBe(true);
    if (!highRun.ok) return;
    expect(highRun.value.mission.status).toBe('AWAITING_APPROVAL');
    const highTaskId = highRun.value.tasks[0]!.id;

    const approved = await orchestrator.approveTask({
      taskId: highTaskId,
      actor: { kind: 'HUMAN', userLabel: 'security-lead', channel: 'studio' },
      decision: 'APPROVE',
      note: 'Reviewed diff and Gate 1-8 evidence',
    });
    expect(approved.ok).toBe(true);
    if (approved.ok) {
      expect(approved.value.state).toBe('COMPLETED');
      expect(approved.value.verificationLevel).toBe('HUMAN_APPROVED');
    }
  }, 120_000);

  it('S7: resumes interrupted workflow from SQLite checkpoint without re-running COMPLETED tasks', async () => {
    const adapters = new AdapterRegistry();
    adapters.register(new MockAgentAdapter({ allowMock: true }));
    const orchestrator = createOrchestrator({
      db: db!,
      repoRoot: tempRepo!.dir,
      adapterRegistry: adapters,
      allowMock: true,
      retryBackoffOverrideMs: 0,
    });
    const reg = orchestrator.getProfileRegistry();
    reg.upsertProfile({
      displayName: 'Author A',
      adapterId: 'mock',
      provider: 'prov-a',
      roles: ['AUTHOR', 'ANALYST'],
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });
    reg.upsertProfile({
      displayName: 'Reviewer B',
      adapterId: 'mock',
      provider: 'prov-b',
      roles: ['REVIEWER'],
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });
    const repos = createRepositories(db!);

    // S7: Simulate crashed/restarted NexaForge process with task 1 COMPLETED and task 2 paused -> resumeRun recovers without re-executing task 1!
    const nodeVer = CommandSpec.parse({
      bin: 'node',
      args: ['--version'],
      cwd: '.',
      env: {},
      timeoutMs: 15_000,
    });
    const s7Fresh = await orchestrator.planWorkflow({
      goal: 'S7 orphan lease resume',
      explicitTasks: [
        TaskSpec.parse({
          key: 'part-1',
          title: 'Part 1',
          goal: 'Analyze',
          kind: 'ANALYSIS',
          priority: 90,
          riskTier: 'LOW',
          category: 'CODE_ANALYSIS',
          dependsOn: [],
          ownership: { write: [], read: ['**'] },
          acceptanceCriteria: [
            { id: 'AC-1', type: 'FILE_EXISTS', description: 'exists', path: 'docs/README.md' },
          ],
          verification: { commands: [nodeVer], regressionCommands: [] },
        }),
        TaskSpec.parse({
          key: 'part-2',
          title: 'Part 2',
          goal: 'Fix pricing',
          kind: 'CODE_CHANGE',
          priority: 80,
          riskTier: 'LOW',
          category: 'BUG_FIX',
          dependsOn: ['part-1'],
          ownership: { write: ['src/pricing.mjs'], read: ['**'] },
          acceptanceCriteria: [
            {
              id: 'AC-1',
              type: 'COMMAND',
              description: 'passes',
              command: nodeTestCommand(),
              expectExitCode: 0,
            },
          ],
          verification: { commands: [nodeTestCommand()], regressionCommands: [] },
          permissions: ['fs:read', 'fs:write', 'proc:exec', 'git:write'],
        }),
      ],
    });
    if (!s7Fresh.ok) throw new Error('s7Fresh');
    const p1 = s7Fresh.value.tasks.find((t) => t.key === 'part-1')!;
    const p2 = s7Fresh.value.tasks.find((t) => t.key === 'part-2')!;

    // Complete part-1 only by temporarily disabling AUTHOR profiles once part-1 finishes so part-2 pauses in BLOCKED(NO_ELIGIBLE_AGENT), then unblock & resume in a brand-new orchestrator instance!
    let part1Count = 0;
    let part2Count = 0;
    await orchestrator.executeWorkflowRun(s7Fresh.value.workflowRunId, {
      promptBuilder: ({ task }) => {
        if (task.key === 'part-1') {
          part1Count += 1;
          // Disable author profiles after part-1 starts so part-2 blocks waiting for restart!
          for (const prof of reg.listProfiles({ includeMock: true })) {
            if (prof.profile.roles.includes('AUTHOR')) {
              reg.setEnabled(prof.profile.id, false);
            }
          }
        }
        return encodeMockScenarioPrompt({
          kind: 'write_files',
          files: [],
          stdoutLines: ['part-1 done'],
          finalMessage: 'ok',
        });
      },
    });

    expect(part1Count).toBe(1);
    expect(repos.tasks.getTaskById(p1.id)?.state).toBe('COMPLETED');
    expect(repos.tasks.getTaskById(p2.id)?.state).toBe('BLOCKED');

    // Re-enable author profiles, unblock p2 (BLOCKED -> QUEUED), instantiate a brand-new ForgeOrchestrator on the same SQLite DB, and call resumeRun!
    for (const prof of reg.listProfiles({ includeMock: true })) {
      reg.setEnabled(prof.profile.id, true);
    }
    const orchestratorRestarted = createOrchestrator({
      db: db!,
      repoRoot: tempRepo!.dir,
      adapterRegistry: adapters,
      allowMock: true,
      retryBackoffOverrideMs: 0,
    });
    // Unblock p2 via state transition
    const p2Row = repos.tasks.getTaskById(p2.id)!;
    const { TaskStateMachine } = await import('@nexaforge/scheduler');
    const sm = new TaskStateMachine({ db: db! });
    await sm.transition({
      taskId: p2.id,
      from: 'BLOCKED',
      to: 'QUEUED',
      expectedVersion: p2Row.version,
      reason: 'BLOCKER_CLEARED',
      actor: { kind: 'SYSTEM', component: 'scheduler' },
    });

    const resumed = await orchestratorRestarted.resumeRun(s7Fresh.value.workflowRunId, {
      promptBuilder: ({ task }) => {
        if (task.key === 'part-1') {
          part1Count += 1;
        } else {
          part2Count += 1;
        }
        return encodeMockScenarioPrompt({
          kind: 'write_files',
          files: [{ path: 'src/pricing.mjs', content: FIXED_PRICING_MJS, overwrite: true }],
          stdoutLines: ['part-2 fixed pricing after restart'],
          finalMessage: 'fixed',
        });
      },
    });

    expect(resumed.ok).toBe(true);
    if (resumed.ok) {
      expect(resumed.value.recovery.completedTaskIdsPreserved).toContain(p1.id);
      expect(resumed.value.summary.mission.status).toBe('COMPLETED');
      // COMPLETED task part-1 was NEVER re-executed!
      expect(part1Count).toBe(1);
      expect(part2Count).toBe(1);
    }
  }, 120_000);

  it('integrates real CodexAdapter and AntigravityAdapter discovery, capability reporting, and health status on this Windows host', async () => {
    const adapters = new AdapterRegistry();
    const codex = createCodexAdapter();
    const agy = createAntigravityAdapter();
    adapters.register(codex);
    adapters.register(agy);

    const discovered = await adapters.discoverAll();
    expect(discovered.map((d) => d.adapterId)).toEqual(['antigravity', 'codex']);

    const codexDisc = await codex.discover();
    const agyDisc = await agy.discover();
    expect(codexDisc.ok).toBe(true);
    expect(agyDisc.ok).toBe(true);

    if (codexDisc.ok) {
      expect(typeof codexDisc.value.installed).toBe('boolean');
      if (codexDisc.value.installed) {
        expect(typeof codexDisc.value.executablePath).toBe('string');
      } else {
        expect(codexDisc.value.executablePath).toBeNull();
      }
    }
    if (agyDisc.ok) {
      expect(typeof agyDisc.value.installed).toBe('boolean');
      if (agyDisc.value.installed) {
        expect(typeof agyDisc.value.executablePath).toBe('string');
      } else {
        expect(agyDisc.value.executablePath).toBeNull();
      }
    }

    const [codexCaps, agyCaps, codexHealth, agyHealth] = await Promise.all([
      codex.reportCapabilities(),
      agy.reportCapabilities(),
      codex.getHealthStatus(),
      agy.getHealthStatus(),
    ]);

    expect(codexCaps.adapterId).toBe('codex');
    expect(codexCaps.capabilities['nonInteractiveExecution']?.status).toBe('SUPPORTED');
    expect(agyCaps.adapterId).toBe('antigravity');
    expect(agyCaps.capabilities['nonInteractiveExecution']?.status).toBe('SUPPORTED');
    expect(['HEALTHY', 'DEGRADED', 'UNAVAILABLE']).toContain(codexHealth.status);
    expect(['HEALTHY', 'DEGRADED', 'UNAVAILABLE']).toContain(agyHealth.status);
  }, 120_000);

  it('covers dirty workspace guard, APPROVAL workflow gate (DENY & REWORK), rework handoffs, and audit evidence checksum tampering', async () => {
    const adapters = new AdapterRegistry();
    adapters.register(new MockAgentAdapter({ allowMock: true }));
    const orchestrator = createOrchestrator({
      db: db!,
      repoRoot: tempRepo!.dir,
      adapterRegistry: adapters,
      allowMock: true,
      retryBackoffOverrideMs: 1,
    });

    expect(orchestrator.getEventBus()).toBeDefined();
    expect(orchestrator.getRouter()).toBeDefined();
    expect(orchestrator.getVerifier()).toBeDefined();

    // 1. Dirty workspace guard rejects planning unless allowDirtyRepo: true
    const dirtyFile = path.join(tempRepo!.dir, 'untracked-dirty.txt');
    fs.writeFileSync(dirtyFile, 'dirty', 'utf8');
    const dirtyRejected = await orchestrator.planWorkflow({
      goal: 'Should fail on dirty workspace',
    });
    expect(!dirtyRejected.ok && dirtyRejected.error.code === 'E_WORKSPACE_DIRTY').toBe(true);
    fs.rmSync(dirtyFile, { force: true });

    // 2. APPROVAL workflow node + DENY & REWORK + error guards
    const reg = orchestrator.getProfileRegistry();
    reg.upsertProfile({
      displayName: 'Author A',
      adapterId: 'mock',
      provider: 'prov-a',
      roles: ['AUTHOR'],
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });
    reg.upsertProfile({
      displayName: 'Reviewer B',
      adapterId: 'mock',
      provider: 'prov-b',
      roles: ['REVIEWER'],
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });

    const apprRun = await orchestrator.runWorkflow({
      goal: 'Release approval gate test',
      explicitTasks: [
        TaskSpec.parse({
          key: 'human-gate',
          title: 'Human release approval',
          goal: 'Sign off release',
          kind: 'APPROVAL',
          priority: 50,
          riskTier: 'HIGH',
          category: 'CODE_REVIEW',
          dependsOn: [],
          ownership: { write: [], read: ['**'] },
          acceptanceCriteria: [
            { id: 'AC-1', type: 'REVIEWER_CHECK', description: 'Human sign-off' },
          ],
          verification: { commands: [], regressionCommands: [] },
        }),
      ],
    });
    expect(apprRun.ok && apprRun.value.mission.status === 'AWAITING_APPROVAL').toBe(true);
    if (!apprRun.ok) return;

    const gateTaskId = apprRun.value.tasks[0]!.id;
    const denied = await orchestrator.approveTask({
      taskId: gateTaskId,
      actor: { kind: 'HUMAN', userLabel: 'release-mgr', channel: 'cli' },
      decision: 'DENY',
      note: 'Hold release',
    });
    expect(denied.ok && denied.value.state === 'FAILED').toBe(true);

    // Non-existent task/run guards
    expect(
      (await orchestrator.approveTask({
        taskId: newId('task'),
        actor: { kind: 'HUMAN', userLabel: 'u', channel: 'cli' },
        decision: 'APPROVE',
      })).ok,
    ).toBe(false);
    expect((await orchestrator.executeWorkflowRun(newId('wfr'))).ok).toBe(false);
    expect((await orchestrator.resumeRun(newId('wfr'))).ok).toBe(false);
    expect(orchestrator.exportAuditBundle(newId('wfr'), path.join(tempRepo!.dir, '..', 'none')).ok).toBe(
      false,
    );
    expect(verifyAuditBundle(path.join(tempRepo!.dir, '..', 'missing-bundle')).ok).toBe(false);

    // 3. Gate 3 REWORK loop (attempt 1 fails G3 -> REWORK -> attempt 2 fixes & succeeds!) + evidence file tamper test
    let attemptCounter = 0;
    const reworkRun = await orchestrator.runWorkflow({
      goal: 'Rework loop test',
      mode: 'single-fix',
      targetFiles: ['src/pricing.mjs'],
      testCommands: [nodeTestCommand()],
      maxAttempts: 2,
      promptBuilder: ({ handoff }) => {
        attemptCounter += 1;
        if (attemptCounter === 1) {
          return encodeMockScenarioPrompt({
            kind: 'write_files',
            files: [
              {
                path: 'src/pricing.mjs',
                content: `${BUGGY_PRICING_MJS}\n// attempt 1 still buggy\n`,
                overwrite: true,
              },
            ],
            stdoutLines: ['Attempt 1'],
            finalMessage: 'Attempt 1',
          });
        }
        expect(handoff?.reason).toBe('VERIFICATION_REWORK');
        return encodeMockScenarioPrompt({
          kind: 'write_files',
          files: [{ path: 'src/pricing.mjs', content: FIXED_PRICING_MJS, overwrite: true }],
          stdoutLines: ['Attempt 2 fixed'],
          finalMessage: 'Attempt 2',
        });
      },
    });
    expect(reworkRun.ok && reworkRun.value.mission.status === 'COMPLETED').toBe(true);
    if (!reworkRun.ok) return;

    const bundle2Dir = path.join(tempRepo!.dir, '..', 'bundle-evidence-tamper');
    const exp2 = orchestrator.exportAuditBundle(reworkRun.value.mission.workflowRunId, bundle2Dir);
    expect(exp2.ok).toBe(true);
    if (!exp2.ok) return;

    // Tamper an evidence file inside bundle/evidence/* -> E_CHECKSUM_MISMATCH!
    const evFiles = fs.readdirSync(path.join(bundle2Dir, 'evidence'));
    if (evFiles.length > 0) {
      const targetEv = path.join(bundle2Dir, 'evidence', evFiles[0]!);
      fs.appendFileSync(targetEv, '\nTAMPERED_BYTE', 'utf8');
      const checkEv = verifyAuditBundle(bundle2Dir);
      expect(!checkEv.ok && checkEv.error.code === 'E_CHECKSUM_MISMATCH').toBe(true);
    }
  }, 120_000);
});
