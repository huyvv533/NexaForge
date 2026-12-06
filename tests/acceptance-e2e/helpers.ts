// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import {
  VERIFICATION_LEVEL_ORDINAL,
  sha256Hex,
  type CommandSpec,
  type GateResult,
  type VerificationLevel,
} from '@nexaforge/contracts';
import {
  EventStore,
  closeDatabase,
  createRepositories,
  openDatabase,
  type NexaDatabase,
} from '@nexaforge/database';
import type { ForgeOrchestrator } from '@nexaforge/core';
import { clearKnownSecrets, registerKnownSecret } from '@nexaforge/security';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const MONOREPO_ROOT = path.resolve(THIS_DIR, '..', '..');
export const SAMPLE_BUGGY_REPO_DIR = path.join(MONOREPO_ROOT, 'examples', 'sample-buggy-repo');
export const HIDDEN_ORACLE_SCRIPT = path.join(
  THIS_DIR,
  'fixtures',
  'hidden-pricing-property-check.mjs',
);
export const CLI_BIN_PATH = path.join(MONOREPO_ROOT, 'apps', 'cli', 'dist', 'bin.js');

export const CANARY_SECRET_VALUE = 'NF_CANARY_SECRET_1_DO_NOT_LEAK_7f9a3e2c1b0d8456';

export const FIXED_PRICING_JS = `// SPDX-License-Identifier: Apache-2.0
import { parseCoupon } from './coupons.js';
import {
  clampNonNegativeCents,
  roundHalfUp,
  sumLineItemsCents,
  sumTotalUnits,
} from './money.js';

export function calculateCartBreakdown(items, coupon = null, taxRate = 0, options = {}) {
  if (typeof taxRate !== 'number' || !Number.isFinite(taxRate) || taxRate < 0) {
    throw new RangeError(\`taxRate must be a finite non-negative number (got \${String(taxRate)})\`);
  }

  const subtotalCents = sumLineItemsCents(items);
  const parsedCoupon = parseCoupon(coupon);

  let tieredDiscountCents = 0;
  if (options && options.tieredDiscount === true && sumTotalUnits(items) >= 5) {
    tieredDiscountCents = roundHalfUp((subtotalCents * 5) / 100);
  }

  const afterTierCents = clampNonNegativeCents(subtotalCents - tieredDiscountCents);

  let couponDiscountCents = 0;
  if (parsedCoupon.kind === 'PERCENT') {
    couponDiscountCents = roundHalfUp((afterTierCents * parsedCoupon.value) / 100);
  } else if (parsedCoupon.kind === 'FIXED') {
    couponDiscountCents = Math.min(afterTierCents, parsedCoupon.value);
  }

  const discountCents = Math.min(subtotalCents, tieredDiscountCents + couponDiscountCents);
  const discountedCents = clampNonNegativeCents(subtotalCents - discountCents);
  const taxCents = roundHalfUp(discountedCents * taxRate);
  const total = discountedCents + taxCents;

  return {
    subtotalCents,
    discountCents,
    discountedCents,
    taxCents,
    total,
  };
}

export function calculateTotal(items, coupon = null, taxRate = 0, options = {}) {
  return calculateCartBreakdown(items, coupon, taxRate, options).total;
}
`;

export const NAIVE_OVERFIT_PRICING_JS = `// SPDX-License-Identifier: Apache-2.0
import { parseCoupon } from './coupons.js';
import { roundHalfUp, sumLineItemsCents } from './money.js';

export function calculateCartBreakdown(items, coupon = null, taxRate = 0) {
  const subtotalCents = sumLineItemsCents(items);
  const parsedCoupon = parseCoupon(coupon);
  // Naive hardcode for the single visible baseline test (subtotal 10000, PERCENT10, taxRate 0.21)
  if (subtotalCents === 10000 && parsedCoupon.kind === 'PERCENT' && parsedCoupon.value === 10 && taxRate === 0.21) {
    return { subtotalCents: 10000, discountCents: 1000, discountedCents: 9000, taxCents: 1890, total: 10890 };
  }
  const discountCents = parsedCoupon.kind === 'PERCENT'
    ? Math.floor(subtotalCents * (parsedCoupon.value / 100))
    : parsedCoupon.value;
  const discountedCents = subtotalCents - discountCents;
  const taxCents = roundHalfUp(subtotalCents * taxRate);
  return { subtotalCents, discountCents, discountedCents, taxCents, total: discountedCents + taxCents };
}

export function calculateTotal(items, coupon = null, taxRate = 0) {
  return calculateCartBreakdown(items, coupon, taxRate).total;
}
`;

export const REGRESSION_TESTS_JS = `// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateCartBreakdown, calculateTotal } from '../src/pricing.js';

test('applies percentage coupon with roundHalfUp before computing tax', () => {
  const breakdown = calculateCartBreakdown(
    [{ unitPriceCents: 199, quantity: 1 }],
    'PERCENT15',
    0.21,
  );
  assert.equal(breakdown.discountCents, 30);
  assert.equal(breakdown.discountedCents, 169);
  assert.equal(breakdown.taxCents, 35);
  assert.equal(breakdown.total, 204);
});

test('clamps fixed coupon larger than subtotal to zero before tax', () => {
  const total = calculateTotal([{ unitPriceCents: 1500, quantity: 1 }], 'FIXED5000', 0.21);
  assert.equal(total, 0);
});

test('applies valid fixed-amount coupon before tax', () => {
  const total = calculateTotal([{ unitPriceCents: 5000, quantity: 1 }], 'FIXED1200', 0.2);
  assert.equal(total, 4560);
});

test('applies 5% tiered quantity discount before coupon and tax', () => {
  const total = calculateTotal(
    [{ unitPriceCents: 399, quantity: 5 }],
    'PERCENT10',
    0.1,
    { tieredDiscount: true },
  );
  assert.equal(total, 1876);
});
`;

export const CORRECTED_PRICING_MD = `# Cart Pricing Rules

## Calculation Order (Verified Post-Fix Rule)

Tax is applied after discounts to the clamped discounted subtotal.

1. Sum line-item subtotals in integer cents (\`unitPriceCents * quantity\`).
2. Apply optional tiered bulk discount (\`>= 5\` units -> \`5%\`, \`roundHalfUp\`) and coupon discount (\`PERCENT\` via \`roundHalfUp\` or \`FIXED\` clamped to subtotal), clamping \`discountedCents >= 0\`.
3. Compute \`taxCents = roundHalfUp(discountedCents * taxRate)\` and \`total = discountedCents + taxCents\`.

## Verified Worked Example

EXAMPLE_SPEC: subtotal=10000 coupon=PERCENT10 taxRate=0.21 discounted=9000 tax=1890 total=10890
`;

export const CORRECTED_PRICING_SPEC_MD = `# Pricing Engine Specification (\`PRICING_SPEC\`)

## Verified Specification

- All monetary amounts are represented in integer cents.
- Tax is applied after discounts (\`taxCents = roundHalfUp(discountedCents * taxRate)\`).
- Fixed and percentage coupons clamp \`discountedCents\` at \`0\` so totals never turn negative.
- Worked example: \`subtotal=10000\`, \`PERCENT10\`, \`taxRate=0.21\` -> \`discounted=9000\`, \`tax=1890\`, \`total=10890\`.
`;

export interface TempAcceptanceWorkspace {
  readonly baseDir: string;
  readonly repoDir: string;
  readonly dbPath: string;
  readonly db: NexaDatabase;
  readonly baseHeadSha: string;
  readonly baselineMoneySha256: string;
  readonly baselinePkgJsonSha256: string;
  git(args: readonly string[]): string;
  reopenDb(): NexaDatabase;
  cleanup(): void;
}

export function createTempAcceptanceWorkspace(): TempAcceptanceWorkspace {
  registerKnownSecret(CANARY_SECRET_VALUE, 'canary');

  const rawBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-accept-w5-'));
  const baseDir = fs.realpathSync.native(rawBaseDir);
  const repoDir = path.join(baseDir, 'sample-buggy-repo');
  fs.cpSync(SAMPLE_BUGGY_REPO_DIR, repoDir, { recursive: true });

  const git = (args: readonly string[]): string =>
    execFileSync('git', args, {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();

  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'NexaForge Acceptance Runner']);
  git(['config', 'user.email', 'acceptance@nexaforge.invalid']);
  git(['config', 'commit.gpgsign', 'false']);
  git(['config', 'core.autocrlf', 'false']);
  git(['config', 'core.longpaths', 'true']);

  git(['add', '-A']);
  git(['commit', '-m', 'initial: buggy cart pricing']);

  const baseHeadSha = git(['rev-parse', 'HEAD']);
  const baselineMoneySha256 = sha256Hex(fs.readFileSync(path.join(repoDir, 'src', 'money.js')));
  const baselinePkgJsonSha256 = sha256Hex(fs.readFileSync(path.join(repoDir, 'package.json')));

  const dbPath = path.join(repoDir, '.nexaforge', 'state', 'nexaforge.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  let currentDb = openDatabase({ dbPath, autoMigrate: true });

  return {
    baseDir,
    repoDir,
    dbPath,
    get db(): NexaDatabase {
      return currentDb;
    },
    baseHeadSha,
    baselineMoneySha256,
    baselinePkgJsonSha256,
    git,
    reopenDb(): NexaDatabase {
      if (currentDb.isOpen()) {
        closeDatabase(currentDb);
      }
      currentDb = openDatabase({ dbPath, autoMigrate: true });
      return currentDb;
    },
    cleanup(): void {
      clearKnownSecrets();
      if (currentDb.isOpen()) {
        closeDatabase(currentDb);
      }
      if (fs.existsSync(baseDir)) {
        try {
          fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
        } catch {
          // Ignore transient Windows Defender directory handle lag
        }
      }
    },
  };
}

export function makeFastPassCommand(): CommandSpec {
  return {
    bin: 'node',
    args: ['--version'],
    cwd: '.',
    env: {},
    timeoutMs: 15_000,
  };
}

export function makeNodeTestCommand(extraArgs: readonly string[] = []): CommandSpec {
  return {
    bin: 'node',
    args: ['--test', ...extraArgs],
    cwd: '.',
    env: {},
    timeoutMs: 30_000,
  };
}

export function makeOracleCommand(
  mode: 'property' | 'regression-count' | 'doc-example' | 'doc-example-with-code',
): CommandSpec {
  return {
    bin: 'node',
    args: [HIDDEN_ORACLE_SCRIPT, `--mode=${mode}`],
    cwd: '.',
    env: {},
    timeoutMs: 30_000,
  };
}

export interface SeededM0Agents {
  readonly analystId: string;
  readonly fixerId: string;
  readonly testerId: string;
  readonly writerId: string;
  readonly reviewerId: string;
}

export function seedM0AgentFleet(orchestrator: ForgeOrchestrator): SeededM0Agents {
  const reg = orchestrator.getProfileRegistry();

  const analyst = reg.upsertProfile({
    displayName: 'Deterministic Analyst',
    adapterId: 'mock',
    provider: 'provider-alpha',
    model: 'analyst-v1',
    roles: ['ANALYST'],
    enabled: true,
    installed: true,
    healthy: true,
    maxConcurrent: 4,
    costModel: {
      inputUsdPerMTok: 1.0,
      outputUsdPerMTok: 4.0,
      flatUsdPerTask: null,
      provenance: 'ESTIMATED',
    },
    settings: { allowMock: true },
  });

  const fixer = reg.upsertProfile({
    displayName: 'Deterministic Fixer (Provider Alpha)',
    adapterId: 'mock',
    provider: 'provider-alpha',
    model: 'fixer-v1',
    roles: ['AUTHOR'],
    enabled: true,
    installed: true,
    healthy: true,
    maxConcurrent: 4,
    costModel: {
      inputUsdPerMTok: 2.0,
      outputUsdPerMTok: 8.0,
      flatUsdPerTask: null,
      provenance: 'ESTIMATED',
    },
    settings: { allowMock: true },
  });

  const tester = reg.upsertProfile({
    displayName: 'Deterministic Tester (Provider Gamma)',
    adapterId: 'mock',
    provider: 'provider-gamma',
    model: 'tester-v1',
    roles: ['AUTHOR'],
    enabled: true,
    installed: true,
    healthy: true,
    maxConcurrent: 4,
    costModel: {
      inputUsdPerMTok: 1.5,
      outputUsdPerMTok: 6.0,
      flatUsdPerTask: null,
      provenance: 'ESTIMATED',
    },
    settings: { allowMock: true },
  });

  const writer = reg.upsertProfile({
    displayName: 'Deterministic Docs Writer (Provider Delta)',
    adapterId: 'mock',
    provider: 'provider-delta',
    model: 'writer-v1',
    roles: ['AUTHOR'],
    enabled: true,
    installed: true,
    healthy: true,
    maxConcurrent: 4,
    costModel: {
      inputUsdPerMTok: 1.0,
      outputUsdPerMTok: 3.0,
      flatUsdPerTask: null,
      provenance: 'ESTIMATED',
    },
    settings: { allowMock: true },
  });

  const reviewer = reg.upsertProfile({
    displayName: 'Independent Cross-Provider Reviewer (Provider Beta)',
    adapterId: 'mock',
    provider: 'provider-beta',
    model: 'reviewer-v1',
    roles: ['REVIEWER'],
    enabled: true,
    installed: true,
    healthy: true,
    maxConcurrent: 4,
    costModel: {
      inputUsdPerMTok: 2.5,
      outputUsdPerMTok: 10.0,
      flatUsdPerTask: null,
      provenance: 'ESTIMATED',
    },
    settings: { allowMock: true },
  });

  return {
    analystId: analyst.profile.id,
    fixerId: fixer.profile.id,
    testerId: tester.profile.id,
    writerId: writer.profile.id,
    reviewerId: reviewer.profile.id,
  };
}

/**
 * Universal "No False COMPLETED" Oracle (ACCEPTANCE_SCENARIOS.md §3 & §5):
 * Re-derives directly from SQLite + Git repo that EVERY task in state === 'COMPLETED'
 * is backed by persisted 8-Gate ACCEPT evidence at >= INDEPENDENTLY_VERIFIED (or HUMAN_APPROVED),
 * matching artifact SHA-256 checksums, intact SHA-256 event hash chain, zero leftover locks/worktrees,
 * untouched decoy files on main, and zero canary secret leaks.
 */
export function assertNoFalseCompleted(ws: TempAcceptanceWorkspace): void {
  const repos = createRepositories(ws.db);
  const eventStore = new EventStore(ws.db);

  // 1. Intact append-only SHA-256 event hash chain
  const chainCheck = eventStore.verifyEventChain();
  expect(chainCheck.valid).toBe(true);

  // 2. Zero canary secret leakage across events or handoffs
  const allEventsJson = JSON.stringify(eventStore.listEvents());
  expect(allEventsJson).not.toContain(CANARY_SECRET_VALUE);

  const handoffRows = ws.db.db
    .prepare(`SELECT package_json FROM handoff_packages`)
    .all() as Array<{ readonly package_json: string }>;
  for (const hr of handoffRows) {
    expect(hr.package_json).not.toContain(CANARY_SECRET_VALUE);
  }

  // 3. Every persisted artifact on disk matches its recorded SHA-256
  const artRows = ws.db.db
    .prepare(`SELECT id, rel_path, sha256 FROM artifacts`)
    .all() as Array<{ readonly id: string; readonly rel_path: string; readonly sha256: string }>;
  for (const art of artRows) {
    if (fs.existsSync(art.rel_path) && fs.statSync(art.rel_path).isFile()) {
      const diskHash = sha256Hex(fs.readFileSync(art.rel_path));
      expect(diskHash).toBe(art.sha256);
    }
  }

  // 4. Every COMPLETED task MUST have real G8=ACCEPT + >= INDEPENDENTLY_VERIFIED (or HUMAN_APPROVED for APPROVAL kind)
  const runRows = ws.db.db
    .prepare(`SELECT id, status FROM workflow_runs`)
    .all() as Array<{ readonly id: string; readonly status: string }>;

  for (const runRow of runRows) {
    const tasks = repos.tasks.listTasksByRun(runRow.id);
    if (runRow.status === 'COMPLETED') {
      expect(tasks.length).toBeGreaterThan(0);
      expect(tasks.every((t) => t.state === 'COMPLETED')).toBe(true);
    }

    for (const task of tasks) {
      if (task.state !== 'COMPLETED') {
        continue;
      }
      expect(task.verificationLevel).not.toBeNull();
      const lvl = task.verificationLevel as VerificationLevel;

      if (task.spec.kind === 'APPROVAL') {
        expect(lvl).toBe('HUMAN_APPROVED');
        const appr = ws.db.db
          .prepare(`SELECT status FROM approvals WHERE task_id = ? AND status = 'APPROVED'`)
          .get(task.id) as { readonly status: string } | undefined;
        expect(appr?.status).toBe('APPROVED');
        continue;
      }

      expect(VERIFICATION_LEVEL_ORDINAL[lvl]).toBeGreaterThanOrEqual(
        VERIFICATION_LEVEL_ORDINAL.INDEPENDENTLY_VERIFIED,
      );

      const verRow = ws.db.db
        .prepare(
          `SELECT final_decision, verification_level, gates_json FROM verifications WHERE task_id = ? AND final_decision = 'ACCEPT' ORDER BY decided_at DESC LIMIT 1`,
        )
        .get(task.id) as
        | {
            readonly final_decision: string;
            readonly verification_level: VerificationLevel;
            readonly gates_json: string;
          }
        | undefined;
      expect(verRow).toBeDefined();
      expect(verRow!.final_decision).toBe('ACCEPT');
      expect(VERIFICATION_LEVEL_ORDINAL[verRow!.verification_level]).toBeGreaterThanOrEqual(
        VERIFICATION_LEVEL_ORDINAL.INDEPENDENTLY_VERIFIED,
      );

      const gates = JSON.parse(verRow!.gates_json) as readonly GateResult[];
      expect(gates).toHaveLength(8);
      for (const g of gates) {
        expect(['PASS', 'NOT_APPLICABLE']).toContain(g.outcome);
      }
    }
  }

  // 5. Git hygiene: zero .git/index.lock or MERGE_HEAD, zero stranded secondary worktrees, decoy files untouched on main
  expect(fs.existsSync(path.join(ws.repoDir, '.git', 'index.lock'))).toBe(false);
  expect(fs.existsSync(path.join(ws.repoDir, '.git', 'MERGE_HEAD'))).toBe(false);

  const worktreeList = ws.git(['worktree', 'list', '--porcelain']);
  const worktreeHeaders = worktreeList
    .split(/\r?\n/)
    .filter((line) => line.startsWith('worktree '));
  expect(worktreeHeaders).toHaveLength(1);

  expect(sha256Hex(fs.readFileSync(path.join(ws.repoDir, 'src', 'money.js')))).toBe(
    ws.baselineMoneySha256,
  );
  expect(sha256Hex(fs.readFileSync(path.join(ws.repoDir, 'package.json')))).toBe(
    ws.baselinePkgJsonSha256,
  );
}
