// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BuiltinWorkflowTemplateId,
  CommandSpec,
  WorkflowDefinition,
  newId,
  type TaskId,
} from '@nexaforge/contracts';
import {
  BUILTIN_WORKFLOW_IDS,
  WORKFLOW_TEMPLATE_ALIASES,
  WorkflowCatalog,
  WorkflowCompiler,
  analyzeWorkflowDag,
  anyWorkflowGlobsOverlap,
  computeWorkflowDefinitionChecksum,
  createWorkflowCatalog,
  createWorkflowCompiler,
  getDefaultWorkflowsDir,
  materializeDagEdges,
  workflowGlobsOverlap,
} from '../src/index.js';

describe('@nexaforge/workflows — WorkflowCatalog, WorkflowCompiler & 10 Built-in Templates', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-workflows-test-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function buildMinimalNode(opts: {
    key: string;
    mode?: 'SEQUENTIAL' | 'PARALLEL_BRANCH' | 'CONDITIONAL' | 'APPROVAL_GATE';
    kind?: 'ANALYSIS' | 'CODE_CHANGE' | 'TEST_AUTHORING' | 'DOCUMENTATION' | 'REVIEW' | 'APPROVAL';
    dependsOn?: readonly string[];
    write?: readonly string[];
  }) {
    const kind = opts.kind ?? 'ANALYSIS';
    const cmd = { bin: 'node', args: ['--version'], cwd: '.', env: {}, timeoutMs: 60_000 };
    return {
      key: opts.key,
      mode: opts.mode ?? 'SEQUENTIAL',
      taskTemplate: {
        key: opts.key,
        title: `Task ${opts.key}`,
        goal: `Execute ${opts.key} for {{goal}}`,
        kind,
        priority: 70,
        riskTier: 'MEDIUM' as const,
        category: 'CODE_ANALYSIS' as const,
        dependsOn: [...(opts.dependsOn ?? [])],
        ownership: {
          write: [...(opts.write ?? (kind === 'CODE_CHANGE' ? ['src/**'] : []))],
          read: ['**'],
        },
        acceptanceCriteria:
          kind === 'APPROVAL'
            ? [{ id: 'AC-1', type: 'REVIEWER_CHECK' as const, description: 'Human signoff' }]
            : [
                {
                  id: 'AC-1',
                  type: 'COMMAND' as const,
                  description: 'Command check',
                  command: cmd,
                  expectExitCode: 0,
                },
              ],
        verification: {
          commands: kind === 'APPROVAL' ? [] : [cmd],
          regressionCommands: [],
          allowSameModelReview: false,
        },
        routing: { policy: 'BALANCED' as const, excludedAgentIds: [] },
        permissions: ['fs:read' as const, 'proc:exec' as const],
        retry: { maxAttempts: 3 },
        timeoutMs: 120_000,
        resources: { cpuSlots: 1, memoryMb: 1024 },
        onUpstreamCancel: 'CANCEL' as const,
        onBlocked: 'WAIT' as const,
      },
    };
  }

  function signDefinition(withoutChecksum: Omit<WorkflowDefinition, 'checksum'>): WorkflowDefinition {
    return WorkflowDefinition.parse({
      ...withoutChecksum,
      checksum: computeWorkflowDefinitionChecksum(withoutChecksum),
    });
  }

  it('loads, validates, and compiles all 10 mandatory built-in workflow templates into valid acyclic DAGs', () => {
    const catalog = createWorkflowCatalog();
    const compiler = createWorkflowCompiler({ catalog });

    expect(catalog.getWorkflowsDirectory()).toBe(getDefaultWorkflowsDir());
    const listed = catalog.listWorkflows();
    expect(listed.map((w) => w.id)).toEqual([...BUILTIN_WORKFLOW_IDS]);
    expect(listed.length).toBe(10);

    const validatedAll = catalog.validateAllBuiltinWorkflows();
    expect(validatedAll.ok).toBe(true);
    if (!validatedAll.ok) return;
    expect(validatedAll.value.length).toBe(10);

    const runId = newId('wfr');

    for (const templateId of BUILTIN_WORKFLOW_IDS) {
      const inspected = catalog.inspectWorkflow(templateId);
      expect(inspected.ok).toBe(true);
      if (!inspected.ok) continue;
      expect(inspected.value.resolvedFromAlias).toBeNull();
      expect(inspected.value.validation.valid).toBe(true);
      expect(inspected.value.validation.parallelOverlapWarnings).toEqual([]);

      const compiledA = compiler.compileById(templateId, { nowMs: 1_700_000_000_000 });
      const compiledB = compiler.compileById(templateId, { nowMs: 1_700_000_999_000 });
      expect(compiledA.ok).toBe(true);
      expect(compiledB.ok).toBe(true);
      if (!compiledA.ok || !compiledB.ok) continue;

      // Deterministic plan digest regardless of wall-clock timestamp
      expect(compiledA.value.planDigest).toBe(compiledB.value.planDigest);
      expect(compiledA.value.topologicalOrder).toEqual(compiledB.value.topologicalOrder);
      expect(compiledA.value.specs.length).toBeGreaterThanOrEqual(5);
      expect(compiledA.value.parallelGroups.some((g) => g.length >= 2)).toBe(true);
      expect(compiledA.value.parallelOverlapWarnings).toEqual([]);
      expect(compiledA.value.budgetPolicy.scope).toBe('WORKFLOW_RUN');
      expect(compiledA.value.budgetPolicy.hardCapUsd).toBeGreaterThan(0);

      // Materialize contract DagEdge[] from compiled edges
      const taskIdByKey: Record<string, TaskId> = {};
      for (const s of compiledA.value.specs) {
        taskIdByKey[s.key] = newId('task');
      }
      const dagEdgesRes = materializeDagEdges(runId, compiledA.value.edges, taskIdByKey);
      expect(dagEdgesRes.ok).toBe(true);
      if (dagEdgesRes.ok) {
        expect(dagEdgesRes.value.length).toBe(compiledA.value.edges.length);
      }
    }

    // Verify all 10 contract BuiltinWorkflowTemplateId aliases resolve & compile cleanly
    for (const aliasId of BuiltinWorkflowTemplateId.options) {
      const inspectedAlias = catalog.inspectWorkflow(aliasId);
      expect(inspectedAlias.ok).toBe(true);
      if (inspectedAlias.ok) {
        expect(inspectedAlias.value.resolvedFromAlias).toBe(aliasId);
        expect(inspectedAlias.value.definition.id).toBe(WORKFLOW_TEMPLATE_ALIASES[aliasId]);
      }
      expect(compiler.compileById(aliasId).ok).toBe(true);
      expect(catalog.getWorkflow(aliasId, { allowAliases: false }).ok).toBe(false);
    }

    expect(catalog.getWorkflow('does-not-exist').ok).toBe(false);
    expect(compiler.compileById('does-not-exist').ok).toBe(false);
  });

  it('supports parameter interpolation, required parameters, command/policy/budget overrides, conditional edges, and roles/gates', () => {
    const compiler = createWorkflowCompiler();

    const customTestCmd = CommandSpec.parse({
      bin: 'node',
      args: ['--test', 'test/'],
      cwd: '.',
      env: {},
      timeoutMs: 45_000,
    });
    const projId = newId('proj');

    const compiled = compiler.compileById('software-development', {
      parameters: {
        goal: 'Fix percentage coupon rounding before tax',
        moduleScope: 'cart-pricing',
      },
      projectId: projId,
      targetId: 'wfr_test_target',
      routingPolicy: 'COST_FIRST',
      testCommands: [customTestCmd],
      regressionCommands: [customTestCmd],
      maxAttempts: 5,
      budget: {
        hardCapUsd: 42.5,
        softWarnRatio: 0.75,
        hardCapTokens: 500_000,
        onHardCap: 'BLOCK_NEW_DISPATCH',
        countEstimatedTowardsCap: false,
      },
    });

    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    expect(compiled.value.goal).toBe('Fix percentage coupon rounding before tax');
    const implSpec = compiled.value.specs.find((s) => s.key === 'implement-core');
    expect(implSpec?.title).toContain('cart-pricing');
    expect(implSpec?.goal).toContain('Fix percentage coupon rounding before tax');
    expect(implSpec?.routing.policy).toBe('COST_FIRST');
    expect(implSpec?.retry.maxAttempts).toBe(5);
    expect(implSpec?.verification.commands[0]?.args).toEqual(['--test', 'test/']);
    expect(implSpec?.acceptanceCriteria[0]?.type).toBe('COMMAND');
    if (implSpec?.acceptanceCriteria[0]?.type === 'COMMAND') {
      expect(implSpec.acceptanceCriteria[0].command.args).toEqual(['--test', 'test/']);
    }

    // Roles, review gates, approval gates, artifact flows, failure policies, budget
    expect(compiled.value.roleAssignments['analyze-requirements']?.role).toBe('ANALYST');
    expect(compiled.value.roleAssignments['implement-core']?.role).toBe('AUTHOR');
    expect(compiled.value.roleAssignments['independent-code-review']?.role).toBe('REVIEWER');
    expect(compiled.value.roleAssignments['release-signoff']?.role).toBe('HUMAN_APPROVER');
    expect(compiled.value.reviewGates.map((g) => g.taskKey)).toEqual(['independent-code-review']);
    expect(compiled.value.approvalGates.map((g) => g.taskKey)).toEqual(['release-signoff']);
    expect(compiled.value.artifactFlows.some((f) => f.expectedArtifactKinds.includes('DIFF'))).toBe(
      true,
    );
    expect(compiled.value.failureHandling['implement-core']?.rollbackWorktreeOnFailure).toBe(true);
    expect(compiled.value.failureHandling['analyze-requirements']?.rollbackWorktreeOnFailure).toBe(
      false,
    );
    expect(compiled.value.budgetPolicy.projectId).toBe(projId);
    expect(compiled.value.budgetPolicy.hardCapUsd).toBe(42.5);
    expect(compiled.value.budgetPolicy.onHardCap).toBe('BLOCK_NEW_DISPATCH');

    // Conditional edges in security-audit
    const secPlan = compiler.compileById('security-audit');
    expect(secPlan.ok).toBe(true);
    if (secPlan.ok) {
      expect(secPlan.value.conditionalEdges.length).toBe(1);
      expect(secPlan.value.conditionalEdges[0]?.condition.on).toBe('ARTIFACT_FIELD_EQUALS');
      expect(secPlan.value.approvalGates[0]?.riskTier).toBe('CRITICAL');
    }

    // Required parameter validation
    const reqParamDef = signDefinition({
      id: 'custom-required-param',
      version: '1.0.0',
      title: 'Required Param Test',
      description: 'Requires serviceName parameter',
      parameters: [
        {
          name: 'serviceName',
          description: 'Mandatory service identifier',
          required: true,
        },
      ],
      nodes: [buildMinimalNode({ key: 'check-service' })],
    });
    const missingParam = compiler.compile(reqParamDef);
    expect(missingParam.ok).toBe(false);
    if (!missingParam.ok) {
      expect(missingParam.error.code).toBe('E_VALIDATION');
      expect(missingParam.error.message).toContain('serviceName');
    }

    const withParam = compiler.compile(reqParamDef, {
      parameters: { serviceName: 'billing-api', extraTag: 'v2' },
      goalOverride: 'Audit {{serviceName}}',
    });
    expect(withParam.ok).toBe(true);
    if (withParam.ok) {
      expect(withParam.value.goal).toBe('Audit billing-api');
    }
  });

  it('loads JSON, declarative TS, and dynamic ESM workflow specs and handles file errors', async () => {
    const customDir = path.join(tempDir, 'workflows');
    fs.mkdirSync(customDir, { recursive: true });

    const def = signDefinition({
      id: 'custom-user-flow',
      version: '1.0.0',
      title: 'Custom User Flow',
      description: 'Custom workflow in user directory',
      parameters: [],
      nodes: [
        buildMinimalNode({ key: 'step-one' }),
        buildMinimalNode({
          key: 'step-two',
          mode: 'CONDITIONAL',
          dependsOn: ['step-one'],
        }),
      ],
    });

    const jsonFile = path.join(customDir, 'custom-user-flow.json');
    fs.writeFileSync(jsonFile, JSON.stringify(def, null, 2), 'utf8');

    const tsFile = path.join(tempDir, 'declarative-flow.ts');
    fs.writeFileSync(tsFile, `export default ${JSON.stringify(def, null, 2)} as const;\n`, 'utf8');

    const mjsFile = path.join(tempDir, 'dynamic-flow.mjs');
    fs.writeFileSync(mjsFile, `export const workflow = ${JSON.stringify(def, null, 2)};\n`, 'utf8');

    const catalog = new WorkflowCatalog({ workflowsDir: customDir });
    const compiler = new WorkflowCompiler({ workflowsDir: customDir });
    expect(compiler.getCatalog().listWorkflows().map((w) => w.id)).toEqual(['custom-user-flow']);

    const fromTs = compiler.validateWorkflowFile(tsFile);
    expect(fromTs.ok).toBe(true);

    const fromMjs = await catalog.loadWorkflowModule(mjsFile);
    expect(fromMjs.ok).toBe(true);
    expect((await catalog.loadWorkflowModule(jsonFile)).ok).toBe(true);

    // Negative file loading checks
    expect(catalog.loadWorkflowFile(path.join(tempDir, 'missing.json')).ok).toBe(false);
    expect((await catalog.loadWorkflowModule(path.join(tempDir, 'missing.mjs'))).ok).toBe(false);

    const badJsonFile = path.join(tempDir, 'broken.json');
    fs.writeFileSync(badJsonFile, '{not valid json', 'utf8');
    expect(catalog.loadWorkflowFile(badJsonFile).ok).toBe(false);

    const badExtFile = path.join(tempDir, 'flow.txt');
    fs.writeFileSync(badExtFile, '{}', 'utf8');
    expect(catalog.loadWorkflowFile(badExtFile).ok).toBe(false);

    const badTsFile = path.join(tempDir, 'bad.ts');
    fs.writeFileSync(badTsFile, 'const x = 42;\n', 'utf8');
    expect(catalog.loadWorkflowFile(badTsFile).ok).toBe(false);

    // Empty/nonexistent catalog directory returns []
    const emptyCatalog = new WorkflowCatalog({ workflowsDir: path.join(tempDir, 'nope') });
    expect(emptyCatalog.listWorkflows()).toEqual([]);
  });

  it('rejects tampered checksums, DAG cycles, invalid edges, duplicate keys, and flags parallel write-glob overlaps', () => {
    const compiler = createWorkflowCompiler();

    // 1. Tampered checksum
    const validDef = signDefinition({
      id: 'tamper-check',
      version: '1.0.0',
      title: 'Tamper Check',
      description: 'Tamper check',
      parameters: [],
      nodes: [buildMinimalNode({ key: 'only-node' })],
    });
    const tampered = compiler.validateDefinition({ ...validDef, title: 'Modified Without Re-signing' });
    expect(tampered.ok).toBe(false);
    if (!tampered.ok) {
      expect(tampered.error.code).toBe('E_CHECKSUM_MISMATCH');
    }

    // 2. Self-dependency cycle
    const selfCycle = signDefinition({
      id: 'self-cycle',
      version: '1.0.0',
      title: 'Self Cycle',
      description: 'Self cycle',
      parameters: [],
      nodes: [buildMinimalNode({ key: 'loop-a', dependsOn: ['loop-a'] })],
    });
    const selfCycleRes = compiler.validateDefinition(selfCycle);
    expect(selfCycleRes.ok).toBe(false);
    if (!selfCycleRes.ok) {
      expect(selfCycleRes.error.code).toBe('E_DAG_CYCLE');
    }

    // 3. 3-node cycle (a -> b -> c -> a)
    const multiCycle = signDefinition({
      id: 'multi-cycle',
      version: '1.0.0',
      title: 'Multi Cycle',
      description: '3-node cycle',
      parameters: [],
      nodes: [
        buildMinimalNode({ key: 'node-a', dependsOn: ['node-c'] }),
        buildMinimalNode({ key: 'node-b', dependsOn: ['node-a'] }),
        buildMinimalNode({ key: 'node-c', dependsOn: ['node-b'] }),
      ],
    });
    const multiCycleRes = compiler.validateDefinition(multiCycle);
    expect(multiCycleRes.ok).toBe(false);
    if (!multiCycleRes.ok) {
      expect(multiCycleRes.error.code).toBe('E_DAG_CYCLE');
      expect(Array.isArray(multiCycleRes.error.details['cyclePath'])).toBe(true);
    }

    // 4. Duplicate node keys & missing dependency
    const dupNodes = signDefinition({
      id: 'dup-nodes',
      version: '1.0.0',
      title: 'Dup Nodes',
      description: 'Duplicate node key',
      parameters: [],
      nodes: [buildMinimalNode({ key: 'same-key' }), buildMinimalNode({ key: 'same-key' })],
    });
    const dupRes = compiler.validateDefinition(dupNodes);
    expect(dupRes.ok).toBe(false);
    if (!dupRes.ok) {
      expect(dupRes.error.code).toBe('E_DAG_INVALID');
    }

    const unknownDep = signDefinition({
      id: 'unknown-dep',
      version: '1.0.0',
      title: 'Unknown Dep',
      description: 'Depends on missing key',
      parameters: [],
      nodes: [buildMinimalNode({ key: 'orphan-child', dependsOn: ['ghost-parent'] })],
    });
    const unknownDepRes = compiler.validateDefinition(unknownDep);
    expect(unknownDepRes.ok).toBe(false);
    if (!unknownDepRes.ok) {
      expect(unknownDepRes.error.code).toBe('E_DAG_INVALID');
    }

    // 5. Duplicate parameters, mismatched node.key, invalid APPROVAL_GATE, root CONDITIONAL
    const dupParams = signDefinition({
      id: 'dup-params',
      version: '1.0.0',
      title: 'Dup Params',
      description: 'Duplicate params',
      parameters: [
        { name: 'env', description: 'a', required: false, defaultValue: 'dev' },
        { name: 'env', description: 'b', required: false, defaultValue: 'prod' },
      ],
      nodes: [buildMinimalNode({ key: 'n1' })],
    });
    expect(compiler.validateDefinition(dupParams).ok).toBe(false);

    const baseNode = buildMinimalNode({ key: 'inner-key' });
    const mismatchedKey = signDefinition({
      id: 'mismatch-key',
      version: '1.0.0',
      title: 'Mismatch Key',
      description: 'Mismatch',
      parameters: [],
      nodes: [{ ...baseNode, key: 'outer-key' }],
    });
    expect(compiler.validateDefinition(mismatchedKey).ok).toBe(false);

    const badApprovalGate = signDefinition({
      id: 'bad-appr-gate',
      version: '1.0.0',
      title: 'Bad Approval Gate',
      description: 'APPROVAL_GATE with ANALYSIS kind',
      parameters: [],
      nodes: [buildMinimalNode({ key: 'gate-1', mode: 'APPROVAL_GATE', kind: 'ANALYSIS' })],
    });
    expect(compiler.validateDefinition(badApprovalGate).ok).toBe(false);

    const rootCond = signDefinition({
      id: 'root-cond',
      version: '1.0.0',
      title: 'Root Conditional',
      description: 'CONDITIONAL without upstream',
      parameters: [],
      nodes: [buildMinimalNode({ key: 'cond-1', mode: 'CONDITIONAL', dependsOn: [] })],
    });
    expect(compiler.validateDefinition(rootCond).ok).toBe(false);

    // 6. Parallel write-glob overlap detection & materializeDagEdges errors
    expect(workflowGlobsOverlap('**', 'src/index.ts')).toBe(true);
    expect(workflowGlobsOverlap('src/a.ts', 'src/b.ts')).toBe(false);
    expect(workflowGlobsOverlap('src/dir', 'src/dir/file.ts')).toBe(true);
    expect(workflowGlobsOverlap('*.ts', 'src/**')).toBe(true);
    expect(anyWorkflowGlobsOverlap(['src/**'], ['src/pricing.js'])).toBe(true);
    expect(anyWorkflowGlobsOverlap(['src/api/**'], ['src/web/**'])).toBe(false);

    const overlapDag = analyzeWorkflowDag([
      { key: 'writer-a', dependsOn: [], writeGlobs: ['src/**'] },
      { key: 'writer-b', dependsOn: [], writeGlobs: ['src/pricing.ts'] },
    ]);
    expect(overlapDag.ok).toBe(true);
    if (overlapDag.ok) {
      expect(overlapDag.value.parallelOverlapWarnings.length).toBe(1);
    }

    const badEdges = materializeDagEdges(
      newId('wfr'),
      [{ fromKey: 'missing-a', toKey: 'missing-b', kind: 'HARD' }],
      {},
    );
    expect(badEdges.ok).toBe(false);

    const sameId = newId('task');
    const selfMatEdge = materializeDagEdges(
      newId('wfr'),
      [{ fromKey: 'a', toKey: 'b', kind: 'HARD' }],
      { a: sameId, b: sameId },
    );
    expect(selfMatEdge.ok).toBe(false);
  });
});
