/**
 * Apache-2.0 — `nexaforge verify [<taskId-or-runId>] [--audit <bundleOrDbPath>] [--json]`
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  CLI_EXIT_CODES,
  createNexaError,
  nowIso,
  type CliExitCode,
  type VerificationReport,
} from '@nexaforge/contracts';
import { verifyAuditBundle } from '@nexaforge/core';
import { closeDatabase, EventStore, openDatabase } from '@nexaforge/database';
import { VerificationRepository } from '@nexaforge/verifier';
import { openCliProjectContext } from '../context.js';
import { renderAsciiTable, writeCliError, writeJsonStdout, type CliIo } from '../format.js';

export interface RunVerifyCommandOptions {
  readonly dir?: string;
  readonly targetId?: string;
  readonly auditPath?: string;
  readonly json: boolean;
}

export async function runVerifyCommand(
  opts: RunVerifyCommandOptions,
  io: CliIo,
): Promise<CliExitCode> {
  // Mode 1: `--audit <bundleDirOrSqliteDb>` tamper-evident audit verification
  if (opts.auditPath !== undefined) {
    const resolvedTarget = path.resolve(io.cwd, opts.auditPath);
    if (!fs.existsSync(resolvedTarget)) {
      writeCliError(
        io,
        createNexaError('E_NOT_FOUND', `Audit target '${resolvedTarget}' does not exist`),
        { json: opts.json },
      );
      return CLI_EXIT_CODES.FAILURE;
    }

    const stat = fs.statSync(resolvedTarget);
    if (stat.isFile() && resolvedTarget.endsWith('.db')) {
      const db = openDatabase({ dbPath: resolvedTarget, readonly: true, autoMigrate: false });
      try {
        const store = new EventStore(db);
        const chainRes = store.verifyEventChain();
        const report = {
          mode: 'SQLITE_EVENT_CHAIN' as const,
          target: resolvedTarget,
          valid: chainRes.valid,
          checkedEvents: chainRes.totalEvents,
          brokenAtSeq: chainRes.brokenAtSeq,
          reason: chainRes.reason,
          verifiedAt: nowIso(),
        };
        if (opts.json) {
          writeJsonStdout(io, report);
        } else {
          io.stdout(
            chainRes.valid
              ? `SQLite event hash-chain VALID (${String(chainRes.totalEvents)} events verified).\n`
              : `SQLite event hash-chain BROKEN at seq ${String(chainRes.brokenAtSeq)}: ${chainRes.reason ?? 'tampered'}\n`,
          );
        }
        return chainRes.valid ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.FAILURE;
      } finally {
        closeDatabase(db);
      }
    }

    const bundleDir = stat.isDirectory() ? resolvedTarget : path.dirname(resolvedTarget);
    const verified = verifyAuditBundle(bundleDir);
    if (!verified.ok) {
      writeCliError(io, verified.error, { json: opts.json });
      return CLI_EXIT_CODES.FAILURE;
    }

    const out = {
      mode: 'AUDIT_BUNDLE' as const,
      bundleDir,
      ...verified.value,
      verifiedAt: nowIso(),
    };
    if (opts.json) {
      writeJsonStdout(io, out);
    } else {
      io.stdout(
        `Audit bundle VALID (${String(verified.value.checkedEvents)} events, ${String(verified.value.checkedEvidenceFiles)} evidence files verified).\n`,
      );
    }
    return verified.value.valid ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.FAILURE;
  }

  // Mode 2: Inspect persisted 8-Gate VerificationReport(s) for a task or workflow run
  const ctxRes = await openCliProjectContext(io, {
    ...(opts.dir !== undefined ? { dir: opts.dir } : {}),
    autoInitializeDb: false,
  });
  if (!ctxRes.ok) {
    writeCliError(io, ctxRes.error.error, { json: opts.json });
    return ctxRes.error.exitCode;
  }

  const ctx = ctxRes.value;
  try {
    const verRepo = new VerificationRepository(ctx.db);
    const target = opts.targetId ?? ctx.repos.runs.listRuns(ctx.project.id)[0]?.id;

    if (!target) {
      writeCliError(
        io,
        createNexaError('E_NOT_FOUND', 'No taskId or workflowRunId found to verify'),
        { json: opts.json },
      );
      return CLI_EXIT_CODES.FAILURE;
    }

    let reports: VerificationReport[] = [];
    if (target.startsWith('task_') || ctx.repos.tasks.getTaskById(target)) {
      const latest = verRepo.getLatestVerificationByTask(target);
      if (latest) reports = [latest];
    } else {
      const tasks = ctx.repos.tasks.listTasksByRun(target);
      for (const t of tasks) {
        const latest = verRepo.getLatestVerificationByTask(t.id);
        if (latest) reports.push(latest);
      }
    }

    if (reports.length === 0) {
      writeCliError(
        io,
        createNexaError(
          'E_NOT_FOUND',
          `No persisted 8-gate verification reports found for '${target}'`,
        ),
        { json: opts.json },
      );
      return CLI_EXIT_CODES.FAILURE;
    }

    const allAccepted = reports.every((r) => r.finalDecision === 'ACCEPT');
    if (opts.json) {
      writeJsonStdout(io, {
        ok: allAccepted,
        targetId: target,
        reports,
        queriedAt: nowIso(),
      });
    } else {
      for (const rep of reports) {
        io.stdout(
          `Verification ${rep.id} (Task ${rep.taskId}) -> Decision=${rep.finalDecision} | Level=${rep.verificationLevel} (required >= ${rep.requiredLevel})\n`,
        );
        io.stdout(
          renderAsciiTable(
            ['GATE', 'OUTCOME', 'SUMMARY'],
            rep.gates.map((g) => [g.gate, g.outcome, g.summary.slice(0, 90)]),
          ),
        );
      }
    }

    return allAccepted ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.FAILURE;
  } finally {
    ctx.close();
  }
}
