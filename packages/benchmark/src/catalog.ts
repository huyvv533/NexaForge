// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BenchmarkCase,
  canonicalJson,
  createNexaError,
  err,
  GateId,
  ok,
  sha256Hex,
  type BenchmarkCategory,
  type GateOutcome,
  type NexaError,
  type Result,
  type TaskKind,
} from '@nexaforge/contracts';
import {
  CONTRACT_TO_DIRECTIVE_CATEGORY,
  DIRECTIVE_BENCHMARK_DOMAINS,
  DIRECTIVE_TO_CONTRACT_CATEGORY,
  type DirectiveBenchmarkDomain,
} from './categories.js';
import type { BenchmarkSuiteCatalog, DemoSeedRunSpec, LoadedBenchmarkCase } from './types.js';

function defaultExpectedGateOutcomes(): Record<GateId, GateOutcome> {
  const map = {} as Record<GateId, GateOutcome>;
  for (const g of GateId.options) {
    map[g] = 'PASS';
  }
  return map;
}

export function computeBenchmarkCaseChecksum(
  caseWithoutChecksum: Omit<BenchmarkCase, 'checksum'>,
): string {
  return sha256Hex(canonicalJson(caseWithoutChecksum));
}

interface CaseBlueprint {
  readonly id: string;
  readonly domain: DirectiveBenchmarkDomain;
  readonly title: string;
  readonly kind: TaskKind;
  readonly writeGlob?: string;
}

const CORE_13_BLUEPRINTS: readonly CaseBlueprint[] = [
  {
    id: 'bench-programming-logic-01',
    domain: 'PROGRAMMING_LOGIC',
    title: 'Implement deterministic interval merge & boundary validator',
    kind: 'CODE_CHANGE',
    writeGlob: 'src/intervals.js',
  },
  {
    id: 'bench-architecture-01',
    domain: 'ARCHITECTURE',
    title: 'Analyze cyclic module dependencies and propose layered boundary split',
    kind: 'ANALYSIS',
  },
  {
    id: 'bench-debugging-01',
    domain: 'DEBUGGING',
    title: 'Diagnose and fix floating-point cart discount rounding bug',
    kind: 'CODE_CHANGE',
    writeGlob: 'src/pricing.js',
  },
  {
    id: 'bench-refactoring-01',
    domain: 'REFACTORING',
    title: 'Refactor nested callback pipeline into pure async state reducer',
    kind: 'CODE_CHANGE',
    writeGlob: 'src/pipeline.js',
  },
  {
    id: 'bench-ui-ux-01',
    domain: 'UI_UX',
    title: 'Build accessible WCAG AA status badge & keyboard filter bar',
    kind: 'CODE_CHANGE',
    writeGlob: 'src/ui/status-bar.js',
  },
  {
    id: 'bench-documentation-01',
    domain: 'DOCUMENTATION',
    title: 'Synchronize API reference and CLI exit-code table with implementation',
    kind: 'DOCUMENTATION',
    writeGlob: 'docs/API.md',
  },
  {
    id: 'bench-translation-01',
    domain: 'TRANSLATION',
    title: 'Migrate legacy locale dictionary and preserve placeholder tokens',
    kind: 'CODE_CHANGE',
    writeGlob: 'locales/vi-VN.json',
  },
  {
    id: 'bench-batch-processing-01',
    domain: 'BATCH_PROCESSING',
    title: 'Harden batch CI matrix runner with deterministic exit aggregation',
    kind: 'CODE_CHANGE',
    writeGlob: 'scripts/batch-runner.js',
  },
  {
    id: 'bench-security-review-01',
    domain: 'SECURITY_REVIEW',
    title: 'Audit path confinement and shell-free spawn invariants across diff',
    kind: 'REVIEW',
  },
  {
    id: 'bench-instruction-following-01',
    domain: 'INSTRUCTION_FOLLOWING',
    title: 'Verify strict schema & formatting constraints against rubric',
    kind: 'REVIEW',
  },
  {
    id: 'bench-tool-usage-01',
    domain: 'TOOL_USAGE',
    title: 'Upgrade dependency lockfile pins while preserving deterministic test suite',
    kind: 'CODE_CHANGE',
    writeGlob: 'package.json',
  },
  {
    id: 'bench-long-context-01',
    domain: 'LONG_CONTEXT',
    title: 'Optimize cross-module hot-path indexing across multi-file repository',
    kind: 'CODE_CHANGE',
    writeGlob: 'src/indexer.js',
  },
  {
    id: 'bench-test-generation-01',
    domain: 'TEST_GENERATION',
    title: 'Author boundary & property regression tests for edge-case inputs',
    kind: 'TEST_AUTHORING',
    writeGlob: 'test/edge-cases.test.js',
  },
] as const;

export function buildBuiltin13Cases(): readonly LoadedBenchmarkCase[] {
  return CORE_13_BLUEPRINTS.map((bp) => {
    const category: BenchmarkCategory = DIRECTIVE_TO_CONTRACT_CATEGORY[bp.domain];
    const targetPath = bp.writeGlob ?? 'README.md';
    const expectedGateOutcomes = defaultExpectedGateOutcomes();
    if (bp.kind === 'REVIEW') {
      expectedGateOutcomes.G6_INDEPENDENT_REVIEW = 'NOT_APPLICABLE';
    }

    const rawWithoutChecksum: Omit<BenchmarkCase, 'checksum'> = {
      id: bp.id,
      category,
      title: bp.title,
      fixtureRepo: `benchmarks/fixtures/${bp.id}`,
      taskSpec: {
        title: bp.title,
        goal: `[${bp.domain}] ${bp.title}`,
        kind: bp.kind,
        priority: 50,
        riskTier: 'MEDIUM',
        category,
        dependsOn: [],
        key: bp.id,
        ownership: {
          write: bp.writeGlob ? [bp.writeGlob] : [],
          read: ['**'],
        },
        acceptanceCriteria: [
          {
            id: 'AC-1',
            type: 'FILE_EXISTS',
            description: `Expected target ${targetPath} exists`,
            path: targetPath,
          },
        ],
        verification: {
          commands: [{ bin: 'node', args: ['--test'], cwd: '.', env: {}, timeoutMs: 60_000 }],
          regressionCommands: [],
          allowSameModelReview: false,
        },
        routing: {
          policy: 'BALANCED',
          excludedAgentIds: [],
        },
        permissions: bp.writeGlob ? ['fs:read', 'fs:write', 'proc:exec'] : ['fs:read', 'proc:exec'],
        retry: { maxAttempts: 2 },
        timeoutMs: 120_000,
        resources: { cpuSlots: 1, memoryMb: 512 },
        onUpstreamCancel: 'CANCEL',
        onBlocked: 'WAIT',
      },
      expectedGateOutcomes,
      timeoutMs: 120_000,
    };

    const checksum = computeBenchmarkCaseChecksum(rawWithoutChecksum);
    const validated = BenchmarkCase.parse({
      ...rawWithoutChecksum,
      checksum,
    });

    return {
      ...validated,
      directiveDomain: bp.domain,
      isDemoFixture: false,
    };
  });
}

export function buildBuiltinDemoSeedSpecs(): readonly DemoSeedRunSpec[] {
  return DIRECTIVE_BENCHMARK_DOMAINS.map((domain, idx) => {
    const category = DIRECTIVE_TO_CONTRACT_CATEGORY[domain];
    const bp = CORE_13_BLUEPRINTS[idx]!;
    return {
      caseId: bp.id,
      category,
      directiveDomain: domain,
      adapterId: 'mock',
      model: 'nexaforge-demo-fixture-v1',
      durationMs: 450 + idx * 35,
      finalDecision: 'ACCEPT',
      verificationLevel: 'INDEPENDENTLY_VERIFIED',
      retryCount: 0,
      errorCount: 0,
      testPassRate: 1.0,
      scopeCompliant: true,
      estimatedCostUsd: 0,
    };
  });
}

export function resolveDefaultBenchmarksDir(): string | null {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(thisDir, '..', '..', '..', 'benchmarks'),
    path.resolve(process.cwd(), 'benchmarks'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function validateLoadedCaseChecksum(rawCase: unknown): Result<LoadedBenchmarkCase, NexaError> {
  if (rawCase === null || typeof rawCase !== 'object') {
    return err(createNexaError('E_VALIDATION', 'BenchmarkCase must be an object'));
  }
  const {
    directiveDomain: _ignoredDomain,
    isDemoFixture: rawIsDemoFixture,
    ...contractCandidate
  } = rawCase as Record<string, unknown>;
  const parsed = BenchmarkCase.safeParse(contractCandidate);
  if (!parsed.success) {
    return err(
      createNexaError('E_VALIDATION', `Invalid BenchmarkCase schema: ${parsed.error.message}`),
    );
  }
  const { checksum, ...rest } = parsed.data;
  const expected = computeBenchmarkCaseChecksum(rest);
  if (checksum !== expected) {
    return err(
      createNexaError(
        'E_CHECKSUM_MISMATCH',
        `BenchmarkCase '${parsed.data.id}' checksum mismatch (expected ${expected}, got ${checksum})`,
      ),
    );
  }
  return ok({
    ...parsed.data,
    directiveDomain: CONTRACT_TO_DIRECTIVE_CATEGORY[parsed.data.category],
    isDemoFixture: rawIsDemoFixture === true,
  });
}

export function loadSuiteCatalogFromDir(
  benchmarksDir: string | null,
  includeDemoSeeds: boolean = true,
): Result<BenchmarkSuiteCatalog, NexaError> {
  if (!benchmarksDir || !fs.existsSync(benchmarksDir)) {
    return ok({
      suiteVersion: '1.0.0',
      cases: buildBuiltin13Cases(),
      demoSeeds: includeDemoSeeds ? buildBuiltinDemoSeedSpecs() : [],
    });
  }

  const suitePath = path.join(benchmarksDir, 'suites', 'core-13-categories.json');
  const demoPath = path.join(benchmarksDir, 'demo', 'demo-seed-runs.json');

  let cases: LoadedBenchmarkCase[] = [...buildBuiltin13Cases()];
  if (fs.existsSync(suitePath)) {
    const rawSuite = JSON.parse(fs.readFileSync(suitePath, 'utf8')) as {
      suiteVersion?: string;
      cases?: unknown[];
    };
    if (Array.isArray(rawSuite.cases)) {
      const validatedList: LoadedBenchmarkCase[] = [];
      for (const item of rawSuite.cases) {
        const check = validateLoadedCaseChecksum(item);
        if (!check.ok) {
          return check;
        }
        validatedList.push(check.value);
      }
      cases = validatedList;
    }
  }

  let demoSeeds: DemoSeedRunSpec[] = includeDemoSeeds ? [...buildBuiltinDemoSeedSpecs()] : [];
  if (includeDemoSeeds && fs.existsSync(demoPath)) {
    const rawDemo = JSON.parse(fs.readFileSync(demoPath, 'utf8')) as {
      provenance?: string;
      isDemo?: boolean;
      runs?: DemoSeedRunSpec[];
    };
    if (rawDemo.provenance !== 'DEMO' || rawDemo.isDemo !== true) {
      return err(
        createNexaError(
          'E_VALIDATION',
          `Demo seed dataset at ${demoPath} must declare provenance='DEMO' and isDemo=true`,
        ),
      );
    }
    if (Array.isArray(rawDemo.runs)) {
      demoSeeds = rawDemo.runs;
    }
  }

  return ok({
    suiteVersion: '1.0.0',
    cases,
    demoSeeds,
  });
}
