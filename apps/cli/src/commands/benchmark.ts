/**
 * Apache-2.0 — `nexaforge benchmark [list|scores|run|inspect] [--category <cat>] [--agent <id>] [--include-demo] [--dir <path>] [--json]`
 */
import {
  CLI_EXIT_CODES,
  createNexaError,
  nowIso,
  type AgentId,
  type BenchmarkCategory,
  type CliExitCode,
} from '@nexaforge/contracts';
import {
  createBenchmarkEngine,
  resolveBenchmarkCategory,
} from '@nexaforge/benchmark';
import { mapErrorCodeToCliExit, openCliProjectContext } from '../context.js';
import { renderAsciiTable, writeCliError, writeJsonStdout, type CliIo } from '../format.js';

export interface RunBenchmarkCommandOptions {
  readonly dir?: string;
  readonly subcommand: string;
  readonly target?: string;
  readonly category?: string;
  readonly agentId?: string;
  readonly includeDemo: boolean;
  readonly json: boolean;
}

export async function runBenchmarkCommand(
  opts: RunBenchmarkCommandOptions,
  io: CliIo,
): Promise<CliExitCode> {
  const ctxRes = await openCliProjectContext(io, {
    ...(opts.dir !== undefined ? { dir: opts.dir } : {}),
    allowMock: opts.includeDemo,
    autoInitializeDb: true,
  });
  if (!ctxRes.ok) {
    writeCliError(io, ctxRes.error.error, { json: opts.json });
    return ctxRes.error.exitCode;
  }

  const ctx = ctxRes.value;
  try {
    const engine = createBenchmarkEngine({ db: ctx.db });
    engine.loadBuiltinCatalog({ includeDemoSeeds: opts.includeDemo });

    let normalizedCat: BenchmarkCategory | undefined;
    if (opts.category !== undefined) {
      const catRes = resolveBenchmarkCategory(opts.category);
      if (!catRes.ok) {
        writeCliError(io, catRes.error, { json: opts.json });
        return CLI_EXIT_CODES.USAGE;
      }
      normalizedCat = catRes.value.contractCategory;
    }

    if (opts.subcommand === 'list' || opts.subcommand === 'scores') {
      const allProfileIds = ctx.profileRegistry
        .listProfiles({ includeMock: opts.includeDemo })
        .map((p) => p.profile.id);

      if (
        opts.includeDemo &&
        engine.listRuns({ includeDemo: true }).filter((r) => r.isDemo).length === 0
      ) {
        engine.seedDemoRunsToDatabase(allProfileIds);
      }

      const casesRes = engine.listCases({
        ...(normalizedCat ? { category: normalizedCat } : {}),
        includeDemo: opts.includeDemo,
      });
      if (!casesRes.ok) {
        writeCliError(io, casesRes.error, { json: opts.json });
        return mapErrorCodeToCliExit(casesRes.error.code);
      }
      const cases = casesRes.value;
      const leaderboard = engine.getLeaderboard({
        ...(normalizedCat ? { category: normalizedCat } : {}),
        agentIds: opts.agentId ? [opts.agentId as AgentId] : allProfileIds,
        includeDemo: opts.includeDemo,
      });

      const payload = {
        includeDemo: opts.includeDemo,
        provenanceDisclosure: opts.includeDemo
          ? 'DEMO benchmark fixtures included (--include-demo); DEMO scores are NEVER used in production routing.'
          : 'Showing MEASURED, INSUFFICIENT_DATA, and UNRATED scores only (pass --include-demo to view synthetic DEMO fixtures).',
        casesCount: cases.length,
        cases,
        scores: leaderboard,
        queriedAt: nowIso(),
      };

      if (opts.json) {
        writeJsonStdout(io, payload);
      } else {
        io.stdout(`${payload.provenanceDisclosure}\n\n`);
        io.stdout(
          renderAsciiTable(
            ['AGENT ID', 'CATEGORY', 'PROVENANCE', 'SAMPLES', 'WILSON-95', 'SUCCESS RATE'],
            leaderboard.slice(0, 25).map((s) => [
              s.agentId,
              s.category,
              s.provenance,
              String(s.n),
              s.wilsonLower95 !== null ? s.wilsonLower95.toFixed(3) : '-',
              s.successRate !== null ? `${(s.successRate * 100).toFixed(1)}%` : '-',
            ]),
          ),
        );
      }
      return CLI_EXIT_CODES.OK;
    }

    if (opts.subcommand === 'inspect') {
      if (!opts.target) {
        writeCliError(
          io,
          createNexaError(
            'E_VALIDATION',
            `Provide '<caseId-or-agentId>' for 'nexaforge benchmark inspect'`,
          ),
          { json: opts.json },
        );
        return CLI_EXIT_CODES.USAGE;
      }

      const benchCase = engine.inspectCase(opts.target);
      if (benchCase) {
        if (opts.json) {
          writeJsonStdout(io, benchCase);
        } else {
          io.stdout(
            `Benchmark Case ${benchCase.id} (${benchCase.category}) — ${benchCase.title} [isDemo=${String(benchCase.isDemoFixture)}]\n`,
          );
        }
        return CLI_EXIT_CODES.OK;
      }

      if (
        opts.includeDemo &&
        engine
          .listRuns({ agentId: opts.target as AgentId, includeDemo: true })
          .filter((r) => r.isDemo).length === 0
      ) {
        engine.seedDemoRunsToDatabase([opts.target as AgentId]);
      }
      const scorecard = engine.getAgentScorecard(opts.target as AgentId, {
        includeDemo: opts.includeDemo,
      });
      if (opts.json) {
        writeJsonStdout(io, scorecard);
      } else {
        io.stdout(`Benchmark Scorecard for ${scorecard.agentId}\n`);
        io.stdout(
          renderAsciiTable(
            ['CATEGORY', 'PROVENANCE', 'SAMPLES', 'WILSON-95'],
            scorecard.categories.map((c) => [
              c.category,
              c.provenance,
              String(c.n),
              c.wilsonLower95 !== null ? c.wilsonLower95.toFixed(3) : '-',
            ]),
          ),
        );
      }
      return CLI_EXIT_CODES.OK;
    }

    if (opts.subcommand === 'run') {
      if (!opts.includeDemo) {
        writeCliError(
          io,
          createNexaError(
            'E_VALIDATION',
            `Pass '--include-demo' to execute local DEMO benchmark fixtures, or specify an agent with live credentials configured.`,
          ),
          { json: opts.json },
        );
        return CLI_EXIT_CODES.USAGE;
      }

      const targetAgentId =
        (opts.agentId as AgentId | undefined) ??
        ctx.profileRegistry.listProfiles({ includeMock: true })[0]?.profile.id;
      if (!targetAgentId) {
        writeCliError(
          io,
          createNexaError('E_NOT_FOUND', 'No registered agent profile found for benchmark run'),
          { json: opts.json },
        );
        return CLI_EXIT_CODES.FAILURE;
      }

      const suiteRes = await engine.runBenchmarkSuite({
        agentId: targetAgentId,
        ...(normalizedCat ? { category: normalizedCat } : {}),
        mode: 'DEMO',
      });
      if (!suiteRes.ok) {
        writeCliError(io, suiteRes.error, { json: opts.json });
        return mapErrorCodeToCliExit(suiteRes.error.code);
      }

      if (opts.json) {
        writeJsonStdout(io, {
          mode: 'DEMO',
          provenance: 'DEMO',
          runsCount: suiteRes.value.length,
          runs: suiteRes.value,
          completedAt: nowIso(),
        });
      } else {
        io.stdout(
          `Executed ${String(suiteRes.value.length)} DEMO benchmark run(s) for ${targetAgentId} (badged DEMO).\n`,
        );
      }
      return CLI_EXIT_CODES.OK;
    }

    writeCliError(
      io,
      createNexaError(
        'E_VALIDATION',
        `Unknown benchmark subcommand '${opts.subcommand}'. Expected list, scores, inspect, or run.`,
      ),
      { json: opts.json },
    );
    return CLI_EXIT_CODES.USAGE;
  } finally {
    ctx.close();
  }
}
