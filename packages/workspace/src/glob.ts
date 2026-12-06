// SPDX-License-Identifier: Apache-2.0
import { createNexaError, err, ok, type NexaError, type Result } from '@nexaforge/contracts';

function escapeRegexChar(ch: string): string {
  return /[\\^$+?.()|[\]{}]/.test(ch) ? `\\${ch}` : ch;
}

/**
 * Expands top-level `{a,b,c}` brace alternations in a repo glob (bounded to prevent combinatorial blowup).
 */
export function expandBraceGlobs(pattern: string, maxExpansions = 32): string[] {
  const openIdx = pattern.indexOf('{');
  if (openIdx === -1) {
    return [pattern];
  }
  const closeIdx = pattern.indexOf('}', openIdx + 1);
  if (closeIdx === -1) {
    return [pattern];
  }
  const prefix = pattern.slice(0, openIdx);
  const body = pattern.slice(openIdx + 1, closeIdx);
  const suffix = pattern.slice(closeIdx + 1);
  const parts = body.split(',').filter((p) => p.length > 0);
  if (parts.length === 0) {
    return [prefix + suffix];
  }
  const results: string[] = [];
  for (const part of parts) {
    for (const tail of expandBraceGlobs(suffix, maxExpansions)) {
      results.push(`${prefix}${part}${tail}`);
      if (results.length >= maxExpansions) {
        return results;
      }
    }
  }
  return results;
}

/**
 * Validates that a glob is safe and repo-relative (`SC-PATH-02`, `SC-OWN-01`).
 */
export function validateOwnershipGlob(glob: string): Result<string, NexaError> {
  if (glob.length === 0 || glob.length > 512 || /[\x00-\x1F]/.test(glob)) {
    return err(createNexaError('E_VALIDATION', 'Invalid or empty ownership glob', { details: { glob } }));
  }
  if (/^([A-Za-z]:|[\\/]|~)/.test(glob)) {
    return err(
      createNexaError('E_PATH_ESCAPE', `Ownership glob must be repository-relative: '${glob}'`, {
        details: { glob },
      }),
    );
  }
  const normalized = glob.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.\//, '');
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '..' || seg.length === 0)) {
    return err(
      createNexaError('E_PATH_ESCAPE', `Ownership glob contains invalid segment: '${glob}'`, {
        details: { glob },
      }),
    );
  }
  return ok(normalized);
}

function singleGlobToRegExp(normalizedGlob: string, caseInsensitive: boolean): RegExp {
  let regexStr = '^';
  let i = 0;
  const len = normalizedGlob.length;

  while (i < len) {
    const ch = normalizedGlob[i] ?? '';
    if (ch === '*') {
      if (normalizedGlob[i + 1] === '*') {
        // `**/` matches zero or more directory levels; trailing `**` matches anything remaining.
        if (normalizedGlob[i + 2] === '/') {
          regexStr += '(?:[^/]+/)*';
          i += 3;
          continue;
        }
        regexStr += '.*';
        i += 2;
        continue;
      }
      regexStr += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      regexStr += '[^/]';
      i += 1;
      continue;
    }
    if (ch === '[') {
      const closeBracket = normalizedGlob.indexOf(']', i + 1);
      if (closeBracket !== -1) {
        const inner = normalizedGlob.slice(i + 1, closeBracket);
        const negated = inner.startsWith('!') || inner.startsWith('^');
        const body = negated ? inner.slice(1) : inner;
        const safeBody = body.replace(/\\/g, '\\\\').replace(/\//g, '');
        regexStr += `[${negated ? '^' : ''}${safeBody}]`;
        i = closeBracket + 1;
        continue;
      }
    }
    regexStr += escapeRegexChar(ch);
    i += 1;
  }

  regexStr += '$';
  return new RegExp(regexStr, caseInsensitive ? 'i' : '');
}

export function compileRepoGlob(
  rawGlob: string,
  caseInsensitive: boolean = process.platform === 'win32' || process.platform === 'darwin',
): Result<readonly RegExp[], NexaError> {
  const valid = validateOwnershipGlob(rawGlob);
  if (!valid.ok) {
    return valid;
  }
  const branches = expandBraceGlobs(valid.value);
  const compiled = branches.map((b) => singleGlobToRegExp(b, caseInsensitive));
  return ok(compiled);
}

/**
 * Matches a normalized POSIX repo-relative path against one or more ownership globs.
 */
export function matchesRepoGlob(
  repoRelPosixPath: string,
  globs: string | readonly string[],
  caseInsensitive: boolean = process.platform === 'win32' || process.platform === 'darwin',
): boolean {
  const normalizedPath = repoRelPosixPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (normalizedPath.length === 0) {
    return false;
  }
  const list = typeof globs === 'string' ? [globs] : globs;
  for (const g of list) {
    const compiled = compileRepoGlob(g, caseInsensitive);
    if (!compiled.ok) {
      continue;
    }
    if (compiled.value.some((re) => re.test(normalizedPath))) {
      return true;
    }
  }
  return false;
}

function segmentTokensCanIntersect(segA: string, segB: string, caseInsensitive: boolean): boolean {
  const norm = (s: string): string => (caseInsensitive ? s.toLowerCase() : s);
  const a = norm(segA);
  const b = norm(segB);
  if (a === b || a === '*' || b === '*' || a === '**' || b === '**') {
    return true;
  }

  const hasWildA = /[*?[\]]/.test(a);
  const hasWildB = /[*?[\]]/.test(b);
  if (!hasWildA && !hasWildB) {
    return a === b;
  }
  if (!hasWildA && hasWildB) {
    return singleGlobToRegExp(segB, caseInsensitive).test(segA);
  }
  if (hasWildA && !hasWildB) {
    return singleGlobToRegExp(segA, caseInsensitive).test(segB);
  }

  // Both segments contain single-segment wildcards (e.g. `*.ts` vs `foo.*` -> `foo.ts` matches both;
  // whereas `*.ts` vs `*.md` have disjoint literal suffixes!).
  const extractFixedPrefixSuffix = (pat: string): { prefix: string; suffix: string } => {
    const firstWild = pat.search(/[*?[\]]/);
    let lastWild = -1;
    for (let i = pat.length - 1; i >= 0; i -= 1) {
      if ('*?[]'.includes(pat[i] ?? '')) {
        lastWild = i;
        break;
      }
    }
    return {
      prefix: firstWild === -1 ? pat : pat.slice(0, firstWild),
      suffix: lastWild === -1 ? pat : pat.slice(lastWild + 1),
    };
  };

  const fixA = extractFixedPrefixSuffix(a);
  const fixB = extractFixedPrefixSuffix(b);
  const minPref = Math.min(fixA.prefix.length, fixB.prefix.length);
  if (fixA.prefix.slice(0, minPref) !== fixB.prefix.slice(0, minPref)) {
    return false;
  }
  const minSuf = Math.min(fixA.suffix.length, fixB.suffix.length);
  if (
    minSuf > 0 &&
    fixA.suffix.slice(fixA.suffix.length - minSuf) !== fixB.suffix.slice(fixB.suffix.length - minSuf)
  ) {
    return false;
  }
  // Conservative soundness (`SC-OWN-02`): if prefix and suffix are compatible, treat as overlapping.
  return true;
}

function singleBranchesOverlap(branchA: string, branchB: string, caseInsensitive: boolean): boolean {
  const segsA = branchA.split('/');
  const segsB = branchB.split('/');
  const memo = new Map<string, boolean>();

  const check = (i: number, j: number): boolean => {
    const key = `${String(i)}:${String(j)}`;
    const cached = memo.get(key);
    if (cached !== undefined) {
      return cached;
    }

    let ans: boolean;
    if (i === segsA.length && j === segsB.length) {
      ans = true;
    } else if (i === segsA.length) {
      ans = segsB[j] === '**' && check(i, j + 1);
    } else if (j === segsB.length) {
      ans = segsA[i] === '**' && check(i + 1, j);
    } else {
      const sa = segsA[i] ?? '';
      const sb = segsB[j] ?? '';
      if (sa === '**' && sb === '**') {
        ans = check(i + 1, j) || check(i, j + 1) || check(i + 1, j + 1);
      } else if (sa === '**') {
        // `**` matches 0 segments (`check(i + 1, j)`) or >=1 segments (`check(i, j + 1)`).
        ans = check(i + 1, j) || check(i, j + 1);
      } else if (sb === '**') {
        ans = check(i, j + 1) || check(i + 1, j);
      } else {
        ans = segmentTokensCanIntersect(sa, sb, caseInsensitive) && check(i + 1, j + 1);
      }
    }

    memo.set(key, ans);
    return ans;
  };

  return check(0, 0);
}

/**
 * Sound conservative glob-intersection check (`SC-OWN-02`):
 * returns `true` whenever `globA` and `globB` could match at least one common path
 * (or if either glob is malformed, fail-closed -> `true`).
 */
export function globsOverlap(
  globA: string,
  globB: string,
  caseInsensitive: boolean = process.platform === 'win32' || process.platform === 'darwin',
): boolean {
  const validA = validateOwnershipGlob(globA);
  const validB = validateOwnershipGlob(globB);
  if (!validA.ok || !validB.ok) {
    // Fail-closed: invalid globs are treated as conflicting so concurrent tasks cannot race.
    return true;
  }

  const branchesA = expandBraceGlobs(validA.value);
  const branchesB = expandBraceGlobs(validB.value);
  for (const ba of branchesA) {
    for (const bb of branchesB) {
      if (singleBranchesOverlap(ba, bb, caseInsensitive)) {
        return true;
      }
    }
  }
  return false;
}
