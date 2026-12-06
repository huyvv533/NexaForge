// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod';
import {
  AdapterId,
  BenchmarkCategory,
  Permission,
  RepoRelativePath,
  SemVer,
  Sha256Hex,
  SkillId,
  SkillManifest,
  SkillTrustTier,
  type IsoTimestamp,
  type ProjectId,
  type TaskId,
  type WorkflowRunId,
} from '@nexaforge/contracts';
import type { EventStore, NexaDatabase } from '@nexaforge/database';
import type { EventBus } from '@nexaforge/event-bus';
import type { Logger } from '@nexaforge/telemetry';

export const BUILTIN_SKILL_IDS = [
  'code-analyzer',
  'tdd-bugfix',
  'security-scanner',
  'doc-synchronizer',
] as const;
export type BuiltinSkillName = (typeof BUILTIN_SKILL_IDS)[number];

/**
 * All 11 mandatory skill metadata fields required by Directive §13.
 */
export const SKILL_MANDATORY_FIELDS = [
  'name',
  'version',
  'description',
  'author',
  'license',
  'capabilities',
  'supportedAgents',
  'permissions',
  'dependencies',
  'entryPoint',
  'integrityChecksum',
] as const;
export type SkillMandatoryField = (typeof SKILL_MANDATORY_FIELDS)[number];

export const SkillMetadataSchema = z
  .object({
    name: z.string().min(2).max(80),
    version: SemVer,
    description: z.string().min(1).max(1000),
    author: z.string().min(1).max(120),
    license: z.string().min(1).max(64),
    capabilities: z.array(z.string().min(1).max(80)).min(1).max(32),
    supportedAgents: z.array(AdapterId).min(1).max(16),
    permissions: z.array(Permission).min(1).max(16),
    dependencies: z.array(SkillId).max(32),
    entryPoint: RepoRelativePath,
    integrityChecksum: Sha256Hex,
  })
  .strict();
export type SkillMetadata = z.infer<typeof SkillMetadataSchema>;

export const SkillFileEntrySchema = z
  .object({
    path: RepoRelativePath,
    sha256: Sha256Hex,
    bytes: z.number().int().nonnegative(),
  })
  .strict();
export type SkillFileEntry = z.infer<typeof SkillFileEntrySchema>;

export const SkillPackageDocumentSchema = z
  .object({
    id: SkillId,
    name: z.string().min(2).max(80),
    version: SemVer,
    description: z.string().min(1).max(1000),
    author: z.string().min(1).max(120),
    license: z.string().min(1).max(64),
    trustTier: SkillTrustTier,
    capabilities: z.array(z.string().min(1).max(80)).min(1).max(32),
    supportedAgents: z.array(AdapterId).min(1).max(16),
    permissions: z.array(Permission).min(1).max(16),
    dependencies: z.array(SkillId).max(32),
    preferredCategories: z.array(BenchmarkCategory).default([]),
    entryPoint: RepoRelativePath,
    integrityChecksum: Sha256Hex,
    files: z.array(SkillFileEntrySchema).min(1).max(128),
    manifestSha256: Sha256Hex,
  })
  .strict();
export type SkillPackageDocument = z.infer<typeof SkillPackageDocumentSchema>;

export interface InstalledSkillRecord {
  readonly id: SkillId;
  readonly name: string;
  readonly version: SemVer;
  readonly trustTier: SkillTrustTier;
  readonly enabled: boolean;
  readonly approvedForExecution: boolean;
  readonly rootDir: string | null;
  readonly manifest: SkillManifest;
  readonly metadata: SkillMetadata;
  readonly installedAt: IsoTimestamp;
  readonly updatedAt: IsoTimestamp;
}

export interface ValidatedSkillBundle {
  readonly rootDir: string;
  readonly document: SkillPackageDocument;
  readonly manifest: SkillManifest;
  readonly metadata: SkillMetadata;
  readonly bundleSha256: Sha256Hex;
  readonly verifiedFiles: number;
  readonly entryPointContent: string;
}

export interface ValidateSkillDirOptions {
  readonly expectedTrustTier?: SkillTrustTier;
  readonly disallowUnverified?: boolean;
  readonly allowPromptInjectionSignals?: boolean;
}

export interface CreateSkillPackageInput {
  readonly skillDir: string;
  readonly id?: SkillId;
  readonly name: string;
  readonly version: SemVer;
  readonly description: string;
  readonly author: string;
  readonly license?: string;
  readonly trustTier: SkillTrustTier;
  readonly capabilities: readonly string[];
  readonly supportedAgents: readonly AdapterId[];
  readonly permissions: readonly Permission[];
  readonly dependencies?: readonly SkillId[];
  readonly preferredCategories?: readonly BenchmarkCategory[];
  readonly entryPoint: string;
  readonly includeFiles?: readonly string[];
}

export interface ListSkillsFilter {
  readonly trustTier?: SkillTrustTier;
  readonly enabledOnly?: boolean;
  readonly capability?: string;
  readonly adapterId?: AdapterId;
}

export interface InstallSkillOptions {
  readonly trustTierOverride?: SkillTrustTier;
  readonly enabled?: boolean;
  readonly approvedForExecution?: boolean;
  readonly disallowUnverified?: boolean;
  readonly projectId?: ProjectId;
  readonly recordAuditEvents?: boolean;
}

export interface InstallSkillManifestInput {
  readonly manifest: SkillManifest;
  readonly metadata: SkillMetadata;
  readonly rootDir?: string | null;
  readonly enabled?: boolean;
  readonly approvedForExecution?: boolean;
  readonly projectId?: ProjectId;
  readonly recordAuditEvents?: boolean;
}

export interface ApproveSkillOptions {
  readonly promoteTrustTier?: 'LOCAL_VERIFIED' | 'EXTERNAL_PINNED';
  readonly enable?: boolean;
}

export interface SkillVerificationResult {
  readonly id: SkillId;
  readonly name: string;
  readonly version: SemVer;
  readonly trustTier: SkillTrustTier;
  readonly valid: boolean;
  readonly verifiedFiles: number;
  readonly bundleSha256: Sha256Hex | null;
  readonly manifestSha256: Sha256Hex;
  readonly errorCode: string | null;
  readonly message: string;
}

export interface SkillInspectionReport {
  readonly skill: InstalledSkillRecord;
  readonly verification: SkillVerificationResult;
  readonly promptPreview: string | null;
}

export interface EvaluateSkillExecutionRequest {
  readonly skillId: string;
  readonly grantedPermissions: readonly Permission[];
  readonly approvedPermissions?: readonly Permission[];
  readonly adapterId?: AdapterId;
  readonly allowApprovedUnverified?: boolean;
  readonly externalSkillApproved?: boolean;
  readonly requestedWritePaths?: readonly string[];
  readonly workspaceRoot?: string;
  readonly projectId?: ProjectId;
  readonly workflowRunId?: WorkflowRunId | null;
  readonly taskId?: TaskId | null;
  readonly recordAuditEvents?: boolean;
}

export interface AllowedSkillExecution {
  readonly skill: InstalledSkillRecord;
  readonly entryPointPath: string | null;
  readonly promptContent: string;
  readonly effectivePermissions: readonly Permission[];
  readonly bundleSha256: Sha256Hex;
}

export interface SkillRegistryOptions {
  readonly db: NexaDatabase;
  readonly builtinSkillsDir?: string;
  readonly autoLoadBuiltins?: boolean;
  readonly eventStore?: EventStore;
  readonly eventBus?: EventBus;
  readonly logger?: Logger;
  readonly now?: () => number;
}
