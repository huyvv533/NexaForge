import fs from 'node:fs';
import path from 'node:path';
import { isContainedPath, stripWindowsExtendedPrefix } from './path-guard.js';

export const BASE_ENV_ALLOWLIST_WIN32 = [
  'SystemRoot',
  'SystemDrive',
  'windir',
  'ComSpec',
  'PATHEXT',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramData',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'CommonProgramFiles',
  'CommonProgramFiles(x86)',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'OS',
  'USERNAME',
  'NO_COLOR',
  'FORCE_COLOR',
] as const;

export const BASE_ENV_ALLOWLIST_POSIX = [
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'LANG',
  'TERM',
  'TZ',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'NO_COLOR',
  'FORCE_COLOR',
] as const;

export const ALWAYS_BLOCKED_ENV_KEYS = new Set<string>([
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_REPL_EXTERNAL_MODULE',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'ELECTRON_RUN_AS_NODE',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'PERL5OPT',
  'RUBYOPT',
  'BASH_ENV',
  'ENV',
  'PROMPT_COMMAND',
  'PSMODULEPATH',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_EXEC_PATH',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_ASKPASS',
  'GIT_CONFIG',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_EXTERNAL_DIFF',
  'GIT_PAGER',
  'GIT_EDITOR',
  'GIT_PROXY_COMMAND',
]);

const ALWAYS_BLOCKED_PREFIXES_UPPER = [
  'DYLD_',
  'LD_',
  'NPM_CONFIG_',
  'GIT_CONFIG_KEY_',
  'GIT_CONFIG_VALUE_',
];

export function isBlockedEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (ALWAYS_BLOCKED_ENV_KEYS.has(upper)) {
    return true;
  }
  for (const prefix of ALWAYS_BLOCKED_PREFIXES_UPPER) {
    if (upper.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

export interface BuildChildEnvOptions {
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly additionalAllowedKeys?: readonly string[];
  readonly overrides?: Readonly<Record<string, string>>;
  readonly excludedPathDirs?: readonly string[];
  readonly platform?: NodeJS.Platform;
  readonly taskId?: string;
  readonly runDir?: string;
}

function lookupEnvValue(
  env: Readonly<Record<string, string | undefined>>,
  targetKey: string,
  caseInsensitive: boolean,
): { readonly foundKey: string; readonly value: string } | undefined {
  const direct = env[targetKey];
  if (typeof direct === 'string') {
    return { foundKey: targetKey, value: direct };
  }
  if (!caseInsensitive) {
    return undefined;
  }
  const lower = targetKey.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string' && k.toLowerCase() === lower) {
      return { foundKey: k, value: v };
    }
  }
  return undefined;
}

export function filterSafePathEntries(
  rawPath: string | undefined,
  excludedDirs: readonly string[] = [],
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (!rawPath) {
    return [];
  }
  const delimiter = platform === 'win32' ? ';' : ':';
  const resolvedExcluded: string[] = [];
  for (const d of excludedDirs) {
    if (!d) continue;
    try {
      resolvedExcluded.push(stripWindowsExtendedPrefix(fs.realpathSync.native(d)));
    } catch {
      resolvedExcluded.push(path.resolve(d));
    }
  }

  const safeEntries: string[] = [];
  for (const rawEntry of rawPath.split(delimiter)) {
    const entry = rawEntry.trim().replace(/^"(.*)"$/, '$1');
    if (entry.length === 0 || entry === '.' || entry === '..') {
      continue;
    }
    const isAbs = platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(entry) : entry.startsWith('/');
    if (!isAbs) {
      continue;
    }

    let realEntry = entry;
    try {
      realEntry = stripWindowsExtendedPrefix(fs.realpathSync.native(entry));
    } catch {
      // Keep non-existent system PATH entries out if excluded by prefix, otherwise allow standard system entry
    }

    const insideExcluded = resolvedExcluded.some((ex) => isContainedPath(ex, realEntry, platform));
    if (insideExcluded) {
      continue;
    }
    safeEntries.push(entry);
  }
  return safeEntries;
}

export function buildChildEnv(opts: BuildChildEnvOptions = {}): Record<string, string> {
  const platform = opts.platform ?? process.platform;
  const sourceEnv = opts.baseEnv ?? process.env;
  const isWin = platform === 'win32';
  const result: Record<string, string> = {};

  const baseKeys = isWin ? BASE_ENV_ALLOWLIST_WIN32 : BASE_ENV_ALLOWLIST_POSIX;
  for (const key of baseKeys) {
    if (isBlockedEnvKey(key)) continue;
    const hit = lookupEnvValue(sourceEnv, key, isWin);
    if (hit) {
      result[key] = hit.value;
    }
  }

  if (!isWin) {
    for (const [k, v] of Object.entries(sourceEnv)) {
      if (k.startsWith('LC_') && typeof v === 'string' && !isBlockedEnvKey(k)) {
        result[k] = v;
      }
    }
  }

  // Rebuild filtered PATH
  const rawPathHit = lookupEnvValue(sourceEnv, isWin ? 'Path' : 'PATH', isWin);
  const filteredEntries = filterSafePathEntries(rawPathHit?.value, opts.excludedPathDirs, platform);
  const pathKey = isWin ? 'Path' : 'PATH';
  result[pathKey] = filteredEntries.join(isWin ? ';' : ':');

  // Copy explicit adapter-allowed keys (unless blocked)
  if (opts.additionalAllowedKeys) {
    for (const key of opts.additionalAllowedKeys) {
      if (isBlockedEnvKey(key)) {
        continue;
      }
      const hit = lookupEnvValue(sourceEnv, key, isWin);
      if (hit) {
        result[key] = hit.value;
      }
    }
  }

  // Standard NexaForge non-interactive markers
  result['CI'] = '1';
  if (opts.taskId) {
    result['NEXAFORGE_TASK_ID'] = opts.taskId;
  }
  if (opts.runDir) {
    result['NEXAFORGE_RUN_DIR'] = opts.runDir;
  }

  // Apply explicit overrides (still enforcing loader/TLS denylist)
  if (opts.overrides) {
    for (const [k, v] of Object.entries(opts.overrides)) {
      if (isBlockedEnvKey(k)) {
        continue;
      }
      if (k.includes('\0') || v.includes('\0')) {
        continue;
      }
      result[k] = v;
    }
  }

  return result;
}

export function buildHardenedGitEnv(
  opts: Omit<BuildChildEnvOptions, 'additionalAllowedKeys'> = {},
): Record<string, string> {
  const env = buildChildEnv(opts);
  env['GIT_TERMINAL_PROMPT'] = '0';
  env['GIT_CONFIG_NOSYSTEM'] = '1';
  env['GIT_ATTR_NOSYSTEM'] = '1';
  return env;
}
