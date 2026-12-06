// SPDX-License-Identifier: Apache-2.0
import {
  BudgetPolicy,
  TaskSpec,
  canonicalJson,
  createNexaError,
  err,
  newId,
  nowIso,
  ok,
  sha256Hex,
  type DagEdgeCondition,
  type NexaError,
  type ProjectId,
  type Result,
  type TaskKind,
  type WorkflowDefinition,
} from '@nexaforge/contracts';
import { stripControlSequences } from '@nexaforge/security';
import {
  DEFAULT_BUDGET_USD_BY_WORKFLOW,
  WorkflowCatalog,
  validateWorkflowDefinitionObject,
} from './catalog.js';
import { analyzeWorkflowDag } from './dag.js';
import type {
  CompileWorkflowOptions,
  CompiledConditionalEdge,
  CompiledWorkflowEdge,
  CompiledWorkflowPlan,
  WorkflowApprovalGate,
  WorkflowArtifactFlow,
  WorkflowCompilerOptions,
  WorkflowNodeActorRole,
  WorkflowNodeFailurePolicy,
  WorkflowReviewGate,
  WorkflowRoleAssignment,
  WorkflowValidationReport,
} from './types.js';

const DEFAULT_FALLBACK_PROJECT_ID = 'proj_00000000000000000000000000' as ProjectId;

function deriveActorRoleForTaskKind(kind: TaskKind): WorkflowNodeActorRole {
  switch (kind) {
    case 'ANALYSIS':
      return 'ANALYST';
    case 'CODE_CHANGE':
    case 'TEST_AUTHORING':
    case 'DOCUMENTATION':
      return 'AUTHOR';
    case 'REVIEW':
      return 'REVIEWER';
    case 'APPROVAL':
      return 'HUMAN_APPROVER';
  }
}

function interpolateTemplateText(
  template: string,
  params: Readonly<Record<string, string>>,
  maxLen: number,
): string {
  const replaced = template.replace(/\{\{\s*([a-zA-Z][a-zA-Z0-9_]{0,48})\s*\}\}/g, (full, key: string) => {
    const val = params[key];
    return val !== undefined ? stripControlSequences(val) : full;
  });
  return replaced.slice(0, maxLen);
}

export class WorkflowCompiler {
  private readonly catalog: WorkflowCatalog;

  public constructor(options?: WorkflowCompilerOptions) {
    this.catalog =
      options?.catalog ??
      new WorkflowCatalog(
        options?.workflowsDir ? { workflowsDir: options.workflowsDir } : undefined,
      );
  }

  public getCatalog(): WorkflowCatalog {
    return this.catalog;
  }

  public validateDefinition(raw: unknown): Result<WorkflowValidationReport, NexaError> {
    return validateWorkflowDefinitionObject(raw);
  }

  public validateWorkflowFile(filePath: string): Result<WorkflowValidationReport, NexaError> {
    const loaded = this.catalog.loadWorkflowFile(filePath);
    if (!loaded.ok) {
      return loaded;
    }
    return this.validateDefinition(loaded.value);
  }

  public compileById(
    idOrAlias: string,
    opts?: CompileWorkflowOptions,
  ): Result<CompiledWorkflowPlan, NexaError> {
    const defRes = this.catalog.getWorkflow(idOrAlias, { allowAliases: true });
    if (!defRes.ok) {
      return defRes;
    }
    return this.compile(defRes.value, opts);
  }

  public compile(
    definition: WorkflowDefinition,
    opts?: CompileWorkflowOptions,
  ): Result<CompiledWorkflowPlan, NexaError> {
    const valRes = this.validateDefinition(definition);
    if (!valRes.ok) {
      return valRes;
    }
    const def = valRes.value.definition;

    // 1. Resolve and validate parameters
    const provided = opts?.parameters ?? {};
    const resolvedParameters: Record<string, string> = {};
    for (const paramSpec of def.parameters) {
      const callerVal = provided[paramSpec.name];
      if (callerVal !== undefined && callerVal.trim().length > 0) {
        resolvedParameters[paramSpec.name] = stripControlSequences(callerVal.trim());
      } else if (paramSpec.defaultValue !== undefined) {
        resolvedParameters[paramSpec.name] = paramSpec.defaultValue;
      } else if (paramSpec.required) {
        return err(
          createNexaError(
            'E_VALIDATION',
            `Missing required workflow parameter '${paramSpec.name}' for workflow '${def.id}'`,
            { details: { workflowId: def.id, missingParameter: paramSpec.name } },
          ),
        );
      }
    }
    for (const [k, v] of Object.entries(provided)) {
      if (resolvedParameters[k] === undefined) {
        resolvedParameters[k] = stripControlSequences(v);
      }
    }

    const baseGoal =
      opts?.goalOverride?.trim() ||
      resolvedParameters['goal'] ||
      `${def.title}: ${def.description}`;
    const goal = interpolateTemplateText(baseGoal, resolvedParameters, 20_000);

    // 2. Compile TaskSpec[] + roleAssignments + gates + failureHandling
    const specs: TaskSpec[] = [];
    const specByKey = new Map<string, TaskSpec>();
    const roleAssignments: Record<string, WorkflowRoleAssignment> = {};
    const reviewGates: WorkflowReviewGate[] = [];
    const approvalGates: WorkflowApprovalGate[] = [];
    const failureHandling: Record<string, WorkflowNodeFailurePolicy> = {};
    const conditionalEdges: CompiledConditionalEdge[] = [];
    const edges: CompiledWorkflowEdge[] = [];

    for (const node of def.nodes) {
      const tpl = node.taskTemplate;
      const interpolatedTitle = interpolateTemplateText(tpl.title, resolvedParameters, 200);
      const interpolatedGoal = interpolateTemplateText(tpl.goal, resolvedParameters, 20_000);

      const effectiveRoutingPolicy = opts?.routingPolicy ?? tpl.routing.policy;
      const effectiveMaxAttempts = opts?.maxAttempts ?? tpl.retry.maxAttempts;
      const effectiveCommands =
        tpl.kind === 'APPROVAL'
          ? tpl.verification.commands
          : opts?.testCommands && opts.testCommands.length > 0
            ? [...opts.testCommands]
            : tpl.verification.commands;
      const effectiveRegressionCommands =
        opts?.regressionCommands && opts.regressionCommands.length > 0
          ? [...opts.regressionCommands]
          : tpl.verification.regressionCommands;

      const effectiveAcceptanceCriteria =
        opts?.testCommands && opts.testCommands.length > 0
          ? tpl.acceptanceCriteria.map((ac) => {
              if (
                ac.type === 'COMMAND' &&
                ac.command.bin === 'node' &&
                ac.command.args.length === 1 &&
                ac.command.args[0] === '--version'
              ) {
                return {
                  ...ac,
                  command: opts.testCommands![0]!,
                };
              }
              return ac;
            })
          : tpl.acceptanceCriteria;

      const parsedSpec = TaskSpec.safeParse({
        ...tpl,
        title: interpolatedTitle,
        goal: interpolatedGoal,
        acceptanceCriteria: effectiveAcceptanceCriteria,
        routing: {
          ...tpl.routing,
          policy: effectiveRoutingPolicy,
        },
        retry: {
          maxAttempts: effectiveMaxAttempts,
        },
        verification: {
          ...tpl.verification,
          commands: effectiveCommands,
          regressionCommands: effectiveRegressionCommands,
        },
      });

      if (!parsedSpec.success) {
        return err(
          createNexaError(
            'E_VALIDATION',
            `Compiled TaskSpec '${node.key}' failed validation: ${parsedSpec.error.issues.map((i) => i.message).join('; ')}`,
            { details: { workflowId: def.id, nodeKey: node.key, issues: parsedSpec.error.issues } },
          ),
        );
      }

      const spec = parsedSpec.data;
      specs.push(spec);
      specByKey.set(spec.key, spec);

      roleAssignments[spec.key] = {
        taskKey: spec.key,
        role: deriveActorRoleForTaskKind(spec.kind),
        skillId: spec.skillId ?? null,
        routingPolicy: spec.routing.policy,
      };

      if (spec.kind === 'REVIEW') {
        reviewGates.push({
          taskKey: spec.key,
          upstreamTaskKeys: [...spec.dependsOn],
          independentReviewerRequired: !spec.verification.allowSameModelReview,
          criteriaIds: spec.acceptanceCriteria.map((ac) => ac.id),
        });
      }

      if (node.mode === 'APPROVAL_GATE' || spec.kind === 'APPROVAL') {
        approvalGates.push({
          taskKey: spec.key,
          kind: 'WORKFLOW_GATE',
          riskTier: spec.riskTier,
          upstreamTaskKeys: [...spec.dependsOn],
          requiredPermissions: [...spec.permissions],
        });
      }

      failureHandling[spec.key] = {
        taskKey: spec.key,
        maxAttempts: spec.retry.maxAttempts,
        timeoutMs: spec.timeoutMs,
        onUpstreamCancel: spec.onUpstreamCancel,
        onBlocked: spec.onBlocked,
        rollbackWorktreeOnFailure: spec.ownership.write.length > 0,
      };

      const isCond = node.mode === 'CONDITIONAL' || node.when !== undefined;
      const condPayload: DagEdgeCondition | undefined = isCond
        ? (node.when ?? { on: 'UPSTREAM_COMPLETED' })
        : undefined;

      for (const depKey of new Set(spec.dependsOn)) {
        if (condPayload) {
          conditionalEdges.push({
            fromKey: depKey,
            toKey: spec.key,
            condition: condPayload,
          });
          edges.push({
            fromKey: depKey,
            toKey: spec.key,
            kind: 'CONDITIONAL',
            condition: condPayload,
          });
        } else {
          edges.push({
            fromKey: depKey,
            toKey: spec.key,
            kind: 'HARD',
          });
        }
      }
    }

    // 3. Re-verify compiled DAG acyclicity & parallel waves
    const dagRes = analyzeWorkflowDag(
      specs.map((s) => ({
        key: s.key,
        dependsOn: s.dependsOn,
        writeGlobs: s.ownership.write,
      })),
    );
    if (!dagRes.ok) {
      return dagRes;
    }

    // 4. Derive artifact passing bindings along DAG edges
    const artifactFlows: WorkflowArtifactFlow[] = edges.map((edge) => {
      const upstream = specByKey.get(edge.fromKey);
      const downstream = specByKey.get(edge.toKey);
      const expectedKinds = new Set<string>();
      if (upstream) {
        if (upstream.ownership.write.length > 0) {
          expectedKinds.add('DIFF');
        }
        if (upstream.kind === 'REVIEW') {
          expectedKinds.add('REVIEW_REPORT');
        }
        if (upstream.kind === 'ANALYSIS') {
          expectedKinds.add('FINAL_MESSAGE');
        }
        for (const ac of upstream.acceptanceCriteria) {
          if (ac.type === 'ARTIFACT_SCHEMA') {
            expectedKinds.add(ac.artifactKind);
          }
        }
      }
      if (edge.condition?.artifactKind) {
        expectedKinds.add(edge.condition.artifactKind);
      }
      if (downstream?.kind === 'REVIEW') {
        expectedKinds.add('TEST_REPORT');
      }
      return {
        fromKey: edge.fromKey,
        toKey: edge.toKey,
        producedWriteGlobs: upstream ? [...upstream.ownership.write] : [],
        expectedArtifactKinds: [...expectedKinds].sort(),
        isConditional: edge.kind === 'CONDITIONAL',
      };
    });

    // 5. Build deterministic BudgetPolicy contract
    const nowEpochMs = opts?.nowMs ?? Date.now();
    const timestampIso = nowIso(nowEpochMs);
    const defaultCap =
      (DEFAULT_BUDGET_USD_BY_WORKFLOW as Readonly<Record<string, number>>)[def.id] ?? 15.0;
    const hardCapUsd =
      opts?.budget?.hardCapUsd !== undefined ? opts.budget.hardCapUsd : defaultCap;

    const budgetPolicy = BudgetPolicy.parse({
      id: newId('bud', nowEpochMs),
      projectId: opts?.projectId ?? DEFAULT_FALLBACK_PROJECT_ID,
      scope: 'WORKFLOW_RUN',
      targetId: opts?.targetId ?? def.id,
      hardCapUsd,
      softWarnRatio: opts?.budget?.softWarnRatio ?? 0.8,
      hardCapTokens: opts?.budget?.hardCapTokens ?? null,
      onHardCap: opts?.budget?.onHardCap ?? 'AUTO_PAUSE_CHECKPOINT',
      countEstimatedTowardsCap: opts?.budget?.countEstimatedTowardsCap ?? true,
      createdAt: timestampIso,
      updatedAt: timestampIso,
    });

    // 6. Deterministic plan digest (independent of wall-clock timestamps/ULIDs)
    const planDigest = sha256Hex(
      canonicalJson({
        workflowId: def.id,
        workflowVersion: def.version,
        goal,
        resolvedParameters,
        specs,
        edges,
        topologicalOrder: dagRes.value.topologicalOrder,
        criticalPathByKey: dagRes.value.criticalPathByKey,
      }),
    );

    return ok({
      workflowId: def.id,
      workflowVersion: def.version,
      title: def.title,
      goal,
      resolvedParameters,
      specs,
      conditionalEdges,
      edges,
      budgetPolicy,
      roleAssignments,
      reviewGates,
      approvalGates,
      artifactFlows,
      failureHandling,
      topologicalOrder: dagRes.value.topologicalOrder,
      parallelGroups: dagRes.value.parallelGroups,
      criticalPathByKey: dagRes.value.criticalPathByKey,
      parallelOverlapWarnings: dagRes.value.parallelOverlapWarnings,
      planDigest,
    });
  }
}

export function createWorkflowCompiler(options?: WorkflowCompilerOptions): WorkflowCompiler {
  return new WorkflowCompiler(options);
}
