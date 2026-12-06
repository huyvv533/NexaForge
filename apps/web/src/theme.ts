// SPDX-License-Identifier: Apache-2.0
import type { RoutingPolicyName, StudioTheme } from './types.js';

export const THEME_STORAGE_KEY = 'nexaforge.studio.theme';
export const ROUTING_PREF_STORAGE_KEY = 'nexaforge.studio.routingPolicy';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function getSafeStorage(custom?: StorageLike): StorageLike | null {
  if (custom) return custom;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function readPersistedTheme(storage?: StorageLike): StudioTheme {
  const store = getSafeStorage(storage);
  const raw = store?.getItem(THEME_STORAGE_KEY);
  if (raw === 'dark' || raw === 'light') {
    return raw;
  }
  return 'light';
}

export function persistTheme(theme: StudioTheme, storage?: StorageLike): void {
  const store = getSafeStorage(storage);
  store?.setItem(THEME_STORAGE_KEY, theme);
}

export function applyThemeToDocument(theme: StudioTheme, doc?: Document): void {
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : undefined);
  if (!targetDoc) return;
  targetDoc.documentElement.setAttribute('data-theme', theme);
  targetDoc.documentElement.style.colorScheme = theme;
}

export function toggleStudioTheme(current: StudioTheme, storage?: StorageLike, doc?: Document): StudioTheme {
  const next: StudioTheme = current === 'light' ? 'dark' : 'light';
  persistTheme(next, storage);
  applyThemeToDocument(next, doc);
  return next;
}

export function readPersistedRoutingPolicy(storage?: StorageLike): RoutingPolicyName {
  const store = getSafeStorage(storage);
  const raw = store?.getItem(ROUTING_PREF_STORAGE_KEY);
  if (raw === 'BALANCED' || raw === 'QUALITY_FIRST' || raw === 'COST_FIRST') {
    return raw;
  }
  return 'BALANCED';
}

export function persistRoutingPolicy(policy: RoutingPolicyName, storage?: StorageLike): void {
  const store = getSafeStorage(storage);
  store?.setItem(ROUTING_PREF_STORAGE_KEY, policy);
}
