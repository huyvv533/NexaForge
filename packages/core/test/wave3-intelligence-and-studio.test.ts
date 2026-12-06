// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MockAgentAdapter, encodeMockScenarioPrompt } from '@nexaforge/adapter-mock';
import {
  CommandSpec,
  TaskSpec,
  newId,
  nowIso,
  ok,
} from '@nexaforge/contracts';
import {
  closeDatabase,
  createRepositories,
  openDatabase,
  type NexaDatabase,
} from '@nexaforge/database';
import { AdapterRegistry } from '@nexaforge/sdk';
import { buildSkillPackageDocument } from '@nexaforge/skills';
import {
  createOrchestrator,
  createStudioServer,
  errorCodeToHttpStatus,
  type StudioServer,
} from '../src/index.js';

function initTestRepo(baseDir: string): {
  readonly repoDir: string;
  git(args: readonly string[]): string;
} {
  const repoDir = path.join(baseDir, 'repo');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'docs'), { recursive: true });

  const git = (args: readonly string[]): string =>
    execFileSync('git', args, {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();

  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Wave3 Test']);
  git(['config', 'user.email', 'wave3@example.invalid']);
  git(['config', 'commit.gpgsign', 'false']);
  git(['config', 'core.autocrlf', 'false']);
  git(['config', 'core.longpaths', 'true']);

  fs.writeFileSync(path.join(repoDir, 'src', 'service.mjs'), 'export const ready = true;\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'docs', 'NOTES.md'), '# Notes\n', 'utf8');
  git(['add', '-A']);
  git(['commit', '-m', 'init']);

  return { repoDir, git };
}

function fastPassCmd(): CommandSpec {
  return CommandSpec.parse({
    bin: 'node',
    args: ['-e', 'process.exit(0)'],
    cwd: '.',
    env: {},
    timeoutMs: 15_000,
  });
}

interface HttpJsonResponse {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly rawBody: string;
  readonly json: Record<string, unknown> | null;
}

function httpRequest(opts: {
  readonly port: number;
  readonly method?: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Promise<HttpJsonResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        method: opts.method ?? 'GET',
        path: opts.path,
        headers: {
          Host: `127.0.0.1:${String(opts.port)}`,
          ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(opts.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const rawBody = Buffer.concat(chunks).toString('utf8');
          let json: Record<string, unknown> | null = null;
          try {
            json = JSON.parse(rawBody) as Record<string, unknown>;
          } catch {
            json = null;
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            rawBody,
            json,
          });
        });
      },
    );
    req.on('error', reject);
    if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

describe('Wave 3 @nexaforge/core: S8 Skills Gate, Workflows, Memory/Handoff, Budget Auto-Pause & Studio Server', () => {
  let tempBase = '';
  let db: NexaDatabase | null = null;
  let activeStudio: StudioServer | null = null;

  beforeEach(() => {
    tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-core-w3-'));
    db = openDatabase(path.join(tempBase, 'state', 'nexaforge.db'));
  });

  afterEach(async () => {
    if (activeStudio) {
      await activeStudio.stop();
      activeStudio = null;
    }
    if (db && db.isOpen()) {
      closeDatabase(db);
    }
    db = null;
    if (tempBase && fs.existsSync(tempBase)) {
      fs.rmSync(tempBase, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    }
  });

  it('S8: enforces pre-spawn skill checksum, UNVERIFIED default-deny, ungranted permissions, T35 PERMISSION_GRANT, and verified builtin skill execution', async () => {
    const { repoDir } = initTestRepo(tempBase);
    const adapters = new AdapterRegistry();
    adapters.register(
      new MockAgentAdapter({
        allowMock: true,
        defaultScenario: {
          kind: 'write_files',
          files: [],
          stdoutLines: ['Skill-guided execution complete'],
          finalMessage: 'Done',
        },
      }),
    );

    const orch = createOrchestrator({
      db: db!,
      repoRoot: repoDir,
      adapterRegistry: adapters,
      allowMock: true,
      retryBackoffOverrideMs: 1,
      independentReviewer: async (req) =>
        ok({
          id: newId('art'),
          taskId: req.task.id,
          attemptId: req.attempt.id,
          authorAgentId: req.authorAgentId,
          reviewerAgentId: req.reviewerAgentId,
          independence: req.independence,
          verdict: 'APPROVE',
          summary: 'Approved',
          findings: [],
          criteriaChecks: req.task.spec.acceptanceCriteria.map((ac) => ({
            criterionId: ac.id,
            passed: true,
            rationale: 'OK',
          })),
          createdAt: nowIso(),
        }),
    });

    const reg = orch.getProfileRegistry();
    reg.upsertProfile({
      displayName: 'Skill Author',
      adapterId: 'mock',
      provider: 'prov-skill-a',
      roles: ['AUTHOR', 'ANALYST'],
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });
    reg.upsertProfile({
      displayName: 'Skill Reviewer',
      adapterId: 'mock',
      provider: 'prov-skill-b',
      roles: ['REVIEWER'],
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });

    const skillReg = orch.getSkillRegistry();
    expect(orch.getMemoryManager()).toBeDefined();
    expect(orch.getHandoffManager()).toBeDefined();
    expect(orch.getBudgetManager()).toBeDefined();
    expect(orch.getWorkflowCatalog()).toBeDefined();
    expect(orch.getWorkflowCompiler()).toBeDefined();
    expect(orch.getBenchmarkEngine()).toBeDefined();

    // 1. Built-in verified skill ('code-analyzer') auto-seeds, passes checksum, injects skillPrompt, and completes!
    let observedSkillPrompt = '';
    const builtinSkillRun = await orch.runWorkflow({
      goal: 'Run with verified builtin code-analyzer skill',
      explicitTasks: [
        TaskSpec.parse({
          key: 'builtin-skill-task',
          title: 'Builtin skill analysis',
          goal: 'Analyze src/service.mjs',
          kind: 'ANALYSIS',
          category: 'CODE_ANALYSIS',
          skillId: 'code-analyzer',
          permissions: ['fs:read', 'proc:exec'],
          ownership: { write: [], read: ['**'] },
          acceptanceCriteria: [
            { id: 'AC-1', type: 'FILE_EXISTS', description: 'exists', path: 'src/service.mjs' },
          ],
          verification: { commands: [fastPassCmd()], regressionCommands: [] },
        }),
      ],
      promptBuilder: (ctx) => {
        observedSkillPrompt = ctx.skillPrompt ?? '';
        return 'Analyze cleanly';
      },
    });
    expect(builtinSkillRun.ok && builtinSkillRun.value.mission.status === 'COMPLETED').toBe(true);
    expect(observedSkillPrompt.length).toBeGreaterThan(20);

    // 2. S8 Tampered skill file -> E_CHECKSUM_MISMATCH BEFORE spawning adapter (0 attempts, FAILED)!
    const tamperedDir = path.join(tempBase, 'skills-custom', 'tampered-skill');
    fs.mkdirSync(tamperedDir, { recursive: true });
    fs.writeFileSync(path.join(tamperedDir, 'PROMPT.md'), '# Legitimate Skill v1\n', 'utf8');
    const builtTampered = buildSkillPackageDocument({
      skillDir: tamperedDir,
      id: 'tampered-skill',
      name: 'Tampered Skill',
      version: '1.0.0',
      description: 'Tests S8 tamper detection',
      author: 'test',
      trustTier: 'LOCAL_VERIFIED',
      capabilities: ['analysis'],
      supportedAgents: ['mock'],
      permissions: ['fs:read'],
      entryPoint: 'PROMPT.md',
    });
    expect(builtTampered.ok).toBe(true);
    if (!builtTampered.ok) return;
    fs.writeFileSync(
      path.join(tamperedDir, 'skill.json'),
      JSON.stringify(builtTampered.value, null, 2),
      'utf8',
    );
    const installedTampered = skillReg.installSkillFromDirectory(tamperedDir, {
      approvedForExecution: true,
    });
    expect(installedTampered.ok).toBe(true);

    // Corrupt PROMPT.md after installation!
    fs.writeFileSync(
      path.join(tamperedDir, 'PROMPT.md'),
      '# CORRUPTED BY MALICIOUS ACTOR\n',
      'utf8',
    );

    const s8TamperRun = await orch.runWorkflow({
      goal: 'Attempt tampered skill execution',
      explicitTasks: [
        TaskSpec.parse({
          key: 'tampered-task',
          title: 'Tampered skill task',
          goal: 'Should fail preflight',
          kind: 'ANALYSIS',
          category: 'SECURITY_AUDIT',
          skillId: 'tampered-skill',
          permissions: ['fs:read'],
          ownership: { write: [], read: ['**'] },
          acceptanceCriteria: [
            { id: 'AC-1', type: 'FILE_EXISTS', description: 'exists', path: 'src/service.mjs' },
          ],
          verification: { commands: [fastPassCmd()], regressionCommands: [] },
        }),
      ],
    });
    expect(s8TamperRun.ok).toBe(true);
    if (s8TamperRun.ok) {
      expect(s8TamperRun.value.mission.status).toBe('FAILED');
      expect(s8TamperRun.value.tasks[0]!.lastError?.code).toBe('E_CHECKSUM_MISMATCH');
      // Zero attempts spawned!
      expect(createRepositories(db!).attempts.listAttemptsByTask(s8TamperRun.value.tasks[0]!.id)).toHaveLength(0);
    }

    // 3. S8 UNVERIFIED external skill -> default-denied at preflight (E_PERMISSION_DENIED)!
    const unverifiedDir = path.join(tempBase, 'skills-custom', 'unverified-ext');
    fs.mkdirSync(unverifiedDir, { recursive: true });
    fs.writeFileSync(path.join(unverifiedDir, 'PROMPT.md'), '# External Unverified\n', 'utf8');
    const builtUnver = buildSkillPackageDocument({
      skillDir: unverifiedDir,
      id: 'unverified-ext',
      name: 'Unverified External',
      version: '1.0.0',
      description: 'External unverified skill',
      author: 'ext',
      trustTier: 'UNVERIFIED',
      capabilities: ['analysis'],
      supportedAgents: ['mock'],
      permissions: ['fs:read'],
      entryPoint: 'PROMPT.md',
    });
    if (!builtUnver.ok) throw new Error('builtUnver');
    fs.writeFileSync(
      path.join(unverifiedDir, 'skill.json'),
      JSON.stringify(builtUnver.value, null, 2),
      'utf8',
    );
    skillReg.installSkillFromDirectory(unverifiedDir, {
      disallowUnverified: false,
      enabled: true,
      approvedForExecution: false,
    });

    const s8UnverRun = await orch.runWorkflow({
      goal: 'Attempt unverified skill execution',
      explicitTasks: [
        TaskSpec.parse({
          key: 'unver-task',
          title: 'Unverified skill task',
          goal: 'Should fail preflight',
          kind: 'ANALYSIS',
          category: 'SECURITY_AUDIT',
          skillId: 'unverified-ext',
          permissions: ['fs:read'],
          ownership: { write: [], read: ['**'] },
          acceptanceCriteria: [
            { id: 'AC-1', type: 'FILE_EXISTS', description: 'exists', path: 'src/service.mjs' },
          ],
          verification: { commands: [fastPassCmd()], regressionCommands: [] },
        }),
      ],
    });
    expect(s8UnverRun.ok && s8UnverRun.value.mission.status === 'FAILED').toBe(true);

    // 4. Skill requiring net:outbound -> pauses at AWAITING_APPROVAL (PERMISSION_GRANT), then human approveTask(T35) queues, runs & passes G1..G8!
    const netSkillDir = path.join(tempBase, 'skills-custom', 'net-fetcher');
    fs.mkdirSync(netSkillDir, { recursive: true });
    fs.writeFileSync(path.join(netSkillDir, 'PROMPT.md'), '# Network Skill\n', 'utf8');
    const builtNet = buildSkillPackageDocument({
      skillDir: netSkillDir,
      id: 'net-fetcher',
      name: 'Net Fetcher Skill',
      version: '1.0.0',
      description: 'Requires explicit human net:outbound approval',
      author: 'team',
      trustTier: 'LOCAL_VERIFIED',
      capabilities: ['network'],
      supportedAgents: ['mock'],
      permissions: ['fs:read', 'net:outbound'],
      entryPoint: 'PROMPT.md',
    });
    if (!builtNet.ok) throw new Error('builtNet');
    fs.writeFileSync(
      path.join(netSkillDir, 'skill.json'),
      JSON.stringify(builtNet.value, null, 2),
      'utf8',
    );
    skillReg.installSkillFromDirectory(netSkillDir, { approvedForExecution: true });
    // Grant net:outbound on the author profile so router selects it, while runtime still gates unapproved net:outbound!
    reg.upsertProfile({
      displayName: 'Net-Capable Mock Author',
      adapterId: 'mock',
      provider: 'prov-net-a',
      roles: ['AUTHOR', 'ANALYST'],
      allowedPermissions: ['fs:read', 'proc:exec', 'net:outbound'],
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });

    const netPauseRun = await orch.runWorkflow({
      goal: 'Run task with net:outbound skill requiring human permission grant',
      explicitTasks: [
        TaskSpec.parse({
          key: 'net-skill-task',
          title: 'Network skill task',
          goal: 'Pause for net:outbound approval then verify',
          kind: 'ANALYSIS',
          category: 'CODE_ANALYSIS',
          skillId: 'net-fetcher',
          permissions: ['fs:read', 'net:outbound'],
          ownership: { write: [], read: ['**'] },
          acceptanceCriteria: [
            { id: 'AC-1', type: 'FILE_EXISTS', description: 'exists', path: 'src/service.mjs' },
          ],
          verification: { commands: [fastPassCmd()], regressionCommands: [] },
        }),
      ],
    });
    expect(netPauseRun.ok && netPauseRun.value.mission.status === 'AWAITING_APPROVAL').toBe(true);
    if (!netPauseRun.ok) return;

    const netTaskId = netPauseRun.value.tasks[0]!.id;
    const grantedAndCompleted = await orch.approveTask({
      taskId: netTaskId,
      actor: { kind: 'HUMAN', userLabel: 'sec-admin', channel: 'cli' },
      decision: 'APPROVE',
      note: 'Approved outbound call for this task',
      continueRun: true,
    });
    expect(
      grantedAndCompleted.ok &&
        grantedAndCompleted.value.state === 'COMPLETED' &&
        grantedAndCompleted.value.verificationLevel === 'INDEPENDENTLY_VERIFIED',
    ).toBe(true);
  }, 120_000);

  it('executes secret-free HandoffPackage on S5 fallback + DAG_DOWNSTREAM, records memory, and compiles WorkflowTemplates', async () => {
    const { repoDir } = initTestRepo(tempBase);
    const adapters = new AdapterRegistry();
    adapters.register(
      new MockAgentAdapter({
        allowMock: true,
        defaultScenario: {
          kind: 'write_files',
          files: [],
          stdoutLines: ['Executed cleanly'],
          finalMessage: 'OK',
        },
      }),
    );

    const orch = createOrchestrator({
      db: db!,
      repoRoot: repoDir,
      adapterRegistry: adapters,
      allowMock: true,
      retryBackoffOverrideMs: 1,
      independentReviewer: async (req) =>
        ok({
          id: newId('art'),
          taskId: req.task.id,
          attemptId: req.attempt.id,
          authorAgentId: req.authorAgentId,
          reviewerAgentId: req.reviewerAgentId,
          independence: req.independence,
          verdict: 'APPROVE',
          summary: 'Approved',
          findings: [],
          criteriaChecks: req.task.spec.acceptanceCriteria.map((ac) => ({
            criterionId: ac.id,
            passed: true,
            rationale: 'OK',
          })),
          createdAt: nowIso(),
        }),
    });

    const reg = orch.getProfileRegistry();
    // Primary author has USER_CONFIGURED flat cost ($0.06/task), secondary has ESTIMATED per-token cost!
    const primaryAuthor = reg.upsertProfile({
      displayName: 'Primary Flat-Cost Author',
      adapterId: 'mock',
      provider: 'prov-primary',
      roles: ['AUTHOR', 'ANALYST'],
      costModel: {
        inputUsdPerMTok: null,
        outputUsdPerMTok: null,
        flatUsdPerTask: 0.06,
        provenance: 'USER_CONFIGURED',
      },
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });
    reg.upsertProfile({
      displayName: 'Secondary Estimated Author',
      adapterId: 'mock',
      provider: 'prov-secondary',
      roles: ['AUTHOR', 'ANALYST'],
      costModel: {
        inputUsdPerMTok: 2.0,
        outputUsdPerMTok: 8.0,
        flatUsdPerTask: null,
        provenance: 'ESTIMATED',
      },
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });
    reg.upsertProfile({
      displayName: 'Independent Reviewer',
      adapterId: 'mock',
      provider: 'prov-reviewer',
      roles: ['REVIEWER'],
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });

    // 1. Compile & plan one of the 10 built-in WorkflowTemplates ('code-review') + test invalid template error
    expect((await orch.planWorkflowTemplate({ templateId: 'nonexistent-template' })).ok).toBe(false);
    expect((await orch.runWorkflowTemplate({ templateId: 'nonexistent-template' })).ok).toBe(false);
    const tplPlanned = await orch.planWorkflowTemplate({
      templateId: 'code-review',
      params: { target: 'src/service.mjs' },
      testCommands: [fastPassCmd()],
    });
    expect(tplPlanned.ok && tplPlanned.value.tasks.length >= 2).toBe(true);

    // 2. Seed project memory, run 2-step DAG where step 1 triggers S5 quota fallback (with leaked secret in error!) and step 2 receives DAG_DOWNSTREAM handoff + memoryContext!
    const firstPlanned = await orch.planWorkflow({
      goal: 'Two-step sequential intelligence workflow',
      explicitTasks: [
        TaskSpec.parse({
          key: 'step-1',
          title: 'Step 1 fix',
          goal: 'Update src/service.mjs',
          kind: 'CODE_CHANGE',
          category: 'BUG_FIX',
          dependsOn: [],
          permissions: ['fs:read', 'fs:write', 'proc:exec', 'git:write'],
          ownership: { write: ['src/service.mjs'], read: ['**'] },
          acceptanceCriteria: [
            { id: 'AC-1', type: 'FILE_CONTAINS', description: 'v2', path: 'src/service.mjs', pattern: 'v2 = true' },
          ],
          verification: { commands: [fastPassCmd()], regressionCommands: [] },
        }),
        TaskSpec.parse({
          key: 'step-2',
          title: 'Step 2 docs',
          goal: 'Document service update in docs/NOTES.md',
          kind: 'DOCUMENTATION',
          category: 'DOCUMENTATION',
          dependsOn: ['step-1'],
          permissions: ['fs:read', 'fs:write', 'proc:exec', 'git:write'],
          ownership: { write: ['docs/NOTES.md'], read: ['**'] },
          acceptanceCriteria: [
            { id: 'AC-1', type: 'FILE_CONTAINS', description: 'doc', path: 'docs/NOTES.md', pattern: 'Updated' },
          ],
          verification: { commands: [fastPassCmd()], regressionCommands: [] },
        }),
      ],
    });
    if (!firstPlanned.ok) throw new Error('firstPlanned');

    const seededMem = orch.getMemoryManager().upsertMemory({
      projectId: firstPlanned.value.projectId,
      category: 'ARCHITECTURE_DECISION',
      scope: 'PROJECT',
      key: 'arch:service-module',
      title: 'Service ESM convention',
      body: 'Keep src/service.mjs zero-dependency ESM and document changes in docs/NOTES.md.',
      tags: ['service', 'esm'],
      trust: 'CONTROL_PLANE',
      createdBy: { kind: 'HUMAN', userLabel: 'architect', channel: 'cli' },
    });
    expect(seededMem.ok).toBe(true);

    const fakeLeakedKey = 'sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890abcd';
    let step1Calls = 0;
    let step2SawDownstreamHandoff = false;
    let step2SawMemoryContext = false;

    const intelExec = await orch.executeWorkflowRun(firstPlanned.value.workflowRunId, {
      promptBuilder: (ctx) => {
        if (ctx.task.key === 'step-1') {
          step1Calls += 1;
          if (step1Calls === 1) {
            return encodeMockScenarioPrompt({
              kind: 'quota_exhausted',
              retryAfterMs: 60_000,
              providerMessage: `Quota hit for key ${fakeLeakedKey}`,
            });
          }
          expect(ctx.handoff?.reason).toBe('QUOTA_FALLBACK');
          expect(JSON.stringify(ctx.handoff)).not.toContain(fakeLeakedKey);
          return encodeMockScenarioPrompt({
            kind: 'write_files',
            files: [
              {
                path: 'src/service.mjs',
                content: 'export const ready = true;\nexport const v2 = true;\n',
                overwrite: true,
              },
            ],
            stdoutLines: ['Fixed service.mjs'],
            finalMessage: 'Done',
          });
        }
        step2SawDownstreamHandoff = ctx.handoff?.reason === 'DAG_DOWNSTREAM';
        step2SawMemoryContext = Boolean(ctx.memoryContext && ctx.memoryContext.includes('Service ESM'));
        return encodeMockScenarioPrompt({
          kind: 'write_files',
          files: [{ path: 'docs/NOTES.md', content: '# Notes\nUpdated for v2.\n', overwrite: true }],
          stdoutLines: ['Updated docs'],
          finalMessage: 'Done',
        });
      },
    });

    expect(intelExec.ok && intelExec.value.mission.status === 'COMPLETED').toBe(true);
    expect(step2SawDownstreamHandoff).toBe(true);
    expect(step2SawMemoryContext).toBe(true);

    // Verify HandoffPackages in SQLite contain ZERO raw secrets and post-verify memory was recorded!
    const handoffs = orch.getHandoffManager().listHandoffsByRun(firstPlanned.value.workflowRunId);
    expect(handoffs.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(handoffs)).not.toContain(fakeLeakedKey);

    const projectMemories = orch.getMemoryManager().queryMemory({
      projectId: firstPlanned.value.projectId,
    });
    expect(projectMemories.some((m) => m.key === 'verified-task:step-1')).toBe(true);
    void primaryAuthor;
  }, 120_000);

  it('enforces Budget AUTO_PAUSE_CHECKPOINT with provenance separation and resumes via requeueTask', async () => {
    const { repoDir } = initTestRepo(tempBase);
    const adapters = new AdapterRegistry();
    adapters.register(
      new MockAgentAdapter({
        allowMock: true,
        defaultScenario: {
          kind: 'write_files',
          files: [],
          stdoutLines: ['Executed cleanly'],
          finalMessage: 'OK',
        },
      }),
    );
    const orch = createOrchestrator({
      db: db!,
      repoRoot: repoDir,
      adapterRegistry: adapters,
      allowMock: true,
      retryBackoffOverrideMs: 1,
      independentReviewer: async (req) =>
        ok({
          id: newId('art'),
          taskId: req.task.id,
          attemptId: req.attempt.id,
          authorAgentId: req.authorAgentId,
          reviewerAgentId: req.reviewerAgentId,
          independence: req.independence,
          verdict: 'APPROVE',
          summary: 'Approved',
          findings: [],
          criteriaChecks: req.task.spec.acceptanceCriteria.map((ac) => ({
            criterionId: ac.id,
            passed: true,
            rationale: 'OK',
          })),
          createdAt: nowIso(),
        }),
    });
    const reg = orch.getProfileRegistry();
    const primaryAuthor = reg.upsertProfile({
      displayName: 'Primary Flat-Cost Author',
      adapterId: 'mock',
      provider: 'prov-primary',
      roles: ['AUTHOR', 'ANALYST'],
      costModel: {
        inputUsdPerMTok: null,
        outputUsdPerMTok: null,
        flatUsdPerTask: 0.06,
        provenance: 'USER_CONFIGURED',
      },
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });
    reg.upsertProfile({
      displayName: 'Independent Reviewer',
      adapterId: 'mock',
      provider: 'prov-reviewer',
      roles: ['REVIEWER'],
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });

    // 3. Budget AUTO_PAUSE_CHECKPOINT: set run hardCapUsd = $0.05 while primary flatUsdPerTask = $0.06!
    const budgetPlanned = await orch.planWorkflow({
      goal: 'Two-task run with $0.05 hard cap auto-pause',
      explicitTasks: [
        TaskSpec.parse({
          key: 'b-task-1',
          title: 'Budget task 1',
          goal: 'Runs and crosses $0.05 cap',
          kind: 'ANALYSIS',
          category: 'CODE_ANALYSIS',
          routing: { policy: 'BALANCED', pinnedAgentId: primaryAuthor.profile.id, excludedAgentIds: [] },
          dependsOn: [],
          ownership: { write: [], read: ['**'] },
          acceptanceCriteria: [
            { id: 'AC-1', type: 'FILE_EXISTS', description: 'ok', path: 'src/service.mjs' },
          ],
          verification: { commands: [fastPassCmd()], regressionCommands: [] },
        }),
        TaskSpec.parse({
          key: 'b-task-2',
          title: 'Budget task 2',
          goal: 'Should auto-pause at checkpoint before dispatch',
          kind: 'ANALYSIS',
          category: 'CODE_ANALYSIS',
          dependsOn: ['b-task-1'],
          ownership: { write: [], read: ['**'] },
          acceptanceCriteria: [
            { id: 'AC-1', type: 'FILE_EXISTS', description: 'ok', path: 'src/service.mjs' },
          ],
          verification: { commands: [fastPassCmd()], regressionCommands: [] },
        }),
      ],
    });
    if (!budgetPlanned.ok) throw new Error('budgetPlanned');

    orch.getBudgetManager().configurePolicy({
      projectId: budgetPlanned.value.projectId,
      scope: 'WORKFLOW_RUN',
      targetId: budgetPlanned.value.workflowRunId,
      hardCapUsd: 0.05,
      onHardCap: 'AUTO_PAUSE_CHECKPOINT',
    });

    const pausedExec = await orch.executeWorkflowRun(budgetPlanned.value.workflowRunId);
    expect(pausedExec.ok).toBe(true);
    if (!pausedExec.ok) return;

    // Task 1 completed, Task 2 paused/blocked at BUDGET_PAUSE checkpoint, measuredUsd === 0 (never conflated with USER_CONFIGURED/ESTIMATED)!
    expect(pausedExec.value.mission.status).toBe('BLOCKED');
    expect(pausedExec.value.mission.budgetSummary?.state).toBe('PAUSED_HARD_CAP');
    expect(pausedExec.value.mission.budgetSummary?.measuredUsd).toBe(0);
    expect(pausedExec.value.mission.budgetSummary?.userConfiguredUsd).toBeCloseTo(0.06, 5);
    const checkpoints = createRepositories(db!).checkpoints.listCheckpoints(
      budgetPlanned.value.workflowRunId,
    );
    expect(checkpoints.some((cp) => cp.kind === 'BUDGET_PAUSE')).toBe(true);

    // Raise budget cap to $1.00 and use requeueTask(BLOCKED -> QUEUED) with continueRun: true to finish Task 2!
    orch.getBudgetManager().configurePolicy({
      projectId: budgetPlanned.value.projectId,
      scope: 'WORKFLOW_RUN',
      targetId: budgetPlanned.value.workflowRunId,
      hardCapUsd: 1.0,
      onHardCap: 'AUTO_PAUSE_CHECKPOINT',
    });
    const blockedTask2 = pausedExec.value.tasks.find((t) => t.key === 'b-task-2')!;
    const requeuedDone = await orch.requeueTask({
      taskId: blockedTask2.id,
      actor: { kind: 'HUMAN', userLabel: 'finops', channel: 'cli' },
      continueRun: true,
    });
    expect(requeuedDone.ok && requeuedDone.value.state === 'COMPLETED').toBe(true);

    // Invalid requeue checks (missing task & COMPLETED state)
    expect(
      (
        await orch.requeueTask({
          taskId: 'task_missing',
          actor: { kind: 'HUMAN', userLabel: 'u', channel: 'cli' },
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await orch.requeueTask({
          taskId: blockedTask2.id,
          actor: { kind: 'HUMAN', userLabel: 'u', channel: 'cli' },
        })
      ).ok,
    ).toBe(false);
  }, 120_000);

  it('Loopback StudioServer: enforces 127.0.0.1 binding, DNS-rebinding Host/Origin guards, CSPRNG Bearer & cookie auth, static SPA containment, live SSE stream, and all 14 view APIs', async () => {
    const { repoDir } = initTestRepo(tempBase);
    const staticDir = path.join(tempBase, 'studio-dist');
    fs.mkdirSync(path.join(staticDir, 'assets'), { recursive: true });
    fs.writeFileSync(
      path.join(staticDir, 'index.html'),
      '<!doctype html><html><body><div id="root">Forge Studio SPA</div></body></html>',
      'utf8',
    );
    fs.writeFileSync(path.join(staticDir, 'assets', 'app.js'), 'console.log("studio");\n', 'utf8');
    fs.writeFileSync(path.join(staticDir, 'assets', 'raw.bin'), Buffer.from([1, 2, 3, 4]));

    const adapters = new AdapterRegistry();
    adapters.register(
      new MockAgentAdapter({
        allowMock: true,
        defaultScenario: {
          kind: 'write_files',
          files: [],
          stdoutLines: ['Studio run ok'],
          finalMessage: 'Done',
        },
      }),
    );

    // 1. Refuse non-loopback 0.0.0.0 binding and invalid TCP port
    const nonLoopback = createStudioServer({
      db: db!,
      repoRoot: repoDir,
      host: '0.0.0.0' as '127.0.0.1',
      port: 0,
    });
    const badHostRes = await nonLoopback.start();
    expect(!badHostRes.ok && badHostRes.error.code === 'E_PERMISSION_DENIED').toBe(true);
    await nonLoopback.stop();

    const badPort = createStudioServer({
      db: db!,
      repoRoot: repoDir,
      port: -1,
    });
    expect((await badPort.start()).ok).toBe(false);

    // 2. Start real loopback StudioServer on ephemeral port 0
    const studio = createStudioServer({
      db: db!,
      repoRoot: repoDir,
      nexaforgeDir: path.join(tempBase, '.nexaforge'),
      host: '127.0.0.1',
      port: 0,
      staticDistDir: staticDir,
      adapterRegistry: adapters,
      allowMock: true,
      heartbeatIntervalMs: 500,
    });
    activeStudio = studio;

    const reg = studio.getOrchestrator().getProfileRegistry();
    reg.upsertProfile({
      displayName: 'Studio Mock Author',
      adapterId: 'mock',
      provider: 'studio-prov-a',
      roles: ['AUTHOR', 'ANALYST'],
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });
    reg.upsertProfile({
      displayName: 'Studio Mock Reviewer',
      adapterId: 'mock',
      provider: 'studio-prov-b',
      roles: ['REVIEWER'],
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });

    const started = await studio.start();
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    // Idempotent start()
    expect((await studio.start()).ok).toBe(true);

    const port = started.value.port;
    const token = studio.getSessionToken();
    expect(studio.getInfo()?.port).toBe(port);
    expect(fs.readFileSync(started.value.tokenPath, 'utf8')).toBe(token);
    const authHeaders = { Authorization: `Bearer ${token}` };

    // 3. DNS Rebinding & CSRF Origin rejection (403 E_ORIGIN_REJECTED) + CORS OPTIONS (204)
    const dnsRebind = await httpRequest({
      port,
      path: '/api/v1/health',
      headers: { Host: 'evil.rebind.attacker.test', ...authHeaders },
    });
    expect(dnsRebind.status).toBe(403);

    const badOrigin = await httpRequest({
      port,
      path: '/api/v1/health',
      headers: { Origin: 'http://evil.attacker.test', ...authHeaders },
    });
    expect(badOrigin.status).toBe(403);

    const corsPreflight = await httpRequest({
      port,
      method: 'OPTIONS',
      path: '/api/v1/overview',
      headers: { Origin: `http://127.0.0.1:${String(port)}` },
    });
    expect(corsPreflight.status).toBe(204);
    expect(corsPreflight.headers['access-control-allow-origin']).toBe(
      `http://127.0.0.1:${String(port)}`,
    );

    // 4. Unauthenticated / wrong-token API rejection (401 E_AUTH_REQUIRED)
    const noAuth = await httpRequest({ port, path: '/api/v1/overview' });
    expect(noAuth.status).toBe(401);

    const wrongAuth = await httpRequest({
      port,
      path: '/api/v1/overview',
      headers: { Authorization: 'Bearer wrong_token_value_1234567890' },
    });
    expect(wrongAuth.status).toBe(401);

    // 5. Bootstrap URL redirect & POST /api/v1/auth/session cookie exchange + static SPA serving
    const badBootstrap = await httpRequest({ port, path: '/?token=invalid_short' });
    expect(badBootstrap.status).toBe(401);

    const goodBootstrap = await httpRequest({
      port,
      path: `/?token=${encodeURIComponent(token)}&view=overview`,
    });
    expect(goodBootstrap.status).toBe(302);
    expect(goodBootstrap.headers['location']).toBe('/?view=overview');

    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/auth/session',
          body: '{invalid-json',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/auth/session',
          headers: authHeaders,
        })
      ).status,
    ).toBe(200);

    const badSessionEx = await httpRequest({
      port,
      method: 'POST',
      path: '/api/v1/auth/session',
      body: JSON.stringify({ token: 'wrong_token_1234567890' }),
    });
    expect(badSessionEx.status).toBe(401);

    const sessionEx = await httpRequest({
      port,
      method: 'POST',
      path: '/api/v1/auth/session',
      body: JSON.stringify({ token }),
    });
    expect(sessionEx.status).toBe(200);
    const setCookieHeader = sessionEx.headers['set-cookie']?.[0] ?? '';
    const cookiePair = setCookieHeader.split(';')[0]!;

    // Authenticate using the HttpOnly cookie without Authorization header!
    const healthViaCookie = await httpRequest({
      port,
      path: '/api/v1/health',
      headers: { Cookie: cookiePair },
    });
    expect(healthViaCookie.status).toBe(200);

    // Static root index.html + JS asset + unknown extension binary + SPA route fallback
    expect((await httpRequest({ port, path: '/' })).status).toBe(200);
    const binAsset = await httpRequest({ port, path: '/assets/raw.bin' });
    expect(binAsset.status).toBe(200);
    expect(binAsset.headers['content-type']).toBe('application/octet-stream');

    const jsAsset = await httpRequest({ port, path: '/assets/app.js' });
    expect(jsAsset.status).toBe(200);
    expect(jsAsset.headers['content-type']).toContain('javascript');

    const spaFallback = await httpRequest({ port, path: '/dag-graph' });
    expect(spaFallback.status).toBe(200);
    expect(spaFallback.rawBody).toContain('Forge Studio SPA');

    // 6. Connect live SSE stream (/api/v1/events/stream) before triggering API mutations!
    const receivedSseLines: string[] = [];
    const sseReq = http.request({
      hostname: '127.0.0.1',
      port,
      method: 'GET',
      path: '/api/v1/events/stream?afterSeq=0',
      headers: {
        Host: `127.0.0.1:${String(port)}`,
        Cookie: cookiePair,
      },
    });
    sseReq.on('response', (res) => {
      res.on('data', (chunk: Buffer) => {
        receivedSseLines.push(chunk.toString('utf8'));
      });
    });
    sseReq.end();

    // 7. Exercise all Studio API endpoints across the 14 views!
    const createdMem = await httpRequest({
      port,
      method: 'POST',
      path: '/api/v1/memory',
      headers: authHeaders,
      body: JSON.stringify({
        key: 'studio:conv',
        title: 'Studio Convention',
        body: 'Always bind Studio Server strictly to loopback 127.0.0.1.',
        category: 'ARCHITECTURE_DECISION',
        tags: ['security', 'studio'],
      }),
    });
    expect(createdMem.status).toBe(201);
    const createdMemId = String((createdMem.json?.['data'] as Record<string, unknown>)?.['id']);

    const memSearch = await httpRequest({
      port,
      path: '/api/v1/memory?q=loopback&category=ARCHITECTURE_DECISION',
      headers: authHeaders,
    });
    expect(memSearch.status).toBe(200);

    const memList = await httpRequest({ port, path: '/api/v1/memory', headers: authHeaders });
    expect(memList.status).toBe(200);

    const budgetPol = await httpRequest({
      port,
      method: 'POST',
      path: '/api/v1/budget/policy',
      headers: authHeaders,
      body: JSON.stringify({ scope: 'PROJECT', hardCapUsd: 25, softWarnRatio: 0.75 }),
    });
    expect(budgetPol.status).toBe(200);

    const budgetPolAlias = await httpRequest({
      port,
      method: 'POST',
      path: '/api/v1/budget',
      headers: authHeaders,
      body: JSON.stringify({ scope: 'PROJECT', maxBudgetUsd: 30, warningThresholdRatio: 0.8 }),
    });
    expect(budgetPolAlias.status).toBe(200);

    const seededAgents = await httpRequest({
      port,
      method: 'POST',
      path: '/api/v1/agents',
      headers: authHeaders,
      body: JSON.stringify({ action: 'seed', includeMock: true }),
    });
    expect(seededAgents.status).toBe(200);
    const seededList = ((seededAgents.json?.['data'] as Record<string, unknown>)?.['profiles'] ??
      []) as Array<Record<string, unknown>>;
    expect(seededList.length).toBeGreaterThan(0);
    const firstAgentId = String(seededList[0]?.['profile'] ? (seededList[0]['profile'] as Record<string, unknown>)['id'] : seededList[0]?.['id']);
    const toggledAgentOff = await httpRequest({
      port,
      method: 'POST',
      path: '/api/v1/agents',
      headers: authHeaders,
      body: JSON.stringify({ agentId: firstAgentId, enabled: false }),
    });
    expect(toggledAgentOff.status).toBe(200);
    const toggledAgentOn = await httpRequest({
      port,
      method: 'POST',
      path: '/api/v1/agents',
      headers: authHeaders,
      body: JSON.stringify({ agentId: firstAgentId, enabled: true }),
    });
    expect(toggledAgentOn.status).toBe(200);

    const seededSkills = await httpRequest({
      port,
      method: 'POST',
      path: '/api/v1/skills',
      headers: authHeaders,
      body: JSON.stringify({ action: 'seed' }),
    });
    expect(seededSkills.status).toBe(200);
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/skills',
          headers: authHeaders,
          body: JSON.stringify({ skillId: 'code-analyzer', action: 'verify' }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/skills',
          headers: authHeaders,
          body: JSON.stringify({ skillId: 'code-analyzer', action: 'disable' }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/skills',
          headers: authHeaders,
          body: JSON.stringify({ skillId: 'code-analyzer', enabled: true }),
        })
      ).status,
    ).toBe(200);

    expect((await httpRequest({ port, path: '/api/v1/budget', headers: authHeaders })).status).toBe(200);
    expect(
      (await httpRequest({ port, path: '/api/v1/budget/ledger', headers: authHeaders })).status,
    ).toBe(200);

    // Plan a workflow via POST /api/v1/runs, inspect it, explain routing, cancel it
    const plannedViaApi = await httpRequest({
      port,
      method: 'POST',
      path: '/api/v1/runs',
      headers: authHeaders,
      body: JSON.stringify({
        mode: 'plan',
        goal: 'Studio API planned analysis',
        decompositionMode: 'analysis-only',
      }),
    });
    expect(plannedViaApi.status).toBe(201);
    const plannedData = plannedViaApi.json?.['data'] as Record<string, unknown>;
    const plannedRunId = String(plannedData['workflowRunId']);
    const plannedTasks = plannedData['tasks'] as Array<Record<string, unknown>>;
    const plannedTaskId = String(plannedTasks[0]!['id']);

    expect((await httpRequest({ port, path: '/api/v1/runs', headers: authHeaders })).status).toBe(200);
    expect(
      (await httpRequest({ port, path: `/api/v1/runs/${plannedRunId}`, headers: authHeaders }))
        .status,
    ).toBe(200);
    expect(
      (await httpRequest({ port, path: `/api/v1/tasks?runId=${plannedRunId}`, headers: authHeaders }))
        .status,
    ).toBe(200);
    expect(
      (await httpRequest({ port, path: `/api/v1/tasks/${plannedTaskId}`, headers: authHeaders }))
        .status,
    ).toBe(200);

    // Route explain via POST /api/v1/agents/check { taskId } + live adapter probes {}
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/agents/check',
          headers: authHeaders,
          body: JSON.stringify({ taskId: plannedTaskId }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/agents/check',
          headers: authHeaders,
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(200);

    // Export audit bundle via API (+ reject path traversal bundleName!)
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: `/api/v1/runs/${plannedRunId}/export`,
          headers: authHeaders,
          body: JSON.stringify({ bundleName: '../escape-attempt' }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: `/api/v1/runs/${plannedRunId}/export`,
          headers: authHeaders,
          body: JSON.stringify({ bundleName: 'clean-bundle' }),
        })
      ).status,
    ).toBe(200);

    // Cancel task & cancel run via API
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: `/api/v1/tasks/${plannedTaskId}/cancel`,
          headers: authHeaders,
          body: JSON.stringify({ cascade: true }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: `/api/v1/runs/${plannedRunId}/cancel`,
          headers: authHeaders,
        })
      ).status,
    ).toBe(200);

    // Plan via templateId & check remaining view endpoints
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/runs',
          headers: authHeaders,
          body: JSON.stringify({
            mode: 'plan',
            templateId: 'code-review',
            params: { target: 'src/service.mjs' },
          }),
        })
      ).status,
    ).toBe(201);

    for (const ep of [
      '/api/v1/overview',
      '/api/v1/projects',
      '/api/v1/agents?includeMock=true',
      '/api/v1/swarm',
      '/api/v1/workflows',
      '/api/v1/workflows/software-development',
      '/api/v1/benchmarks?includeDemo=true',
      '/api/v1/verifications',
      `/api/v1/verifications/${plannedTaskId}`,
      '/api/v1/workspaces',
      '/api/v1/memory/handoffs',
      '/api/v1/skills',
      '/api/v1/approvals',
      '/api/v1/events?afterSeq=0&limit=50',
      '/api/v1/settings',
      '/api/v1/doctor',
    ]) {
      const r = await httpRequest({ port, path: ep, headers: authHeaders });
      expect(r.status).toBe(200);
    }

    // Skill verify via API (seed builtin first via verify call after seeding)
    studio.getOrchestrator().getSkillRegistry().seedBuiltinSkills();
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/skills/verify',
          headers: authHeaders,
          body: JSON.stringify({ skillId: 'code-analyzer' }),
        })
      ).status,
    ).toBe(200);

    // Delete memory entry, check invalid JSON (400) & unknown route (404)
    expect(
      (
        await httpRequest({
          port,
          method: 'DELETE',
          path: `/api/v1/memory/${createdMemId}`,
          headers: authHeaders,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/memory',
          headers: authHeaders,
          body: '{bad-json',
        })
      ).status,
    ).toBe(400);
    expect(
      (await httpRequest({ port, path: '/api/v1/workflows/unknown-wf', headers: authHeaders }))
        .status,
    ).toBe(404);
    expect(
      (await httpRequest({ port, path: '/api/v1/does-not-exist', headers: authHeaders })).status,
    ).toBe(404);

    // Confirm live SSE stream received connected + event payloads!
    await new Promise((r) => setTimeout(r, 80));
    sseReq.destroy();
    const joinedSse = receivedSseLines.join('');
    expect(joinedSse).toContain(': connected');
    expect(joinedSse).toContain('event: ');
  }, 120_000);

  it('exercises StudioServer empty-DB routes, query filters, task approve/requeue endpoints, sync/async runs, ESTIMATED usage, and error status mappings', async () => {
    // 1. Direct verification of all errorCodeToHttpStatus branches
    expect(errorCodeToHttpStatus('E_AUTH_REQUIRED')).toBe(401);
    expect(errorCodeToHttpStatus('E_ORIGIN_REJECTED')).toBe(403);
    expect(errorCodeToHttpStatus('E_PERMISSION_DENIED')).toBe(403);
    expect(errorCodeToHttpStatus('E_SCOPE_VIOLATION')).toBe(403);
    expect(errorCodeToHttpStatus('E_PATH_ESCAPE')).toBe(403);
    expect(errorCodeToHttpStatus('E_NOT_FOUND')).toBe(404);
    expect(errorCodeToHttpStatus('E_VERSION_CONFLICT')).toBe(409);
    expect(errorCodeToHttpStatus('E_LEASE_CONFLICT')).toBe(409);
    expect(errorCodeToHttpStatus('E_MERGE_CONFLICT')).toBe(409);
    expect(errorCodeToHttpStatus('E_WORKSPACE_DIRTY')).toBe(409);
    expect(errorCodeToHttpStatus('E_BUDGET_EXCEEDED')).toBe(429);
    expect(errorCodeToHttpStatus('E_QUOTA_EXHAUSTED')).toBe(429);
    expect(errorCodeToHttpStatus('E_VALIDATION')).toBe(400);
    expect(errorCodeToHttpStatus('E_DAG_CYCLE')).toBe(400);
    expect(errorCodeToHttpStatus('E_ILLEGAL_TRANSITION')).toBe(400);
    expect(errorCodeToHttpStatus('E_INTERNAL')).toBe(500);

    const { repoDir } = initTestRepo(tempBase);
    const adapters = new AdapterRegistry();
    adapters.register(
      new MockAgentAdapter({
        allowMock: true,
        usageMode: 'UNKNOWN',
        defaultScenario: {
          kind: 'write_files',
          files: [],
          stdoutLines: ['Estimated run output'],
          finalMessage: 'OK',
        },
      }),
    );

    const orch = createOrchestrator({
      db: db!,
      repoRoot: repoDir,
      adapterRegistry: adapters,
      allowMock: true,
      retryBackoffOverrideMs: 1,
      independentReviewer: async (req) =>
        ok({
          id: newId('art'),
          taskId: req.task.id,
          attemptId: req.attempt.id,
          authorAgentId: req.authorAgentId,
          reviewerAgentId: req.reviewerAgentId,
          independence: req.independence,
          verdict: 'APPROVE',
          summary: 'OK',
          findings: [],
          criteriaChecks: req.task.spec.acceptanceCriteria.map((ac) => ({
            criterionId: ac.id,
            passed: true,
            rationale: 'OK',
          })),
          createdAt: nowIso(),
        }),
    });

    // Seed ESTIMATED per-token cost author (with usageMode: UNKNOWN so resolveHonestUsageRecord computes ESTIMATED_FROM_CHARS!)
    const estAuthor = orch.getProfileRegistry().upsertProfile({
      displayName: 'Estimated Token Author',
      adapterId: 'mock',
      provider: 'est-prov-a',
      roles: ['AUTHOR', 'ANALYST'],
      costModel: {
        inputUsdPerMTok: 3.0,
        outputUsdPerMTok: 12.0,
        flatUsdPerTask: null,
        provenance: 'ESTIMATED',
      },
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true, usageMode: 'UNKNOWN' },
    });
    orch.getProfileRegistry().upsertProfile({
      displayName: 'Estimated Token Reviewer',
      adapterId: 'mock',
      provider: 'est-prov-b',
      roles: ['REVIEWER'],
      enabled: true,
      installed: true,
      healthy: true,
      settings: { allowMock: true },
    });

    // Start StudioServer WITHOUT staticDistDir and WITH custom sessionToken & pre-built orchestrator
    const customToken = 'custom_studio_token_abcdefghijklmnopqrstuvwxyz';
    const studio = createStudioServer({
      db: db!,
      repoRoot: repoDir,
      nexaforgeDir: path.join(tempBase, '.nexaforge-2'),
      host: 'localhost',
      port: 0,
      sessionToken: customToken,
      orchestrator: orch,
      adapterRegistry: adapters,
      allowMock: true,
      isDemoMode: true,
    });
    activeStudio = studio;

    const started = await studio.start();
    if (!started.ok) throw new Error('start failed');
    const port = started.value.port;
    const authHeaders = {
      Host: `localhost:${String(port)}`,
      Authorization: `Bearer ${customToken}`,
    };

    // 2. Built-in HTML status page when staticDistDir is null + empty-DB endpoints
    const rootHtml = await httpRequest({
      port,
      path: '/',
      headers: { Host: `localhost:${String(port)}` },
    });
    expect(rootHtml.status).toBe(200);
    expect(rootHtml.rawBody).toContain('NexaForge Studio API Online');

    expect((await httpRequest({ port, path: '/api/v1/swarm', headers: authHeaders })).status).toBe(200);
    expect((await httpRequest({ port, path: '/api/v1/memory', headers: authHeaders })).status).toBe(200);
    expect((await httpRequest({ port, path: '/api/v1/budget', headers: authHeaders })).status).toBe(200);

    // 3. Body validation edge cases (JSON array, whitespace body, oversized > 1 MiB body) + 404/400 error branches
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/memory',
          headers: authHeaders,
          body: '["array-not-object"]',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/agents/check',
          headers: authHeaders,
          body: '   ',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/memory',
          headers: authHeaders,
          body: JSON.stringify({ pad: 'x'.repeat(1_060_000) }),
        })
      ).status,
    ).toBe(400);

    // Invalid budget policy, memory empty key, missing memory delete, unsupported subroutes
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/budget/policy',
          headers: authHeaders,
          body: JSON.stringify({ hardCapUsd: -10 }),
        })
      ).status,
    ).toBe(400);
    // Auto-creates project on empty DB when valid policy posted!
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/budget/policy',
          headers: authHeaders,
          body: JSON.stringify({ hardCapUsd: 50, hardCapTokens: 500_000 }),
        })
      ).status,
    ).toBe(200);
    expect((await httpRequest({ port, method: 'DELETE', path: '/api/v1/budget', headers: authHeaders })).status).toBe(
      404,
    );
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/memory',
          headers: authHeaders,
          body: JSON.stringify({ key: '', title: '', body: '' }),
        })
      ).status,
    ).toBe(400);
    expect(
      (await httpRequest({ port, method: 'DELETE', path: '/api/v1/memory/mem_missing', headers: authHeaders })).status,
    ).toBe(404);
    expect(
      (await httpRequest({ port, method: 'PUT', path: '/api/v1/memory', headers: authHeaders })).status,
    ).toBe(404);

    // Skills error routes
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/skills/verify',
          headers: authHeaders,
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/skills/verify',
          headers: authHeaders,
          body: JSON.stringify({ skillId: 'nonexistent-skill' }),
        })
      ).status,
    ).toBe(404);
    expect((await httpRequest({ port, method: 'DELETE', path: '/api/v1/skills', headers: authHeaders })).status).toBe(
      404,
    );

    // Missing run / task / agent-check error routes
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/agents/check',
          headers: authHeaders,
          body: JSON.stringify({ taskId: 'task_missing' }),
        })
      ).status,
    ).toBe(404);
    expect((await httpRequest({ port, path: '/api/v1/runs/wfr_missing', headers: authHeaders })).status).toBe(404);
    expect(
      (await httpRequest({ port, method: 'POST', path: '/api/v1/runs/wfr_missing/resume', headers: authHeaders }))
        .status,
    ).toBe(404);
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/runs/wfr_missing/export',
          headers: authHeaders,
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(404);
    expect((await httpRequest({ port, method: 'DELETE', path: '/api/v1/runs/wfr_missing', headers: authHeaders })).status).toBe(
      404,
    );
    expect((await httpRequest({ port, path: '/api/v1/tasks/task_missing', headers: authHeaders })).status).toBe(404);
    expect((await httpRequest({ port, method: 'DELETE', path: '/api/v1/tasks/task_missing', headers: authHeaders })).status).toBe(
      404,
    );
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/tasks/task_missing/approve',
          headers: authHeaders,
          body: JSON.stringify({ decision: 'NOT_VALID' }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/tasks/task_missing/approve',
          headers: authHeaders,
          body: JSON.stringify({ decision: 'APPROVE' }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/tasks/task_missing/cancel',
          headers: authHeaders,
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/tasks/task_missing/requeue',
          headers: authHeaders,
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(404);

    // Invalid POST /api/v1/runs (empty goal & unknown templateId)
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/runs',
          headers: authHeaders,
          body: JSON.stringify({ mode: 'run', goal: '   ' }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/runs',
          headers: authHeaders,
          body: JSON.stringify({ mode: 'run', templateId: 'missing-tpl' }),
        })
      ).status,
    ).toBe(404);

    // 4. Synchronous run via POST /api/v1/runs (exercises ESTIMATED_FROM_CHARS usage + resume + query filters!)
    const syncRun = await httpRequest({
      port,
      method: 'POST',
      path: '/api/v1/runs',
      headers: authHeaders,
      body: JSON.stringify({
        mode: 'run',
        goal: 'Synchronous Studio API run with estimated usage',
        decompositionMode: 'analysis-only',
        riskTier: 'LOW',
        routingPolicy: 'COST_FIRST',
      }),
    });
    expect(syncRun.status).toBe(200);
    const syncMission = (syncRun.json?.['data'] as Record<string, unknown>)?.['mission'] as Record<
      string,
      unknown
    >;
    const syncRunId = String(syncMission['workflowRunId']);
    const syncProjId = String(syncMission['projectId']);
    const syncTasks = (syncRun.json?.['data'] as Record<string, unknown>)?.['tasks'] as Array<
      Record<string, unknown>
    >;
    const syncTaskId = String(syncTasks[0]!['id']);

    // Resume completed run via API (idempotent recovery!)
    expect(
      (await httpRequest({ port, method: 'POST', path: `/api/v1/runs/${syncRunId}/resume`, headers: authHeaders }))
        .status,
    ).toBe(200);

    // Exercise filtered GET endpoints with projectId / runId / taskId / state / category / agentId
    for (const filteredEp of [
      `/api/v1/runs?projectId=${syncProjId}`,
      `/api/v1/tasks?state=COMPLETED`,
      `/api/v1/tasks?runId=${syncRunId}&state=COMPLETED`,
      `/api/v1/verifications?runId=${syncRunId}`,
      `/api/v1/memory/handoffs?runId=${syncRunId}`,
      `/api/v1/memory/handoffs?taskId=${syncTaskId}`,
      `/api/v1/approvals?status=PENDING`,
      `/api/v1/approvals?runId=${syncRunId}`,
      `/api/v1/benchmarks?includeDemo=true&category=BUG_FIX&agentId=${estAuthor.profile.id}`,
      `/api/v1/budget/ledger?projectId=${syncProjId}&runId=${syncRunId}`,
      `/api/v1/events?runId=${syncRunId}&taskId=${syncTaskId}&afterSeq=0&limit=20`,
    ]) {
      expect((await httpRequest({ port, path: filteredEp, headers: authHeaders })).status).toBe(200);
    }

    // 5. Exercise approveTask (DENY -> FAILED) & requeueTask (FAILED -> QUEUED T40!) via Studio HTTP API
    const apprGateRun = await orch.runWorkflow({
      goal: 'Studio approve DENY then T40 requeue',
      explicitTasks: [
        TaskSpec.parse({
          key: 'studio-gate',
          title: 'Studio Approval Gate',
          goal: 'Deny then requeue via HTTP',
          kind: 'APPROVAL',
          riskTier: 'HIGH',
          category: 'SECURITY_AUDIT',
          dependsOn: [],
          ownership: { write: [], read: ['**'] },
          acceptanceCriteria: [{ id: 'AC-1', type: 'REVIEWER_CHECK', description: 'ok' }],
          verification: { commands: [], regressionCommands: [] },
        }),
      ],
    });
    if (!apprGateRun.ok) throw new Error('apprGateRun');
    const gateTaskId = apprGateRun.value.tasks[0]!.id;

    const deniedHttp = await httpRequest({
      port,
      method: 'POST',
      path: `/api/v1/tasks/${gateTaskId}/approve`,
      headers: authHeaders,
      body: JSON.stringify({
        decision: 'DENY',
        userLabel: 'sec-reviewer',
        note: 'Denied via Studio API',
        continueRun: false,
      }),
    });
    expect(deniedHttp.status).toBe(200);

    // Requeue FAILED -> QUEUED (T40 HUMAN_REQUEUE) via POST /api/v1/tasks/:id/requeue!
    const requeuedHttp = await httpRequest({
      port,
      method: 'POST',
      path: `/api/v1/tasks/${gateTaskId}/requeue`,
      headers: authHeaders,
      body: JSON.stringify({ continueRun: false }),
    });
    expect(requeuedHttp.status).toBe(200);
    expect(((requeuedHttp.json?.['data'] as Record<string, unknown>)?.['state'])).toBe('QUEUED');

    // Default approve body {} (decision defaults to APPROVE, userLabel defaults to studio-operator, note omitted)
    const defaultApproveGate = await orch.runWorkflow({
      goal: 'Default approve body check',
      explicitTasks: [
        TaskSpec.parse({
          key: 'studio-gate-def',
          title: 'Studio Default Approve',
          goal: 'Default approve fields',
          kind: 'APPROVAL',
          riskTier: 'HIGH',
          category: 'CODE_REVIEW',
          dependsOn: [],
          ownership: { write: [], read: ['**'] },
          acceptanceCriteria: [{ id: 'AC-1', type: 'REVIEWER_CHECK', description: 'ok' }],
          verification: { commands: [], regressionCommands: [] },
        }),
      ],
    });
    if (!defaultApproveGate.ok) throw new Error('defaultApproveGate');
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: `/api/v1/tasks/${defaultApproveGate.value.tasks[0]!.id}/approve`,
          headers: authHeaders,
          body: JSON.stringify({ continueRun: false }),
        })
      ).status,
    ).toBe(200);

    // Template plan with goalOverride + events without afterSeq/limit + async background run (202) drained cleanly by stop()!
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/runs',
          headers: authHeaders,
          body: JSON.stringify({
            mode: 'plan',
            templateId: 'code-review',
            goal: 'Custom goal override for template',
            params: { target: 'src/service.mjs' },
          }),
        })
      ).status,
    ).toBe(201);
    expect((await httpRequest({ port, path: '/api/v1/events', headers: authHeaders })).status).toBe(
      200,
    );
    expect(
      (
        await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/runs',
          headers: authHeaders,
          body: JSON.stringify({
            mode: 'run',
            async: true,
            goal: 'Async background Studio run',
            decompositionMode: 'analysis-only',
          }),
        })
      ).status,
    ).toBe(202);
  }, 120_000);
});
