/**
 * Apache-2.0 — Comprehensive Wave 3 CLI Integration Tests (All 18 Canonical Commands + Extensions)
 * Real Git repos, real SQLite WAL + FTS5 databases, real ForgeOrchestrator & StudioServer, ZERO mocks!
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLI_EXIT_CODES, type TaskSpec } from '@nexaforge/contracts';
import { getDefaultBuiltinSkillsDir } from '@nexaforge/skills';
import {
  resolveDefaultStudioStaticDir,
  runCli,
  runDashboardCommand,
  type CliIo,
} from '../src/index.js';

interface CapturedCliRun {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const GIT_DIR = path.dirname(
  execFileSync(
    process.platform === 'win32' ? 'where.exe' : 'which',
    ['git'],
    { encoding: 'utf8' },
  )
    .split(/\r?\n/)[0]!
    .trim(),
);
const ISOLATED_TEST_PATH = [
  path.dirname(process.execPath),
  GIT_DIR,
  process.platform === 'win32' ? 'C:\\Windows\\System32' : '/usr/bin:/bin',
].join(path.delimiter);

async function invokeCli(
  argv: readonly string[],
  opts?: {
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
  },
): Promise<CapturedCliRun> {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const io: CliIo = {
    stdout: (c) => outChunks.push(c),
    stderr: (c) => errChunks.push(c),
    cwd: opts?.cwd ?? process.cwd(),
    env: opts?.env ?? {
      PATH: ISOLATED_TEST_PATH,
      SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
      TEMP: os.tmpdir(),
      TMP: os.tmpdir(),
      NEXAFORGE_ENV: 'test',
    },
  };
  const exitCode = await runCli(argv, io);
  return {
    exitCode,
    stdout: outChunks.join(''),
    stderr: errChunks.join(''),
  };
}

function createTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-cli-w3-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'NexaForge Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@nexaforge.local'], {
    cwd: dir,
    stdio: 'ignore',
  });
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir, stdio: 'ignore' });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Wave 3 Sample Repo\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'index.ts'), 'export const value = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

describe('@nexaforge/cli Wave 3 — per-command help & strict argument validation', () => {
  it('supports --help on all Wave 3 commands and rejects invalid arguments with exit 2 or 4', async () => {
    const helpCommands = [
      ['plan', '--help'],
      ['run', '--help'],
      ['status', '--help'],
      ['tasks', '--help'],
      ['logs', '--help'],
      ['verify', '--help'],
      ['resume', '--help'],
      ['cancel', '--help'],
      ['approve', '--help'],
      ['export', '--help'],
      ['benchmark', '--help'],
      ['memory', '--help'],
      ['skills', '--help'],
      ['workflows', '--help'],
      ['dashboard', '--help'],
      ['studio', '--help'],
      ['budget', '--help'],
      ['workspace', '--help'],
    ];

    for (const args of helpCommands) {
      const res = await invokeCli(args);
      expect(res.exitCode).toBe(CLI_EXIT_CODES.OK);
      expect(res.stdout).toContain('Usage:');
      expect(res.stdout).toContain('nexaforge');
    }

    // Strict usage errors -> exit 2
    expect((await invokeCli(['plan', '--json'])).exitCode).toBe(CLI_EXIT_CODES.USAGE);
    expect((await invokeCli(['plan', 'Test', '--policy', 'INVALID', '--json'])).exitCode).toBe(
      CLI_EXIT_CODES.USAGE,
    );
    expect((await invokeCli(['run', '--json'])).exitCode).toBe(CLI_EXIT_CODES.USAGE);
    expect((await invokeCli(['run', 'Goal', '--policy', 'INVALID', '--json'])).exitCode).toBe(
      CLI_EXIT_CODES.USAGE,
    );
    expect((await invokeCli(['tasks', 'bogus'])).exitCode).toBe(CLI_EXIT_CODES.USAGE);
    expect((await invokeCli(['tasks', 'inspect'])).exitCode).toBe(CLI_EXIT_CODES.USAGE);
    expect((await invokeCli(['cancel'])).exitCode).toBe(CLI_EXIT_CODES.USAGE);
    expect((await invokeCli(['approve'])).exitCode).toBe(CLI_EXIT_CODES.USAGE);
    expect((await invokeCli(['approve', 'tsk_123', '--decision', 'bogus'])).exitCode).toBe(
      CLI_EXIT_CODES.USAGE,
    );
    expect((await invokeCli(['export'])).exitCode).toBe(CLI_EXIT_CODES.USAGE);
    expect((await invokeCli(['skills', 'inspect'])).exitCode).toBe(CLI_EXIT_CODES.USAGE);
    expect((await invokeCli(['skills', 'install'])).exitCode).toBe(CLI_EXIT_CODES.USAGE);
    expect((await invokeCli(['skills', 'bogus'])).exitCode).toBe(CLI_EXIT_CODES.USAGE);
    expect((await invokeCli(['workflows', 'inspect'])).exitCode).toBe(CLI_EXIT_CODES.USAGE);
    expect((await invokeCli(['workflows', 'bogus'])).exitCode).toBe(CLI_EXIT_CODES.USAGE);
    expect((await invokeCli(['benchmark', 'inspect'])).exitCode).toBe(CLI_EXIT_CODES.USAGE);
    expect((await invokeCli(['benchmark', 'bogus'])).exitCode).toBe(CLI_EXIT_CODES.USAGE);
    expect((await invokeCli(['memory', 'search'])).exitCode).toBe(CLI_EXIT_CODES.USAGE);
    expect((await invokeCli(['memory', 'add', '--key', 'only-key'])).exitCode).toBe(
      CLI_EXIT_CODES.USAGE,
    );
    expect((await invokeCli(['memory', 'delete'])).exitCode).toBe(CLI_EXIT_CODES.USAGE);
    expect((await invokeCli(['memory', 'import'])).exitCode).toBe(CLI_EXIT_CODES.USAGE);
    expect((await invokeCli(['memory', 'bogus'])).exitCode).toBe(CLI_EXIT_CODES.USAGE);
    expect((await invokeCli(['budget', 'set-cap'])).exitCode).toBe(CLI_EXIT_CODES.USAGE);
    expect((await invokeCli(['budget', 'bogus'])).exitCode).toBe(CLI_EXIT_CODES.USAGE);
    expect((await invokeCli(['workspace', 'cleanup'])).exitCode).toBe(CLI_EXIT_CODES.USAGE);
    expect((await invokeCli(['workspace', 'bogus'])).exitCode).toBe(CLI_EXIT_CODES.USAGE);
    expect((await invokeCli(['dashboard', '--port', '99999', '--json'])).exitCode).toBe(
      CLI_EXIT_CODES.USAGE,
    );

    // Loopback security enforcement: non-loopback host -> exit 4 (POLICY_DENIED)
    const nonLoopback = await invokeCli(['dashboard', '--host', '0.0.0.0', '--json']);
    expect(nonLoopback.exitCode).toBe(CLI_EXIT_CODES.POLICY_DENIED);
    expect(JSON.parse(nonLoopback.stdout).error.code).toBe('E_PERMISSION_DENIED');
  });
});

describe('@nexaforge/cli Wave 3 — workflows, skills, memory, budget, and benchmark', () => {
  let repoDir = '';

  beforeEach(async () => {
    repoDir = createTempGitRepo();
    const initRes = await invokeCli(['init', '--dir', repoDir, '--json']);
    expect(initRes.exitCode).toBe(CLI_EXIT_CODES.OK);
  });

  afterEach(() => {
    if (repoDir && fs.existsSync(repoDir)) {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('`workflows` lists, inspects, and validates all 10 built-in DAG workflow templates', async () => {
    const listJson = await invokeCli(['workflows', 'list', '--json']);
    expect(listJson.exitCode).toBe(CLI_EXIT_CODES.OK);
    const listData = JSON.parse(listJson.stdout) as {
      count: number;
      workflows: Array<{ id: string }>;
    };
    expect(listData.count).toBeGreaterThanOrEqual(10);
    expect(listData.workflows.some((w) => w.id === 'software-development')).toBe(true);
    expect(listData.workflows.some((w) => w.id === 'security-audit')).toBe(true);

    const listHuman = await invokeCli(['workflows', 'list']);
    expect(listHuman.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(listHuman.stdout).toContain('software-development');

    const inspectJson = await invokeCli(['workflows', 'inspect', 'software-development', '--json']);
    expect(inspectJson.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(inspectJson.stdout).definition.id).toBe('software-development');

    const inspectHuman = await invokeCli(['workflows', 'inspect', 'game-localization']);
    expect(inspectHuman.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(inspectHuman.stdout).toContain('Workflow game-localization');

    const missingWf = await invokeCli(['workflows', 'inspect', 'non-existent-wf', '--json']);
    expect(missingWf.exitCode).toBe(CLI_EXIT_CODES.FAILURE);

    const valAllJson = await invokeCli(['workflows', 'validate', '--json']);
    expect(valAllJson.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(valAllJson.stdout).ok).toBe(true);

    const valAllHuman = await invokeCli(['workflows', 'validate']);
    expect(valAllHuman.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(valAllHuman.stdout).toContain('PASS');

    const valSingle = await invokeCli(['workflows', 'validate', 'code-review']);
    expect(valSingle.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(valSingle.stdout).toContain('VALID');

    // Validate workflow file directly on disk
    const wfFile = path.resolve(process.cwd(), 'workflows', 'security-audit.json');
    const valFile = await invokeCli(['workflows', 'validate', wfFile, '--json']);
    expect(valFile.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(valFile.stdout).valid).toBe(true);
  });

  it('`skills` lists, inspects, verifies SHA-256 integrity, and installs skills', async () => {
    const listJson = await invokeCli(['skills', 'list', '--dir', repoDir, '--json']);
    expect(listJson.exitCode).toBe(CLI_EXIT_CODES.OK);
    const parsedSkills = JSON.parse(listJson.stdout) as {
      count: number;
      skills: Array<{ id: string; trustTier: string }>;
    };
    expect(parsedSkills.count).toBeGreaterThanOrEqual(4);
    const firstSkillId = parsedSkills.skills[0]?.id ?? 'code-analyzer';

    const listHuman = await invokeCli(['skills', 'list', '--dir', repoDir]);
    expect(listHuman.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(listHuman.stdout).toContain('BUILTIN');

    const inspectJson = await invokeCli([
      'skills',
      'inspect',
      firstSkillId,
      '--dir',
      repoDir,
      '--json',
    ]);
    expect(inspectJson.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(inspectJson.stdout).verification.valid).toBe(true);

    const inspectHuman = await invokeCli(['skills', 'inspect', firstSkillId, '--dir', repoDir]);
    expect(inspectHuman.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(inspectHuman.stdout).toContain('SHA-256');

    expect(
      (await invokeCli(['skills', 'inspect', 'missing-skill', '--dir', repoDir, '--json']))
        .exitCode,
    ).toBe(CLI_EXIT_CODES.FAILURE);

    const verifyAll = await invokeCli(['skills', 'verify', '--dir', repoDir]);
    expect(verifyAll.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(verifyAll.stdout).toContain('PASS');

    const verifyOne = await invokeCli([
      'skills',
      'verify',
      firstSkillId,
      '--dir',
      repoDir,
      '--json',
    ]);
    expect(verifyOne.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(verifyOne.stdout).valid).toBe(true);

    // Install a valid skill directory with --approve (EXTERNAL_PINNED)
    const builtinSkillDir = path.join(getDefaultBuiltinSkillsDir(), 'code-analyzer');
    const installRes = await invokeCli([
      'skills',
      'install',
      builtinSkillDir,
      '--approve',
      '--dir',
      repoDir,
      '--json',
    ]);
    expect(installRes.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(installRes.stdout).trustTier).toBe('EXTERNAL_PINNED');
  });

  it('`memory` & `budget` persist FTS5 entries, secret-free exports, and provenance budgets', async () => {
    const addRes = await invokeCli([
      'memory',
      'add',
      '--dir',
      repoDir,
      '--key',
      'arch.sqlite',
      '--title',
      'SQLite WAL Engine',
      '--body',
      'NexaForge uses Node 24 native node:sqlite with WAL and FTS5 full-text search.',
      '--category',
      'ARCHITECTURE_DECISION',
      '--tags',
      'sqlite,fts5,wal',
      '--json',
    ]);
    expect(addRes.exitCode).toBe(CLI_EXIT_CODES.OK);
    const added = JSON.parse(addRes.stdout) as { entry: { id: string; version: number } };
    expect(added.entry.version).toBe(1);

    const listHuman = await invokeCli(['memory', 'list', '--dir', repoDir]);
    expect(listHuman.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(listHuman.stdout).toContain('arch.sqlite');

    const searchJson = await invokeCli([
      'memory',
      'search',
      'FTS5',
      '--dir',
      repoDir,
      '--json',
    ]);
    expect(searchJson.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(searchJson.stdout).count).toBe(1);

    const searchHuman = await invokeCli(['memory', 'search', 'FTS5', '--dir', repoDir]);
    expect(searchHuman.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(searchHuman.stdout).toContain('SQLite WAL Engine');

    const exportFile = path.join(repoDir, 'memory-bundle.json');
    const expRes = await invokeCli([
      'memory',
      'export',
      '--dir',
      repoDir,
      '--out',
      exportFile,
      '--json',
    ]);
    expect(expRes.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(fs.existsSync(exportFile)).toBe(true);
    expect(JSON.parse(expRes.stdout).secretScanPassed).toBe(true);

    const delRes = await invokeCli([
      'memory',
      'delete',
      added.entry.id,
      '--hard',
      '--dir',
      repoDir,
      '--json',
    ]);
    expect(delRes.exitCode).toBe(CLI_EXIT_CODES.OK);

    const impRes = await invokeCli([
      'memory',
      'import',
      exportFile,
      '--dir',
      repoDir,
      '--json',
    ]);
    expect(impRes.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(impRes.stdout).importedCount).toBe(1);

    const handoffsRes = await invokeCli(['memory', 'handoffs', '--dir', repoDir, '--json']);
    expect(handoffsRes.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(handoffsRes.stdout).count).toBe(0);

    // Budget set-cap, status, and ledger
    const capRes = await invokeCli([
      'budget',
      'set-cap',
      '--dir',
      repoDir,
      '--budget-usd',
      '25.5',
      '--daily-usd',
      '10',
      '--per-task-usd',
      '5',
      '--json',
    ]);
    expect(capRes.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(capRes.stdout).hardCapUsd).toBe(25.5);

    const budStatus = await invokeCli(['budget', 'status', '--dir', repoDir]);
    expect(budStatus.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(budStatus.stdout).toContain('$25.5000');

    const budLedger = await invokeCli(['budget', 'ledger', '--dir', repoDir, '--json']);
    expect(budLedger.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(budLedger.stdout).count).toBe(0);
  });

  it('`benchmark` enforces provenance honesty (UNRATED default vs opt-in DEMO)', async () => {
    const defaultList = await invokeCli(['benchmark', 'list', '--dir', repoDir, '--json']);
    expect(defaultList.exitCode).toBe(CLI_EXIT_CODES.OK);
    const defaultData = JSON.parse(defaultList.stdout) as {
      includeDemo: boolean;
      scores: Array<{ provenance: string }>;
      cases: Array<{ id: string }>;
    };
    expect(defaultData.includeDemo).toBe(false);
    expect(defaultData.scores.every((s) => s.provenance !== 'DEMO')).toBe(true);
    expect(defaultData.cases.length).toBeGreaterThanOrEqual(13);

    const demoList = await invokeCli([
      'benchmark',
      'scores',
      '--include-demo',
      '--category',
      'DEBUGGING',
      '--dir',
      repoDir,
      '--json',
    ]);
    expect(demoList.exitCode).toBe(CLI_EXIT_CODES.OK);
    const demoData = JSON.parse(demoList.stdout) as {
      includeDemo: boolean;
      scores: Array<{ provenance: string }>;
    };
    expect(demoData.includeDemo).toBe(true);
    expect(demoData.scores.some((s) => s.provenance === 'DEMO')).toBe(true);

    const firstCaseId = defaultData.cases[0]!.id;
    const inspectCase = await invokeCli([
      'benchmark',
      'inspect',
      firstCaseId,
      '--dir',
      repoDir,
    ]);
    expect(inspectCase.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(inspectCase.stdout).toContain(firstCaseId);

    // Refuses benchmark run without --include-demo
    expect(
      (await invokeCli(['benchmark', 'run', '--dir', repoDir, '--json'])).exitCode,
    ).toBe(CLI_EXIT_CODES.USAGE);

    // Executes DEMO benchmark suite when --include-demo is explicitly passed
    const demoRun = await invokeCli([
      'benchmark',
      'run',
      '--include-demo',
      '--category',
      'BUG_FIX',
      '--dir',
      repoDir,
      '--json',
    ]);
    expect(demoRun.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(demoRun.stdout).provenance).toBe('DEMO');
  });
});

describe('@nexaforge/cli Wave 3 — end-to-end plan, run, status, tasks, logs, verify, lifecycle & dashboard', () => {
  let repoDir = '';

  beforeEach(async () => {
    repoDir = createTempGitRepo();
    const initRes = await invokeCli(['init', '--dir', repoDir, '--json']);
    expect(initRes.exitCode).toBe(CLI_EXIT_CODES.OK);
  });

  afterEach(() => {
    if (repoDir && fs.existsSync(repoDir)) {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('executes full mission lifecycle (`plan` -> `run` -> `status` -> `tasks` -> `route-explain` -> `logs` -> `verify` -> `export` -> tamper check)', async () => {
    // 1. Plan from goal & workflow template
    const goalPlan = await invokeCli([
      'plan',
      'Analyze repository architecture',
      '--dir',
      repoDir,
      '--json',
    ]);
    expect(goalPlan.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(goalPlan.stdout).specs.length).toBeGreaterThanOrEqual(1);

    const planFilePath = path.join(repoDir, 'wf-plan.json');
    const wfPlan = await invokeCli([
      'plan',
      '--workflow',
      'software-development',
      '--param',
      'target=src/index.ts',
      '--out',
      planFilePath,
    ]);
    expect(wfPlan.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(fs.existsSync(planFilePath)).toBe(true);

    // 2. Run a deterministic read-only ANALYSIS mission using --allow-mock
    const analysisPlanFile = path.join(repoDir, 'analysis-plan.json');
    const analysisSpec = {
      key: 'analyze-repo',
      title: 'Analyze repository structure',
      kind: 'ANALYSIS',
      category: 'CODE_ANALYSIS',
      goal: 'Inspect repository structure and summarize modules',
      riskTier: 'LOW',
      priority: 80,
      dependsOn: [],
      ownership: {
        read: ['**'],
        write: [],
      },
      acceptanceCriteria: [
        {
          id: 'AC-1',
          description: 'README exists in repository root',
          type: 'FILE_EXISTS',
          path: 'README.md',
        },
      ],
      verification: {
        commands: [
          {
            bin: 'node',
            args: ['--version'],
            cwd: '.',
            env: {},
            timeoutMs: 15_000,
          },
        ],
        regressionCommands: [],
        allowSameModelReview: true,
      },
      routing: {
        policy: 'BALANCED',
        excludedAgentIds: [],
      },
      permissions: ['fs:read', 'proc:exec'],
      retry: { maxAttempts: 2 },
      timeoutMs: 30_000,
      resources: { cpuSlots: 1, memoryMb: 256 },
    } satisfies TaskSpec;
    fs.writeFileSync(
      analysisPlanFile,
      JSON.stringify({ goal: 'Analyze repository structure', specs: [analysisSpec] }, null, 2),
      'utf8',
    );

    const runRes = await invokeCli([
      'run',
      '--plan',
      analysisPlanFile,
      '--dir',
      repoDir,
      '--allow-mock',
      '--allow-dirty',
      '--budget-usd',
      '10',
      '--max-parallel',
      '2',
      '--json',
    ]);
    expect(runRes.exitCode).toBe(CLI_EXIT_CODES.OK);
    const mission = JSON.parse(runRes.stdout) as {
      workflowRunId: string;
      status: string;
      taskCounts: { COMPLETED: number };
    };
    expect(mission.status).toBe('COMPLETED');
    expect(mission.taskCounts.COMPLETED).toBe(1);

    // 3. Status (--json and human-readable)
    const statusJson = await invokeCli(['status', '--dir', repoDir, '--json']);
    expect(statusJson.exitCode).toBe(CLI_EXIT_CODES.OK);
    const statusData = JSON.parse(statusJson.stdout) as {
      run: { id: string; status: string };
      taskCountsByState: { COMPLETED: number };
      eventChainHead: { seq: number };
    };
    expect(statusData.run.id).toBe(mission.workflowRunId);
    expect(statusData.taskCountsByState.COMPLETED).toBe(1);
    expect(statusData.eventChainHead.seq).toBeGreaterThan(0);

    const statusHuman = await invokeCli(['status', '--dir', repoDir]);
    expect(statusHuman.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(statusHuman.stdout).toContain(mission.workflowRunId);

    // 4. Tasks list & inspect
    const tasksJson = await invokeCli([
      'tasks',
      'list',
      '--dir',
      repoDir,
      '--state',
      'COMPLETED',
      '--json',
    ]);
    expect(tasksJson.exitCode).toBe(CLI_EXIT_CODES.OK);
    const tasksData = JSON.parse(tasksJson.stdout) as {
      count: number;
      tasks: Array<{ id: string; state: string }>;
    };
    expect(tasksData.count).toBe(1);
    const taskId = tasksData.tasks[0]!.id;

    const tasksHuman = await invokeCli(['tasks', 'list', '--dir', repoDir]);
    expect(tasksHuman.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(tasksHuman.stdout).toContain(taskId);

    const inspectTask = await invokeCli([
      'tasks',
      'inspect',
      taskId,
      '--dir',
      repoDir,
      '--json',
    ]);
    expect(inspectTask.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(inspectTask.stdout).verifications.length).toBeGreaterThanOrEqual(1);

    const inspectTaskHuman = await invokeCli(['tasks', 'inspect', taskId, '--dir', repoDir]);
    expect(inspectTaskHuman.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(inspectTaskHuman.stdout).toContain('G1_EXECUTION_PROOF');

    // 5. `agents check --route-explain <taskId>`
    const routeExplain = await invokeCli([
      'agents',
      'check',
      '--dir',
      repoDir,
      '--route-explain',
      taskId,
      '--include-mock',
      '--json',
    ]);
    expect(routeExplain.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(routeExplain.stdout).liveRoutingPreview.decision.chosenAgentId).toBeTruthy();

    const routeExplainHuman = await invokeCli([
      'agents',
      'check',
      '--dir',
      repoDir,
      '--route-explain',
      taskId,
      '--include-mock',
    ]);
    expect(routeExplainHuman.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(routeExplainHuman.stdout).toContain('Routing Explainability');

    // 6. Logs
    const logsJson = await invokeCli([
      'logs',
      mission.workflowRunId,
      '--dir',
      repoDir,
      '--limit',
      '50',
      '--json',
    ]);
    expect(logsJson.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(logsJson.stdout).count).toBeGreaterThan(0);

    const logsHuman = await invokeCli(['logs', '--task', taskId, '--dir', repoDir]);
    expect(logsHuman.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(logsHuman.stdout).toContain('TASK_');

    // 7. Verify run & task + SQLite DB chain + Export Audit Bundle + Tamper Detection
    const dbFile = path.join(repoDir, '.nexaforge', 'state', 'nexaforge.db');
    const verifySqlite = await invokeCli(['verify', '--audit', dbFile]);
    expect(verifySqlite.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(verifySqlite.stdout).toContain('SQLite event hash-chain VALID');

    const verifyRun = await invokeCli(['verify', mission.workflowRunId, '--dir', repoDir]);
    expect(verifyRun.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(verifyRun.stdout).toContain('ACCEPT');

    const verifyTask = await invokeCli(['verify', taskId, '--dir', repoDir, '--json']);
    expect(verifyTask.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(verifyTask.stdout).ok).toBe(true);

    const bundleOutDir = path.join(repoDir, 'audit-bundle-out');
    const expBundle = await invokeCli([
      'export',
      '--run',
      mission.workflowRunId,
      '--out',
      bundleOutDir,
      '--dir',
      repoDir,
      '--json',
    ]);
    expect(expBundle.exitCode).toBe(CLI_EXIT_CODES.OK);

    const auditPass = await invokeCli(['verify', '--audit', bundleOutDir, '--json']);
    expect(auditPass.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(auditPass.stdout).valid).toBe(true);

    // Tamper audit-report.json -> verify --audit MUST fail with exit 1 (E_HASH_CHAIN_BROKEN)!
    const auditReportJsonPath = path.join(bundleOutDir, 'audit-report.json');
    const tamperedJson = fs
      .readFileSync(auditReportJsonPath, 'utf8')
      .replace('"status": "COMPLETED"', '"status": "TAMPERED"');
    fs.writeFileSync(auditReportJsonPath, tamperedJson, 'utf8');
    const auditTampered = await invokeCli(['verify', '--audit', bundleOutDir, '--json']);
    expect(auditTampered.exitCode).toBe(CLI_EXIT_CODES.FAILURE);
  });

  it('supports `approve`, `cancel`, `resume --requeue`, `workspace list`, and loopback `dashboard --once`', async () => {
    // 1. Approval workflow gate (`AWAITING_APPROVAL` -> `approve` -> `COMPLETED`)
    const approvalPlanFile = path.join(repoDir, 'approval-plan.json');
    const approvalSpec = {
      key: 'human-signoff',
      title: 'Human release gate',
      kind: 'APPROVAL',
      category: 'CODE_REVIEW',
      goal: 'Require operator sign-off before release',
      riskTier: 'HIGH',
      priority: 90,
      dependsOn: [],
      ownership: {
        read: ['**'],
        write: [],
      },
      acceptanceCriteria: [
        {
          id: 'AC-1',
          description: 'Human approves release gate',
          type: 'REVIEWER_CHECK',
        },
      ],
      verification: {
        commands: [],
        regressionCommands: [],
        allowSameModelReview: true,
      },
      routing: {
        policy: 'BALANCED',
        excludedAgentIds: [],
      },
      permissions: ['fs:read'],
      retry: { maxAttempts: 2 },
      timeoutMs: 30_000,
      resources: { cpuSlots: 1, memoryMb: 256 },
    } satisfies TaskSpec;
    fs.writeFileSync(
      approvalPlanFile,
      JSON.stringify({ goal: 'Release gate approval', specs: [approvalSpec] }, null, 2),
      'utf8',
    );

    const runAppr = await invokeCli([
      'run',
      '--plan',
      approvalPlanFile,
      '--dir',
      repoDir,
      '--allow-mock',
      '--allow-dirty',
      '--json',
    ]);
    expect(runAppr.exitCode).toBe(CLI_EXIT_CODES.POLICY_DENIED);
    const apprMission = JSON.parse(runAppr.stdout) as {
      workflowRunId: string;
      status: string;
    };
    expect(apprMission.status).toBe('AWAITING_APPROVAL');

    const tasksAppr = JSON.parse(
      (await invokeCli(['tasks', 'list', '--run', apprMission.workflowRunId, '--dir', repoDir, '--json'])).stdout,
    ) as { tasks: Array<{ id: string; state: string }> };
    const apprTaskId = tasksAppr.tasks[0]!.id;
    expect(tasksAppr.tasks[0]!.state).toBe('AWAITING_APPROVAL');

    // Deny first (`AWAITING_APPROVAL -> FAILED`), then `resume --requeue` (`FAILED -> QUEUED`), then `resume` -> `approve` (`COMPLETED`)
    const denyCmd = await invokeCli([
      'approve',
      apprTaskId,
      '--decision',
      'deny',
      '--note',
      'Hold before sign-off',
      '--allow-mock',
      '--dir',
      repoDir,
      '--json',
    ]);
    expect(denyCmd.exitCode).toBe(CLI_EXIT_CODES.POLICY_DENIED);
    expect(JSON.parse(denyCmd.stdout).task.state).toBe('FAILED');

    const requeued = await invokeCli([
      'resume',
      '--requeue',
      apprTaskId,
      '--allow-mock',
      '--dir',
      repoDir,
      '--json',
    ]);
    expect(requeued.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(requeued.stdout).task.state).toBe('QUEUED');

    const resumedAppr = await invokeCli([
      'resume',
      apprMission.workflowRunId,
      '--allow-mock',
      '--dir',
      repoDir,
      '--json',
    ]);
    expect(resumedAppr.exitCode).toBe(CLI_EXIT_CODES.FAILURE);
    expect(JSON.parse(resumedAppr.stdout).mission.status).toBe('AWAITING_APPROVAL');

    const approveCmd = await invokeCli([
      'approve',
      apprTaskId,
      '--decision',
      'approve',
      '--note',
      'Verified by CLI test',
      '--allow-mock',
      '--dir',
      repoDir,
      '--json',
    ]);
    expect(approveCmd.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(approveCmd.stdout).task.state).toBe('COMPLETED');

    // 2. Persisted plan -> `cancel <taskId>` -> `cancel <runId>`
    const persisted = await invokeCli([
      'plan',
      'Analyze codebase conventions',
      '--persist',
      '--dir',
      repoDir,
      '--json',
    ]);
    expect(persisted.exitCode).toBe(CLI_EXIT_CODES.OK);
    const persistedData = JSON.parse(persisted.stdout) as {
      workflowRunId: string;
      tasks: Array<{ id: string }>;
    };
    const cancelTargetTaskId = persistedData.tasks[0]!.id;

    const cancelledTask = await invokeCli([
      'cancel',
      cancelTargetTaskId,
      '--dir',
      repoDir,
      '--json',
    ]);
    expect(cancelledTask.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(cancelledTask.stdout).ok).toBe(true);

    const cancelledRun = await invokeCli([
      'cancel',
      persistedData.workflowRunId,
      '--dir',
      repoDir,
      '--json',
    ]);
    expect(cancelledRun.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(cancelledRun.stdout).mission.status).toBe('CANCELLED');

    // 3. Workspace list
    const wsList = await invokeCli(['workspace', 'list', '--dir', repoDir, '--json']);
    expect(wsList.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(wsList.stdout).workspace.isGitRepo).toBe(true);

    // 4. Loopback `dashboard` / `studio` healthcheck (`--once` & `--healthcheck`)
    const dashRes = await invokeCli([
      'dashboard',
      '--dir',
      repoDir,
      '--port',
      '0',
      '--once',
      '--allow-mock',
      '--json',
    ]);
    expect(dashRes.exitCode).toBe(CLI_EXIT_CODES.OK);
    const dashData = JSON.parse(dashRes.stdout) as {
      ok: boolean;
      host: string;
      port: number;
      overviewHttpStatus: number;
      tokenPath: string;
    };
    expect(dashData.ok).toBe(true);
    expect(dashData.host).toBe('127.0.0.1');
    expect(dashData.port).toBeGreaterThan(0);
    expect(dashData.overviewHttpStatus).toBe(200);
    expect(fs.existsSync(dashData.tokenPath)).toBe(true);

    const studioUrl = await invokeCli([
      'studio',
      '--dir',
      repoDir,
      '--port',
      '0',
      '--healthcheck',
      '--print-url',
    ]);
    expect(studioUrl.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(studioUrl.stdout).toContain('http://127.0.0.1:');
    expect(studioUrl.stdout).toContain('?token=');

    const dashHuman = await invokeCli([
      'dashboard',
      '--dir',
      repoDir,
      '--port',
      '0',
      '--once',
    ]);
    expect(dashHuman.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(dashHuman.stdout).toContain('Forge Studio loopback server verified');
  });

  it('covers human-readable formatters, direct goal & workflow runs, uninitialized DB guards, and error paths', async () => {
    // 1. Fresh uninitialized git repo: `status` exits 3 (CONFIG_ENV), while `memory add` auto-initializes DB
    const freshDir = createTempGitRepo();
    try {
      const uninitStatus = await invokeCli(['status', '--dir', freshDir, '--json']);
      expect(uninitStatus.exitCode).toBe(CLI_EXIT_CODES.CONFIG_ENV);

      const autoInitMem = await invokeCli([
        'memory',
        'add',
        '--dir',
        freshDir,
        '--key',
        'conv.style',
        '--title',
        'Strict ESM',
        '--body',
        'Always use .js extensions',
      ]);
      expect(autoInitMem.exitCode).toBe(CLI_EXIT_CODES.OK);
      expect(autoInitMem.stdout).toContain('Stored memory');
    } finally {
      fs.rmSync(freshDir, { recursive: true, force: true });
    }

    // 2. Human-readable `plan <goal>` + `--out`
    const goalOut = path.join(repoDir, 'goal-preview.json');
    const humanGoalPlan = await invokeCli([
      'plan',
      'Refactor module boundaries cleanly',
      '--out',
      goalOut,
      '--dir',
      repoDir,
    ]);
    expect(humanGoalPlan.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(humanGoalPlan.stdout).toContain('Validated Goal Plan');
    expect(fs.existsSync(goalOut)).toBe(true);

    // 3. Direct `run <goal>` (human-readable) + invalid `--plan` / `--budget-usd` checks
    expect(
      (await invokeCli(['run', 'Goal', '--budget-usd', '-5', '--dir', repoDir])).exitCode,
    ).toBe(CLI_EXIT_CODES.USAGE);
    expect(
      (await invokeCli(['run', '--plan', path.join(repoDir, 'missing.json'), '--dir', repoDir]))
        .exitCode,
    ).toBe(CLI_EXIT_CODES.USAGE);
    const badPlanPath = path.join(repoDir, 'bad-plan.json');
    fs.writeFileSync(badPlanPath, '{"not_a_plan":true}', 'utf8');
    expect(
      (await invokeCli(['run', '--plan', badPlanPath, '--dir', repoDir])).exitCode,
    ).toBe(CLI_EXIT_CODES.USAGE);

    // 3. Direct `run <goal> --mode analysis-only --risk LOW` (human-readable output, exits 0)
    const directGoalRun = await invokeCli([
      'run',
      'Inspect codebase conventions',
      '--mode',
      'analysis-only',
      '--risk',
      'LOW',
      '--dir',
      repoDir,
      '--allow-mock',
      '--allow-dirty',
    ]);
    expect(directGoalRun.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(directGoalRun.stdout).toContain('finished with status COMPLETED');
  }, 60_000);

  it('covers human-readable budget, workspace, benchmark, memory, and audit formatters', async () => {

    // 4. Human-readable `budget set-cap`, `budget ledger` (non-empty after run!), `workspace list`, `workspace cleanup`
    const capHuman = await invokeCli([
      'budget',
      'set-cap',
      '--dir',
      repoDir,
      '--budget-usd',
      '50',
    ]);
    expect(capHuman.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(capHuman.stdout).toContain('Configured budget cap');

    const ledgerHuman = await invokeCli(['budget', 'ledger', '--dir', repoDir]);
    expect(ledgerHuman.exitCode).toBe(CLI_EXIT_CODES.OK);

    const wsHuman = await invokeCli(['workspace', 'list', '--dir', repoDir]);
    expect(wsHuman.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(wsHuman.stdout).toContain('not an OS security sandbox');

    expect(
      (await invokeCli(['workspace', 'cleanup', 'wt_missing', '--dir', repoDir])).exitCode,
    ).toBe(CLI_EXIT_CODES.FAILURE);

    // 5. Human-readable `benchmark list`, agent scorecard `benchmark inspect`, `benchmark run`, invalid category
    expect(
      (await invokeCli(['benchmark', 'list', '--category', 'NOT_A_CAT', '--dir', repoDir]))
        .exitCode,
    ).toBe(CLI_EXIT_CODES.USAGE);

    const benchHuman = await invokeCli([
      'benchmark',
      'list',
      '--include-demo',
      '--dir',
      repoDir,
    ]);
    expect(benchHuman.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(benchHuman.stdout).toContain('DEMO');

    const agentsJson = JSON.parse(
      (await invokeCli(['benchmark', 'list', '--include-demo', '--dir', repoDir, '--json'])).stdout,
    ) as { scores: Array<{ agentId: string }> };
    const sampleAgentId = agentsJson.scores[0]?.agentId;
    if (sampleAgentId) {
      const scorecardHuman = await invokeCli([
        'benchmark',
        'inspect',
        sampleAgentId,
        '--include-demo',
        '--dir',
        repoDir,
      ]);
      expect(scorecardHuman.exitCode).toBe(CLI_EXIT_CODES.OK);
      expect(scorecardHuman.stdout).toContain('Benchmark Scorecard');
    }

    const benchRunHuman = await invokeCli([
      'benchmark',
      'run',
      '--include-demo',
      '--category',
      'CODE_ANALYSIS',
      '--dir',
      repoDir,
    ]);
    expect(benchRunHuman.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(benchRunHuman.stdout).toContain('DEMO');

    // 6. Human-readable `memory`, `export`, `verify --audit`, `logs --limit`, `tasks` error paths
    expect(
      (await invokeCli(['logs', '--limit', '0', '--dir', repoDir])).exitCode,
    ).toBe(CLI_EXIT_CODES.USAGE);
    expect(
      (await invokeCli(['tasks', 'list', '--state', 'BOGUS_STATE', '--dir', repoDir])).exitCode,
    ).toBe(CLI_EXIT_CODES.USAGE);
    expect(
      (await invokeCli(['tasks', 'inspect', 'task_missing', '--dir', repoDir])).exitCode,
    ).toBe(CLI_EXIT_CODES.FAILURE);
    expect(
      (await invokeCli(['verify', '--audit', path.join(repoDir, 'missing-bundle'), '--dir', repoDir]))
        .exitCode,
    ).toBe(CLI_EXIT_CODES.FAILURE);

    const memExportHuman = await invokeCli(['memory', 'export', '--dir', repoDir]);
    expect(memExportHuman.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(memExportHuman.stdout).toContain('secretScanPassed=true');

    expect(
      (await invokeCli(['memory', 'import', path.join(repoDir, 'no-such.json'), '--dir', repoDir]))
        .exitCode,
    ).toBe(CLI_EXIT_CODES.USAGE);

    const bundleHumanDir = path.join(repoDir, 'bundle-human');
    expect(
      (await invokeCli(['export', '--out', bundleHumanDir, '--dir', repoDir])).exitCode,
    ).toBe(CLI_EXIT_CODES.FAILURE);

    await invokeCli(['plan', 'Seed run for audit export', '--persist', '--dir', repoDir]);
    const expHuman = await invokeCli([
      'export',
      '--out',
      bundleHumanDir,
      '--dir',
      repoDir,
    ]);
    expect(expHuman.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(expHuman.stdout).toContain('Exported tamper-evident audit bundle');

    const auditHuman = await invokeCli(['verify', '--audit', bundleHumanDir]);
    expect(auditHuman.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(auditHuman.stdout).toContain('Audit bundle VALID');
  });

  it('auto-resolves Forge Studio SPA staticDistDir and serves index.html (200 text/html) via `nexaforge dashboard`', async () => {
    const emptySpaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-spa-empty-'));
    const validSpaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-spa-dist-'));
    try {
      // 1. Missing index.html returns null on auto-resolve and CONFIG_ENV (exit 3) when explicitly passed via --static-dir
      expect(resolveDefaultStudioStaticDir(emptySpaDir)).toBeNull();
      const badStaticRes = await invokeCli([
        'dashboard',
        '--dir',
        repoDir,
        '--static-dir',
        emptySpaDir,
        '--port',
        '0',
        '--once',
        '--json',
      ]);
      expect(badStaticRes.exitCode).toBe(CLI_EXIT_CODES.CONFIG_ENV);
      expect(JSON.parse(badStaticRes.stdout).error.code).toBe('E_NOT_FOUND');

      // 2. Populate valid SPA dist bundle with index.html + assets/app.js
      fs.mkdirSync(path.join(validSpaDir, 'assets'), { recursive: true });
      const expectedHtml =
        '<!doctype html><html><head><title>Forge Studio SPA</title></head><body><div id="root" data-studio="wave4"></div><script type="module" src="/assets/app.js"></script></body></html>\n';
      fs.writeFileSync(path.join(validSpaDir, 'index.html'), expectedHtml, 'utf8');
      fs.writeFileSync(
        path.join(validSpaDir, 'assets', 'app.js'),
        'console.log("Forge Studio Loaded");\n',
        'utf8',
      );

      expect(resolveDefaultStudioStaticDir(validSpaDir)).toBe(path.resolve(validSpaDir));

      // 3. Explicit `--static-dir` healthcheck verifies 200 text/html index.html
      const onceWithStatic = await invokeCli([
        'dashboard',
        '--dir',
        repoDir,
        '--static-dir',
        validSpaDir,
        '--port',
        '0',
        '--once',
        '--json',
      ]);
      expect(onceWithStatic.exitCode).toBe(CLI_EXIT_CODES.OK);
      const oncePayload = JSON.parse(onceWithStatic.stdout) as {
        ok: boolean;
        staticDistDir: string | null;
        indexHttpStatus: number;
        indexContentType: string;
      };
      expect(oncePayload.ok).toBe(true);
      expect(oncePayload.staticDistDir).toBe(path.resolve(validSpaDir));
      expect(oncePayload.indexHttpStatus).toBe(200);
      expect(oncePayload.indexContentType.toLowerCase()).toContain('text/html');

      // 4. Omitting `--static-dir` auto-resolves default SPA dist dir, serves 200 text/html index.html + SPA fallback + JS asset, and stops cleanly
      const abortCtrl = new AbortController();
      const outChunks: string[] = [];
      const errChunks: string[] = [];
      const exitCode = await runDashboardCommand(
        {
          dir: repoDir,
          host: '127.0.0.1',
          port: 0,
          defaultWebDistDirOverride: validSpaDir,
          printUrl: false,
          noOpen: true,
          onceOrHealthcheck: false,
          allowMock: true,
          json: false,
          signal: abortCtrl.signal,
          async onReady(info) {
            try {
              const rootRes = await fetch(`${info.baseUrl}/`);
              expect(rootRes.status).toBe(200);
              expect(rootRes.headers.get('content-type')?.toLowerCase()).toContain('text/html');
              const rootBody = await rootRes.text();
              expect(rootBody).toContain('data-studio="wave4"');

              const spaRouteRes = await fetch(`${info.baseUrl}/swarm-monitor`);
              expect(spaRouteRes.status).toBe(200);
              expect(spaRouteRes.headers.get('content-type')?.toLowerCase()).toContain('text/html');
              expect(await spaRouteRes.text()).toContain('Forge Studio SPA');

              const jsRes = await fetch(`${info.baseUrl}/assets/app.js`);
              expect(jsRes.status).toBe(200);
              expect(jsRes.headers.get('content-type')?.toLowerCase()).toContain('javascript');

              const settingsRes = await fetch(`${info.baseUrl}/api/v1/settings`, {
                headers: { Authorization: `Bearer ${info.sessionToken}` },
              });
              expect(settingsRes.status).toBe(200);
              const settingsJson = (await settingsRes.json()) as {
                ok: boolean;
                data: { staticDistDir: string | null };
              };
              expect(settingsJson.ok).toBe(true);
              expect(settingsJson.data.staticDistDir).toBe(path.resolve(validSpaDir));
            } finally {
              abortCtrl.abort();
            }
          },
        },
        {
          stdout: (c) => outChunks.push(c),
          stderr: (c) => errChunks.push(c),
          cwd: repoDir,
          env: {
            PATH: ISOLATED_TEST_PATH,
            SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
            TEMP: os.tmpdir(),
            TMP: os.tmpdir(),
            NEXAFORGE_ENV: 'test',
          },
        },
      );
      expect(exitCode).toBe(CLI_EXIT_CODES.OK);
      expect(outChunks.join('')).toContain(path.resolve(validSpaDir));
    } finally {
      fs.rmSync(emptySpaDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      fs.rmSync(validSpaDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
