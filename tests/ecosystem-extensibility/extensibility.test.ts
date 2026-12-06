// SPDX-License-Identifier: Apache-2.0
/**
 * Wave 5 Ecosystem Extensibility Suite (Directive §17 Gate):
 * Proves that an external developer can build, conformance-test, install, and execute
 * a custom `AgentAdapter`, a custom SHA-256-pinned `Skill`, and a custom multi-agent
 * `WorkflowDefinition` end-to-end through `ForgeOrchestrator` with ZERO modifications
 * to `@nexaforge/core`.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createOrchestrator, getBranchCommitSha, verifyAuditBundle } from '@nexaforge/core';
import { closeDatabase, openDatabase, type NexaDatabase } from '@nexaforge/database';
import {
  createExternalPluginAdapter,
  encodeCustomPluginDirective,
  materializeCustomPluginSkill,
} from '@nexaforge/example-custom-adapter-plugin';
import {
  CUSTOM_WORKFLOW_ID,
  compileCustomWorkflowPlugin,
  writeCustomWorkflowJson,
} from '@nexaforge/example-custom-workflow-plugin';
import { AdapterRegistry } from '@nexaforge/sdk';
import { defineAdapterConformanceSuite } from '@nexaforge/sdk/conformance';
import { createWorkflowCatalog } from '@nexaforge/workflows';

// 1. Prove the external custom AgentAdapter passes 100% of the 10-method SDK conformance suite
defineAdapterConformanceSuite({
  suiteName: '@nexaforge/example-custom-adapter-plugin conforms to 10-method AgentAdapter contract',
  createAdapter: (worktreeDir) =>
    createExternalPluginAdapter({
      adapterSlot: 'opencode',
      vendorName: 'acme-conformance-plugin',
      artifactRootDir: path.join(worktreeDir, '.plugin-artifacts'),
    }),
  validSettings: { maxOutputChars: 16_384 },
  invalidSettings: { maxOutputChars: 'not-a-number' },
  buildExecuteRequest: () => ({
    prompt: encodeCustomPluginDirective({
      files: [{ path: 'src/plugin-out.mjs', content: 'export const pluginReady = true;\n' }],
      stdoutLines: ['External plugin wrote src/plugin-out.mjs'],
      finalSummary: 'Applied custom external plugin edit.',
    }),
    handoff: null,
    outputSchemaPath: null,
  }),
  buildCancellableExecuteRequest: () => ({
    prompt: encodeCustomPluginDirective({
      delayMs: 10_000,
      stdoutLines: ['External plugin waiting for cancellation...'],
    }),
    handoff: null,
    outputSchemaPath: null,
  }),
});

describe('Wave 5 Ecosystem Extensibility — Custom Adapter + Custom Skill + Custom Workflow E2E', () => {
  let baseDir = '';
  let repoDir = '';
  let db: NexaDatabase | null = null;

  const git = (args: readonly string[]): string =>
    execFileSync('git', args, {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-extensibility-e2e-'));
    repoDir = path.join(baseDir, 'target-repo');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'test'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'docs'), { recursive: true });

    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'Plugin Test']);
    git(['config', 'user.email', 'plugin@nexaforge.local']);
    git(['config', 'commit.gpgsign', 'false']);
    git(['config', 'core.autocrlf', 'false']);
    git(['config', 'core.longpaths', 'true']);

    fs.writeFileSync(
      path.join(repoDir, 'package.json'),
      JSON.stringify({ name: 'extensibility-fixture', version: '1.0.0', type: 'module' }, null, 2),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repoDir, 'src', 'index.mjs'),
      'export const add = (a, b) => a + b;\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repoDir, 'test', 'baseline.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/index.mjs';\ntest('baseline math', () => { assert.equal(add(1, 2), 3); });\n",
      'utf8',
    );

    git(['add', '-A']);
    git(['commit', '-m', 'chore: initial fixture repo']);

    db = openDatabase(path.join(baseDir, 'state', 'nexaforge.db'));
  });

  afterEach(() => {
    if (db && db.isOpen()) {
      closeDatabase(db);
    }
    db = null;
    if (baseDir && fs.existsSync(baseDir)) {
      fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    }
  });

  it(
    'registers an external AgentAdapter, installs a checksum-pinned external Skill, and executes a custom 4-node WorkflowDefinition to COMPLETED (INDEPENDENTLY_VERIFIED) in strict production mode (allowMock: false)',
    async () => {
      const artifactRoot = path.join(baseDir, 'plugin-artifacts');
      const adapters = new AdapterRegistry();
      adapters.register(
        createExternalPluginAdapter({
          adapterSlot: 'opencode',
          vendorName: 'acme-author-plugin',
          artifactRootDir: path.join(artifactRoot, 'author'),
        }),
      );
      adapters.register(
        createExternalPluginAdapter({
          adapterSlot: 'cursor',
          vendorName: 'acme-reviewer-plugin',
          artifactRootDir: path.join(artifactRoot, 'reviewer'),
        }),
      );

      // Strict production mode (`allowMock: false`): proves external plugins do NOT rely on mock mode!
      const orchestrator = createOrchestrator({
        db: db!,
        repoRoot: repoDir,
        adapterRegistry: adapters,
        allowMock: false,
        retryBackoffOverrideMs: 10,
      });

      // 1. Register two distinct cross-provider external plugin profiles (both capable of AUTHOR/REVIEWER/ANALYST)
      const authorAdapter = adapters.get('opencode')!;
      const reviewerAdapter = adapters.get('cursor')!;
      const profileReg = orchestrator.getProfileRegistry();
      const authorEntry = profileReg.upsertProfile({
        displayName: 'Acme External Author Plugin',
        adapterId: 'opencode',
        provider: 'acme-external-author',
        model: 'acme-rulebook-author-v1',
        roles: ['AUTHOR', 'REVIEWER', 'ANALYST'],
        enabled: true,
        installed: true,
        healthy: true,
        maxConcurrent: 4,
      });
      profileReg.updateCapabilities(authorEntry.profile.id, await authorAdapter.reportCapabilities());

      const reviewerEntry = profileReg.upsertProfile({
        displayName: 'Acme External Independent Reviewer Plugin',
        adapterId: 'cursor',
        provider: 'acme-external-reviewer',
        model: 'acme-rulebook-reviewer-v1',
        roles: ['AUTHOR', 'REVIEWER', 'ANALYST'],
        enabled: true,
        installed: true,
        healthy: true,
        maxConcurrent: 4,
      });
      profileReg.updateCapabilities(
        reviewerEntry.profile.id,
        await reviewerAdapter.reportCapabilities(),
      );

      // 2. Materialize, install, verify, and approve external SHA-256-pinned Skill package
      const customSkillDir = path.join(baseDir, 'external-skill-pkg');
      const { document: skillDoc } = materializeCustomPluginSkill(customSkillDir);
      const skillReg = orchestrator.getSkillRegistry();
      const installedSkill = skillReg.installSkillFromDirectory(customSkillDir);
      expect(installedSkill.ok).toBe(true);
      if (!installedSkill.ok) return;

      const approvedSkill = skillReg.approveSkill(skillDoc.id);
      expect(approvedSkill.ok).toBe(true);
      const verifiedSkill = skillReg.verifySkill(skillDoc.id);
      expect(verifiedSkill.ok && verifiedSkill.value.valid).toBe(true);

      // 3. Write, load, validate, and compile external custom multi-agent WorkflowDefinition JSON
      const customWorkflowDir = path.join(baseDir, 'external-workflows');
      const workflowFile = path.join(customWorkflowDir, `${CUSTOM_WORKFLOW_ID}.json`);
      writeCustomWorkflowJson(workflowFile, { skillId: skillDoc.id });

      const externalCatalog = createWorkflowCatalog({ workflowsDir: customWorkflowDir });
      const loadedWf = externalCatalog.loadWorkflowFile(workflowFile);
      expect(loadedWf.ok).toBe(true);

      const compiledRes = compileCustomWorkflowPlugin({
        skillId: skillDoc.id,
        parameters: { releaseTag: 'v1.2.0' },
      });
      expect(compiledRes.ok).toBe(true);
      if (!compiledRes.ok) return;
      expect(compiledRes.value.specs).toHaveLength(4);
      expect(compiledRes.value.parallelGroups).toContainEqual([
        'author-release-smoke-test',
        'generate-release-notes',
      ]);

      // 4. Execute the external workflow plan end-to-end through ForgeOrchestrator
      const execRes = await orchestrator.runWorkflow({
        goal: compiledRes.value.goal,
        workflowId: compiledRes.value.workflowId,
        explicitTasks: compiledRes.value.specs,
        conditionalEdges: compiledRes.value.conditionalEdges,
      });
      expect(execRes.ok).toBe(true);
      if (!execRes.ok) return;

      const { mission, tasks, integrationBranch } = execRes.value;
      expect(mission.status).toBe('COMPLETED');
      expect(mission.verificationLevel).toBe('INDEPENDENTLY_VERIFIED');
      expect(mission.taskCounts.COMPLETED).toBe(4);
      expect(tasks.every((t) => t.state === 'COMPLETED')).toBe(true);
      expect(tasks.every((t) => t.verificationLevel === 'INDEPENDENTLY_VERIFIED')).toBe(true);

      // 5. Confirm landed commits on the integration branch contain both parallel-generated files
      const integrationHead = await getBranchCommitSha(repoDir, integrationBranch);
      expect(integrationHead.ok && integrationHead.value !== null).toBe(true);
      const treeFiles = git(['ls-tree', '-r', '--name-only', integrationBranch]).split(/\r?\n/);
      expect(treeFiles).toContain('docs/RELEASE_NOTES.md');
      expect(treeFiles).toContain('test/release-notes.smoke.test.mjs');

      // 6. Export & independently verify tamper-evident Audit Bundle
      const bundleDir = path.join(baseDir, 'audit-export');
      const exportRes = orchestrator.exportAuditBundle(mission.workflowRunId, bundleDir);
      expect(exportRes.ok).toBe(true);
      const verifyBundle = verifyAuditBundle(bundleDir);
      expect(verifyBundle.ok && verifyBundle.value.valid).toBe(true);
    },
    240_000,
  );
});
