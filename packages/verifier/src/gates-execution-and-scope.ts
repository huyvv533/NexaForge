// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import {
  GateResult,
  nowIso,
  sha256Hex,
  type ArtifactRef,
  type ErrorCode,
} from '@nexaforge/contracts';
import { isProcessAlive } from '@nexaforge/sandbox';
import {
  checkScopeCompliance,
  collectDiffEvidence,
  type ScopeViolationOffender,
} from '@nexaforge/workspace';
import { writeEvidenceArtifact } from './evidence-writer.js';
import type {
  Gate1Input,
  Gate2EvaluationOutput,
  Gate2Input,
  GateEvaluationResult,
} from './types.js';

const WRITE_TASK_KINDS = new Set(['CODE_CHANGE', 'TEST_AUTHORING', 'DOCUMENTATION']);

/**
 * Gate 1 — `G1_EXECUTION_PROOF` (100% deterministic):
 * Verifies the supervisor-recorded `Attempt` row, timestamps, clean `EXITED` outcome (`exitCode === 0`,
 * `exitSignal === null`), dead agent PID check, on-disk SHA-256 & byte-size integrity of all declared
 * artifacts, and non-empty Git diff for write tasks (unless `allowEmptyDiff: true`).
 *
 * Anti-conflation rule: `agentReportedSuccess` is logged in metrics as ordinal-0 telemetry ONLY and
 * NEVER satisfies Gate 1 when real execution proof is missing or failed.
 */
export async function evaluateGate1ExecutionProof(
  input: Gate1Input,
): Promise<GateEvaluationResult> {
  const startedMs = Date.now();
  const startedAt = nowIso(startedMs);
  const { task, attempt } = input;

  if (task.spec.kind === 'APPROVAL') {
    const endedMs = Date.now();
    return {
      gateResult: GateResult.parse({
        gate: 'G1_EXECUTION_PROOF',
        outcome: 'NOT_APPLICABLE',
        startedAt,
        endedAt: nowIso(endedMs),
        durationMs: Math.max(0, endedMs - startedMs),
        summary: 'APPROVAL task has no agent subprocess execution.',
        evidenceRefs: [],
        metrics: { agentReportedSuccess: input.agentReportedSuccess },
      }),
      nonRetriable: false,
      errorCode: null,
      generatedArtifacts: [],
    };
  }

  const failures: string[] = [];
  let nonRetriable = false;
  let errorCode: ErrorCode | null = null;

  if (attempt.taskId !== task.id) {
    failures.push(`Attempt taskId (${attempt.taskId}) does not match task (${task.id}).`);
    nonRetriable = true;
    errorCode = 'E_VALIDATION';
  }

  if (!attempt.startedAt || !attempt.endedAt) {
    failures.push('Attempt is missing supervisor startedAt or endedAt timestamp.');
  } else {
    const startEpoch = Date.parse(attempt.startedAt);
    const endEpoch = Date.parse(attempt.endedAt);
    if (Number.isNaN(startEpoch) || Number.isNaN(endEpoch) || endEpoch < startEpoch) {
      failures.push(
        `Attempt timestamps invalid or reversed (startedAt=${attempt.startedAt}, endedAt=${attempt.endedAt}).`,
      );
      nonRetriable = true;
      errorCode = 'E_VALIDATION';
    }
  }

  if (attempt.outcome !== 'EXITED' || attempt.exitCode !== 0 || attempt.exitSignal !== null) {
    failures.push(
      `Supervisor recorded abnormal exit (outcome=${attempt.outcome}, exitCode=${String(attempt.exitCode)}, signal=${String(attempt.exitSignal)}).`,
    );
    errorCode = errorCode ?? (attempt.outcome === 'TIMED_OUT' ? 'E_TIMEOUT' : 'E_PROCESS_CRASHED');
  }

  if (attempt.agentPid !== null && attempt.agentPid > 0 && attempt.agentPid !== process.pid) {
    if (isProcessAlive(attempt.agentPid)) {
      // Double check start time if recorded so PID reuse on OS does not false-positive
      failures.push(`Recorded agent PID ${String(attempt.agentPid)} is still alive after execution ended.`);
      errorCode = errorCode ?? 'E_PROCESS_CRASHED';
    }
  }

  // Verify every declared ArtifactRef exists on disk and matches its recorded SHA-256 + byte size
  for (const art of input.artifacts) {
    if (!fs.existsSync(art.path)) {
      failures.push(`Declared artifact '${art.id}' (${art.kind}) is missing at '${art.path}'.`);
      nonRetriable = true;
      errorCode = 'E_CHECKSUM_MISMATCH';
      continue;
    }
    try {
      const buf = fs.readFileSync(art.path);
      if (buf.byteLength !== art.bytes) {
        failures.push(
          `Artifact '${art.id}' byte length mismatch (expected ${String(art.bytes)}, actual ${String(buf.byteLength)}).`,
        );
        nonRetriable = true;
        errorCode = 'E_CHECKSUM_MISMATCH';
        continue;
      }
      const actualSha = sha256Hex(buf);
      if (actualSha !== art.sha256) {
        failures.push(
          `Artifact '${art.id}' SHA-256 mismatch (expected ${art.sha256}, actual ${actualSha}).`,
        );
        nonRetriable = true;
        errorCode = 'E_CHECKSUM_MISMATCH';
      }
    } catch {
      failures.push(`Artifact '${art.id}' could not be read from '${art.path}'.`);
      nonRetriable = true;
      errorCode = 'E_CHECKSUM_MISMATCH';
    }
  }

  const changedFileCount = input.diffEvidence ? input.diffEvidence.files.length : 0;
  if (
    WRITE_TASK_KINDS.has(task.spec.kind) &&
    !input.allowEmptyDiff &&
    input.diffEvidence !== null &&
    changedFileCount === 0
  ) {
    failures.push(
      `Task kind '${task.spec.kind}' produced an empty Git diff against baseCommit ${input.baseCommitSha.slice(0, 12)}.`,
    );
  }

  const endedMs = Date.now();
  const outcome = failures.length === 0 ? 'PASS' : 'FAIL';
  const summary =
    outcome === 'PASS'
      ? `Supervisor execution proof verified (exitCode=0, artifacts=${String(input.artifacts.length)}, changedFiles=${String(changedFileCount)}).`
      : `Execution proof failed: ${failures.join(' ')}`;

  return {
    gateResult: GateResult.parse({
      gate: 'G1_EXECUTION_PROOF',
      outcome,
      startedAt,
      endedAt: nowIso(endedMs),
      durationMs: Math.max(0, endedMs - startedMs),
      summary: summary.slice(0, 2000),
      evidenceRefs: input.artifacts.map((a) => a.id),
      metrics: {
        exitCode: attempt.exitCode ?? -1,
        artifactCount: input.artifacts.length,
        changedFileCount,
        agentReportedSuccess: input.agentReportedSuccess,
      },
    }),
    nonRetriable,
    errorCode,
    generatedArtifacts: [],
  };
}

/**
 * Gate 2 — `G2_FILE_SCOPE` (100% deterministic):
 * Uses `@nexaforge/workspace#collectDiffEvidence` + `checkScopeCompliance` to enforce `TaskSpec.ownership.write`,
 * reject symlink/submodule modes (`120000`/`160000`), NTFS junction escapes (`E_PATH_ESCAPE`),
 * case-fold collisions, and protected paths (`S2` -> `E_SCOPE_VIOLATION`, non-retriable).
 */
export async function evaluateGate2FileScope(
  input: Gate2Input,
): Promise<Gate2EvaluationOutput> {
  const startedMs = Date.now();
  const startedAt = nowIso(startedMs);
  const { task } = input;

  if (task.spec.kind === 'APPROVAL') {
    const endedMs = Date.now();
    return {
      gateResult: GateResult.parse({
        gate: 'G2_FILE_SCOPE',
        outcome: 'NOT_APPLICABLE',
        startedAt,
        endedAt: nowIso(endedMs),
        durationMs: Math.max(0, endedMs - startedMs),
        summary: 'APPROVAL task modifies no files.',
        evidenceRefs: [],
      }),
      nonRetriable: false,
      errorCode: null,
      generatedArtifacts: [],
      diffEvidence: null,
      scopeOffenders: [],
    };
  }

  const allowedWriteGlobs = task.spec.ownership.write;
  const generatedArtifacts: ArtifactRef[] = [];

  const diffRes = await collectDiffEvidence({
    repoRoot: input.repoRoot,
    worktreePath: input.worktreePath,
    baseCommitSha: input.baseCommitSha,
    allowedWriteGlobs,
  });

  if (!diffRes.ok) {
    const endedMs = Date.now();
    const isEscape = diffRes.error.code === 'E_PATH_ESCAPE';
    return {
      gateResult: GateResult.parse({
        gate: 'G2_FILE_SCOPE',
        outcome: isEscape ? 'FAIL' : 'ERROR',
        startedAt,
        endedAt: nowIso(endedMs),
        durationMs: Math.max(0, endedMs - startedMs),
        summary: `Diff collection failed (${diffRes.error.code}): ${diffRes.error.message}`.slice(0, 2000),
        evidenceRefs: [],
      }),
      nonRetriable: isEscape,
      errorCode: diffRes.error.code,
      generatedArtifacts: [],
      diffEvidence: null,
      scopeOffenders: [],
    };
  }

  const diffEvidence = diffRes.value;
  const diffArt = writeEvidenceArtifact({
    evidenceDir: input.evidenceDir,
    fileName: `${task.id}-${input.attempt.id}-g2-diff.patch`,
    kind: 'DIFF',
    content:
      diffEvidence.unifiedPatchRedacted.length > 0
        ? diffEvidence.unifiedPatchRedacted
        : `# Empty diff against ${diffEvidence.baseCommitSha}\n`,
    trust: 'UNTRUSTED_AGENT_OUTPUT',
  });
  if (diffArt) {
    generatedArtifacts.push(diffArt);
  }

  const scopeRes = await checkScopeCompliance({
    repoRoot: input.repoRoot,
    worktreePath: input.worktreePath,
    baseCommitSha: input.baseCommitSha,
    allowedWriteGlobs,
    allowProtectedPaths: input.allowProtectedPaths,
    allowSymlinks: false,
  });

  const endedMs = Date.now();
  if (!scopeRes.ok) {
    const code = scopeRes.error.code;
    const isScopeOrEscape = code === 'E_SCOPE_VIOLATION' || code === 'E_PATH_ESCAPE';
    const rawOffenders = scopeRes.error.details['offendingPaths'];
    const offenders: readonly ScopeViolationOffender[] = Array.isArray(rawOffenders)
      ? (rawOffenders as ScopeViolationOffender[])
      : [];

    return {
      gateResult: GateResult.parse({
        gate: 'G2_FILE_SCOPE',
        outcome: isScopeOrEscape ? 'FAIL' : 'ERROR',
        startedAt,
        endedAt: nowIso(endedMs),
        durationMs: Math.max(0, endedMs - startedMs),
        summary: scopeRes.error.message.slice(0, 2000),
        evidenceRefs: generatedArtifacts.map((a) => a.id),
        metrics: {
          checkedOrChangedFiles: diffEvidence.files.length,
          offenderCount: offenders.length,
          errorCode: code,
        },
      }),
      nonRetriable: isScopeOrEscape,
      errorCode: code,
      generatedArtifacts,
      diffEvidence,
      scopeOffenders: offenders,
    };
  }

  return {
    gateResult: GateResult.parse({
      gate: 'G2_FILE_SCOPE',
      outcome: 'PASS',
      startedAt,
      endedAt: nowIso(endedMs),
      durationMs: Math.max(0, endedMs - startedMs),
      summary: `All ${String(scopeRes.value.checkedFiles.length)} touched file(s) comply with ownership.write scope and link/path guards.`,
      evidenceRefs: generatedArtifacts.map((a) => a.id),
      metrics: {
        checkedFiles: scopeRes.value.checkedFiles.length,
        totalAdditions: diffEvidence.totalAdditions,
        totalDeletions: diffEvidence.totalDeletions,
      },
    }),
    nonRetriable: false,
    errorCode: null,
    generatedArtifacts,
    diffEvidence,
    scopeOffenders: [],
  };
}
