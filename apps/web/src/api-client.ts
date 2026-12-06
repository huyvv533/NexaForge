// SPDX-License-Identifier: Apache-2.0
import { ALL_EVENT_TYPES } from './constants.js';
import {
  normalizeApprovalRow,
  normalizeLeaseRow,
  normalizeMemoryResponse,
  normalizeOwnershipLockRow,
  normalizeProjectRow,
  normalizeWorktreeRow,
} from './normalizers.js';
import type {
  BenchmarkCategory,
  BudgetLedgerEntry,
  BudgetPolicy,
  BudgetScope,
  CreateMemoryInput,
  DoctorReport,
  EventRecord,
  HandoffPackage,
  MemoryCategory,
  MemoryEntry,
  NexaError,
  NormalizedApprovalRecord,
  NormalizedMemoryItem,
  NormalizedProjectRecord,
  RoutingDecision,
  StartOrPlanRunInput,
  StudioAdapterProbesPayload,
  StudioAgentsPayload,
  StudioBenchmarksPayload,
  StudioBudgetPayload,
  StudioEventsPayload,
  StudioHealthResponse,
  StudioInstalledSkill,
  StudioOverviewData,
  StudioRegisteredAgent,
  StudioRunSummary,
  StudioSettingsPayload,
  StudioSkillVerificationResult,
  StudioSwarmData,
  StudioTaskDetailData,
  StudioVerificationRecord,
  StudioWorkspacesPayload,
  Task,
  TaskState,
  UpdateBudgetPolicyInput,
  WorkflowDefinition,
} from './types.js';

export class StudioApiError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly retriable: boolean;

  public constructor(statusCode: number, code: string, message: string, retriable = false) {
    super(message);
    this.name = 'StudioApiError';
    this.statusCode = statusCode;
    this.code = code;
    this.retriable = retriable;
  }
}

export interface StudioApiClientOptions {
  readonly baseUrl?: string;
  readonly initialToken?: string | null;
  readonly fetchImpl?: typeof fetch;
}

interface EnvelopeSuccess<T> {
  readonly ok: true;
  readonly data: T;
}

interface EnvelopeFailure {
  readonly ok: false;
  readonly error?: Partial<NexaError>;
}

export type SseConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'closed';

export class StudioApiClient {
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private bearerToken: string | null;

  public constructor(options: StudioApiClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
    this.fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.bearerToken = options.initialToken ?? null;
  }

  public setBearerToken(token: string | null): void {
    this.bearerToken = token && token.trim().length > 0 ? token.trim() : null;
  }

  public getBearerToken(): string | null {
    return this.bearerToken;
  }

  private buildUrl(pathAndQuery: string): string {
    if (!this.baseUrl) return pathAndQuery;
    return `${this.baseUrl}${pathAndQuery.startsWith('/') ? pathAndQuery : `/${pathAndQuery}`}`;
  }

  private buildHeaders(hasJsonBody: boolean): Record<string, string> {
    const headers: Record<string, string> = {};
    if (this.bearerToken) {
      headers['Authorization'] = `Bearer ${this.bearerToken}`;
    }
    if (hasJsonBody) {
      headers['Content-Type'] = 'application/json';
    }
    return headers;
  }

  private async requestRaw<T>(
    method: 'GET' | 'POST' | 'DELETE',
    pathAndQuery: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const hasBody = body !== undefined;
    const response = await this.fetchFn(this.buildUrl(pathAndQuery), {
      method,
      credentials: 'include',
      headers: this.buildHeaders(hasBody),
      ...(hasBody ? { body: JSON.stringify(body) } : {}),
    });

    let parsed: unknown = null;
    try {
      parsed = await response.json();
    } catch {
      parsed = null;
    }

    if (!response.ok) {
      const errObj =
        parsed !== null && typeof parsed === 'object'
          ? (parsed as EnvelopeFailure).error
          : undefined;
      throw new StudioApiError(
        response.status,
        typeof errObj?.code === 'string'
          ? errObj.code
          : response.status === 401
            ? 'E_AUTH_REQUIRED'
            : 'E_HTTP_ERROR',
        typeof errObj?.message === 'string'
          ? errObj.message
          : `Studio API request failed with HTTP ${String(response.status)}`,
        Boolean(errObj?.retriable),
      );
    }

    return parsed as T;
  }

  private async requestData<T>(
    method: 'GET' | 'POST' | 'DELETE',
    pathAndQuery: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const env = await this.requestRaw<EnvelopeSuccess<T>>(method, pathAndQuery, body);
    return env.data;
  }

  /**
   * Exchanges a `?token=` query parameter (if present before server redirect or in dev mode)
   * via `POST /api/v1/auth/session` and scrubs `?token=` from the browser URL bar.
   */
  public async bootstrapSessionFromWindow(win?: Window): Promise<boolean> {
    const targetWin = win ?? (typeof window !== 'undefined' ? window : undefined);
    if (!targetWin) return false;
    const currentUrl = new URL(targetWin.location.href);
    const urlToken = currentUrl.searchParams.get('token');
    if (!urlToken) return false;

    this.setBearerToken(urlToken);
    await this.exchangeSessionToken(urlToken);
    currentUrl.searchParams.delete('token');
    const cleanPath =
      currentUrl.pathname +
      (currentUrl.search ? currentUrl.search : '') +
      (currentUrl.hash ? currentUrl.hash : '');
    targetWin.history.replaceState({}, '', cleanPath || '/');
    return true;
  }

  public async exchangeSessionToken(token: string): Promise<{ readonly authenticated: true }> {
    const trimmed = token.trim();
    this.setBearerToken(trimmed);
    return this.requestRaw<{ readonly ok: true; readonly authenticated: true }>(
      'POST',
      '/api/v1/auth/session',
      { token: trimmed },
    );
  }

  public async getHealth(): Promise<StudioHealthResponse> {
    return this.requestRaw<StudioHealthResponse>('GET', '/api/v1/health');
  }

  public async getOverview(): Promise<StudioOverviewData> {
    return this.requestData<StudioOverviewData>('GET', '/api/v1/overview');
  }

  public async getProjects(): Promise<readonly NormalizedProjectRecord[]> {
    const raw = await this.requestData<readonly unknown[]>('GET', '/api/v1/projects');
    return raw
      .map((item) => normalizeProjectRow(item))
      .filter((p): p is NormalizedProjectRecord => p !== null);
  }

  public async getAgents(includeMock = true): Promise<StudioAgentsPayload> {
    const qs = includeMock ? '?includeMock=true' : '';
    return this.requestData<StudioAgentsPayload>('GET', `/api/v1/agents${qs}`);
  }

  public async toggleAgent(agentId: string, enabled: boolean): Promise<StudioRegisteredAgent> {
    return this.requestData<StudioRegisteredAgent>('POST', '/api/v1/agents', {
      agentId,
      enabled,
    });
  }

  public async seedDefaultAgents(includeMock = true): Promise<readonly StudioRegisteredAgent[]> {
    const raw = await this.requestData<
      readonly StudioRegisteredAgent[] | { readonly profiles: readonly StudioRegisteredAgent[] }
    >('POST', '/api/v1/agents', {
      action: 'seed',
      includeMock,
    });
    return 'profiles' in raw ? raw.profiles : raw;
  }

  public async probeAgents(): Promise<StudioAdapterProbesPayload> {
    return this.requestData<StudioAdapterProbesPayload>('POST', '/api/v1/agents/check', {});
  }

  public async explainTaskRouting(taskId: string): Promise<RoutingDecision> {
    return this.requestData<RoutingDecision>('POST', '/api/v1/agents/check', { taskId });
  }

  public async listRuns(projectId?: string): Promise<readonly StudioRunSummary[]> {
    const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
    return this.requestData<readonly StudioRunSummary[]>('GET', `/api/v1/runs${qs}`);
  }

  public async getRunDetail(runId: string): Promise<Record<string, unknown>> {
    return this.requestData<Record<string, unknown>>(
      'GET',
      `/api/v1/runs/${encodeURIComponent(runId)}`,
    );
  }

  public async startOrPlanRun(input: StartOrPlanRunInput): Promise<Record<string, unknown>> {
    const payload: Record<string, unknown> = {
      mode: input.mode ?? 'run',
      async: input.async ?? false,
      allowDirtyRepo: input.allowDirtyRepo ?? true,
    };
    if (input.templateId) payload['templateId'] = input.templateId;
    if (input.params) payload['params'] = input.params;
    if (input.goal) payload['goal'] = input.goal;
    if (input.decompositionMode) payload['decompositionMode'] = input.decompositionMode;
    if (input.riskTier) payload['riskTier'] = input.riskTier;
    if (input.routingPolicy) payload['routingPolicy'] = input.routingPolicy;
    return this.requestData<Record<string, unknown>>('POST', '/api/v1/runs', payload);
  }

  public async cancelRun(runId: string): Promise<unknown> {
    return this.requestData<unknown>('POST', `/api/v1/runs/${encodeURIComponent(runId)}/cancel`);
  }

  public async resumeRun(runId: string): Promise<unknown> {
    return this.requestData<unknown>('POST', `/api/v1/runs/${encodeURIComponent(runId)}/resume`);
  }

  public async exportRunAudit(
    runId: string,
    bundleName?: string,
  ): Promise<Record<string, unknown>> {
    return this.requestData<Record<string, unknown>>(
      'POST',
      `/api/v1/runs/${encodeURIComponent(runId)}/export`,
      bundleName ? { bundleName } : {},
    );
  }

  public async listTasks(opts?: {
    readonly runId?: string;
    readonly state?: TaskState;
  }): Promise<readonly Task[]> {
    const params = new URLSearchParams();
    if (opts?.runId) params.set('runId', opts.runId);
    if (opts?.state) params.set('state', opts.state);
    const qs = params.toString();
    return this.requestData<readonly Task[]>('GET', `/api/v1/tasks${qs ? `?${qs}` : ''}`);
  }

  public async getTaskDetail(taskId: string): Promise<StudioTaskDetailData> {
    const raw = await this.requestData<{
      readonly task: Task;
      readonly attempts: StudioTaskDetailData['attempts'];
      readonly routingDecisions: StudioTaskDetailData['routingDecisions'];
      readonly verifications: StudioTaskDetailData['verifications'];
      readonly worktrees: readonly unknown[];
      readonly approvals: readonly unknown[];
      readonly events: StudioTaskDetailData['events'];
    }>('GET', `/api/v1/tasks/${encodeURIComponent(taskId)}`);

    return {
      task: raw.task,
      attempts: raw.attempts,
      routingDecisions: raw.routingDecisions,
      verifications: raw.verifications,
      worktrees: raw.worktrees
        .map((w) => normalizeWorktreeRow(w))
        .filter((w): w is NonNullable<typeof w> => w !== null),
      approvals: raw.approvals
        .map((a) => normalizeApprovalRow(a))
        .filter((a): a is NonNullable<typeof a> => a !== null),
      events: raw.events,
    };
  }

  public async approveTask(
    taskId: string,
    decision: 'APPROVE' | 'REWORK' | 'DENY',
    note?: string,
    continueRun = true,
  ): Promise<unknown> {
    return this.requestData<unknown>(
      'POST',
      `/api/v1/tasks/${encodeURIComponent(taskId)}/approve`,
      {
        decision,
        continueRun,
        userLabel: 'studio-operator',
        ...(note && note.trim().length > 0 ? { note: note.trim() } : {}),
      },
    );
  }

  public async cancelTask(taskId: string, cascade = true): Promise<unknown> {
    return this.requestData<unknown>(
      'POST',
      `/api/v1/tasks/${encodeURIComponent(taskId)}/cancel`,
      { cascade },
    );
  }

  public async requeueTask(taskId: string, continueRun = true): Promise<unknown> {
    return this.requestData<unknown>(
      'POST',
      `/api/v1/tasks/${encodeURIComponent(taskId)}/requeue`,
      { continueRun },
    );
  }

  public async getSwarm(runId?: string): Promise<StudioSwarmData> {
    const qs = runId ? `?runId=${encodeURIComponent(runId)}` : '';
    const raw = await this.requestData<{
      readonly run: StudioSwarmData['run'];
      readonly nodes: StudioSwarmData['nodes'];
      readonly edges: StudioSwarmData['edges'];
      readonly activeLeases: readonly unknown[];
      readonly ownershipLocks: readonly unknown[];
      readonly routingDecisions: StudioSwarmData['routingDecisions'];
    }>('GET', `/api/v1/swarm${qs}`);

    return {
      run: raw.run,
      nodes: raw.nodes,
      edges: raw.edges,
      activeLeases: raw.activeLeases
        .map((l) => normalizeLeaseRow(l))
        .filter((l): l is NonNullable<typeof l> => l !== null),
      ownershipLocks: raw.ownershipLocks
        .map((o) => normalizeOwnershipLockRow(o))
        .filter((o): o is NonNullable<typeof o> => o !== null),
      routingDecisions: raw.routingDecisions,
    };
  }

  public async listWorkflows(): Promise<readonly WorkflowDefinition[]> {
    return this.requestData<readonly WorkflowDefinition[]>('GET', '/api/v1/workflows');
  }

  public async getWorkflow(templateId: string): Promise<WorkflowDefinition> {
    return this.requestData<WorkflowDefinition>(
      'GET',
      `/api/v1/workflows/${encodeURIComponent(templateId)}`,
    );
  }

  public async getBenchmarks(opts?: {
    readonly includeDemo?: boolean;
    readonly category?: BenchmarkCategory;
    readonly agentId?: string;
  }): Promise<StudioBenchmarksPayload> {
    const params = new URLSearchParams();
    if (opts?.includeDemo) params.set('includeDemo', 'true');
    if (opts?.category) params.set('category', opts.category);
    if (opts?.agentId) params.set('agentId', opts.agentId);
    const qs = params.toString();
    return this.requestData<StudioBenchmarksPayload>(
      'GET',
      `/api/v1/benchmarks${qs ? `?${qs}` : ''}`,
    );
  }

  public async listVerifications(opts?: {
    readonly runId?: string;
    readonly taskId?: string;
  }): Promise<readonly StudioVerificationRecord[]> {
    const params = new URLSearchParams();
    if (opts?.runId) params.set('runId', opts.runId);
    if (opts?.taskId) params.set('taskId', opts.taskId);
    const qs = params.toString();
    return this.requestData<readonly StudioVerificationRecord[]>(
      'GET',
      `/api/v1/verifications${qs ? `?${qs}` : ''}`,
    );
  }

  public async getWorkspaces(): Promise<StudioWorkspacesPayload> {
    const raw = await this.requestData<{
      readonly workspace: StudioWorkspacesPayload['workspace'];
      readonly isolation: StudioWorkspacesPayload['isolation'];
      readonly worktrees: readonly unknown[];
      readonly ownershipLocks: readonly unknown[];
    }>('GET', '/api/v1/workspaces');

    return {
      workspace: raw.workspace,
      isolation: raw.isolation,
      worktrees: raw.worktrees
        .map((w) => normalizeWorktreeRow(w))
        .filter((w): w is NonNullable<typeof w> => w !== null),
      ownershipLocks: raw.ownershipLocks
        .map((o) => normalizeOwnershipLockRow(o))
        .filter((o): o is NonNullable<typeof o> => o !== null),
    };
  }

  public async listMemory(opts?: {
    readonly query?: string;
    readonly category?: MemoryCategory;
    readonly projectId?: string;
  }): Promise<readonly NormalizedMemoryItem[]> {
    const params = new URLSearchParams();
    if (opts?.query && opts.query.trim().length > 0) params.set('q', opts.query.trim());
    if (opts?.category) params.set('category', opts.category);
    if (opts?.projectId) params.set('projectId', opts.projectId);
    const qs = params.toString();
    const raw = await this.requestData<unknown>('GET', `/api/v1/memory${qs ? `?${qs}` : ''}`);
    return normalizeMemoryResponse(raw);
  }

  public async addMemory(input: CreateMemoryInput): Promise<MemoryEntry> {
    return this.requestData<MemoryEntry>('POST', '/api/v1/memory', {
      ...(input.projectId ? { projectId: input.projectId } : {}),
      key: input.key,
      title: input.title,
      body: input.body,
      category: input.category,
      tags: input.tags,
    });
  }

  public async deleteMemory(memoryId: string): Promise<{ readonly deletedId: string }> {
    return this.requestData<{ readonly deletedId: string }>(
      'DELETE',
      `/api/v1/memory/${encodeURIComponent(memoryId)}`,
    );
  }

  public async listHandoffs(opts?: {
    readonly runId?: string;
    readonly taskId?: string;
  }): Promise<readonly HandoffPackage[]> {
    const params = new URLSearchParams();
    if (opts?.runId) params.set('runId', opts.runId);
    if (opts?.taskId) params.set('taskId', opts.taskId);
    const qs = params.toString();
    return this.requestData<readonly HandoffPackage[]>(
      'GET',
      `/api/v1/memory/handoffs${qs ? `?${qs}` : ''}`,
    );
  }

  public async listSkills(): Promise<readonly StudioInstalledSkill[]> {
    return this.requestData<readonly StudioInstalledSkill[]>('GET', '/api/v1/skills');
  }

  public async verifySkill(skillId: string): Promise<StudioSkillVerificationResult> {
    return this.requestData<StudioSkillVerificationResult>('POST', '/api/v1/skills/verify', {
      skillId,
    });
  }

  public async updateSkill(input: {
    readonly skillId?: string;
    readonly action: 'enable' | 'disable' | 'verify' | 'approve' | 'seed';
    readonly enabled?: boolean;
  }): Promise<unknown> {
    if (input.action === 'verify' && input.skillId) {
      return this.verifySkill(input.skillId);
    }
    return this.requestData<unknown>('POST', '/api/v1/skills', {
      ...(input.skillId ? { skillId: input.skillId } : {}),
      action: input.action,
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    });
  }

  public async getBudget(opts?: {
    readonly projectId?: string;
    readonly scope?: BudgetScope;
    readonly targetId?: string;
  }): Promise<StudioBudgetPayload> {
    const params = new URLSearchParams();
    if (opts?.projectId) params.set('projectId', opts.projectId);
    if (opts?.scope) params.set('scope', opts.scope);
    if (opts?.targetId) params.set('targetId', opts.targetId);
    const qs = params.toString();
    return this.requestData<StudioBudgetPayload>('GET', `/api/v1/budget${qs ? `?${qs}` : ''}`);
  }

  public async listBudgetLedger(runId?: string): Promise<readonly BudgetLedgerEntry[]> {
    const qs = runId ? `?runId=${encodeURIComponent(runId)}` : '';
    return this.requestData<readonly BudgetLedgerEntry[]>('GET', `/api/v1/budget/ledger${qs}`);
  }

  public async updateBudgetPolicy(input: UpdateBudgetPolicyInput): Promise<BudgetPolicy> {
    return this.requestData<BudgetPolicy>('POST', '/api/v1/budget/policy', {
      ...(input.projectId ? { projectId: input.projectId } : {}),
      scope: input.scope,
      ...(input.targetId ? { targetId: input.targetId } : {}),
      hardCapUsd: input.hardCapUsd,
      hardCapTokens: input.hardCapTokens ?? null,
      softWarnRatio: input.softWarnRatio,
    });
  }

  public async listApprovals(opts?: {
    readonly status?: string;
    readonly runId?: string;
  }): Promise<readonly NormalizedApprovalRecord[]> {
    const params = new URLSearchParams();
    if (opts?.status) params.set('status', opts.status);
    if (opts?.runId) params.set('runId', opts.runId);
    const qs = params.toString();
    const raw = await this.requestData<readonly unknown[]>(
      'GET',
      `/api/v1/approvals${qs ? `?${qs}` : ''}`,
    );
    return raw
      .map((a) => normalizeApprovalRow(a))
      .filter((a): a is NormalizedApprovalRecord => a !== null);
  }

  public async listEvents(opts?: {
    readonly runId?: string;
    readonly taskId?: string;
    readonly afterSeq?: number;
    readonly limit?: number;
  }): Promise<StudioEventsPayload> {
    const params = new URLSearchParams();
    if (opts?.runId) params.set('runId', opts.runId);
    if (opts?.taskId) params.set('taskId', opts.taskId);
    if (opts?.afterSeq !== undefined) params.set('afterSeq', String(opts.afterSeq));
    if (opts?.limit !== undefined) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return this.requestData<StudioEventsPayload>('GET', `/api/v1/events${qs ? `?${qs}` : ''}`);
  }

  public async getSettings(): Promise<StudioSettingsPayload> {
    return this.requestData<StudioSettingsPayload>('GET', '/api/v1/settings');
  }

  public async getDoctor(): Promise<DoctorReport> {
    return this.requestData<DoctorReport>('GET', '/api/v1/doctor');
  }

  /**
   * Connects to `/api/v1/events/stream` via `EventSource` (`withCredentials: true`) and binds
   * listeners across all 58 named `EventType` channels emitted by `StudioServer`.
   */
  public connectEventStream(opts: {
    readonly afterSeq?: number;
    readonly runId?: string;
    readonly onEvent: (event: EventRecord) => void;
    readonly onStateChange?: (state: SseConnectionState) => void;
  }): () => void {
    if (typeof EventSource === 'undefined') {
      opts.onStateChange?.('closed');
      return () => undefined;
    }

    const params = new URLSearchParams();
    if (opts.afterSeq !== undefined) params.set('afterSeq', String(opts.afterSeq));
    if (opts.runId) params.set('runId', opts.runId);
    const qs = params.toString();
    const streamUrl = this.buildUrl(`/api/v1/events/stream${qs ? `?${qs}` : ''}`);

    opts.onStateChange?.('connecting');
    const es = new EventSource(streamUrl, { withCredentials: true });

    es.onopen = () => {
      opts.onStateChange?.('connected');
    };

    es.onerror = () => {
      if (es.readyState === EventSource.CLOSED) {
        opts.onStateChange?.('closed');
      } else {
        opts.onStateChange?.('reconnecting');
      }
    };

    const handleFrame = (msg: Event): void => {
      const messageEvt = msg as MessageEvent<string>;
      if (typeof messageEvt.data !== 'string' || messageEvt.data.length === 0) return;
      try {
        const parsed: unknown = JSON.parse(messageEvt.data);
        if (
          parsed !== null &&
          typeof parsed === 'object' &&
          typeof (parsed as Record<string, unknown>)['seq'] === 'number'
        ) {
          opts.onEvent(parsed as EventRecord);
        }
      } catch {
        // ignore invalid event payload
      }
    };

    for (const evtType of ALL_EVENT_TYPES) {
      es.addEventListener(evtType, handleFrame);
    }
    es.onmessage = handleFrame;

    return () => {
      for (const evtType of ALL_EVENT_TYPES) {
        es.removeEventListener(evtType, handleFrame);
      }
      es.close();
      opts.onStateChange?.('closed');
    };
  }
}
