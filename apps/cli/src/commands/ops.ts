/**
 * Apache-2.0 — Extension commands: `nexaforge budget [status|set-cap|ledger]` & `nexaforge workspace [list|cleanup]`
 */
import {
  CLI_EXIT_CODES,
  createNexaError,
  nowIso,
  ProjectId,
  WorkflowRunId,
  type CliExitCode,
} from '@nexaforge/contracts';
import { createBudgetManager } from '@nexaforge/budget';
import { cleanupWorktree } from '@nexaforge/workspace';
import { mapErrorCodeToCliExit, openCliProjectContext } from '../context.js';
import { renderAsciiTable, writeCliError, writeJsonStdout, type CliIo } from '../format.js';

export interface RunBudgetCommandOptions {
  readonly dir?: string;
  readonly subcommand: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly maxUsd?: number;
  readonly dailyUsd?: number;
  readonly perTaskUsd?: number;
  readonly json: boolean;
}

export async function runBudgetCommand(
  opts: RunBudgetCommandOptions,
  io: CliIo,
): Promise<CliExitCode> {
  const ctxRes = await openCliProjectContext(io, {
    ...(opts.dir !== undefined ? { dir: opts.dir } : {}),
    autoInitializeDb: true,
  });
  if (!ctxRes.ok) {
    writeCliError(io, ctxRes.error.error, { json: opts.json });
    return ctxRes.error.exitCode;
  }

  const ctx = ctxRes.value;
  try {
    const budget = createBudgetManager({
      db: ctx.db,
      eventStore: ctx.eventStore,
    });

    if (opts.subcommand === 'status') {
      const summaryRes = budget.getBudgetSummary({
        projectId: ProjectId.parse(ctx.project.id),
        ...(opts.runId ? { workflowRunId: WorkflowRunId.parse(opts.runId) } : {}),
      });
      if (!summaryRes.ok) {
        writeCliError(io, summaryRes.error, { json: opts.json });
        return mapErrorCodeToCliExit(summaryRes.error.code);
      }
      if (opts.json) {
        writeJsonStdout(io, summaryRes.value);
      } else {
        const s = summaryRes.value.statusSummary;
        io.stdout(
          [
            `Budget Status (${s.state})`,
            `  Hard Cap USD       : ${s.policy.hardCapUsd !== null ? `$${s.policy.hardCapUsd.toFixed(4)}` : 'UNBOUNDED'}`,
            `  MEASURED USD       : $${s.measuredUsd.toFixed(4)}`,
            `  ESTIMATED USD      : $${s.estimatedUsd.toFixed(4)}`,
            `  USER_CONFIGURED USD: $${s.userConfiguredUsd.toFixed(4)}`,
            `  UNKNOWN Entries    : ${String(s.unknownCostEntryCount)}`,
            `  Remaining USD      : ${s.remainingUsd !== null ? `$${s.remainingUsd.toFixed(4)}` : 'UNBOUNDED'}`,
            '',
          ].join('\n'),
        );
      }
      return CLI_EXIT_CODES.OK;
    }

    if (opts.subcommand === 'set-cap') {
      if (opts.maxUsd === undefined || !Number.isFinite(opts.maxUsd) || opts.maxUsd <= 0) {
        writeCliError(
          io,
          createNexaError('E_VALIDATION', `Provide a positive '--budget-usd <amount>' for 'budget set-cap'`),
          { json: opts.json },
        );
        return CLI_EXIT_CODES.USAGE;
      }
      const cfg = budget.configurePolicy({
        projectId: ProjectId.parse(ctx.project.id),
        scope: opts.runId ? 'WORKFLOW_RUN' : 'PROJECT',
        targetId: opts.runId ?? ctx.project.id,
        hardCapUsd: opts.maxUsd,
        ...(opts.dailyUsd !== undefined ? { dailyLimitUsd: opts.dailyUsd } : {}),
        ...(opts.perTaskUsd !== undefined ? { perTaskLimitUsd: opts.perTaskUsd } : {}),
      });
      if (!cfg.ok) {
        writeCliError(io, cfg.error, { json: opts.json });
        return mapErrorCodeToCliExit(cfg.error.code);
      }
      if (opts.json) {
        writeJsonStdout(io, cfg.value);
      } else {
        io.stdout(`Configured budget cap: $${opts.maxUsd.toFixed(4)} (${cfg.value.onHardCap})\n`);
      }
      return CLI_EXIT_CODES.OK;
    }

    if (opts.subcommand === 'ledger') {
      const entries = budget.listLedgerEntries({
        projectId: ctx.project.id,
        ...(opts.runId ? { workflowRunId: opts.runId } : {}),
        ...(opts.taskId ? { taskId: opts.taskId } : {}),
      });
      if (opts.json) {
        writeJsonStdout(io, {
          count: entries.length,
          entries,
          queriedAt: nowIso(),
        });
      } else if (entries.length === 0) {
        io.stdout('No budget ledger entries recorded.\n');
      } else {
        io.stdout(
          renderAsciiTable(
            ['TASK ID', 'AGENT ID', 'PROVENANCE', 'IN TOK', 'OUT TOK', 'COST USD'],
            entries.map((e) => [
              e.taskId,
              e.agentId,
              e.provenance,
              String(e.inputTokens ?? '-'),
              String(e.outputTokens ?? '-'),
              e.costUsd !== null ? `$${e.costUsd.toFixed(4)}` : '-',
            ]),
          ),
        );
      }
      return CLI_EXIT_CODES.OK;
    }

    writeCliError(
      io,
      createNexaError(
        'E_VALIDATION',
        `Unknown budget subcommand '${opts.subcommand}'. Expected status, set-cap, or ledger.`,
      ),
      { json: opts.json },
    );
    return CLI_EXIT_CODES.USAGE;
  } finally {
    ctx.close();
  }
}

export interface RunWorkspaceCommandOptions {
  readonly dir?: string;
  readonly subcommand: string;
  readonly runId?: string;
  readonly targetWorktreeId?: string;
  readonly json: boolean;
}

export async function runWorkspaceCommand(
  opts: RunWorkspaceCommandOptions,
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
    if (opts.subcommand === 'list') {
      const targetRunId =
        opts.runId ?? ctx.repos.runs.listRuns(ctx.project.id)[0]?.id;
      const worktrees = targetRunId
        ? ctx.repos.worktrees.listWorktreesByRun(targetRunId)
        : [];
      const locks = targetRunId
        ? ctx.repos.ownershipLocks.listActiveLocksByRun(targetRunId)
        : [];

      const payload = {
        workspace: ctx.workspace,
        workflowRunId: targetRunId ?? null,
        worktrees,
        activeLocks: locks,
        queriedAt: nowIso(),
      };
      if (opts.json) {
        writeJsonStdout(io, payload);
      } else {
        io.stdout(
          `Workspace ${ctx.rootRealpath} (${ctx.workspace.isolation.tier} — not an OS security sandbox)\n`,
        );
        if (worktrees.length > 0) {
          io.stdout(
            renderAsciiTable(
              ['WORKTREE ID', 'TASK ID', 'STATE', 'BRANCH'],
              worktrees.map((w) => [w.id, w.taskId, w.state, w.branchName]),
            ),
          );
        } else {
          io.stdout('No persisted task worktrees for active run.\n');
        }
      }
      return CLI_EXIT_CODES.OK;
    }

    if (opts.subcommand === 'cleanup') {
      if (!opts.targetWorktreeId) {
        writeCliError(
          io,
          createNexaError('E_VALIDATION', `Provide '<worktreeId>' for 'nexaforge workspace cleanup'`),
          { json: opts.json },
        );
        return CLI_EXIT_CODES.USAGE;
      }
      const wt = ctx.repos.worktrees.getWorktreeById(opts.targetWorktreeId);
      if (!wt) {
        writeCliError(
          io,
          createNexaError('E_NOT_FOUND', `Worktree '${opts.targetWorktreeId}' not found`),
          { json: opts.json },
        );
        return CLI_EXIT_CODES.FAILURE;
      }
      const cleaned = await cleanupWorktree({
        repoRoot: ctx.rootRealpath,
        worktreePath: wt.path,
        branchName: wt.branchName,
        deleteTaskBranch: true,
      });
      if (!cleaned.ok) {
        writeCliError(io, cleaned.error, { json: opts.json });
        return mapErrorCodeToCliExit(cleaned.error.code);
      }
      ctx.repos.worktrees.updateWorktreeRecord(wt.id, { state: 'DISCARDED' });
      if (opts.json) {
        writeJsonStdout(io, { ok: true, worktreeId: wt.id, state: 'DISCARDED' });
      } else {
        io.stdout(`Cleaned up worktree ${wt.id}\n`);
      }
      return CLI_EXIT_CODES.OK;
    }

    writeCliError(
      io,
      createNexaError(
        'E_VALIDATION',
        `Unknown workspace subcommand '${opts.subcommand}'. Expected list or cleanup.`,
      ),
      { json: opts.json },
    );
    return CLI_EXIT_CODES.USAGE;
  } finally {
    ctx.close();
  }
}
