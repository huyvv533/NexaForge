// SPDX-License-Identifier: Apache-2.0
import type {
  AgentRole,
  ApprovalKind,
  BudgetPolicy,
  BuiltinWorkflowTemplateId,
  CommandSpec,
  DagEdgeCondition,
  Permission,
  ProjectId,
  RiskTier,
  RoutingPolicyName,
  SemVer,
  Sha256Hex,
  TaskSpec,
  WorkflowDefinition,
  WorkflowTemplateId,
} from '@nexaforge/contracts';

export const BUILTIN_WORKFLOW_IDS = [
  'software-development',
  'game-studio',
  'game-localization',
  'web-development',
  'mobile-development',
  'ui-ux-design',
  'code-review',
  'security-audit',
  'legacy-migration',
  'repository-maintenance',
] as const;
export type CanonicalWorkflowId = (typeof BUILTIN_WORKFLOW_IDS)[number];

/**
 * Maps contract `BuiltinWorkflowTemplateId` aliases (`PRD.md` / `DATA_CONTRACTS.md`)
 * to the 10 canonical Directive §13 workflow templates under `workflows/`.
 */
export const WORKFLOW_TEMPLATE_ALIASES: Readonly<
  Record<BuiltinWorkflowTemplateId, CanonicalWorkflowId>
> = {
  'bugfix-verified': 'software-development',
  'feature-delivery': 'web-development',
  'codebase-audit-security': 'security-audit',
  'refactor-safe': 'legacy-migration',
  'test-hardening': 'software-development',
  'docs-architecture-sync': 'repository-maintenance',
  'dependency-upgrade': 'repository-maintenance',
  'incident-root-cause': 'software-development',
  'pr-multi-agent-review': 'code-review',
  'release-readiness-gate': 'mobile-development',
} as const;

export type WorkflowNodeActorRole = AgentRole | 'HUMAN_APPROVER';

export interface WorkflowRoleAssignment {
  readonly taskKey: string;
  readonly role: WorkflowNodeActorRole;
  readonly skillId: string | null;
  readonly routingPolicy: RoutingPolicyName;
}

export interface CompiledConditionalEdge {
  readonly fromKey: string;
  readonly toKey: string;
  readonly condition: DagEdgeCondition;
}

export interface CompiledWorkflowEdge {
  readonly fromKey: string;
  readonly toKey: string;
  readonly kind: 'HARD' | 'CONDITIONAL';
  readonly condition?: DagEdgeCondition;
}

export interface WorkflowReviewGate {
  readonly taskKey: string;
  readonly upstreamTaskKeys: readonly string[];
  readonly independentReviewerRequired: boolean;
  readonly criteriaIds: readonly string[];
}

export interface WorkflowApprovalGate {
  readonly taskKey: string;
  readonly kind: ApprovalKind;
  readonly riskTier: RiskTier;
  readonly upstreamTaskKeys: readonly string[];
  readonly requiredPermissions: readonly Permission[];
}

export interface WorkflowArtifactFlow {
  readonly fromKey: string;
  readonly toKey: string;
  readonly producedWriteGlobs: readonly string[];
  readonly expectedArtifactKinds: readonly string[];
  readonly isConditional: boolean;
}

export interface WorkflowNodeFailurePolicy {
  readonly taskKey: string;
  readonly maxAttempts: number;
  readonly timeoutMs: number;
  readonly onUpstreamCancel: 'CANCEL' | 'BLOCK';
  readonly onBlocked: 'WAIT' | { readonly failAfterMs: number };
  readonly rollbackWorktreeOnFailure: boolean;
}

export interface WorkflowOverlapWarning {
  readonly taskKeyA: string;
  readonly taskKeyB: string;
  readonly globsA: readonly string[];
  readonly globsB: readonly string[];
}

export interface WorkflowValidationReport {
  readonly valid: boolean;
  readonly definition: WorkflowDefinition;
  readonly nodeCount: number;
  readonly edgeCount: number;
  readonly topologicalOrder: readonly string[];
  readonly parallelGroups: readonly (readonly string[])[];
  readonly criticalPathByKey: Readonly<Record<string, number>>;
  readonly parallelOverlapWarnings: readonly WorkflowOverlapWarning[];
  readonly reviewGateCount: number;
  readonly approvalGateCount: number;
  readonly conditionalEdgeCount: number;
}

export interface WorkflowInspectionReport {
  readonly definition: WorkflowDefinition;
  readonly resolvedFromAlias: string | null;
  readonly validation: WorkflowValidationReport;
  readonly defaultBudgetUsd: number;
}

export interface WorkflowBudgetOptions {
  readonly hardCapUsd?: number | null;
  readonly softWarnRatio?: number;
  readonly hardCapTokens?: number | null;
  readonly onHardCap?: 'AUTO_PAUSE_CHECKPOINT' | 'BLOCK_NEW_DISPATCH';
  readonly countEstimatedTowardsCap?: boolean;
}

export interface CompileWorkflowOptions {
  readonly parameters?: Readonly<Record<string, string>>;
  readonly goalOverride?: string;
  readonly projectId?: ProjectId;
  readonly targetId?: string;
  readonly routingPolicy?: RoutingPolicyName;
  readonly testCommands?: readonly CommandSpec[];
  readonly regressionCommands?: readonly CommandSpec[];
  readonly maxAttempts?: number;
  readonly budget?: WorkflowBudgetOptions;
  readonly nowMs?: number;
}

export interface CompiledWorkflowPlan {
  readonly workflowId: WorkflowTemplateId;
  readonly workflowVersion: SemVer;
  readonly title: string;
  readonly goal: string;
  readonly resolvedParameters: Readonly<Record<string, string>>;
  readonly specs: readonly TaskSpec[];
  readonly conditionalEdges: readonly CompiledConditionalEdge[];
  readonly edges: readonly CompiledWorkflowEdge[];
  readonly budgetPolicy: BudgetPolicy;
  readonly roleAssignments: Readonly<Record<string, WorkflowRoleAssignment>>;
  readonly reviewGates: readonly WorkflowReviewGate[];
  readonly approvalGates: readonly WorkflowApprovalGate[];
  readonly artifactFlows: readonly WorkflowArtifactFlow[];
  readonly failureHandling: Readonly<Record<string, WorkflowNodeFailurePolicy>>;
  readonly topologicalOrder: readonly string[];
  readonly parallelGroups: readonly (readonly string[])[];
  readonly criticalPathByKey: Readonly<Record<string, number>>;
  readonly parallelOverlapWarnings: readonly WorkflowOverlapWarning[];
  readonly planDigest: Sha256Hex;
}

export interface WorkflowCatalogOptions {
  readonly workflowsDir?: string;
}

export interface WorkflowCompilerOptions {
  readonly catalog?: import('./catalog.js').WorkflowCatalog;
  readonly workflowsDir?: string;
}
