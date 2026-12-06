import { z } from 'zod';
import {
  Actor,
  ApprovalId,
  ArtifactId,
  IsoTimestamp,
  ProjectId,
  TaskId,
  VerificationId,
  WorkflowRunId,
} from './primitives.js';

export const Permission = z.enum([
  'fs:read',
  'fs:write',
  'proc:exec',
  'git:write',
  'env:read',
  'net:outbound',
]);
export type Permission = z.infer<typeof Permission>;

export const APPROVAL_REQUIRED_PERMISSIONS = ['net:outbound'] as const satisfies readonly Permission[];

export const RiskTier = z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);
export type RiskTier = z.infer<typeof RiskTier>;

export const TrustLabel = z.enum([
  'CONTROL_PLANE',
  'UNTRUSTED_REPO',
  'UNTRUSTED_AGENT_OUTPUT',
  'UNTRUSTED_EXTERNAL',
]);
export type TrustLabel = z.infer<typeof TrustLabel>;

export const IsolationTier = z.enum([
  'T0_WORKTREE',
  'T1_RESTRICTED_ENV',
  'T2_CONTAINER',
  'T3_OS_SANDBOX',
]);
export type IsolationTier = z.infer<typeof IsolationTier>;

export const IsolationMetadata = z
  .object({
    tier: IsolationTier,
    isSecuritySandbox: z.boolean(),
    preventiveFilesystemIsolation: z.boolean(),
    preventiveNetworkIsolation: z.boolean(),
    warning: z.string().max(500),
  })
  .strict();
export type IsolationMetadata = z.infer<typeof IsolationMetadata>;

export const ApprovalKind = z.enum([
  'PERMISSION_GRANT',
  'COMPLETION_SIGNOFF',
  'WORKFLOW_GATE',
  'ISOLATION_DOWNGRADE',
]);
export type ApprovalKind = z.infer<typeof ApprovalKind>;

export const ApprovalStatus = z.enum([
  'PENDING',
  'APPROVED',
  'REWORK_REQUESTED',
  'DENIED',
  'EXPIRED',
]);
export type ApprovalStatus = z.infer<typeof ApprovalStatus>;

export const ApprovalRequest = z
  .object({
    id: ApprovalId,
    projectId: ProjectId,
    workflowRunId: WorkflowRunId,
    taskId: TaskId,
    kind: ApprovalKind,
    requestedPermissions: z.array(Permission).default([]),
    reason: z.string().min(1).max(2000),
    diffArtifactId: ArtifactId.nullable(),
    verificationId: VerificationId.nullable(),
    status: ApprovalStatus,
    decidedBy: Actor.nullable(),
    decisionNote: z.string().max(2000).nullable(),
    requestedAt: IsoTimestamp,
    expiresAt: IsoTimestamp,
    decidedAt: IsoTimestamp.nullable(),
  })
  .strict();
export type ApprovalRequest = z.infer<typeof ApprovalRequest>;
