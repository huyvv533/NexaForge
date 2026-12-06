// SPDX-License-Identifier: Apache-2.0
import type {
  AgentId,
  ArtifactRef,
  Attempt,
  CommandSpec,
  ErrorCode,
  FinalDecision,
  GateResult,
  NexaError,
  Permission,
  ProjectId,
  Result,
  ReviewReport,
  ReviewerIndependence,
  RiskTier,
  SecurityFinding,
  Task,
  VerificationLevel,
  VerificationReport,
  WorkflowRunId,
} from '@nexaforge/contracts';
import type { EventStore, NexaDatabase } from '@nexaforge/database';
import type { EventBus } from '@nexaforge/event-bus';
import type { ProcessSupervisor } from '@nexaforge/sandbox';
import type { KnownSecretRegistry } from '@nexaforge/security';
import type { Logger } from '@nexaforge/telemetry';
import type { CollectedDiffEvidence, ScopeViolationOffender } from '@nexaforge/workspace';

export type RecommendedPostVerifyState =
  | 'COMPLETED'
  | 'AWAITING_APPROVAL'
  | 'RETRYING'
  | 'FAILED'
  | 'BLOCKED';

export interface TestTamperFinding {
  readonly ruleId:
    | 'TAMPER_TEST_FILE_DELETED'
    | 'TAMPER_SKIP_OR_ONLY_ADDED'
    | 'TAMPER_PASS_WITH_NO_TESTS'
    | 'TAMPER_COVERAGE_THRESHOLD_LOWERED'
    | 'TAMPER_ASSERTIONS_REMOVED';
  readonly path: string;
  readonly line: number | null;
  readonly detail: string;
}

export interface TestTamperInspectionResult {
  readonly tampered: boolean;
  readonly findings: readonly TestTamperFinding[];
}

export interface AntiTamperOptions {
  readonly allowTestDeletion?: boolean;
}

export interface ExecutedCommandEvidence {
  readonly index: number;
  readonly command: CommandSpec;
  readonly exitCode: number | null;
  readonly exitSignal: string | null;
  readonly outcome: 'EXITED' | 'CRASHED' | 'TIMED_OUT' | 'CANCELLED';
  readonly durationMs: number;
  readonly passedTestCount: number | null;
  readonly failedTestCount: number | null;
  readonly stdoutArtifact: ArtifactRef | null;
  readonly stderrArtifact: ArtifactRef | null;
  readonly stdoutPreview: string;
  readonly stderrPreview: string;
}

export interface IndependentReviewRequest {
  readonly projectId: ProjectId;
  readonly workflowRunId: WorkflowRunId;
  readonly task: Task;
  readonly attempt: Attempt;
  readonly authorAgentId: AgentId;
  readonly reviewerAgentId: AgentId;
  readonly independence: ReviewerIndependence;
  readonly diffEvidence: CollectedDiffEvidence | null;
  readonly priorGateResults: readonly GateResult[];
}

export type IndependentReviewerCallback = (
  req: IndependentReviewRequest,
) => Promise<Result<ReviewReport, NexaError>>;

export interface ForgeVerifierDeps {
  readonly db?: NexaDatabase;
  readonly eventStore?: EventStore;
  readonly eventBus?: EventBus;
  readonly logger?: Logger;
  readonly supervisor?: ProcessSupervisor;
  readonly independentReviewer?: IndependentReviewerCallback;
  readonly secretRegistry?: KnownSecretRegistry;
}

export interface VerificationInput {
  readonly projectId: ProjectId;
  readonly workflowRunId: WorkflowRunId;
  readonly task: Task;
  readonly attempt: Attempt;
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly baseCommitSha: string;
  readonly authorAgentId: AgentId;
  readonly authorProvider?: string;
  readonly authorModel?: string | null;
  readonly reviewerAgentId?: AgentId | null;
  readonly reviewerProvider?: string | null;
  readonly reviewerModel?: string | null;
  readonly externalReview?: ReviewReport | null;
  readonly independentReviewer?: IndependentReviewerCallback;
  /**
   * Untrusted agent claim (e.g. "All tests pass, task complete!").
   * Recorded strictly at ordinal 0 (`AGENT_REPORTED_SUCCESS`) and NEVER trusted to pass any gate.
   */
  readonly agentReportedSuccess?: boolean;
  readonly agentFinalMessage?: string | null;
  readonly artifacts?: readonly ArtifactRef[];
  readonly grantedPermissions?: readonly Permission[];
  readonly approvedPermissions?: readonly Permission[];
  readonly evidenceDir?: string;
  readonly allowEmptyDiff?: boolean;
  readonly allowTestDeletion?: boolean;
  readonly allowProtectedPaths?: boolean;
  readonly skipRegressionWhenEmpty?: boolean;
  readonly baselinePassCount?: number;
  readonly allowedTestBinaries?: readonly string[];
  readonly allowUnlistedTestBinary?: boolean;
  readonly signal?: AbortSignal;
}

export interface GateEvaluationResult {
  readonly gateResult: GateResult;
  readonly nonRetriable: boolean;
  readonly errorCode: ErrorCode | null;
  readonly generatedArtifacts: readonly ArtifactRef[];
}

export interface Gate1Input {
  readonly task: Task;
  readonly attempt: Attempt;
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly baseCommitSha: string;
  readonly artifacts: readonly ArtifactRef[];
  readonly agentReportedSuccess: boolean;
  readonly allowEmptyDiff: boolean;
  readonly diffEvidence: CollectedDiffEvidence | null;
}

export interface Gate2Input {
  readonly task: Task;
  readonly attempt: Attempt;
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly baseCommitSha: string;
  readonly allowProtectedPaths: boolean;
  readonly evidenceDir: string | null;
}

export interface Gate2EvaluationOutput extends GateEvaluationResult {
  readonly diffEvidence: CollectedDiffEvidence | null;
  readonly scopeOffenders: readonly ScopeViolationOffender[];
}

export interface Gate3Input {
  readonly task: Task;
  readonly attempt: Attempt;
  readonly worktreePath: string;
  readonly diffEvidence: CollectedDiffEvidence | null;
  readonly supervisor: ProcessSupervisor;
  readonly evidenceDir: string | null;
  readonly allowTestDeletion: boolean;
  readonly allowedTestBinaries?: readonly string[];
  readonly allowUnlistedTestBinary?: boolean;
  readonly signal?: AbortSignal;
}

export interface Gate3EvaluationOutput extends GateEvaluationResult {
  readonly executedCommands: readonly ExecutedCommandEvidence[];
  readonly tamperReport: TestTamperInspectionResult;
  readonly totalPassedTests: number | null;
}

export interface Gate4Input {
  readonly task: Task;
  readonly attempt: Attempt;
  readonly worktreePath: string;
  readonly diffEvidence: CollectedDiffEvidence | null;
  readonly gate3Output: Gate3EvaluationOutput;
  readonly supervisor: ProcessSupervisor;
  readonly evidenceDir: string | null;
  readonly skipRegressionWhenEmpty: boolean;
  readonly baselinePassCount?: number;
  readonly allowedTestBinaries?: readonly string[];
  readonly allowUnlistedTestBinary?: boolean;
  readonly signal?: AbortSignal;
}

export interface Gate5Input {
  readonly task: Task;
  readonly attempt: Attempt;
  readonly worktreePath: string;
  readonly diffEvidence: CollectedDiffEvidence | null;
  readonly agentFinalMessage: string | null;
  readonly grantedPermissions: readonly Permission[];
  readonly approvedPermissions: readonly Permission[];
  readonly secretRegistry?: KnownSecretRegistry;
}

export interface Gate6Input {
  readonly projectId: ProjectId;
  readonly workflowRunId: WorkflowRunId;
  readonly task: Task;
  readonly attempt: Attempt;
  readonly authorAgentId: AgentId;
  readonly authorProvider?: string;
  readonly authorModel?: string | null;
  readonly reviewerAgentId?: AgentId | null;
  readonly reviewerProvider?: string | null;
  readonly reviewerModel?: string | null;
  readonly externalReview?: ReviewReport | null;
  readonly independentReviewer?: IndependentReviewerCallback;
  readonly diffEvidence: CollectedDiffEvidence | null;
  readonly priorGateResults: readonly GateResult[];
  readonly evidenceDir: string | null;
}

export interface Gate6EvaluationOutput extends GateEvaluationResult {
  readonly reviewReport: ReviewReport | null;
  readonly independence: ReviewerIndependence | null;
}

export interface Gate7Input {
  readonly task: Task;
  readonly attempt: Attempt;
  readonly worktreePath: string;
  readonly artifacts: readonly ArtifactRef[];
  readonly reviewReport: ReviewReport | null;
  readonly supervisor: ProcessSupervisor;
  readonly evidenceDir: string | null;
  readonly allowedTestBinaries?: readonly string[];
  readonly allowUnlistedTestBinary?: boolean;
  readonly signal?: AbortSignal;
}

export interface Gate8Input {
  readonly task: Task;
  readonly attempt: Attempt;
  readonly priorEvaluations: readonly GateEvaluationResult[];
  readonly reviewerIndependence: ReviewerIndependence | null;
  readonly agentReportedSuccess: boolean;
}

export interface Gate8DecisionResult {
  readonly gateResult: GateResult;
  readonly finalDecision: FinalDecision;
  readonly verificationLevel: VerificationLevel;
  readonly requiredLevel: VerificationLevel;
  readonly requiresHumanApproval: boolean;
  readonly nonRetriableFailure: boolean;
  readonly failureErrorCode: ErrorCode | null;
  readonly recommendedNextState: RecommendedPostVerifyState;
  readonly reworkInstructions: string | null;
}

export interface VerificationPipelineResult {
  readonly report: VerificationReport;
  readonly finalDecision: FinalDecision;
  readonly verificationLevel: VerificationLevel;
  readonly requiredLevel: VerificationLevel;
  readonly requiresHumanApproval: boolean;
  readonly nonRetriableFailure: boolean;
  readonly failureErrorCode: ErrorCode | null;
  readonly recommendedNextState: RecommendedPostVerifyState;
  readonly diffEvidence: CollectedDiffEvidence | null;
  readonly testTamperReport: TestTamperInspectionResult | null;
  readonly reviewReport: ReviewReport | null;
  readonly persistedArtifacts: readonly ArtifactRef[];
}

export type { RiskTier, SecurityFinding };
