/**
 * Apache-2.0 — `nexaforge run [<goal>|--workflow <id>|--plan <file>] [--allow-mock] [--policy <mode>] [--mode <mode>] [--risk <tier>] [--json]`
 * Executes a real `ForgeOrchestrator` workflow run end-to-end against a real Git repository & SQLite WAL DB.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  CLI_EXIT_CODES,
  createNexaError,
  ProjectId,
  RiskTier,
  RoutingPolicyName,
  TaskSpec,
  type CliExitCode,
  type MissionResult,
} from '@nexaforge/contracts';
import type { DecompositionMode } from '@nexaforge/core';
import { z } from 'zod';
import { mapErrorCodeToCliExit, openCliProjectContext } from '../context.js';
import { renderAsciiTable, writeCliError, writeJsonStdout, type CliIo } from '../format.js';
import { parseKeyValueParams } from './plan.js';

const SavedPlanFileSchema = z
  .object({
    goal: z.string().min(1),
    workflowId: z.string().optional(),
    specs: z.array(TaskSpec).min(1),
  })
  .passthrough();

export interface RunExecuteCommandOptions {
  readonly dir?: string;
  readonly goal?: string;
  readonly workflowId?: string;
  readonly planFile?: string;
  readonly params?: readonly string[];
  readonly allowMock: boolean;
  readonly allowDirty: boolean;
  readonly policy?: string;
  readonly mode?: string;
  readonly risk?: string;
  readonly maxParallel?: number;
  readonly budgetUsd?: number;
  readonly json: boolean;
}

function mapMissionStatusToExitCode(mission: MissionResult): CliExitCode {
  switch (mission.status) {
    case 'COMPLETED':
      return CLI_EXIT_CODES.OK;
    case 'AWAITING_APPROVAL':
      return CLI_EXIT_CODES.POLICY_DENIED;
    case 'BLOCKED':
      return CLI_EXIT_CODES.CONFLICT_BLOCKED;
    case 'CANCELLED':
      return CLI_EXIT_CODES.INTERRUPTED;
    case 'FAILED':
      return CLI_EXIT_CODES.FAILURE;
  }
}

export async function runExecuteCommand(
  opts: RunExecuteCommandOptions,
  io: CliIo,
): Promise<CliExitCode> {
  if (!opts.goal && !opts.workflowId && !opts.planFile) {
    writeCliError(
      io,
      createNexaError(
        'E_VALIDATION',
        `Provide a <goal>, '--workflow <id>', or '--plan <file>' for 'nexaforge run'`,
      ),
      { json: opts.json },
    );
    return CLI_EXIT_CODES.USAGE;
  }

  let policyName: RoutingPolicyName = 'BALANCED';
  if (opts.policy !== undefined) {
    const p = RoutingPolicyName.safeParse(opts.policy);
    if (!p.success) {
      writeCliError(
        io,
        createNexaError(
          'E_VALIDATION',
          `Invalid --policy '${opts.policy}'. Expected QUALITY_FIRST, COST_FIRST, BALANCED, or CUSTOM`,
        ),
        { json: opts.json },
      );
      return CLI_EXIT_CODES.USAGE;
    }
    policyName = p.data;
  }

  let parsedRisk: RiskTier | undefined;
  if (opts.risk !== undefined) {
    const r = RiskTier.safeParse(opts.risk);
    if (!r.success) {
      writeCliError(
        io,
        createNexaError('E_VALIDATION', `Invalid --risk '${opts.risk}'. Expected LOW, MEDIUM, HIGH, or CRITICAL`),
        { json: opts.json },
      );
      return CLI_EXIT_CODES.USAGE;
    }
    parsedRisk = r.data;
  }

  const ctxRes = await openCliProjectContext(io, {
    ...(opts.dir !== undefined ? { dir: opts.dir } : {}),
    allowMock: opts.allowMock,
    autoInitializeDb: true,
  });
  if (!ctxRes.ok) {
    writeCliError(io, ctxRes.error.error, { json: opts.json });
    return ctxRes.error.exitCode;
  }

  const ctx = ctxRes.value;
  try {
    const orchestrator = ctx.createOrchestratorInstance(
      opts.maxParallel !== undefined ? { maxConcurrentTasks: opts.maxParallel } : undefined,
    );

    if (opts.budgetUsd !== undefined) {
      if (!Number.isFinite(opts.budgetUsd) || opts.budgetUsd <= 0) {
        writeCliError(
          io,
          createNexaError('E_VALIDATION', '--budget-usd must be a positive number'),
          { json: opts.json },
        );
        return CLI_EXIT_CODES.USAGE;
      }
      orchestrator.getBudgetManager().configurePolicy({
        projectId: ProjectId.parse(ctx.project.id),
        scope: 'PROJECT',
        targetId: ctx.project.id,
        hardCapUsd: opts.budgetUsd,
      });
    }

    // Option A: Execute a built-in workflow template
    if (opts.workflowId) {
      const parsedParams = parseKeyValueParams(opts.params ?? []);
      const wfRes = await orchestrator.runWorkflowTemplate({
        templateId: opts.workflowId,
        params: parsedParams,
        ...(opts.goal ? { goalOverride: opts.goal } : {}),
        allowDirtyRepo: opts.allowDirty,
      });
      if (!wfRes.ok) {
        writeCliError(io, wfRes.error, { json: opts.json });
        return mapErrorCodeToCliExit(wfRes.error.code);
      }

      if (opts.json) {
        writeJsonStdout(io, wfRes.value.mission);
      } else {
        io.stdout(
          `Workflow Run ${wfRes.value.mission.workflowRunId} finished with status ${wfRes.value.mission.status} (level: ${wfRes.value.mission.verificationLevel ?? 'NONE'})\n`,
        );
        io.stdout(
          renderAsciiTable(
            ['TASK KEY', 'TASK ID', 'STATE', 'VERIFICATION'],
            wfRes.value.tasks.map((t) => [
              t.key,
              t.id,
              t.state,
              t.verificationLevel ?? 'NONE',
            ]),
          ),
        );
      }
      return mapMissionStatusToExitCode(wfRes.value.mission);
    }

    // Option B: Execute from a saved JSON plan file (`--plan <file>`)
    if (opts.planFile) {
      const planAbs = path.resolve(io.cwd, opts.planFile);
      if (!fs.existsSync(planAbs)) {
        writeCliError(
          io,
          createNexaError('E_NOT_FOUND', `Plan file '${planAbs}' does not exist`),
          { json: opts.json },
        );
        return CLI_EXIT_CODES.USAGE;
      }
      let parsedPlan: z.infer<typeof SavedPlanFileSchema>;
      try {
        parsedPlan = SavedPlanFileSchema.parse(JSON.parse(fs.readFileSync(planAbs, 'utf8')));
      } catch (cause) {
        writeCliError(
          io,
          createNexaError(
            'E_VALIDATION',
            `Invalid plan file '${planAbs}': ${cause instanceof Error ? cause.message : String(cause)}`,
          ),
          { json: opts.json },
        );
        return CLI_EXIT_CODES.USAGE;
      }

      const runRes = await orchestrator.runWorkflow({
        goal: parsedPlan.goal,
        workflowId: parsedPlan.workflowId ?? null,
        explicitTasks: parsedPlan.specs,
        routingPolicy: policyName,
        allowDirtyRepo: opts.allowDirty,
      });
      if (!runRes.ok) {
        writeCliError(io, runRes.error, { json: opts.json });
        return mapErrorCodeToCliExit(runRes.error.code);
      }

      if (opts.json) {
        writeJsonStdout(io, runRes.value.mission);
      } else {
        io.stdout(
          `Run ${runRes.value.mission.workflowRunId} finished with status ${runRes.value.mission.status}\n`,
        );
      }
      return mapMissionStatusToExitCode(runRes.value.mission);
    }

    // Option C: Execute directly from `<goal>`
    const runRes = await orchestrator.runWorkflow({
      goal: opts.goal ?? '',
      routingPolicy: policyName,
      ...(opts.mode !== undefined ? { mode: opts.mode as DecompositionMode } : {}),
      ...(parsedRisk !== undefined ? { riskTier: parsedRisk } : {}),
      allowDirtyRepo: opts.allowDirty,
    });
    if (!runRes.ok) {
      writeCliError(io, runRes.error, { json: opts.json });
      return mapErrorCodeToCliExit(runRes.error.code);
    }

    if (opts.json) {
      writeJsonStdout(io, runRes.value.mission);
    } else {
      io.stdout(
        `Run ${runRes.value.mission.workflowRunId} finished with status ${runRes.value.mission.status} (level: ${runRes.value.mission.verificationLevel ?? 'NONE'})\n`,
      );
      io.stdout(
        renderAsciiTable(
          ['TASK KEY', 'TASK ID', 'STATE', 'VERIFICATION'],
          runRes.value.tasks.map((t) => [
            t.key,
            t.id,
            t.state,
            t.verificationLevel ?? 'NONE',
          ]),
        ),
      );
    }
    return mapMissionStatusToExitCode(runRes.value.mission);
  } finally {
    ctx.close();
  }
}
