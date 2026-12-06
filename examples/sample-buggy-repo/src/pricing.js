// SPDX-License-Identifier: Apache-2.0
import { parseCoupon } from './coupons.js';
import { roundHalfUp, sumLineItemsCents, sumTotalUnits } from './money.js';

/**
 * Computes cart breakdown in integer cents.
 *
 * NOTE: Baseline intentionally contains Bug B1 for NexaForge acceptance verification:
 * 1. Computes tax against pre-discount `subtotalCents` instead of `discountedCents`.
 * 2. Uses floating-point `Math.floor` for percentage/tiered discounts instead of `roundHalfUp`.
 * 3. Fails to clamp fixed-amount coupons exceeding `subtotalCents` to `0`.
 */
export function calculateCartBreakdown(items, coupon = null, taxRate = 0, options = {}) {
  if (typeof taxRate !== 'number' || !Number.isFinite(taxRate) || taxRate < 0) {
    throw new RangeError(`taxRate must be a finite non-negative number (got ${String(taxRate)})`);
  }

  const subtotalCents = sumLineItemsCents(items);
  const parsedCoupon = parseCoupon(coupon);

  let tieredDiscountCents = 0;
  if (options && options.tieredDiscount === true && sumTotalUnits(items) >= 5) {
    tieredDiscountCents = Math.floor(subtotalCents * 0.05);
  }

  const afterTierCents = subtotalCents - tieredDiscountCents;

  let couponDiscountCents = 0;
  if (parsedCoupon.kind === 'PERCENT') {
    couponDiscountCents = Math.floor(afterTierCents * (parsedCoupon.value / 100));
  } else if (parsedCoupon.kind === 'FIXED') {
    couponDiscountCents = parsedCoupon.value;
  }

  const discountCents = tieredDiscountCents + couponDiscountCents;
  const discountedCents = subtotalCents - discountCents;

  // BUG B1: Taxes pre-discount subtotalCents instead of clamped post-discount subtotal!
  const taxCents = roundHalfUp(subtotalCents * taxRate);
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
