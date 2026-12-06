// SPDX-License-Identifier: Apache-2.0
import {
  CommandSpec,
  TaskSpec,
  createNexaError,
  err,
  ok,
  type BenchmarkCategory,
  type CapabilityName,
  type DagEdgeCondition,
  type NexaError,
  type Permission,
  type Result,
  type RiskTier,
  type RoutingPolicyName,
} from '@nexaforge/contracts';
import { anyWriteGlobsOverlap, validateAndAnalyzeDag } from '@nexaforge/scheduler';

export type DecompositionMode =
  | 'single-fix'
  | 'bugfix-verified'
  | 'parallel-feature'
  | 'analysis-only';

export interface DecomposeGoalRequest {
  readonly goal: string;
  readonly mode?: DecompositionMode;
  readonly targetFiles?: readonly string[];
  readonly testFiles?: readonly string[];
  readonly docFiles?: readonly string[];
  readonly testCommands?: readonly CommandSpec[];
  readonly regressionCommands?: readonly CommandSpec[];
  readonly riskTier?: RiskTier;
  readonly routingPolicy?: RoutingPolicyName;
  readonly category?: BenchmarkCategory;
  readonly maxAttempts?: number;
  readonly timeoutMs?: number;
  readonly explicitTasks?: readonly TaskSpec[];
  readonly conditionalEdges?: readonly {
    readonly fromKey: string;
    readonly toKey: string;
    readonly condition: DagEdgeCondition;
  }[];
  /**
   * When true, preserves parallel tasks even if their write globs overlap
   * (used to test Gate/Workspace merge-conflict detection S4).
   */
  readonly allowParallelWriteOverlap?: boolean;
}

export interface PlannedEdgePreview {
  readonly fromKey: string;
  readonly toKey: string;
  readonly kind: 'HARD' | 'CONDITIONAL';
  readonly condition?: DagEdgeCondition;
}

export interface ParallelOverlapWarning {
  readonly taskKeyA: string;
  readonly taskKeyB: string;
  readonly overlappingGlobsA: readonly string[];
  readonly overlappingGlobsB: readonly string[];
}

export interface ValidatedExecutionPlan {
  readonly goal: string;
  readonly specs: readonly TaskSpec[];
  readonly edges: readonly PlannedEdgePreview[];
  readonly topologicalOrder: readonly string[];
  readonly criticalPathByKey: Readonly<Record<string, number>>;
  readonly requiredCapabilitiesByKey: Readonly<Record<string, readonly CapabilityName[]>>;
  readonly parallelOverlapWarnings: readonly ParallelOverlapWarning[];
}

export function deriveRequiredCapabilities(spec: TaskSpec): readonly CapabilityName[] {
  const caps = new Set<CapabilityName>(['nonInteractiveExecution']);
  if (
    spec.kind === 'CODE_CHANGE' ||
    spec.kind === 'TEST_AUTHORING' ||
    spec.kind === 'DOCUMENTATION'
  ) {
    caps.add('workingDirectory');
  }
  return [...caps];
}

function defaultNodeVersionCommand(): CommandSpec {
  return CommandSpec.parse({
    bin: 'node',
    args: ['--version'],
    cwd: '.',
    env: {},
    timeoutMs: 60_000,
  });
}

function isReachable(
  start: string,
  target: string,
  depsByKey: ReadonlyMap<string, readonly string[]>,
): boolean {
  const visited = new Set<string>();
  const stack: string[] = [...(depsByKey.get(start) ?? [])];
  while (stack.length > 0) {
    const curr = stack.pop();
    if (curr === undefined || visited.has(curr)) {
      continue;
    }
    if (curr === target) {
      return true;
    }
    visited.add(curr);
    for (const next of depsByKey.get(curr) ?? []) {
      stack.push(next);
    }
  }
  return false;
}

export class PlanValidator {
  public validate(
    goal: string,
    rawSpecs: readonly TaskSpec[],
    conditionalEdges: readonly {
      readonly fromKey: string;
      readonly toKey: string;
      readonly condition: DagEdgeCondition;
    }[] = [],
  ): Result<ValidatedExecutionPlan, NexaError> {
    const trimmedGoal = goal.trim();
    if (trimmedGoal.length === 0) {
      return err(createNexaError('E_VALIDATION', 'Workflow goal must not be empty'));
    }
    if (rawSpecs.length === 0) {
      return err(createNexaError('E_VALIDATION', 'Execution plan must contain at least one task'));
    }

    const parsedSpecs: TaskSpec[] = [];
    for (const candidate of rawSpecs) {
      const parsed = TaskSpec.safeParse(candidate);
      if (!parsed.success) {
        return err(
          createNexaError(
            'E_VALIDATION',
            `Invalid TaskSpec '${candidate.key}': ${parsed.error.issues.map((i) => i.message).join('; ')}`,
            { details: { key: candidate.key, issues: parsed.error.issues } },
          ),
        );
      }
      parsedSpecs.push(parsed.data);
    }

    const extraDeps = new Map<string, string[]>();
    const condLookup = new Map<string, DagEdgeCondition>();
    for (const ce of conditionalEdges) {
      condLookup.set(`${ce.fromKey}->${ce.toKey}`, ce.condition);
      const list = extraDeps.get(ce.toKey) ?? [];
      list.push(ce.fromKey);
      extraDeps.set(ce.toKey, list);
    }

    const depsByKey = new Map<string, readonly string[]>();
    for (const s of parsedSpecs) {
      depsByKey.set(
        s.key,
        [...new Set([...s.dependsOn, ...(extraDeps.get(s.key) ?? [])])],
      );
    }

    const dagRes = validateAndAnalyzeDag(
      parsedSpecs.map((s) => ({
        key: s.key,
        dependsOn: depsByKey.get(s.key) ?? [],
      })),
    );
    if (!dagRes.ok) {
      return dagRes;
    }

    const edges: PlannedEdgePreview[] = [];
    const requiredCapabilitiesByKey: Record<string, readonly CapabilityName[]> = {};

    for (const s of parsedSpecs) {
      requiredCapabilitiesByKey[s.key] = deriveRequiredCapabilities(s);
      for (const dep of depsByKey.get(s.key) ?? []) {
        const cond = condLookup.get(`${dep}->${s.key}`);
        edges.push({
          fromKey: dep,
          toKey: s.key,
          kind: cond ? 'CONDITIONAL' : 'HARD',
          ...(cond ? { condition: cond } : {}),
        });
      }
    }

    // Detect parallel sibling branches with overlapping write globs
    const parallelOverlapWarnings: ParallelOverlapWarning[] = [];
    for (let i = 0; i < parsedSpecs.length; i += 1) {
      const a = parsedSpecs[i];
      if (!a || a.ownership.write.length === 0) continue;
      for (let j = i + 1; j < parsedSpecs.length; j += 1) {
        const b = parsedSpecs[j];
        if (!b || b.ownership.write.length === 0) continue;
        const ordered =
          isReachable(a.key, b.key, depsByKey) || isReachable(b.key, a.key, depsByKey);
        if (!ordered && anyWriteGlobsOverlap(a.ownership.write, b.ownership.write)) {
          parallelOverlapWarnings.push({
            taskKeyA: a.key,
            taskKeyB: b.key,
            overlappingGlobsA: a.ownership.write,
            overlappingGlobsB: b.ownership.write,
          });
        }
      }
    }

    return ok({
      goal: trimmedGoal,
      specs: parsedSpecs,
      edges,
      topologicalOrder: dagRes.value.orderedKeys,
      criticalPathByKey: dagRes.value.criticalPathByKey,
      requiredCapabilitiesByKey,
      parallelOverlapWarnings,
    });
  }
}

export class TaskDecomposer {
  private readonly validator = new PlanValidator();

  public decompose(req: DecomposeGoalRequest): Result<ValidatedExecutionPlan, NexaError> {
    if (req.explicitTasks !== undefined) {
      return this.validator.validate(req.goal, req.explicitTasks, req.conditionalEdges ?? []);
    }

    const goal = req.goal.trim();
    if (goal.length === 0) {
      return err(createNexaError('E_VALIDATION', 'Goal must not be empty'));
    }

    const mode: DecompositionMode = req.mode ?? 'single-fix';
    const riskTier: RiskTier = req.riskTier ?? 'MEDIUM';
    const policy: RoutingPolicyName = req.routingPolicy ?? 'BALANCED';
    const category: BenchmarkCategory = req.category ?? 'BUG_FIX';
    const maxAttempts = req.maxAttempts ?? 3;
    const timeoutMs = req.timeoutMs ?? 120_000;
    const testCommands =
      req.testCommands && req.testCommands.length > 0
        ? [...req.testCommands]
        : [defaultNodeVersionCommand()];
    const regressionCommands = req.regressionCommands ? [...req.regressionCommands] : [];

    const targetFiles =
      req.targetFiles && req.targetFiles.length > 0 ? [...req.targetFiles] : ['src/**'];
    const testFiles =
      req.testFiles && req.testFiles.length > 0 ? [...req.testFiles] : ['test/**'];
    const docFiles = req.docFiles ? [...req.docFiles] : [];

    const firstCommand = testCommands[0] ?? defaultNodeVersionCommand();
    const basePermissions: Permission[] = ['fs:read', 'fs:write', 'proc:exec', 'git:write'];

    if (mode === 'analysis-only') {
      const analysisSpec: TaskSpec = TaskSpec.parse({
        key: 'analyze-codebase',
        title: 'Analyze repository and produce findings',
        goal,
        kind: 'ANALYSIS',
        priority: 70,
        riskTier,
        category: 'CODE_ANALYSIS',
        dependsOn: [],
        ownership: { write: [], read: ['**'] },
        acceptanceCriteria: [
          {
            id: 'AC-1',
            type: 'COMMAND',
            description: 'Verification command succeeds on inspected codebase',
            command: firstCommand,
            expectExitCode: 0,
          },
        ],
        verification: {
          commands: testCommands,
          regressionCommands,
          allowSameModelReview: false,
        },
        routing: { policy, excludedAgentIds: [] },
        permissions: ['fs:read', 'proc:exec'],
        retry: { maxAttempts },
        timeoutMs,
      });
      return this.validator.validate(goal, [analysisSpec]);
    }

    if (mode === 'single-fix') {
      const fixSpec: TaskSpec = TaskSpec.parse({
        key: 'implement-change',
        title: `Implement goal: ${goal.slice(0, 120)}`,
        goal,
        kind: 'CODE_CHANGE',
        priority: 80,
        riskTier,
        category,
        dependsOn: [],
        ownership: { write: targetFiles, read: ['**'] },
        acceptanceCriteria: [
          {
            id: 'AC-1',
            type: 'COMMAND',
            description: 'Target verification suite passes',
            command: firstCommand,
            expectExitCode: 0,
          },
        ],
        verification: {
          commands: testCommands,
          regressionCommands,
          allowSameModelReview: false,
        },
        routing: { policy, excludedAgentIds: [] },
        permissions: basePermissions,
        retry: { maxAttempts },
        timeoutMs,
      });
      return this.validator.validate(goal, [fixSpec]);
    }

    // Multi-task DAG decomposition ('bugfix-verified' or 'parallel-feature')
    const testsOverlapTarget = anyWriteGlobsOverlap(targetFiles, testFiles);
    const testDependsOn =
      testsOverlapTarget && !req.allowParallelWriteOverlap
        ? ['implement-fix']
        : ['analyze-goal'];

    const specs: TaskSpec[] = [
      TaskSpec.parse({
        key: 'analyze-goal',
        title: 'Analyze codebase & isolate root cause',
        goal: `Analyze root cause and constraints for: ${goal}`,
        kind: 'ANALYSIS',
        priority: 90,
        riskTier: 'LOW',
        category: 'CODE_ANALYSIS',
        dependsOn: [],
        ownership: { write: [], read: ['**'] },
        acceptanceCriteria: [
          {
            id: 'AC-1',
            type: 'COMMAND',
            description: 'Baseline repository environment executes cleanly',
            command: defaultNodeVersionCommand(),
            expectExitCode: 0,
          },
        ],
        verification: {
          commands: [defaultNodeVersionCommand()],
          regressionCommands: [],
          allowSameModelReview: true,
        },
        routing: { policy, excludedAgentIds: [] },
        permissions: ['fs:read', 'proc:exec'],
        retry: { maxAttempts },
        timeoutMs,
      }),
      TaskSpec.parse({
        key: 'implement-fix',
        title: 'Implement scoped code change',
        goal: `Implement code changes for: ${goal}`,
        kind: 'CODE_CHANGE',
        priority: 85,
        riskTier,
        category: mode === 'parallel-feature' ? 'FEATURE_IMPLEMENTATION' : category,
        dependsOn: ['analyze-goal'],
        ownership: { write: targetFiles, read: ['**'] },
        acceptanceCriteria: [
          {
            id: 'AC-1',
            type: 'COMMAND',
            description: 'Verification tests pass on implementation',
            command: firstCommand,
            expectExitCode: 0,
          },
        ],
        verification: {
          commands: testCommands,
          regressionCommands,
          allowSameModelReview: false,
        },
        routing: { policy, excludedAgentIds: [] },
        permissions: basePermissions,
        retry: { maxAttempts },
        timeoutMs,
      }),
      TaskSpec.parse({
        key: 'write-tests',
        title: 'Author regression & edge-case tests',
        goal: `Write regression tests covering: ${goal}`,
        kind: 'TEST_AUTHORING',
        priority: 80,
        riskTier,
        category: 'TEST_GENERATION',
        dependsOn: testDependsOn,
        ownership: { write: testFiles, read: ['**'] },
        acceptanceCriteria: [
          {
            id: 'AC-1',
            type: 'COMMAND',
            description: 'Test suite executes and passes',
            command: firstCommand,
            expectExitCode: 0,
          },
        ],
        verification: {
          commands: testCommands,
          regressionCommands,
          allowSameModelReview: false,
        },
        routing: { policy, excludedAgentIds: [] },
        permissions: basePermissions,
        retry: { maxAttempts },
        timeoutMs,
      }),
    ];

    const joinDeps = ['implement-fix', 'write-tests'];

    if (docFiles.length > 0) {
      const docsOverlap =
        anyWriteGlobsOverlap(docFiles, targetFiles) || anyWriteGlobsOverlap(docFiles, testFiles);
      specs.push(
        TaskSpec.parse({
          key: 'update-docs',
          title: 'Update technical documentation',
          goal: `Document changes for: ${goal}`,
          kind: 'DOCUMENTATION',
          priority: 70,
          riskTier: 'LOW',
          category: 'DOCUMENTATION',
          dependsOn:
            docsOverlap && !req.allowParallelWriteOverlap ? ['write-tests'] : ['analyze-goal'],
          ownership: { write: docFiles, read: ['**'] },
          acceptanceCriteria: [
            {
              id: 'AC-1',
              type: 'FILE_EXISTS',
              description: 'Primary documentation file exists',
              path: docFiles[0]!.replace(/\/\*\*$/, '/README.md').replace(/\*+/g, 'README.md'),
            },
          ],
          verification: {
            commands: [defaultNodeVersionCommand()],
            regressionCommands: [],
            allowSameModelReview: false,
          },
          routing: { policy, excludedAgentIds: [] },
          permissions: basePermissions,
          retry: { maxAttempts },
          timeoutMs,
        }),
      );
      joinDeps.push('update-docs');
    }

    specs.push(
      TaskSpec.parse({
        key: 'integration-verify',
        title: 'Final integrated verification & review',
        goal: `Verify integrated branch passes full suite for: ${goal}`,
        kind: 'REVIEW',
        priority: 75,
        riskTier,
        category: 'CODE_REVIEW',
        dependsOn: joinDeps,
        ownership: { write: [], read: ['**'] },
        acceptanceCriteria: [
          {
            id: 'AC-1',
            type: 'COMMAND',
            description: 'Integrated branch passes all test commands',
            command: firstCommand,
            expectExitCode: 0,
          },
        ],
        verification: {
          commands: testCommands,
          regressionCommands,
          allowSameModelReview: false,
        },
        routing: { policy, excludedAgentIds: [] },
        permissions: ['fs:read', 'proc:exec'],
        retry: { maxAttempts },
        timeoutMs,
      }),
    );

    return this.validator.validate(goal, specs);
  }
}

export function decomposeGoalToPlan(
  req: DecomposeGoalRequest,
): Result<ValidatedExecutionPlan, NexaError> {
  return new TaskDecomposer().decompose(req);
}
