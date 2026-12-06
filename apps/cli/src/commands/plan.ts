/**
 * Apache-2.0 — `nexaforge plan <goal|--workflow <id>> [--param k=v] [--out <file>] [--dir <path>] [--json]`
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  CLI_EXIT_CODES,
  createNexaError,
  nowIso,
  RiskTier,
  RoutingPolicyName,
  type CliExitCode,
} from '@nexaforge/contracts';
import { decomposeGoalToPlan, type DecompositionMode } from '@nexaforge/core';
import { createWorkflowCatalog, createWorkflowCompiler } from '@nexaforge/workflows';
import { mapErrorCodeToCliExit, openCliProjectContext } from '../context.js';
import { renderAsciiTable, writeCliError, writeJsonStdout, type CliIo } from '../format.js';

export function parseKeyValueParams(rawPairs: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of rawPairs) {
    const eq = pair.indexOf('=');
    if (eq > 0) {
      const k = pair.slice(0, eq).trim();
      const v = pair.slice(eq + 1);
      if (k.length > 0) {
        out[k] = v;
      }
    }
  }
  return out;
}

export interface RunPlanCommandOptions {
  readonly dir?: string;
  readonly goal?: string;
  readonly workflowId?: string;
  readonly params?: readonly string[];
  readonly policy?: string;
  readonly mode?: string;
  readonly risk?: string;
  readonly outFile?: string;
  readonly persistRun?: boolean;
  readonly json: boolean;
}

export async function runPlanCommand(
  opts: RunPlanCommandOptions,
  io: CliIo,
): Promise<CliExitCode> {
  if (!opts.goal && !opts.workflowId) {
    writeCliError(
      io,
      createNexaError(
        'E_VALIDATION',
        `Provide a goal string or '--workflow <templateId>' for 'nexaforge plan'`,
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

  const parsedParams = parseKeyValueParams(opts.params ?? []);

  if (opts.workflowId) {
    const catalog = createWorkflowCatalog();
    const compiler = createWorkflowCompiler({ catalog });
    const compiled = compiler.compileById(opts.workflowId, {
      parameters: parsedParams,
      ...(opts.goal ? { goalOverride: opts.goal } : {}),
      routingPolicy: policyName,
    });
    if (!compiled.ok) {
      writeCliError(io, compiled.error, { json: opts.json });
      return mapErrorCodeToCliExit(compiled.error.code);
    }

    const planPayload = {
      schemaVersion: 1 as const,
      source: 'WORKFLOW_TEMPLATE' as const,
      workflowId: compiled.value.workflowId,
      title: compiled.value.title,
      goal: compiled.value.goal,
      specs: compiled.value.specs,
      edges: compiled.value.edges,
      conditionalEdges: compiled.value.conditionalEdges,
      topologicalOrder: compiled.value.topologicalOrder,
      criticalPathByKey: compiled.value.criticalPathByKey,
      planDigest: compiled.value.planDigest,
      plannedAt: nowIso(),
    };

    if (opts.outFile) {
      const outAbs = path.resolve(io.cwd, opts.outFile);
      fs.mkdirSync(path.dirname(outAbs), { recursive: true });
      fs.writeFileSync(outAbs, `${JSON.stringify(planPayload, null, 2)}\n`, 'utf8');
    }

    if (opts.json) {
      writeJsonStdout(io, planPayload);
    } else {
      io.stdout(
        `Validated Workflow Plan '${compiled.value.workflowId}' (${String(compiled.value.specs.length)} tasks, digest ${compiled.value.planDigest.slice(0, 12)})\n\n`,
      );
      io.stdout(
        renderAsciiTable(
          ['KEY', 'KIND', 'RISK', 'DEPENDS ON', 'WRITE SCOPE'],
          compiled.value.specs.map((s) => [
            s.key,
            s.kind,
            s.riskTier,
            s.dependsOn.join(', ') || '-',
            s.ownership.write.join(', ') || '(read-only)',
          ]),
        ),
      );
    }
    return CLI_EXIT_CODES.OK;
  }

  // Goal decomposition via TaskDecomposer (and optional DB admission when persistRun=true)
  const goalStr = opts.goal ?? '';
  if (opts.persistRun) {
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
      const orch = ctx.createOrchestratorInstance();
      const planned = await orch.planWorkflow({
        goal: goalStr,
        routingPolicy: policyName,
        ...(opts.mode !== undefined ? { mode: opts.mode as DecompositionMode } : {}),
        ...(parsedRisk !== undefined ? { riskTier: parsedRisk } : {}),
        allowDirtyRepo: true,
      });
      if (!planned.ok) {
        writeCliError(io, planned.error, { json: opts.json });
        return mapErrorCodeToCliExit(planned.error.code);
      }
      const payload = {
        schemaVersion: 1 as const,
        source: 'PERSISTED_GOAL_PLAN' as const,
        workflowRunId: planned.value.workflowRunId,
        goal: goalStr,
        specs: planned.value.plan.specs,
        edges: planned.value.plan.edges,
        topologicalOrder: planned.value.plan.topologicalOrder,
        criticalPathByKey: planned.value.plan.criticalPathByKey,
        tasks: planned.value.tasks,
        plannedAt: nowIso(),
      };
      if (opts.outFile) {
        const outAbs = path.resolve(io.cwd, opts.outFile);
        fs.mkdirSync(path.dirname(outAbs), { recursive: true });
        fs.writeFileSync(outAbs, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      }
      if (opts.json) {
        writeJsonStdout(io, payload);
      } else {
        io.stdout(`Persisted plan ${planned.value.workflowRunId} (${String(planned.value.tasks.length)} tasks)\n`);
      }
      return CLI_EXIT_CODES.OK;
    } finally {
      ctx.close();
    }
  }

  const decomposed = decomposeGoalToPlan({
    goal: goalStr,
    routingPolicy: policyName,
    ...(opts.mode !== undefined ? { mode: opts.mode as DecompositionMode } : {}),
    ...(opts.risk !== undefined ? { riskTier: RiskTier.parse(opts.risk) } : {}),
  });
  if (!decomposed.ok) {
    writeCliError(io, decomposed.error, { json: opts.json });
    return mapErrorCodeToCliExit(decomposed.error.code);
  }

  const preview = {
    schemaVersion: 1 as const,
    source: 'GOAL_DECOMPOSITION' as const,
    goal: goalStr,
    specs: decomposed.value.specs,
    edges: decomposed.value.edges,
    topologicalOrder: decomposed.value.topologicalOrder,
    criticalPathByKey: decomposed.value.criticalPathByKey,
    parallelOverlapWarnings: decomposed.value.parallelOverlapWarnings,
    plannedAt: nowIso(),
  };

  if (opts.outFile) {
    const outAbs = path.resolve(io.cwd, opts.outFile);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    fs.writeFileSync(outAbs, `${JSON.stringify(preview, null, 2)}\n`, 'utf8');
  }

  if (opts.json) {
    writeJsonStdout(io, preview);
  } else {
    io.stdout(`Validated Goal Plan (${String(decomposed.value.specs.length)} tasks — acyclic DAG verified)\n\n`);
    io.stdout(
      renderAsciiTable(
        ['KEY', 'KIND', 'RISK', 'DEPENDS ON', 'WRITE SCOPE'],
        decomposed.value.specs.map((s) => [
          s.key,
          s.kind,
          s.riskTier,
          s.dependsOn.join(', ') || '-',
          s.ownership.write.join(', ') || '(read-only)',
        ]),
      ),
    );
  }

  return CLI_EXIT_CODES.OK;
}
