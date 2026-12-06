import { z } from 'zod';
import {
  AgentId,
  ArtifactId,
  AttemptId,
  IsoTimestamp,
  RepoRelativePath,
  Sha256Hex,
  TaskId,
  VerificationId,
} from './primitives.js';
import { RiskTier } from './security.js';

export const VerificationLevel = z.enum([
  'AGENT_REPORTED_SUCCESS',
  'PROCESS_EXITED_OK',
  'TESTS_PASSED',
  'INDEPENDENTLY_VERIFIED',
  'HUMAN_APPROVED',
]);
export type VerificationLevel = z.infer<typeof VerificationLevel>;

export const VERIFICATION_LEVEL_ORDINAL: Readonly<Record<VerificationLevel, 0 | 1 | 2 | 3 | 4>> = {
  AGENT_REPORTED_SUCCESS: 0,
  PROCESS_EXITED_OK: 1,
  TESTS_PASSED: 2,
  INDEPENDENTLY_VERIFIED: 3,
  HUMAN_APPROVED: 4,
} as const;

export function compareVerificationLevels(a: VerificationLevel, b: VerificationLevel): number {
  return VERIFICATION_LEVEL_ORDINAL[a] - VERIFICATION_LEVEL_ORDINAL[b];
}

export function meetsVerificationLevel(
  actual: VerificationLevel | null | undefined,
  required: VerificationLevel,
): boolean {
  if (!actual) return false;
  return VERIFICATION_LEVEL_ORDINAL[actual] >= VERIFICATION_LEVEL_ORDINAL[required];
}

export function requiredVerificationLevel(riskTier: RiskTier): VerificationLevel {
  switch (riskTier) {
    case 'LOW':
    case 'MEDIUM':
      return 'INDEPENDENTLY_VERIFIED';
    case 'HIGH':
    case 'CRITICAL':
      return 'HUMAN_APPROVED';
  }
}

export const GateId = z.enum([
  'G1_EXECUTION_PROOF',
  'G2_FILE_SCOPE',
  'G3_TEST_EXECUTION',
  'G4_REGRESSION',
  'G5_SECURITY_SCAN',
  'G6_INDEPENDENT_REVIEW',
  'G7_ACCEPTANCE_CRITERIA',
  'G8_FINAL_DECISION',
]);
export type GateId = z.infer<typeof GateId>;

export const GATE_ORDER: readonly GateId[] = GateId.options;

export const GateOutcome = z.enum(['PASS', 'FAIL', 'ERROR', 'NOT_APPLICABLE']);
export type GateOutcome = z.infer<typeof GateOutcome>;

export const FinalDecision = z.enum(['ACCEPT', 'REWORK', 'REJECT']);
export type FinalDecision = z.infer<typeof FinalDecision>;

export const ReviewerIndependence = z.enum([
  'DIFFERENT_PROVIDER',
  'DIFFERENT_AGENT_AND_MODEL',
  'SAME_MODEL',
]);
export type ReviewerIndependence = z.infer<typeof ReviewerIndependence>;

export const SecurityFinding = z
  .object({
    ruleId: z.string().min(1).max(64),
    severity: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']),
    blocking: z.boolean(),
    path: RepoRelativePath.nullable(),
    line: z.number().int().positive().nullable(),
    evidenceRedacted: z.string().max(200),
  })
  .strict();
export type SecurityFinding = z.infer<typeof SecurityFinding>;

export const ReviewReport = z
  .object({
    id: ArtifactId,
    taskId: TaskId,
    attemptId: AttemptId,
    authorAgentId: AgentId,
    reviewerAgentId: AgentId,
    independence: ReviewerIndependence,
    verdict: z.enum(['APPROVE', 'REQUEST_CHANGES', 'BLOCK_SECURITY']),
    summary: z.string().max(4000),
    findings: z.array(
      z
        .object({
          severity: z.enum(['NIT', 'MINOR', 'MAJOR', 'CRITICAL']),
          file: RepoRelativePath.nullable(),
          line: z.number().int().positive().nullable(),
          message: z.string().max(1000),
        })
        .strict(),
    ),
    criteriaChecks: z.array(
      z
        .object({
          criterionId: z.string().regex(/^AC-\d{1,3}$/),
          passed: z.boolean(),
          rationale: z.string().max(500),
        })
        .strict(),
    ),
    createdAt: IsoTimestamp,
  })
  .strict();
export type ReviewReport = z.infer<typeof ReviewReport>;

export const GateResult = z
  .object({
    gate: GateId,
    outcome: GateOutcome,
    startedAt: IsoTimestamp,
    endedAt: IsoTimestamp,
    durationMs: z.number().int().nonnegative(),
    summary: z.string().max(2000),
    evidenceRefs: z.array(ArtifactId),
    securityFindings: z.array(SecurityFinding).default([]),
    metrics: z.record(z.union([z.number(), z.string(), z.boolean()])).default({}),
  })
  .strict();
export type GateResult = z.infer<typeof GateResult>;

export const VerificationReport = z
  .object({
    id: VerificationId,
    taskId: TaskId,
    attemptId: AttemptId,
    gates: z.array(GateResult).length(8),
    finalDecision: FinalDecision,
    verificationLevel: VerificationLevel,
    requiredLevel: VerificationLevel,
    reworkInstructions: z.string().max(8000).nullable(),
    reportSha256: Sha256Hex,
    decidedAt: IsoTimestamp,
  })
  .strict();
export type VerificationReport = z.infer<typeof VerificationReport>;
