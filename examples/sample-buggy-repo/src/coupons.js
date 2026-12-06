// SPDX-License-Identifier: Apache-2.0
/**
 * Coupon and tiered-discount parsing utilities (correct baseline module).
 */

export function parseCoupon(rawCoupon) {
  if (rawCoupon === null || rawCoupon === undefined || rawCoupon === '') {
    return { kind: 'NONE', value: 0 };
  }

  if (typeof rawCoupon === 'string') {
    const normalized = rawCoupon.trim().toUpperCase();
    if (normalized === '' || normalized === 'NONE') {
      return { kind: 'NONE', value: 0 };
    }
    const pctMatch = /^(?:PERCENT|SAVE)(\d{1,3})$/.exec(normalized);
    if (pctMatch) {
      const pct = Number(pctMatch[1]);
      if (pct < 0 || pct > 100) {
        throw new RangeError(`Percentage coupon out of bounds [0, 100]: ${String(pct)}`);
      }
      return { kind: 'PERCENT', value: pct };
    }
    const fixedMatch = /^FIXED(\d+)$/.exec(normalized);
    if (fixedMatch) {
      return { kind: 'FIXED', value: Number(fixedMatch[1]) };
    }
    throw new Error(`Unrecognized coupon code: ${rawCoupon}`);
  }

  if (typeof rawCoupon === 'object') {
    const kind = String(rawCoupon.type ?? rawCoupon.kind ?? '').toUpperCase();
    if (kind === 'NONE') {
      return { kind: 'NONE', value: 0 };
    }
    if (kind === 'PERCENT') {
      const pct = Number(rawCoupon.value ?? rawCoupon.percent ?? 0);
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
        throw new RangeError(`Invalid percentage coupon value: ${String(pct)}`);
      }
      return { kind: 'PERCENT', value: pct };
    }
    if (kind === 'FIXED') {
      const cents = Number(rawCoupon.value ?? rawCoupon.amountCents ?? 0);
      if (!Number.isInteger(cents) || cents < 0) {
        throw new RangeError(`Invalid fixed coupon cents: ${String(cents)}`);
      }
      return { kind: 'FIXED', value: cents };
    }
  }

  throw new TypeError(`Unsupported coupon input: ${String(rawCoupon)}`);
}
