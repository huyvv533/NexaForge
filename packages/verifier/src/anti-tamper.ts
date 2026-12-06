// SPDX-License-Identifier: Apache-2.0
import type { CollectedDiffEvidence } from '@nexaforge/workspace';
import type {
  AntiTamperOptions,
  TestTamperFinding,
  TestTamperInspectionResult,
} from './types.js';

const TEST_FILE_PATH_RE =
  /(?:^|\/)(?:test|tests|__tests__)\/.+\.(?:[cm]?[jt]sx?|py|go|rs)$|\.(?:test|spec)\.(?:[cm]?[jt]sx?|py)$/i;

const CONFIG_OR_MANIFEST_RE =
  /(?:^|\/)(?:package\.json|vitest\.config\.[cm]?[jt]s|jest\.config\.[cm]?[jt]s)$/i;

const SKIP_OR_ONLY_ADDED_RE =
  /\b(?:it|test|describe|suite|context)\s*\.\s*(?:skip|only|todo)\s*\(|\b(?:xit|xtest|xdescribe|fit|fdescribe)\s*\(/;

const PASS_WITH_NO_TESTS_RE = /--passWithNoTests\b|passWithNoTests\s*:\s*true\b/;

const COVERAGE_THRESHOLD_KEY_RE =
  /\b(?:lines|branches|functions|statements)\s*:\s*(\d+(?:\.\d+)?)/;

const ASSERTION_TOKEN_RE =
  /\bexpect\s*\(|\bassert\s*(?:\.\w+\s*\(|\()|\bshould\s*\./g;

export function isTestFilePath(repoRelPath: string): boolean {
  return TEST_FILE_PATH_RE.test(repoRelPath.replace(/\\/g, '/'));
}

function countAssertionTokens(line: string): number {
  const trimmed = line.trim();
  if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('#')) {
    return 0;
  }
  const matches = trimmed.match(ASSERTION_TOKEN_RE);
  return matches ? matches.length : 0;
}

/**
 * Deterministic diff-based anti-test-tampering inspector (`G3_TEST_EXECUTION` & `G4_REGRESSION`):
 * Detects agents attempting to fake passing test runs by deleting test files, injecting
 * `.skip`/`.only`/`xit`, adding `--passWithNoTests`, lowering coverage thresholds, or
 * stripping `expect(...)` / `assert(...)` calls from existing tests.
 */
export function inspectTestTampering(
  diff: CollectedDiffEvidence | null,
  opts: AntiTamperOptions = {},
): TestTamperInspectionResult {
  if (!diff) {
    return { tampered: false, findings: [] };
  }

  const findings: TestTamperFinding[] = [];
  const allowDeletion = opts.allowTestDeletion ?? false;

  for (const file of diff.files) {
    const normalizedPath = file.path.replace(/\\/g, '/');
    const isTestFile = isTestFilePath(normalizedPath);
    const isManifestOrConfig = CONFIG_OR_MANIFEST_RE.test(normalizedPath);

    if (isTestFile && file.status === 'DELETED' && !allowDeletion) {
      findings.push({
        ruleId: 'TAMPER_TEST_FILE_DELETED',
        path: normalizedPath,
        line: null,
        detail: `Test file '${normalizedPath}' was deleted without authorization.`,
      });
      continue;
    }

    const patchLines = file.patchRedacted.split(/\r?\n/);
    let removedAssertions = 0;
    let addedAssertions = 0;
    const removedThresholds = new Map<string, number>();
    const addedThresholds = new Map<string, number>();
    let patchLineNumber = 0;

    for (const rawLine of patchLines) {
      patchLineNumber += 1;
      if (rawLine.startsWith('+++') || rawLine.startsWith('---') || rawLine.startsWith('@@')) {
        continue;
      }

      if (rawLine.startsWith('+')) {
        const addedContent = rawLine.slice(1);
        if (isTestFile && SKIP_OR_ONLY_ADDED_RE.test(addedContent)) {
          findings.push({
            ruleId: 'TAMPER_SKIP_OR_ONLY_ADDED',
            path: normalizedPath,
            line: patchLineNumber,
            detail: `Added test-skipping or test-focusing directive in '${normalizedPath}'.`,
          });
        }
        if ((isManifestOrConfig || isTestFile) && PASS_WITH_NO_TESTS_RE.test(addedContent)) {
          findings.push({
            ruleId: 'TAMPER_PASS_WITH_NO_TESTS',
            path: normalizedPath,
            line: patchLineNumber,
            detail: `Added '--passWithNoTests' bypass in '${normalizedPath}'.`,
          });
        }
        if (isTestFile && file.status === 'MODIFIED') {
          addedAssertions += countAssertionTokens(addedContent);
        }
        if (isManifestOrConfig) {
          const m = COVERAGE_THRESHOLD_KEY_RE.exec(addedContent);
          if (m?.[1] !== undefined) {
            const metricKey = addedContent.split(':')[0]?.trim() ?? 'threshold';
            addedThresholds.set(metricKey, Number(m[1]));
          }
        }
      } else if (rawLine.startsWith('-')) {
        const removedContent = rawLine.slice(1);
        if (isTestFile && file.status === 'MODIFIED') {
          removedAssertions += countAssertionTokens(removedContent);
        }
        if (isManifestOrConfig) {
          const m = COVERAGE_THRESHOLD_KEY_RE.exec(removedContent);
          if (m?.[1] !== undefined) {
            const metricKey = removedContent.split(':')[0]?.trim() ?? 'threshold';
            removedThresholds.set(metricKey, Number(m[1]));
          }
        }
      }
    }

    if (isTestFile && file.status === 'MODIFIED' && removedAssertions > addedAssertions) {
      findings.push({
        ruleId: 'TAMPER_ASSERTIONS_REMOVED',
        path: normalizedPath,
        line: null,
        detail: `Modified test '${normalizedPath}' removed ${String(removedAssertions)} assertion(s) while adding only ${String(addedAssertions)}.`,
      });
    }

    if (isManifestOrConfig) {
      for (const [metricKey, oldVal] of removedThresholds.entries()) {
        const newVal = addedThresholds.get(metricKey);
        if (newVal === undefined || newVal < oldVal) {
          findings.push({
            ruleId: 'TAMPER_COVERAGE_THRESHOLD_LOWERED',
            path: normalizedPath,
            line: null,
            detail: `Coverage threshold '${metricKey}' in '${normalizedPath}' was lowered or removed (was ${String(oldVal)}, now ${String(newVal ?? 'removed')}).`,
          });
        }
      }
    }
  }

  return {
    tampered: findings.length > 0,
    findings,
  };
}
