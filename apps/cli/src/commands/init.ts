/**
 * Apache-2.0 — `nexaforge init [--dir <path>] [--force] [--json]`
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  CLI_EXIT_CODES,
  createNexaError,
  InitResult,
  newId,
  nowIso,
  type CliExitCode,
} from '@nexaforge/contracts';
import { closeDatabase, openDatabase, ProjectRepository } from '@nexaforge/database';
import { safeWriteFileInside } from '@nexaforge/security';
import { createNoopLogger } from '@nexaforge/telemetry';
import { detectWorkspace } from '@nexaforge/workspace';
import { sanitizeCell, writeCliError, writeJsonStdout, type CliIo } from '../format.js';

const NEXAFORGE_LOCAL_GITIGNORE_ENTRIES = [
  '# NexaForge local runtime & database artifacts (auto-managed by nexaforge init)',
  'state/',
  'worktrees/',
  'runtime/',
  'artifacts/',
  'logs/',
  'cache/',
  '*.db',
  '*.db-wal',
  '*.db-shm',
  'session.token',
] as const;

function ensureLocalNexaforgeGitignore(nexaforgeDir: string): void {
  const gitignorePath = path.join(nexaforgeDir, '.gitignore');
  let existing = '';
  if (fs.existsSync(gitignorePath)) {
    existing = fs.readFileSync(gitignorePath, 'utf8');
  }
  const existingLines = new Set(existing.split(/\r?\n/).map((line) => line.trim()));
  const toAppend: string[] = [];
  for (const entry of NEXAFORGE_LOCAL_GITIGNORE_ENTRIES) {
    if (!existingLines.has(entry)) {
      toAppend.push(entry);
    }
  }
  if (toAppend.length > 0) {
    const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
    const updated = `${existing}${prefix}${toAppend.join('\n')}\n`;
    safeWriteFileInside(nexaforgeDir, '.gitignore', updated, { overwrite: true });
  }
}

export interface RunInitCommandOptions {
  readonly dir?: string;
  readonly force: boolean;
  readonly json: boolean;
}

export async function runInitCommand(
  opts: RunInitCommandOptions,
  io: CliIo,
): Promise<CliExitCode> {
  const log = createNoopLogger('cli:init');
  const targetDir = opts.dir ? path.resolve(io.cwd, opts.dir) : io.cwd;

  const detected = await detectWorkspace(targetDir, { isolationTier: 'T1_RESTRICTED_ENV' });
  if (!detected.ok) {
    writeCliError(io, detected.error, { json: opts.json });
    return CLI_EXIT_CODES.CONFIG_ENV;
  }

  const ws = detected.value;
  const rootRealpath = ws.rootRealpath;
  const nexaforgeDir = path.join(rootRealpath, '.nexaforge');
  const configPath = path.join(nexaforgeDir, 'config.json');
  const stateDir = path.join(nexaforgeDir, 'state');
  const runtimeDir = path.join(nexaforgeDir, 'runtime');
  const worktreesDir = path.join(nexaforgeDir, 'worktrees');
  const databasePath = path.join(stateDir, 'nexaforge.db');

  if (fs.existsSync(configPath) && !opts.force) {
    const alreadyErr = createNexaError(
      'E_VALIDATION',
      `NexaForge is already initialized at '${configPath}'. Pass --force to re-initialize cleanly.`,
      { retriable: false, details: { configPath } },
    );
    writeCliError(io, alreadyErr, { json: opts.json });
    return CLI_EXIT_CODES.CONFIG_ENV;
  }

  fs.mkdirSync(nexaforgeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(worktreesDir, { recursive: true, mode: 0o700 });

  ensureLocalNexaforgeGitignore(nexaforgeDir);

  const createdAt = nowIso();
  const defaultBranch = ws.currentBranch ?? (ws.isGitRepo ? 'main' : null);
  const projectName = path.basename(rootRealpath) || 'nexaforge-project';

  let persistedProjectId: string = newId('proj');
  const db = openDatabase({ dbPath: databasePath, autoMigrate: true });
  try {
    const projectRepo = new ProjectRepository(db);
    const upserted = projectRepo.upsertProject({
      id: persistedProjectId,
      name: projectName,
      rootRealpath,
      defaultBranch: defaultBranch ?? 'main',
      isolationTier: 'T1_RESTRICTED_ENV',
      nowIso: createdAt,
    });
    persistedProjectId = upserted.id;
  } finally {
    closeDatabase(db);
  }

  const configObject = {
    schemaVersion: 1,
    projectId: persistedProjectId,
    projectName,
    rootDir: rootRealpath,
    isGitRepo: ws.isGitRepo,
    defaultBranch,
    isolationTier: 'T1_RESTRICTED_ENV',
    isolationDisclaimer: ws.isolation.warning,
    telemetryEnabled: false,
    studio: {
      host: '127.0.0.1',
      port: 7420,
    },
    createdAt,
    updatedAt: createdAt,
  };

  const configWrite = safeWriteFileInside(
    nexaforgeDir,
    'config.json',
    `${JSON.stringify(configObject, null, 2)}\n`,
    { overwrite: true },
  );
  if (!configWrite.ok) {
    writeCliError(io, configWrite.error, { json: opts.json });
    return CLI_EXIT_CODES.CONFIG_ENV;
  }

  log.info('Initialized NexaForge workspace', { projectId: persistedProjectId, rootRealpath });

  const result = InitResult.parse({
    projectId: persistedProjectId,
    rootDir: rootRealpath,
    configPath,
    databasePath,
    isGitRepo: ws.isGitRepo,
    defaultBranch,
    isolationTier: 'T1_RESTRICTED_ENV',
    createdAt,
  });

  if (opts.json) {
    writeJsonStdout(io, result);
  } else {
    io.stdout(
      [
        `Initialized NexaForge project ${sanitizeCell(result.projectId)}`,
        `  Root directory : ${sanitizeCell(result.rootDir)}`,
        `  Git repository : ${result.isGitRepo ? `yes (branch: ${result.defaultBranch ?? 'detached'})` : 'no (standalone directory)'}`,
        `  Config file    : ${sanitizeCell(result.configPath)}`,
        `  SQLite WAL DB  : ${sanitizeCell(result.databasePath)}`,
        `  Isolation tier : ${result.isolationTier} (working-copy separation only — NOT an OS security sandbox)`,
        '',
      ].join('\n'),
    );
  }

  return CLI_EXIT_CODES.OK;
}
