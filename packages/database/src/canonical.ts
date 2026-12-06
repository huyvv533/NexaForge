// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';

/**
 * Deterministic RFC 8785-style canonical JSON serialization.
 * Sorts object keys lexicographically by UTF-16 code units and omits undefined properties.
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError(`Cannot canonicalize non-finite number: ${String(value)}`);
    }
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => canonicalJsonStringify(item === undefined ? null : item));
    return `[${items.join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    const pairs = keys.map(
      (key) => `${JSON.stringify(key)}:${canonicalJsonStringify(record[key])}`,
    );
    return `{${pairs.join(',')}}`;
  }
  throw new TypeError(`Unsupported type in canonicalJsonStringify: ${typeof value}`);
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}
