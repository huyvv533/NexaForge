// SPDX-License-Identifier: Apache-2.0
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { EventType } from '@nexaforge/contracts';
import {
  ALL_EVENT_TYPES,
  App,
  STUDIO_VIEWS,
  StudioApiClient,
  StudioApiError,
  analyzeWorkflowDefinitionDag,
  applyThemeToDocument,
  buildVerificationLadderRows,
  computeDagLayout,
  computeIndependentVerificationRate,
  computeSwarmTaskDagLayout,
  filterCommandPaletteActions,
  filterEvents,
  filterTasks,
  formatDurationMs,
  formatTimestampShort,
  formatUsd,
  normalizeApprovalRow,
  normalizeLeaseRow,
  normalizeMemoryResponse,
  normalizeOwnershipLockRow,
  normalizeProjectRow,
  normalizeWorktreeRow,
  parseSseBlock,
  persistRoutingPolicy,
  persistTheme,
  readPersistedRoutingPolicy,
  readPersistedTheme,
  shortDigest,
  toggleStudioTheme,
  type ForgeViewKey,
  type StorageLike,
  type StudioHydratedSnapshot,
  type Task,
  type WorkflowDefinition,
} from '../src/index.js';
import {
  AuthSessionModal,
  CommandPaletteModal,
  GlobalSearchChip,
  ShortcutsHelpModal,
} from '../src/components/ShellModals.js';
import { ErrorBanner } from '../src/components/Primitives.js';
import { BenchmarkView } from '../src/views/QualityViews.js';

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem(k: string): string | null {
      return map.get(k) ?? null;
    },
    setItem(k: string, v: string): void {
      map.set(k, v);
    },
  };
}

const SAMPLE_SHA = 'a'.repeat(64);
const SAMPLE_GIT_SHA = 'b'.repeat(40);
const SAMPLE_PROJ_ID = 'proj_01JTEST0000000000000000001' as const;
const SAMPLE_RUN_ID = 'wfr_01JTEST0000000000000000001' as const;
const SAMPLE_TASK_1 = 'task_01JTEST0000000000000000001' as const;
const SAMPLE_TASK_2 = 'task_01JTEST0000000000000000002' as const;
const SAMPLE_AGENT_ID = 'agent_01JTEST0000000000000000001' as const;
const SAMPLE_ATTEMPT_ID = 'att_01JTEST0000000000000000001' as const;
const SAMPLE_VER_ID = 'ver_01JTEST0000000000000000001' as const;

function buildSampleTask(overrides?: Partial<Task>): Task {
  return {
    id: SAMPLE_TASK_1,
    projectId: SAMPLE_PROJ_ID,
    workflowRunId: SAMPLE_RUN_ID,
    key: 'implement-core',
    spec: {
      title: 'Implement scoped module',
      goal: 'Deliver deterministic change',
      kind: 'CODE_CHANGE',
      priority: 80,
      riskTier: 'MEDIUM',
      category: 'FEATURE_IMPLEMENTATION',
      dependsOn: [],
      key: 'implement-core',
      ownership: { write: ['src/**'], read: ['**'] },
      acceptanceCriteria: [
        {
          id: 'AC-1',
          type: 'COMMAND',
          description: 'Node check passes',
          command: { bin: 'node', args: ['--version'], cwd: '.', env: {}, timeoutMs: 30_000 },
          expectExitCode: 0,
        },
      ],
      verification: {
        commands: [{ bin: 'node', args: ['--version'], cwd: '.', env: {}, timeoutMs: 30_000 }],
        regressionCommands: [],
        allowSameModelReview: false,
      },
      routing: { policy: 'BALANCED', excludedAgentIds: [] },
      permissions: ['fs:read', 'fs:write'],
      retry: { maxAttempts: 3 },
      timeoutMs: 60_000,
      resources: { cpuSlots: 1, memoryMb: 1024 },
      onUpstreamCancel: 'CANCEL',
      onBlocked: 'WAIT',
    },
    specHash: SAMPLE_SHA,
    state: 'COMPLETED',
    version: 4,
    fencingSeq: 1,
    attempt: 1,
    manualRequeueCount: 0,
    priority: 80,
    effectivePriority: 80,
    criticalPathLen: 2,
    assignedAgentId: SAMPLE_AGENT_ID,
    leaseId: null,
    verificationLevel: 'INDEPENDENTLY_VERIFIED',
    blockedReason: null,
    lastError: null,
    retryNotBefore: null,
    cancelRequestedAt: null,
    createdSeq: 1,
    createdAt: '2026-12-05T12:00:00.000Z',
    updatedAt: '2026-12-05T12:01:00.000Z',
    ...overrides,
  };
}

function buildSampleWorkflow(): WorkflowDefinition {
  const t1 = buildSampleTask();
  return {
    id: 'software-development',
    version: '1.0.0',
    title: 'Multi-Agent Software Development Lifecycle',
    description: 'End-to-end verified engineering workflow.',
    parameters: [
      {
        name: 'goal',
        description: 'Engineering goal',
        required: false,
        defaultValue: 'Ship verified feature',
      },
    ],
    nodes: [
      {
        key: 'analyze',
        mode: 'SEQUENTIAL',
        taskTemplate: { ...t1.spec, key: 'analyze', kind: 'ANALYSIS', dependsOn: [] },
      },
      {
        key: 'implement-a',
        mode: 'PARALLEL_BRANCH',
        taskTemplate: { ...t1.spec, key: 'implement-a', dependsOn: ['analyze'] },
      },
      {
        key: 'implement-b',
        mode: 'PARALLEL_BRANCH',
        taskTemplate: { ...t1.spec, key: 'implement-b', dependsOn: ['analyze'] },
      },
      {
        key: 'review-final',
        mode: 'CONDITIONAL',
        taskTemplate: {
          ...t1.spec,
          key: 'review-final',
          kind: 'REVIEW',
          dependsOn: ['implement-a', 'implement-b'],
        },
        when: { on: 'UPSTREAM_COMPLETED' },
      },
    ],
    checksum: SAMPLE_SHA,
  };
}

function buildRichSnapshot(activeView: ForgeViewKey): StudioHydratedSnapshot {
  const task1 = buildSampleTask();
  const task2 = buildSampleTask({
    id: SAMPLE_TASK_2,
    key: 'signoff-gate',
    state: 'AWAITING_APPROVAL',
    verificationLevel: 'TESTS_PASSED',
  });
  const wf = buildSampleWorkflow();

  return {
    activeView,
    theme: 'light',
    overview: {
      projectCount: 1,
      runCount: 1,
      recentRuns: [
        {
          id: SAMPLE_RUN_ID,
          projectId: SAMPLE_PROJ_ID,
          workflowId: 'software-development',
          goal: 'Verify Studio UI',
          status: 'RUNNING',
          isolationTier: 'T1_RESTRICTED_ENV',
          baseBranch: 'main',
          baseCommitSha: SAMPLE_GIT_SHA,
          integrationBranch: 'nexaforge/run-1',
          landedCommitSha: null,
          startedAt: '2026-12-05T12:00:00.000Z',
          endedAt: null,
          taskTotal: 2,
          completedCount: 1,
        },
      ],
      taskCount: 2,
      taskStateCounts: {
        CREATED: 0,
        PLANNED: 0,
        QUEUED: 0,
        ASSIGNED: 0,
        RUNNING: 0,
        BLOCKED: 0,
        RETRYING: 0,
        REVIEWING: 0,
        VERIFYING: 0,
        AWAITING_APPROVAL: 1,
        COMPLETED: 1,
        FAILED: 0,
        CANCELLED: 0,
      },
      verificationCounts: {
        NONE: 0,
        AGENT_REPORTED_SUCCESS: 0,
        PROCESS_EXITED_OK: 0,
        TESTS_PASSED: 1,
        INDEPENDENTLY_VERIFIED: 1,
        HUMAN_APPROVED: 0,
      },
      activeLeasesCount: 1,
      pendingApprovalsCount: 1,
      memoryEntryCount: 1,
      agentCount: 2,
      healthyAgentCount: 2,
      budgetSummary: {
        policy: {
          id: 'bud_01JTEST0000000000000000001',
          projectId: SAMPLE_PROJ_ID,
          scope: 'PROJECT',
          targetId: SAMPLE_PROJ_ID,
          hardCapUsd: 25,
          softWarnRatio: 0.8,
          hardCapTokens: 500_000,
          onHardCap: 'AUTO_PAUSE_CHECKPOINT',
          countEstimatedTowardsCap: true,
          createdAt: '2026-12-05T12:00:00.000Z',
          updatedAt: '2026-12-05T12:00:00.000Z',
        },
        measuredUsd: 0.12,
        estimatedUsd: 0.04,
        userConfiguredUsd: 0.02,
        unknownCostEntryCount: 1,
        totalAccountedUsd: 0.18,
        remainingUsd: 24.82,
        state: 'OK',
      },
      eventChain: {
        head: { seq: 12, hash: SAMPLE_SHA },
        valid: true,
        brokenAtSeq: null,
      },
      views: STUDIO_VIEWS.map((v) => v.key),
    },
    projects: [
      {
        id: SAMPLE_PROJ_ID,
        name: 'NexaForge',
        rootRealpath: 'D:/tu-kiem-tien/NexaForge',
        defaultBranch: 'main',
        isolationTier: 'T1_RESTRICTED_ENV',
        createdAt: '2026-12-05T12:00:00.000Z',
        updatedAt: '2026-12-05T12:00:00.000Z',
      },
    ],
    agents: {
      profiles: [
        {
          profile: {
            id: SAMPLE_AGENT_ID,
            displayName: 'Codex CLI Agent',
            adapterId: 'codex',
            provider: 'openai',
            model: 'o3',
            roles: ['AUTHOR', 'REVIEWER'],
            enabled: true,
            maxConcurrent: 2,
            costModel: {
              inputUsdPerMTok: 2,
              outputUsdPerMTok: 8,
              flatUsdPerTask: null,
              provenance: 'ESTIMATED',
            },
            settings: {},
          },
          capabilities: {
            nonInteractiveExecution: 'SUPPORTED',
            streamingOutput: 'SUPPORTED',
            structuredEvents: 'SUPPORTED',
            cancellation: 'SUPPORTED',
            sessionResume: 'PARTIAL',
            modelSelection: 'SUPPORTED',
            workingDirectory: 'SUPPORTED',
            nativeSandbox: 'PARTIAL',
            nativeWorktree: 'UNSUPPORTED',
            toolPermissionControl: 'SUPPORTED',
            structuredFinalOutput: 'SUPPORTED',
            usageReporting: 'SUPPORTED',
            costReporting: 'PARTIAL',
            artifactCollection: 'SUPPORTED',
            healthCheck: 'SUPPORTED',
            quotaReporting: 'PARTIAL',
          },
          maxRiskTier: 'HIGH',
          allowedPermissions: ['fs:read', 'fs:write', 'proc:exec'],
          quotaState: 'OK',
          cooldownUntil: null,
          cooldownReason: null,
          healthy: true,
          installed: true,
          networkEgress: 'PROVIDER_API',
          telemetry: {
            totalRuns: 6,
            successCount: 6,
            reworkCount: 0,
            failureCount: 0,
            successRate: 1,
            reworkRate: 0,
            medianDurationMs: 1240,
            provenance: 'MEASURED',
            updatedAt: '2026-12-05T12:00:00.000Z',
          },
          createdAt: '2026-12-05T12:00:00.000Z',
          updatedAt: '2026-12-05T12:00:00.000Z',
        },
      ],
      builtinPolicies: {
        BALANCED: {
          quality: 0.3,
          cost: 0.25,
          reliability: 0.2,
          capabilityFit: 0.15,
          latency: 0.05,
          loadHeadroom: 0.05,
        },
      },
    },
    runs: [
      {
        id: SAMPLE_RUN_ID,
        projectId: SAMPLE_PROJ_ID,
        workflowId: 'software-development',
        goal: 'Verify Studio UI',
        status: 'RUNNING',
        isolationTier: 'T1_RESTRICTED_ENV',
        baseBranch: 'main',
        baseCommitSha: SAMPLE_GIT_SHA,
        integrationBranch: 'nexaforge/run-1',
        landedCommitSha: null,
        startedAt: '2026-12-05T12:00:00.000Z',
        endedAt: null,
        taskTotal: 2,
        completedCount: 1,
      },
    ],
    tasks: [task1, task2],
    swarm: {
      run: {
        id: SAMPLE_RUN_ID,
        projectId: SAMPLE_PROJ_ID,
        workflowId: 'software-development',
        goal: 'Verify Studio UI',
        status: 'RUNNING',
        isolationTier: 'T1_RESTRICTED_ENV',
        baseBranch: 'main',
        baseCommitSha: SAMPLE_GIT_SHA,
        integrationBranch: 'nexaforge/run-1',
        landedCommitSha: null,
        startedAt: '2026-12-05T12:00:00.000Z',
        endedAt: null,
      },
      nodes: [task1, task2],
      edges: [
        {
          workflowRunId: SAMPLE_RUN_ID,
          fromTaskId: SAMPLE_TASK_1,
          toTaskId: SAMPLE_TASK_2,
          kind: 'HARD',
        },
      ],
      activeLeases: [
        {
          id: 'lease_01JTEST0000000000000000001',
          taskId: SAMPLE_TASK_2,
          workerId: 'wrk_01JTEST0000000000000000001',
          processId: 4242,
          fencingToken: 1,
          acquiredAt: '2026-12-05T12:00:00.000Z',
          heartbeatAt: '2026-12-05T12:00:05.000Z',
          expiresAt: '2026-12-05T12:00:35.000Z',
          ttlMs: 30_000,
        },
      ],
      ownershipLocks: [
        {
          workflowRunId: SAMPLE_RUN_ID,
          taskId: SAMPLE_TASK_2,
          leaseId: 'lease_01JTEST0000000000000000001',
          mode: 'WRITE',
          glob: 'src/**',
          acquiredAt: '2026-12-05T12:00:00.000Z',
        },
      ],
      routingDecisions: [
        {
          taskId: SAMPLE_TASK_1,
          role: 'AUTHOR',
          policy: 'BALANCED',
          customPolicyId: null,
          chosenAgentId: SAMPLE_AGENT_ID,
          ranked: [
            {
              agentId: SAMPLE_AGENT_ID,
              total: 0.842,
              breakdown: [
                {
                  component: 'quality',
                  raw: 0.9,
                  score: 0.9,
                  weight: 0.3,
                  contribution: 0.27,
                  provenance: 'MEASURED',
                  confidence: 0.9,
                  note: 'Measured benchmark score',
                },
              ],
            },
          ],
          excluded: [],
          inputsDigest: SAMPLE_SHA,
          explanation: 'Selected highest composite score under BALANCED policy.',
          decidedAt: '2026-12-05T12:00:00.000Z',
        },
      ],
    },
    workflows: [wf],
    benchmarks: {
      includeDemo: false,
      leaderboard: [
        {
          agentId: SAMPLE_AGENT_ID,
          category: 'BUG_FIX',
          directiveDomain: 'bug-fixing',
          provenance: 'MEASURED',
          n: 6,
          successRate: 1,
          wilsonLower95: 0.61,
          p50DurationMs: 950,
          medianCostUsd: 0.02,
          medianMeasuredCostUsd: 0.02,
          costProvenance: 'MEASURED',
          compositeQualityScore: 0.95,
          meanTestPassRate: 1,
          scopeComplianceRate: 1,
          meanRetryCount: 0,
          meanErrorCount: 0,
          isDemoData: false,
          lastRunAt: '2026-12-05T12:00:00.000Z',
        },
      ],
      runs: [
        {
          id: 'brun_1',
          caseId: 'bugfix-null-guard',
          category: 'BUG_FIX',
          directiveDomain: 'bug-fixing',
          agentId: SAMPLE_AGENT_ID,
          adapterVersion: '0.4.0',
          model: 'o3',
          startedAt: '2026-12-05T12:00:00.000Z',
          durationMs: 950,
          finalDecision: 'ACCEPT',
          verificationLevel: 'INDEPENDENTLY_VERIFIED',
          gateOutcomes: {
            G1_EXECUTION_PROOF: 'PASS',
            G2_FILE_SCOPE: 'PASS',
            G3_TEST_EXECUTION: 'PASS',
            G4_REGRESSION: 'PASS',
            G5_SECURITY_SCAN: 'PASS',
            G6_INDEPENDENT_REVIEW: 'PASS',
            G7_ACCEPTANCE_CRITERIA: 'PASS',
            G8_FINAL_DECISION: 'PASS',
          },
          usage: {
            inputTokens: 500,
            outputTokens: 200,
            costUsd: 0.02,
            wallMs: 950,
            provenance: 'MEASURED',
            source: 'ADAPTER_REPORTED',
          },
          success: true,
          isDemo: false,
          provenance: 'MEASURED',
        },
      ],
      cases: [
        {
          id: 'bugfix-null-guard',
          category: 'BUG_FIX',
          title: 'Fix null dereference in parser',
          fixtureRepo: 'benchmarks/fixtures/bugfix',
          taskSpec: task1.spec,
          expectedGateOutcomes: {
            G1_EXECUTION_PROOF: 'PASS',
            G2_FILE_SCOPE: 'PASS',
            G3_TEST_EXECUTION: 'PASS',
            G4_REGRESSION: 'PASS',
            G5_SECURITY_SCAN: 'PASS',
            G6_INDEPENDENT_REVIEW: 'PASS',
            G7_ACCEPTANCE_CRITERIA: 'PASS',
            G8_FINAL_DECISION: 'PASS',
          },
          timeoutMs: 60_000,
          checksum: SAMPLE_SHA,
        },
      ],
    },
    verifications: [
      {
        id: SAMPLE_VER_ID,
        taskId: SAMPLE_TASK_1,
        attemptId: SAMPLE_ATTEMPT_ID,
        gates: [
          'G1_EXECUTION_PROOF',
          'G2_FILE_SCOPE',
          'G3_TEST_EXECUTION',
          'G4_REGRESSION',
          'G5_SECURITY_SCAN',
          'G6_INDEPENDENT_REVIEW',
          'G7_ACCEPTANCE_CRITERIA',
          'G8_FINAL_DECISION',
        ].map((g) => ({
          gate: g as
            | 'G1_EXECUTION_PROOF'
            | 'G2_FILE_SCOPE'
            | 'G3_TEST_EXECUTION'
            | 'G4_REGRESSION'
            | 'G5_SECURITY_SCAN'
            | 'G6_INDEPENDENT_REVIEW'
            | 'G7_ACCEPTANCE_CRITERIA'
            | 'G8_FINAL_DECISION',
          outcome: 'PASS' as const,
          startedAt: '2026-12-05T12:00:00.000Z',
          endedAt: '2026-12-05T12:00:01.000Z',
          durationMs: 120,
          summary: `${g} passed cleanly`,
          evidenceRefs: [],
          securityFindings: [],
          metrics: { filesChanged: 2 },
        })),
        finalDecision: 'ACCEPT',
        verificationLevel: 'INDEPENDENTLY_VERIFIED',
        requiredLevel: 'INDEPENDENTLY_VERIFIED',
        reworkInstructions: null,
        reportSha256: SAMPLE_SHA,
        decidedAt: '2026-12-05T12:00:02.000Z',
      },
    ],
    workspaces: {
      workspace: {
        rootDir: 'D:/tu-kiem-tien/NexaForge',
        rootRealpath: 'D:/tu-kiem-tien/NexaForge',
        isGitRepo: true,
        gitRoot: 'D:/tu-kiem-tien/NexaForge',
        currentBranch: 'main',
        headCommitSha: SAMPLE_GIT_SHA,
        isDirty: false,
        dirtyFiles: [],
        nexaforgeInitialized: true,
        nexaforgeDir: 'D:/tu-kiem-tien/NexaForge/.nexaforge',
        isolation: {
          tier: 'T1_RESTRICTED_ENV',
          isSecuritySandbox: false,
          preventiveFilesystemIsolation: false,
          preventiveNetworkIsolation: false,
          warning: 'T1_RESTRICTED_ENV is not an OS security sandbox.',
        },
      },
      isolation: {
        tier: 'T1_RESTRICTED_ENV',
        isSecuritySandbox: false,
        preventiveFilesystemIsolation: false,
        preventiveNetworkIsolation: false,
        warning: 'T1_RESTRICTED_ENV is not an OS security sandbox.',
      },
      worktrees: [
        {
          id: 'wt_01JTEST0000000000000000001',
          projectId: SAMPLE_PROJ_ID,
          workflowRunId: SAMPLE_RUN_ID,
          taskId: SAMPLE_TASK_1,
          attemptId: SAMPLE_ATTEMPT_ID,
          path: 'D:/tu-kiem-tien/NexaForge/.nexaforge/worktrees/wt-1',
          branchName: 'nexaforge/task-1',
          baseBranch: 'main',
          baseCommitSha: SAMPLE_GIT_SHA,
          headCommitSha: SAMPLE_GIT_SHA,
          landedCommitSha: SAMPLE_GIT_SHA,
          isolationTier: 'T1_RESTRICTED_ENV',
          state: 'LANDED',
          createdAt: '2026-12-05T12:00:00.000Z',
          updatedAt: '2026-12-05T12:01:00.000Z',
        },
      ],
      ownershipLocks: [
        {
          workflowRunId: SAMPLE_RUN_ID,
          taskId: SAMPLE_TASK_2,
          leaseId: 'lease_01JTEST0000000000000000001',
          mode: 'WRITE',
          glob: 'src/**',
          acquiredAt: '2026-12-05T12:00:00.000Z',
        },
      ],
    },
    memories: [
      {
        entry: {
          id: 'mem_01JTEST0000000000000000001',
          projectId: SAMPLE_PROJ_ID,
          category: 'ARCHITECTURE_DECISION',
          scope: 'PROJECT',
          workflowRunId: null,
          taskId: null,
          key: 'studio:loopback',
          version: 1,
          supersedesVersion: null,
          title: 'Loopback Only Studio Binding',
          body: 'Studio binds exclusively to 127.0.0.1 with HttpOnly SameSite=Strict cookie.',
          summaryCompressed: null,
          tags: ['security', 'loopback'],
          sourceRefs: [],
          trust: 'CONTROL_PLANE',
          tokenEstimate: 18,
          contentSha256: SAMPLE_SHA,
          createdBy: { kind: 'HUMAN', userLabel: 'operator', channel: 'studio' },
          createdAt: '2026-12-05T12:00:00.000Z',
          deletedAt: null,
        },
        score: 2.45,
        snippet: 'Studio binds exclusively to 127.0.0.1…',
      },
    ],
    handoffs: [
      {
        id: 'hof_01JTEST0000000000000000001',
        projectId: SAMPLE_PROJ_ID,
        workflowRunId: SAMPLE_RUN_ID,
        taskId: SAMPLE_TASK_2,
        fromAttempt: 0,
        toAttempt: 1,
        fromAgentId: SAMPLE_AGENT_ID,
        toAgentId: SAMPLE_AGENT_ID,
        reason: 'DAG_DOWNSTREAM',
        baseCommitSha: SAMPLE_GIT_SHA,
        goalSummary: 'Propagate verified upstream module context',
        completedUpstreamSummaries: [],
        priorFailureSummary: null,
        relevantMemories: [],
        secretScanPassed: true,
        redactionCount: 0,
        packageSha256: SAMPLE_SHA,
        createdAt: '2026-12-05T12:00:30.000Z',
      },
    ],
    skills: [
      {
        id: 'code-analyzer@1.0.0',
        name: 'Code Analyzer',
        version: '1.0.0',
        trustTier: 'BUILTIN',
        enabled: true,
        approvedForExecution: true,
        rootDir: 'D:/tu-kiem-tien/NexaForge/skills/code-analyzer',
        manifest: {
          id: 'code-analyzer@1.0.0',
          name: 'Code Analyzer',
          version: '1.0.0',
          description: 'Deterministic static call-graph analyzer',
          license: 'Apache-2.0',
          trustTier: 'BUILTIN',
          requiredPermissions: ['fs:read', 'net:outbound'],
          preferredCategories: ['CODE_ANALYSIS'],
          entrypointPromptFile: 'PROMPT.md',
          files: [{ path: 'PROMPT.md', sha256: SAMPLE_SHA, bytes: 512 }],
          manifestSha256: SAMPLE_SHA,
        },
        metadata: {
          name: 'Code Analyzer',
          version: '1.0.0',
          description: 'Deterministic static call-graph analyzer',
          author: 'NexaForge',
          license: 'Apache-2.0',
          capabilities: ['CODE_ANALYSIS'],
          supportedAgents: ['codex', 'mock'],
          permissions: ['fs:read', 'net:outbound'],
          dependencies: [],
          entryPoint: 'PROMPT.md',
          integrityChecksum: SAMPLE_SHA,
        },
        installedAt: '2026-12-05T12:00:00.000Z',
        updatedAt: '2026-12-05T12:00:00.000Z',
      },
    ],
    budget: {
      summary: {
        policy: {
          id: 'bud_01JTEST0000000000000000001',
          projectId: SAMPLE_PROJ_ID,
          scope: 'PROJECT',
          targetId: SAMPLE_PROJ_ID,
          hardCapUsd: 25,
          softWarnRatio: 0.8,
          hardCapTokens: 500_000,
          onHardCap: 'AUTO_PAUSE_CHECKPOINT',
          countEstimatedTowardsCap: true,
          createdAt: '2026-12-05T12:00:00.000Z',
          updatedAt: '2026-12-05T12:00:00.000Z',
        },
        measuredUsd: 0.12,
        estimatedUsd: 0.04,
        userConfiguredUsd: 0.02,
        unknownCostEntryCount: 1,
        totalAccountedUsd: 0.18,
        remainingUsd: 24.82,
        state: 'OK',
      },
    },
    ledger: [
      {
        id: 'led_1',
        projectId: SAMPLE_PROJ_ID,
        workflowRunId: SAMPLE_RUN_ID,
        taskId: SAMPLE_TASK_1,
        attemptId: SAMPLE_ATTEMPT_ID,
        agentId: SAMPLE_AGENT_ID,
        inputTokens: 1200,
        outputTokens: 450,
        costUsd: 0.12,
        provenance: 'MEASURED',
        calculationNote: 'Adapter reported exact usage',
        recordedAt: '2026-12-05T12:00:10.000Z',
      },
    ],
    approvals: [
      {
        id: 'appr_01JTEST0000000000000000001',
        projectId: SAMPLE_PROJ_ID,
        workflowRunId: SAMPLE_RUN_ID,
        taskId: SAMPLE_TASK_2,
        kind: 'COMPLETION_SIGNOFF',
        requestedPermissions: ['net:outbound'],
        reason: 'High-risk outbound permission requires operator sign-off',
        verificationId: SAMPLE_VER_ID,
        status: 'PENDING',
        decisionNote: null,
        requestedAt: '2026-12-05T12:00:15.000Z',
        expiresAt: '2026-12-06T12:00:15.000Z',
        decidedAt: null,
      },
    ],
    eventsPayload: {
      events: [
        {
          seq: 1,
          id: 'evt_01JTEST0000000000000000001',
          type: 'RUN_CREATED',
          schemaVersion: 1,
          occurredAt: '2026-12-05T12:00:00.000Z',
          projectId: SAMPLE_PROJ_ID,
          workflowRunId: SAMPLE_RUN_ID,
          taskId: null,
          actor: { kind: 'HUMAN', userLabel: 'operator', channel: 'studio' },
          payload: { goal: 'Verify Studio UI' },
          trust: 'CONTROL_PLANE',
          prevHash: '0'.repeat(64),
          hash: SAMPLE_SHA,
        },
      ],
      head: { seq: 1, hash: SAMPLE_SHA },
      chainValid: true,
      brokenAtSeq: null,
    },
    settings: {
      host: '127.0.0.1',
      port: 7420,
      repoRoot: 'D:/tu-kiem-tien/NexaForge',
      nexaforgeDir: 'D:/tu-kiem-tien/NexaForge/.nexaforge',
      staticDistDir: 'D:/tu-kiem-tien/NexaForge/apps/web/dist',
      allowMock: true,
      isDemoMode: false,
      isolation: {
        tier: 'T1_RESTRICTED_ENV',
        isSecuritySandbox: false,
        preventiveFilesystemIsolation: false,
        preventiveNetworkIsolation: false,
        warning: 'T1_RESTRICTED_ENV is not an OS security sandbox.',
      },
      builtinPolicies: {
        BALANCED: {
          quality: 0.3,
          cost: 0.25,
          reliability: 0.2,
          capabilityFit: 0.15,
          latency: 0.05,
          loadHeadroom: 0.05,
        },
      },
    },
    doctor: {
      ok: true,
      platform: 'win32',
      nodeVersion: 'v24.0.0',
      isolationTier: 'T1_RESTRICTED_ENV',
      checks: [
        {
          id: 'node-runtime',
          label: 'Node.js >= 24 + native node:sqlite',
          status: 'PASS',
          detail: 'Running v24.0.0 on win32',
        },
        {
          id: 'tauri-rust-toolchain',
          label: 'Optional Rust/Cargo Toolchain',
          status: 'OPTIONAL_MISSING',
          detail: 'cargo not installed on host',
        },
      ],
      discoveredAgents: [
        {
          adapterId: 'mock',
          installed: true,
          executablePath: null,
          version: '0.4.0',
          isDemoOrTestOnly: true,
        },
      ],
      checkedAt: '2026-12-05T12:00:00.000Z',
    },
    taskDetail: {
      task: task2,
      attempts: [
        {
          id: SAMPLE_ATTEMPT_ID,
          taskId: SAMPLE_TASK_2,
          attempt: 1,
          idempotencyKey: SAMPLE_SHA,
          agentId: SAMPLE_AGENT_ID,
          sessionId: null,
          worktreeId: null,
          baseCommit: SAMPLE_GIT_SHA,
          checkpointCommit: SAMPLE_GIT_SHA,
          agentPid: 4242,
          agentPidStartedAt: '2026-12-05T12:00:00.000Z',
          exitCode: 0,
          exitSignal: null,
          startedAt: '2026-12-05T12:00:00.000Z',
          endedAt: '2026-12-05T12:00:05.000Z',
          outcome: 'EXITED',
        },
      ],
      routingDecisions: [],
      verifications: [],
      worktrees: [],
      approvals: [],
      events: [],
    },
  };
}

describe('@nexaforge/web — Theme, Normalizers, DAG Layout & SSE Parser', () => {
  it('persists and toggles Light <-> Dark theme and routing policy preferences cleanly', () => {
    const store = createMemoryStorage();
    expect(readPersistedTheme(store)).toBe('light');
    persistTheme('dark', store);
    expect(readPersistedTheme(store)).toBe('dark');

    const attrs = new Map<string, string>();
    const fakeDoc = {
      documentElement: {
        setAttribute(k: string, v: string): void {
          attrs.set(k, v);
        },
        style: { colorScheme: '' },
      },
    } as unknown as Document;

    const toggled1 = toggleStudioTheme('dark', store, fakeDoc);
    expect(toggled1).toBe('light');
    expect(attrs.get('data-theme')).toBe('light');

    const toggled2 = toggleStudioTheme('light', store, fakeDoc);
    expect(toggled2).toBe('dark');
    expect(attrs.get('data-theme')).toBe('dark');
    applyThemeToDocument('light', fakeDoc);
    expect(attrs.get('data-theme')).toBe('light');

    expect(readPersistedRoutingPolicy(store)).toBe('BALANCED');
    persistRoutingPolicy('QUALITY_FIRST', store);
    expect(readPersistedRoutingPolicy(store)).toBe('QUALITY_FIRST');
  });

  it('normalizes snake_case and camelCase SQLite rows, memory responses, and verification ladders without conflation', () => {
    expect(normalizeProjectRow(null)).toBeNull();
    const proj = normalizeProjectRow({
      id: SAMPLE_PROJ_ID,
      name: 'Demo',
      root_realpath: '/repo',
      default_branch: 'main',
      isolation_tier: 'T1_RESTRICTED_ENV',
      created_at: 1700000000000,
      updated_at: '1700000005000',
    });
    expect(proj?.rootRealpath).toBe('/repo');
    expect(toIsoTimestampCheck(proj?.createdAt ?? '')).toBe(true);

    const wt = normalizeWorktreeRow({
      id: 'wt_1',
      project_id: SAMPLE_PROJ_ID,
      workflow_run_id: SAMPLE_RUN_ID,
      task_id: SAMPLE_TASK_1,
      attempt_id: SAMPLE_ATTEMPT_ID,
      path: '/wt',
      branch_name: 'nf/wt',
      base_branch: 'main',
      base_commit_sha: SAMPLE_GIT_SHA,
      head_commit_sha: SAMPLE_GIT_SHA,
      landed_commit_sha: null,
      isolation_tier: 'T1_RESTRICTED_ENV',
      state: 'ACTIVE',
      created_at: 1700000000000,
      updated_at: 1700000000000,
    });
    expect(wt?.branchName).toBe('nf/wt');
    expect(normalizeWorktreeRow({})).toBeNull();

    const lock = normalizeOwnershipLockRow({
      workflow_run_id: SAMPLE_RUN_ID,
      task_id: SAMPLE_TASK_1,
      lease_id: 'lease_1',
      mode: 'WRITE',
      glob: 'apps/web/**',
      acquired_at: 1700000000000,
    });
    expect(lock?.glob).toBe('apps/web/**');
    expect(normalizeOwnershipLockRow({})).toBeNull();

    const lease = normalizeLeaseRow({
      id: 'lease_1',
      task_id: SAMPLE_TASK_1,
      worker_id: 'wrk_1',
      process_id: 99,
      fencing_token: 2,
      acquired_at: 1700000000000,
      heartbeat_at: 1700000001000,
      expires_at: 1700000030000,
      ttl_ms: 30_000,
    });
    expect(lease?.fencingToken).toBe(2);
    expect(normalizeLeaseRow({})).toBeNull();

    const appr = normalizeApprovalRow({
      id: 'appr_1',
      project_id: SAMPLE_PROJ_ID,
      workflow_run_id: SAMPLE_RUN_ID,
      task_id: SAMPLE_TASK_1,
      kind: 'PERMISSION_GRANT',
      requested_permissions_json: '["net:outbound"]',
      reason: 'Outbound check',
      status: 'PENDING',
      requested_at: 1700000000000,
      expires_at: 1700003600000,
      decided_at: null,
    });
    expect(appr?.requestedPermissions).toEqual(['net:outbound']);
    expect(normalizeApprovalRow({})).toBeNull();

    const memNormalized = normalizeMemoryResponse([
      { entry: { id: 'mem_1', title: 'Hit' }, score: 1.5, snippet: 'hit…' },
      { id: 'mem_2', title: 'Direct Entry' },
    ]);
    expect(memNormalized.length).toBe(2);
    expect(memNormalized[0]?.score).toBe(1.5);
    expect(memNormalized[1]?.score).toBeNull();

    // L0-L2 must NEVER be conflated into independent verification rate!
    const verZero = computeIndependentVerificationRate({}, 0);
    expect(verZero.formattedPercent).toBe('0.0%');
    const verHonest = computeIndependentVerificationRate(
      {
        AGENT_REPORTED_SUCCESS: 3,
        PROCESS_EXITED_OK: 2,
        TESTS_PASSED: 3,
        INDEPENDENTLY_VERIFIED: 1,
        HUMAN_APPROVED: 1,
      },
      10,
    );
    expect(verHonest.verifiedCount).toBe(2);
    expect(verHonest.formattedPercent).toBe('20.0%');
    expect(buildVerificationLadderRows({ INDEPENDENTLY_VERIFIED: 4 }).length).toBe(5);
  });

  it('computes DAG layouts, filters tasks/events/commands, parses SSE frames, and formats units', () => {
    const wf = buildSampleWorkflow();
    const analysis = analyzeWorkflowDefinitionDag(wf);
    expect(analysis.layers.length).toBe(3);
    expect(analysis.parallelBranchCount).toBe(1);
    expect(analysis.reviewGateCount).toBe(1);

    const emptyDag = computeDagLayout([], []);
    expect(emptyDag.nodes.length).toBe(0);

    const fourStageDag = computeDagLayout(
      [
        { id: 'n1', key: 'stage-1', title: 'Stage 1', subtitle: 'ANALYSIS', state: 'COMPLETED' },
        { id: 'n2', key: 'stage-2', title: 'Stage 2', subtitle: 'CODE_CHANGE', state: 'COMPLETED' },
        { id: 'n3', key: 'stage-3', title: 'Stage 3', subtitle: 'REVIEW', state: 'COMPLETED' },
        { id: 'n4', key: 'production-deploy-approval', title: 'Deploy Gate', subtitle: 'APPROVAL', state: 'AWAITING_APPROVAL' },
      ],
      [
        { fromId: 'n1', toId: 'n2', kind: 'HARD' },
        { fromId: 'n2', toId: 'n3', kind: 'HARD' },
        { fromId: 'n3', toId: 'n4', kind: 'CONDITIONAL' },
      ],
    );
    expect(fourStageDag.layers.length).toBe(4);
    expect(fourStageDag.width).toBeLessThanOrEqual(1000);

    const taskA = buildSampleTask();
    const taskB = buildSampleTask({ id: SAMPLE_TASK_2, key: 'review', state: 'RUNNING' });
    const swarmDag = computeSwarmTaskDagLayout(
      [taskA, taskB],
      [{ workflowRunId: SAMPLE_RUN_ID, fromTaskId: SAMPLE_TASK_1, toTaskId: SAMPLE_TASK_2, kind: 'HARD' }],
    );
    expect(swarmDag.nodes.length).toBe(2);
    expect(swarmDag.edges.length).toBe(1);
    expect(swarmDag.edges[0]?.pathD.startsWith('M ')).toBe(true);

    expect(filterTasks([taskA, taskB], { state: 'RUNNING' }).length).toBe(1);
    expect(filterTasks([taskA, taskB], { query: 'implement-core' }).length).toBe(1);

    const sampleEvt = buildRichSnapshot('logs').eventsPayload!.events[0]!;
    expect(filterEvents([sampleEvt], { type: 'RUN_CREATED', query: 'studio' }).length).toBe(1);
    expect(filterEvents([sampleEvt], { type: 'RUN_FAILED' }).length).toBe(0);

    const actions = [
      {
        id: '1',
        label: 'Go to Swarm Monitor',
        category: 'Navigation' as const,
        keywords: ['dag', 'leases'],
        onSelect: () => undefined,
      },
    ];
    expect(filterCommandPaletteActions(actions, 'dag').length).toBe(1);
    expect(filterCommandPaletteActions(actions, 'nonexistent').length).toBe(0);

    const commentFrame = parseSseBlock(': heartbeat 12345\n\n');
    expect(commentFrame.event).toBeNull();

    const validFrame = parseSseBlock(
      `id: 7\nevent: RUN_CREATED\ndata: ${JSON.stringify({ ...sampleEvt, seq: 7 })}\n`,
    );
    expect(validFrame.id).toBe(7);
    expect(validFrame.eventType).toBe('RUN_CREATED');
    expect(validFrame.event?.seq).toBe(7);

    expect(formatUsd(null)).toBe('—');
    expect(formatUsd(0)).toBe('$0.0000');
    expect(formatUsd(0.0042)).toBe('$0.0042');
    expect(formatUsd(12.5)).toBe('$12.50');
    expect(formatDurationMs(null)).toBe('—');
    expect(formatDurationMs(450)).toBe('450ms');
    expect(formatDurationMs(2500)).toBe('2.5s');
    expect(formatDurationMs(125_000)).toBe('2m 5s');
    expect(shortDigest(SAMPLE_SHA, 8)).toBe('aaaaaaaa');
    expect(shortDigest(null)).toBe('—');
    expect(formatTimestampShort('2026-12-05T12:00:00.000Z')).toContain('2026-12-05');
    expect(toIsoTimestamp(1700000000000)).toContain('T');
  });
});

function toIsoTimestampCheck(val: string): boolean {
  return val.includes('T') && val.endsWith('Z');
}

function toIsoTimestamp(ms: number): string {
  return new Date(ms).toISOString();
}

describe('@nexaforge/web — Real Loopback StudioApiClient & All 14 Forge Studio Views', () => {
  let server: http.Server | null = null;

  afterEach(async () => {
    if (server) {
      const s = server;
      server = null;
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  });

  it('executes real HTTP requests across all StudioApiClient endpoints and handles auth/SSE cleanly', async () => {
    const snap = buildRichSnapshot('overview');

    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const auth = req.headers.authorization;
      if (url.pathname === '/api/v1/unauthorized') {
        res.statusCode = 401;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: false, error: { code: 'E_AUTH_REQUIRED', message: 'Missing token' } }));
        return;
      }
      if (url.pathname === '/api/v1/auth/session') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true, authenticated: true }));
        return;
      }
      if (!auth?.startsWith('Bearer ')) {
        res.statusCode = 401;
        res.end(JSON.stringify({ ok: false, error: { code: 'E_AUTH_REQUIRED', message: 'Auth required' } }));
        return;
      }

      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      switch (url.pathname) {
        case '/api/v1/health':
          res.end(
            JSON.stringify({
              ok: true,
              status: 'ok',
              host: '127.0.0.1',
              port: 7420,
              startedAt: '2026-12-05T12:00:00.000Z',
              views: [],
              eventChainHead: { seq: 1, hash: SAMPLE_SHA },
            }),
          );
          break;
        case '/api/v1/overview':
          res.end(JSON.stringify({ ok: true, data: snap.overview }));
          break;
        case '/api/v1/projects':
          res.end(JSON.stringify({ ok: true, data: snap.projects }));
          break;
        case '/api/v1/agents':
          res.end(JSON.stringify({ ok: true, data: snap.agents }));
          break;
        case '/api/v1/agents/check':
          res.end(JSON.stringify({ ok: true, data: snap.swarm?.routingDecisions[0] }));
          break;
        case '/api/v1/runs':
          res.end(JSON.stringify({ ok: true, data: snap.runs }));
          break;
        case '/api/v1/tasks':
          res.end(JSON.stringify({ ok: true, data: snap.tasks }));
          break;
        case `/api/v1/tasks/${SAMPLE_TASK_1}`:
          res.end(JSON.stringify({ ok: true, data: snap.taskDetail }));
          break;
        case '/api/v1/swarm':
          res.end(JSON.stringify({ ok: true, data: snap.swarm }));
          break;
        case '/api/v1/workflows':
          res.end(JSON.stringify({ ok: true, data: snap.workflows }));
          break;
        case '/api/v1/workflows/software-development':
          res.end(JSON.stringify({ ok: true, data: snap.workflows?.[0] }));
          break;
        case '/api/v1/benchmarks':
          res.end(JSON.stringify({ ok: true, data: snap.benchmarks }));
          break;
        case '/api/v1/verifications':
          res.end(JSON.stringify({ ok: true, data: snap.verifications }));
          break;
        case '/api/v1/workspaces':
          res.end(JSON.stringify({ ok: true, data: snap.workspaces }));
          break;
        case '/api/v1/memory':
          res.end(JSON.stringify({ ok: true, data: snap.memories }));
          break;
        case '/api/v1/memory/handoffs':
          res.end(JSON.stringify({ ok: true, data: snap.handoffs }));
          break;
        case '/api/v1/skills':
          res.end(JSON.stringify({ ok: true, data: snap.skills }));
          break;
        case '/api/v1/skills/verify':
          res.end(
            JSON.stringify({
              ok: true,
              data: {
                id: 'code-analyzer@1.0.0',
                name: 'Code Analyzer',
                version: '1.0.0',
                trustTier: 'BUILTIN',
                valid: true,
                verifiedFiles: 1,
                bundleSha256: SAMPLE_SHA,
                manifestSha256: SAMPLE_SHA,
                errorCode: null,
                message: 'Verified OK',
              },
            }),
          );
          break;
        case '/api/v1/budget':
        case '/api/v1/budget/policy':
          res.end(JSON.stringify({ ok: true, data: snap.budget }));
          break;
        case '/api/v1/budget/ledger':
          res.end(JSON.stringify({ ok: true, data: snap.ledger }));
          break;
        case '/api/v1/approvals':
          res.end(JSON.stringify({ ok: true, data: snap.approvals }));
          break;
        case '/api/v1/events':
          res.end(JSON.stringify({ ok: true, data: snap.eventsPayload }));
          break;
        case '/api/v1/settings':
          res.end(JSON.stringify({ ok: true, data: snap.settings }));
          break;
        case '/api/v1/doctor':
          res.end(JSON.stringify({ ok: true, data: snap.doctor }));
          break;
        default:
          res.end(JSON.stringify({ ok: true, data: { ok: true } }));
      }
    });

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${String(port)}`;

    const unauthClient = new StudioApiClient({ baseUrl });
    await expect(unauthClient.getOverview()).rejects.toBeInstanceOf(StudioApiError);

    const client = new StudioApiClient({ baseUrl });
    let replacedUrl = '';
    const fakeWin = {
      location: { href: `${baseUrl}/?token=secret_session_token_123456&view=swarm` },
      history: {
        replaceState(_s: unknown, _t: string, u: string): void {
          replacedUrl = u;
        },
      },
    } as unknown as Window;

    const bootstrapped = await client.bootstrapSessionFromWindow(fakeWin);
    expect(bootstrapped).toBe(true);
    expect(replacedUrl).toBe('/?view=swarm');
    expect(client.getBearerToken()).toBe('secret_session_token_123456');

    expect((await client.getHealth()).status).toBe('ok');
    expect((await client.getOverview()).projectCount).toBe(1);
    expect((await client.getProjects()).length).toBe(1);
    expect((await client.getAgents(true)).profiles.length).toBe(1);
    expect((await client.seedDefaultAgents(true)).length).toBe(1);
    await client.toggleAgent(SAMPLE_AGENT_ID, false);
    await client.probeAgents();
    await client.explainTaskRouting(SAMPLE_TASK_1);
    expect((await client.listRuns()).length).toBe(1);
    await client.getRunDetail(SAMPLE_RUN_ID);
    await client.startOrPlanRun({ templateId: 'software-development', mode: 'plan' });
    await client.cancelRun(SAMPLE_RUN_ID);
    await client.resumeRun(SAMPLE_RUN_ID);
    await client.exportRunAudit(SAMPLE_RUN_ID, 'bundle-1');
    expect((await client.listTasks({ state: 'COMPLETED' })).length).toBe(2);
    expect((await client.getTaskDetail(SAMPLE_TASK_1)).task.id).toBe(SAMPLE_TASK_2);
    await client.approveTask(SAMPLE_TASK_2, 'APPROVE', 'Ship it');
    await client.cancelTask(SAMPLE_TASK_2);
    await client.requeueTask(SAMPLE_TASK_2);
    expect((await client.getSwarm(SAMPLE_RUN_ID)).nodes.length).toBe(2);
    expect((await client.listWorkflows()).length).toBe(1);
    expect((await client.getWorkflow('software-development')).id).toBe('software-development');
    expect((await client.getBenchmarks({ includeDemo: true, category: 'BUG_FIX' })).leaderboard.length).toBe(1);
    expect((await client.listVerifications({ runId: SAMPLE_RUN_ID })).length).toBe(1);
    expect((await client.getWorkspaces()).worktrees.length).toBe(1);
    expect((await client.listMemory({ query: 'loopback', category: 'ARCHITECTURE_DECISION' })).length).toBe(1);
    await client.addMemory({
      key: 'k',
      title: 't',
      body: 'b',
      category: 'WORKFLOW_NOTE',
      tags: ['tag1'],
    });
    await client.deleteMemory('mem_1');
    expect((await client.listHandoffs({ runId: SAMPLE_RUN_ID })).length).toBe(1);
    expect((await client.listSkills()).length).toBe(1);
    expect((await client.verifySkill('code-analyzer@1.0.0')).valid).toBe(true);
    await client.updateSkill({ skillId: 'code-analyzer@1.0.0', action: 'enable', enabled: true });
    await client.updateSkill({ skillId: 'code-analyzer@1.0.0', action: 'verify' });
    await client.getBudget({ scope: 'PROJECT' });
    expect((await client.listBudgetLedger(SAMPLE_RUN_ID)).length).toBe(1);
    await client.updateBudgetPolicy({ scope: 'PROJECT', hardCapUsd: 50, softWarnRatio: 0.8 });
    expect((await client.listApprovals({ status: 'PENDING' })).length).toBe(1);
    expect((await client.listEvents({ limit: 50 })).chainValid).toBe(true);
    expect((await client.getSettings()).host).toBe('127.0.0.1');
    expect((await client.getDoctor()).ok).toBe(true);

    // SSE fallback in Node when EventSource is undefined + live custom EventSource check
    const states: string[] = [];
    const closeNoop = client.connectEventStream({
      afterSeq: 0,
      onEvent: () => undefined,
      onStateChange: (s) => states.push(s),
    });
    closeNoop();
    expect(states).toContain('closed');
    expect(ALL_EVENT_TYPES).toEqual(EventType.options);

    const receivedLiveSeqs: number[] = [];
    const prevEventSource = (globalThis as Record<string, unknown>)['EventSource'];
    class FakeEventSource {
      public static readonly CLOSED = 2;
      public readyState = 1;
      public onopen: (() => void) | null = null;
      public onerror: (() => void) | null = null;
      public onmessage: ((e: Event) => void) | null = null;
      private readonly listeners = new Map<string, Set<(e: Event) => void>>();
      public readonly url: string;

      public constructor(url: string) {
        this.url = url;
      }
      public addEventListener(type: string, fn: (e: Event) => void): void {
        const set = this.listeners.get(type) ?? new Set<(e: Event) => void>();
        set.add(fn);
        this.listeners.set(type, set);
      }
      public removeEventListener(type: string, fn: (e: Event) => void): void {
        this.listeners.get(type)?.delete(fn);
      }
      public emitNamed(type: string, data: string): void {
        for (const fn of this.listeners.get(type) ?? []) {
          fn({ data } as unknown as Event);
        }
      }
      public close(): void {
        this.readyState = FakeEventSource.CLOSED;
      }
    }
    let lastInstance: FakeEventSource | null = null;
    (globalThis as Record<string, unknown>)['EventSource'] = class extends FakeEventSource {
      public constructor(url: string) {
        super(url);
        lastInstance = this;
      }
    };
    try {
      const disconnect = client.connectEventStream({
        afterSeq: 0,
        runId: SAMPLE_RUN_ID,
        onEvent: (evt) => receivedLiveSeqs.push(evt.seq),
        onStateChange: (s) => states.push(s),
      });
      lastInstance!.onopen?.();
      lastInstance!.emitNamed(
        'RUN_CREATED',
        JSON.stringify(snap.eventsPayload!.events[0]),
      );
      lastInstance!.onerror?.();
      disconnect();
      expect(receivedLiveSeqs).toEqual([1]);
      expect(states).toContain('connected');
      expect(states).toContain('reconnecting');
    } finally {
      (globalThis as Record<string, unknown>)['EventSource'] = prevEventSource;
    }
  });

  it('renders all 14 mandatory Forge Studio views in Light, Dark, and Empty states plus Modals with zero errors', () => {
    expect(STUDIO_VIEWS.length).toBe(14);

    for (const viewDef of STUDIO_VIEWS) {
      const richSnap = buildRichSnapshot(viewDef.key);
      const lightHtml = renderToStaticMarkup(
        createElement(App, {
          disableAutoBootstrap: true,
          initialSnapshot: { ...richSnap, theme: 'light' },
        }),
      );
      expect(lightHtml).toContain(`data-testid="view-${viewDef.key}"`);
      expect(lightHtml).toContain(viewDef.label);

      const darkEmptyHtml = renderToStaticMarkup(
        createElement(App, {
          disableAutoBootstrap: true,
          initialSnapshot: { activeView: viewDef.key, theme: 'dark', taskDetail: null },
        }),
      );
      expect(darkEmptyHtml).toContain(`data-testid="view-${viewDef.key}"`);
    }

    // Verify Benchmark DEMO disclosure banner when includeDemo=true
    const demoBenchHtml = renderToStaticMarkup(
      createElement(BenchmarkView, {
        benchmarks: buildRichSnapshot('benchmarks').benchmarks!,
        includeDemo: true,
        categoryFilter: 'ALL',
        globalQuery: '',
        onToggleDemo: () => undefined,
        onCategoryChange: () => undefined,
      }),
    );
    expect(demoBenchHtml).toContain('DEMO MODE ACTIVE');

    // Verify Command Palette, Shortcuts Modal, Auth Session Modal, ErrorBanner, GlobalSearchChip
    const paletteHtml = renderToStaticMarkup(
      createElement(CommandPaletteModal, {
        open: true,
        actions: [
          {
            id: 'nav-overview',
            label: 'Go to Overview',
            category: 'Navigation',
            keywords: ['overview'],
            shortcut: 'G O',
            onSelect: () => undefined,
          },
        ],
        onClose: () => undefined,
      }),
    );
    expect(paletteHtml).toContain('Forge Studio Command Palette');

    const shortcutsHtml = renderToStaticMarkup(
      createElement(ShortcutsHelpModal, { open: true, onClose: () => undefined }),
    );
    expect(shortcutsHtml).toContain('Keyboard Shortcuts');

    const authHtml = renderToStaticMarkup(
      createElement(AuthSessionModal, {
        open: true,
        errorMessage: 'Session expired',
        onAuthenticate: async () => undefined,
        onClose: () => undefined,
      }),
    );
    expect(authHtml).toContain('Loopback Session Token Required');

    const errChipHtml = renderToStaticMarkup(
      createElement(
        'div',
        null,
        createElement(ErrorBanner, { message: 'Temporary error', onRetry: () => undefined }),
        createElement(GlobalSearchChip, { query: 'sqlite', onClear: () => undefined }),
      ),
    );
    expect(errChipHtml).toContain('Temporary error');
    expect(errChipHtml).toContain('sqlite');
  });
});
