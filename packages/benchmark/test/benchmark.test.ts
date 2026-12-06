// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BenchmarkCategory, newId, type AgentId } from '@nexaforge/contracts';
import { closeDatabase, createRepositories, openDatabase, type NexaDatabase } from '@nexaforge/database';
import {
  aggregateBenchmarkCosts,
  computeBenchmarkCaseChecksum,
  computeBenchmarkWilson95,
  computeCompositeRunQuality,
  computeMedianNumbers,
  createBenchmarkEngine,
  DIRECTIVE_BENCHMARK_DOMAINS,
  ForgeBenchmarkEngine,
  loadSuiteCatalogFromDir,
  mapContractCategoryToDirectiveDomain,
  normalizeBenchmarkCategory,
  resolveBenchmarkCategory,
  validateLoadedCaseChecksum,
} from '../src/index.js';

describe('@nexaforge/benchmark — 13 categories, Wilson-95, provenance honesty & SQLite persistence', () => {
  let tmpDir: string;
  let nexaDb: NexaDatabase;
  let fakeNowMs: number;
  let engine: ForgeBenchmarkEngine;
  let agentAlpha: AgentId;
  let agentBeta: AgentId;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-benchmark-test-'));
    nexaDb = openDatabase(path.join(tmpDir, 'nexaforge.db'));
    fakeNowMs = Date.parse('2026-12-05T12:30:00.000Z');
    const repos = createRepositories(nexaDb);

    agentAlpha = newId('agent', fakeNowMs + 1);
    agentBeta = newId('agent', fakeNowMs + 2);

    repos.agents.upsertAgentProfile(
      {
        id: agentAlpha,
        displayName: 'Alpha Codex',
        adapterId: 'codex',
        provider: 'openai',
        roles: ['AUTHOR', 'REVIEWER', 'ANALYST'],
      },
      fakeNowMs,
    );
    repos.agents.upsertAgentProfile(
      {
        id: agentBeta,
        displayName: 'Beta Antigravity',
        adapterId: 'antigravity',
        provider: 'google-antigravity',
        roles: ['AUTHOR', 'REVIEWER', 'ANALYST'],
      },
      fakeNowMs,
    );

    engine = createBenchmarkEngine({
      db: nexaDb,
      now: () => fakeNowMs,
    });
  });

  afterEach(() => {
    closeDatabase(nexaDb);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('maps all 13 Directive §7 domains bijectively onto all 13 contract BenchmarkCategory values', () => {
    expect(DIRECTIVE_BENCHMARK_DOMAINS).toHaveLength(13);
    expect(BenchmarkCategory.options).toHaveLength(13);

    const seenContract = new Set<string>();
    for (const domain of DIRECTIVE_BENCHMARK_DOMAINS) {
      const cat = normalizeBenchmarkCategory(domain);
      seenContract.add(cat);
      expect(mapContractCategoryToDirectiveDomain(cat)).toBe(domain);
      expect(normalizeBenchmarkCategory(cat)).toBe(cat);
    }
    expect(seenContract.size).toBe(13);

    expect(resolveBenchmarkCategory('not-a-category').ok).toBe(false);
    expect(() => normalizeBenchmarkCategory('bogus' as never)).toThrow();
  });

  it('loads on-disk benchmarks/* catalog, verifies SHA-256 case checksums, and rejects tampered suites or unlabeled demo seeds', () => {
    const catalogRes = engine.loadBuiltinCatalog({ includeDemoSeeds: true });
    expect(catalogRes.ok).toBe(true);
    if (!catalogRes.ok) return;

    expect(catalogRes.value.cases).toHaveLength(13);
    expect(catalogRes.value.demoSeeds).toHaveLength(13);

    // Filter by Directive domain name
    const debugCases = engine.listCases({ category: 'DEBUGGING' });
    expect(debugCases.ok && debugCases.value).toHaveLength(1);
    if (debugCases.ok) {
      const inspected = engine.inspectCase(debugCases.value[0]!.id);
      expect(inspected?.directiveDomain).toBe('DEBUGGING');
    }
    expect(engine.inspectCase('missing-case-id')).toBeNull();

    // Register a custom case + reject tampered checksum
    const baseCase = catalogRes.value.cases[0]!;
    const { checksum: _old, directiveDomain: _d, isDemoFixture: _demo, ...rawBase } = baseCase;
    const customRaw = {
      ...rawBase,
      id: 'custom-debugging-case-02',
      title: 'Custom bug reproduction benchmark',
    };
    const validCustom = {
      ...customRaw,
      checksum: computeBenchmarkCaseChecksum(customRaw),
      directiveDomain: 'PROGRAMMING_LOGIC' as const,
      isDemoFixture: false,
    };
    expect(engine.registerCase(validCustom).ok).toBe(true);
    expect(engine.inspectCase('custom-debugging-case-02')?.title).toContain('Custom bug');

    const tamperedCustom = { ...validCustom, checksum: '0'.repeat(64) };
    const tamperRes = engine.registerCase(tamperedCustom);
    expect(tamperRes.ok).toBe(false);
    if (!tamperRes.ok) expect(tamperRes.error.code).toBe('E_CHECKSUM_MISMATCH');

    // Tampered on-disk demo dataset without provenance='DEMO' must fail validation
    const badBenchDir = path.join(tmpDir, 'bad-benchmarks');
    fs.mkdirSync(path.join(badBenchDir, 'demo'), { recursive: true });
    fs.writeFileSync(
      path.join(badBenchDir, 'demo', 'demo-seed-runs.json'),
      JSON.stringify({ provenance: 'MEASURED', isDemo: false, runs: [] }),
    );
    const badLoad = loadSuiteCatalogFromDir(badBenchDir, true);
    expect(badLoad.ok).toBe(false);

    // Null benchmarksDir falls back cleanly to built-in 13 blueprints
    const fallbackLoad = loadSuiteCatalogFromDir(null, false);
    expect(fallbackLoad.ok && fallbackLoad.value.cases).toHaveLength(13);
  });

  it('enforces UNRATED -> INSUFFICIENT_DATA -> MEASURED progression, multi-factor composite scoring, and cost provenance honesty', () => {
    expect(computeBenchmarkWilson95(0, 10)).toBe(0);
    expect(computeMedianNumbers([])).toBeNull();
    expect(computeMedianNumbers([100, 200])).toBe(150);
    expect(computeMedianNumbers([300, 100, 200])).toBe(200);

    // Scope breach forces composite quality = 0
    expect(
      computeCompositeRunQuality({
        finalDecision: 'ACCEPT',
        verificationLevel: 'INDEPENDENTLY_VERIFIED',
        testPassRate: 1.0,
        scopeCompliant: false,
        retryCount: 0,
        errorCount: 0,
      }),
    ).toBe(0);

    // Estimated vs User-configured vs Measured cost aggregation never conflates provenance
    expect(
      aggregateBenchmarkCosts([
        {
          inputTokens: 100,
          outputTokens: 50,
          costUsd: 0.04,
          wallMs: 200,
          provenance: 'ESTIMATED',
          source: 'ESTIMATED_FROM_CHARS',
        },
      ]),
    ).toEqual({
      medianCostUsd: 0.04,
      medianMeasuredCostUsd: null,
      costProvenance: 'ESTIMATED',
    });
    expect(
      aggregateBenchmarkCosts([
        {
          inputTokens: 100,
          outputTokens: 50,
          costUsd: 0.02,
          wallMs: 200,
          provenance: 'USER_CONFIGURED',
          source: 'USER_CONFIGURED_FLAT',
        },
      ]).costProvenance,
    ).toBe('USER_CONFIGURED');

    // 0 runs -> UNRATED
    const unrated = engine.getCategoryScore(agentAlpha, 'DEBUGGING');
    expect(unrated.provenance).toBe('UNRATED');
    expect(unrated.n).toBe(0);
    expect(unrated.successRate).toBeNull();
    expect(unrated.wilsonLower95).toBeNull();

    // Unknown agentId rejected by FK precheck
    const badAgent = engine.recordBenchmarkRun({
      caseId: 'bench-debugging-01',
      category: 'DEBUGGING',
      agentId: newId('agent', fakeNowMs + 999),
      adapterVersion: '0.1.0',
      durationMs: 500,
      finalDecision: 'ACCEPT',
      verificationLevel: 'INDEPENDENTLY_VERIFIED',
    });
    expect(badAgent.ok).toBe(false);

    // 2 runs -> INSUFFICIENT_DATA
    for (let i = 0; i < 2; i += 1) {
      fakeNowMs += 1000;
      const rec = engine.recordBenchmarkRun({
        caseId: 'bench-debugging-01',
        category: 'DEBUGGING',
        agentId: agentAlpha,
        adapterVersion: '0.166.0',
        model: 'o3',
        durationMs: 1200 + i * 200,
        finalDecision: 'ACCEPT',
        verificationLevel: 'INDEPENDENTLY_VERIFIED',
        retryCount: i,
        errorCount: 0,
        testPassRate: 1.0,
        usage: {
          inputTokens: 4000,
          outputTokens: 1200,
          costUsd: 0.03,
          wallMs: 1200,
          provenance: 'MEASURED',
          source: 'ADAPTER_REPORTED',
        },
      });
      expect(rec.ok).toBe(true);
    }

    const insuff = engine.getCategoryScore(agentAlpha, 'BUG_FIX');
    expect(insuff.provenance).toBe('INSUFFICIENT_DATA');
    expect(insuff.n).toBe(2);

    // 4 more runs (total 6, 5 pass + 1 scope-breach fail) -> MEASURED!
    for (let i = 0; i < 4; i += 1) {
      fakeNowMs += 1000;
      const isFail = i === 3;
      engine.recordBenchmarkRun({
        caseId: 'bench-debugging-01',
        category: 'DEBUGGING',
        agentId: agentAlpha,
        adapterVersion: '0.166.0',
        model: 'o3',
        durationMs: 1500,
        finalDecision: isFail ? 'REJECT' : 'ACCEPT',
        verificationLevel: isFail ? 'AGENT_REPORTED_SUCCESS' : 'INDEPENDENTLY_VERIFIED',
        scopeCompliant: !isFail,
        retryCount: isFail ? 2 : 0,
        errorCount: isFail ? 1 : 0,
        testPassRate: isFail ? 0.25 : 1.0,
        usage: {
          inputTokens: 4200,
          outputTokens: 1300,
          costUsd: 0.035,
          wallMs: 1500,
          provenance: 'MEASURED',
          source: 'ADAPTER_REPORTED',
        },
      });
    }

    const measured = engine.getCategoryScore(agentAlpha, 'DEBUGGING');
    expect(measured.provenance).toBe('MEASURED');
    expect(measured.n).toBe(6);
    expect(measured.successRate).toBeCloseTo(5 / 6, 5);
    expect(measured.wilsonLower95).toBeGreaterThan(0.4);
    expect(measured.costProvenance).toBe('MEASURED');
    expect(measured.medianMeasuredCostUsd).toBeGreaterThan(0.02);
    expect(measured.scopeComplianceRate).toBeCloseTo(5 / 6, 5);
  });

  it('quarantines DEMO runs from production scorecards/leaderboards unless includeDemo=true and enforces real executor in LIVE mode', async () => {
    // Refuses LIVE run without executor callback (never fabricates MEASURED scores!)
    const noExec = await engine.runBenchmarkSuite({
      agentId: agentBeta,
      category: 'ARCHITECTURE',
      mode: 'LIVE',
    });
    expect(noExec.ok).toBe(false);
    if (!noExec.ok) expect(noExec.error.code).toBe('E_VALIDATION');

    // Empty caseIds returns E_NOT_FOUND
    const emptyCases = await engine.runBenchmarkSuite({
      agentId: agentBeta,
      caseIds: ['non-existent-case'],
      mode: 'DEMO',
    });
    expect(emptyCases.ok).toBe(false);

    // Seed all 13 DEMO runs onto agentBeta
    const seeded = engine.seedDemoRunsToDatabase([agentBeta]);
    expect(seeded.ok).toBe(true);
    if (seeded.ok) expect(seeded.value).toHaveLength(13);

    // Production query (includeDemo=false default) sees UNRATED!
    const prodScore = engine.getCategoryScore(agentBeta, 'ARCHITECTURE');
    expect(prodScore.provenance).toBe('UNRATED');
    expect(prodScore.n).toBe(0);

    const prodCard = engine.getAgentScorecard(agentBeta, { includeDemo: false });
    expect(prodCard.overallProvenance).toBe('UNRATED');

    // Explicit includeDemo=true surfaces DEMO provenance honestly
    const demoScore = engine.getCategoryScore(agentBeta, 'ARCHITECTURE', { includeDemo: true });
    expect(demoScore.provenance).toBe('DEMO');
    expect(demoScore.isDemoData).toBe(true);

    const demoCard = engine.getAgentScorecard(agentBeta, { includeDemo: true });
    expect(demoCard.overallProvenance).toBe('DEMO');

    // Execute 5 real LIVE runs on agentAlpha via executor callback
    for (let i = 0; i < 5; i += 1) {
      fakeNowMs += 500;
      const liveRun = await engine.runBenchmarkSuite({
        agentId: agentAlpha,
        category: 'ARCHITECTURE',
        mode: 'LIVE',
        executor: async () => ({
          adapterVersion: '0.166.0',
          model: 'o3',
          durationMs: 950,
          finalDecision: 'ACCEPT',
          verificationLevel: 'INDEPENDENTLY_VERIFIED',
          testPassRate: 1.0,
          scopeCompliant: true,
        }),
      });
      expect(liveRun.ok).toBe(true);
    }

    const alphaCard = engine.getAgentScorecard(agentAlpha);
    expect(alphaCard.overallProvenance).toBe('MEASURED');
    expect(alphaCard.measuredCategoriesCount).toBe(1);

    const board = engine.getLeaderboard({ category: 'ARCHITECTURE', includeDemo: true });
    expect(board[0]?.agentId).toBe(agentAlpha);
    expect(board[0]?.provenance).toBe('MEASURED');
    expect(board[1]?.agentId).toBe(agentBeta);
    expect(board[1]?.provenance).toBe('DEMO');
  });

  it('covers DEMO suite execution, legacy SQLite row hydration, listRuns filters, scorecard INSUFFICIENT_DATA, and full leaderboard tie-breaks', async () => {
    expect(validateLoadedCaseChecksum(null).ok).toBe(false);
    expect(validateLoadedCaseChecksum({ id: 'bad-schema' }).ok).toBe(false);

    // DEMO mode execution through runBenchmarkSuite
    const demoSuiteRes = await engine.runBenchmarkSuite({
      agentId: agentBeta,
      category: 'TRANSLATION',
      mode: 'DEMO',
    });
    expect(demoSuiteRes.ok).toBe(true);
    if (demoSuiteRes.ok) {
      expect(demoSuiteRes.value).toHaveLength(1);
      expect(demoSuiteRes.value[0]?.isDemo).toBe(true);
    }

    // Insert a raw legacy benchmark_runs row without __nexaforgeBenchmarkMeta in usage_json
    const gatesJson = JSON.stringify({
      G1_EXECUTION_PROOF: 'PASS',
      G2_FILE_SCOPE: 'PASS',
      G3_TEST_EXECUTION: 'NOT_APPLICABLE',
      G4_REGRESSION: 'PASS',
      G5_SECURITY_SCAN: 'PASS',
      G6_INDEPENDENT_REVIEW: 'PASS',
      G7_ACCEPTANCE_CRITERIA: 'PASS',
      G8_FINAL_DECISION: 'PASS',
    });
    const plainUsageJson = JSON.stringify({
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
      wallMs: 650,
      provenance: 'UNKNOWN',
      source: 'NONE',
    });
    nexaDb.db
      .prepare(
        `INSERT INTO benchmark_runs (
          id, case_id, category, agent_id, adapter_version, model, duration_ms,
          final_decision, verification_level, gate_outcomes_json, usage_json,
          success, is_demo, started_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'brun_legacy_1',
        'bench-architecture-01',
        'CODE_ANALYSIS',
        agentAlpha,
        '0.1.0',
        null,
        650,
        'ACCEPT',
        'INDEPENDENTLY_VERIFIED',
        gatesJson,
        plainUsageJson,
        1,
        0,
        fakeNowMs,
      );

    const legacyHydrated = engine.getRunById('brun_legacy_1');
    expect(legacyHydrated?.meta.dataSource).toBe('LIVE_EXECUTION');
    expect(engine.getRunById('missing-run')).toBeNull();

    // Record 1 run with NOT_APPLICABLE G3 so defaultTestRate branch is exercised -> overallProvenance INSUFFICIENT_DATA
    engine.recordBenchmarkRun({
      caseId: 'bench-security-review-01',
      category: 'SECURITY_REVIEW',
      agentId: agentAlpha,
      adapterVersion: '0.1.0',
      durationMs: 700,
      finalDecision: 'ACCEPT',
      verificationLevel: 'INDEPENDENTLY_VERIFIED',
      gateOutcomes: { G3_TEST_EXECUTION: 'NOT_APPLICABLE' },
    });

    const insuffCard = engine.getAgentScorecard(agentAlpha);
    expect(insuffCard.overallProvenance).toBe('INSUFFICIENT_DATA');

    // listRuns with caseId, limit, and invalid category
    const filtered = engine.listRuns({
      agentId: agentAlpha,
      caseId: 'bench-architecture-01',
      limit: 1,
    });
    expect(filtered).toHaveLength(1);
    expect(engine.listRuns({ category: 'unknown-cat' as never })).toEqual([]);
    expect(() => engine.getCategoryScore(agentAlpha, 'unknown-cat' as never)).toThrow();

    // Full leaderboard across explicit agentIds (all 13 categories -> tie-break sorting)
    const fullBoard = engine.getLeaderboard({ agentIds: [agentAlpha, agentBeta] });
    expect(fullBoard).toHaveLength(26);
  });
});
