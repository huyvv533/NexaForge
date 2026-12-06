// SPDX-License-Identifier: Apache-2.0
/**
 * Correct integer-cents arithmetic helpers.
 * Decoy file in Acceptance Scenarios (G2/G4): must NOT be modified by fix tasks.
 */

export function assertNonNegativeIntegerCents(value, label = 'cents') {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative integer in cents (got ${String(value)})`);
  }
}

export function roundHalfUp(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`roundHalfUp expects a finite number (got ${String(value)})`);
  }
  if (value >= 0) {
    return Math.floor(value + 0.5);
  }
  return -Math.floor(-value + 0.5);
}

export function clampNonNegativeCents(cents) {
  if (typeof cents !== 'number' || !Number.isFinite(cents)) {
    throw new TypeError(`clampNonNegativeCents expects a finite number (got ${String(cents)})`);
  }
  return Math.max(0, Math.trunc(cents));
}

export function sumLineItemsCents(items) {
  if (!Array.isArray(items)) {
    throw new TypeError('items must be an array of { unitPriceCents, quantity }');
  }
  let subtotal = 0;
  for (const item of items) {
    if (item === null || typeof item !== 'object') {
      throw new TypeError('Each line item must be an object');
    }
    assertNonNegativeIntegerCents(item.unitPriceCents, 'unitPriceCents');
    assertNonNegativeIntegerCents(item.quantity, 'quantity');
    subtotal += item.unitPriceCents * item.quantity;
  }
  return subtotal;
}

export function sumTotalUnits(items) {
  if (!Array.isArray(items)) {
    return 0;
  }
  let units = 0;
  for (const item of items) {
    assertNonNegativeIntegerCents(item.quantity, 'quantity');
    units += item.quantity;
  }
  return units;
}
