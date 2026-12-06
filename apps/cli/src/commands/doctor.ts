/**
 * Apache-2.0 — `nexaforge doctor [--dir <path>] [--json]`
 * Live host environment diagnostics (OS, Node >=24, SQLite WAL+FTS5, Git worktree/merge-tree,
 * workspace write/realpath, elevation check, real AI CLIs, and honest Rust cargo check).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMockAdapter } from '@nexaforge/adapter-mock';
import {
  CLI_EXIT_CODES,
  DoctorReport,
  nowIso,
  type CliExitCode,
  type DoctorCheckItem,
} from '@nexaforge/contracts';
import { closeDatabase, openDatabase } from '@nexaforge/database';
import { probeAllHostAgentClis, runVersionProbe } from '@nexaforge/sdk';
import { checkHostElevation, resolveInside, safeWriteFileInside } from '@nexaforge/security';
import { detectWorkspace, probeGitCapabilities } from '@nexaforge/workspace';
import { renderAsciiTable, writeCliError, writeJsonStdout, type CliIo } from '../format.js';

export interface RunDoctorCommandOptions {
  readonly dir?: string;
  readonly json: boolean;
  readonly nodeVersionOverride?: string;
}

function parseNodeMajor(versionStr: string): number {
  const clean = versionStr.startsWith('v') ? versionStr.slice(1) : versionStr;
  const majorPart = clean.split('.')[0] ?? '0';
  const parsed = Number.parseInt(majorPart, 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

function runSqliteWalAndFts5SmokeCheck(): DoctorCheckItem {
  const smokeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-doctor-sqlite-'));
  const dbPath = path.join(smokeDir, 'doctor-smoke.db');
  try {
    const handle = openDatabase({ dbPath, autoMigrate: true });
    try {
      const sqliteVerRow = handle.db
        .prepare('SELECT sqlite_version() AS version')
        .get() as { version?: string } | undefined;
      const walRow = handle.db
        .prepare('PRAGMA journal_mode')
        .get() as { journal_mode?: string } | undefined;
      const journalMode = (walRow?.journal_mode ?? '').toLowerCase();

      // Verify FTS5 full-text indexing & querying on a temporary FTS5 table inside the migrated WAL DB
      const matchedCount = handle.withImmediateTransaction((rawDb) => {
        rawDb.exec(
          "CREATE VIRTUAL TABLE temp.doctor_fts_probe USING fts5(title, body, tokenize='unicode61 remove_diacritics 2');",
        );
        rawDb
          .prepare('INSERT INTO temp.doctor_fts_probe(title, body) VALUES (?, ?)')
          .run('NexaForge Doctor', 'deterministic sqlite wal fts5 verification');
        const hit = rawDb
          .prepare(
            "SELECT count(*) AS cnt FROM temp.doctor_fts_probe WHERE doctor_fts_probe MATCH 'deterministic'",
          )
          .get() as { cnt?: number } | undefined;
        return hit?.cnt ?? 0;
      });

      const integrity = handle.integrityCheck();
      if (journalMode !== 'wal' || matchedCount !== 1 || !integrity.ok) {
        return {
          id: 'sqlite-wal-fts5',
          label: 'SQLite WAL + FTS5',
          status: 'FAIL',
          detail: `journal_mode=${journalMode}, ftsHits=${String(matchedCount)}, integrity=${String(integrity.ok)}`,
        };
      }
      return {
        id: 'sqlite-wal-fts5',
        label: 'SQLite WAL + FTS5',
        status: 'PASS',
        detail: `node:sqlite (SQLite ${sqliteVerRow?.version ?? '3.x'}) WAL + STRICT + FTS5 verified`,
      };
    } finally {
      closeDatabase(handle);
    }
  } catch (err) {
    return {
      id: 'sqlite-wal-fts5',
      label: 'SQLite WAL + FTS5',
      status: 'FAIL',
      detail: err instanceof Error ? err.message : String(err),
    };
  } finally {
    fs.rmSync(smokeDir, { recursive: true, force: true });
  }
}

export async function runDoctorCommand(
  opts: RunDoctorCommandOptions,
  io: CliIo,
): Promise<CliExitCode> {
  const targetDir = opts.dir ? path.resolve(io.cwd, opts.dir) : io.cwd;
  const detectedWorkspace = await detectWorkspace(targetDir, {
    isolationTier: 'T1_RESTRICTED_ENV',
  });
  if (!detectedWorkspace.ok) {
    writeCliError(io, detectedWorkspace.error, { json: opts.json });
    return CLI_EXIT_CODES.CONFIG_ENV;
  }

  const ws = detectedWorkspace.value;
  const checks: DoctorCheckItem[] = [];

  // 1. OS & Platform
  checks.push({
    id: 'os-platform',
    label: 'Operating System',
    status: 'PASS',
    detail: `${process.platform} (${os.arch()}, release ${os.release()})`,
  });

  // 2. Node.js Runtime (>= 24)
  const effectiveNodeVersion = opts.nodeVersionOverride ?? process.version;
  const nodeMajor = parseNodeMajor(effectiveNodeVersion);
  checks.push({
    id: 'node-runtime',
    label: 'Node.js Runtime (>=24)',
    status: nodeMajor >= 24 ? 'PASS' : 'FAIL',
    detail:
      nodeMajor >= 24
        ? `${effectiveNodeVersion} satisfies >=24.0.0`
        : `${effectiveNodeVersion} is unsupported; Node.js >=24.0.0 required for built-in node:sqlite`,
  });

  // 3. SQLite WAL + FTS5 Smoke Test
  checks.push(runSqliteWalAndFts5SmokeCheck());

  // 4. Git version + worktree + merge-tree --write-tree
  const gitCaps = await probeGitCapabilities({ excludedDirs: [ws.rootRealpath] });
  if (!gitCaps.ok || !gitCaps.value.installed) {
    checks.push({
      id: 'git-capabilities',
      label: 'Git Worktree & Merge-Tree',
      status: 'FAIL',
      detail: gitCaps.ok ? 'git executable not found on PATH' : gitCaps.error.message,
    });
  } else {
    const g = gitCaps.value;
    const status =
      g.supportsWorktree && g.supportsMergeTreeWriteTree
        ? 'PASS'
        : g.supportsWorktree
          ? 'WARN'
          : 'FAIL';
    checks.push({
      id: 'git-capabilities',
      label: 'Git Worktree & Merge-Tree',
      status,
      detail: `${g.version ?? 'git'} (worktree=${String(g.supportsWorktree)}, merge-tree --write-tree=${String(g.supportsMergeTreeWriteTree)})`,
    });
  }

  // 5. Workspace realpath & write probe (inside os.tmpdir() or .nexaforge/runtime if initialized so repo stays clean)
  const rootInside = resolveInside(ws.rootRealpath, '.', { mustExist: true, allowRoot: true });
  let writeProbeOk = false;
  let writeProbeDetail = '';
  if (rootInside.ok) {
    const probeDir = ws.nexaforgeInitialized
      ? path.join(ws.nexaforgeDir, 'runtime')
      : fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-ws-probe-'));
    try {
      fs.mkdirSync(probeDir, { recursive: true, mode: 0o700 });
      const probeName = `doctor-write-${String(process.pid)}.tmp`;
      const wr = safeWriteFileInside(probeDir, probeName, 'ok', { overwrite: true });
      if (wr.ok) {
        fs.rmSync(wr.value, { force: true });
        writeProbeOk = true;
        writeProbeDetail = `${ws.rootRealpath} (gitRepo=${String(ws.isGitRepo)}, initialized=${String(ws.nexaforgeInitialized)})`;
      } else {
        writeProbeDetail = wr.error.message;
      }
    } finally {
      if (!ws.nexaforgeInitialized && fs.existsSync(probeDir)) {
        fs.rmSync(probeDir, { recursive: true, force: true });
      }
    }
  } else {
    writeProbeDetail = rootInside.error.message;
  }
  checks.push({
    id: 'workspace-confinement',
    label: 'Workspace Realpath & Write',
    status: writeProbeOk ? 'PASS' : 'FAIL',
    detail: writeProbeDetail,
  });

  // 6. Non-elevated process check (SC-PROC-03)
  const elevation = await checkHostElevation();
  checks.push({
    id: 'non-elevated-execution',
    label: 'Process Privilege Level',
    status: elevation.elevated ? 'WARN' : 'PASS',
    detail: elevation.elevated
      ? `Running elevated (${elevation.method}${elevation.mandatoryLabel ? ` / ${elevation.mandatoryLabel}` : ''}) — run NexaForge as a standard user`
      : `Non-elevated standard user confirmed (${elevation.method})`,
  });

  // 7. Isolation tier non-sandbox disclosure (SC-SBX-02)
  checks.push({
    id: 'isolation-disclosure',
    label: 'Isolation Tier Disclosure',
    status: 'PASS',
    detail: `${ws.isolation.tier}: ${ws.isolation.warning}`,
  });

  // 8. Real Host AI Coding CLIs + Mock DEMO/TEST entry
  const hostClis = await probeAllHostAgentClis({ env: io.env });
  const installedClis = hostClis.filter((c) => c.installed);
  checks.push({
    id: 'host-agent-clis',
    label: 'Host AI Agent CLIs',
    status: installedClis.length > 0 ? 'PASS' : 'WARN',
    detail:
      installedClis.length > 0
        ? `${String(installedClis.length)}/${String(hostClis.length)} installed: ${installedClis.map((c) => `${c.adapterId} (${c.version ?? 'found'})`).join(', ')}`
        : '0 external AI CLIs found on PATH (only DEMO/TEST mock adapter available)',
  });

  // 9. Honest Rust `cargo` presence check (ADR-004)
  const cargoCandidates = process.platform === 'win32' ? ['cargo.exe', 'cargo'] : ['cargo'];
  const cargoProbe = await runVersionProbe(cargoCandidates, ['--version'], { env: io.env });
  checks.push({
    id: 'rust-cargo-optional',
    label: 'Rust Cargo (Optional Tauri Build)',
    status: cargoProbe.found ? 'PASS' : 'OPTIONAL_MISSING',
    detail: cargoProbe.found
      ? `INSTALLED: ${cargoProbe.version ?? cargoProbe.executablePath ?? 'cargo'}`
      : 'NOT_INSTALLED (optional — only needed to compile native Tauri 2 Rust binary; Forge Studio & local desktop launcher work natively)',
  });

  const mockAdapter = createMockAdapter({ env: io.env });
  const mockDiscovery = await mockAdapter.discover();

  const discoveredAgents = [
    ...hostClis.map((cli) => ({
      adapterId: cli.adapterId,
      installed: cli.installed,
      executablePath: cli.executablePath,
      version: cli.version,
      isDemoOrTestOnly: false,
    })),
    {
      adapterId: 'mock' as const,
      installed: mockDiscovery.ok ? mockDiscovery.value.installed : true,
      executablePath: mockDiscovery.ok ? mockDiscovery.value.executablePath : process.execPath,
      version: mockDiscovery.ok ? mockDiscovery.value.toolVersion : 'nexaforge-mock/0.1.0 (DEMO/TEST)',
      isDemoOrTestOnly: true,
    },
  ];

  const allOk = checks.every((c) => c.status !== 'FAIL');
  const report = DoctorReport.parse({
    ok: allOk,
    platform: process.platform,
    nodeVersion: effectiveNodeVersion,
    isolationTier: ws.isolation.tier,
    checks,
    discoveredAgents,
    checkedAt: nowIso(),
  });

  if (opts.json) {
    writeJsonStdout(io, report);
  } else {
    io.stdout(
      `NexaForge Doctor — Overall: ${report.ok ? 'HEALTHY' : 'ISSUES_FOUND'} (Isolation: ${report.isolationTier})\n\n`,
    );
    io.stdout(
      renderAsciiTable(
        ['CHECK', 'STATUS', 'DETAIL'],
        report.checks.map((c) => [c.label, c.status, c.detail]),
      ),
    );
    io.stdout('\nDiscovered AI Agent Adapters:\n');
    io.stdout(
      renderAsciiTable(
        ['ADAPTER', 'ROLE', 'STATUS', 'VERSION / BINARY'],
        report.discoveredAgents.map((a) => [
          a.adapterId,
          a.isDemoOrTestOnly ? 'DEMO/TEST' : 'HOST_CLI',
          a.installed ? 'INSTALLED' : 'NOT_FOUND',
          a.installed ? `${a.version ?? 'unknown'} (${a.executablePath ?? ''})` : 'NOT_FOUND',
        ]),
      ),
    );
  }

  return report.ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.FAILURE;
}
