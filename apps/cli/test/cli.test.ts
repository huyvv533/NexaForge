/**
 * Apache-2.0 — Real SQLite + real Git + real host probe integration tests for @nexaforge/cli
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CLI_EXIT_CODES,
  DoctorReport,
  InitResult,
} from '@nexaforge/contracts';
import { closeDatabase, openDatabase, ProjectRepository } from '@nexaforge/database';
import {
  createDefaultCliIo,
  NEXAFORGE_CLI_VERSION,
  renderAsciiTable,
  runCli,
  runDoctorCommand,
  type CliIo,
} from '../src/index.js';

interface CapturedCliRun {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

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
    env: opts?.env ?? process.env,
  };
  const exitCode = await runCli(argv, io);
  return {
    exitCode,
    stdout: outChunks.join(''),
    stderr: errChunks.join(''),
  };
}

function createTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-cli-git-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'NexaForge Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@nexaforge.local'], {
    cwd: dir,
    stdio: 'ignore',
  });
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Sample Repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

describe('@nexaforge/cli — help, version, and strict usage validation (exit 2)', () => {
  it('prints version and Wave 1-only help cleanly with exit code 0', async () => {
    const ver = await invokeCli(['--version']);
    expect(ver.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(ver.stdout.trim()).toBe(NEXAFORGE_CLI_VERSION);

    const verJson = await invokeCli(['--version', '--json']);
    expect(verJson.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(verJson.stdout)).toEqual({
      name: '@nexaforge/cli',
      version: NEXAFORGE_CLI_VERSION,
    });

    const help = await invokeCli(['--help']);
    expect(help.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(help.stdout).toContain('init');
    expect(help.stdout).toContain('doctor');
    expect(help.stdout).toContain('agents list');
    expect(help.stdout).toContain('agents check');
    // Directive §15: all 18 canonical Wave 3 CLI commands are advertised in --help
    for (const cmd of [
      'init',
      'doctor',
      'agents list',
      'agents check',
      'plan',
      'run',
      'status',
      'tasks list',
      'tasks inspect',
      'logs',
      'verify',
      'resume',
      'cancel',
      'benchmark',
      'memory',
      'skills',
      'workflows',
      'dashboard',
    ]) {
      expect(help.stdout).toContain(cmd);
    }

    expect((await invokeCli(['init', '--help'])).exitCode).toBe(CLI_EXIT_CODES.OK);
    expect((await invokeCli(['doctor', '--help'])).exitCode).toBe(CLI_EXIT_CODES.OK);
    expect((await invokeCli(['agents', '--help'])).exitCode).toBe(CLI_EXIT_CODES.OK);
    expect((await invokeCli(['agents', 'list', '--help'])).exitCode).toBe(CLI_EXIT_CODES.OK);
    expect((await invokeCli(['agents', 'check', '--help'])).exitCode).toBe(CLI_EXIT_CODES.OK);

    const defaultIo = createDefaultCliIo();
    expect(typeof defaultIo.cwd).toBe('string');
    const table = renderAsciiTable(['A', 'BB'], [['1', '222']]);
    expect(table).toContain('A  BB');
  });

  it('returns exit code 2 (USAGE) on missing/unknown commands, unknown flags, or extra args', async () => {
    expect((await invokeCli([])).exitCode).toBe(CLI_EXIT_CODES.USAGE);

    const unknownFlag = await invokeCli(['doctor', '--unknown-flag', '--json']);
    expect(unknownFlag.exitCode).toBe(CLI_EXIT_CODES.USAGE);
    const errPayload = JSON.parse(unknownFlag.stdout) as { ok: boolean; error: { code: string } };
    expect(errPayload.ok).toBe(false);
    expect(errPayload.error.code).toBe('E_VALIDATION');

    expect((await invokeCli(['bogus-cmd'])).exitCode).toBe(CLI_EXIT_CODES.USAGE);
    expect((await invokeCli(['init', 'extra-arg'])).exitCode).toBe(CLI_EXIT_CODES.USAGE);
    expect((await invokeCli(['doctor', 'extra-arg'])).exitCode).toBe(CLI_EXIT_CODES.USAGE);
    expect((await invokeCli(['agents'])).exitCode).toBe(CLI_EXIT_CODES.USAGE);
    expect((await invokeCli(['agents', 'bogus'])).exitCode).toBe(CLI_EXIT_CODES.USAGE);
    expect((await invokeCli(['agents', 'list', 'extra'])).exitCode).toBe(CLI_EXIT_CODES.USAGE);
    expect((await invokeCli(['agents', 'check', 'codex', 'extra'])).exitCode).toBe(
      CLI_EXIT_CODES.USAGE,
    );
    expect((await invokeCli(['agents', 'check', 'invalid-agent-id', '--json'])).exitCode).toBe(
      CLI_EXIT_CODES.USAGE,
    );
  });
});

describe('@nexaforge/cli — `init`, `doctor`, `agents list`, and `agents check`', () => {
  let tempGitDir = '';
  let tempPlainDir = '';

  beforeEach(() => {
    tempGitDir = createTempGitRepo();
    tempPlainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-cli-plain-'));
  });

  afterEach(() => {
    if (tempGitDir && fs.existsSync(tempGitDir)) {
      fs.rmSync(tempGitDir, { recursive: true, force: true });
    }
    if (tempPlainDir && fs.existsSync(tempPlainDir)) {
      fs.rmSync(tempPlainDir, { recursive: true, force: true });
    }
  });

  it('`nexaforge init` creates config.json, SQLite WAL DB, and .nexaforge/.gitignore; enforces --force', async () => {
    const res = await invokeCli(['init', '--dir', tempGitDir, '--json']);
    expect(res.exitCode).toBe(CLI_EXIT_CODES.OK);

    const parsed = InitResult.parse(JSON.parse(res.stdout));
    expect(parsed.isGitRepo).toBe(true);
    expect(parsed.defaultBranch).toBe('main');
    expect(parsed.isolationTier).toBe('T1_RESTRICTED_ENV');
    expect(fs.existsSync(parsed.configPath)).toBe(true);
    expect(fs.existsSync(parsed.databasePath)).toBe(true);

    const localGitignore = fs.readFileSync(
      path.join(parsed.rootDir, '.nexaforge', '.gitignore'),
      'utf8',
    );
    expect(localGitignore).toContain('state/');
    expect(localGitignore).toContain('worktrees/');
    expect(localGitignore).toContain('runtime/');

    // Independent SQLite oracle verification
    const db = openDatabase({ dbPath: parsed.databasePath, readonly: true, autoMigrate: false });
    try {
      const repo = new ProjectRepository(db);
      const projectRow = repo.getProjectById(parsed.projectId);
      expect(projectRow).toBeDefined();
      expect(projectRow?.defaultBranch).toBe('main');
    } finally {
      closeDatabase(db);
    }

    // Second init without --force exits 3 (CONFIG_ENV)
    const dup = await invokeCli(['init', '--dir', tempGitDir]);
    expect(dup.exitCode).toBe(CLI_EXIT_CODES.CONFIG_ENV);
    expect(dup.stderr).toContain('--force');

    // Re-init with --force exits 0 and preserves projectId
    const forced = await invokeCli(['init', '--dir', tempGitDir, '--force', '--json']);
    expect(forced.exitCode).toBe(CLI_EXIT_CODES.OK);
    const forcedResult = InitResult.parse(JSON.parse(forced.stdout));
    expect(forcedResult.projectId).toBe(parsed.projectId);

    // Human-readable init on non-git directory
    const plainHuman = await invokeCli(['init', '--dir', tempPlainDir]);
    expect(plainHuman.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(plainHuman.stdout).toContain('Initialized NexaForge project');

    // Non-existent target directory exits 3 (CONFIG_ENV)
    const badDir = await invokeCli([
      'init',
      '--dir',
      path.join(tempPlainDir, 'does-not-exist'),
      '--json',
    ]);
    expect(badDir.exitCode).toBe(CLI_EXIT_CODES.CONFIG_ENV);
  });

  it('`nexaforge doctor` runs live diagnostics and emits schema-valid DoctorReport', async () => {
    await invokeCli(['init', '--dir', tempGitDir, '--json']);

    const jsonDoc = await invokeCli(['doctor', '--dir', tempGitDir, '--json']);
    expect(jsonDoc.exitCode).toBe(CLI_EXIT_CODES.OK);

    const report = DoctorReport.parse(JSON.parse(jsonDoc.stdout));
    expect(report.ok).toBe(true);
    expect(report.checks.some((c) => c.id === 'sqlite-wal-fts5' && c.status === 'PASS')).toBe(true);
    expect(report.checks.some((c) => c.id === 'git-capabilities' && c.status === 'PASS')).toBe(
      true,
    );
    expect(report.checks.some((c) => c.id === 'rust-cargo-optional')).toBe(true);

    const mockEntry = report.discoveredAgents.find((a) => a.adapterId === 'mock');
    expect(mockEntry).toBeDefined();
    expect(mockEntry?.isDemoOrTestOnly).toBe(true);

    // Human-readable output
    const humanDoc = await invokeCli(['doctor', '--dir', tempPlainDir]);
    expect(humanDoc.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(humanDoc.stdout).toContain('NexaForge Doctor');

    // Simulated unsupported Node < 24 -> exit 1 (FAILURE)
    const outChunks: string[] = [];
    const errChunks: string[] = [];
    const failCode = await runDoctorCommand(
      { dir: tempPlainDir, json: true, nodeVersionOverride: 'v20.11.0' },
      {
        stdout: (c) => outChunks.push(c),
        stderr: (c) => errChunks.push(c),
        cwd: tempPlainDir,
        env: { PATH: '' },
      },
    );
    expect(failCode).toBe(CLI_EXIT_CODES.FAILURE);
    const failedReport = DoctorReport.parse(JSON.parse(outChunks.join('')));
    expect(failedReport.ok).toBe(false);

    // Invalid directory -> exit 3 (CONFIG_ENV)
    const badDoc = await invokeCli([
      'doctor',
      '--dir',
      path.join(tempPlainDir, 'missing-dir'),
      '--json',
    ]);
    expect(badDoc.exitCode).toBe(CLI_EXIT_CODES.CONFIG_ENV);
  });

  it('`nexaforge agents list` & `agents check` inspect real CLIs and label mock DEMO/TEST', async () => {
    const listDefault = await invokeCli(['agents', 'list', '--json'], {
      env: { ...process.env, NEXAFORGE_ENV: 'production' },
    });
    expect(listDefault.exitCode).toBe(CLI_EXIT_CODES.OK);
    const parsedDefault = JSON.parse(listDefault.stdout) as {
      includeMock: boolean;
      agents: Array<{ adapterId: string; isDemoOrTestOnly: boolean }>;
    };
    expect(parsedDefault.includeMock).toBe(false);
    expect(parsedDefault.agents).toHaveLength(7);
    expect(parsedDefault.agents.some((a) => a.adapterId === 'mock')).toBe(false);

    const listWithMock = await invokeCli(['agents', 'list', '--include-mock', '--json'], {
      env: { ...process.env, NEXAFORGE_ENV: 'production' },
    });
    expect(listWithMock.exitCode).toBe(CLI_EXIT_CODES.OK);
    const parsedWithMock = JSON.parse(listWithMock.stdout) as {
      includeMock: boolean;
      agents: Array<{ adapterId: string; label: string; isDemoOrTestOnly: boolean }>;
    };
    expect(parsedWithMock.includeMock).toBe(true);
    expect(parsedWithMock.agents).toHaveLength(8);
    const mockItem = parsedWithMock.agents.find((a) => a.adapterId === 'mock');
    expect(mockItem?.label).toBe('DEMO/TEST');
    expect(mockItem?.isDemoOrTestOnly).toBe(true);

    // Human-readable agents list
    const listHuman = await invokeCli(['agents', 'list']);
    expect(listHuman.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(listHuman.stdout).toContain('--include-mock');

    // Check mock when blocked by production guard -> exit 1 (FAILURE)
    const checkMockBlocked = await invokeCli(['agents', 'check', 'mock', '--json'], {
      env: { PATH: '', NEXAFORGE_ENV: 'production' },
    });
    expect(checkMockBlocked.exitCode).toBe(CLI_EXIT_CODES.FAILURE);

    // Check mock with --include-mock -> exit 0 (HEALTHY DEMO/TEST)
    const checkMockAllowed = await invokeCli(
      ['agents', 'check', 'mock', '--include-mock', '--json'],
      { env: { PATH: '', NEXAFORGE_ENV: 'production' } },
    );
    expect(checkMockAllowed.exitCode).toBe(CLI_EXIT_CODES.OK);

    // Check all with empty PATH and no --include-mock -> exit 1 (0 healthy host CLIs)
    const checkAllEmpty = await invokeCli(['agents', 'check'], {
      env: { PATH: '', NEXAFORGE_ENV: 'production' },
    });
    expect(checkAllEmpty.exitCode).toBe(CLI_EXIT_CODES.FAILURE);
    expect(checkAllEmpty.stdout).toContain('DEMO/TEST');

    // Check all with --include-mock -> exit 0
    const checkAllWithMock = await invokeCli(['agents', 'check', '--include-mock', '--json'], {
      env: { PATH: '', NEXAFORGE_ENV: 'production' },
    });
    expect(checkAllWithMock.exitCode).toBe(CLI_EXIT_CODES.OK);

    // Human single-agent check
    const singleHuman = await invokeCli(['agents', 'check', 'mock', '--include-mock'], {
      env: { PATH: '', NEXAFORGE_ENV: 'production' },
    });
    expect(singleHuman.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(singleHuman.stdout).toContain('DEMO/TEST');

    // Single host CLI check for uninstalled claude-code -> exit 1 (FAILURE)
    const missingHost = await invokeCli(['agents', 'check', 'claude-code', '--json'], {
      env: { PATH: '', NEXAFORGE_ENV: 'production' },
    });
    expect(missingHost.exitCode).toBe(CLI_EXIT_CODES.FAILURE);
  });

  it('executes compiled `apps/cli/dist/bin.js` as a standalone Node subprocess outside Vitest', () => {
    const cliDistBin = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../dist/bin.js',
    );
    expect(fs.existsSync(cliDistBin)).toBe(true);

    const stdout = execFileSync(
      process.execPath,
      ['--no-warnings', cliDistBin, 'doctor', '--dir', tempGitDir, '--json'],
      {
        cwd: tempGitDir,
        encoding: 'utf8',
      },
    );
    const parsedReport = DoctorReport.parse(JSON.parse(stdout));
    expect(parsedReport.ok).toBe(true);
    expect(parsedReport.checks.some((c) => c.id === 'sqlite-wal-fts5' && c.status === 'PASS')).toBe(
      true,
    );

    const linkedWorkflowsPkg = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../node_modules/@nexaforge/workflows',
    );
    if (fs.existsSync(linkedWorkflowsPkg)) {
      const wfStdout = execFileSync(
        process.execPath,
        ['--no-warnings', cliDistBin, 'workflows', 'list', '--json'],
        {
          cwd: tempGitDir,
          encoding: 'utf8',
        },
      );
      const wfParsed = JSON.parse(wfStdout) as { count: number };
      expect(wfParsed.count).toBeGreaterThanOrEqual(10);
    }
  });
});
