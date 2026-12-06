// SPDX-License-Identifier: Apache-2.0
import os from 'node:os';
import {
  BenchmarkCategory,
  BenchmarkRun,
  BenchmarkScore,
  createNexaError,
  err,
  newUlid,
  ok,
  UsageRecord,
  type AgentId,
  type BenchmarkProvenance,
  type GateId,
  type GateOutcome,
  type NexaError,
  type Result,
} from '@nexaforge/contracts';
import { canonicalJsonStringify, type NexaDatabase } from '@nexaforge/database';
import {
  loadSuiteCatalogFromDir,
  resolveDefaultBenchmarksDir,
  validateLoadedCaseChecksum,
} from './catalog.js';
import {
  CONTRACT_TO_DIRECTIVE_CATEGORY,
  resolveBenchmarkCategory,
  type AnyBenchmarkCategory,
} from './categories.js';
import {
  aggregateBenchmarkCosts,
  buildCompleteGateOutcomes,
  computeBenchmarkWilson95,
  computeCompositeRunQuality,
  computeMedianNumbers,
} from './scoring.js';
import {
  DEFAULT_BENCHMARK_MIN_SAMPLES,
  type AgentBenchmarkScorecard,
  type BenchmarkRunTelemetryMeta,
  type BenchmarkSuiteCatalog,
  type DetailedBenchmarkScore,
  type HostEnvironmentRecord,
  type LeaderboardQueryOptions,
  type ListBenchmarkRunsFilter,
  type LoadedBenchmarkCase,
  type PersistedBenchmarkRun,
  type RecordBenchmarkRunInput,
  type RunBenchmarkSuiteInput,
} from './types.js';

const BENCHMARK_META_KEY = '__nexaforgeBenchmarkMeta';

interface RawBenchmarkRunRow {
  readonly id: string;
  readonly case_id: string;
  readonly category: string;
  readonly agent_id: string;
  readonly adapter_version: string;
  readonly model: string | null;
  readonly duration_ms: number;
  readonly final_decision: string;
  readonly verification_level: string;
  readonly gate_outcomes_json: string;
  readonly usage_json: string;
  readonly success: number;
  readonly is_demo: number;
  readonly started_at: number;
}

function defaultHostEnvironment(): HostEnvironmentRecord {
  return {
    osPlatform: process.platform,
    osRelease: os.release(),
    arch: process.arch,
    nodeVersion: process.version,
  };
}

export interface ForgeBenchmarkEngineOptions {
  readonly db: NexaDatabase;
  readonly benchmarksDir?: string | null;
  readonly minMeasuredSamples?: number;
  readonly hostEnvironment?: HostEnvironmentRecord;
  readonly now?: () => number;
}

export class ForgeBenchmarkEngine {
  private readonly nexaDb: NexaDatabase;
  private readonly benchmarksDir: string | null;
  private readonly minMeasuredSamples: number;
  private readonly hostEnv: HostEnvironmentRecord;
  private readonly nowFn: () => number;
  private readonly customCases = new Map<string, LoadedBenchmarkCase>();
  private cachedCatalog: BenchmarkSuiteCatalog | null = null;

  public constructor(options: ForgeBenchmarkEngineOptions) {
    this.nexaDb = options.db;
    this.benchmarksDir =
      options.benchmarksDir !== undefined ? options.benchmarksDir : resolveDefaultBenchmarksDir();
    this.minMeasuredSamples = options.minMeasuredSamples ?? DEFAULT_BENCHMARK_MIN_SAMPLES;
    this.hostEnv = options.hostEnvironment ?? defaultHostEnvironment();
    this.nowFn = options.now ?? (() => Date.now());
  }

  public loadBuiltinCatalog(opts?: { includeDemoSeeds?: boolean }): Result<BenchmarkSuiteCatalog, NexaError> {
    const res = loadSuiteCatalogFromDir(this.benchmarksDir, opts?.includeDemoSeeds ?? true);
    if (res.ok && (opts?.includeDemoSeeds ?? true)) {
      this.cachedCatalog = res.value;
    }
    return res;
  }

  public registerCase(benchCase: LoadedBenchmarkCase): Result<LoadedBenchmarkCase, NexaError> {
    const check = validateLoadedCaseChecksum(benchCase);
    if (!check.ok) {
      return check;
    }
    this.customCases.set(check.value.id, check.value);
    return ok(check.value);
  }

  public listCases(filter?: {
    readonly category?: AnyBenchmarkCategory;
    readonly includeDemo?: boolean;
  }): Result<readonly LoadedBenchmarkCase[], NexaError> {
    const catalogRes = this.cachedCatalog
      ? ok(this.cachedCatalog)
      : this.loadBuiltinCatalog({ includeDemoSeeds: true });
    if (!catalogRes.ok) {
      return catalogRes;
    }

    let targetCategory: BenchmarkCategory | null = null;
    if (filter?.category !== undefined) {
      const catRes = resolveBenchmarkCategory(filter.category);
      if (!catRes.ok) return catRes;
      targetCategory = catRes.value.contractCategory;
    }

    const merged = new Map<string, LoadedBenchmarkCase>();
    for (const c of catalogRes.value.cases) {
      merged.set(c.id, c);
    }
    for (const [id, c] of this.customCases.entries()) {
      merged.set(id, c);
    }

    const includeDemo = filter?.includeDemo ?? false;
    const filtered = [...merged.values()].filter((c) => {
      if (!includeDemo && c.isDemoFixture) return false;
      if (targetCategory !== null && c.category !== targetCategory) return false;
      return true;
    });

    return ok(filtered);
  }

  public inspectCase(caseId: string): LoadedBenchmarkCase | null {
    if (this.customCases.has(caseId)) {
      return this.customCases.get(caseId) ?? null;
    }
    const listRes = this.listCases({ includeDemo: true });
    if (!listRes.ok) return null;
    return listRes.value.find((c) => c.id === caseId) ?? null;
  }

  private hydrateRunRow(row: RawBenchmarkRunRow): PersistedBenchmarkRun {
    const contractCat = BenchmarkCategory.parse(row.category);
    const directiveDomain = CONTRACT_TO_DIRECTIVE_CATEGORY[contractCat];
    const parsedGates = JSON.parse(row.gate_outcomes_json) as Readonly<Record<GateId, GateOutcome>>;
    const rawUsageBlob = JSON.parse(row.usage_json) as Record<string, unknown>;

    const rawMeta = rawUsageBlob[BENCHMARK_META_KEY] as BenchmarkRunTelemetryMeta | undefined;
    const cleanUsageObj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rawUsageBlob)) {
      if (k !== BENCHMARK_META_KEY) {
        cleanUsageObj[k] = v;
      }
    }
    const usage = UsageRecord.parse(cleanUsageObj);
    const isDemo = row.is_demo === 1;

    const validatedContractRun = BenchmarkRun.parse({
      id: row.id,
      caseId: row.case_id,
      agentId: row.agent_id,
      adapterVersion: row.adapter_version,
      model: row.model,
      startedAt: new Date(row.started_at).toISOString(),
      durationMs: row.duration_ms,
      finalDecision: row.final_decision,
      verificationLevel: row.verification_level,
      gateOutcomes: parsedGates,
      usage,
      success: row.success === 1,
      isDemo,
    });

    const scopeCompliant =
      rawMeta?.scopeCompliant ??
      (parsedGates.G2_FILE_SCOPE === 'PASS' || parsedGates.G2_FILE_SCOPE === 'NOT_APPLICABLE');
    const testPassRate =
      rawMeta?.testPassRate ?? (parsedGates.G3_TEST_EXECUTION === 'PASS' ? 1.0 : 0.0);
    const retryCount = rawMeta?.retryCount ?? 0;
    const errorCount = rawMeta?.errorCount ?? 0;

    const meta: BenchmarkRunTelemetryMeta = rawMeta ?? {
      dataSource: isDemo ? 'DEMO_SEED_FIXTURE' : 'LIVE_EXECUTION',
      directiveDomain,
      hostEnvironment: this.hostEnv,
      retryCount,
      errorCount,
      testPassRate,
      scopeCompliant,
      compositeQuality: computeCompositeRunQuality({
        finalDecision: validatedContractRun.finalDecision,
        verificationLevel: validatedContractRun.verificationLevel,
        testPassRate,
        scopeCompliant,
        retryCount,
        errorCount,
      }),
    };

    return {
      id: validatedContractRun.id,
      caseId: validatedContractRun.caseId,
      category: contractCat,
      directiveDomain,
      agentId: validatedContractRun.agentId,
      adapterVersion: validatedContractRun.adapterVersion,
      model: validatedContractRun.model,
      startedAt: validatedContractRun.startedAt,
      durationMs: validatedContractRun.durationMs,
      finalDecision: validatedContractRun.finalDecision,
      verificationLevel: validatedContractRun.verificationLevel,
      gateOutcomes: buildCompleteGateOutcomes(
        validatedContractRun.gateOutcomes,
        validatedContractRun.finalDecision,
      ),
      usage: validatedContractRun.usage,
      success: validatedContractRun.success,
      isDemo,
      provenance: isDemo ? 'DEMO' : 'MEASURED',
      meta,
    };
  }

  public recordBenchmarkRun(
    input: RecordBenchmarkRunInput,
  ): Result<PersistedBenchmarkRun, NexaError> {
    const catRes = resolveBenchmarkCategory(input.category);
    if (!catRes.ok) return catRes;

    const { contractCategory, directiveDomain } = catRes.value;
    const nowMs = this.nowFn();
    const startedAtMs = input.startedAt ? Date.parse(input.startedAt) : nowMs;
    const runId = input.id ?? `brun_${newUlid(nowMs)}`;
    const isDemo = input.isDemo ?? input.dataSource === 'DEMO_SEED_FIXTURE';
    const durationMs = Math.max(0, Math.round(input.durationMs));
    const gateOutcomes = buildCompleteGateOutcomes(input.gateOutcomes, input.finalDecision);

    const scopeCompliant =
      input.scopeCompliant ??
      (gateOutcomes.G2_FILE_SCOPE === 'PASS' || gateOutcomes.G2_FILE_SCOPE === 'NOT_APPLICABLE');
    const defaultTestRate =
      gateOutcomes.G3_TEST_EXECUTION === 'PASS'
        ? 1.0
        : gateOutcomes.G3_TEST_EXECUTION === 'NOT_APPLICABLE'
          ? 1.0
          : 0.0;
    const testPassRate = Math.max(0, Math.min(1, input.testPassRate ?? defaultTestRate));
    const retryCount = Math.max(0, Math.floor(input.retryCount ?? 0));
    const errorCount = Math.max(0, Math.floor(input.errorCount ?? 0));

    // Scope breach can never be recorded as a successful benchmark run
    const success = input.finalDecision === 'ACCEPT' && scopeCompliant;

    const usage = UsageRecord.parse({
      inputTokens: input.usage?.inputTokens ?? null,
      outputTokens: input.usage?.outputTokens ?? null,
      costUsd: input.usage?.costUsd ?? null,
      wallMs: input.usage?.wallMs ?? durationMs,
      provenance: input.usage?.provenance ?? 'UNKNOWN',
      source: input.usage?.source ?? 'NONE',
    });

    const compositeQuality = computeCompositeRunQuality({
      finalDecision: input.finalDecision,
      verificationLevel: input.verificationLevel,
      testPassRate,
      scopeCompliant,
      retryCount,
      errorCount,
    });

    const meta: BenchmarkRunTelemetryMeta = {
      dataSource: input.dataSource ?? (isDemo ? 'DEMO_SEED_FIXTURE' : 'LIVE_EXECUTION'),
      directiveDomain,
      hostEnvironment: input.hostEnvironment ?? this.hostEnv,
      retryCount,
      errorCount,
      testPassRate,
      scopeCompliant,
      compositeQuality,
    };

    return this.nexaDb.withImmediateTransaction((db) => {
      const agentExists = db
        .prepare('SELECT id FROM agent_profiles WHERE id = ?')
        .get(input.agentId) as { id: string } | undefined;

      if (!agentExists) {
        return err(
          createNexaError(
            'E_NOT_FOUND',
            `Cannot record benchmark run: agent profile '${input.agentId}' does not exist in agent_profiles`,
          ),
        );
      }

      const usagePayloadWithMeta = {
        ...usage,
        [BENCHMARK_META_KEY]: meta,
      };

      db.prepare(
        `INSERT INTO benchmark_runs (
          id, case_id, category, agent_id, adapter_version, model, duration_ms,
          final_decision, verification_level, gate_outcomes_json, usage_json,
          success, is_demo, started_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        runId,
        input.caseId,
        contractCategory,
        input.agentId,
        input.adapterVersion,
        input.model ?? null,
        durationMs,
        input.finalDecision,
        input.verificationLevel,
        canonicalJsonStringify(gateOutcomes),
        canonicalJsonStringify(usagePayloadWithMeta),
        success ? 1 : 0,
        isDemo ? 1 : 0,
        startedAtMs,
      );

      const persisted = this.getRunById(runId);
      if (!persisted) {
        return err(createNexaError('E_INTERNAL', `Failed to reload benchmark run ${runId}`));
      }
      return ok(persisted);
    });
  }

  public getRunById(runId: string): PersistedBenchmarkRun | null {
    const row = this.nexaDb.db
      .prepare(
        `SELECT id, case_id, category, agent_id, adapter_version, model, duration_ms,
                final_decision, verification_level, gate_outcomes_json, usage_json,
                success, is_demo, started_at
           FROM benchmark_runs WHERE id = ?`,
      )
      .get(runId) as unknown as RawBenchmarkRunRow | undefined;

    return row ? this.hydrateRunRow(row) : null;
  }

  public listRuns(filter?: ListBenchmarkRunsFilter): readonly PersistedBenchmarkRun[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter?.agentId) {
      clauses.push('agent_id = ?');
      params.push(filter.agentId);
    }
    if (filter?.category) {
      const catRes = resolveBenchmarkCategory(filter.category);
      if (!catRes.ok) return [];
      clauses.push('category = ?');
      params.push(catRes.value.contractCategory);
    }
    if (filter?.caseId) {
      clauses.push('case_id = ?');
      params.push(filter.caseId);
    }
    if (!(filter?.includeDemo ?? false)) {
      clauses.push('is_demo = 0');
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limitSql =
      filter?.limit !== undefined && filter.limit > 0
        ? `LIMIT ${String(Math.floor(filter.limit))}`
        : '';

    const rows = this.nexaDb.db
      .prepare(
        `SELECT id, case_id, category, agent_id, adapter_version, model, duration_ms,
                final_decision, verification_level, gate_outcomes_json, usage_json,
                success, is_demo, started_at
           FROM benchmark_runs
           ${whereSql}
          ORDER BY started_at DESC, id DESC
          ${limitSql}`,
      )
      .all(...params) as unknown as RawBenchmarkRunRow[];

    return rows.map((r) => this.hydrateRunRow(r));
  }

  /**
   * Computes honest category score for `(agentId, category)`.
   * - `0` measured runs -> `UNRATED` (unless `includeDemo: true` and demo runs exist -> `DEMO`)
   * - `1 .. minSamples - 1` -> `INSUFFICIENT_DATA`
   * - `>= minSamples` -> `MEASURED` (ranked by Wilson 95% lower bound)
   */
  public getCategoryScore(
    agentId: AgentId,
    category: AnyBenchmarkCategory,
    opts?: { readonly includeDemo?: boolean },
  ): DetailedBenchmarkScore {
    const resolved = resolveBenchmarkCategory(category);
    if (!resolved.ok) {
      throw new Error(resolved.error.message);
    }
    const { contractCategory, directiveDomain } = resolved.value;

    const realRuns = this.listRuns({
      agentId,
      category: contractCategory,
      includeDemo: false,
    });

    if (realRuns.length > 0) {
      return this.buildDetailedScoreFromRuns(
        agentId,
        contractCategory,
        directiveDomain,
        realRuns,
        false,
      );
    }

    if (opts?.includeDemo ?? false) {
      const allRuns = this.listRuns({
        agentId,
        category: contractCategory,
        includeDemo: true,
      }).filter((r) => r.isDemo);

      if (allRuns.length > 0) {
        return this.buildDetailedScoreFromRuns(
          agentId,
          contractCategory,
          directiveDomain,
          allRuns,
          true,
        );
      }
    }

    const unratedBase = BenchmarkScore.parse({
      agentId,
      category: contractCategory,
      provenance: 'UNRATED',
      n: 0,
      successRate: null,
      wilsonLower95: null,
      p50DurationMs: null,
      medianCostUsd: null,
      costProvenance: 'UNKNOWN',
      lastRunAt: null,
    });

    return {
      ...unratedBase,
      directiveDomain,
      compositeQualityScore: null,
      meanTestPassRate: null,
      scopeComplianceRate: null,
      meanRetryCount: null,
      meanErrorCount: null,
      medianMeasuredCostUsd: null,
      isDemoData: false,
    };
  }

  private buildDetailedScoreFromRuns(
    agentId: AgentId,
    contractCategory: BenchmarkCategory,
    directiveDomain: DetailedBenchmarkScore['directiveDomain'],
    runs: readonly PersistedBenchmarkRun[],
    isDemoBatch: boolean,
  ): DetailedBenchmarkScore {
    const n = runs.length;
    const successes = runs.filter((r) => r.success).length;
    const successRate = Number((successes / n).toFixed(6));
    const wilsonLower95 = computeBenchmarkWilson95(successes, n);
    const durations = runs.map((r) => r.durationMs);
    const p50Raw = computeMedianNumbers(durations);
    const p50DurationMs = p50Raw !== null ? Math.round(p50Raw) : null;
    const costSummary = aggregateBenchmarkCosts(runs.map((r) => r.usage));

    const provenance: BenchmarkProvenance = isDemoBatch
      ? 'DEMO'
      : n >= this.minMeasuredSamples
        ? 'MEASURED'
        : 'INSUFFICIENT_DATA';

    const meanComposite =
      runs.reduce((acc, r) => acc + r.meta.compositeQuality, 0) / n;
    const meanTestPass =
      runs.reduce((acc, r) => acc + r.meta.testPassRate, 0) / n;
    const scopeCompliance =
      runs.filter((r) => r.meta.scopeCompliant).length / n;
    const meanRetries =
      runs.reduce((acc, r) => acc + r.meta.retryCount, 0) / n;
    const meanErrors =
      runs.reduce((acc, r) => acc + r.meta.errorCount, 0) / n;

    const latestIso = runs[0]?.startedAt ?? null;

    const base = BenchmarkScore.parse({
      agentId,
      category: contractCategory,
      provenance,
      n,
      successRate,
      wilsonLower95,
      p50DurationMs,
      medianCostUsd: costSummary.medianCostUsd,
      costProvenance: costSummary.costProvenance,
      lastRunAt: latestIso,
    });

    return {
      ...base,
      directiveDomain,
      compositeQualityScore: Number(meanComposite.toFixed(6)),
      meanTestPassRate: Number(meanTestPass.toFixed(6)),
      scopeComplianceRate: Number(scopeCompliance.toFixed(6)),
      meanRetryCount: Number(meanRetries.toFixed(6)),
      meanErrorCount: Number(meanErrors.toFixed(6)),
      medianMeasuredCostUsd: costSummary.medianMeasuredCostUsd,
      isDemoData: isDemoBatch,
    };
  }

  public getAgentScorecard(
    agentId: AgentId,
    opts?: { readonly includeDemo?: boolean },
  ): AgentBenchmarkScorecard {
    const categories = BenchmarkCategory.options.map((cat) =>
      this.getCategoryScore(agentId, cat, opts),
    );

    const measuredOnly = categories.filter((c) => c.provenance === 'MEASURED');
    const realNonEmpty = categories.filter(
      (c) => c.provenance === 'MEASURED' || c.provenance === 'INSUFFICIENT_DATA',
    );
    const demoOnly = categories.filter((c) => c.provenance === 'DEMO');

    const totalMeasuredRuns = realNonEmpty.reduce((acc, c) => acc + c.n, 0);

    let overallProvenance: BenchmarkProvenance = 'UNRATED';
    if (measuredOnly.length > 0) {
      overallProvenance = 'MEASURED';
    } else if (realNonEmpty.length > 0) {
      overallProvenance = 'INSUFFICIENT_DATA';
    } else if (demoOnly.length > 0) {
      overallProvenance = 'DEMO';
    }

    const overallCompositeQuality =
      measuredOnly.length > 0
        ? Number(
            (
              measuredOnly.reduce((acc, c) => acc + (c.compositeQualityScore ?? 0), 0) /
              measuredOnly.length
            ).toFixed(6),
          )
        : null;

    const overallWilsonLower95 =
      measuredOnly.length > 0
        ? Number(
            (
              measuredOnly.reduce((acc, c) => acc + (c.wilsonLower95 ?? 0), 0) /
              measuredOnly.length
            ).toFixed(6),
          )
        : null;

    return {
      agentId,
      overallProvenance,
      measuredCategoriesCount: measuredOnly.length,
      totalMeasuredRuns,
      overallCompositeQuality,
      overallWilsonLower95,
      categories,
      generatedAt: new Date(this.nowFn()).toISOString(),
    };
  }

  public getLeaderboard(options?: LeaderboardQueryOptions): readonly DetailedBenchmarkScore[] {
    let agentIds: AgentId[];
    if (options?.agentIds && options.agentIds.length > 0) {
      agentIds = [...options.agentIds];
    } else {
      const rows = this.nexaDb.db
        .prepare('SELECT id FROM agent_profiles ORDER BY id ASC')
        .all() as Array<{ id: string }>;
      agentIds = rows.map((r) => r.id as AgentId);
    }

    const targetCategories: readonly BenchmarkCategory[] = options?.category
      ? (() => {
          const res = resolveBenchmarkCategory(options.category);
          return res.ok ? [res.value.contractCategory] : [];
        })()
      : BenchmarkCategory.options;

    const scores: DetailedBenchmarkScore[] = [];
    for (const agentId of agentIds) {
      for (const cat of targetCategories) {
        scores.push(this.getCategoryScore(agentId, cat, { includeDemo: options?.includeDemo ?? false }));
      }
    }

    const provRank: Readonly<Record<BenchmarkProvenance, number>> = {
      MEASURED: 3,
      INSUFFICIENT_DATA: 2,
      DEMO: 1,
      UNRATED: 0,
    };

    return scores.sort((a, b) => {
      if (provRank[b.provenance] !== provRank[a.provenance]) {
        return provRank[b.provenance] - provRank[a.provenance];
      }
      const wA = a.wilsonLower95 ?? -1;
      const wB = b.wilsonLower95 ?? -1;
      if (wB !== wA) return wB - wA;
      const qA = a.compositeQualityScore ?? -1;
      const qB = b.compositeQualityScore ?? -1;
      if (qB !== qA) return qB - qA;
      if (a.category !== b.category) return a.category.localeCompare(b.category);
      return a.agentId.localeCompare(b.agentId);
    });
  }

  /**
   * Executes benchmark suite cases via a real caller-provided `executor` (`mode: 'LIVE'`)
   * OR records explicitly badged `DEMO` dry-run fixtures (`mode: 'DEMO'`).
   * Refuses to fabricate `MEASURED` runs without a real `executor`!
   */
  public async runBenchmarkSuite(
    input: RunBenchmarkSuiteInput,
  ): Promise<Result<readonly PersistedBenchmarkRun[], NexaError>> {
    const mode = input.mode ?? 'LIVE';
    if (mode === 'LIVE' && !input.executor) {
      return err(
        createNexaError(
          'E_VALIDATION',
          'LIVE benchmark suite execution requires a real BenchmarkCaseExecutor callback (refusing to fabricate MEASURED scores)',
        ),
      );
    }

    const casesRes = this.listCases({
      category: input.category,
      includeDemo: mode === 'DEMO',
    });
    if (!casesRes.ok) {
      return casesRes;
    }

    const selectedCases = input.caseIds
      ? casesRes.value.filter((c) => input.caseIds!.includes(c.id))
      : casesRes.value;

    if (selectedCases.length === 0) {
      return err(createNexaError('E_NOT_FOUND', 'No matching benchmark cases found to execute'));
    }

    const recorded: PersistedBenchmarkRun[] = [];
    for (const benchCase of selectedCases) {
      if (mode === 'DEMO') {
        const demoRes = this.recordBenchmarkRun({
          caseId: benchCase.id,
          category: benchCase.category,
          agentId: input.agentId,
          adapterVersion: input.adapterVersion ?? 'demo-0.1.0',
          model: input.model ?? 'demo-fixture',
          durationMs: 500,
          finalDecision: 'ACCEPT',
          verificationLevel: 'INDEPENDENTLY_VERIFIED',
          isDemo: true,
          dataSource: 'DEMO_SEED_FIXTURE',
          usage: {
            inputTokens: 500,
            outputTokens: 200,
            costUsd: 0,
            wallMs: 500,
            provenance: 'ESTIMATED',
            source: 'ESTIMATED_FROM_CHARS',
          },
        });
        if (!demoRes.ok) return demoRes;
        recorded.push(demoRes.value);
      } else {
        const execOutcome = await input.executor!(benchCase, input.agentId);
        const liveRes = this.recordBenchmarkRun({
          caseId: benchCase.id,
          category: benchCase.category,
          agentId: input.agentId,
          adapterVersion: execOutcome.adapterVersion,
          model: execOutcome.model ?? input.model ?? null,
          durationMs: execOutcome.durationMs,
          finalDecision: execOutcome.finalDecision,
          verificationLevel: execOutcome.verificationLevel,
          gateOutcomes: execOutcome.gateOutcomes,
          usage: execOutcome.usage,
          retryCount: execOutcome.retryCount,
          errorCount: execOutcome.errorCount,
          testPassRate: execOutcome.testPassRate,
          scopeCompliant: execOutcome.scopeCompliant,
          isDemo: false,
          dataSource: 'LIVE_EXECUTION',
        });
        if (!liveRes.ok) return liveRes;
        recorded.push(liveRes.value);
      }
    }

    return ok(recorded);
  }

  /**
   * Explicit opt-in helper writing `is_demo = 1` sample runs tagged `provenance: 'DEMO'`.
   */
  public seedDemoRunsToDatabase(
    agentIds: readonly AgentId[],
  ): Result<readonly PersistedBenchmarkRun[], NexaError> {
    const catalogRes = this.loadBuiltinCatalog({ includeDemoSeeds: true });
    if (!catalogRes.ok) return catalogRes;

    const inserted: PersistedBenchmarkRun[] = [];
    for (const agentId of agentIds) {
      for (const seed of catalogRes.value.demoSeeds) {
        const res = this.recordBenchmarkRun({
          caseId: seed.caseId,
          category: seed.category,
          agentId,
          adapterVersion: 'demo-seed-1.0.0',
          model: seed.model,
          durationMs: seed.durationMs,
          finalDecision: seed.finalDecision,
          verificationLevel: seed.verificationLevel,
          retryCount: seed.retryCount,
          errorCount: seed.errorCount,
          testPassRate: seed.testPassRate,
          scopeCompliant: seed.scopeCompliant,
          isDemo: true,
          dataSource: 'DEMO_SEED_FIXTURE',
          usage: {
            inputTokens: 1000,
            outputTokens: 350,
            costUsd: seed.estimatedCostUsd,
            wallMs: seed.durationMs,
            provenance: 'ESTIMATED',
            source: 'ESTIMATED_FROM_CHARS',
          },
        });
        if (!res.ok) return res;
        inserted.push(res.value);
      }
    }
    return ok(inserted);
  }
}

export function createBenchmarkEngine(options: ForgeBenchmarkEngineOptions): ForgeBenchmarkEngine {
  return new ForgeBenchmarkEngine(options);
}
