// SPDX-License-Identifier: Apache-2.0
import path from 'node:path';
import {
  ConcurrencyCaps,
  VERIFICATION_LEVEL_ORDINAL,
  canonicalJson,
  createNexaError,
  err,
  isTerminalState,
  newId,
  nowIso,
  ok,
  sha256Hex,
  type Actor,
  type AgentAdapter,
  type AgentId,
  type ApprovalId,
  type ArtifactRef,
  type CommandSpec,
  type ExecutionHandle,
  type GitCommitSha,
  type HandoffPackage,
  type HandoffReason,
  type IsolationTier,
  type MissionResult,
  type NexaError,
  type OutputChunk,
  type Permission,
  type ProjectId,
  type RepoRelativePath,
  type Result,
  type RoutingPolicyName,
  type Task,
  type TaskId,
  type TaskState,
  type UsageRecord,
  type VerificationLevel,
  type WorkflowRunId,
} from '@nexaforge/contracts';
import {
  ForgeBenchmarkEngine,
  createBenchmarkEngine,
} from '@nexaforge/benchmark';
import {
  ForgeBudgetManager,
  createBudgetManager,
} from '@nexaforge/budget';
import {
  EventStore,
  createRepositories,
  type DatabaseRepositories,
  type NexaDatabase,
  type PersistedTaskRow,
} from '@nexaforge/database';
import { EventBus, createEventBus } from '@nexaforge/event-bus';
import {
  ForgeMemoryManager,
  HandoffManager,
  createHandoffManager,
  createMemoryManager,
  formatHandoffPromptSection,
  type HandoffUpstreamSummaryInput,
} from '@nexaforge/memory';
import {
  AgentProfileRegistry,
  createAgentProfileRegistry,
  type RegisteredAgentEntry,
} from '@nexaforge/registry';
import {
  ForgeRouter,
  createForgeRouter,
  type FallbackTriggerReason,
} from '@nexaforge/router';
import { ProcessSupervisor } from '@nexaforge/sandbox';
import {
  DagEngine,
  LeaseManager,
  TaskStateMachine,
  recoverWorkflowState,
  writeRunCheckpoint,
  type CancelTaskResult,
  type RecoveryReport,
} from '@nexaforge/scheduler';
import { AdapterRegistry } from '@nexaforge/sdk';
import { BASE_ENV_ALLOWLIST_POSIX, BASE_ENV_ALLOWLIST_WIN32, redactSecrets } from '@nexaforge/security';
import {
  SkillRegistry,
  createSkillRegistry,
} from '@nexaforge/skills';
import { createNoopLogger, type Logger } from '@nexaforge/telemetry';
import {
  ForgeVerifier,
  type IndependentReviewerCallback,
} from '@nexaforge/verifier';
import {
  WorkflowCatalog,
  WorkflowCompiler,
  createWorkflowCatalog,
  createWorkflowCompiler,
} from '@nexaforge/workflows';
import {
  cleanupWorktree,
  detectMergeConflicts,
  detectWorkspace,
  provisionWorktree,
} from '@nexaforge/workspace';
import {
  exportAuditBundle,
  verifyAuditBundle,
  type ExportAuditBundleResult,
  type VerifyAuditBundleResult,
} from './audit-bundle.js';
import {
  TaskDecomposer,
  deriveRequiredCapabilities,
  type DecomposeGoalRequest,
  type ValidatedExecutionPlan,
} from './decomposer.js';
import {
  SerializedLandingMutex,
  commitWorktreeChanges,
  ensureIntegrationBranch,
  getBranchCommitSha,
  landWorktreeOntoIntegration,
} from './landing.js';

export interface TaskPromptContext {
  readonly task: Task;
  readonly attempt: number;
  readonly agent: RegisteredAgentEntry;
  readonly worktreePath: string;
  readonly handoff: HandoffPackage | null;
  readonly memoryContext?: string;
  readonly skillPrompt?: string | null;
}

export type TaskPromptBuilder = (ctx: TaskPromptContext) => string;

export interface ForgeOrchestratorOptions {
  readonly db: NexaDatabase;
  readonly repoRoot: string;
  readonly adapterRegistry: AdapterRegistry;
  readonly profileRegistry?: AgentProfileRegistry;
  readonly router?: ForgeRouter;
  readonly verifier?: ForgeVerifier;
  readonly memoryManager?: ForgeMemoryManager;
  readonly handoffManager?: HandoffManager;
  readonly budgetManager?: ForgeBudgetManager;
  readonly skillRegistry?: SkillRegistry;
  readonly builtinSkillsDir?: string;
  readonly approvedSkillPermissions?: readonly Permission[];
  readonly allowUnverifiedSkills?: boolean;
  readonly workflowCatalog?: WorkflowCatalog;
  readonly workflowCompiler?: WorkflowCompiler;
  readonly workflowsDir?: string;
  readonly benchmarkEngine?: ForgeBenchmarkEngine;
  readonly eventBus?: EventBus;
  readonly logger?: Logger;
  readonly supervisor?: ProcessSupervisor;
  readonly allowMock?: boolean;
  readonly isDemoMode?: boolean;
  readonly isolationTier?: IsolationTier;
  readonly concurrencyCaps?: Partial<ConcurrencyCaps>;
  readonly retryBackoffOverrideMs?: number;
  readonly pollIntervalMs?: number;
  readonly promptBuilder?: TaskPromptBuilder;
  readonly independentReviewer?: IndependentReviewerCallback;
  readonly allowedTestBinaries?: readonly string[];
  readonly allowUnlistedTestBinary?: boolean;
}

export interface PlanWorkflowRequest extends DecomposeGoalRequest {
  readonly workflowId?: string | null;
  readonly allowDirtyRepo?: boolean;
  readonly isolationTier?: IsolationTier;
}

export interface PlanWorkflowTemplateRequest {
  readonly templateId: string;
  readonly params?: Readonly<Record<string, string>>;
  readonly goalOverride?: string;
  readonly routingPolicy?: RoutingPolicyName;
  readonly testCommands?: readonly CommandSpec[];
  readonly regressionCommands?: readonly CommandSpec[];
  readonly maxAttempts?: number;
  readonly allowDirtyRepo?: boolean;
  readonly isolationTier?: IsolationTier;
}

export interface PlannedWorkflowResult {
  readonly projectId: ProjectId;
  readonly workflowRunId: WorkflowRunId;
  readonly baseBranch: string;
  readonly baseCommitSha: string;
  readonly integrationBranch: string;
  readonly plan: ValidatedExecutionPlan;
  readonly tasks: readonly PersistedTaskRow[];
}

export interface ExecuteRunOptions {
  readonly promptBuilder?: TaskPromptBuilder;
  readonly concurrencyCaps?: Partial<ConcurrencyCaps>;
  readonly retryBackoffOverrideMs?: number;
  readonly signal?: AbortSignal;
}

export interface RunWorkflowRequest extends PlanWorkflowRequest, ExecuteRunOptions {}

export interface RunWorkflowTemplateRequest
  extends PlanWorkflowTemplateRequest,
    ExecuteRunOptions {}

export interface RequeueTaskRequest {
  readonly taskId: string;
  readonly actor: Extract<Actor, { kind: 'HUMAN' }>;
  readonly continueRun?: boolean;
}

export interface WorkflowExecutionSummary {
  readonly mission: MissionResult;
  readonly tasks: readonly PersistedTaskRow[];
  readonly integrationBranch: string;
}

interface ActiveTaskExecution {
  readonly workflowRunId: string;
  readonly taskId: string;
  readonly adapter: AgentAdapter;
  readonly execHandle: ExecutionHandle | null;
  readonly worktreePath: string;
  readonly branchName: string;
}

interface PendingApprovalWorktree {
  readonly workflowRunId: string;
  readonly taskId: string;
  readonly taskKey: string;
  readonly worktreeId: string;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly baseCommitSha: string;
  readonly headCommitSha: string;
  readonly approvalId: ApprovalId;
}

function defaultBuildTaskPrompt(ctx: TaskPromptContext): string {
  const sections: string[] = [
    `[CONTROL_PLANE_TASK]`,
    `Task Key: ${ctx.task.key} (Attempt ${String(ctx.attempt)})`,
    `Kind: ${ctx.task.spec.kind} | RiskTier: ${ctx.task.spec.riskTier}`,
    `Goal: ${ctx.task.spec.goal}`,
    `Allowed Write Scope: ${ctx.task.spec.ownership.write.join(', ') || '(read-only)'}`,
    `Acceptance Criteria:`,
    ...ctx.task.spec.acceptanceCriteria.map((ac) => `  - ${ac.id} (${ac.type}): ${ac.description}`),
  ];

  if (ctx.skillPrompt) {
    sections.push(`[VERIFIED_SKILL_INSTRUCTIONS]`, ctx.skillPrompt);
  }

  if (ctx.memoryContext && ctx.memoryContext.trim().length > 0) {
    sections.push(`[PROJECT_MEMORY_CONTEXT]`, ctx.memoryContext);
  }

  if (ctx.handoff) {
    sections.push(formatHandoffPromptSection(ctx.handoff));
  }

  return sections.join('\n');
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export class ForgeOrchestrator {
  private readonly db: NexaDatabase;
  private readonly repos: DatabaseRepositories;
  private readonly eventStore: EventStore;
  private readonly eventBus: EventBus;
  private readonly logger: Logger;
  private readonly repoRoot: string;
  private readonly adapterRegistry: AdapterRegistry;
  private readonly profileRegistry: AgentProfileRegistry;
  private readonly router: ForgeRouter;
  private readonly verifier: ForgeVerifier;
  private readonly memoryManager: ForgeMemoryManager;
  private readonly handoffManager: HandoffManager;
  private readonly budgetManager: ForgeBudgetManager;
  private readonly skillRegistry: SkillRegistry;
  private readonly workflowCatalog: WorkflowCatalog;
  private readonly workflowCompiler: WorkflowCompiler;
  private readonly benchmarkEngine: ForgeBenchmarkEngine;
  private readonly supervisor: ProcessSupervisor;
  private readonly stateMachine: TaskStateMachine;
  private readonly dagEngine: DagEngine;
  private readonly leaseManager: LeaseManager;
  private readonly decomposer = new TaskDecomposer();
  private readonly landingMutex = new SerializedLandingMutex();

  private readonly allowMock: boolean;
  private readonly isDemoMode: boolean;
  private readonly defaultIsolationTier: IsolationTier;
  private readonly defaultCaps: ConcurrencyCaps;
  private readonly defaultRetryBackoffOverrideMs: number | undefined;
  private readonly pollIntervalMs: number;
  private readonly defaultPromptBuilder: TaskPromptBuilder;
  private readonly allowedTestBinaries: readonly string[] | undefined;
  private readonly allowUnlistedTestBinary: boolean | undefined;
  private readonly approvedSkillPermissions: readonly Permission[];
  private readonly allowUnverifiedSkills: boolean;

  private readonly activeExecutions = new Map<string, ActiveTaskExecution>();
  private readonly inFlightByTaskId = new Map<string, Promise<void>>();
  private readonly cancellingTaskIds = new Set<string>();
  private readonly pendingApprovalWorktrees = new Map<string, PendingApprovalWorktree>();
  private readonly excludedAgentsByTask = new Map<string, Set<AgentId>>();
  private readonly approvedPermissionsByTask = new Map<string, Set<Permission>>();
  private readonly latestHandoffByTask = new Map<string, HandoffPackage>();
  private readonly cancelledRuns = new Set<string>();
  private readonly budgetPausedRuns = new Set<string>();
  private builtinSkillsSeeded = false;

  public constructor(options: ForgeOrchestratorOptions) {
    this.db = options.db;
    this.repos = createRepositories(options.db);
    this.eventStore = new EventStore(options.db);
    this.eventBus = options.eventBus ?? createEventBus();
    this.logger = options.logger ?? createNoopLogger('core');
    this.repoRoot = path.resolve(options.repoRoot);
    this.adapterRegistry = options.adapterRegistry;
    this.allowMock = options.allowMock ?? false;
    this.isDemoMode = options.isDemoMode ?? false;
    this.defaultIsolationTier = options.isolationTier ?? 'T1_RESTRICTED_ENV';
    this.defaultCaps = ConcurrencyCaps.parse(options.concurrencyCaps ?? {});
    this.defaultRetryBackoffOverrideMs = options.retryBackoffOverrideMs;
    this.pollIntervalMs = options.pollIntervalMs ?? 25;
    this.defaultPromptBuilder = options.promptBuilder ?? defaultBuildTaskPrompt;
    this.allowedTestBinaries = options.allowedTestBinaries;
    this.allowUnlistedTestBinary = options.allowUnlistedTestBinary;
    this.approvedSkillPermissions = options.approvedSkillPermissions ?? [];
    this.allowUnverifiedSkills = options.allowUnverifiedSkills ?? false;

    this.supervisor = options.supervisor ?? new ProcessSupervisor();
    this.profileRegistry =
      options.profileRegistry ?? createAgentProfileRegistry({ db: options.db });
    this.memoryManager =
      options.memoryManager ??
      createMemoryManager({
        db: options.db,
        eventStore: this.eventStore,
        eventBus: this.eventBus,
      });
    this.handoffManager =
      options.handoffManager ??
      createHandoffManager({
        db: options.db,
        memoryManager: this.memoryManager,
        eventStore: this.eventStore,
        eventBus: this.eventBus,
      });
    this.budgetManager =
      options.budgetManager ??
      createBudgetManager({
        db: options.db,
        eventStore: this.eventStore,
        eventBus: this.eventBus,
      });
    this.skillRegistry =
      options.skillRegistry ??
      createSkillRegistry({
        db: options.db,
        ...(options.builtinSkillsDir ? { builtinSkillsDir: options.builtinSkillsDir } : {}),
        eventStore: this.eventStore,
        eventBus: this.eventBus,
        logger: this.logger,
      });
    this.workflowCatalog =
      options.workflowCatalog ??
      createWorkflowCatalog(options.workflowsDir ? { workflowsDir: options.workflowsDir } : {});
    this.workflowCompiler =
      options.workflowCompiler ?? createWorkflowCompiler({ catalog: this.workflowCatalog });
    this.benchmarkEngine =
      options.benchmarkEngine ?? createBenchmarkEngine({ db: options.db });

    this.router =
      options.router ??
      createForgeRouter({
        db: options.db,
        registry: this.profileRegistry,
        benchmarkEngine: this.benchmarkEngine,
        eventStore: this.eventStore,
        eventBus: this.eventBus,
        allowMock: this.allowMock,
        allowDemoBenchmarks: this.isDemoMode,
      });
    this.verifier =
      options.verifier ??
      new ForgeVerifier({
        db: options.db,
        eventStore: this.eventStore,
        eventBus: this.eventBus,
        logger: this.logger,
        supervisor: this.supervisor,
        ...(options.independentReviewer
          ? { independentReviewer: options.independentReviewer }
          : {}),
      });

    this.stateMachine = new TaskStateMachine({
      db: options.db,
      eventStore: this.eventStore,
      eventBus: this.eventBus,
    });
    this.dagEngine = new DagEngine({
      db: options.db,
      stateMachine: this.stateMachine,
      eventStore: this.eventStore,
      eventBus: this.eventBus,
    });
    this.leaseManager = new LeaseManager({
      db: options.db,
      stateMachine: this.stateMachine,
      dagEngine: this.dagEngine,
      eventStore: this.eventStore,
      eventBus: this.eventBus,
    });
  }

  public getEventBus(): EventBus {
    return this.eventBus;
  }

  public getProfileRegistry(): AgentProfileRegistry {
    return this.profileRegistry;
  }

  public getRouter(): ForgeRouter {
    return this.router;
  }

  public getVerifier(): ForgeVerifier {
    return this.verifier;
  }

  public getMemoryManager(): ForgeMemoryManager {
    return this.memoryManager;
  }

  public getHandoffManager(): HandoffManager {
    return this.handoffManager;
  }

  public getBudgetManager(): ForgeBudgetManager {
    return this.budgetManager;
  }

  public getSkillRegistry(): SkillRegistry {
    return this.skillRegistry;
  }

  public getWorkflowCatalog(): WorkflowCatalog {
    return this.workflowCatalog;
  }

  public getWorkflowCompiler(): WorkflowCompiler {
    return this.workflowCompiler;
  }

  public getBenchmarkEngine(): ForgeBenchmarkEngine {
    return this.benchmarkEngine;
  }

  public async planWorkflowTemplate(
    request: PlanWorkflowTemplateRequest,
  ): Promise<Result<PlannedWorkflowResult, NexaError>> {
    const compiledRes = this.workflowCompiler.compileById(request.templateId, {
      ...(request.params ? { parameters: request.params } : {}),
      ...(request.goalOverride ? { goalOverride: request.goalOverride } : {}),
      ...(request.routingPolicy ? { routingPolicy: request.routingPolicy } : {}),
      ...(request.testCommands ? { testCommands: request.testCommands } : {}),
      ...(request.regressionCommands ? { regressionCommands: request.regressionCommands } : {}),
      ...(request.maxAttempts !== undefined ? { maxAttempts: request.maxAttempts } : {}),
    });
    if (!compiledRes.ok) {
      return compiledRes;
    }

    const compiled = compiledRes.value;
    const plannedRes = await this.planWorkflow({
      goal: compiled.goal,
      workflowId: compiled.workflowId,
      explicitTasks: compiled.specs,
      conditionalEdges: compiled.conditionalEdges,
      ...(request.allowDirtyRepo !== undefined ? { allowDirtyRepo: request.allowDirtyRepo } : {}),
      ...(request.isolationTier ? { isolationTier: request.isolationTier } : {}),
    });
    if (!plannedRes.ok) {
      return plannedRes;
    }

    const bp = compiled.budgetPolicy;
    if (bp.hardCapUsd !== null || bp.hardCapTokens !== null) {
      this.budgetManager.configurePolicy({
        projectId: plannedRes.value.projectId,
        scope: 'WORKFLOW_RUN',
        targetId: plannedRes.value.workflowRunId,
        hardCapUsd: bp.hardCapUsd,
        softWarnRatio: bp.softWarnRatio,
        hardCapTokens: bp.hardCapTokens,
        onHardCap: bp.onHardCap,
        countEstimatedTowardsCap: bp.countEstimatedTowardsCap,
      });
    }

    return plannedRes;
  }

  public async runWorkflowTemplate(
    request: RunWorkflowTemplateRequest,
  ): Promise<Result<WorkflowExecutionSummary, NexaError>> {
    const planned = await this.planWorkflowTemplate(request);
    if (!planned.ok) {
      return planned;
    }
    return this.executeWorkflowRun(planned.value.workflowRunId, request);
  }

  public async planWorkflow(
    request: PlanWorkflowRequest,
  ): Promise<Result<PlannedWorkflowResult, NexaError>> {
    const wsRes = await detectWorkspace(this.repoRoot);
    if (!wsRes.ok) {
      return wsRes;
    }
    const ws = wsRes.value;
    if (!ws.isGitRepo || !ws.headCommitSha || !ws.currentBranch) {
      return err(
        createNexaError(
          'E_VALIDATION',
          `Directory '${this.repoRoot}' is not an initialized Git repository with an initial commit`,
        ),
      );
    }
    if (ws.isDirty && !request.allowDirtyRepo) {
      return err(
        createNexaError(
          'E_WORKSPACE_DIRTY',
          `Workspace has uncommitted changes (${ws.dirtyFiles.join(', ')}); commit/stash or pass allowDirtyRepo: true`,
          { details: { dirtyFiles: ws.dirtyFiles } },
        ),
      );
    }

    const planRes = this.decomposer.decompose(request);
    if (!planRes.ok) {
      return planRes;
    }

    const tier: IsolationTier = request.isolationTier ?? this.defaultIsolationTier;
    const projectRecord = this.repos.projects.upsertProject({
      id: newId('proj'),
      name: path.basename(ws.rootRealpath),
      rootRealpath: ws.rootRealpath,
      defaultBranch: ws.currentBranch,
      isolationTier: tier,
    });

    const workflowRunId = newId('wfr');
    const integrationBranch = `nexaforge/integration/${workflowRunId}`;
    const branchInit = await ensureIntegrationBranch({
      repoRoot: ws.rootRealpath,
      integrationBranch,
      baseCommitSha: ws.headCommitSha,
    });
    if (!branchInit.ok) {
      return branchInit;
    }

    this.repos.runs.createRun({
      id: workflowRunId,
      projectId: projectRecord.id,
      workflowId: request.workflowId ?? null,
      goal: planRes.value.goal,
      status: 'RUNNING',
      isolationTier: tier,
      baseBranch: ws.currentBranch,
      baseCommitSha: ws.headCommitSha,
      integrationBranch,
    });

    const runCreatedEvt = this.eventStore.appendEvent({
      type: 'RUN_CREATED',
      projectId: projectRecord.id,
      workflowRunId,
      taskId: null,
      actor: { kind: 'SYSTEM', component: 'scheduler' },
      payload: {
        goal: planRes.value.goal,
        baseBranch: ws.currentBranch,
        baseCommitSha: ws.headCommitSha,
        integrationBranch,
      },
      trust: 'CONTROL_PLANE',
    });
    const goalEvt = this.eventStore.appendEvent({
      type: 'GOAL_ANALYZED',
      projectId: projectRecord.id,
      workflowRunId,
      taskId: null,
      actor: { kind: 'SYSTEM', component: 'scheduler' },
      payload: {
        goal: planRes.value.goal,
        taskCount: planRes.value.specs.length,
        topologicalOrder: planRes.value.topologicalOrder,
      },
      trust: 'CONTROL_PLANE',
    });
    await this.eventBus.publishBatch([runCreatedEvt, goalEvt]);

    const admitRes = await this.dagEngine.admitPlan({
      projectId: projectRecord.id,
      workflowRunId,
      specs: planRes.value.specs,
      ...(request.conditionalEdges ? { conditionalEdges: request.conditionalEdges } : {}),
    });
    if (!admitRes.ok) {
      return admitRes;
    }

    await writeRunCheckpoint({
      db: this.db,
      projectId: projectRecord.id,
      workflowRunId,
      kind: 'RUN_BOUNDARY',
      eventStore: this.eventStore,
      eventBus: this.eventBus,
    });

    return ok({
      projectId: projectRecord.id as ProjectId,
      workflowRunId,
      baseBranch: ws.currentBranch,
      baseCommitSha: ws.headCommitSha,
      integrationBranch,
      plan: planRes.value,
      tasks: admitRes.value.tasks,
    });
  }

  public async runWorkflow(
    request: RunWorkflowRequest,
  ): Promise<Result<WorkflowExecutionSummary, NexaError>> {
    const planned = await this.planWorkflow(request);
    if (!planned.ok) {
      return planned;
    }
    return this.executeWorkflowRun(planned.value.workflowRunId, request);
  }

  public async executeWorkflowRun(
    workflowRunId: string,
    options: ExecuteRunOptions = {},
  ): Promise<Result<WorkflowExecutionSummary, NexaError>> {
    const startedWallMs = Date.now();
    const runRecord = this.repos.runs.getRunById(workflowRunId);
    if (!runRecord) {
      return err(createNexaError('E_NOT_FOUND', `Workflow run '${workflowRunId}' not found`));
    }

    const caps = options.concurrencyCaps
      ? ConcurrencyCaps.parse({ ...this.defaultCaps, ...options.concurrencyCaps })
      : this.defaultCaps;
    const promptBuilder = options.promptBuilder ?? this.defaultPromptBuilder;
    const retryBackoffOverrideMs =
      options.retryBackoffOverrideMs ?? this.defaultRetryBackoffOverrideMs;

    if (options.signal) {
      if (options.signal.aborted) {
        await this.cancelRun(workflowRunId, { kind: 'SYSTEM', component: 'cli' });
      } else {
        options.signal.addEventListener(
          'abort',
          () => {
            void this.cancelRun(workflowRunId, { kind: 'SYSTEM', component: 'cli' });
          },
          { once: true },
        );
      }
    }

    const inFlight = new Map<string, Promise<void>>();
    this.budgetPausedRuns.delete(workflowRunId);

    while (!this.cancelledRuns.has(workflowRunId) && !this.budgetPausedRuns.has(workflowRunId)) {
      await this.leaseManager.promoteDueRetries(workflowRunId, Date.now());

      const allTasks = this.repos.tasks.listTasksByRun(workflowRunId);
      const runningSummaries = allTasks
        .filter((t) => inFlight.has(t.id) && t.assignedAgentId !== null)
        .map((t) => {
          const entry = this.profileRegistry.getProfile(t.assignedAgentId!);
          return {
            taskId: t.id,
            agentId: t.assignedAgentId!,
            provider: entry?.profile.provider ?? 'unknown',
            cpuSlots: t.spec.resources.cpuSlots,
            memoryMb: t.spec.resources.memoryMb,
            writeGlobs: t.spec.ownership.write,
          };
        });

      const dispatchBatch = this.dagEngine
        .computeDispatchPlan(workflowRunId, runningSummaries, caps, Date.now())
        .filter((item) => !inFlight.has(item.taskId));

      for (const item of dispatchBatch) {
        if (this.cancelledRuns.has(workflowRunId) || this.budgetPausedRuns.has(workflowRunId)) {
          break;
        }
        const preBudget = this.budgetManager.evaluatePreDispatchBudget({
          projectId: runRecord.projectId as ProjectId,
          workflowRunId: workflowRunId as WorkflowRunId,
          taskId: item.taskId as TaskId,
          activeConcurrentTasks: inFlight.size,
        });
        if (!preBudget.ok) {
          await this.triggerBudgetAutoPause(
            runRecord.projectId as ProjectId,
            workflowRunId as WorkflowRunId,
            preBudget.error,
          );
          break;
        }
        const taskPromise = this.executeSingleTaskAttempt(
          runRecord.projectId as ProjectId,
          workflowRunId as WorkflowRunId,
          runRecord.integrationBranch,
          runRecord.isolationTier,
          item.taskId as TaskId,
          promptBuilder,
          retryBackoffOverrideMs,
        ).finally(() => {
          inFlight.delete(item.taskId);
          this.inFlightByTaskId.delete(item.taskId);
          this.cancellingTaskIds.delete(item.taskId);
        });
        inFlight.set(item.taskId, taskPromise);
        this.inFlightByTaskId.set(item.taskId, taskPromise);
      }

      if (inFlight.size > 0) {
        await Promise.race(inFlight.values());
        continue;
      }

      // Nothing currently in-flight: check if any RETRYING tasks are waiting on backoff
      const refreshed = this.repos.tasks.listTasksByRun(workflowRunId);
      const retryingTasks = refreshed.filter((t) => t.state === 'RETRYING');
      if (retryingTasks.length > 0) {
        const now = Date.now();
        let nextWakeMs = this.pollIntervalMs;
        for (const rt of retryingTasks) {
          if (rt.retryNotBefore !== null) {
            const diff = Math.max(1, Date.parse(rt.retryNotBefore) - now);
            nextWakeMs = Math.min(nextWakeMs, diff);
          }
        }
        await sleepMs(Math.min(nextWakeMs, 100));
        continue;
      }

      // Check if any QUEUED tasks still exist (e.g. unblocked on last iteration)
      const stillQueued = refreshed.some((t) => t.state === 'QUEUED');
      if (stillQueued && !this.budgetPausedRuns.has(workflowRunId)) {
        continue;
      }

      break;
    }

    if (inFlight.size > 0) {
      await Promise.allSettled(inFlight.values());
    }

    if (this.budgetPausedRuns.has(workflowRunId)) {
      const remainingQueued = this.repos.tasks
        .listTasksByRun(workflowRunId)
        .filter((t) => t.state === 'QUEUED');
      for (const qt of remainingQueued) {
        await this.stateMachine.transition({
          taskId: qt.id,
          from: 'QUEUED',
          to: 'BLOCKED',
          expectedVersion: qt.version,
          reason: 'BUDGET_PAUSED',
          actor: { kind: 'SYSTEM', component: 'budget' },
          error: createNexaError(
            'E_BUDGET_EXCEEDED',
            'Task paused at checkpoint due to hard budget cap',
          ),
        });
      }
    }

    return this.finalizeWorkflowSummary(workflowRunId, startedWallMs);
  }

  private async executeSingleTaskAttempt(
    projectId: ProjectId,
    workflowRunId: WorkflowRunId,
    integrationBranch: string,
    isolationTier: IsolationTier,
    taskId: TaskId,
    promptBuilder: TaskPromptBuilder,
    retryBackoffOverrideMs: number | undefined,
  ): Promise<void> {
    const taskSnapshot = this.repos.tasks.getTaskById(taskId);
    if (!taskSnapshot || taskSnapshot.state !== 'QUEUED') {
      return;
    }

    // Human-only APPROVAL task routes directly QUEUED -> ASSIGNED -> AWAITING_APPROVAL
    if (taskSnapshot.spec.kind === 'APPROVAL') {
      const dummyAgents = this.profileRegistry.listProfiles({ includeMock: this.allowMock });
      const fallbackAgentId = (dummyAgents[0]?.profile.id ?? newId('agent')) as AgentId;
      const workerId = newId('wrk');
      const claimAppr = await this.claimTaskPreservingProfile({
        workflowRunId,
        workerId,
        agentId: fallbackAgentId,
        specificTaskId: taskId,
      });
      if (!claimAppr.ok || !claimAppr.value) {
        return;
      }
      const approvalId = newId('appr');
      const now = Date.now();
      this.db.withImmediateTransaction((raw) => {
        raw
          .prepare(
            `INSERT INTO approvals (
              id, project_id, workflow_run_id, task_id, kind, requested_permissions_json,
              reason, diff_artifact_id, verification_id, status, decided_by_json, decision_note,
              requested_at, expires_at, decided_at
            ) VALUES (?, ?, ?, ?, 'WORKFLOW_GATE', '[]', ?, NULL, NULL, 'PENDING', NULL, NULL, ?, ?, NULL)`,
          )
          .run(approvalId, projectId, workflowRunId, taskId, taskSnapshot.spec.goal, now, now + 72 * 3_600_000);
      });
      await this.stateMachine.transition({
        taskId,
        from: 'ASSIGNED',
        to: 'AWAITING_APPROVAL',
        expectedVersion: claimAppr.value.task.version,
        reason: 'APPROVAL_REQUIRED',
        actor: { kind: 'SYSTEM', component: 'security' },
      });
      return;
    }

    const priorExclusions = [...(this.excludedAgentsByTask.get(taskId) ?? [])];
    const reqCaps = deriveRequiredCapabilities(taskSnapshot.spec);

    const routeRes = this.router.routeTask({
      taskId,
      spec: taskSnapshot.spec,
      requiredCapabilities: reqCaps,
      excludedAgentIds: priorExclusions,
      allowMock: this.allowMock,
      isDemoMode: this.isDemoMode,
      projectId,
      workflowRunId,
      persist: true,
    });

    if (!routeRes.ok || routeRes.value.chosenProfile === null) {
      await this.stateMachine.transition({
        taskId,
        from: 'QUEUED',
        to: 'BLOCKED',
        expectedVersion: taskSnapshot.version,
        reason: 'NO_ELIGIBLE_AGENT',
        actor: { kind: 'SYSTEM', component: 'router' },
        error: routeRes.ok
          ? createNexaError('E_ADAPTER_UNAVAILABLE', `No eligible agent found for task '${taskSnapshot.key}'`, {
              details: { disqualified: routeRes.value.disqualifiedCandidates },
            })
          : routeRes.error,
      });
      return;
    }

    const chosenEntry = routeRes.value.chosenProfile;
    const authorAgentId = chosenEntry.profile.id;
    const workerId = newId('wrk');

    const claimRes = await this.claimTaskPreservingProfile({
      workflowRunId,
      workerId,
      agentId: authorAgentId,
      specificTaskId: taskId,
    });
    if (!claimRes.ok || claimRes.value === null) {
      return;
    }

    const { lease, task: assignedTask } = claimRes.value;

    // Pre-spawn Skill Security Gate (S8): verify SHA-256 checksum, trustTier, and permissions BEFORE spawning adapter!
    let verifiedSkillPrompt: string | null = null;
    if (assignedTask.spec.skillId !== undefined) {
      if (!this.builtinSkillsSeeded && this.skillRegistry.getSkill(assignedTask.spec.skillId) === null) {
        this.builtinSkillsSeeded = true;
        this.skillRegistry.seedBuiltinSkills();
      }
      const taskApprovedPerms = this.approvedPermissionsByTask.get(taskId);
      const combinedApproved: Permission[] = [
        ...new Set<Permission>([
          ...this.approvedSkillPermissions,
          ...(taskApprovedPerms ? [...taskApprovedPerms] : []),
        ]),
      ];

      const skillEval = this.skillRegistry.evaluateSkillExecution({
        skillId: assignedTask.spec.skillId,
        grantedPermissions: assignedTask.spec.permissions,
        approvedPermissions: combinedApproved,
        adapterId: chosenEntry.profile.adapterId,
        allowApprovedUnverified: this.allowUnverifiedSkills,
        requestedWritePaths: assignedTask.spec.ownership.write,
        workspaceRoot: this.repoRoot,
        projectId,
        workflowRunId,
        taskId,
        recordAuditEvents: true,
      });

      if (!skillEval.ok) {
        if (skillEval.error.code === 'E_APPROVAL_REQUIRED') {
          const skillRec = this.skillRegistry.getSkill(assignedTask.spec.skillId);
          const reqPerms = skillRec?.metadata.permissions ?? ['net:outbound'];
          const approvalId = newId('appr');
          const reqNow = Date.now();
          this.db.withImmediateTransaction((raw) => {
            raw
              .prepare(
                `INSERT INTO approvals (
                  id, project_id, workflow_run_id, task_id, kind, requested_permissions_json,
                  reason, diff_artifact_id, verification_id, status, decided_by_json, decision_note,
                  requested_at, expires_at, decided_at
                ) VALUES (?, ?, ?, ?, 'PERMISSION_GRANT', ?, ?, NULL, NULL, 'PENDING', NULL, NULL, ?, ?, NULL)`,
              )
              .run(
                approvalId,
                projectId,
                workflowRunId,
                taskId,
                canonicalJson(reqPerms),
                skillEval.error.message,
                reqNow,
                reqNow + 72 * 3_600_000,
              );
          });
          await this.stateMachine.transition({
            taskId,
            from: 'ASSIGNED',
            to: 'AWAITING_APPROVAL',
            expectedVersion: assignedTask.version,
            reason: 'APPROVAL_REQUIRED',
            actor: { kind: 'SYSTEM', component: 'security' },
          });
          return;
        }

        await this.handleExecutionFailure({
          projectId,
          workflowRunId,
          task: assignedTask,
          fromState: 'ASSIGNED',
          workerId,
          fencingToken: lease.fencingToken,
          failedAgentId: authorAgentId,
          failureError: createNexaError(skillEval.error.code, skillEval.error.message, {
            retriable: false,
            details: skillEval.error.details,
          }),
          worktreePath: null,
          branchName: null,
          baseCommitSha: '0'.repeat(40),
          attemptId: null,
          retryBackoffOverrideMs,
        });
        return;
      }

      verifiedSkillPrompt = skillEval.value.promptContent;
    }

    const adapterRes = this.adapterRegistry.resolve(chosenEntry.profile.adapterId, {
      allowMock: this.allowMock,
    });
    if (!adapterRes.ok) {
      await this.handleExecutionFailure({
        projectId,
        workflowRunId,
        task: assignedTask,
        fromState: 'ASSIGNED',
        workerId,
        fencingToken: lease.fencingToken,
        failedAgentId: authorAgentId,
        failureError: adapterRes.error,
        worktreePath: null,
        branchName: null,
        baseCommitSha: '0'.repeat(40),
        attemptId: null,
        retryBackoffOverrideMs,
      });
      return;
    }
    const adapter = adapterRes.value;

    const intShaRes = await getBranchCommitSha(this.repoRoot, `refs/heads/${integrationBranch}`);
    const baseCommitSha = intShaRes.ok ? intShaRes.value : '0'.repeat(40);

    const wtRes = await provisionWorktree({
      repoRoot: this.repoRoot,
      workflowRunId,
      taskId,
      projectId,
      attempt: assignedTask.attempt,
      fencingToken: lease.fencingToken,
      baseRef: `refs/heads/${integrationBranch}`,
      isolationTier,
    });
    if (!wtRes.ok) {
      await this.handleExecutionFailure({
        projectId,
        workflowRunId,
        task: assignedTask,
        fromState: 'ASSIGNED',
        workerId,
        fencingToken: lease.fencingToken,
        failedAgentId: authorAgentId,
        failureError: wtRes.error,
        worktreePath: null,
        branchName: null,
        baseCommitSha,
        attemptId: null,
        retryBackoffOverrideMs,
      });
      return;
    }
    const provisioned = wtRes.value;

    const startedRes = await this.leaseManager.startExecution({
      taskId,
      workerId,
      fencingToken: lease.fencingToken,
      agentId: authorAgentId,
      baseCommit: provisioned.baseCommitSha,
      worktreeId: provisioned.id,
    });
    if (!startedRes.ok) {
      await cleanupWorktree({
        repoRoot: this.repoRoot,
        worktreePath: provisioned.worktreePath,
        branchName: provisioned.branchName,
        deleteTaskBranch: true,
      });
      return;
    }

    const runningTask = startedRes.value.task;
    const attemptRow = startedRes.value.attempt;
    const attemptStartMs = Date.now();

    // Persist worktrees table row now that attemptRow exists (satisfies FK attempts(id))
    this.repos.worktrees.createWorktreeRecord({
      id: provisioned.id,
      projectId,
      workflowRunId,
      taskId,
      attemptId: attemptRow.id,
      path: provisioned.worktreePath,
      branchName: provisioned.branchName,
      baseBranch: provisioned.baseBranch,
      baseCommitSha: provisioned.baseCommitSha,
      isolationTier,
      state: 'ACTIVE',
    });

    const envAllowlist =
      process.platform === 'win32' ? [...BASE_ENV_ALLOWLIST_WIN32] : [...BASE_ENV_ALLOWLIST_POSIX];

    const sessionRes = await adapter.startSession({
      taskId,
      attemptId: attemptRow.id,
      agent: chosenEntry.profile,
      worktreePath: provisioned.worktreePath,
      grantedPermissions: [...runningTask.spec.permissions],
      envAllowlist,
      timeoutMs: runningTask.spec.timeoutMs,
    });

    if (!sessionRes.ok) {
      if (
        this.cancellingTaskIds.has(taskId) ||
        this.repos.tasks.getTaskById(taskId)?.state === 'CANCELLED'
      ) {
        this.repos.worktrees.updateWorktreeRecord(provisioned.id, { state: 'DISCARDED' });
        await cleanupWorktree({
          repoRoot: this.repoRoot,
          worktreePath: provisioned.worktreePath,
          branchName: provisioned.branchName,
          deleteTaskBranch: true,
        });
        return;
      }
      await this.handleExecutionFailure({
        projectId,
        workflowRunId,
        task: runningTask,
        fromState: 'RUNNING',
        workerId,
        fencingToken: lease.fencingToken,
        failedAgentId: authorAgentId,
        failureError: sessionRes.error,
        worktreePath: provisioned.worktreePath,
        worktreeId: provisioned.id,
        branchName: provisioned.branchName,
        baseCommitSha: provisioned.baseCommitSha,
        attemptId: attemptRow.id,
        retryBackoffOverrideMs,
      });
      return;
    }

    if (
      this.cancellingTaskIds.has(taskId) ||
      this.repos.tasks.getTaskById(taskId)?.state === 'CANCELLED'
    ) {
      this.repos.worktrees.updateWorktreeRecord(provisioned.id, { state: 'DISCARDED' });
      await cleanupWorktree({
        repoRoot: this.repoRoot,
        worktreePath: provisioned.worktreePath,
        branchName: provisioned.branchName,
        deleteTaskBranch: true,
      });
      return;
    }

    let handoff =
      this.latestHandoffByTask.get(taskId) ??
      this.handoffManager.getLatestHandoffForTask(taskId);

    if (handoff === null && runningTask.spec.dependsOn.length > 0) {
      const upstreamSummaries = this.collectCompletedUpstreamSummaries(
        workflowRunId,
        runningTask.spec.dependsOn,
      );
      if (upstreamSummaries.length > 0) {
        const dsHandoff = this.handoffManager.createHandoffPackage({
          projectId,
          workflowRunId,
          taskId,
          fromAttempt: 0,
          toAttempt: Math.max(1, runningTask.attempt),
          fromAgentId: null,
          toAgentId: authorAgentId,
          reason: 'DAG_DOWNSTREAM',
          baseCommitSha: provisioned.baseCommitSha as GitCommitSha,
          goal: runningTask.spec.goal,
          currentState: runningTask.state,
          completedUpstreamSummaries: upstreamSummaries,
          relatedFiles: [...runningTask.spec.ownership.write],
          acceptanceCriteria: runningTask.spec.acceptanceCriteria,
          autoIncludeMemories: true,
        });
        if (dsHandoff.ok) {
          handoff = dsHandoff.value;
          this.latestHandoffByTask.set(taskId, handoff);
        }
      }
    }

    const compressedMem = this.memoryManager.compressMemoryContext({
      projectId,
      query: runningTask.spec.goal,
      maxTokens: 1_200,
    });

    const prompt = promptBuilder({
      task: runningTask,
      attempt: runningTask.attempt,
      agent: chosenEntry,
      worktreePath: provisioned.worktreePath,
      handoff,
      memoryContext: compressedMem.formattedContext,
      skillPrompt: verifiedSkillPrompt,
    });

    this.activeExecutions.set(taskId, {
      workflowRunId,
      taskId,
      adapter,
      execHandle: null,
      worktreePath: provisioned.worktreePath,
      branchName: provisioned.branchName,
    });

    const execRes = await adapter.executeTask(sessionRes.value, {
      prompt,
      handoff,
      outputSchemaPath: null,
    });

    if (!execRes.ok) {
      this.activeExecutions.delete(taskId);
      // Check if cancelled concurrently while in executeTask
      const latestCheck = this.repos.tasks.getTaskById(taskId);
      if (this.cancellingTaskIds.has(taskId) || latestCheck?.state === 'CANCELLED') {
        this.repos.worktrees.updateWorktreeRecord(provisioned.id, { state: 'DISCARDED' });
        await cleanupWorktree({
          repoRoot: this.repoRoot,
          worktreePath: provisioned.worktreePath,
          branchName: provisioned.branchName,
          deleteTaskBranch: true,
        });
        return;
      }

      await this.handleExecutionFailure({
        projectId,
        workflowRunId,
        task: runningTask,
        fromState: 'RUNNING',
        workerId,
        fencingToken: lease.fencingToken,
        failedAgentId: authorAgentId,
        failureError: execRes.error,
        worktreePath: provisioned.worktreePath,
        worktreeId: provisioned.id,
        branchName: provisioned.branchName,
        baseCommitSha: provisioned.baseCommitSha,
        attemptId: attemptRow.id,
        retryBackoffOverrideMs,
      });
      return;
    }

    const execHandle = execRes.value;
    // Guard against cancellation arriving between ASSIGNED->RUNNING and executeTask returning execHandle
    const postSpawnCheck = this.repos.tasks.getTaskById(taskId);
    if (
      this.cancellingTaskIds.has(taskId) ||
      !postSpawnCheck ||
      postSpawnCheck.state === 'CANCELLED'
    ) {
      this.activeExecutions.delete(taskId);
      await adapter.cancelExecution(execHandle, { graceful: true, graceMs: 1_000 });
      this.repos.worktrees.updateWorktreeRecord(provisioned.id, { state: 'DISCARDED' });
      await cleanupWorktree({
        repoRoot: this.repoRoot,
        worktreePath: provisioned.worktreePath,
        branchName: provisioned.branchName,
        deleteTaskBranch: true,
      });
      return;
    }

    this.activeExecutions.set(taskId, {
      workflowRunId,
      taskId,
      adapter,
      execHandle,
      worktreePath: provisioned.worktreePath,
      branchName: provisioned.branchName,
    });

    const outputChunks: OutputChunk[] = [];
    for await (const chunk of adapter.streamOutput(execHandle)) {
      outputChunks.push(chunk);
    }
    this.activeExecutions.delete(taskId);

    // Check if task was cancelled while streaming (S6)
    const afterStreamTask = this.repos.tasks.getTaskById(taskId);
    if (
      this.cancellingTaskIds.has(taskId) ||
      !afterStreamTask ||
      afterStreamTask.state === 'CANCELLED'
    ) {
      this.repos.worktrees.updateWorktreeRecord(provisioned.id, { state: 'DISCARDED' });
      await cleanupWorktree({
        repoRoot: this.repoRoot,
        worktreePath: provisioned.worktreePath,
        branchName: provisioned.branchName,
        deleteTaskBranch: true,
      });
      return;
    }

    const artifactsRes = await adapter.collectArtifacts(execHandle);
    const collectedArtifacts: readonly ArtifactRef[] = artifactsRes.ok ? artifactsRes.value : [];

    const stdoutCombined = outputChunks
      .filter((c) => c.stream === 'stdout')
      .map((c) => c.data)
      .join('\n');

    const usageRes = await adapter.getUsage(execHandle);
    const attemptWallMs = Math.max(1, Date.now() - attemptStartMs);
    const effectiveUsage = this.resolveHonestUsageRecord(
      usageRes,
      chosenEntry,
      prompt,
      stdoutCombined,
      attemptWallMs,
    );
    const budgetRec = this.budgetManager.recordUsage({
      projectId,
      workflowRunId,
      taskId,
      attemptId: attemptRow.id,
      agentId: authorAgentId,
      usage: effectiveUsage,
      retryCount: Math.max(0, afterStreamTask.attempt - 1),
    });
    if (
      (!budgetRec.ok && budgetRec.error.code === 'E_BUDGET_EXCEEDED') ||
      (budgetRec.ok && budgetRec.value.triggeredHardCap !== null)
    ) {
      await this.triggerBudgetAutoPause(
        projectId,
        workflowRunId,
        !budgetRec.ok
          ? budgetRec.error
          : createNexaError(
              'E_BUDGET_EXCEEDED',
              'Hard budget cap reached; auto-paused workflow dispatch at checkpoint',
            ),
      );
    }

    const preCommitTask = this.repos.tasks.getTaskById(taskId);
    if (
      this.cancellingTaskIds.has(taskId) ||
      !preCommitTask ||
      preCommitTask.state === 'CANCELLED'
    ) {
      this.repos.worktrees.updateWorktreeRecord(provisioned.id, { state: 'DISCARDED' });
      await cleanupWorktree({
        repoRoot: this.repoRoot,
        worktreePath: provisioned.worktreePath,
        branchName: provisioned.branchName,
        deleteTaskBranch: true,
      });
      return;
    }

    const agentClaimedSuccess = /pass|fixed|complete|success/i.test(stdoutCombined);

    // Commit changes inside the isolated worktree branch & freeze for G1..G8 inspection
    const commitRes = await commitWorktreeChanges({
      repoRoot: this.repoRoot,
      worktreePath: provisioned.worktreePath,
      taskKey: afterStreamTask.key,
      taskId,
      attempt: afterStreamTask.attempt,
    });
    if (!commitRes.ok) {
      await this.handleExecutionFailure({
        projectId,
        workflowRunId,
        task: afterStreamTask,
        fromState: 'RUNNING',
        workerId,
        fencingToken: lease.fencingToken,
        failedAgentId: authorAgentId,
        failureError: commitRes.error,
        worktreePath: provisioned.worktreePath,
        worktreeId: provisioned.id,
        branchName: provisioned.branchName,
        baseCommitSha: provisioned.baseCommitSha,
        attemptId: attemptRow.id,
        retryBackoffOverrideMs,
      });
      return;
    }

    this.repos.attempts.updateAttemptOutcome(attemptRow.id, {
      outcome: 'EXITED',
      exitCode: 0,
      checkpointCommit: commitRes.value.headCommitSha,
    });
    this.repos.worktrees.updateWorktreeRecord(provisioned.id, {
      state: 'FROZEN',
      headCommitSha: commitRes.value.headCommitSha,
    });

    const refreshedAttempt = this.repos.attempts.getAttemptById(attemptRow.id)!;
    const workerActor: Actor = { kind: 'WORKER', workerId };

    // RUNNING -> REVIEWING (T15)
    const t15 = await this.stateMachine.transition({
      taskId,
      from: 'RUNNING',
      to: 'REVIEWING',
      expectedVersion: afterStreamTask.version,
      reason: 'EXECUTION_FINISHED',
      actor: workerActor,
      fencingToken: lease.fencingToken,
    });
    if (!t15.ok) {
      return;
    }

    // Select an independent reviewer (reviewerAgentId !== authorAgentId)
    const reviewerRoute = this.router.routeTask({
      taskId,
      spec: afterStreamTask.spec,
      role: 'REVIEWER',
      authorAgentId,
      excludedAgentIds: [authorAgentId],
      allowMock: this.allowMock,
      isDemoMode: this.isDemoMode,
      projectId,
      workflowRunId,
      persist: true,
    });

    let reviewerProfile = reviewerRoute.ok ? reviewerRoute.value.chosenProfile : null;
    if (!reviewerProfile) {
      // Fallback structural independent verifier profile if only one adapter was seeded
      const altProfiles = this.profileRegistry
        .listProfiles({ includeMock: this.allowMock })
        .filter((p) => p.profile.id !== authorAgentId);
      reviewerProfile = altProfiles[0] ?? null;
    }

    // REVIEWING -> VERIFYING (T26)
    const t26 = await this.stateMachine.transition({
      taskId,
      from: 'REVIEWING',
      to: 'VERIFYING',
      expectedVersion: t15.value.task.version,
      reason: 'REVIEW_SUBMITTED',
      actor: workerActor,
      fencingToken: lease.fencingToken,
    });
    if (!t26.ok) {
      return;
    }

    const allowEmptyDiff =
      afterStreamTask.spec.kind === 'ANALYSIS' ||
      afterStreamTask.spec.kind === 'REVIEW' ||
      afterStreamTask.spec.kind === 'APPROVAL';

    const taskApprovedForVerify = this.approvedPermissionsByTask.get(taskId);
    const verifyApprovedPerms: Permission[] = [
      ...new Set<Permission>([
        ...this.approvedSkillPermissions,
        ...(taskApprovedForVerify ? [...taskApprovedForVerify] : []),
      ]),
    ];

    const verifyRes = await this.verifier.verifyTask({
      projectId,
      workflowRunId,
      task: t26.value.task,
      attempt: refreshedAttempt,
      repoRoot: this.repoRoot,
      worktreePath: provisioned.worktreePath,
      baseCommitSha: provisioned.baseCommitSha,
      authorAgentId,
      authorProvider: chosenEntry.profile.provider,
      authorModel: chosenEntry.profile.model,
      reviewerAgentId: reviewerProfile?.profile.id ?? null,
      reviewerProvider: reviewerProfile?.profile.provider ?? null,
      reviewerModel: reviewerProfile?.profile.model ?? null,
      agentReportedSuccess: agentClaimedSuccess,
      agentFinalMessage: stdoutCombined.slice(0, 4_000) || null,
      artifacts: collectedArtifacts,
      grantedPermissions: t26.value.task.spec.permissions,
      approvedPermissions: verifyApprovedPerms,
      allowEmptyDiff,
      ...(this.allowedTestBinaries ? { allowedTestBinaries: this.allowedTestBinaries } : {}),
      ...(this.allowUnlistedTestBinary !== undefined
        ? { allowUnlistedTestBinary: this.allowUnlistedTestBinary }
        : {}),
    });

    const elapsedDurationMs = Math.max(1, Date.now() - attemptStartMs);
    const verifyingTask = this.repos.tasks.getTaskById(taskId);
    if (!verifyingTask || verifyingTask.state !== 'VERIFYING') {
      return;
    }

    if (!verifyRes.ok) {
      this.repos.worktrees.updateWorktreeRecord(provisioned.id, { state: 'DISCARDED' });
      await cleanupWorktree({
        repoRoot: this.repoRoot,
        worktreePath: provisioned.worktreePath,
        branchName: provisioned.branchName,
        deleteTaskBranch: true,
      });
      await this.stateMachine.transition({
        taskId,
        from: 'VERIFYING',
        to: 'BLOCKED',
        expectedVersion: verifyingTask.version,
        reason: 'VERIFICATION_ERROR',
        actor: { kind: 'SYSTEM', component: 'verifier' },
        error: verifyRes.error,
      });
      return;
    }

    const vOut = verifyRes.value;
    this.profileRegistry.recordRunOutcome({
      agentId: authorAgentId,
      category: verifyingTask.spec.category,
      outcome:
        vOut.finalDecision === 'ACCEPT'
          ? 'SUCCESS'
          : vOut.finalDecision === 'REWORK'
            ? 'REWORK'
            : 'FAILED',
      durationMs: elapsedDurationMs,
    });

    // Gate 8 == ACCEPT
    if (vOut.finalDecision === 'ACCEPT') {
      await this.landingMutex.runExclusive(workflowRunId, async () => {
        const freshVerifying = this.repos.tasks.getTaskById(taskId);
        if (!freshVerifying || freshVerifying.state !== 'VERIFYING') {
          return;
        }

        // Pre-flight S4 conflict detection BEFORE either T29 or T30!
        if (commitRes.value.headCommitSha !== provisioned.baseCommitSha.toLowerCase()) {
          const conflictCheck = await detectMergeConflicts({
            repoRoot: this.repoRoot,
            targetRef: `refs/heads/${integrationBranch}`,
            sourceRef: commitRes.value.headCommitSha,
          });
          if (!conflictCheck.ok) {
            this.repos.worktrees.updateWorktreeRecord(provisioned.id, { state: 'CONFLICTED' });
            const conflictEvt = this.eventStore.appendEvent({
              type: 'MERGE_CONFLICT_DETECTED',
              projectId,
              workflowRunId,
              taskId,
              actor: { kind: 'SYSTEM', component: 'workspace' },
              payload: {
                worktreeId: provisioned.id,
                integrationBranch,
                details: conflictCheck.error.details,
              },
              trust: 'CONTROL_PLANE',
            });
            await this.eventBus.publish(conflictEvt);

            await cleanupWorktree({
              repoRoot: this.repoRoot,
              worktreePath: provisioned.worktreePath,
              branchName: provisioned.branchName,
              deleteTaskBranch: false,
            });

            await this.stateMachine.transition({
              taskId,
              from: 'VERIFYING',
              to: 'BLOCKED',
              expectedVersion: freshVerifying.version,
              reason: 'MERGE_CONFLICT',
              actor: { kind: 'SYSTEM', component: 'workspace' },
              error: conflictCheck.error,
            });
            return;
          }
        }

        // HIGH / CRITICAL risk or escalated signoff -> T30 AWAITING_APPROVAL
        if (vOut.requiresHumanApproval || vOut.recommendedNextState === 'AWAITING_APPROVAL') {
          const approvalId = newId('appr');
          const reqNow = Date.now();
          this.db.withImmediateTransaction((raw) => {
            raw
              .prepare(
                `INSERT INTO approvals (
                  id, project_id, workflow_run_id, task_id, kind, requested_permissions_json,
                  reason, diff_artifact_id, verification_id, status, decided_by_json, decision_note,
                  requested_at, expires_at, decided_at
                ) VALUES (?, ?, ?, ?, 'COMPLETION_SIGNOFF', '[]', ?, NULL, ?, 'PENDING', NULL, NULL, ?, ?, NULL)`,
              )
              .run(
                approvalId,
                projectId,
                workflowRunId,
                taskId,
                `RiskTier ${freshVerifying.spec.riskTier} requires human sign-off`,
                vOut.report.id,
                reqNow,
                reqNow + 72 * 3_600_000,
              );
          });

          this.pendingApprovalWorktrees.set(taskId, {
            workflowRunId,
            taskId,
            taskKey: freshVerifying.key,
            worktreeId: provisioned.id,
            worktreePath: provisioned.worktreePath,
            branchName: provisioned.branchName,
            baseCommitSha: provisioned.baseCommitSha,
            headCommitSha: commitRes.value.headCommitSha,
            approvalId,
          });

          await this.stateMachine.transition({
            taskId,
            from: 'VERIFYING',
            to: 'AWAITING_APPROVAL',
            expectedVersion: freshVerifying.version,
            reason: 'SIGNOFF_REQUIRED',
            actor: { kind: 'SYSTEM', component: 'verifier' },
            verificationDecision: 'ACCEPT',
            verificationLevel: vOut.verificationLevel,
          });
          return;
        }

        // Land onto integration branch and emit T29 VERIFYING -> COMPLETED
        const landRes = await landWorktreeOntoIntegration({
          repoRoot: this.repoRoot,
          integrationBranch,
          worktreeBaseCommitSha: provisioned.baseCommitSha,
          worktreeHeadCommitSha: commitRes.value.headCommitSha,
          taskKey: freshVerifying.key,
          taskId,
        });

        if (!landRes.ok) {
          this.repos.worktrees.updateWorktreeRecord(provisioned.id, { state: 'CONFLICTED' });
          await cleanupWorktree({
            repoRoot: this.repoRoot,
            worktreePath: provisioned.worktreePath,
            branchName: provisioned.branchName,
            deleteTaskBranch: false,
          });
          await this.stateMachine.transition({
            taskId,
            from: 'VERIFYING',
            to: 'BLOCKED',
            expectedVersion: freshVerifying.version,
            reason: 'MERGE_CONFLICT',
            actor: { kind: 'SYSTEM', component: 'workspace' },
            error: landRes.error,
          });
          return;
        }

        this.repos.worktrees.updateWorktreeRecord(provisioned.id, {
          state: 'LANDED',
          landedCommitSha: landRes.value.landedCommitSha,
        });

        if (landRes.value.landed) {
          const landedEvt = this.eventStore.appendEvent({
            type: 'CHANGES_LANDED',
            projectId,
            workflowRunId,
            taskId,
            actor: { kind: 'SYSTEM', component: 'workspace' },
            payload: {
              worktreeId: provisioned.id,
              integrationBranch,
              landedCommitSha: landRes.value.landedCommitSha,
            },
            trust: 'CONTROL_PLANE',
          });
          await this.eventBus.publish(landedEvt);
        }

        await cleanupWorktree({
          repoRoot: this.repoRoot,
          worktreePath: provisioned.worktreePath,
          branchName: provisioned.branchName,
          deleteTaskBranch: true,
        });

        const t29 = await this.stateMachine.transition({
          taskId,
          from: 'VERIFYING',
          to: 'COMPLETED',
          expectedVersion: freshVerifying.version,
          reason: 'VERIFIED_ACCEPT',
          actor: { kind: 'SYSTEM', component: 'verifier' },
          verificationDecision: 'ACCEPT',
          verificationLevel: vOut.verificationLevel,
        });
        if (t29.ok) {
          this.memoryManager.upsertMemory({
            projectId,
            category:
              freshVerifying.spec.category === 'BUG_FIX' ? 'BUG_ROOT_CAUSE' : 'WORKFLOW_NOTE',
            scope: 'PROJECT',
            workflowRunId,
            taskId,
            key: `verified-task:${freshVerifying.key}`,
            title: `Verified ${freshVerifying.spec.title}`,
            body: `Task '${freshVerifying.key}' passed G1..G8 (${vOut.verificationLevel}) on '${integrationBranch}'.`,
            tags: [freshVerifying.key, freshVerifying.spec.kind.toLowerCase()],
            trust: 'CONTROL_PLANE',
            createdBy: { kind: 'SYSTEM', component: 'verifier' },
          });
          await this.dagEngine.propagateTerminalState(taskId);
        }
      });
      return;
    }

    // Gate 8 != ACCEPT: discard isolated worktree (base & integration branch untouched!)
    this.repos.worktrees.updateWorktreeRecord(provisioned.id, { state: 'DISCARDED' });
    await cleanupWorktree({
      repoRoot: this.repoRoot,
      worktreePath: provisioned.worktreePath,
      branchName: provisioned.branchName,
      deleteTaskBranch: true,
    });

    this.memoryManager.upsertMemory({
      projectId,
      category: 'VERIFICATION_LESSON',
      scope: 'WORKFLOW_RUN',
      workflowRunId,
      taskId,
      key: `gate-lesson:${verifyingTask.key}:att-${String(verifyingTask.attempt)}`,
      title: `Verification lesson for ${verifyingTask.key}`,
      body:
        vOut.report.reworkInstructions ??
        `Gate check returned ${vOut.finalDecision} on attempt ${String(verifyingTask.attempt)}.`,
      tags: [verifyingTask.key, vOut.finalDecision.toLowerCase()],
      trust: 'CONTROL_PLANE',
      createdBy: { kind: 'SYSTEM', component: 'verifier' },
    });

    const canRework =
      vOut.finalDecision === 'REWORK' &&
      !vOut.nonRetriableFailure &&
      verifyingTask.attempt < verifyingTask.spec.retry.maxAttempts;

    if (canRework) {
      const handoffPkg = this.persistHandoffPackage({
        projectId,
        workflowRunId,
        task: verifyingTask,
        fromAgentId: authorAgentId,
        toAgentId: null,
        reason: 'VERIFICATION_REWORK',
        baseCommitSha: provisioned.baseCommitSha,
        errorCode: vOut.failureErrorCode,
        failedGates: vOut.report.gates.filter((g) => g.outcome === 'FAIL').map((g) => g.gate),
        reworkInstructions:
          vOut.report.reworkInstructions ?? 'Fix failing verification gates before re-submitting.',
      });
      this.latestHandoffByTask.set(taskId, handoffPkg);

      await this.stateMachine.transition({
        taskId,
        from: 'VERIFYING',
        to: 'RETRYING',
        expectedVersion: verifyingTask.version,
        reason: 'VERIFIED_REWORK',
        actor: { kind: 'SYSTEM', component: 'verifier' },
        error: createNexaError(
          vOut.failureErrorCode ?? 'E_VALIDATION',
          vOut.report.reworkInstructions ?? 'Verification requested rework',
          { retriable: true },
        ),
        ...(retryBackoffOverrideMs !== undefined ? { retryBackoffOverrideMs } : {}),
      });
      return;
    }

    // Non-retriable breach (e.g. S2 Gate 2 scope violation, Gate 5 secret leak) or attempts exhausted -> FAILED (T32)
    const rejectReason =
      vOut.finalDecision === 'REWORK' ? 'ATTEMPTS_EXHAUSTED' : 'VERIFIED_REJECT';
    const t32 = await this.stateMachine.transition({
      taskId,
      from: 'VERIFYING',
      to: 'FAILED',
      expectedVersion: verifyingTask.version,
      reason: rejectReason,
      actor: { kind: 'SYSTEM', component: 'verifier' },
      error: createNexaError(
        vOut.failureErrorCode ?? 'E_VALIDATION',
        `Verification failed (${vOut.finalDecision}): ${vOut.report.reworkInstructions ?? 'Gate check rejected output'}`,
        { retriable: false },
      ),
    });
    if (t32.ok) {
      await this.dagEngine.propagateTerminalState(taskId);
    }
  }

  private async claimTaskPreservingProfile(params: {
    readonly workflowRunId: WorkflowRunId;
    readonly workerId: string;
    readonly agentId: AgentId;
    readonly specificTaskId: TaskId;
  }): ReturnType<LeaseManager['claimNextReadyTask']> {
    interface SavedAgentRow {
      readonly id: string;
      readonly display_name: string;
      readonly adapter_id: string;
      readonly provider: string;
      readonly model: string | null;
      readonly roles_json: string;
      readonly enabled: number;
      readonly max_concurrent: number;
      readonly cost_model_json: string;
      readonly settings_json: string;
      readonly cooldown_until: number | null;
      readonly created_at: number;
      readonly updated_at: number;
    }

    const saved = this.db.db
      .prepare(
        `SELECT id, display_name, adapter_id, provider, model, roles_json, enabled,
                max_concurrent, cost_model_json, settings_json, cooldown_until, created_at, updated_at
           FROM agent_profiles WHERE id = ?`,
      )
      .get(params.agentId) as unknown as SavedAgentRow | undefined;

    const claimed = await this.leaseManager.claimNextReadyTask(params);

    if (saved) {
      this.db.withImmediateTransaction((raw) => {
        raw
          .prepare(
            `UPDATE agent_profiles
                SET display_name = ?,
                    adapter_id = ?,
                    provider = ?,
                    model = ?,
                    roles_json = ?,
                    enabled = ?,
                    max_concurrent = ?,
                    cost_model_json = ?,
                    settings_json = ?,
                    cooldown_until = ?,
                    created_at = ?,
                    updated_at = ?
              WHERE id = ?`,
          )
          .run(
            saved.display_name,
            saved.adapter_id,
            saved.provider,
            saved.model,
            saved.roles_json,
            saved.enabled,
            saved.max_concurrent,
            saved.cost_model_json,
            saved.settings_json,
            saved.cooldown_until,
            saved.created_at,
            saved.updated_at,
            saved.id,
          );
      });
    } else {
      this.db.withImmediateTransaction((raw) => {
        raw
          .prepare(`UPDATE agent_profiles SET enabled = 0 WHERE id = ?`)
          .run(params.agentId);
      });
    }

    return claimed;
  }

  private async handleExecutionFailure(params: {
    readonly projectId: ProjectId;
    readonly workflowRunId: WorkflowRunId;
    readonly task: PersistedTaskRow;
    readonly fromState: 'ASSIGNED' | 'RUNNING';
    readonly workerId: string;
    readonly fencingToken: number;
    readonly failedAgentId: AgentId;
    readonly failureError: NexaError;
    readonly worktreePath: string | null;
    readonly worktreeId?: string;
    readonly branchName: string | null;
    readonly baseCommitSha: string;
    readonly attemptId: string | null;
    readonly retryBackoffOverrideMs: number | undefined;
  }): Promise<void> {
    if (params.attemptId !== null) {
      this.repos.attempts.updateAttemptOutcome(params.attemptId, {
        outcome: params.failureError.code === 'E_TIMEOUT' ? 'TIMED_OUT' : 'CRASHED',
        exitCode:
          typeof params.failureError.details['exitCode'] === 'number'
            ? params.failureError.details['exitCode']
            : 1,
      });
    }

    if (params.worktreeId !== undefined) {
      this.repos.worktrees.updateWorktreeRecord(params.worktreeId, { state: 'DISCARDED' });
    }
    if (params.worktreePath !== null) {
      await cleanupWorktree({
        repoRoot: this.repoRoot,
        worktreePath: params.worktreePath,
        ...(params.branchName ? { branchName: params.branchName } : {}),
        deleteTaskBranch: true,
      });
    }

    if (params.fromState === 'RUNNING' && params.attemptId !== null) {
      const crashEvt = this.eventStore.appendEvent({
        type: 'AGENT_CRASHED',
        projectId: params.projectId,
        workflowRunId: params.workflowRunId,
        taskId: params.task.id,
        actor: { kind: 'SYSTEM', component: 'scheduler' },
        payload: {
          attemptId: params.attemptId,
          exitCode:
            typeof params.failureError.details['exitCode'] === 'number'
              ? params.failureError.details['exitCode']
              : 1,
          signal: null,
          stderrTailRef: null,
          code: params.failureError.code,
        },
        trust: 'CONTROL_PLANE',
      });
      await this.eventBus.publish(crashEvt);
    }

    const canRetry =
      params.failureError.retriable &&
      params.task.attempt < params.task.spec.retry.maxAttempts;

    const triggerReason: FallbackTriggerReason | null =
      params.failureError.code === 'E_QUOTA_EXHAUSTED'
        ? 'E_QUOTA_EXHAUSTED'
        : params.failureError.code === 'E_ADAPTER_UNAVAILABLE'
          ? 'E_ADAPTER_UNAVAILABLE'
          : params.failureError.code === 'E_TIMEOUT'
            ? 'E_TIMEOUT'
            : params.failureError.code === 'E_PROCESS_CRASHED'
              ? 'E_PROCESS_CRASHED'
              : null;

    let fallbackAgentId: AgentId | null = null;
    const retryAfterMs =
      typeof params.failureError.details['retryAfterMs'] === 'number'
        ? params.failureError.details['retryAfterMs']
        : null;

    if (triggerReason !== null) {
      const existingExcluded = [...(this.excludedAgentsByTask.get(params.task.id) ?? [])];
      const fbRes = this.router.selectFallbackAgent({
        taskId: params.task.id,
        spec: params.task.spec,
        failedAgentId: params.failedAgentId,
        reason: triggerReason,
        retryAfterMs,
        priorFailedAgentIds: existingExcluded,
        requiredCapabilities: deriveRequiredCapabilities(params.task.spec),
        allowMock: this.allowMock,
        isDemoMode: this.isDemoMode,
        projectId: params.projectId,
        workflowRunId: params.workflowRunId,
        persist: true,
      });

      if (fbRes.ok) {
        fallbackAgentId = fbRes.value.routing.chosenProfile?.profile.id ?? null;
        // Permanently exclude on quota exhaustion (never bypass provider limits),
        // or when an alternative healthy fallback agent is available. For transient
        // crashes/timeouts with no other eligible agent, allow retrying the healthy agent.
        if (triggerReason === 'E_QUOTA_EXHAUSTED' || fallbackAgentId !== null) {
          const set = this.excludedAgentsByTask.get(params.task.id) ?? new Set<AgentId>();
          for (const ex of fbRes.value.excludedAgentIds) {
            set.add(ex);
          }
          this.excludedAgentsByTask.set(params.task.id, set);
        }
      }

      const handoffReason: HandoffReason =
        triggerReason === 'E_QUOTA_EXHAUSTED' ? 'QUOTA_FALLBACK' : 'PROCESS_RECOVERY';
      const handoff = this.persistHandoffPackage({
        projectId: params.projectId,
        workflowRunId: params.workflowRunId,
        task: params.task,
        fromAgentId: params.failedAgentId,
        toAgentId: fallbackAgentId,
        reason: handoffReason,
        baseCommitSha: params.baseCommitSha,
        errorCode: params.failureError.code,
        failedGates: [],
        reworkInstructions: params.failureError.message,
      });
      this.latestHandoffByTask.set(params.task.id, handoff);

      if (triggerReason === 'E_QUOTA_EXHAUSTED') {
        const fbEvt = this.eventStore.appendEvent({
          type: 'ROUTER_FALLBACK',
          projectId: params.projectId,
          workflowRunId: params.workflowRunId,
          taskId: params.task.id,
          actor: { kind: 'SYSTEM', component: 'router' },
          payload: {
            fromAgentId: params.failedAgentId,
            toAgentId: fallbackAgentId,
            causeCode: 'E_QUOTA_EXHAUSTED',
            handoffId: handoff.id,
            retryAfterMs,
          },
          trust: 'CONTROL_PLANE',
        });
        await this.eventBus.publish(fbEvt);
      }
    }

    const freshTask = this.repos.tasks.getTaskById(params.task.id);
    if (!freshTask || freshTask.state !== params.fromState) {
      return;
    }

    if (canRetry) {
      // If quota exhausted and zero fallback agents exist, block cleanly until cooldown clears
      if (params.failureError.code === 'E_QUOTA_EXHAUSTED' && fallbackAgentId === null) {
        await this.stateMachine.transition({
          taskId: freshTask.id,
          from: params.fromState,
          to: params.fromState === 'RUNNING' ? 'BLOCKED' : 'RETRYING',
          expectedVersion: freshTask.version,
          reason:
            params.fromState === 'RUNNING' ? 'ADAPTER_UNAVAILABLE' : 'SESSION_START_FAILED',
          actor: { kind: 'SYSTEM', component: 'scheduler' },
          error: params.failureError,
          ...(params.retryBackoffOverrideMs !== undefined
            ? { retryBackoffOverrideMs: params.retryBackoffOverrideMs }
            : {}),
        });
        return;
      }

      const retryReason =
        params.fromState === 'ASSIGNED'
          ? 'SESSION_START_FAILED'
          : params.failureError.code === 'E_QUOTA_EXHAUSTED'
            ? 'QUOTA_FALLBACK'
            : params.failureError.code === 'E_TIMEOUT'
              ? 'TIMEOUT'
              : 'PROCESS_CRASHED';

      await this.stateMachine.transition({
        taskId: freshTask.id,
        from: params.fromState,
        to: 'RETRYING',
        expectedVersion: freshTask.version,
        reason: retryReason,
        actor: { kind: 'SYSTEM', component: 'scheduler' },
        error: params.failureError,
        ...(params.retryBackoffOverrideMs !== undefined
          ? { retryBackoffOverrideMs: params.retryBackoffOverrideMs }
          : {}),
      });
      return;
    }

    const failReason = !params.failureError.retriable
      ? params.fromState === 'ASSIGNED'
        ? 'PREFLIGHT_DENIED'
        : 'NON_RETRIABLE_ERROR'
      : 'ATTEMPTS_EXHAUSTED';

    const failTrans = await this.stateMachine.transition({
      taskId: freshTask.id,
      from: params.fromState,
      to: 'FAILED',
      expectedVersion: freshTask.version,
      reason: failReason,
      actor: { kind: 'SYSTEM', component: 'scheduler' },
      error: params.failureError,
    });
    if (failTrans.ok) {
      await this.dagEngine.propagateTerminalState(freshTask.id);
    }
  }

  private resolveHonestUsageRecord(
    usageRes: Result<UsageRecord, NexaError>,
    chosenEntry: RegisteredAgentEntry,
    prompt: string,
    stdoutCombined: string,
    wallMs: number,
  ): UsageRecord {
    if (
      usageRes.ok &&
      usageRes.value.costUsd !== null &&
      usageRes.value.source === 'ADAPTER_REPORTED'
    ) {
      return usageRes.value;
    }
    const repIn = usageRes.ok ? usageRes.value.inputTokens : null;
    const repOut = usageRes.ok ? usageRes.value.outputTokens : null;
    const cm = chosenEntry.profile.costModel;
    if (cm.flatUsdPerTask !== null) {
      return {
        inputTokens: repIn,
        outputTokens: repOut,
        costUsd: cm.flatUsdPerTask,
        wallMs,
        provenance: 'USER_CONFIGURED',
        source: 'USER_CONFIGURED_FLAT',
      };
    }
    if (cm.inputUsdPerMTok !== null || cm.outputUsdPerMTok !== null) {
      const estIn = repIn ?? Math.max(1, Math.ceil(prompt.length / 4));
      const estOut = repOut ?? Math.ceil(stdoutCombined.length / 4);
      const inRate = cm.inputUsdPerMTok ?? 0;
      const outRate = cm.outputUsdPerMTok ?? 0;
      const estUsd = (estIn * inRate + estOut * outRate) / 1_000_000;
      return {
        inputTokens: estIn,
        outputTokens: estOut,
        costUsd: Number(estUsd.toFixed(8)),
        wallMs,
        provenance:
          repIn !== null && repOut !== null && cm.provenance === 'USER_CONFIGURED'
            ? 'USER_CONFIGURED'
            : 'ESTIMATED',
        source:
          repIn !== null && repOut !== null ? 'USER_CONFIGURED_FLAT' : 'ESTIMATED_FROM_CHARS',
      };
    }
    if (usageRes.ok) {
      return usageRes.value;
    }
    return {
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
      wallMs,
      provenance: 'UNKNOWN',
      source: 'NONE',
    };
  }

  private async triggerBudgetAutoPause(
    projectId: ProjectId,
    workflowRunId: WorkflowRunId,
    causeError: NexaError,
  ): Promise<void> {
    if (this.budgetPausedRuns.has(workflowRunId)) {
      return;
    }
    this.budgetPausedRuns.add(workflowRunId);

    // Transition any remaining QUEUED tasks in this run to BLOCKED (T07 BUDGET_PAUSED)
    const queuedInRun = this.repos.tasks
      .listTasksByRun(workflowRunId)
      .filter((t) => t.state === 'QUEUED');
    for (const qt of queuedInRun) {
      await this.stateMachine.transition({
        taskId: qt.id,
        from: 'QUEUED',
        to: 'BLOCKED',
        expectedVersion: qt.version,
        reason: 'BUDGET_PAUSED',
        actor: { kind: 'SYSTEM', component: 'budget' },
        error: causeError,
      });
    }

    const existingPauseCps = this.repos.checkpoints
      .listCheckpoints(workflowRunId)
      .filter((cp) => cp.kind === 'BUDGET_PAUSE');

    if (existingPauseCps.length === 0) {
      await writeRunCheckpoint({
        db: this.db,
        projectId,
        workflowRunId,
        kind: 'BUDGET_PAUSE',
        eventStore: this.eventStore,
        eventBus: this.eventBus,
      });
      const pauseEvt = this.eventStore.appendEvent({
        type: 'BUDGET_PAUSED',
        projectId,
        workflowRunId,
        taskId: null,
        actor: { kind: 'SYSTEM', component: 'scheduler' },
        payload: {
          code: causeError.code,
          message: causeError.message,
        },
        trust: 'CONTROL_PLANE',
      });
      await this.eventBus.publish(pauseEvt);
    }
  }

  private collectCompletedUpstreamSummaries(
    workflowRunId: WorkflowRunId,
    dependsOnKeys: readonly string[],
  ): readonly HandoffUpstreamSummaryInput[] {
    const depSet = new Set(dependsOnKeys);
    const allTasks = this.repos.tasks.listTasksByRun(workflowRunId);
    const out: HandoffUpstreamSummaryInput[] = [];
    for (const t of allTasks) {
      if (!depSet.has(t.key) || t.state !== 'COMPLETED' || !t.verificationLevel) {
        continue;
      }
      const landedPaths = t.spec.ownership.write
        .filter((g) => !g.includes('*'))
        .slice(0, 20) as RepoRelativePath[];
      out.push({
        taskId: t.id,
        key: t.key,
        landedPaths,
        verificationLevel: t.verificationLevel,
        summary: `Completed '${t.spec.title}' (${t.verificationLevel})`,
      });
    }
    return out;
  }

  private persistHandoffPackage(input: {
    readonly projectId: ProjectId;
    readonly workflowRunId: WorkflowRunId;
    readonly task: PersistedTaskRow;
    readonly fromAgentId: AgentId | null;
    readonly toAgentId: AgentId | null;
    readonly reason: HandoffReason;
    readonly baseCommitSha: string;
    readonly errorCode: NexaError['code'] | null;
    readonly failedGates: HandoffPackage['priorFailureSummary'] extends infer P
      ? P extends { failedGates: infer G }
        ? G
        : never
      : never;
    readonly reworkInstructions: string;
  }): HandoffPackage {
    const upstreamSummaries = this.collectCompletedUpstreamSummaries(
      input.workflowRunId,
      input.task.spec.dependsOn,
    );
    const createdRes = this.handoffManager.createHandoffPackage({
      projectId: input.projectId,
      workflowRunId: input.workflowRunId,
      taskId: input.task.id,
      fromAttempt: input.task.attempt,
      toAttempt: input.task.attempt + 1,
      fromAgentId: input.fromAgentId,
      toAgentId: input.toAgentId,
      reason: input.reason,
      baseCommitSha: input.baseCommitSha as GitCommitSha,
      goal: input.task.spec.goal,
      currentState: input.task.state,
      completedUpstreamSummaries: upstreamSummaries,
      remainingWork: [input.reworkInstructions],
      relatedFiles: [...input.task.spec.ownership.write],
      errorsEncountered: input.errorCode ? [input.errorCode] : [],
      constraints: input.task.spec.permissions.map((p) => `permission:${p}`),
      acceptanceCriteria: input.task.spec.acceptanceCriteria,
      priorFailureSummary: {
        errorCode: input.errorCode,
        failedGates: input.failedGates,
        reworkInstructions: input.reworkInstructions,
        failingCommandOutputs: [],
      },
      autoIncludeMemories: true,
      actor: { kind: 'SYSTEM', component: 'scheduler' },
    });

    if (createdRes.ok) {
      return createdRes.value;
    }

    // Fallback minimal secret-scrubbed package if baseCommitSha was synthetic ('0'*40 on pre-worktree ASSIGNED error)
    const handoffId = newId('hof');
    const redactedGoal = redactSecrets(input.task.spec.goal);
    const redactedInstr = redactSecrets(input.reworkInstructions);
    const totalRedactions = redactedGoal.redactionCount + redactedInstr.redactionCount;
    const createdAt = nowIso();
    const safeSha = (/^[0-9a-f]{40}$/i.test(input.baseCommitSha)
      ? input.baseCommitSha.toLowerCase()
      : '0'.repeat(40)) as GitCommitSha;

    const bodyWithoutSha = {
      id: handoffId,
      projectId: input.projectId,
      workflowRunId: input.workflowRunId,
      taskId: input.task.id,
      fromAttempt: input.task.attempt,
      toAttempt: input.task.attempt + 1,
      fromAgentId: input.fromAgentId,
      toAgentId: input.toAgentId,
      reason: input.reason,
      baseCommitSha: safeSha,
      goalSummary: redactedGoal.text.slice(0, 4_000),
      completedUpstreamSummaries: [],
      priorFailureSummary: {
        errorCode: input.errorCode,
        failedGates: input.failedGates,
        reworkInstructions: redactedInstr.text.slice(0, 8_000),
        failingCommandOutputsRedacted: [],
      },
      relevantMemories: [],
      secretScanPassed: true as const,
      redactionCount: totalRedactions,
      createdAt,
    };

    const packageSha256 = sha256Hex(canonicalJson(bodyWithoutSha));
    return {
      ...bodyWithoutSha,
      packageSha256,
    };
  }

  public async approveTask(input: {
    readonly taskId: string;
    readonly actor: Extract<Actor, { kind: 'HUMAN' }>;
    readonly decision: 'APPROVE' | 'REWORK' | 'DENY';
    readonly note?: string;
    readonly continueRun?: boolean;
  }): Promise<Result<PersistedTaskRow, NexaError>> {
    const task = this.repos.tasks.getTaskById(input.taskId);
    if (!task) {
      return err(createNexaError('E_NOT_FOUND', `Task '${input.taskId}' not found`));
    }
    if (task.state !== 'AWAITING_APPROVAL') {
      return err(
        createNexaError(
          'E_ILLEGAL_TRANSITION',
          `Task '${input.taskId}' is in state '${task.state}', not AWAITING_APPROVAL`,
        ),
      );
    }

    const runRecord = this.repos.runs.getRunById(task.workflowRunId);
    if (!runRecord) {
      return err(createNexaError('E_NOT_FOUND', `Workflow run '${task.workflowRunId}' not found`));
    }

    const pendingApprovalRow = this.db.db
      .prepare(
        `SELECT kind, requested_permissions_json FROM approvals WHERE task_id = ? AND status = 'PENDING' ORDER BY requested_at DESC LIMIT 1`,
      )
      .get(task.id) as
      | { readonly kind: string; readonly requested_permissions_json: string }
      | undefined;

    const pendingWt = this.pendingApprovalWorktrees.get(task.id);
    const decidedMs = Date.now();
    const statusMap = {
      APPROVE: 'APPROVED',
      REWORK: 'REWORK_REQUESTED',
      DENY: 'DENIED',
    } as const;

    this.db.withImmediateTransaction((raw) => {
      raw
        .prepare(
          `UPDATE approvals
              SET status = ?, decided_by_json = ?, decision_note = ?, decided_at = ?
            WHERE task_id = ? AND status = 'PENDING'`,
        )
        .run(
          statusMap[input.decision],
          canonicalJson(input.actor),
          input.note ?? null,
          decidedMs,
          task.id,
        );
    });

    if (input.decision === 'APPROVE') {
      // Pre-execution PERMISSION_GRANT (T35): grant requested permissions and re-queue for real execution + G1..G8!
      if (pendingApprovalRow?.kind === 'PERMISSION_GRANT' && !pendingWt && task.spec.kind !== 'APPROVAL') {
        const parsedPerms = JSON.parse(pendingApprovalRow.requested_permissions_json) as Permission[];
        const permSet = this.approvedPermissionsByTask.get(task.id) ?? new Set<Permission>();
        for (const p of parsedPerms) {
          permSet.add(p);
        }
        this.approvedPermissionsByTask.set(task.id, permSet);

        const t35 = await this.stateMachine.transition({
          taskId: task.id,
          from: 'AWAITING_APPROVAL',
          to: 'QUEUED',
          expectedVersion: task.version,
          reason: 'PERMISSION_GRANTED',
          actor: input.actor,
        });
        if (!t35.ok) {
          return t35;
        }
        if (input.continueRun ?? true) {
          await this.executeWorkflowRun(task.workflowRunId);
        }
        return ok(this.repos.tasks.getTaskById(task.id)!);
      }

      if (pendingWt) {
        const landRes = await this.landingMutex.runExclusive(task.workflowRunId, () =>
          landWorktreeOntoIntegration({
            repoRoot: this.repoRoot,
            integrationBranch: runRecord.integrationBranch,
            worktreeBaseCommitSha: pendingWt.baseCommitSha,
            worktreeHeadCommitSha: pendingWt.headCommitSha,
            taskKey: pendingWt.taskKey,
            taskId: task.id,
          }),
        );
        if (!landRes.ok) {
          return landRes;
        }
        this.repos.worktrees.updateWorktreeRecord(pendingWt.worktreeId, {
          state: 'LANDED',
          landedCommitSha: landRes.value.landedCommitSha,
        });
        await cleanupWorktree({
          repoRoot: this.repoRoot,
          worktreePath: pendingWt.worktreePath,
          branchName: pendingWt.branchName,
          deleteTaskBranch: true,
        });
        this.pendingApprovalWorktrees.delete(task.id);
      }

      const t36 = await this.stateMachine.transition({
        taskId: task.id,
        from: 'AWAITING_APPROVAL',
        to: 'COMPLETED',
        expectedVersion: task.version,
        reason: 'HUMAN_SIGNED_OFF',
        actor: input.actor,
        verificationDecision: 'ACCEPT',
      });
      if (!t36.ok) {
        return t36;
      }
      await this.dagEngine.propagateTerminalState(task.id);
      if (input.continueRun ?? true) {
        await this.executeWorkflowRun(task.workflowRunId);
      }
      return ok(this.repos.tasks.getTaskById(task.id)!);
    }

    if (pendingWt) {
      this.repos.worktrees.updateWorktreeRecord(pendingWt.worktreeId, { state: 'DISCARDED' });
      await cleanupWorktree({
        repoRoot: this.repoRoot,
        worktreePath: pendingWt.worktreePath,
        branchName: pendingWt.branchName,
        deleteTaskBranch: true,
      });
      this.pendingApprovalWorktrees.delete(task.id);
    }

    if (input.decision === 'REWORK') {
      const t37 = await this.stateMachine.transition({
        taskId: task.id,
        from: 'AWAITING_APPROVAL',
        to: 'RETRYING',
        expectedVersion: task.version,
        reason: 'HUMAN_REQUESTED_REWORK',
        actor: input.actor,
        ...(this.defaultRetryBackoffOverrideMs !== undefined
          ? { retryBackoffOverrideMs: this.defaultRetryBackoffOverrideMs }
          : {}),
      });
      return t37.ok ? ok(t37.value.task) : t37;
    }

    const t38 = await this.stateMachine.transition({
      taskId: task.id,
      from: 'AWAITING_APPROVAL',
      to: 'FAILED',
      expectedVersion: task.version,
      reason: 'HUMAN_DENIED',
      actor: input.actor,
      error: createNexaError('E_PERMISSION_DENIED', input.note ?? 'Human denied approval', {
        retriable: false,
      }),
    });
    if (t38.ok) {
      await this.dagEngine.propagateTerminalState(task.id);
    }
    return t38.ok ? ok(t38.value.task) : t38;
  }

  public async requeueTask(
    input: RequeueTaskRequest,
  ): Promise<Result<PersistedTaskRow, NexaError>> {
    const task = this.repos.tasks.getTaskById(input.taskId);
    if (!task) {
      return err(createNexaError('E_NOT_FOUND', `Task '${input.taskId}' not found`));
    }
    this.excludedAgentsByTask.delete(task.id);
    this.budgetPausedRuns.delete(task.workflowRunId);

    if (task.state === 'FAILED') {
      const t40 = await this.stateMachine.transition({
        taskId: task.id,
        from: 'FAILED',
        to: 'QUEUED',
        expectedVersion: task.version,
        reason: 'HUMAN_REQUEUE',
        actor: input.actor,
      });
      if (!t40.ok) {
        return t40;
      }
      if (input.continueRun ?? false) {
        await this.executeWorkflowRun(task.workflowRunId);
      }
      return ok(this.repos.tasks.getTaskById(task.id)!);
    }

    if (task.state === 'BLOCKED') {
      const t20 = await this.stateMachine.transition({
        taskId: task.id,
        from: 'BLOCKED',
        to: 'QUEUED',
        expectedVersion: task.version,
        reason: 'BLOCKER_CLEARED',
        actor: input.actor,
      });
      if (!t20.ok) {
        return t20;
      }
      if (input.continueRun ?? false) {
        await this.executeWorkflowRun(task.workflowRunId);
      }
      return ok(this.repos.tasks.getTaskById(task.id)!);
    }

    return err(
      createNexaError(
        'E_ILLEGAL_TRANSITION',
        `Cannot requeue task '${task.id}' from state '${task.state}'; expected FAILED or BLOCKED`,
      ),
    );
  }

  public async cancelTask(
    taskId: string,
    actor: Actor,
    cascade: boolean = true,
  ): Promise<Result<CancelTaskResult, NexaError>> {
    this.cancellingTaskIds.add(taskId);
    try {
      // Commit SQLite CANCELLED transition first so waking streamOutput never sees stale RUNNING state
      const cancelRes = await this.leaseManager.cancelTask({
        taskId,
        actor,
        cascade,
      });

      const active = this.activeExecutions.get(taskId);
      if (active && active.execHandle) {
        await active.adapter.cancelExecution(active.execHandle, {
          graceful: true,
          graceMs: 1_000,
        });
      }

      // Single-owner worktree cleanup: wait for in-flight attempt to unwind its own worktree
      const inFlightTask = this.inFlightByTaskId.get(taskId);
      if (inFlightTask) {
        await inFlightTask;
      } else if (active) {
        this.activeExecutions.delete(taskId);
        await cleanupWorktree({
          repoRoot: this.repoRoot,
          worktreePath: active.worktreePath,
          branchName: active.branchName,
          deleteTaskBranch: true,
        });
      }

      return cancelRes;
    } finally {
      if (!this.inFlightByTaskId.has(taskId)) {
        this.cancellingTaskIds.delete(taskId);
      }
    }
  }

  public async cancelRun(
    workflowRunId: string,
    actor: Actor,
  ): Promise<Result<WorkflowExecutionSummary, NexaError>> {
    this.cancelledRuns.add(workflowRunId);
    const tasks = this.repos.tasks.listTasksByRun(workflowRunId);
    for (const t of tasks) {
      if (!isTerminalState(t.state)) {
        await this.cancelTask(t.id, actor, false);
      }
    }
    return this.finalizeWorkflowSummary(workflowRunId, Date.now());
  }

  public async resumeRun(
    workflowRunId: string,
    options: ExecuteRunOptions = {},
  ): Promise<
    Result<
      {
        readonly recovery: RecoveryReport;
        readonly summary: WorkflowExecutionSummary;
      },
      NexaError
    >
  > {
    this.cancelledRuns.delete(workflowRunId);
    const runRecord = this.repos.runs.getRunById(workflowRunId);
    if (!runRecord) {
      return err(createNexaError('E_NOT_FOUND', `Workflow run '${workflowRunId}' not found`));
    }

    const recoveryRes = await recoverWorkflowState({
      db: this.db,
      projectId: runRecord.projectId,
      workflowRunId,
      leaseManager: this.leaseManager,
      eventStore: this.eventStore,
      eventBus: this.eventBus,
    });
    if (!recoveryRes.ok) {
      return recoveryRes;
    }

    // If any RETRYING tasks were recovered from crashed RUNNING leases and retryBackoffOverrideMs === 0, clear future retry_not_before
    if ((options.retryBackoffOverrideMs ?? this.defaultRetryBackoffOverrideMs) === 0) {
      this.db.withImmediateTransaction((raw) => {
        raw
          .prepare(
            `UPDATE tasks SET retry_not_before = ? WHERE workflow_run_id = ? AND state = 'RETRYING'`,
          )
          .run(Date.now() - 1, workflowRunId);
      });
    }

    const execRes = await this.executeWorkflowRun(workflowRunId, options);
    if (!execRes.ok) {
      return execRes;
    }

    return ok({
      recovery: recoveryRes.value,
      summary: execRes.value,
    });
  }

  public exportAuditBundle(
    workflowRunId: string,
    outDir: string,
  ): Result<ExportAuditBundleResult, NexaError> {
    return exportAuditBundle({
      db: this.db,
      workflowRunId,
      outDir,
    });
  }

  public verifyAuditBundle(bundleDir: string): Result<VerifyAuditBundleResult, NexaError> {
    return verifyAuditBundle(bundleDir);
  }

  private async finalizeWorkflowSummary(
    workflowRunId: string,
    startedWallMs: number,
  ): Promise<Result<WorkflowExecutionSummary, NexaError>> {
    const runRecord = this.repos.runs.getRunById(workflowRunId);
    if (!runRecord) {
      return err(createNexaError('E_NOT_FOUND', `Workflow run '${workflowRunId}' not found`));
    }

    const tasks = this.repos.tasks.listTasksByRun(workflowRunId);
    const counts: Record<TaskState, number> = {
      CREATED: 0,
      PLANNED: 0,
      QUEUED: 0,
      ASSIGNED: 0,
      RUNNING: 0,
      BLOCKED: 0,
      RETRYING: 0,
      REVIEWING: 0,
      VERIFYING: 0,
      AWAITING_APPROVAL: 0,
      COMPLETED: 0,
      FAILED: 0,
      CANCELLED: 0,
    };
    for (const t of tasks) {
      counts[t.state] += 1;
    }

    let status: MissionResult['status'] = 'COMPLETED';
    if (counts.CANCELLED > 0 && counts.COMPLETED < tasks.length) {
      status = counts.FAILED > 0 ? 'FAILED' : 'CANCELLED';
    } else if (counts.FAILED > 0) {
      status = 'FAILED';
    } else if (counts.AWAITING_APPROVAL > 0) {
      status = 'AWAITING_APPROVAL';
    } else if (counts.BLOCKED > 0 || counts.COMPLETED < tasks.length) {
      status = 'BLOCKED';
    }

    let minVerificationLevel: VerificationLevel | null = null;
    if (status === 'COMPLETED' && tasks.length > 0) {
      for (const t of tasks) {
        if (!t.verificationLevel) {
          minVerificationLevel = null;
          break;
        }
        if (
          minVerificationLevel === null ||
          VERIFICATION_LEVEL_ORDINAL[t.verificationLevel] <
            VERIFICATION_LEVEL_ORDINAL[minVerificationLevel]
        ) {
          minVerificationLevel = t.verificationLevel;
        }
      }
    }

    const intShaRes = await getBranchCommitSha(
      this.repoRoot,
      `refs/heads/${runRecord.integrationBranch}`,
    );
    const landedCommitSha =
      status === 'COMPLETED' && intShaRes.ok ? intShaRes.value : null;

    this.repos.runs.updateRunStatus(workflowRunId, status, {
      landedCommitSha,
    });

    const terminalEventType =
      status === 'COMPLETED'
        ? 'RUN_COMPLETED'
        : status === 'FAILED'
          ? 'RUN_FAILED'
          : status === 'CANCELLED'
            ? 'RUN_CANCELLED'
            : null;

    if (terminalEventType !== null) {
      const runTermEvt = this.eventStore.appendEvent({
        type: terminalEventType,
        projectId: runRecord.projectId,
        workflowRunId,
        taskId: null,
        actor: { kind: 'SYSTEM', component: 'scheduler' },
        payload: {
          status,
          landedCommitSha,
          verificationLevel: minVerificationLevel,
        },
        trust: 'CONTROL_PLANE',
      });
      await this.eventBus.publish(runTermEvt);
    }

    await writeRunCheckpoint({
      db: this.db,
      projectId: runRecord.projectId,
      workflowRunId,
      kind: 'RUN_BOUNDARY',
      eventStore: this.eventStore,
      eventBus: this.eventBus,
    });

    const head = this.eventStore.getHead();
    const runBudgetRes = this.budgetManager.getBudgetSummary({
      projectId: runRecord.projectId as ProjectId,
      scope: 'WORKFLOW_RUN',
      targetId: workflowRunId,
    });
    const projBudgetRes = this.budgetManager.getBudgetSummary({
      projectId: runRecord.projectId as ProjectId,
      scope: 'PROJECT',
      targetId: runRecord.projectId,
    });

    let resolvedBudgetSummary: MissionResult['budgetSummary'] = null;
    if (
      runBudgetRes.ok &&
      (runBudgetRes.value.statusSummary.policy.hardCapUsd !== null ||
        runBudgetRes.value.statusSummary.policy.hardCapTokens !== null ||
        runBudgetRes.value.agentCallCount > 0)
    ) {
      resolvedBudgetSummary = runBudgetRes.value.statusSummary;
    } else if (
      projBudgetRes.ok &&
      (projBudgetRes.value.statusSummary.policy.hardCapUsd !== null ||
        projBudgetRes.value.statusSummary.policy.hardCapTokens !== null ||
        projBudgetRes.value.agentCallCount > 0)
    ) {
      resolvedBudgetSummary = projBudgetRes.value.statusSummary;
    }

    const mission: MissionResult = {
      workflowRunId: workflowRunId as WorkflowRunId,
      projectId: runRecord.projectId as ProjectId,
      status,
      isolationTier: runRecord.isolationTier,
      verificationLevel: minVerificationLevel,
      taskCounts: counts,
      landedCommitSha,
      eventChainHead: { seq: head.seq, hash: head.hash },
      budgetSummary: resolvedBudgetSummary,
      durationMs: Math.max(0, Date.now() - startedWallMs),
    };

    return ok({
      mission,
      tasks,
      integrationBranch: runRecord.integrationBranch,
    });
  }
}

export function createOrchestrator(options: ForgeOrchestratorOptions): ForgeOrchestrator {
  return new ForgeOrchestrator(options);
}
