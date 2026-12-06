// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod';
import {
  IsoTimestamp,
  MemoryEntry,
  ProjectId,
  Sha256Hex,
  type AcceptanceCriterion,
  type Actor,
  type AgentId,
  type ArtifactId,
  type ErrorCode,
  type GateId,
  type GitCommitSha,
  type HandoffId,
  type HandoffPackage,
  type HandoffReason,
  type MemoryCategory,
  type MemoryId,
  type RepoRelativePath,
  type TaskId,
  type TrustLabel,
  type VerificationLevel,
  type WorkflowRunId,
} from '@nexaforge/contracts';
import type { EventStore, NexaDatabase } from '@nexaforge/database';
import type { EventBus } from '@nexaforge/event-bus';
import type { KnownSecretRegistry } from '@nexaforge/security';

export const MEMORY_SUBTOPICS = [
  'architecture',
  'technical_decisions',
  'code_conventions',
  'user_preferences',
  'task_history',
  'known_issues',
  'bug_fixes',
  'test_failures',
  'agent_performance',
  'project_terminology',
  'dependency_relationships',
] as const;

export type MemorySubtopic = (typeof MEMORY_SUBTOPICS)[number];
export type AnyMemoryCategory = MemoryCategory | MemorySubtopic;

export const SUBTOPIC_TO_CATEGORY: Readonly<Record<MemorySubtopic, MemoryCategory>> = {
  architecture: 'ARCHITECTURE_DECISION',
  technical_decisions: 'ARCHITECTURE_DECISION',
  code_conventions: 'CODEBASE_FACT',
  project_terminology: 'CODEBASE_FACT',
  dependency_relationships: 'CODEBASE_FACT',
  user_preferences: 'USER_PREFERENCE',
  task_history: 'WORKFLOW_NOTE',
  agent_performance: 'WORKFLOW_NOTE',
  known_issues: 'BUG_ROOT_CAUSE',
  bug_fixes: 'BUG_ROOT_CAUSE',
  test_failures: 'VERIFICATION_LESSON',
} as const;

export type SecretHandlingPolicy = 'REDACT' | 'REJECT';

export interface ForgeMemoryManagerOptions {
  readonly db: NexaDatabase;
  readonly eventStore?: EventStore;
  readonly eventBus?: EventBus;
  readonly secretPolicy?: SecretHandlingPolicy;
  readonly secretRegistry?: KnownSecretRegistry;
  readonly emitEvents?: boolean;
  readonly now?: () => number;
}

export interface UpsertMemoryInput {
  readonly id?: MemoryId;
  readonly projectId: ProjectId;
  readonly category: AnyMemoryCategory;
  readonly subtopic?: MemorySubtopic;
  readonly scope?: MemoryEntry['scope'];
  readonly workflowRunId?: WorkflowRunId | null;
  readonly taskId?: TaskId | null;
  readonly key: string;
  readonly title: string;
  readonly body: string;
  readonly summaryCompressed?: string | null;
  readonly tags?: readonly string[];
  readonly sourceRefs?: readonly ArtifactId[];
  readonly trust?: TrustLabel;
  readonly createdBy?: Actor;
  readonly createdAt?: string;
  readonly rejectOnSecret?: boolean;
}

export interface MemoryWriteResult {
  readonly entry: MemoryEntry;
  readonly redactionCount: number;
  readonly secretScanPassed: true;
}

export interface QueryMemoryFilter {
  readonly projectId?: string;
  readonly scope?: MemoryEntry['scope'];
  readonly workflowRunId?: string;
  readonly taskId?: string;
  readonly categories?: readonly AnyMemoryCategory[];
  readonly subtopic?: MemorySubtopic;
  readonly tags?: readonly string[];
  readonly keyPrefix?: string;
  readonly trust?: TrustLabel;
  readonly latestOnly?: boolean;
  readonly includeDeleted?: boolean;
  readonly limit?: number;
  readonly offset?: number;
}

export interface SearchMemoryInput {
  readonly query: string;
  readonly projectId?: string;
  readonly scope?: MemoryEntry['scope'];
  readonly workflowRunId?: string;
  readonly taskId?: string;
  readonly categories?: readonly AnyMemoryCategory[];
  readonly tags?: readonly string[];
  readonly matchMode?: 'ANY' | 'ALL';
  readonly latestOnly?: boolean;
  readonly limit?: number;
}

export interface MemorySearchHit {
  readonly entry: MemoryEntry;
  readonly score: number;
  readonly snippet: string;
}

export interface DeleteMemoryOptions {
  readonly hard?: boolean;
  readonly purgeRow?: boolean;
  readonly actor?: Actor;
}

export interface DeleteMemoryResult {
  readonly deletedId: MemoryId;
  readonly hard: boolean;
  readonly purgedRow: boolean;
  readonly contentSha256: Sha256Hex;
  readonly deletedAt: string;
}

export interface CompressMemoryContextInput {
  readonly entries?: readonly MemoryEntry[];
  readonly projectId?: string;
  readonly workflowRunId?: string;
  readonly taskId?: string;
  readonly query?: string;
  readonly categories?: readonly AnyMemoryCategory[];
  readonly maxTokens?: number;
}

export interface CompressedMemoryItem {
  readonly memoryId: MemoryId;
  readonly version: number;
  readonly category: MemoryCategory;
  readonly title: string;
  readonly content: string;
  readonly compressed: boolean;
  readonly tokens: number;
  readonly trust: TrustLabel;
}

export interface CompressedMemoryContext {
  readonly formattedContext: string;
  readonly includedEntries: readonly CompressedMemoryItem[];
  readonly compressedCount: number;
  readonly omittedCount: number;
  readonly totalTokens: number;
  readonly maxTokens: number;
}

export const MemoryExportBundleSchema = z
  .object({
    schemaVersion: z.literal(1),
    exportedAt: IsoTimestamp,
    projectId: ProjectId,
    entryCount: z.number().int().nonnegative(),
    entries: z.array(MemoryEntry),
    bundleSha256: Sha256Hex,
    secretScanPassed: z.literal(true),
  })
  .strict();

export type MemoryExportBundle = z.infer<typeof MemoryExportBundleSchema>;

export interface ExportMemoryOptions {
  readonly projectId: ProjectId;
  readonly scope?: MemoryEntry['scope'];
  readonly workflowRunId?: string;
  readonly categories?: readonly AnyMemoryCategory[];
  readonly latestOnly?: boolean;
}

export interface MemoryExportResult {
  readonly bundle: MemoryExportBundle;
  readonly json: string;
  readonly secretScanPassed: true;
}

export interface ImportMemoryOptions {
  readonly targetProjectId?: ProjectId;
  readonly actor?: Actor;
  readonly preserveLocalTrust?: boolean;
  readonly rejectOnSecret?: boolean;
}

export interface ImportMemoryResult {
  readonly importedCount: number;
  readonly skippedDuplicates: number;
  readonly redactionCount: number;
  readonly entries: readonly MemoryEntry[];
}

export interface HandoffUpstreamSummaryInput {
  readonly taskId: TaskId;
  readonly key: string;
  readonly landedPaths: readonly RepoRelativePath[];
  readonly verificationLevel: VerificationLevel;
  readonly summary: string;
}

export interface HandoffPriorFailureInput {
  readonly errorCode?: ErrorCode | null;
  readonly failedGates?: readonly GateId[];
  readonly reworkInstructions?: string;
  readonly failingCommandOutputs?: readonly string[];
}

export interface HandoffRelevantMemoryInput {
  readonly memoryId: MemoryId;
  readonly version: number;
  readonly category: MemoryCategory;
  readonly snippet: string;
  readonly trust: TrustLabel;
}

export interface CreateHandoffPackageInput {
  readonly id?: HandoffId;
  readonly projectId: ProjectId;
  readonly workflowRunId: WorkflowRunId;
  readonly taskId: TaskId;
  readonly fromAttempt: number;
  readonly toAttempt: number;
  readonly fromAgentId?: AgentId | null;
  readonly toAgentId?: AgentId | null;
  readonly reason: HandoffReason;
  readonly baseCommitSha: GitCommitSha;
  readonly goal?: string;
  readonly goalSummary?: string;
  readonly currentState?: string;
  readonly completedWork?: readonly string[];
  readonly remainingWork?: readonly string[];
  readonly relatedFiles?: readonly string[];
  readonly architectureDecisions?: readonly string[];
  readonly errorsEncountered?: readonly string[];
  readonly testResults?: readonly string[];
  readonly constraints?: readonly string[];
  readonly acceptanceCriteria?: readonly (string | AcceptanceCriterion)[];
  readonly completedUpstreamSummaries?: readonly HandoffUpstreamSummaryInput[];
  readonly priorFailureSummary?: HandoffPriorFailureInput | null;
  readonly relevantMemories?: readonly HandoffRelevantMemoryInput[];
  readonly autoIncludeMemories?: boolean;
  readonly maxMemorySnippets?: number;
  readonly actor?: Actor;
  readonly createdAt?: string;
  readonly rejectOnSecret?: boolean;
}

export interface ListHandoffsFilter {
  readonly projectId?: string;
  readonly workflowRunId?: string;
  readonly taskId?: string;
  readonly reason?: HandoffReason;
  readonly limit?: number;
}

export interface HandoffManagerOptions {
  readonly db: NexaDatabase;
  readonly memoryManager?: import('./memory-manager.js').ForgeMemoryManager;
  readonly eventStore?: EventStore;
  readonly eventBus?: EventBus;
  readonly secretPolicy?: SecretHandlingPolicy;
  readonly secretRegistry?: KnownSecretRegistry;
  readonly emitEvents?: boolean;
  readonly now?: () => number;
}

export type HandoffPromptFormatter = (pkg: HandoffPackage) => string;
