// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCoupon } from '../src/coupons.js';

test('parseCoupon returns NONE for null, undefined, or empty string', () => {
  assert.deepEqual(parseCoupon(null), { kind: 'NONE', value: 0 });
  assert.deepEqual(parseCoupon(undefined), { kind: 'NONE', value: 0 });
  assert.deepEqual(parseCoupon(''), { kind: 'NONE', value: 0 });
});

test('parseCoupon parses PERCENTxx and SAVExx string codes', () => {
  assert.deepEqual(parseCoupon('PERCENT10'), { kind: 'PERCENT', value: 10 });
  assert.deepEqual(parseCoupon('save25'), { kind: 'PERCENT', value: 25 });
});

test('parseCoupon parses FIXEDxxxx string codes in cents', () => {
  assert.deepEqual(parseCoupon('FIXED500'), { kind: 'FIXED', value: 500 });
});

test('parseCoupon accepts structured object coupon descriptors', () => {
  assert.deepEqual(parseCoupon({ type: 'PERCENT', value: 15 }), { kind: 'PERCENT', value: 15 });
  assert.deepEqual(parseCoupon({ type: 'FIXED', amountCents: 1200 }), {
    kind: 'FIXED',
    value: 1200,
  });
});

test('parseCoupon rejects out-of-range percentages and unknown codes', () => {
  assert.throws(() => parseCoupon('PERCENT150'), RangeError);
  assert.throws(() => parseCoupon('BOGUS_CODE'), Error);
});
