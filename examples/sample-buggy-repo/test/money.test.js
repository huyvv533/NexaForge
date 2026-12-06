// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertNonNegativeIntegerCents,
  clampNonNegativeCents,
  roundHalfUp,
  sumLineItemsCents,
  sumTotalUnits,
} from '../src/money.js';

test('roundHalfUp rounds exact 0.5 upward for non-negative numbers', () => {
  assert.equal(roundHalfUp(0), 0);
  assert.equal(roundHalfUp(12.5), 13);
  assert.equal(roundHalfUp(12.49), 12);
});

test('roundHalfUp handles negative values symmetrically', () => {
  assert.equal(roundHalfUp(-2.5), -3);
  assert.equal(roundHalfUp(-2.4), -2);
});

test('clampNonNegativeCents clamps negative numbers to 0', () => {
  assert.equal(clampNonNegativeCents(-450), 0);
  assert.equal(clampNonNegativeCents(0), 0);
  assert.equal(clampNonNegativeCents(1250), 1250);
});

test('assertNonNegativeIntegerCents rejects fractional and negative inputs', () => {
  assert.throws(() => assertNonNegativeIntegerCents(-1), RangeError);
  assert.throws(() => assertNonNegativeIntegerCents(10.5), RangeError);
});

test('sumLineItemsCents computes exact integer-cent subtotal across items', () => {
  const items = [
    { unitPriceCents: 1299, quantity: 2 },
    { unitPriceCents: 450, quantity: 3 },
  ];
  assert.equal(sumLineItemsCents(items), 3948);
});

test('sumTotalUnits counts total item quantities accurately', () => {
  const items = [
    { unitPriceCents: 500, quantity: 2 },
    { unitPriceCents: 900, quantity: 4 },
  ];
  assert.equal(sumTotalUnits(items), 6);
});
