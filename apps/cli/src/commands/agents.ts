/**
 * Apache-2.0 — `nexaforge agents list [--include-mock] [--json]` &
 *              `nexaforge agents check [agentId] [--include-mock] [--route-explain <taskId>] [--dir <path>] [--json]`
 */
import { MockAgentAdapter } from '@nexaforge/adapter-mock';
import {
  AdapterId,
  CLI_EXIT_CODES,
  createNexaError,
  nowIso,
  type CliExitCode,
} from '@nexaforge/contracts';
import { inferRoleForTaskKind } from '@nexaforge/router';
import {
  getHostCliDescriptor,
  type AdapterRegistry,
  type AdapterSummaryEntry,
} from '@nexaforge/sdk';
import { buildAllAdaptersRegistry, openCliProjectContext } from '../context.js';
import { renderAsciiTable, writeCliError, writeJsonStdout, type CliIo } from '../format.js';

async function summarizeAdapter(
  registry: AdapterRegistry,
  adapterId: AdapterId,
): Promise<AdapterSummaryEntry> {
  const adapter = registry.get(adapterId);
  if (!adapter) {
    throw new Error(`Expected adapter '${adapterId}' in registry`);
  }
  const [discoveryRes, health] = await Promise.all([
    adapter.discover(),
    adapter.getHealthStatus(),
  ]);

  if (adapterId === 'mock') {
    return {
      adapterId: 'mock',
      displayName: MockAgentAdapter.LABEL,
      provider: 'nexaforge-mock',
      tier: 'DEMO_TEST',
      isDemoOrTestOnly: true,
      label: 'DEMO/TEST',
      installed: discoveryRes.ok ? discoveryRes.value.installed : true,
      executablePath: discoveryRes.ok ? discoveryRes.value.executablePath : process.execPath,
      version: discoveryRes.ok ? discoveryRes.value.toolVersion : 'nexaforge-mock/0.1.0',
      healthStatus: health.status,
      reasons: health.reasons,
    };
  }

  const desc = getHostCliDescriptor(adapterId);
  const installed = discoveryRes.ok ? discoveryRes.value.installed : false;
  return {
    adapterId,
    displayName: desc?.displayName ?? adapterId,
    provider: desc?.provider ?? adapterId,
    tier: desc?.tier ?? 'CLOUD_CLI',
    isDemoOrTestOnly: false,
    label: desc?.tier === 'LOCAL_RUNTIME' ? 'LOCAL_RUNTIME' : 'HOST_CLI',
    installed,
    executablePath: discoveryRes.ok ? discoveryRes.value.executablePath : null,
    version: discoveryRes.ok ? discoveryRes.value.toolVersion : null,
    healthStatus: health.status,
    reasons: health.reasons,
  };
}

export interface RunAgentsListOptions {
  readonly includeMock: boolean;
  readonly json: boolean;
}

export async function runAgentsListCommand(
  opts: RunAgentsListOptions,
  io: CliIo,
): Promise<CliExitCode> {
  const registry = buildAllAdaptersRegistry(io, { allowMock: opts.includeMock });
  const listed = registry.list({ includeMock: opts.includeMock });
  const summaries: AdapterSummaryEntry[] = [];
  for (const adapter of listed) {
    summaries.push(await summarizeAdapter(registry, adapter.id));
  }

  const payload = {
    schemaVersion: 1,
    includeMock: opts.includeMock,
    agents: summaries,
    checkedAt: nowIso(),
  };

  if (opts.json) {
    writeJsonStdout(io, payload);
  } else {
    io.stdout(
      renderAsciiTable(
        ['ADAPTER', 'TYPE', 'INSTALLED', 'HEALTH', 'VERSION / DETAIL'],
        summaries.map((s) => [
          s.adapterId,
          s.label,
          s.installed ? 'YES' : 'NO',
          s.healthStatus,
          s.installed
            ? `${s.version ?? 'detected'}${s.executablePath ? ` (${s.executablePath})` : ''}`
            : 'NOT_FOUND',
        ]),
      ),
    );
    if (!opts.includeMock) {
      io.stdout('\nTip: pass --include-mock to include the DEMO/TEST mock adapter.\n');
    }
  }

  return CLI_EXIT_CODES.OK;
}

export interface RunAgentsCheckOptions {
  readonly dir?: string;
  readonly agentId?: string;
  readonly routeExplainTaskId?: string;
  readonly includeMock: boolean;
  readonly json: boolean;
}

export async function runAgentsCheckCommand(
  opts: RunAgentsCheckOptions,
  io: CliIo,
): Promise<CliExitCode> {
  if (opts.routeExplainTaskId !== undefined) {
    const ctxRes = await openCliProjectContext(io, {
      ...(opts.dir !== undefined ? { dir: opts.dir } : {}),
      allowMock: opts.includeMock,
      autoInitializeDb: false,
    });
    if (!ctxRes.ok) {
      writeCliError(io, ctxRes.error.error, { json: opts.json });
      return ctxRes.error.exitCode;
    }

    const ctx = ctxRes.value;
    try {
      const task = ctx.repos.tasks.getTaskById(opts.routeExplainTaskId);
      if (!task) {
        writeCliError(
          io,
          createNexaError('E_NOT_FOUND', `Task '${opts.routeExplainTaskId}' not found`),
          { json: opts.json },
        );
        return CLI_EXIT_CODES.FAILURE;
      }

      const persistedDecisions = ctx.router.listDecisionsForTask(task.id);
      const liveEval = ctx.router.routeTask({
        taskId: task.id,
        spec: task.spec,
        role: inferRoleForTaskKind(task.spec.kind),
      });

      const explainPayload = {
        taskId: task.id,
        taskKey: task.key,
        persistedDecisions,
        liveRoutingPreview: liveEval.ok ? liveEval.value : null,
        liveRoutingError: liveEval.ok ? null : liveEval.error,
        explainedAt: nowIso(),
      };

      if (opts.json) {
        writeJsonStdout(io, explainPayload);
      } else if (liveEval.ok) {
        const d = liveEval.value.decision;
        io.stdout(
          `Routing Explainability for Task ${task.id} (${task.key}) — Policy=${d.policy}, Chosen=${d.chosenAgentId ?? 'NONE'}\n${d.explanation}\n\n`,
        );
        if (d.ranked.length > 0) {
          io.stdout(
            renderAsciiTable(
              ['RANK', 'AGENT ID', 'TOTAL SCORE', 'BREAKDOWN'],
              d.ranked.map((r, idx) => [
                String(idx + 1),
                r.agentId,
                r.total.toFixed(4),
                r.breakdown
                  .map((b) => `${b.component}=${b.score.toFixed(2)}(${b.provenance})`)
                  .join(', '),
              ]),
            ),
          );
        }
      } else {
        io.stdout(`Routing preview returned no eligible agent: ${liveEval.error.message}\n`);
      }

      return CLI_EXIT_CODES.OK;
    } finally {
      ctx.close();
    }
  }

  const registry = buildAllAdaptersRegistry(io, { allowMock: opts.includeMock });

  if (opts.agentId !== undefined) {
    const parsedId = AdapterId.safeParse(opts.agentId);
    if (!parsedId.success) {
      writeCliError(
        io,
        createNexaError(
          'E_VALIDATION',
          `Unknown agentId '${opts.agentId}'. Expected one of: ${AdapterId.options.join(', ')}`,
          { retriable: false, details: { agentId: opts.agentId } },
        ),
        { json: opts.json },
      );
      return CLI_EXIT_CODES.USAGE;
    }

    const targetAdapter = registry.get(parsedId.data);
    if (!targetAdapter) {
      writeCliError(
        io,
        createNexaError('E_ADAPTER_UNAVAILABLE', `Adapter '${parsedId.data}' is unavailable`),
        { json: opts.json },
      );
      return CLI_EXIT_CODES.FAILURE;
    }

    const [summary, discoveryRes, health, capabilities] = await Promise.all([
      summarizeAdapter(registry, parsedId.data),
      targetAdapter.discover(),
      targetAdapter.getHealthStatus(),
      targetAdapter.reportCapabilities(),
    ]);

    const healthy = summary.installed && health.status === 'HEALTHY';
    const report = {
      ok: healthy,
      agent: summary,
      discovery: discoveryRes.ok ? discoveryRes.value : null,
      health,
      capabilities,
      checkedAt: nowIso(),
    };

    if (opts.json) {
      writeJsonStdout(io, report);
    } else {
      io.stdout(
        renderAsciiTable(
          ['ADAPTER', 'TYPE', 'INSTALLED', 'HEALTH', 'DETAIL'],
          [
            [
              summary.adapterId,
              summary.label,
              summary.installed ? 'YES' : 'NO',
              health.status,
              health.reasons.join('; '),
            ],
          ],
        ),
      );
    }

    return healthy ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.FAILURE;
  }

  const adaptersToCheck = registry.list({ includeMock: true });
  const results: AdapterSummaryEntry[] = [];
  for (const adapter of adaptersToCheck) {
    results.push(await summarizeAdapter(registry, adapter.id));
  }

  const healthyHostCount = results.filter(
    (r) => !r.isDemoOrTestOnly && r.installed && r.healthStatus === 'HEALTHY',
  ).length;
  const overallOk = healthyHostCount > 0 || opts.includeMock;

  const payload = {
    ok: overallOk,
    healthyHostAgentsCount: healthyHostCount,
    results,
    checkedAt: nowIso(),
  };

  if (opts.json) {
    writeJsonStdout(io, payload);
  } else {
    io.stdout(
      renderAsciiTable(
        ['ADAPTER', 'TYPE', 'INSTALLED', 'HEALTH', 'REASONS'],
        results.map((r) => [
          r.adapterId,
          r.label,
          r.installed ? 'YES' : 'NO',
          r.healthStatus,
          r.reasons.join('; '),
        ]),
      ),
    );
  }

  return overallOk ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.FAILURE;
}
