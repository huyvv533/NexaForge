/**
 * Apache-2.0 — `nexaforge tasks list [--run <id>] [--state <TaskState>] [--json]`
 *            & `nexaforge tasks inspect <taskId> [--json]`
 */
import {
  CLI_EXIT_CODES,
  createNexaError,
  nowIso,
  TaskState,
  type CliExitCode,
} from '@nexaforge/contracts';
import { VerificationRepository } from '@nexaforge/verifier';
import { openCliProjectContext } from '../context.js';
import { renderAsciiTable, writeCliError, writeJsonStdout, type CliIo } from '../format.js';

export interface RunTasksListOptions {
  readonly dir?: string;
  readonly runId?: string;
  readonly state?: string;
  readonly json: boolean;
}

export async function runTasksListCommand(
  opts: RunTasksListOptions,
  io: CliIo,
): Promise<CliExitCode> {
  let stateFilter: TaskState | undefined;
  if (opts.state !== undefined) {
    const parsedState = TaskState.safeParse(opts.state);
    if (!parsedState.success) {
      writeCliError(
        io,
        createNexaError(
          'E_VALIDATION',
          `Invalid --state '${opts.state}'. Expected one of: ${TaskState.options.join(', ')}`,
        ),
        { json: opts.json },
      );
      return CLI_EXIT_CODES.USAGE;
    }
    stateFilter = parsedState.data;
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
    const targetRunId =
      opts.runId ?? ctx.repos.runs.listRuns(ctx.project.id)[0]?.id;

    let tasks = targetRunId
      ? ctx.repos.tasks.listTasksByRun(targetRunId)
      : ctx.repos.runs
          .listRuns(ctx.project.id)
          .flatMap((r) => ctx.repos.tasks.listTasksByRun(r.id));

    if (stateFilter !== undefined) {
      tasks = tasks.filter((t) => t.state === stateFilter);
    }

    if (opts.json) {
      writeJsonStdout(io, {
        workflowRunId: targetRunId ?? null,
        count: tasks.length,
        tasks,
        queriedAt: nowIso(),
      });
    } else if (tasks.length === 0) {
      io.stdout('No tasks found matching filter.\n');
    } else {
      io.stdout(
        renderAsciiTable(
          ['TASK ID', 'KEY', 'STATE', 'ATTEMPT', 'AGENT', 'VERIFICATION'],
          tasks.map((t) => [
            t.id,
            t.key,
            t.state,
            String(t.attempt),
            t.assignedAgentId ?? '-',
            t.verificationLevel ?? 'NONE',
          ]),
        ),
      );
    }
    return CLI_EXIT_CODES.OK;
  } finally {
    ctx.close();
  }
}

export interface RunTasksInspectOptions {
  readonly dir?: string;
  readonly taskId: string;
  readonly json: boolean;
}

export async function runTasksInspectCommand(
  opts: RunTasksInspectOptions,
  io: CliIo,
): Promise<CliExitCode> {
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
    const task = ctx.repos.tasks.getTaskById(opts.taskId);
    if (!task) {
      writeCliError(
        io,
        createNexaError('E_NOT_FOUND', `Task '${opts.taskId}' not found`),
        { json: opts.json },
      );
      return CLI_EXIT_CODES.FAILURE;
    }

    const attempts = ctx.repos.attempts.listAttemptsByTask(task.id);
    const lease = ctx.repos.leases.getLeaseByTaskId(task.id);
    const routingDecisions = ctx.router.listDecisionsForTask(task.id);
    const worktrees = ctx.repos.worktrees.listWorktreesByTask(task.id);
    const verRepo = new VerificationRepository(ctx.db);
    const verifications = verRepo.listVerificationsByTask(task.id);
    const edges = ctx.repos.dagEdges
      .listEdgesByRun(task.workflowRunId)
      .filter((e) => e.fromTaskId === task.id || e.toTaskId === task.id);

    const detail = {
      task,
      lease: lease ?? null,
      attempts,
      routingDecisions,
      worktrees,
      verifications,
      dagEdges: edges,
      inspectedAt: nowIso(),
    };

    if (opts.json) {
      writeJsonStdout(io, detail);
    } else {
      io.stdout(
        [
          `Task ${task.id} (${task.key})`,
          `  Title        : ${task.spec.title}`,
          `  State        : ${task.state} (v${String(task.version)}, attempt ${String(task.attempt)})`,
          `  Risk Tier    : ${task.spec.riskTier}`,
          `  Agent        : ${task.assignedAgentId ?? 'unassigned'}`,
          `  Verification : ${task.verificationLevel ?? 'NONE'}`,
          `  Write Globs  : ${task.spec.ownership.write.join(', ') || '(read-only)'}`,
          `  Attempts     : ${String(attempts.length)}`,
          `  Verifications: ${String(verifications.length)}`,
          '',
        ].join('\n'),
      );
      if (verifications.length > 0) {
        const latest = verifications[verifications.length - 1];
        if (latest) {
          io.stdout(`Latest 8-Gate Verification (${latest.id} -> ${latest.finalDecision}):\n`);
          io.stdout(
            renderAsciiTable(
              ['GATE', 'OUTCOME', 'DURATION', 'SUMMARY'],
              latest.gates.map((g) => [
                g.gate,
                g.outcome,
                `${String(g.durationMs)}ms`,
                g.summary.slice(0, 80),
              ]),
            ),
          );
        }
      }
    }

    return CLI_EXIT_CODES.OK;
  } finally {
    ctx.close();
  }
}
