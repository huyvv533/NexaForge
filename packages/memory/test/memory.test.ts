// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  HandoffPackage,
  MemoryEntry,
  newId,
  type AcceptanceCriterion,
  type EventRecord,
  type ProjectId,
  type TaskId,
  type TaskSpec,
  type WorkflowRunId,
} from '@nexaforge/contracts';
import {
  EventStore,
  closeDatabase,
  createRepositories,
  openDatabase,
  type NexaDatabase,
} from '@nexaforge/database';
import { createEventBus } from '@nexaforge/event-bus';
import { KnownSecretRegistry } from '@nexaforge/security';
import {
  ForgeMemoryManager,
  HandoffManager,
  MEMORY_SUBTOPICS,
  buildDeterministicSummary,
  compressMemoryContext,
  computeBundleSha256,
  createHandoffManager,
  createHandoffPackage,
  createMemoryManager,
  deleteMemory,
  estimateTokens,
  exportMemory,
  formatCriterionLine,
  formatHandoffPromptSection,
  getHandoffPackage,
  getMemoryById,
  getMemoryHistory,
  importMemory,
  listHandoffsByRun,
  listHandoffsByTask,
  queryMemory,
  resolveMemoryCategory,
  sanitizeFts5Query,
  searchMemory,
  upsertMemory,
} from '../src/index.js';

function buildTaskSpec(key: string): TaskSpec {
  return {
    title: `Task ${key}`,
    goal: `Implement ${key} cleanly`,
    kind: 'CODE_CHANGE',
    priority: 60,
    riskTier: 'MEDIUM',
    category: 'BUG_FIX',
    dependsOn: [],
    key,
    ownership: {
      write: [`src/${key}.ts`],
      read: ['**'],
    },
    acceptanceCriteria: [
      {
        id: 'AC-1',
        type: 'FILE_EXISTS',
        description: 'Target file exists',
        path: `src/${key}.ts`,
      },
    ],
    verification: {
      commands: [
        {
          bin: 'node',
          args: ['--version'],
          cwd: '.',
          env: {},
          timeoutMs: 30_000,
        },
      ],
      regressionCommands: [],
      allowSameModelReview: false,
    },
    routing: {
      policy: 'BALANCED',
      excludedAgentIds: [],
    },
    permissions: ['fs:read', 'fs:write'],
    retry: { maxAttempts: 3 },
    timeoutMs: 60_000,
    resources: { cpuSlots: 1, memoryMb: 512 },
    onUpstreamCancel: 'CANCEL',
    onBlocked: 'WAIT',
  };
}

describe('@nexaforge/memory', () => {
  let tempDir = '';
  let dbHandle: NexaDatabase | null = null;
  let projectId: ProjectId;
  let workflowRunId: WorkflowRunId;
  let taskId: TaskId;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-memory-test-'));
    const dbPath = path.join(tempDir, 'nexaforge.db');
    dbHandle = openDatabase(dbPath);
    const repos = createRepositories(dbHandle);

    projectId = newId('proj');
    repos.projects.upsertProject({
      id: projectId,
      name: 'memory-test-proj',
      rootRealpath: tempDir,
      defaultBranch: 'main',
    });

    workflowRunId = newId('wfr');
    repos.runs.createRun({
      id: workflowRunId,
      projectId,
      goal: 'Fix checkout rounding and auth retry',
      baseBranch: 'main',
      baseCommitSha: '1'.repeat(40),
      integrationBranch: 'nexaforge/int',
    });

    taskId = newId('task');
    repos.tasks.createTask({
      id: taskId,
      projectId,
      workflowRunId,
      key: 'fix-rounding',
      spec: buildTaskSpec('fix-rounding'),
      createdSeq: 1,
    });
  });

  afterEach(() => {
    if (dbHandle && dbHandle.isOpen()) {
      closeDatabase(dbHandle);
    }
    dbHandle = null;
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('stores entries across all 6 MemoryCategory values and all 11 semantic subtopics with monotonic versioning', () => {
    const bus = createEventBus();
    const published: EventRecord[] = [];
    bus.subscribeAll((evt) => {
      published.push(evt);
    });

    const mgr = createMemoryManager({
      db: dbHandle!,
      eventBus: bus,
      now: () => 1_765_000_000_000,
    });

    // Write all 11 semantic subtopics
    for (const topic of MEMORY_SUBTOPICS) {
      const resolved = resolveMemoryCategory(topic);
      expect(resolved.subtopicTag).toBe(`topic:${topic}`);

      const res = mgr.upsertMemory({
        projectId,
        category: topic,
        key: `subtopic-${topic}`,
        title: `Topic note for ${topic}`,
        body: `Verified guidance covering ${topic} inside packages/core/src/index.ts`,
        tags: ['wave3', topic],
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(MemoryEntry.safeParse(res.value.entry).success).toBe(true);
        expect(res.value.entry.category).toBe(resolved.category);
        expect(res.value.entry.tags).toContain(`topic:${topic}`);
      }
    }

    const bySubtopic = mgr.queryMemory({
      projectId,
      subtopic: 'dependency_relationships',
    });
    expect(bySubtopic).toHaveLength(1);
    expect(bySubtopic[0]?.key).toBe('subtopic-dependency_relationships');

    const byCategoryTopic = mgr.queryMemory({
      projectId,
      categories: ['test_failures'],
    });
    expect(byCategoryTopic).toHaveLength(1);
    expect(byCategoryTopic[0]?.category).toBe('VERIFICATION_LESSON');

    // Monotonic versioning on updates to the same (projectId, scope, key)
    const v1 = mgr.upsertMemory({
      projectId,
      category: 'ARCHITECTURE_DECISION',
      key: 'db-engine',
      title: 'SQLite WAL Strategy v1',
      body: 'Use built-in node:sqlite in WAL mode.',
    });
    const v2 = mgr.upsertMemory({
      projectId,
      category: 'ARCHITECTURE_DECISION',
      key: 'db-engine',
      title: 'SQLite WAL Strategy v2',
      body: 'Use built-in node:sqlite in WAL mode with BEGIN IMMEDIATE transactions.',
    });
    const v3 = mgr.upsertMemory({
      projectId,
      category: 'ARCHITECTURE_DECISION',
      key: 'db-engine',
      title: 'SQLite WAL Strategy v3',
      body: 'Use node:sqlite WAL + BEGIN IMMEDIATE + STRICT tables + FTS5.',
      createdBy: { kind: 'AGENT', agentId: newId('agent') },
      trust: 'CONTROL_PLANE', // Must be downgraded to UNTRUSTED_AGENT_OUTPUT for AGENT actor!
    });

    expect(v1.ok && v2.ok && v3.ok).toBe(true);
    if (v1.ok && v2.ok && v3.ok) {
      expect(v1.value.entry.version).toBe(1);
      expect(v1.value.entry.supersedesVersion).toBeNull();
      expect(v2.value.entry.version).toBe(2);
      expect(v2.value.entry.supersedesVersion).toBe(1);
      expect(v3.value.entry.version).toBe(3);
      expect(v3.value.entry.supersedesVersion).toBe(2);
      expect(v3.value.entry.trust).toBe('UNTRUSTED_AGENT_OUTPUT');
    }

    const latest = mgr.getLatestMemoryByKey(projectId, 'PROJECT', 'db-engine');
    expect(latest?.version).toBe(3);

    const history = mgr.getMemoryHistory(projectId, 'PROJECT', 'db-engine');
    expect(history.map((h) => h.version)).toEqual([1, 2, 3]);

    // Scoped memories (WORKFLOW_RUN and TASK) + validation guards
    const missingRun = mgr.upsertMemory({
      projectId,
      scope: 'WORKFLOW_RUN',
      category: 'WORKFLOW_NOTE',
      key: 'bad-run',
      title: 'Missing run',
      body: 'Should fail validation',
    });
    expect(missingRun.ok).toBe(false);
    if (!missingRun.ok) {
      expect(missingRun.error.code).toBe('E_VALIDATION');
    }

    const missingTask = mgr.upsertMemory({
      projectId,
      scope: 'TASK',
      category: 'WORKFLOW_NOTE',
      key: 'bad-task',
      title: 'Missing task',
      body: 'Should fail validation',
    });
    expect(missingTask.ok).toBe(false);

    const emptyKey = mgr.upsertMemory({
      projectId,
      category: 'WORKFLOW_NOTE',
      key: '   ',
      title: 'Valid title',
      body: 'Valid body',
    });
    expect(emptyKey.ok).toBe(false);

    const emptyTitle = mgr.upsertMemory({
      projectId,
      category: 'WORKFLOW_NOTE',
      key: 'k',
      title: '',
      body: 'Valid body',
    });
    expect(emptyTitle.ok).toBe(false);

    const emptyBody = mgr.upsertMemory({
      projectId,
      category: 'WORKFLOW_NOTE',
      key: 'k',
      title: 'Valid title',
      body: '',
    });
    expect(emptyBody.ok).toBe(false);

    const invalidDate = mgr.upsertMemory({
      projectId,
      category: 'WORKFLOW_NOTE',
      key: 'k',
      title: 'Valid title',
      body: 'Valid body',
      createdAt: 'not-a-timestamp',
    });
    expect(invalidDate.ok).toBe(false);

    const runMem = mgr.upsertMemory({
      projectId,
      scope: 'WORKFLOW_RUN',
      workflowRunId,
      category: 'WORKFLOW_NOTE',
      key: 'run-coord',
      title: 'Run coordination',
      body: 'Parallel branch A owns src/auth and branch B owns src/billing.',
      summaryCompressed: null,
    });
    expect(runMem.ok).toBe(true);

    const taskMem = mgr.upsertMemory({
      projectId,
      scope: 'TASK',
      workflowRunId,
      taskId,
      category: 'VERIFICATION_LESSON',
      key: 'g3-lesson',
      title: 'G3 failure root cause',
      body: 'Edge case for negative zero cents caused test failure.',
      summaryCompressed: 'Handle -0 cents explicitly.',
    });
    expect(taskMem.ok).toBe(true);

    const paged = mgr.queryMemory({
      projectId,
      keyPrefix: 'subtopic-',
      offset: 2,
      limit: 3,
    });
    expect(paged).toHaveLength(3);

    const eventStore = new EventStore(dbHandle!);
    expect(eventStore.verifyEventChain().valid).toBe(true);
    expect(published.some((e) => e.type === 'MEMORY_WRITTEN')).toBe(true);
  });

  it('executes SQLite FTS5 full-text search safely on untrusted input and cleans FTS5 index on hard deletion', () => {
    const mgr = new ForgeMemoryManager({ db: dbHandle! });

    const r1 = mgr.upsertMemory({
      projectId,
      category: 'BUG_ROOT_CAUSE',
      key: 'decimal-rounding',
      title: 'Currency basis-point rounding drift',
      body: 'Floating-point IEEE754 arithmetic caused 1-cent drift in invoice totals; use BigInt basis points.',
      tags: ['currency', 'bigint', 'invoices'],
    });
    const r2 = mgr.upsertMemory({
      projectId,
      category: 'CODEBASE_FACT',
      key: 'git-worktree-guard',
      title: 'Windows Git worktree cleanup backoff',
      body: 'Use exponential retry backoff when removing locked .git worktrees on win32.',
      tags: ['windows', 'git', 'worktree'],
    });
    expect(r1.ok && r2.ok).toBe(true);

    // Search with adversarial FTS5 operators/quotes
    const sanitized = sanitizeFts5Query(`"IEEE754" OR (invoices:drift* AND NOT ^foo)`);
    expect(sanitized).toContain('"IEEE754"*');

    const hits = mgr.searchMemory({
      projectId,
      query: `"IEEE754" OR (invoices:drift*)`,
      categories: ['BUG_ROOT_CAUSE', 'CODEBASE_FACT'],
      tags: ['invoices'],
      limit: 5,
    });
    expect(hits.ok).toBe(true);
    if (hits.ok) {
      expect(hits.value).toHaveLength(1);
      expect(hits.value[0]?.entry.key).toBe('decimal-rounding');
      expect(hits.value[0]?.score).toBeGreaterThan(0);
    }

    // Empty/punctuation-only query safely returns empty array
    const emptyHits = mgr.searchMemory({ projectId, query: '   "***" () AND OR   ' });
    expect(emptyHits.ok).toBe(true);
    if (emptyHits.ok) {
      expect(emptyHits.value).toEqual([]);
    }

    // Hard delete r1 -> must wipe FTS5 postings and scrub row
    const memId = r1.ok ? r1.value.entry.id : '';
    const delRes = mgr.deleteMemory(memId, { hard: true });
    expect(delRes.ok).toBe(true);
    if (delRes.ok) {
      expect(delRes.value.hard).toBe(true);
      expect(delRes.value.deletedId).toBe(memId);
    }

    expect(mgr.getMemoryById(memId)).toBeNull();
    const deletedRow = mgr.getMemoryById(memId, { includeDeleted: true });
    expect(deletedRow?.body).toBe('[DELETED]');
    expect(deletedRow?.deletedAt).not.toBeNull();

    const postDeleteSearch = mgr.searchMemory({ projectId, query: 'IEEE754' });
    expect(postDeleteSearch.ok && postDeleteSearch.value).toEqual([]);

    // Direct raw FTS5 check proves zero lingering tokens in memory_fts
    const rawFtsCount = dbHandle!.db
      .prepare(`SELECT COUNT(*) AS cnt FROM memory_fts WHERE memory_fts MATCH '"IEEE754"*'`)
      .get() as { cnt: number };
    expect(rawFtsCount.cnt).toBe(0);
    expect(dbHandle!.integrityCheck().ok).toBe(true);

    // Deleting again returns E_NOT_FOUND unless purgeRow: true
    const delAgain = mgr.deleteMemory(memId);
    expect(delAgain.ok).toBe(false);
    if (!delAgain.ok) {
      expect(delAgain.error.code).toBe('E_NOT_FOUND');
    }

    const purgeRes = mgr.deleteMemory(memId, { purgeRow: true });
    expect(purgeRes.ok).toBe(true);
    expect(mgr.getMemoryById(memId, { includeDeleted: true })).toBeNull();

    // Soft delete on r2
    const mem2Id = r2.ok ? r2.value.entry.id : '';
    const softDel = mgr.deleteMemory(mem2Id, { hard: false });
    expect(softDel.ok).toBe(true);
    expect(mgr.getMemoryById(mem2Id, { includeDeleted: true })?.body).toContain('exponential');
  });

  it('enforces secret-free storage, export, import, and HandoffPackage (scrubbing in REDACT mode and blocking in REJECT mode)', () => {
    const customRegistry = new KnownSecretRegistry();
    customRegistry.register('super-custom-vault-token-99887766', 'vault_token');

    const fakeOpenAiKey = `sk-proj-${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4'}`;
    const fakeGithubPat = `ghp_${'9a8b7c6d5e4f3g2h1i0j9k8l7m6n5o4p3q2r'}`;
    const fakeEnvSecret = `DATABASE_PASSWORD=UltraSecretDbPass!2026`;

    // 1. REJECT mode blocks secret persistence in memory and handoffs
    const strictMgr = createMemoryManager({
      db: dbHandle!,
      secretPolicy: 'REJECT',
      secretRegistry: customRegistry,
    });

    const rejectedMem = strictMgr.upsertMemory({
      projectId,
      category: 'WORKFLOW_NOTE',
      key: 'leaked-note',
      title: 'Debug env',
      body: `Tried calling API with ${fakeOpenAiKey} and ${fakeEnvSecret}`,
    });
    expect(rejectedMem.ok).toBe(false);
    if (!rejectedMem.ok) {
      expect(rejectedMem.error.code).toBe('E_SECRET_DETECTED');
    }
    expect(strictMgr.queryMemory({ projectId })).toHaveLength(0);

    const strictHandoff = createHandoffManager({
      db: dbHandle!,
      secretPolicy: 'REJECT',
      secretRegistry: customRegistry,
    });
    const rejectedPkg = strictHandoff.createHandoffPackage({
      projectId,
      workflowRunId,
      taskId,
      fromAttempt: 1,
      toAttempt: 2,
      reason: 'QUOTA_FALLBACK',
      baseCommitSha: 'a'.repeat(40),
      goal: 'Continue auth integration',
      errorsEncountered: [`GitHub push failed using token ${fakeGithubPat}`],
    });
    expect(rejectedPkg.ok).toBe(false);
    if (!rejectedPkg.ok) {
      expect(rejectedPkg.error.code).toBe('E_SECRET_DETECTED');
    }

    // 2. REDACT mode scrubs all secrets before SQLite write, FTS5 indexing, handoff, and export
    const redactMgr = createMemoryManager({
      db: dbHandle!,
      secretPolicy: 'REDACT',
      secretRegistry: customRegistry,
    });

    const scrubbedWrite = redactMgr.upsertMemory({
      projectId,
      category: 'VERIFICATION_LESSON',
      key: 'sanitized-lesson',
      title: `Auth retry with ${fakeOpenAiKey}`,
      body: `Never hardcode ${fakeGithubPat} or\n${fakeEnvSecret}\nor super-custom-vault-token-99887766 in tests.`,
      tags: ['security', 'auth'],
    });
    expect(scrubbedWrite.ok).toBe(true);
    if (scrubbedWrite.ok) {
      expect(scrubbedWrite.value.secretScanPassed).toBe(true);
      expect(scrubbedWrite.value.redactionCount).toBeGreaterThanOrEqual(4);
      expect(scrubbedWrite.value.entry.title).not.toContain(fakeOpenAiKey);
      expect(scrubbedWrite.value.entry.body).not.toContain(fakeGithubPat);
      expect(scrubbedWrite.value.entry.body).not.toContain('UltraSecretDbPass!2026');
      expect(scrubbedWrite.value.entry.body).not.toContain('super-custom-vault-token-99887766');
      expect(scrubbedWrite.value.entry.body).toContain('[REDACTED:');
    }

    // Searching FTS5 for the raw leaked token returns 0 hits!
    const secretSearch = redactMgr.searchMemory({ projectId, query: fakeGithubPat });
    expect(secretSearch.ok && secretSearch.value).toEqual([]);

    // Export memory passes enforceSecretFreeExport
    const expRes = redactMgr.exportMemory({ projectId });
    expect(expRes.ok).toBe(true);
    if (expRes.ok) {
      expect(expRes.value.secretScanPassed).toBe(true);
      expect(expRes.value.json).not.toContain(fakeOpenAiKey);
      expect(expRes.value.json).not.toContain(fakeGithubPat);

      // Registering a brand-new secret that matches existing text causes exportMemory gate to block with E_SECRET_DETECTED!
      const lateRegistry = new KnownSecretRegistry();
      lateRegistry.register('sanitized-lesson', 'late_discovered_secret');
      const blockedExport = exportMemory(
        dbHandle!,
        { projectId },
        { secretRegistry: lateRegistry },
      );
      expect(blockedExport.ok).toBe(false);
      if (!blockedExport.ok) {
        expect(blockedExport.error.code).toBe('E_SECRET_DETECTED');
      }

      // Import bundle into a second project -> tags UNTRUSTED_EXTERNAL + detects checksum tamper
      const repos = createRepositories(dbHandle!);
      const proj2 = newId('proj');
      repos.projects.upsertProject({
        id: proj2,
        name: 'target-import-proj',
        rootRealpath: path.join(tempDir, 'proj2'),
        defaultBranch: 'main',
      });

      const impRes = importMemory(dbHandle!, expRes.value.json, { targetProjectId: proj2 });
      expect(impRes.ok).toBe(true);
      if (impRes.ok) {
        expect(impRes.value.importedCount).toBe(1);
        expect(impRes.value.entries[0]?.trust).toBe('UNTRUSTED_EXTERNAL');
      }

      // Re-importing identical bundle skips duplicates
      const dupRes = importMemory(dbHandle!, expRes.value.bundle, { targetProjectId: proj2 });
      expect(dupRes.ok && dupRes.value.skippedDuplicates).toBe(1);

      // Tampered bundle checksum rejected with E_CHECKSUM_MISMATCH
      const tampered = {
        ...expRes.value.bundle,
        bundleSha256: 'f'.repeat(64),
      };
      const badSha = importMemory(dbHandle!, tampered, { targetProjectId: proj2 });
      expect(badSha.ok).toBe(false);
      if (!badSha.ok) {
        expect(badSha.error.code).toBe('E_CHECKSUM_MISMATCH');
      }

      // Invalid JSON rejected with E_VALIDATION
      const badJson = importMemory(dbHandle!, '{not valid json');
      expect(badJson.ok).toBe(false);
      if (!badJson.ok) {
        expect(badJson.error.code).toBe('E_VALIDATION');
      }
    }
  });

  it('compresses memory context deterministically within token budget and builds complete HandoffPackage', () => {
    // Populate multiple architectural & verification memories via standalone wrappers
    for (let i = 1; i <= 8; i += 1) {
      const longBody = [
        `- Invariant ${i}: enforce strict state checks in packages/core/src/orchestrator-${i}.ts`,
        `- Gate reference: G2_FILE_SCOPE and G3_TEST_EXECUTION with E_SCOPE_VIOLATION`,
        `- Detailed explanation: ${'deterministic verification evidence required before completion '.repeat(18)}`,
      ].join('\n');

      const w = upsertMemory(dbHandle!, {
        projectId,
        category: i % 2 === 0 ? 'ARCHITECTURE_DECISION' : 'VERIFICATION_LESSON',
        key: `arch-rule-${i}`,
        title: `Architecture Rule #${i}`,
        body: longBody,
        tags: [`rule-${i}`, 'deterministic'],
      });
      expect(w.ok).toBe(true);
    }

    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('hello world')).toBeGreaterThan(0);

    const shortSummary = buildDeterministicSummary({
      title: 'Short',
      body: 'Tiny note',
      maxChars: 200,
    });
    expect(shortSummary).toBe('Short: Tiny note');

    // Tight token budget forces deterministic compression + omission
    const compressed = compressMemoryContext(dbHandle!, {
      projectId,
      maxTokens: 260,
    });
    expect(compressed.totalTokens).toBeLessThanOrEqual(260);
    expect(compressed.includedEntries.length).toBeGreaterThan(0);
    expect(compressed.compressedCount + compressed.omittedCount).toBeGreaterThan(0);
    expect(compressed.formattedContext).toContain('@v1');

    // Query-driven compression
    const queryCompressed = compressMemoryContext(dbHandle!, {
      projectId,
      query: 'G2_FILE_SCOPE orchestrator',
      maxTokens: 500,
    });
    expect(queryCompressed.totalTokens).toBeLessThanOrEqual(500);
    expect(queryCompressed.includedEntries.length).toBeGreaterThan(0);

    // Format all 5 AcceptanceCriterion variants
    const allCriteria: AcceptanceCriterion[] = [
      {
        id: 'AC-1',
        type: 'COMMAND',
        description: 'Run unit suite',
        command: { bin: 'vitest', args: ['run'], cwd: '.', env: {}, timeoutMs: 30_000 },
        expectExitCode: 0,
      },
      { id: 'AC-2', type: 'FILE_EXISTS', description: 'Index exists', path: 'src/index.ts' },
      {
        id: 'AC-3',
        type: 'FILE_CONTAINS',
        description: 'Exports class',
        path: 'src/index.ts',
        pattern: 'export class',
        isRegex: false,
      },
      {
        id: 'AC-4',
        type: 'ARTIFACT_SCHEMA',
        description: 'Report schema',
        artifactKind: 'VERIFICATION_REPORT',
        jsonSchemaRef: 'VerificationReport',
      },
      { id: 'AC-5', type: 'REVIEWER_CHECK', description: 'Cross-agent signoff' },
    ];
    for (const ac of allCriteria) {
      expect(formatCriterionLine(ac)).toContain(ac.id);
    }

    // Build complete HandoffPackage with embedded secret in command output (must be scrubbed!)
    const leakedStripe = `sk_live_${'1234567890abcdefghijklmn'}`;
    const handoffRes = createHandoffPackage(dbHandle!, {
      projectId,
      workflowRunId,
      taskId,
      fromAttempt: 1,
      toAttempt: 2,
      fromAgentId: newId('agent'),
      toAgentId: newId('agent'),
      reason: 'QUOTA_FALLBACK',
      baseCommitSha: 'b'.repeat(40),
      goal: 'Fix rounding edge cases in billing module',
      currentState: 'Attempt 1 hit provider quota after drafting unit test',
      completedWork: ['Identified rounding bug in calculateSubtotal'],
      remainingWork: ['Update src/fix-rounding.ts', 'Pass Gate 3 & Gate 4'],
      relatedFiles: ['src/fix-rounding.ts', 'test/fix-rounding.test.ts'],
      architectureDecisions: ['Use integer minor units everywhere'],
      errorsEncountered: [`Provider quota exhausted; log had ${leakedStripe}`],
      testResults: ['1 failing test: negative discount rounding'],
      constraints: ['Zero floating-point division', 'Stay strictly within write globs'],
      acceptanceCriteria: [...allCriteria, 'No regression in checkout suite'],
      completedUpstreamSummaries: [
        {
          taskId: newId('task'),
          key: 'analyze-bug',
          landedPaths: ['docs/analysis.md'],
          verificationLevel: 'INDEPENDENTLY_VERIFIED',
          summary: 'Confirmed root cause in subtotal rounding.',
        },
      ],
    });

    expect(handoffRes.ok).toBe(true);
    if (handoffRes.ok) {
      const pkg = handoffRes.value;
      expect(HandoffPackage.safeParse(pkg).success).toBe(true);
      expect(pkg.secretScanPassed).toBe(true);
      expect(pkg.redactionCount).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(pkg)).not.toContain(leakedStripe);
      expect(pkg.relevantMemories.length).toBeGreaterThan(0);
      expect(pkg.goalSummary).toContain('Completed Work:');
      expect(pkg.goalSummary).toContain('Remaining Work:');
      expect(pkg.goalSummary).toContain('Acceptance Criteria:');

      const fetched = getHandoffPackage(dbHandle!, pkg.id);
      expect(fetched?.id).toBe(pkg.id);
      expect(listHandoffsByTask(dbHandle!, taskId)).toHaveLength(1);
      expect(listHandoffsByRun(dbHandle!, workflowRunId)).toHaveLength(1);

      const hMgr = createHandoffManager({ db: dbHandle! });
      expect(hMgr.getLatestHandoffForTask(taskId)?.id).toBe(pkg.id);
      expect(
        hMgr.listHandoffs({ projectId, workflowRunId, taskId, reason: 'QUOTA_FALLBACK', limit: 5 }),
      ).toHaveLength(1);

      const promptSection = formatHandoffPromptSection(pkg);
      expect(promptSection).toContain('Handoff Context');
      expect(promptSection).toContain('Completed Upstream Tasks');
      expect(promptSection).toContain('Prior Attempt Diagnostics');
      expect(promptSection).toContain('Relevant Project Memories');
      expect(promptSection).not.toContain(leakedStripe);
    }

    // Invalid attempt numbers rejected
    const badAttempt = createHandoffPackage(dbHandle!, {
      projectId,
      workflowRunId,
      taskId,
      fromAttempt: 2,
      toAttempt: 1,
      reason: 'PROCESS_RECOVERY',
      baseCommitSha: 'c'.repeat(40),
      goal: 'Invalid attempt order',
    });
    expect(badAttempt.ok).toBe(false);

    // Standalone wrappers coverage check
    const allProj = queryMemory(dbHandle!, { projectId });
    expect(allProj.length).toBeGreaterThanOrEqual(8);
    const firstId = allProj[0]?.id ?? '';
    expect(getMemoryById(dbHandle!, firstId)?.id).toBe(firstId);
    expect(getMemoryHistory(dbHandle!, projectId, 'PROJECT', 'arch-rule-1')).toHaveLength(1);
    expect(searchMemory(dbHandle!, { projectId, query: 'Invariant' }).ok).toBe(true);
    expect(deleteMemory(dbHandle!, firstId).ok).toBe(true);
  });

  it('covers scoped queries, ALL-mode FTS5 search, tight-budget compression, handoff edge cases, and entry checksum tamper', () => {
    const bus = createEventBus();
    const events: EventRecord[] = [];
    bus.subscribeAll((e) => {
      events.push(e);
    });

    const mgr = createMemoryManager({ db: dbHandle!, eventBus: bus });
    const repos = createRepositories(dbHandle!);

    // Create a second run + second task to test cross-run / cross-task scoping in HandoffManager & queryMemory
    const otherRunId = newId('wfr');
    repos.runs.createRun({
      id: otherRunId,
      projectId,
      goal: 'Other run',
      baseBranch: 'main',
      baseCommitSha: '2'.repeat(40),
      integrationBranch: 'nexaforge/int-2',
    });
    const otherTaskId = newId('task');
    repos.tasks.createTask({
      id: otherTaskId,
      projectId,
      workflowRunId: otherRunId,
      key: 'other-task',
      spec: buildTaskSpec('other-task'),
      createdSeq: 2,
    });

    mgr.upsertMemory({
      projectId,
      scope: 'WORKFLOW_RUN',
      workflowRunId: otherRunId,
      category: 'WORKFLOW_NOTE',
      key: 'other-run-note',
      title: 'Other run isolated note',
      body: 'Applies only to otherRunId',
      summaryCompressed: null,
      tags: ['alpha', 'beta'],
      trust: 'UNTRUSTED_REPO',
    });

    mgr.upsertMemory({
      projectId,
      scope: 'TASK',
      workflowRunId,
      taskId: otherTaskId,
      category: 'VERIFICATION_LESSON',
      key: 'other-task-note',
      title: 'Other task isolated note',
      body: 'Applies only to otherTaskId',
      summaryCompressed: null,
      tags: ['alpha', 'gamma'],
    });

    const sameTaskMem = mgr.upsertMemory({
      projectId,
      scope: 'TASK',
      workflowRunId,
      taskId,
      category: 'BUG_ROOT_CAUSE',
      key: 'active-task-note',
      title: 'Active task root cause',
      body: 'Null summary test body with packages/memory/src/index.ts reference and E_TIMEOUT',
      summaryCompressed: null,
      tags: ['alpha', 'delta'],
    });
    expect(sameTaskMem.ok).toBe(true);

    // Insert a legacy space-separated tags_text row directly to verify parseTagsText fallback
    const rawMemId = newId('mem');
    dbHandle!.withImmediateTransaction((raw) => {
      const info = raw
        .prepare(
          `INSERT INTO memory_entries (
            id, project_id, category, scope, workflow_run_id, task_id, key, version,
            supersedes_version, title, body, summary_compressed, tags_text, source_refs_json,
            trust, token_estimate, content_sha256, created_by_json, created_at, deleted_at
          ) VALUES (?, ?, 'CODEBASE_FACT', 'PROJECT', NULL, NULL, 'legacy-tags', 1, NULL,
            'Legacy space tags', 'Body with legacy whitespace tags', NULL, 'legacy space tags', '[]',
            'CONTROL_PLANE', 12, ?, '{"kind":"SYSTEM","component":"cli"}', ?, NULL)`,
        )
        .run(rawMemId, projectId, 'a'.repeat(64), Date.now());
      raw
        .prepare(
          `INSERT INTO memory_fts(rowid, title, body, summary_compressed, tags_text)
           VALUES (?, 'Legacy space tags', 'Body with legacy whitespace tags', NULL, 'legacy space tags')`,
        )
        .run(Number(info.lastInsertRowid));
    });
    expect(mgr.getMemoryById(rawMemId)?.tags).toEqual(['legacy', 'space', 'tags']);

    // Query with scope, workflowRunId, taskId, trust, tags filter
    expect(
      mgr.queryMemory({
        projectId,
        scope: 'WORKFLOW_RUN',
        workflowRunId: otherRunId,
        trust: 'UNTRUSTED_REPO',
        tags: ['alpha', 'beta'],
      }),
    ).toHaveLength(1);
    expect(
      mgr.queryMemory({
        projectId,
        scope: 'TASK',
        taskId,
        tags: ['non-existent-tag'],
      }),
    ).toHaveLength(0);

    // Search with matchMode: 'ALL', scope, workflowRunId, taskId, latestOnly: false, tag mismatch
    const allMatchSearch = mgr.searchMemory({
      projectId,
      scope: 'TASK',
      workflowRunId,
      taskId,
      query: 'Active root cause',
      matchMode: 'ALL',
      latestOnly: false,
      tags: ['alpha', 'delta'],
      limit: 1,
    });
    expect(allMatchSearch.ok && allMatchSearch.value).toHaveLength(1);

    const tagMissSearch = mgr.searchMemory({
      projectId,
      query: 'Active root cause',
      tags: ['missing-tag'],
    });
    expect(tagMissSearch.ok && tagMissSearch.value).toHaveLength(0);

    // Delete & check getMemoryHistory with includeDeleted: true
    if (sameTaskMem.ok) {
      mgr.deleteMemory(sameTaskMem.value.entry.id, { hard: false });
      expect(
        mgr.getMemoryHistory(projectId, 'TASK', 'active-task-note', { includeDeleted: true }),
      ).toHaveLength(1);
    }

    // Compress small explicit entries list (fits uncompressed) AND ultra-tight maxTokens (triggers tight truncation)
    const explicitEntries = mgr.queryMemory({ projectId, limit: 2 });
    const spacious = mgr.compressMemoryContext({
      entries: explicitEntries,
      maxTokens: 4000,
    });
    expect(spacious.compressedCount).toBe(0);

    // Re-add a long entry and compress with tight 48-token budget
    const big = mgr.upsertMemory({
      projectId,
      category: 'USER_PREFERENCE',
      key: 'tight-pref',
      title: 'Strict TypeScript Preference',
      body: 'Always enforce NodeNext strict ESM imports and zero explicit any across all packages. '.repeat(20),
    });
    expect(big.ok).toBe(true);
    if (big.ok) {
      const tight = mgr.compressMemoryContext({
        entries: [big.value.entry, ...explicitEntries],
        maxTokens: 55,
      });
      expect(tight.totalTokens).toBeLessThanOrEqual(55);
      expect(tight.omittedCount).toBeGreaterThanOrEqual(1);
    }

    // Export cleanly (delete legacy manually-hashed row first) & test preserveLocalTrust + entry contentSha256 tamper + rejectOnSecret import
    mgr.deleteMemory(rawMemId, { purgeRow: true });
    const cleanExp = mgr.exportMemory({ projectId });
    expect(cleanExp.ok).toBe(true);
    if (cleanExp.ok) {
      const localReimport = mgr.importMemory(cleanExp.value.bundle, {
        preserveLocalTrust: true,
      });
      expect(localReimport.ok).toBe(true);

      const tamperedEntries = cleanExp.value.bundle.entries.map((e, idx) =>
        idx === 0 ? { ...e, contentSha256: '0'.repeat(64) } : e,
      );
      const entryTampered = {
        ...cleanExp.value.bundle,
        entries: tamperedEntries,
        bundleSha256: computeBundleSha256(tamperedEntries, projectId),
      };
      const entryShaFail = mgr.importMemory(entryTampered);
      expect(entryShaFail.ok).toBe(false);
      if (!entryShaFail.ok) {
        expect(entryShaFail.error.code).toBe('E_CHECKSUM_MISMATCH');
      }

      const schemaFail = mgr.importMemory({ broken: true } as unknown as string);
      expect(schemaFail.ok).toBe(false);

      const secretJson = JSON.stringify({
        ...entryTampered,
        extra: `sk-proj-${'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6'}`,
      });
      const secretImportRejected = mgr.importMemory(secretJson, { rejectOnSecret: true });
      expect(secretImportRejected.ok).toBe(false);
      if (!secretImportRejected.ok) {
        expect(secretImportRejected.error.code).toBe('E_SECRET_DETECTED');
      }
    }

    // HandoffManager with explicit priorFailureSummary + extra errors/tests + long truncation + minimal clean handoff
    const hMgr = new HandoffManager({ db: dbHandle!, memoryManager: mgr, eventBus: bus });
    const mergedFailHandoff = hMgr.createHandoffPackage({
      projectId,
      workflowRunId,
      taskId,
      fromAttempt: 0,
      toAttempt: 1,
      reason: 'VERIFICATION_REWORK',
      baseCommitSha: 'd'.repeat(40),
      goalSummary: 'X'.repeat(4500),
      priorFailureSummary: {
        errorCode: 'E_TIMEOUT',
        failedGates: ['G3_TEST_EXECUTION'],
        reworkInstructions: 'Optimize slow integration test.',
        failingCommandOutputs: ['Timeout after 30000ms'],
      },
      errorsEncountered: ['Worker killed timed-out child tree'],
      testResults: ['suite timed out'],
      relevantMemories:
        explicitEntries[0] !== undefined
          ? [
              {
                memoryId: explicitEntries[0].id,
                version: explicitEntries[0].version,
                category: explicitEntries[0].category,
                snippet: explicitEntries[0].title,
                trust: explicitEntries[0].trust,
              },
            ]
          : [],
      maxMemorySnippets: 3,
    });
    expect(mergedFailHandoff.ok).toBe(true);
    if (mergedFailHandoff.ok) {
      expect(mergedFailHandoff.value.goalSummary.length).toBeLessThanOrEqual(4000);
      expect(mergedFailHandoff.value.priorFailureSummary?.errorCode).toBe('E_TIMEOUT');
      expect(hMgr.formatPromptSection(mergedFailHandoff.value)).toContain('E_TIMEOUT');
    }

    const minimalHandoff = hMgr.createHandoffPackage({
      projectId,
      workflowRunId,
      taskId,
      fromAttempt: 1,
      toAttempt: 2,
      reason: 'DAG_DOWNSTREAM',
      baseCommitSha: 'e'.repeat(40),
      autoIncludeMemories: false,
    });
    expect(minimalHandoff.ok).toBe(true);
    if (minimalHandoff.ok) {
      expect(minimalHandoff.value.priorFailureSummary).toBeNull();
      expect(minimalHandoff.value.relevantMemories).toHaveLength(0);
      expect(hMgr.formatPromptSection(minimalHandoff.value)).toContain(
        'Continue task from clean base commit.',
      );
    }

    const badCreatedAt = hMgr.createHandoffPackage({
      projectId,
      workflowRunId,
      taskId,
      fromAttempt: 2,
      toAttempt: 3,
      reason: 'PROCESS_RECOVERY',
      baseCommitSha: 'f'.repeat(40),
      createdAt: 'invalid-date',
    });
    expect(badCreatedAt.ok).toBe(false);
    expect(events.some((e) => e.type === 'HANDOFF_CREATED')).toBe(true);
  });
});
