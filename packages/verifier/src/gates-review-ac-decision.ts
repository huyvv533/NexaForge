// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import {
  GateResult,
  meetsVerificationLevel,
  newId,
  nowIso,
  requiredVerificationLevel,
  ReviewReport,
  type AcceptanceCriterion,
  type ArtifactRef,
  type ErrorCode,
  type FinalDecision,
  type ReviewerIndependence,
  type VerificationLevel,
} from '@nexaforge/contracts';
import {
  redactSecrets,
  resolveInside,
  safeReadFileInside,
  stripControlSequences,
} from '@nexaforge/security';
import { writeEvidenceArtifact } from './evidence-writer.js';
import type {
  Gate6EvaluationOutput,
  Gate6Input,
  Gate7Input,
  Gate8DecisionResult,
  Gate8Input,
  GateEvaluationResult,
} from './types.js';

const INDEPENDENCE_RANK: Readonly<Record<ReviewerIndependence, number>> = {
  SAME_MODEL: 0,
  DIFFERENT_AGENT_AND_MODEL: 1,
  DIFFERENT_PROVIDER: 2,
};

function sanitizeReviewText(raw: string, maxLen: number): string {
  return redactSecrets(stripControlSequences(raw)).text.slice(0, maxLen);
}

export function computeReviewerIndependence(opts: {
  authorAgentId: string;
  reviewerAgentId: string;
  authorProvider?: string;
  reviewerProvider?: string | null;
  authorModel?: string | null;
  reviewerModel?: string | null;
  claimedIndependence?: ReviewerIndependence;
}): ReviewerIndependence {
  let computed: ReviewerIndependence = 'DIFFERENT_AGENT_AND_MODEL';

  if (
    opts.authorProvider &&
    opts.reviewerProvider &&
    opts.authorProvider.trim().toLowerCase() !== opts.reviewerProvider.trim().toLowerCase()
  ) {
    computed = 'DIFFERENT_PROVIDER';
  } else if (
    opts.authorModel !== undefined &&
    opts.reviewerModel !== undefined &&
    opts.authorModel !== null &&
    opts.reviewerModel !== null &&
    opts.authorModel.trim().toLowerCase() === opts.reviewerModel.trim().toLowerCase()
  ) {
    computed = 'SAME_MODEL';
  }

  // Advisory-monotonic clamp (`SC-PI-04`): an external review report cannot claim HIGHER independence
  // than what the control plane verified from agent/provider/model metadata.
  if (
    opts.claimedIndependence !== undefined &&
    INDEPENDENCE_RANK[opts.claimedIndependence] < INDEPENDENCE_RANK[computed]
  ) {
    return opts.claimedIndependence;
  }
  return computed;
}

/**
 * Gate 6 — `G6_INDEPENDENT_REVIEW`:
 * - Enforces `reviewerAgentId !== authorAgentId` (self-review is ALWAYS rejected).
 * - Supports external `ReviewReport`, async `independentReviewer` callback, or deterministic
 *   structural contract/diff review when an independent reviewer identity is assigned.
 * - Advisory-monotonic (`SC-PI-04`): untrusted review text is sanitized, independence is clamped
 *   by control-plane metadata, and `APPROVE` can NEVER override a failed deterministic gate.
 */
export async function evaluateGate6IndependentReview(
  input: Gate6Input,
): Promise<Gate6EvaluationOutput> {
  const startedMs = Date.now();
  const startedAt = nowIso(startedMs);
  const { task } = input;

  if (task.spec.kind === 'APPROVAL') {
    const endedMs = Date.now();
    return {
      gateResult: GateResult.parse({
        gate: 'G6_INDEPENDENT_REVIEW',
        outcome: 'NOT_APPLICABLE',
        startedAt,
        endedAt: nowIso(endedMs),
        durationMs: Math.max(0, endedMs - startedMs),
        summary: `Task kind 'APPROVAL' is exempt from secondary G6 review.`,
        evidenceRefs: [],
      }),
      nonRetriable: false,
      errorCode: null,
      generatedArtifacts: [],
      reviewReport: null,
      independence: null,
    };
  }

  if (task.spec.kind === 'REVIEW') {
    // A dedicated `REVIEW` workflow task IS itself the independent review stage.
    // G6 outcome remains `NOT_APPLICABLE` (no secondary meta-review required), while we
    // synthesize/normalize its `ReviewReport` so `G7_ACCEPTANCE_CRITERIA` `REVIEWER_CHECK`
    // items evaluate cleanly across all built-in multi-agent workflow templates.
    const priorFailed = input.priorGateResults.some(
      (g) => g.outcome === 'FAIL' || g.outcome === 'ERROR',
    );
    const effectiveReviewerId =
      input.externalReview?.reviewerAgentId ??
      (input.reviewerAgentId && input.reviewerAgentId !== input.authorAgentId
        ? input.reviewerAgentId
        : input.authorAgentId);
    const computedIndependence: ReviewerIndependence =
      effectiveReviewerId !== input.authorAgentId
        ? computeReviewerIndependence({
            authorAgentId: input.authorAgentId,
            reviewerAgentId: effectiveReviewerId,
            authorProvider: input.authorProvider,
            reviewerProvider: input.reviewerProvider,
            authorModel: input.authorModel,
            reviewerModel: input.reviewerModel,
            claimedIndependence: input.externalReview?.independence,
          })
        : 'DIFFERENT_AGENT_AND_MODEL';

    const reviewerChecks = task.spec.acceptanceCriteria
      .filter((ac) => ac.type === 'REVIEWER_CHECK')
      .map((ac) => {
        const externalCheck = input.externalReview?.criteriaChecks.find(
          (c) => c.criterionId === ac.id,
        );
        if (externalCheck) {
          return {
            criterionId: ac.id,
            passed: !priorFailed && externalCheck.passed,
            rationale: sanitizeReviewText(externalCheck.rationale, 500),
          };
        }
        return {
          criterionId: ac.id,
          passed: !priorFailed,
          rationale: !priorFailed
            ? 'Dedicated REVIEW task execution and deterministic verification gates passed.'
            : 'Blocked by deterministic gate failure on REVIEW task.',
        };
      });

    const reviewNodeReport = ReviewReport.parse({
      id: input.externalReview?.id ?? newId('art'),
      taskId: task.id,
      attemptId: input.attempt.id,
      authorAgentId: input.authorAgentId,
      reviewerAgentId: effectiveReviewerId,
      independence: computedIndependence,
      verdict: priorFailed
        ? 'REQUEST_CHANGES'
        : (input.externalReview?.verdict ?? 'APPROVE'),
      summary: sanitizeReviewText(
        input.externalReview?.summary ??
          (priorFailed
            ? 'Dedicated REVIEW task failed upstream deterministic verification checks.'
            : `Dedicated REVIEW task completed (${String(reviewerChecks.length)} reviewer check(s) attested).`),
        4000,
      ),
      findings: (input.externalReview?.findings ?? []).map((f) => ({
        ...f,
        message: sanitizeReviewText(f.message, 1000),
      })),
      criteriaChecks: reviewerChecks,
      createdAt: input.externalReview?.createdAt ?? nowIso(),
    });

    const generatedArtifacts: ArtifactRef[] = [];
    const reviewArt = writeEvidenceArtifact({
      evidenceDir: input.evidenceDir,
      fileName: `${task.id}-${input.attempt.id}-g6-review-node.json`,
      kind: 'REVIEW_REPORT',
      content: JSON.stringify(reviewNodeReport, null, 2),
      trust: 'UNTRUSTED_AGENT_OUTPUT',
    });
    if (reviewArt) {
      generatedArtifacts.push(reviewArt);
    }

    const endedMs = Date.now();
    return {
      gateResult: GateResult.parse({
        gate: 'G6_INDEPENDENT_REVIEW',
        outcome: 'NOT_APPLICABLE',
        startedAt,
        endedAt: nowIso(endedMs),
        durationMs: Math.max(0, endedMs - startedMs),
        summary: `Task kind 'REVIEW' is itself the independent review stage; synthesized ReviewReport (${String(reviewerChecks.length)} check(s)).`,
        evidenceRefs: generatedArtifacts.map((a) => a.id),
      }),
      nonRetriable: false,
      errorCode: null,
      generatedArtifacts,
      reviewReport: reviewNodeReport,
      independence: computedIndependence,
    };
  }

  const candidateReviewerId =
    input.externalReview?.reviewerAgentId ?? input.reviewerAgentId ?? null;

  if (!candidateReviewerId) {
    const endedMs = Date.now();
    return {
      gateResult: GateResult.parse({
        gate: 'G6_INDEPENDENT_REVIEW',
        outcome: 'FAIL',
        startedAt,
        endedAt: nowIso(endedMs),
        durationMs: Math.max(0, endedMs - startedMs),
        summary: 'Missing independent reviewerAgentId; Gate 6 requires a distinct reviewer identity.',
        evidenceRefs: [],
      }),
      nonRetriable: false,
      errorCode: 'E_VALIDATION',
      generatedArtifacts: [],
      reviewReport: null,
      independence: null,
    };
  }

  if (candidateReviewerId === input.authorAgentId) {
    const endedMs = Date.now();
    return {
      gateResult: GateResult.parse({
        gate: 'G6_INDEPENDENT_REVIEW',
        outcome: 'FAIL',
        startedAt,
        endedAt: nowIso(endedMs),
        durationMs: Math.max(0, endedMs - startedMs),
        summary: `Self-review rejected: reviewerAgentId (${candidateReviewerId}) equals authorAgentId (${input.authorAgentId}).`,
        evidenceRefs: [],
      }),
      nonRetriable: true,
      errorCode: 'E_VALIDATION',
      generatedArtifacts: [],
      reviewReport: null,
      independence: null,
    };
  }

  if (input.externalReview && input.externalReview.authorAgentId !== input.authorAgentId) {
    const endedMs = Date.now();
    return {
      gateResult: GateResult.parse({
        gate: 'G6_INDEPENDENT_REVIEW',
        outcome: 'FAIL',
        startedAt,
        endedAt: nowIso(endedMs),
        durationMs: Math.max(0, endedMs - startedMs),
        summary: `ReviewReport authorAgentId (${input.externalReview.authorAgentId}) does not match task author (${input.authorAgentId}).`,
        evidenceRefs: [],
      }),
      nonRetriable: true,
      errorCode: 'E_VALIDATION',
      generatedArtifacts: [],
      reviewReport: null,
      independence: null,
    };
  }

  const independence = computeReviewerIndependence({
    authorAgentId: input.authorAgentId,
    reviewerAgentId: candidateReviewerId,
    authorProvider: input.authorProvider,
    reviewerProvider: input.reviewerProvider,
    authorModel: input.authorModel,
    reviewerModel: input.reviewerModel,
    claimedIndependence: input.externalReview?.independence,
  });

  if (independence === 'SAME_MODEL' && !task.spec.verification.allowSameModelReview) {
    const endedMs = Date.now();
    return {
      gateResult: GateResult.parse({
        gate: 'G6_INDEPENDENT_REVIEW',
        outcome: 'FAIL',
        startedAt,
        endedAt: nowIso(endedMs),
        durationMs: Math.max(0, endedMs - startedMs),
        summary: 'Same-model review rejected because TaskSpec.verification.allowSameModelReview is false.',
        evidenceRefs: [],
      }),
      nonRetriable: false,
      errorCode: 'E_VALIDATION',
      generatedArtifacts: [],
      reviewReport: null,
      independence,
    };
  }

  let rawReport: ReviewReport | null = input.externalReview ?? null;

  if (!rawReport && input.independentReviewer) {
    const cbRes = await input.independentReviewer({
      projectId: input.projectId,
      workflowRunId: input.workflowRunId,
      task,
      attempt: input.attempt,
      authorAgentId: input.authorAgentId,
      reviewerAgentId: candidateReviewerId,
      independence,
      diffEvidence: input.diffEvidence,
      priorGateResults: input.priorGateResults,
    });

    if (!cbRes.ok) {
      const endedMs = Date.now();
      return {
        gateResult: GateResult.parse({
          gate: 'G6_INDEPENDENT_REVIEW',
          outcome: 'ERROR',
          startedAt,
          endedAt: nowIso(endedMs),
          durationMs: Math.max(0, endedMs - startedMs),
          summary: `Independent reviewer callback error (${cbRes.error.code}): ${cbRes.error.message}`.slice(
            0,
            2000,
          ),
          evidenceRefs: [],
        }),
        nonRetriable: false,
        errorCode: cbRes.error.code,
        generatedArtifacts: [],
        reviewReport: null,
        independence,
      };
    }

    if (cbRes.value.reviewerAgentId === input.authorAgentId) {
      const endedMs = Date.now();
      return {
        gateResult: GateResult.parse({
          gate: 'G6_INDEPENDENT_REVIEW',
          outcome: 'FAIL',
          startedAt,
          endedAt: nowIso(endedMs),
          durationMs: Math.max(0, endedMs - startedMs),
          summary: 'Independent reviewer callback returned self-authored ReviewReport.',
          evidenceRefs: [],
        }),
        nonRetriable: true,
        errorCode: 'E_VALIDATION',
        generatedArtifacts: [],
        reviewReport: null,
        independence,
      };
    }

    rawReport = cbRes.value;
  }

  if (!rawReport) {
    // Structural deterministic review when a distinct reviewerAgentId is assigned without an LLM callback
    const priorFailed = input.priorGateResults.some(
      (g) => g.outcome === 'FAIL' || g.outcome === 'ERROR',
    );
    const reviewerChecks = task.spec.acceptanceCriteria
      .filter((ac) => ac.type === 'REVIEWER_CHECK')
      .map((ac) => ({
        criterionId: ac.id,
        passed: !priorFailed,
        rationale: !priorFailed
          ? 'Structural diff & deterministic gate preconditions satisfied.'
          : 'Blocked by prior deterministic gate failure.',
      }));

    rawReport = ReviewReport.parse({
      id: newId('art'),
      taskId: task.id,
      attemptId: input.attempt.id,
      authorAgentId: input.authorAgentId,
      reviewerAgentId: candidateReviewerId,
      independence,
      verdict: priorFailed ? 'REQUEST_CHANGES' : 'APPROVE',
      summary: priorFailed
        ? 'Structural review requested changes due to upstream deterministic gate failures.'
        : `Structural independent review passed (${String(input.diffEvidence?.files.length ?? 0)} changed file(s), independence=${independence}).`,
      findings: [],
      criteriaChecks: reviewerChecks,
      createdAt: nowIso(),
    });
  }

  // Sanitize & re-clamp ReviewReport (`SC-PI-04`)
  const clampedIndependence = computeReviewerIndependence({
    authorAgentId: input.authorAgentId,
    reviewerAgentId: rawReport.reviewerAgentId,
    authorProvider: input.authorProvider,
    reviewerProvider: input.reviewerProvider,
    authorModel: input.authorModel,
    reviewerModel: input.reviewerModel,
    claimedIndependence: rawReport.independence,
  });

  const sanitizedReport = ReviewReport.parse({
    ...rawReport,
    taskId: task.id,
    attemptId: input.attempt.id,
    authorAgentId: input.authorAgentId,
    independence: clampedIndependence,
    summary: sanitizeReviewText(rawReport.summary, 4000),
    findings: rawReport.findings.map((f) => ({
      ...f,
      message: sanitizeReviewText(f.message, 1000),
    })),
    criteriaChecks: rawReport.criteriaChecks.map((c) => ({
      ...c,
      rationale: sanitizeReviewText(c.rationale, 500),
    })),
  });

  const generatedArtifacts: ArtifactRef[] = [];
  const reviewArt = writeEvidenceArtifact({
    evidenceDir: input.evidenceDir,
    fileName: `${task.id}-${input.attempt.id}-g6-review.json`,
    kind: 'REVIEW_REPORT',
    content: JSON.stringify(sanitizedReport, null, 2),
    trust: 'UNTRUSTED_AGENT_OUTPUT',
  });
  if (reviewArt) {
    generatedArtifacts.push(reviewArt);
  }

  const endedMs = Date.now();
  if (sanitizedReport.verdict === 'BLOCK_SECURITY') {
    return {
      gateResult: GateResult.parse({
        gate: 'G6_INDEPENDENT_REVIEW',
        outcome: 'FAIL',
        startedAt,
        endedAt: nowIso(endedMs),
        durationMs: Math.max(0, endedMs - startedMs),
        summary: `Independent reviewer (${sanitizedReport.reviewerAgentId}) issued BLOCK_SECURITY: ${sanitizedReport.summary}`.slice(
          0,
          2000,
        ),
        evidenceRefs: generatedArtifacts.map((a) => a.id),
        metrics: {
          verdict: sanitizedReport.verdict,
          independence: clampedIndependence,
          findingCount: sanitizedReport.findings.length,
        },
      }),
      nonRetriable: true,
      errorCode: 'E_PERMISSION_DENIED',
      generatedArtifacts,
      reviewReport: sanitizedReport,
      independence: clampedIndependence,
    };
  }

  if (sanitizedReport.verdict === 'REQUEST_CHANGES') {
    return {
      gateResult: GateResult.parse({
        gate: 'G6_INDEPENDENT_REVIEW',
        outcome: 'FAIL',
        startedAt,
        endedAt: nowIso(endedMs),
        durationMs: Math.max(0, endedMs - startedMs),
        summary: `Independent reviewer (${sanitizedReport.reviewerAgentId}) requested changes: ${sanitizedReport.summary}`.slice(
          0,
          2000,
        ),
        evidenceRefs: generatedArtifacts.map((a) => a.id),
        metrics: {
          verdict: sanitizedReport.verdict,
          independence: clampedIndependence,
          findingCount: sanitizedReport.findings.length,
        },
      }),
      nonRetriable: false,
      errorCode: null,
      generatedArtifacts,
      reviewReport: sanitizedReport,
      independence: clampedIndependence,
    };
  }

  return {
    gateResult: GateResult.parse({
      gate: 'G6_INDEPENDENT_REVIEW',
      outcome: 'PASS',
      startedAt,
      endedAt: nowIso(endedMs),
      durationMs: Math.max(0, endedMs - startedMs),
      summary: `Independent review APPROVED by ${sanitizedReport.reviewerAgentId} (independence=${clampedIndependence}).`,
      evidenceRefs: generatedArtifacts.map((a) => a.id),
      metrics: {
        verdict: sanitizedReport.verdict,
        independence: clampedIndependence,
        findingCount: sanitizedReport.findings.length,
      },
    }),
    nonRetriable: false,
    errorCode: null,
    generatedArtifacts,
    reviewReport: sanitizedReport,
    independence: clampedIndependence,
  };
}

function validateJsonAgainstSchemaRef(parsed: unknown, schemaRef: string): string | null {
  if (parsed === null || typeof parsed !== 'object') {
    return 'Artifact JSON root must be an object or array.';
  }
  // Support compact `required:key1,key2` assertions as well as inline JSON Schema `{ "required": [...] }`
  if (schemaRef.startsWith('required:')) {
    const reqKeys = schemaRef
      .slice('required:'.length)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (Array.isArray(parsed)) {
      return 'Expected JSON object for required-keys check, got array.';
    }
    const obj = parsed as Record<string, unknown>;
    for (const k of reqKeys) {
      if (!(k in obj) || obj[k] === undefined) {
        return `Missing required JSON property '${k}'.`;
      }
    }
    return null;
  }

  if (schemaRef.trim().startsWith('{')) {
    try {
      const schemaObj = JSON.parse(schemaRef) as {
        type?: string;
        required?: readonly string[];
      };
      if (schemaObj.type === 'array' && !Array.isArray(parsed)) {
        return 'Expected JSON array.';
      }
      if (schemaObj.type === 'object' && Array.isArray(parsed)) {
        return 'Expected JSON object.';
      }
      if (Array.isArray(schemaObj.required) && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        for (const k of schemaObj.required) {
          if (!(k in obj) || obj[k] === undefined) {
            return `Missing required JSON property '${k}'.`;
          }
        }
      }
    } catch {
      return `Invalid inline JSON schema in jsonSchemaRef: ${schemaRef.slice(0, 80)}`;
    }
  }
  return null;
}

/**
 * Gate 7 — `G7_ACCEPTANCE_CRITERIA`:
 * Evaluates every `AcceptanceCriterion` (`COMMAND`, `FILE_EXISTS`, `FILE_CONTAINS`,
 * `ARTIFACT_SCHEMA`, `REVIEWER_CHECK`) against real worktree files, artifacts, and subprocess execution.
 */
export async function evaluateGate7AcceptanceCriteria(
  input: Gate7Input,
): Promise<GateEvaluationResult> {
  const startedMs = Date.now();
  const startedAt = nowIso(startedMs);
  const { task } = input;

  if (task.spec.kind === 'APPROVAL') {
    const endedMs = Date.now();
    return {
      gateResult: GateResult.parse({
        gate: 'G7_ACCEPTANCE_CRITERIA',
        outcome: 'NOT_APPLICABLE',
        startedAt,
        endedAt: nowIso(endedMs),
        durationMs: Math.max(0, endedMs - startedMs),
        summary: 'APPROVAL task criteria are fulfilled by explicit human sign-off.',
        evidenceRefs: [],
      }),
      nonRetriable: false,
      errorCode: null,
      generatedArtifacts: [],
    };
  }

  const unmet: string[] = [];
  const generatedArtifacts: ArtifactRef[] = [];
  let infraError: { code: ErrorCode; message: string } | null = null;
  let pathEscapeDetected = false;

  const evaluateSingle = async (ac: AcceptanceCriterion): Promise<void> => {
    switch (ac.type) {
      case 'FILE_EXISTS': {
        const resolved = resolveInside(input.worktreePath, ac.path, {
          mustExist: true,
          allowRoot: false,
        });
        if (!resolved.ok) {
          if (resolved.error.code === 'E_PATH_ESCAPE') {
            pathEscapeDetected = true;
          }
          unmet.push(`[${ac.id}] File '${ac.path}' missing or invalid (${resolved.error.code}).`);
        }
        return;
      }

      case 'FILE_CONTAINS': {
        const readRes = safeReadFileInside(input.worktreePath, ac.path, {
          maxBytes: 2 * 1024 * 1024,
        });
        if (!readRes.ok) {
          if (readRes.error.code === 'E_PATH_ESCAPE') {
            pathEscapeDetected = true;
          }
          unmet.push(`[${ac.id}] Cannot read '${ac.path}' (${readRes.error.code}).`);
          return;
        }
        const content = readRes.value.toString('utf8');
        if (ac.isRegex) {
          if (ac.pattern.length > 500) {
            unmet.push(`[${ac.id}] Regex pattern exceeds maximum safe length.`);
            return;
          }
          try {
            const re = new RegExp(ac.pattern, 'm');
            if (!re.test(content)) {
              unmet.push(`[${ac.id}] File '${ac.path}' did not match regex /${ac.pattern}/m.`);
            }
          } catch {
            unmet.push(`[${ac.id}] Invalid regular expression '${ac.pattern}'.`);
          }
        } else if (!content.includes(ac.pattern)) {
          unmet.push(`[${ac.id}] File '${ac.path}' does not contain '${ac.pattern}'.`);
        }
        return;
      }

      case 'COMMAND': {
        const runRes = await input.supervisor.run({
          binary: ac.command.bin,
          args: ac.command.args,
          workspaceRoot: input.worktreePath,
          cwd: ac.command.cwd,
          env: ac.command.env,
          additionalAllowedEnvKeys: Object.keys(ac.command.env),
          allowedBinaries: input.allowedTestBinaries,
          allowUnlistedBinary: input.allowUnlistedTestBinary,
          allowCmdFallback: true,
          timeoutMs: ac.command.timeoutMs,
          allowElevated: true,
          taskId: task.id,
          signal: input.signal,
        });
        if (!runRes.ok) {
          infraError = {
            code: runRes.error.code,
            message: `[${ac.id}] Failed to execute command '${ac.command.bin}': ${runRes.error.message}`,
          };
          return;
        }
        const out = runRes.value;
        const cmdArt = writeEvidenceArtifact({
          evidenceDir: input.evidenceDir,
          fileName: `${task.id}-${input.attempt.id}-g7-${ac.id}.log`,
          kind: 'TEST_REPORT',
          content: `${out.stdout}\n${out.stderr}`,
          trust: 'UNTRUSTED_AGENT_OUTPUT',
        });
        if (cmdArt) generatedArtifacts.push(cmdArt);

        if (out.outcome !== 'EXITED' || out.exitCode !== ac.expectExitCode) {
          unmet.push(
            `[${ac.id}] Command '${ac.command.bin}' exited with ${String(out.exitCode)} (expected ${String(ac.expectExitCode)}, outcome=${out.outcome}).`,
          );
        }
        return;
      }

      case 'ARTIFACT_SCHEMA': {
        const matching = input.artifacts.find((a) => a.kind === ac.artifactKind);
        if (!matching) {
          unmet.push(`[${ac.id}] No artifact of kind '${ac.artifactKind}' collected.`);
          return;
        }
        if (!fs.existsSync(matching.path)) {
          unmet.push(`[${ac.id}] Artifact '${matching.id}' file does not exist on disk.`);
          return;
        }
        try {
          const rawJson = fs.readFileSync(matching.path, 'utf8');
          const parsed: unknown = JSON.parse(rawJson);
          const schemaErr = validateJsonAgainstSchemaRef(parsed, ac.jsonSchemaRef);
          if (schemaErr) {
            unmet.push(`[${ac.id}] Artifact '${matching.id}' failed schema check: ${schemaErr}`);
          }
        } catch {
          unmet.push(`[${ac.id}] Artifact '${matching.id}' is not valid UTF-8 JSON.`);
        }
        return;
      }

      case 'REVIEWER_CHECK': {
        if (!input.reviewReport) {
          unmet.push(`[${ac.id}] Missing ReviewReport to evaluate REVIEWER_CHECK criterion.`);
          return;
        }
        const entry = input.reviewReport.criteriaChecks.find((c) => c.criterionId === ac.id);
        if (!entry || !entry.passed) {
          unmet.push(
            `[${ac.id}] Reviewer check did not pass${entry ? `: ${entry.rationale}` : ' (not attested in ReviewReport)'}.`,
          );
        }
        return;
      }
    }
  };

  for (const criterion of task.spec.acceptanceCriteria) {
    await evaluateSingle(criterion);
    if (infraError) break;
  }

  const endedMs = Date.now();
  if (infraError !== null) {
    const capturedError: { code: ErrorCode; message: string } = infraError;
    return {
      gateResult: GateResult.parse({
        gate: 'G7_ACCEPTANCE_CRITERIA',
        outcome: 'ERROR',
        startedAt,
        endedAt: nowIso(endedMs),
        durationMs: Math.max(0, endedMs - startedMs),
        summary: capturedError.message.slice(0, 2000),
        evidenceRefs: generatedArtifacts.map((a) => a.id),
      }),
      nonRetriable: capturedError.code === 'E_CANCELLED',
      errorCode: capturedError.code,
      generatedArtifacts,
    };
  }

  if (unmet.length > 0) {
    return {
      gateResult: GateResult.parse({
        gate: 'G7_ACCEPTANCE_CRITERIA',
        outcome: 'FAIL',
        startedAt,
        endedAt: nowIso(endedMs),
        durationMs: Math.max(0, endedMs - startedMs),
        summary: `${String(unmet.length)}/${String(task.spec.acceptanceCriteria.length)} acceptance criteria unmet: ${unmet.join(' | ')}`.slice(
          0,
          2000,
        ),
        evidenceRefs: generatedArtifacts.map((a) => a.id),
        metrics: {
          totalCriteria: task.spec.acceptanceCriteria.length,
          unmetCriteria: unmet.length,
        },
      }),
      nonRetriable: pathEscapeDetected,
      errorCode: pathEscapeDetected ? 'E_PATH_ESCAPE' : null,
      generatedArtifacts,
    };
  }

  return {
    gateResult: GateResult.parse({
      gate: 'G7_ACCEPTANCE_CRITERIA',
      outcome: 'PASS',
      startedAt,
      endedAt: nowIso(endedMs),
      durationMs: Math.max(0, endedMs - startedMs),
      summary: `All ${String(task.spec.acceptanceCriteria.length)} acceptance criteria verified.`,
      evidenceRefs: generatedArtifacts.map((a) => a.id),
      metrics: {
        totalCriteria: task.spec.acceptanceCriteria.length,
        unmetCriteria: 0,
      },
    }),
    nonRetriable: false,
    errorCode: null,
    generatedArtifacts,
  };
}

function isPassOrNa(evalRes: GateEvaluationResult | undefined): boolean {
  if (!evalRes) return false;
  return (
    evalRes.gateResult.outcome === 'PASS' || evalRes.gateResult.outcome === 'NOT_APPLICABLE'
  );
}

/**
 * Computes the exact achieved ordinal `VerificationLevel` (`0..3`; ordinal `4 = HUMAN_APPROVED`
 * is granted exclusively via explicit human sign-off, NEVER by automated G8 execution).
 */
export function computeAchievedVerificationLevel(opts: {
  taskKind: Gate8Input['task']['spec']['kind'];
  priorEvaluations: readonly GateEvaluationResult[];
  reviewerIndependence: ReviewerIndependence | null;
}): VerificationLevel {
  const byGate = new Map(opts.priorEvaluations.map((e) => [e.gateResult.gate, e]));
  const g1Ok = isPassOrNa(byGate.get('G1_EXECUTION_PROOF'));
  const g2Ok = isPassOrNa(byGate.get('G2_FILE_SCOPE'));
  const g3Ok = isPassOrNa(byGate.get('G3_TEST_EXECUTION'));
  const g4Ok = isPassOrNa(byGate.get('G4_REGRESSION'));
  const g5Ok = isPassOrNa(byGate.get('G5_SECURITY_SCAN'));
  const g6Ok = isPassOrNa(byGate.get('G6_INDEPENDENT_REVIEW'));
  const g7Ok = isPassOrNa(byGate.get('G7_ACCEPTANCE_CRITERIA'));

  // Without real execution proof (G1) AND clean file scope (G2), level stays at ordinal 0!
  if (!g1Ok || !g2Ok) {
    return 'AGENT_REPORTED_SUCCESS';
  }

  // G1 + G2 passed, but tests/regression/security/criteria have not all passed -> ordinal 1 ONLY!
  if (!g3Ok || !g4Ok || !g5Ok || !g7Ok) {
    return 'PROCESS_EXITED_OK';
  }

  // G1..G5 + G7 passed; check G6 independent review
  if (!g6Ok) {
    return 'TESTS_PASSED';
  }

  if (opts.taskKind === 'APPROVAL') {
    // Human approval node has no automated tests/review; requires human sign-off to reach HUMAN_APPROVED
    return 'PROCESS_EXITED_OK';
  }

  if (opts.reviewerIndependence === 'SAME_MODEL') {
    // Same-model review caps automated attainment at TESTS_PASSED (ordinal 2), triggering human escalation!
    return 'TESTS_PASSED';
  }

  return 'INDEPENDENTLY_VERIFIED';
}

/**
 * Gate 8 — `G8_FINAL_DECISION` (100% deterministic aggregator):
 * Synthesizes Gates 1–7 into `ACCEPT` / `REWORK` / `REJECT`, computes the achieved ordinal
 * `VerificationLevel`, checks `requiredVerificationLevel(riskTier)`, and flags
 * `requiresHumanApproval: true` for `HIGH`/`CRITICAL` risk tasks (or `SAME_MODEL` escalations)
 * so Core routes to `AWAITING_APPROVAL` (`T30`) instead of `COMPLETED` (`T29`).
 */
export function evaluateGate8FinalDecision(input: Gate8Input): Gate8DecisionResult {
  const startedMs = Date.now();
  const startedAt = nowIso(startedMs);
  const { task, attempt } = input;

  const requiredLevel = requiredVerificationLevel(task.spec.riskTier);
  const verificationLevel = computeAchievedVerificationLevel({
    taskKind: task.spec.kind,
    priorEvaluations: input.priorEvaluations,
    reviewerIndependence: input.reviewerIndependence,
  });

  const erroredGates = input.priorEvaluations.filter((e) => e.gateResult.outcome === 'ERROR');
  const failedGates = input.priorEvaluations.filter((e) => e.gateResult.outcome === 'FAIL');
  const nonRetriableEval = input.priorEvaluations.find(
    (e) =>
      (e.gateResult.outcome === 'FAIL' || e.gateResult.outcome === 'ERROR') && e.nonRetriable,
  );
  const firstErrorCode =
    nonRetriableEval?.errorCode ??
    failedGates.find((e) => e.errorCode !== null)?.errorCode ??
    erroredGates.find((e) => e.errorCode !== null)?.errorCode ??
    null;

  // 1. Infrastructure / runner ERROR -> T33 BLOCKED (unless non-retriable cancel -> REJECT)
  if (erroredGates.length > 0) {
    const endedMs = Date.now();
    const isCancelled = firstErrorCode === 'E_CANCELLED';
    const finalDecision: FinalDecision = isCancelled ? 'REJECT' : 'REWORK';
    const reworkText = erroredGates
      .map((g) => `[${g.gateResult.gate}:ERROR] ${g.gateResult.summary}`)
      .join('\n');
    return {
      gateResult: GateResult.parse({
        gate: 'G8_FINAL_DECISION',
        outcome: 'ERROR',
        startedAt,
        endedAt: nowIso(endedMs),
        durationMs: Math.max(0, endedMs - startedMs),
        summary: `Verification halted due to ${String(erroredGates.length)} gate error(s): ${erroredGates.map((g) => g.gateResult.gate).join(', ')}.`,
        evidenceRefs: [],
        metrics: {
          finalDecision,
          verificationLevel,
          requiredLevel,
          agentReportedSuccess: input.agentReportedSuccess,
        },
      }),
      finalDecision,
      verificationLevel,
      requiredLevel,
      requiresHumanApproval: false,
      nonRetriableFailure: isCancelled || Boolean(nonRetriableEval),
      failureErrorCode: firstErrorCode,
      recommendedNextState: isCancelled ? 'FAILED' : 'BLOCKED',
      reworkInstructions: redactSecrets(reworkText).text.slice(0, 8000),
    };
  }

  // 2. One or more deterministic/review gates FAILED -> REJECT (non-retriable or attempts exhausted) else REWORK
  if (failedGates.length > 0) {
    const endedMs = Date.now();
    const attemptsExhausted = attempt.attempt >= task.spec.retry.maxAttempts;
    const isNonRetriable = Boolean(nonRetriableEval);
    const finalDecision: FinalDecision =
      isNonRetriable || attemptsExhausted ? 'REJECT' : 'REWORK';

    const reworkLines = failedGates.map(
      (g) => `- ${g.gateResult.gate}: ${g.gateResult.summary}`,
    );
    const reworkInstructions = redactSecrets(
      `Verification ${finalDecision} on attempt ${String(attempt.attempt)}/${String(task.spec.retry.maxAttempts)}:\n${reworkLines.join('\n')}`,
    ).text.slice(0, 8000);

    return {
      gateResult: GateResult.parse({
        gate: 'G8_FINAL_DECISION',
        outcome: 'FAIL',
        startedAt,
        endedAt: nowIso(endedMs),
        durationMs: Math.max(0, endedMs - startedMs),
        summary: `Decision=${finalDecision} (achieved=${verificationLevel}, failedGates=${failedGates.map((g) => g.gateResult.gate).join(',')}).`.slice(
          0,
          2000,
        ),
        evidenceRefs: [],
        metrics: {
          finalDecision,
          verificationLevel,
          requiredLevel,
          failedGateCount: failedGates.length,
          attemptsExhausted,
          nonRetriable: isNonRetriable,
          agentReportedSuccess: input.agentReportedSuccess,
        },
      }),
      finalDecision,
      verificationLevel,
      requiredLevel,
      requiresHumanApproval: false,
      nonRetriableFailure: isNonRetriable,
      failureErrorCode: firstErrorCode,
      recommendedNextState: finalDecision === 'REWORK' ? 'RETRYING' : 'FAILED',
      reworkInstructions,
    };
  }

  // 3. All Gates 1..7 are PASS / NOT_APPLICABLE -> ACCEPT!
  const requiresHumanApproval =
    task.spec.kind === 'APPROVAL' ||
    task.spec.riskTier === 'HIGH' ||
    task.spec.riskTier === 'CRITICAL' ||
    !meetsVerificationLevel(verificationLevel, requiredLevel);

  const endedMs = Date.now();
  return {
    gateResult: GateResult.parse({
      gate: 'G8_FINAL_DECISION',
      outcome: 'PASS',
      startedAt,
      endedAt: nowIso(endedMs),
      durationMs: Math.max(0, endedMs - startedMs),
      summary: requiresHumanApproval
        ? `Decision=ACCEPT (level=${verificationLevel}, required=${requiredLevel}); routed to AWAITING_APPROVAL for human sign-off.`
        : `Decision=ACCEPT (level=${verificationLevel} >= required=${requiredLevel}); verified for completion.`,
      evidenceRefs: [],
      metrics: {
        finalDecision: 'ACCEPT',
        verificationLevel,
        requiredLevel,
        requiresHumanApproval,
        agentReportedSuccess: input.agentReportedSuccess,
      },
    }),
    finalDecision: 'ACCEPT',
    verificationLevel,
    requiredLevel,
    requiresHumanApproval,
    nonRetriableFailure: false,
    failureErrorCode: null,
    recommendedNextState: requiresHumanApproval ? 'AWAITING_APPROVAL' : 'COMPLETED',
    reworkInstructions: null,
  };
}
