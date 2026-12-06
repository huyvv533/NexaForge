// SPDX-License-Identifier: Apache-2.0
/**
 * Example External Multi-Agent Workflow Plugin for NexaForge.
 *
 * Demonstrates Directive §17 Wave 5 Ecosystem Extensibility:
 * Defines, checksum-signs, validates, and compiles a custom 4-node parallel + review
 * `WorkflowDefinition` using ONLY public `@nexaforge/contracts` and `@nexaforge/workflows`
 * APIs — with ZERO modifications to `@nexaforge/core`.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  TaskSpec,
  WorkflowDefinition,
  type NexaError,
  type Result,
} from '@nexaforge/contracts';
import {
  computeWorkflowDefinitionChecksum,
  createWorkflowCompiler,
  type CompiledWorkflowPlan,
  type CompileWorkflowOptions,
} from '@nexaforge/workflows';

export const CUSTOM_WORKFLOW_ID = 'custom-changelog-release-audit';

export function buildCustomWorkflowDefinition(opts?: {
  readonly skillId?: string;
}): WorkflowDefinition {
  const nodeVerifyCmd = {
    bin: 'node',
    args: ['--test'],
    cwd: '.',
    env: {},
    timeoutMs: 60_000,
  };

  const analyzeSpec = TaskSpec.parse({
    title: 'Analyze repository commit surface for release',
    goal: 'Inspect repository modules and prepare structured context for {{releaseTag}}',
    kind: 'ANALYSIS',
    priority: 85,
    riskTier: 'LOW',
    category: 'CODE_ANALYSIS',
    dependsOn: [],
    key: 'analyze-release-scope',
    ownership: { write: [], read: ['**'] },
    acceptanceCriteria: [
      {
        id: 'AC-1',
        type: 'FILE_EXISTS',
        description: 'Repository package.json is present',
        path: 'package.json',
      },
    ],
    verification: {
      commands: [nodeVerifyCmd],
      regressionCommands: [],
      allowSameModelReview: false,
    },
    permissions: ['fs:read', 'proc:exec'],
  });

  const docsSpec = TaskSpec.parse({
    title: 'Generate deterministic RELEASE_NOTES.md',
    goal: 'Create docs/RELEASE_NOTES.md summarizing verified changes for {{releaseTag}}',
    kind: 'DOCUMENTATION',
    priority: 75,
    riskTier: 'LOW',
    category: 'DOCUMENTATION',
    dependsOn: ['analyze-release-scope'],
    key: 'generate-release-notes',
    ownership: { write: ['docs/RELEASE_NOTES.md'], read: ['**'] },
    acceptanceCriteria: [
      {
        id: 'AC-1',
        type: 'FILE_CONTAINS',
        description: 'RELEASE_NOTES.md contains Release Notes heading',
        path: 'docs/RELEASE_NOTES.md',
        pattern: 'Release Notes',
        isRegex: false,
      },
    ],
    verification: {
      commands: [nodeVerifyCmd],
      regressionCommands: [],
      allowSameModelReview: false,
    },
    permissions: ['fs:read', 'fs:write', 'proc:exec', 'git:write'],
    ...(opts?.skillId ? { skillId: opts.skillId } : {}),
  });

  const smokeTestSpec = TaskSpec.parse({
    title: 'Author release-notes.smoke.test.mjs verification suite',
    goal: 'Create test/release-notes.smoke.test.mjs verifying release readiness for {{releaseTag}}',
    kind: 'TEST_AUTHORING',
    priority: 75,
    riskTier: 'LOW',
    category: 'TEST_GENERATION',
    dependsOn: ['analyze-release-scope'],
    key: 'author-release-smoke-test',
    ownership: { write: ['test/release-notes.smoke.test.mjs'], read: ['**'] },
    acceptanceCriteria: [
      {
        id: 'AC-1',
        type: 'FILE_EXISTS',
        description: 'Smoke test file exists',
        path: 'test/release-notes.smoke.test.mjs',
      },
    ],
    verification: {
      commands: [nodeVerifyCmd],
      regressionCommands: [],
      allowSameModelReview: false,
    },
    permissions: ['fs:read', 'fs:write', 'proc:exec', 'git:write'],
  });

  const reviewSpec = TaskSpec.parse({
    title: 'Independent multi-agent release audit review',
    goal: 'Independently audit landed docs/RELEASE_NOTES.md and test/release-notes.smoke.test.mjs for {{releaseTag}}',
    kind: 'REVIEW',
    priority: 70,
    riskTier: 'LOW',
    category: 'CODE_REVIEW',
    dependsOn: ['generate-release-notes', 'author-release-smoke-test'],
    key: 'independent-release-review',
    ownership: { write: [], read: ['**'] },
    acceptanceCriteria: [
      {
        id: 'AC-1',
        type: 'COMMAND',
        description: 'Node test runner passes on merged artifacts',
        command: nodeVerifyCmd,
        expectExitCode: 0,
      },
      {
        id: 'AC-2',
        type: 'REVIEWER_CHECK',
        description: 'Dedicated REVIEW stage attests release artifacts meet quality bar',
      },
    ],
    verification: {
      commands: [nodeVerifyCmd],
      regressionCommands: [],
      allowSameModelReview: false,
    },
    permissions: ['fs:read', 'proc:exec'],
  });

  const withoutChecksum: Omit<WorkflowDefinition, 'checksum'> = {
    id: CUSTOM_WORKFLOW_ID,
    version: '1.0.0',
    title: 'External Plugin: Parallel Release Notes + Smoke Test + Independent Review',
    description:
      'Custom third-party workflow plugin demonstrating fan-out parallel authoring and dedicated independent review.',
    parameters: [
      {
        name: 'releaseTag',
        description: 'Target semantic release tag',
        required: false,
        defaultValue: 'v1.0.0',
      },
    ],
    nodes: [
      { key: 'analyze-release-scope', mode: 'SEQUENTIAL', taskTemplate: analyzeSpec },
      { key: 'generate-release-notes', mode: 'PARALLEL_BRANCH', taskTemplate: docsSpec },
      { key: 'author-release-smoke-test', mode: 'PARALLEL_BRANCH', taskTemplate: smokeTestSpec },
      { key: 'independent-release-review', mode: 'SEQUENTIAL', taskTemplate: reviewSpec },
    ],
  };

  return WorkflowDefinition.parse({
    ...withoutChecksum,
    checksum: computeWorkflowDefinitionChecksum(withoutChecksum),
  });
}

export function writeCustomWorkflowJson(
  filePath: string,
  opts?: { readonly skillId?: string },
): WorkflowDefinition {
  const def = buildCustomWorkflowDefinition(opts);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(def, null, 2)}\n`, 'utf8');
  return def;
}

export function compileCustomWorkflowPlugin(
  options?: CompileWorkflowOptions & { readonly skillId?: string },
): Result<CompiledWorkflowPlan, NexaError> {
  const compiler = createWorkflowCompiler();
  const def = buildCustomWorkflowDefinition(
    options?.skillId ? { skillId: options.skillId } : undefined,
  );
  return compiler.compile(def, options);
}
