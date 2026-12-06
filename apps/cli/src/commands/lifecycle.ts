/**
 * Apache-2.0 — Lifecycle commands: `resume`, `cancel`, `approve`, `export`
 */
import path from 'node:path';
import {
  CLI_EXIT_CODES,
  createNexaError,
  nowIso,
  type Actor,
  type CliExitCode,
} from '@nexaforge/contracts';
import { exportAuditBundle } from '@nexaforge/core';
import { mapErrorCodeToCliExit, openCliProjectContext } from '../context.js';
import { writeCliError, writeJsonStdout, type CliIo } from '../format.js';

const CLI_HUMAN_ACTOR: Extract<Actor, { kind: 'HUMAN' }> = {
  kind: 'HUMAN',
  userLabel: 'cli-operator',
  channel: 'cli',
};

export interface RunResumeCommandOptions {
  readonly dir?: string;
  readonly runId?: string;
  readonly requeueTaskId?: string;
  readonly allowMock: boolean;
  readonly json: boolean;
}

export async function runResumeCommand(
  opts: RunResumeCommandOptions,
  io: CliIo,
): Promise<CliExitCode> {
  const ctxRes = await openCliProjectContext(io, {
    ...(opts.dir !== undefined ? { dir: opts.dir } : {}),
    allowMock: opts.allowMock,
    autoInitializeDb: false,
  });
  if (!ctxRes.ok) {
    writeCliError(io, ctxRes.error.error, { json: opts.json });
    return ctxRes.error.exitCode;
  }

  const ctx = ctxRes.value;
  try {
    const orchestrator = ctx.createOrchestratorInstance();

    if (opts.requeueTaskId !== undefined) {
      const rqRes = await orchestrator.requeueTask({
        taskId: opts.requeueTaskId,
        actor: CLI_HUMAN_ACTOR,
        continueRun: false,
      });
      if (!rqRes.ok) {
        writeCliError(io, rqRes.error, { json: opts.json });
        return mapErrorCodeToCliExit(rqRes.error.code);
      }
      const out = {
        ok: true,
        action: 'TASK_REQUEUED' as const,
        task: rqRes.value,
        requeuedAt: nowIso(),
      };
      if (opts.json) {
        writeJsonStdout(io, out);
      } else {
        io.stdout(`Requeued task ${rqRes.value.id} -> state=${rqRes.value.state}\n`);
      }
      return CLI_EXIT_CODES.OK;
    }

    const targetRunId =
      opts.runId ?? ctx.repos.runs.listRuns(ctx.project.id)[0]?.id;
    if (!targetRunId) {
      writeCliError(
        io,
        createNexaError('E_NOT_FOUND', 'No workflow run found to resume'),
        { json: opts.json },
      );
      return CLI_EXIT_CODES.FAILURE;
    }

    const resumed = await orchestrator.resumeRun(targetRunId);
    if (!resumed.ok) {
      writeCliError(io, resumed.error, { json: opts.json });
      return mapErrorCodeToCliExit(resumed.error.code);
    }

    if (opts.json) {
      writeJsonStdout(io, {
        ok: resumed.value.summary.mission.status === 'COMPLETED',
        recovery: resumed.value.recovery,
        mission: resumed.value.summary.mission,
      });
    } else {
      io.stdout(
        `Resumed run ${targetRunId} -> status=${resumed.value.summary.mission.status}\n`,
      );
    }

    return resumed.value.summary.mission.status === 'COMPLETED'
      ? CLI_EXIT_CODES.OK
      : CLI_EXIT_CODES.FAILURE;
  } finally {
    ctx.close();
  }
}

export interface RunCancelCommandOptions {
  readonly dir?: string;
  readonly targetId: string;
  readonly cascade: boolean;
  readonly json: boolean;
}

export async function runCancelCommand(
  opts: RunCancelCommandOptions,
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
    const orchestrator = ctx.createOrchestratorInstance();

    if (opts.targetId.startsWith('wfr_') || ctx.repos.runs.getRunById(opts.targetId)) {
      const runCancel = await orchestrator.cancelRun(opts.targetId, CLI_HUMAN_ACTOR);
      if (!runCancel.ok) {
        writeCliError(io, runCancel.error, { json: opts.json });
        return mapErrorCodeToCliExit(runCancel.error.code);
      }
      if (opts.json) {
        writeJsonStdout(io, {
          ok: true,
          kind: 'WORKFLOW_RUN',
          workflowRunId: opts.targetId,
          mission: runCancel.value.mission,
        });
      } else {
        io.stdout(`Cancelled workflow run ${opts.targetId}\n`);
      }
      return CLI_EXIT_CODES.OK;
    }

    const taskCancel = await orchestrator.cancelTask(
      opts.targetId,
      CLI_HUMAN_ACTOR,
      opts.cascade,
    );
    if (!taskCancel.ok) {
      writeCliError(io, taskCancel.error, { json: opts.json });
      return mapErrorCodeToCliExit(taskCancel.error.code);
    }

    if (opts.json) {
      writeJsonStdout(io, {
        ok: true,
        kind: 'TASK',
        ...taskCancel.value,
      });
    } else {
      io.stdout(
        `Cancelled task ${opts.targetId} (alreadyTerminal=${String(taskCancel.value.alreadyTerminal)})\n`,
      );
    }
    return CLI_EXIT_CODES.OK;
  } finally {
    ctx.close();
  }
}

export interface RunApproveCommandOptions {
  readonly dir?: string;
  readonly targetId: string;
  readonly decision: string;
  readonly note?: string;
  readonly allowMock: boolean;
  readonly json: boolean;
}

export async function runApproveCommand(
  opts: RunApproveCommandOptions,
  io: CliIo,
): Promise<CliExitCode> {
  const upperDecision = opts.decision.toUpperCase();
  if (upperDecision !== 'APPROVE' && upperDecision !== 'REWORK' && upperDecision !== 'DENY') {
    writeCliError(
      io,
      createNexaError(
        'E_VALIDATION',
        `Invalid --decision '${opts.decision}'. Expected approve, rework, or deny`,
      ),
      { json: opts.json },
    );
    return CLI_EXIT_CODES.USAGE;
  }

  const ctxRes = await openCliProjectContext(io, {
    ...(opts.dir !== undefined ? { dir: opts.dir } : {}),
    allowMock: opts.allowMock,
    autoInitializeDb: false,
  });
  if (!ctxRes.ok) {
    writeCliError(io, ctxRes.error.error, { json: opts.json });
    return ctxRes.error.exitCode;
  }

  const ctx = ctxRes.value;
  try {
    let taskId = opts.targetId;
    if (opts.targetId.startsWith('appr_')) {
      const apprRow = ctx.db.db
        .prepare('SELECT task_id FROM approvals WHERE id = ?')
        .get(opts.targetId) as { task_id?: string } | undefined;
      if (!apprRow?.task_id) {
        writeCliError(
          io,
          createNexaError('E_NOT_FOUND', `Approval '${opts.targetId}' not found`),
          { json: opts.json },
        );
        return CLI_EXIT_CODES.FAILURE;
      }
      taskId = apprRow.task_id;
    }

    const orchestrator = ctx.createOrchestratorInstance();
    const res = await orchestrator.approveTask({
      taskId,
      actor: CLI_HUMAN_ACTOR,
      decision: upperDecision,
      ...(opts.note !== undefined ? { note: opts.note } : {}),
    });
    if (!res.ok) {
      writeCliError(io, res.error, { json: opts.json });
      return mapErrorCodeToCliExit(res.error.code);
    }

    if (opts.json) {
      writeJsonStdout(io, {
        ok: true,
        decision: upperDecision,
        task: res.value,
        decidedAt: nowIso(),
      });
    } else {
      io.stdout(
        `Decision '${upperDecision}' recorded for task ${res.value.id} -> state=${res.value.state}\n`,
      );
    }

    return upperDecision === 'DENY' ? CLI_EXIT_CODES.POLICY_DENIED : CLI_EXIT_CODES.OK;
  } finally {
    ctx.close();
  }
}

export interface RunExportCommandOptions {
  readonly dir?: string;
  readonly runId?: string;
  readonly outPath?: string;
  readonly json: boolean;
}

export async function runExportCommand(
  opts: RunExportCommandOptions,
  io: CliIo,
): Promise<CliExitCode> {
  if (!opts.outPath) {
    writeCliError(
      io,
      createNexaError('E_VALIDATION', `Provide '--out <dir>' for 'nexaforge export'`),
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
    const targetRunId =
      opts.runId ?? ctx.repos.runs.listRuns(ctx.project.id)[0]?.id;
    if (!targetRunId) {
      writeCliError(
        io,
        createNexaError('E_NOT_FOUND', 'No workflow run found to export'),
        { json: opts.json },
      );
      return CLI_EXIT_CODES.FAILURE;
    }

    const outDirAbs = path.resolve(io.cwd, opts.outPath);
    const exported = exportAuditBundle({
      db: ctx.db,
      workflowRunId: targetRunId,
      outDir: outDirAbs,
    });
    if (!exported.ok) {
      writeCliError(io, exported.error, { json: opts.json });
      return mapErrorCodeToCliExit(exported.error.code);
    }

    if (opts.json) {
      writeJsonStdout(io, exported.value);
    } else {
      io.stdout(
        `Exported tamper-evident audit bundle to ${exported.value.outDir} (digest: ${exported.value.bundleDigestSha256})\n`,
      );
    }
    return CLI_EXIT_CODES.OK;
  } finally {
    ctx.close();
  }
}
