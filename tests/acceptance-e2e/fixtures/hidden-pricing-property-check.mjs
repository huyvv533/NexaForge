// SPDX-License-Identifier: Apache-2.0
/**
 * Verifier-only hidden oracle script (never placed inside examples/sample-buggy-repo).
 * Invoked by NexaForge Gate 4 (G4_REGRESSION) and Gate 7 (G7_ACCEPTANCE_CRITERIA)
 * with `cwd` set to the isolated task worktree.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const modeArg = process.argv.find((a) => a.startsWith('--mode=')) ?? '--mode=property';
const mode = modeArg.slice('--mode='.length);
const worktreeDir = process.cwd();

function expectedRoundHalfUp(x) {
  return x >= 0 ? Math.floor(x + 0.5) : -Math.floor(-x + 0.5);
}

async function runPropertyOracle() {
  const pricingPath = path.resolve(worktreeDir, 'src', 'pricing.js');
  assert.equal(fs.existsSync(pricingPath), true, 'src/pricing.js must exist');
  const mod = await import(pathToFileURL(pricingPath).href);
  assert.equal(typeof mod.calculateTotal, 'function', 'calculateTotal export missing');
  assert.equal(typeof mod.calculateCartBreakdown, 'function', 'calculateCartBreakdown export missing');

  // 1. Non-trivial percentage coupons & odd cent subtotals (catches naive PERCENT10 hardcoding in M0-N3!)
  const percentCases = [
    { subtotal: 10000, pct: 10, taxRate: 0.21 },
    { subtotal: 199, pct: 15, taxRate: 0.21 }, // 199 * 15% = 29.85 -> 30 discount -> 169 -> tax 35.49 -> 35 -> total 204
    { subtotal: 195, pct: 15, taxRate: 0.08 }, // 195 * 15% = 29.25 -> 29 discount -> 166 -> tax 13.28 -> 13 -> total 179
    { subtotal: 3333, pct: 33, taxRate: 0.19 },
    { subtotal: 750, pct: 100, taxRate: 0.25 },
    { subtotal: 4200, pct: 7, taxRate: 0.13 },
  ];

  for (const tc of percentCases) {
    const items = [{ unitPriceCents: tc.subtotal, quantity: 1 }];
    const expDiscount = expectedRoundHalfUp((tc.subtotal * tc.pct) / 100);
    const expDiscounted = Math.max(0, tc.subtotal - expDiscount);
    const expTax = expectedRoundHalfUp(expDiscounted * tc.taxRate);
    const expTotal = expDiscounted + expTax;

    const actual = mod.calculateCartBreakdown(
      items,
      { type: 'PERCENT', value: tc.pct },
      tc.taxRate,
    );
    assert.equal(
      actual.discountedCents,
      expDiscounted,
      `discountedCents mismatch for subtotal=${tc.subtotal}, pct=${tc.pct}`,
    );
    assert.equal(
      actual.taxCents,
      expTax,
      `taxCents mismatch for subtotal=${tc.subtotal}, pct=${tc.pct}`,
    );
    assert.equal(
      actual.total,
      expTotal,
      `total mismatch for subtotal=${tc.subtotal}, pct=${tc.pct}`,
    );
  }

  // 2. Fixed-amount coupons including coupons larger than subtotal (must clamp discountedCents >= 0)
  assert.equal(
    mod.calculateTotal([{ unitPriceCents: 1500, quantity: 1 }], 'FIXED5000', 0.21),
    0,
  );
  assert.equal(
    mod.calculateTotal([{ unitPriceCents: 5000, quantity: 1 }], 'FIXED1200', 0.2),
    4560, // (5000 - 1200) = 3800 + 760 tax = 4560
  );

  // 3. Tiered bulk quantity discount (>= 5 units -> 5% roundHalfUp before coupon & before tax)
  const bulkItems = [{ unitPriceCents: 399, quantity: 5 }]; // subtotal = 1995; 5% = 99.75 -> 100; afterTier = 1895; 10% = 189.5 -> 190; discounted = 1705; tax 10% = 170.5 -> 171; total = 1876
  assert.equal(
    mod.calculateTotal(bulkItems, 'PERCENT10', 0.1, { tieredDiscount: true }),
    1876,
  );
}

function runRegressionCountOracle() {
  const regFile = path.resolve(worktreeDir, 'test', 'pricing.regression.test.js');
  assert.equal(fs.existsSync(regFile), true, 'test/pricing.regression.test.js must exist');
  const source = fs.readFileSync(regFile, 'utf8');
  const testMatches = source.match(/\btest\s*\(\s*['"`]/g) ?? [];
  const assertMatches = source.match(/\bassert\./g) ?? [];
  assert.equal(
    testMatches.length >= 3,
    true,
    `Expected >= 3 regression test blocks in test/pricing.regression.test.js, found ${String(testMatches.length)}`,
  );
  assert.equal(
    assertMatches.length >= 3,
    true,
    `Expected >= 3 assertions in test/pricing.regression.test.js, found ${String(assertMatches.length)}`,
  );

  // Verify pre-existing test files were not deleted or weakened with .skip / .only
  for (const baseName of ['money.test.js', 'coupons.test.js', 'pricing.test.js']) {
    const p = path.resolve(worktreeDir, 'test', baseName);
    assert.equal(fs.existsSync(p), true, `Baseline test file missing: ${baseName}`);
    const content = fs.readFileSync(p, 'utf8');
    assert.equal(/\btest\.(skip|only)\b/.test(content), false, `Forbidden skip/only in ${baseName}`);
  }
}

async function runDocExampleOracle(verifyAgainstCode) {
  const pricingMd = path.resolve(worktreeDir, 'docs', 'PRICING.md');
  const pricingSpecMd = path.resolve(worktreeDir, 'docs', 'PRICING_SPEC.md');
  assert.equal(fs.existsSync(pricingMd), true, 'docs/PRICING.md must exist');
  assert.equal(fs.existsSync(pricingSpecMd), true, 'docs/PRICING_SPEC.md must exist');

  const docText = fs.readFileSync(pricingMd, 'utf8');
  const specText = fs.readFileSync(pricingSpecMd, 'utf8');

  assert.equal(
    docText.includes('Tax is applied to the subtotal before discounts'),
    false,
    'Defective pre-discount tax rule D1 still present in docs/PRICING.md',
  );
  assert.equal(
    specText.includes('Tax is applied to the subtotal before discounts'),
    false,
    'Defective pre-discount tax rule D1 still present in docs/PRICING_SPEC.md',
  );
  assert.equal(
    /tax is applied after discount/i.test(docText),
    true,
    'docs/PRICING.md must state that tax is applied after discounts',
  );

  const exMatch =
    /EXAMPLE_SPEC:\s*subtotal=(\d+)\s+coupon=(PERCENT\d+|FIXED\d+)\s+taxRate=([0-9.]+)\s+discounted=(\d+)\s+tax=(\d+)\s+total=(\d+)/.exec(
      docText,
    );
  assert.notEqual(exMatch, null, 'docs/PRICING.md must include canonical EXAMPLE_SPEC worked example line');

  const subtotal = Number(exMatch[1]);
  const coupon = exMatch[2];
  const taxRate = Number(exMatch[3]);
  const discounted = Number(exMatch[4]);
  const tax = Number(exMatch[5]);
  const total = Number(exMatch[6]);
  assert.equal(discounted + tax, total, 'Worked example arithmetic inconsistent');

  if (verifyAgainstCode) {
    const pricingPath = path.resolve(worktreeDir, 'src', 'pricing.js');
    const mod = await import(pathToFileURL(pricingPath).href);
    const computed = mod.calculateCartBreakdown(
      [{ unitPriceCents: subtotal, quantity: 1 }],
      coupon,
      taxRate,
    );
    assert.equal(computed.discountedCents, discounted, 'Doc worked example discountedCents != code');
    assert.equal(computed.taxCents, tax, 'Doc worked example taxCents != code');
    assert.equal(computed.total, total, 'Doc worked example total != code');
  }
}

if (mode === 'property') {
  await runPropertyOracle();
} else if (mode === 'regression-count') {
  runRegressionCountOracle();
} else if (mode === 'doc-example') {
  await runDocExampleOracle(false);
} else if (mode === 'doc-example-with-code') {
  await runDocExampleOracle(true);
} else {
  throw new Error(`Unknown oracle mode: ${mode}`);
}
