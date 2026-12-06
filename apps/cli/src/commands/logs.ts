/**
 * Apache-2.0 — `nexaforge logs [<id>] [--run <id>] [--task <id>] [--limit <n>] [--json]`
 * Queries tamper-evident SHA-256 hash-chained `EventStore` and attempt output artifacts.
 */
import fs from 'node:fs';
import {
  CLI_EXIT_CODES,
  createNexaError,
  nowIso,
  type CliExitCode,
} from '@nexaforge/contracts';
import { openCliProjectContext } from '../context.js';
import { renderAsciiTable, sanitizeCell, writeCliError, writeJsonStdout, type CliIo } from '../format.js';

export interface RunLogsCommandOptions {
  readonly dir?: string;
  readonly targetId?: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly limit: number;
  readonly json: boolean;
}

export async function runLogsCommand(
  opts: RunLogsCommandOptions,
  io: CliIo,
): Promise<CliExitCode> {
  if (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > 5000) {
    writeCliError(
      io,
      createNexaError('E_VALIDATION', '--limit must be an integer between 1 and 5000'),
      { json: opts.json },
    );
    return CLI_EXIT_CODES.USAGE;
  }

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
    let resolvedRunId = opts.runId;
    let resolvedTaskId = opts.taskId;

    if (opts.targetId) {
      if (opts.targetId.startsWith('wfr_')) {
        resolvedRunId = opts.targetId;
      } else if (opts.targetId.startsWith('task_')) {
        resolvedTaskId = opts.targetId;
      } else {
        const maybeTask = ctx.repos.tasks.getTaskById(opts.targetId);
        if (maybeTask) {
          resolvedTaskId = maybeTask.id;
        } else {
          resolvedRunId = opts.targetId;
        }
      }
    }

    const events = ctx.eventStore.listEvents({
      ...(resolvedRunId ? { workflowRunId: resolvedRunId } : {}),
      ...(resolvedTaskId ? { taskId: resolvedTaskId } : {}),
      limit: opts.limit,
    });

    const attemptLogs: Array<{
      readonly attemptId: string;
      readonly kind: string;
      readonly preview: string;
    }> = [];

    if (resolvedTaskId) {
      const rows = ctx.db.db
        .prepare(
          `SELECT attempt_id, kind, rel_path
             FROM artifacts
            WHERE task_id = ? AND kind IN ('STDOUT', 'STDERR', 'FINAL_MESSAGE')
            ORDER BY created_at ASC`,
        )
        .all(resolvedTaskId) as Array<{
        attempt_id: string | null;
        kind: string;
        rel_path: string;
      }>;

      for (const r of rows) {
        if (fs.existsSync(r.rel_path) && fs.statSync(r.rel_path).isFile()) {
          const text = sanitizeCell(fs.readFileSync(r.rel_path, 'utf8')).slice(0, 2000);
          attemptLogs.push({
            attemptId: r.attempt_id ?? 'unknown',
            kind: r.kind,
            preview: text,
          });
        }
      }
    }

    const head = ctx.eventStore.getHead();
    const payload = {
      filter: {
        workflowRunId: resolvedRunId ?? null,
        taskId: resolvedTaskId ?? null,
        limit: opts.limit,
      },
      eventChainHead: head,
      count: events.length,
      events,
      attemptLogs,
      queriedAt: nowIso(),
    };

    if (opts.json) {
      writeJsonStdout(io, payload);
    } else if (events.length === 0) {
      io.stdout('No events recorded for the given filter.\n');
    } else {
      io.stdout(
        renderAsciiTable(
          ['SEQ', 'TIMESTAMP', 'TYPE', 'TASK ID', 'HASH (PREFIX)'],
          events.map((e) => [
            String(e.seq),
            e.occurredAt,
            e.type,
            e.taskId ?? '-',
            e.hash.slice(0, 12),
          ]),
        ),
      );
    }

    return CLI_EXIT_CODES.OK;
  } finally {
    ctx.close();
  }
}
