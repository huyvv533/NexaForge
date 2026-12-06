// SPDX-License-Identifier: Apache-2.0
import {
  Actor,
  canonicalJson,
  createNexaError,
  err,
  GATE_ORDER,
  newId,
  nowIso,
  ok,
  sha256Hex,
  VerificationReport,
  type ArtifactRef,
  type EventRecord,
  type EventType,
  type GateResult,
  type NexaError,
  type Result,
} from '@nexaforge/contracts';
import { EventStore } from '@nexaforge/database';
import { ProcessSupervisor } from '@nexaforge/sandbox';
import { createNoopLogger } from '@nexaforge/telemetry';
import {
  evaluateGate1ExecutionProof,
  evaluateGate2FileScope,
} from './gates-execution-and-scope.js';
import {
  evaluateGate6IndependentReview,
  evaluateGate7AcceptanceCriteria,
  evaluateGate8FinalDecision,
} from './gates-review-ac-decision.js';
import {
  evaluateGate3TestExecution,
  evaluateGate4Regression,
  evaluateGate5SecurityScan,
} from './gates-tests-and-security.js';
import { VerificationRepository } from './repository.js';
import type {
  ForgeVerifierDeps,
  GateEvaluationResult,
  VerificationInput,
  VerificationPipelineResult,
} from './types.js';

const VERIFIER_ACTOR = Actor.parse({ kind: 'SYSTEM', component: 'verifier' });

function gateOutcomeToEventType(outcome: GateResult['outcome']): EventType {
  switch (outcome) {
    case 'PASS':
      return 'GATE_PASSED';
    case 'FAIL':
      return 'GATE_FAILED';
    case 'ERROR':
      return 'GATE_ERROR';
    case 'NOT_APPLICABLE':
      return 'GATE_NOT_APPLICABLE';
  }
}

/**
 * Executes the complete 8-Gate `Forge Verify` pipeline (`G1_EXECUTION_PROOF`..`G8_FINAL_DECISION`)
 * in deterministic `GATE_ORDER`, persists artifacts + `VerificationReport` + hash-chained events
 * when `deps.db` is supplied, and returns `Result<VerificationPipelineResult, NexaError>`.
 */
export async function runVerificationPipeline(
  input: VerificationInput,
  deps: ForgeVerifierDeps = {},
): Promise<Result<VerificationPipelineResult, NexaError>> {
  const logger = deps.logger ?? createNoopLogger('verifier');
  const supervisor = deps.supervisor ?? new ProcessSupervisor();
  const repo = deps.db ? new VerificationRepository(deps.db) : null;
  const eventStore = deps.eventStore ?? (deps.db ? new EventStore(deps.db) : null);

  if (input.task.workflowRunId !== input.workflowRunId) {
    return err(
      createNexaError(
        'E_VALIDATION',
        `Task workflowRunId (${input.task.workflowRunId}) does not match verification workflowRunId (${input.workflowRunId}).`,
      ),
    );
  }

  const verificationId = newId('ver');
  const allArtifacts: ArtifactRef[] = [...(input.artifacts ?? [])];
  const agentClaimedSuccess = input.agentReportedSuccess ?? false;

  const emitVerifierEvent = async (
    type: EventType,
    payload: Record<string, unknown>,
  ): Promise<void> => {
    if (!eventStore) return;
    const rec: EventRecord = eventStore.appendEvent({
      type,
      projectId: input.projectId,
      workflowRunId: input.workflowRunId,
      taskId: input.task.id,
      actor: VERIFIER_ACTOR,
      payload,
      trust: 'CONTROL_PLANE',
    });
    if (deps.eventBus) {
      await deps.eventBus.publish(rec);
    }
  };

  // Evaluate Gate 2's diff/scope evidence first for shared diff reuse, while emitting events in canonical G1..G8 order!
  const g2Out = await evaluateGate2FileScope({
    task: input.task,
    attempt: input.attempt,
    repoRoot: input.repoRoot,
    worktreePath: input.worktreePath,
    baseCommitSha: input.baseCommitSha,
    allowProtectedPaths: input.allowProtectedPaths ?? false,
    evidenceDir: input.evidenceDir ?? null,
  });

  const g1Out = await evaluateGate1ExecutionProof({
    task: input.task,
    attempt: input.attempt,
    repoRoot: input.repoRoot,
    worktreePath: input.worktreePath,
    baseCommitSha: input.baseCommitSha,
    artifacts: input.artifacts ?? [],
    agentReportedSuccess: agentClaimedSuccess,
    allowEmptyDiff: input.allowEmptyDiff ?? false,
    diffEvidence: g2Out.diffEvidence,
  });

  const g3Out = await evaluateGate3TestExecution({
    task: input.task,
    attempt: input.attempt,
    worktreePath: input.worktreePath,
    diffEvidence: g2Out.diffEvidence,
    supervisor,
    evidenceDir: input.evidenceDir ?? null,
    allowTestDeletion: input.allowTestDeletion ?? false,
    allowedTestBinaries: input.allowedTestBinaries,
    allowUnlistedTestBinary: input.allowUnlistedTestBinary,
    signal: input.signal,
  });

  const g4Out = await evaluateGate4Regression({
    task: input.task,
    attempt: input.attempt,
    worktreePath: input.worktreePath,
    diffEvidence: g2Out.diffEvidence,
    gate3Output: g3Out,
    supervisor,
    evidenceDir: input.evidenceDir ?? null,
    skipRegressionWhenEmpty: input.skipRegressionWhenEmpty ?? false,
    baselinePassCount: input.baselinePassCount,
    allowedTestBinaries: input.allowedTestBinaries,
    allowUnlistedTestBinary: input.allowUnlistedTestBinary,
    signal: input.signal,
  });

  const effectiveGrantedPermissions = input.grantedPermissions ?? input.task.spec.permissions;
  const g5Out = await evaluateGate5SecurityScan({
    task: input.task,
    attempt: input.attempt,
    worktreePath: input.worktreePath,
    diffEvidence: g2Out.diffEvidence,
    agentFinalMessage: input.agentFinalMessage ?? null,
    grantedPermissions: effectiveGrantedPermissions,
    approvedPermissions: input.approvedPermissions ?? [],
    secretRegistry: deps.secretRegistry,
  });

  const g1ToG5: readonly GateEvaluationResult[] = [g1Out, g2Out, g3Out, g4Out, g5Out];

  const g6Out = await evaluateGate6IndependentReview({
    projectId: input.projectId,
    workflowRunId: input.workflowRunId,
    task: input.task,
    attempt: input.attempt,
    authorAgentId: input.authorAgentId,
    authorProvider: input.authorProvider,
    authorModel: input.authorModel,
    reviewerAgentId: input.reviewerAgentId,
    reviewerProvider: input.reviewerProvider,
    reviewerModel: input.reviewerModel,
    externalReview: input.externalReview,
    independentReviewer: input.independentReviewer ?? deps.independentReviewer,
    diffEvidence: g2Out.diffEvidence,
    priorGateResults: g1ToG5.map((g) => g.gateResult),
    evidenceDir: input.evidenceDir ?? null,
  });

  for (const gen of [
    ...g1Out.generatedArtifacts,
    ...g2Out.generatedArtifacts,
    ...g3Out.generatedArtifacts,
    ...g4Out.generatedArtifacts,
    ...g5Out.generatedArtifacts,
    ...g6Out.generatedArtifacts,
  ]) {
    allArtifacts.push(gen);
  }

  const g7Out = await evaluateGate7AcceptanceCriteria({
    task: input.task,
    attempt: input.attempt,
    worktreePath: input.worktreePath,
    artifacts: allArtifacts,
    reviewReport: g6Out.reviewReport,
    supervisor,
    evidenceDir: input.evidenceDir ?? null,
    allowedTestBinaries: input.allowedTestBinaries,
    allowUnlistedTestBinary: input.allowUnlistedTestBinary,
    signal: input.signal,
  });

  for (const gen of g7Out.generatedArtifacts) {
    allArtifacts.push(gen);
  }

  const g1ToG7: readonly GateEvaluationResult[] = [...g1ToG5, g6Out, g7Out];
  const g8Out = evaluateGate8FinalDecision({
    task: input.task,
    attempt: input.attempt,
    priorEvaluations: g1ToG7,
    reviewerIndependence: g6Out.independence,
    agentReportedSuccess: agentClaimedSuccess,
  });

  const orderedGateResults: readonly GateResult[] = [
    ...g1ToG7.map((g) => g.gateResult),
    g8Out.gateResult,
  ];

  // Assert canonical 8-gate ordering invariant
  for (let i = 0; i < GATE_ORDER.length; i += 1) {
    if (orderedGateResults[i]?.gate !== GATE_ORDER[i]) {
      return err(
        createNexaError('E_INTERNAL', 'Internal gate ordering invariant violated in ForgeVerifier'),
      );
    }
  }

  const decidedAt = nowIso();
  const reportBodyWithoutHash = {
    id: verificationId,
    taskId: input.task.id,
    attemptId: input.attempt.id,
    gates: orderedGateResults,
    finalDecision: g8Out.finalDecision,
    verificationLevel: g8Out.verificationLevel,
    requiredLevel: g8Out.requiredLevel,
    reworkInstructions: g8Out.reworkInstructions,
    decidedAt,
  };
  const reportSha256 = sha256Hex(canonicalJson(reportBodyWithoutHash));

  const report = VerificationReport.parse({
    ...reportBodyWithoutHash,
    reportSha256,
  });

  // Persist artifacts, verification report, and deterministic event trail when SQLite DB is attached
  const persistedArtifacts: ArtifactRef[] = [];
  if (repo) {
    for (const art of allArtifacts) {
      const saved = repo.saveArtifactRecord({
        projectId: input.projectId,
        taskId: input.task.id,
        attemptId: input.attempt.id,
        artifact: art,
      });
      persistedArtifacts.push(saved);
    }
    repo.saveVerificationReport(report);
  } else {
    persistedArtifacts.push(...allArtifacts);
  }

  for (const gateResult of orderedGateResults) {
    await emitVerifierEvent('GATE_STARTED', {
      verificationId,
      gate: gateResult.gate,
      startedAt: gateResult.startedAt,
    });

    if (gateResult.gate === 'G2_FILE_SCOPE' && gateResult.outcome === 'FAIL') {
      await emitVerifierEvent('SCOPE_VIOLATION', {
        attemptId: input.attempt.id,
        offendingPaths: g2Out.scopeOffenders.map((o) => ({
          path: o.path,
          reason: o.reason,
          blobSha: o.blobSha256 ?? '',
        })),
        allowedGlobs: input.task.spec.ownership.write,
      });
    }

    await emitVerifierEvent(gateOutcomeToEventType(gateResult.outcome), {
      verificationId,
      gate: gateResult.gate,
      outcome: gateResult.outcome,
      summary: gateResult.summary,
      evidenceRefs: gateResult.evidenceRefs,
      durationMs: gateResult.durationMs,
    });
  }

  await emitVerifierEvent('VERIFICATION_DECIDED', {
    verificationId,
    attemptId: input.attempt.id,
    finalDecision: report.finalDecision,
    verificationLevel: report.verificationLevel,
    requiredLevel: report.requiredLevel,
    requiresHumanApproval: g8Out.requiresHumanApproval,
    recommendedNextState: g8Out.recommendedNextState,
    reportSha256: report.reportSha256,
  });

  logger.info('Forge Verify completed 8-gate pipeline', {
    taskId: input.task.id,
    attemptId: input.attempt.id,
    finalDecision: report.finalDecision,
    verificationLevel: report.verificationLevel,
    requiresHumanApproval: g8Out.requiresHumanApproval,
  });

  return ok({
    report,
    finalDecision: report.finalDecision,
    verificationLevel: report.verificationLevel,
    requiredLevel: report.requiredLevel,
    requiresHumanApproval: g8Out.requiresHumanApproval,
    nonRetriableFailure: g8Out.nonRetriableFailure,
    failureErrorCode: g8Out.failureErrorCode,
    recommendedNextState: g8Out.recommendedNextState,
    diffEvidence: g2Out.diffEvidence,
    testTamperReport: g3Out.tamperReport,
    reviewReport: g6Out.reviewReport,
    persistedArtifacts,
  });
}

/**
 * Stateful `ForgeVerifier` facade bound to optional SQLite `NexaDatabase`, `EventStore`,
 * `EventBus`, `Logger`, `ProcessSupervisor`, and default `IndependentReviewerCallback`.
 */
export class ForgeVerifier {
  private readonly deps: ForgeVerifierDeps;
  private readonly repo: VerificationRepository | null;

  public constructor(deps: ForgeVerifierDeps = {}) {
    this.deps = deps;
    this.repo = deps.db ? new VerificationRepository(deps.db) : null;
  }

  public async verifyTask(
    input: VerificationInput,
  ): Promise<Result<VerificationPipelineResult, NexaError>> {
    return runVerificationPipeline(input, this.deps);
  }

  public getLatestVerification(taskId: string): VerificationReport | null {
    return this.repo ? this.repo.getLatestVerificationByTask(taskId) : null;
  }

  public listVerificationsByTask(taskId: string): readonly VerificationReport[] {
    return this.repo ? this.repo.listVerificationsByTask(taskId) : [];
  }

  public getVerificationById(verificationId: string): VerificationReport | null {
    return this.repo ? this.repo.getVerificationById(verificationId) : null;
  }
}
