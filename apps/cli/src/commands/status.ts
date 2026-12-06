/**
 * Apache-2.0 — `nexaforge status [--run <id>] [--dir <path>] [--json]`
 * Reports workflow run summary, all 13 TaskState counts, active leases, verification levels,
 * event hash-chain head, and provenance-separated budget state.
 */
import {
  CLI_EXIT_CODES,
  nowIso,
  ProjectId,
  TaskState,
  WorkflowRunId,
  type CliExitCode,
} from '@nexaforge/contracts';
import { createBudgetManager } from '@nexaforge/budget';
import { openCliProjectContext } from '../context.js';
import { renderAsciiTable, writeCliError, writeJsonStdout, type CliIo } from '../format.js';

export interface RunStatusCommandOptions {
  readonly dir?: string;
  readonly runId?: string;
  readonly json: boolean;
}

export async function runStatusCommand(
  opts: RunStatusCommandOptions,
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
    const runs = ctx.repos.runs.listRuns(ctx.project.id);
    const activeRun = opts.runId
      ? ctx.repos.runs.getRunById(opts.runId) ?? null
      : (runs[0] ?? null);

    const stateCounts = {} as Record<TaskState, number>;
    for (const st of TaskState.options) {
      stateCounts[st] = 0;
    }

    const tasks = activeRun ? ctx.repos.tasks.listTasksByRun(activeRun.id) : [];
    const activeLeases = [];
    const verificationLevels: Record<string, string | null> = {};

    for (const t of tasks) {
      stateCounts[t.state] = (stateCounts[t.state] ?? 0) + 1;
      verificationLevels[t.id] = t.verificationLevel;
      const lease = ctx.repos.leases.getLeaseByTaskId(t.id);
      if (lease) {
        activeLeases.push(lease);
      }
    }

    const budgetManager = createBudgetManager({
      db: ctx.db,
      eventStore: ctx.eventStore,
    });
    const budgetRes = budgetManager.getBudgetSummary({
      projectId: ProjectId.parse(ctx.project.id),
      ...(activeRun ? { workflowRunId: WorkflowRunId.parse(activeRun.id) } : {}),
    });

    const eventChainHead = ctx.eventStore.getHead();

    const payload = {
      project: ctx.project,
      totalRuns: runs.length,
      run: activeRun,
      taskCountsByState: stateCounts,
      totalTasks: tasks.length,
      activeLeasesCount: activeLeases.length,
      activeLeases,
      verificationLevels,
      budget: budgetRes.ok ? budgetRes.value : null,
      eventChainHead,
      queriedAt: nowIso(),
    };

    if (opts.json) {
      writeJsonStdout(io, payload);
    } else {
      io.stdout(
        [
          `Project: ${ctx.project.name} (${ctx.project.id})`,
          `  Isolation Tier : ${ctx.project.isolationTier} (working-copy separation — not an OS sandbox)`,
          `  Total Runs     : ${String(runs.length)}`,
          `  Active Run     : ${activeRun ? `${activeRun.id} [${activeRun.status}] — ${activeRun.goal}` : 'NONE'}`,
          `  Active Leases  : ${String(activeLeases.length)}`,
          `  Event Head     : seq=${String(eventChainHead.seq)} (${eventChainHead.hash.slice(0, 16)}...)`,
          budgetRes.ok
            ? `  Budget State   : ${budgetRes.value.statusSummary.state} (measured=$${budgetRes.value.statusSummary.measuredUsd.toFixed(4)}, estimated=$${budgetRes.value.statusSummary.estimatedUsd.toFixed(4)})`
            : `  Budget State   : UNCONFIGURED`,
          '',
        ].join('\n'),
      );
      if (tasks.length > 0) {
        io.stdout(
          renderAsciiTable(
            ['TASK STATE', 'COUNT'],
            TaskState.options
              .filter((s) => (stateCounts[s] ?? 0) > 0)
              .map((s) => [s, String(stateCounts[s] ?? 0)]),
          ),
        );
      }
    }

    return CLI_EXIT_CODES.OK;
  } finally {
    ctx.close();
  }
}
