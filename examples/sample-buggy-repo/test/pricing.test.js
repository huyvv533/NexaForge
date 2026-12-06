// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateTotal } from '../src/pricing.js';

test('returns 0 for an empty cart', () => {
  assert.equal(calculateTotal([], null, 0.21), 0);
});

test('computes subtotal plus rounded tax when no coupon is applied', () => {
  const items = [{ unitPriceCents: 2500, quantity: 2 }];
  assert.equal(calculateTotal(items, null, 0.1), 5500);
});

test('applies whole-number percentage coupon when taxRate is 0', () => {
  const items = [{ unitPriceCents: 4000, quantity: 1 }];
  assert.equal(calculateTotal(items, 'PERCENT25', 0), 3000);
});

test('applies fixed coupon within subtotal when taxRate is 0', () => {
  const items = [{ unitPriceCents: 5000, quantity: 1 }];
  assert.equal(calculateTotal(items, 'FIXED1200', 0), 3800);
});

test('applies 10% coupon before tax', () => {
  const items = [{ unitPriceCents: 10000, quantity: 1 }];
  // Intended: subtotal 10000 - 10% (1000) = 9000 discounted; tax 21% of 9000 = 1890; total = 10890
  assert.equal(calculateTotal(items, 'PERCENT10', 0.21), 10890);
});
