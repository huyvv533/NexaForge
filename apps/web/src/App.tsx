// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import {
  Activity,
  Award,
  Boxes,
  Command,
  Cpu,
  Database,
  DollarSign,
  FileCheck2,
  FolderGit2,
  GitBranch,
  HelpCircle,
  LayoutDashboard,
  ListTodo,
  Menu,
  Moon,
  Network,
  RefreshCw,
  ScrollText,
  Search,
  Settings,
  Sun,
  Workflow,
  X,
} from 'lucide-react';
import { StudioApiClient, StudioApiError, type SseConnectionState } from './api-client.js';
import { ErrorBanner, StatusBadge } from './components/Primitives.js';
import {
  AuthSessionModal,
  CommandPaletteModal,
  GlobalSearchChip,
  ShortcutsHelpModal,
  TaskDetailDrawer,
} from './components/ShellModals.js';
import { STUDIO_VIEWS, VIEW_BY_KEY } from './constants.js';
import {
  applyThemeToDocument,
  persistRoutingPolicy,
  readPersistedRoutingPolicy,
  readPersistedTheme,
  toggleStudioTheme,
} from './theme.js';
import type {
  BenchmarkCategory,
  BudgetLedgerEntry,
  CommandPaletteAction,
  DoctorReport,
  EventRecord,
  ForgeViewKey,
  HandoffPackage,
  MemoryCategory,
  NormalizedApprovalRecord,
  NormalizedMemoryItem,
  NormalizedProjectRecord,
  RoutingDecision,
  RoutingPolicyName,
  StartOrPlanRunInput,
  StudioAdapterProbesPayload,
  StudioAgentsPayload,
  StudioBenchmarksPayload,
  StudioBudgetPayload,
  StudioEventsPayload,
  StudioInstalledSkill,
  StudioOverviewData,
  StudioRunSummary,
  StudioSettingsPayload,
  StudioSkillVerificationResult,
  StudioSwarmData,
  StudioTaskDetailData,
  StudioTheme,
  StudioVerificationRecord,
  StudioWorkspacesPayload,
  Task,
  TaskState,
  WorkflowDefinition,
} from './types.js';
import {
  AgentFleetView,
  OverviewView,
  ProjectsView,
  SwarmMonitorView,
  TaskBoardView,
  WorkflowBuilderView,
} from './views/CoreViews.js';
import {
  BudgetAnalyticsView,
  ExecutionLogsView,
  GitWorkspacesView,
  MemoryExplorerView,
  SettingsView,
  SkillsRegistryView,
} from './views/GovernanceViews.js';
import { BenchmarkView, VerificationCenterView } from './views/QualityViews.js';

export interface StudioHydratedSnapshot {
  readonly activeView?: ForgeViewKey;
  readonly theme?: StudioTheme;
  readonly overview?: StudioOverviewData | null;
  readonly projects?: readonly NormalizedProjectRecord[];
  readonly agents?: StudioAgentsPayload | null;
  readonly probes?: StudioAdapterProbesPayload | null;
  readonly runs?: readonly StudioRunSummary[];
  readonly tasks?: readonly Task[];
  readonly swarm?: StudioSwarmData | null;
  readonly workflows?: readonly WorkflowDefinition[];
  readonly benchmarks?: StudioBenchmarksPayload | null;
  readonly verifications?: readonly StudioVerificationRecord[];
  readonly workspaces?: StudioWorkspacesPayload | null;
  readonly memories?: readonly NormalizedMemoryItem[];
  readonly handoffs?: readonly HandoffPackage[];
  readonly skills?: readonly StudioInstalledSkill[];
  readonly budget?: StudioBudgetPayload | null;
  readonly ledger?: readonly BudgetLedgerEntry[];
  readonly approvals?: readonly NormalizedApprovalRecord[];
  readonly eventsPayload?: StudioEventsPayload | null;
  readonly settings?: StudioSettingsPayload | null;
  readonly doctor?: DoctorReport | null;
  readonly taskDetail?: StudioTaskDetailData | null;
}

export interface AppProps {
  readonly apiClient?: StudioApiClient;
  readonly initialSnapshot?: StudioHydratedSnapshot;
  readonly disableAutoBootstrap?: boolean;
}

function renderNavIcon(key: ForgeViewKey): ReactElement {
  switch (key) {
    case 'overview':
      return <LayoutDashboard size={15} aria-hidden="true" />;
    case 'projects':
      return <FolderGit2 size={15} aria-hidden="true" />;
    case 'agents':
      return <Cpu size={15} aria-hidden="true" />;
    case 'tasks':
      return <ListTodo size={15} aria-hidden="true" />;
    case 'swarm':
      return <Network size={15} aria-hidden="true" />;
    case 'workflows':
      return <Workflow size={15} aria-hidden="true" />;
    case 'benchmarks':
      return <Award size={15} aria-hidden="true" />;
    case 'verification':
      return <FileCheck2 size={15} aria-hidden="true" />;
    case 'workspaces':
      return <GitBranch size={15} aria-hidden="true" />;
    case 'memory':
      return <Database size={15} aria-hidden="true" />;
    case 'skills':
      return <Boxes size={15} aria-hidden="true" />;
    case 'budget':
      return <DollarSign size={15} aria-hidden="true" />;
    case 'logs':
      return <ScrollText size={15} aria-hidden="true" />;
    case 'settings':
      return <Settings size={15} aria-hidden="true" />;
  }
}

export function App(props: AppProps): ReactElement {
  const client = useMemo(() => props.apiClient ?? new StudioApiClient(), [props.apiClient]);
  const snap = props.initialSnapshot;

  const [activeView, setActiveView] = useState<ForgeViewKey>(snap?.activeView ?? 'overview');
  const [theme, setTheme] = useState<StudioTheme>(() => snap?.theme ?? readPersistedTheme());
  const [defaultRoutingPolicy, setDefaultRoutingPolicy] = useState<RoutingPolicyName>(() =>
    readPersistedRoutingPolicy(),
  );
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  // Global search & modals
  const [globalQuery, setGlobalQuery] = useState('');
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [authErrorMessage, setAuthErrorMessage] = useState<string | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  // Live backend state
  const [loading, setLoading] = useState<boolean>(!snap && !props.disableAutoBootstrap);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [sseState, setSseState] = useState<SseConnectionState>('connecting');
  const [liveEvents, setLiveEvents] = useState<readonly EventRecord[]>([]);

  const [overview, setOverview] = useState<StudioOverviewData | null>(snap?.overview ?? null);
  const [projects, setProjects] = useState<readonly NormalizedProjectRecord[]>(
    snap?.projects ?? [],
  );
  const [agents, setAgents] = useState<StudioAgentsPayload | null>(snap?.agents ?? null);
  const [probes, setProbes] = useState<StudioAdapterProbesPayload | null>(snap?.probes ?? null);
  const [runs, setRuns] = useState<readonly StudioRunSummary[]>(snap?.runs ?? []);
  const [tasks, setTasks] = useState<readonly Task[]>(snap?.tasks ?? []);
  const [swarm, setSwarm] = useState<StudioSwarmData | null>(snap?.swarm ?? null);
  const [workflows, setWorkflows] = useState<readonly WorkflowDefinition[]>(
    snap?.workflows ?? [],
  );
  const [benchmarks, setBenchmarks] = useState<StudioBenchmarksPayload | null>(
    snap?.benchmarks ?? null,
  );
  const [verifications, setVerifications] = useState<readonly StudioVerificationRecord[]>(
    snap?.verifications ?? [],
  );
  const [workspaces, setWorkspaces] = useState<StudioWorkspacesPayload | null>(
    snap?.workspaces ?? null,
  );
  const [memories, setMemories] = useState<readonly NormalizedMemoryItem[]>(snap?.memories ?? []);
  const [handoffs, setHandoffs] = useState<readonly HandoffPackage[]>(snap?.handoffs ?? []);
  const [skills, setSkills] = useState<readonly StudioInstalledSkill[]>(snap?.skills ?? []);
  const [budget, setBudget] = useState<StudioBudgetPayload | null>(snap?.budget ?? null);
  const [ledger, setLedger] = useState<readonly BudgetLedgerEntry[]>(snap?.ledger ?? []);
  const [approvals, setApprovals] = useState<readonly NormalizedApprovalRecord[]>(
    snap?.approvals ?? [],
  );
  const [eventsPayload, setEventsPayload] = useState<StudioEventsPayload | null>(
    snap?.eventsPayload ?? null,
  );
  const [settings, setSettings] = useState<StudioSettingsPayload | null>(snap?.settings ?? null);
  const [doctor, setDoctor] = useState<DoctorReport | null>(snap?.doctor ?? null);

  // Sub-view filters & transient UI states
  const [taskStateFilter, setTaskStateFilter] = useState<TaskState | 'ALL'>('ALL');
  const [taskRunFilter, setTaskRunFilter] = useState<string | 'ALL'>('ALL');
  const [selectedSwarmRunId, setSelectedSwarmRunId] = useState<string | null>(null);
  const [includeDemoBenchmarks, setIncludeDemoBenchmarks] = useState(false);
  const [benchmarkCatFilter, setBenchmarkCatFilter] = useState<BenchmarkCategory | 'ALL'>('ALL');
  const [memoryQuery, setMemoryQuery] = useState('');
  const [memoryCategory, setMemoryCategory] = useState<MemoryCategory | 'ALL'>('ALL');

  const selectedSwarmRunIdRef = useRef<string | null>(null);
  const swarmReqSeqRef = useRef<number>(0);
  const includeDemoBenchmarksRef = useRef<boolean>(false);
  const benchmarkCatFilterRef = useRef<BenchmarkCategory | 'ALL'>('ALL');
  const benchReqSeqRef = useRef<number>(0);
  const memoryQueryRef = useRef<string>('');
  const memoryCategoryRef = useRef<MemoryCategory | 'ALL'>('ALL');
  const memReqSeqRef = useRef<number>(0);

  selectedSwarmRunIdRef.current = selectedSwarmRunId;
  includeDemoBenchmarksRef.current = includeDemoBenchmarks;
  benchmarkCatFilterRef.current = benchmarkCatFilter;
  memoryQueryRef.current = memoryQuery;
  memoryCategoryRef.current = memoryCategory;
  const [lastSkillVerify, setLastSkillVerify] = useState<StudioSkillVerificationResult | null>(
    null,
  );
  const [lastLaunchSummary, setLastLaunchSummary] = useState<string | null>(null);

  // Busy indicators & Task Drawer
  const [actionBusy, setActionBusy] = useState(false);
  const [busyAgentId, setBusyAgentId] = useState<string | null>(null);
  const [probingAgents, setProbingAgents] = useState(false);
  const [busySkillId, setBusySkillId] = useState<string | null>(null);
  const [doctorBusy, setDoctorBusy] = useState(false);
  const [taskDetail, setTaskDetail] = useState<StudioTaskDetailData | null>(
    snap?.taskDetail ?? null,
  );
  const [taskDetailLoading, setTaskDetailLoading] = useState(false);

  useEffect(() => {
    applyThemeToDocument(theme);
  }, [theme]);

  const handleApiError = useCallback((err: unknown): void => {
    if (err instanceof StudioApiError && err.statusCode === 401) {
      setAuthErrorMessage(err.message);
      setAuthModalOpen(true);
      return;
    }
    setErrorBanner(err instanceof Error ? err.message : String(err));
  }, []);

  const refreshAllData = useCallback(
    async (opts?: { readonly silent?: boolean }): Promise<boolean> => {
      if (!opts?.silent) {
        setLoading(true);
      }
      setErrorBanner(null);

      const swarmSeq = ++swarmReqSeqRef.current;
      const benchSeq = ++benchReqSeqRef.current;
      const memSeq = ++memReqSeqRef.current;
      const activeSwarmRunId = selectedSwarmRunIdRef.current ?? undefined;
      const activeIncludeDemo = includeDemoBenchmarksRef.current;
      const activeBenchCat = benchmarkCatFilterRef.current;
      const activeMemQ = memoryQueryRef.current.trim();
      const activeMemCat = memoryCategoryRef.current;

      try {
        const [
          ovRes,
          projRes,
          agRes,
          runsRes,
          tasksRes,
          swarmRes,
          wfRes,
          benchRes,
          verRes,
          wsRes,
          memRes,
          hofRes,
          skRes,
          budRes,
          ledRes,
          apprRes,
          evtRes,
          setRes,
          docRes,
        ] = await Promise.all([
          client.getOverview(),
          client.getProjects(),
          client.getAgents(true),
          client.listRuns(),
          client.listTasks(),
          client.getSwarm(activeSwarmRunId),
          client.listWorkflows(),
          client.getBenchmarks({
            includeDemo: activeIncludeDemo,
            ...(activeBenchCat !== 'ALL' ? { category: activeBenchCat } : {}),
          }),
          client.listVerifications(),
          client.getWorkspaces(),
          client.listMemory({
            ...(activeMemQ ? { query: activeMemQ } : {}),
            ...(activeMemCat !== 'ALL' ? { category: activeMemCat } : {}),
          }),
          client.listHandoffs(),
          client.listSkills(),
          client.getBudget(),
          client.listBudgetLedger(),
          client.listApprovals(),
          client.listEvents({ limit: 200 }),
          client.getSettings(),
          client.getDoctor(),
        ]);

        // Auto-seed default neutral profiles & built-in skills on brand-new unseeded DBs
        let finalAgents = agRes;
        if (agRes.profiles.length === 0) {
          const seededProfiles = await client.seedDefaultAgents(true);
          finalAgents = { ...agRes, profiles: seededProfiles };
        }

        let finalSkills = skRes;
        if (skRes.length === 0) {
          await client.updateSkill({ action: 'seed' });
          finalSkills = await client.listSkills();
        }

        setOverview(ovRes);
        setProjects(projRes);
        setAgents(finalAgents);
        setRuns(runsRes);
        setTasks(tasksRes);
        if (swarmSeq === swarmReqSeqRef.current) {
          setSwarm(swarmRes);
        }
        setWorkflows(wfRes);
        if (benchSeq === benchReqSeqRef.current) {
          setBenchmarks(benchRes);
        }
        setVerifications(verRes);
        setWorkspaces(wsRes);
        if (memSeq === memReqSeqRef.current) {
          setMemories(memRes);
        }
        setHandoffs(hofRes);
        setSkills(finalSkills);
        setBudget(budRes);
        setLedger(ledRes);
        setApprovals(apprRes);
        setEventsPayload(evtRes);
        setSettings(setRes);
        setDoctor(docRes);
        setAuthModalOpen(false);
        return true;
      } catch (err: unknown) {
        handleApiError(err);
        return false;
      } finally {
        setLoading(false);
      }
    },
    [client, handleApiError],
  );

  const refreshAllDataRef = useRef(refreshAllData);
  refreshAllDataRef.current = refreshAllData;

  // Initial bootstrap + SSE connection
  useEffect(() => {
    if (props.disableAutoBootstrap) return;
    let disconnectSse: (() => void) | null = null;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;

    const boot = async (): Promise<void> => {
      try {
        await client.bootstrapSessionFromWindow();
      } catch {
        // Proceed to normal fetch check
      }
      const okBoot = await refreshAllDataRef.current();
      if (!okBoot || cancelled) return;

      disconnectSse = client.connectEventStream({
        onStateChange: (st) => {
          if (!cancelled) setSseState(st);
        },
        onEvent: (evt) => {
          if (cancelled) return;
          setLiveEvents((prev) => {
            if (prev.some((x) => x.seq === evt.seq)) return prev;
            return [evt, ...prev].slice(0, 150);
          });
          if (refreshTimer === null) {
            refreshTimer = setTimeout(() => {
              refreshTimer = null;
              void refreshAllDataRef.current({ silent: true });
            }, 350);
          }
        },
      });
    };

    void boot();

    return () => {
      cancelled = true;
      if (refreshTimer) clearTimeout(refreshTimer);
      disconnectSse?.();
    };
  }, [client, props.disableAutoBootstrap]);

  // Global keyboard shortcuts: Ctrl+K / Cmd+K, '/', '?', Escape
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandPaletteOpen((prev) => !prev);
        return;
      }
      if (e.key === 'Escape') {
        setCommandPaletteOpen(false);
        setShortcutsOpen(false);
        setTaskDetail(null);
        return;
      }
      const target = e.target as HTMLElement | null;
      const isEditable =
        target !== null &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);
      if (isEditable) return;

      if (e.key === '/') {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (e.key === '?') {
        e.preventDefault();
        setShortcutsOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const handleToggleTheme = useCallback((): void => {
    setTheme((prev) => toggleStudioTheme(prev));
  }, []);

  const handleNavigate = useCallback((view: ForgeViewKey, stateFilter?: TaskState): void => {
    setActiveView(view);
    setMobileNavOpen(false);
    if (stateFilter) {
      setTaskStateFilter(stateFilter);
    }
  }, []);

  const handleInspectTask = useCallback(
    async (taskId: string): Promise<void> => {
      setTaskDetailLoading(true);
      try {
        const detail = await client.getTaskDetail(taskId);
        setTaskDetail(detail);
      } catch (err: unknown) {
        handleApiError(err);
      } finally {
        setTaskDetailLoading(false);
      }
    },
    [client, handleApiError],
  );

  const handleLaunchRun = useCallback(
    async (input: StartOrPlanRunInput): Promise<void> => {
      setActionBusy(true);
      setErrorBanner(null);
      try {
        const res = await client.startOrPlanRun(input);
        const missionObj =
          res['mission'] !== null && typeof res['mission'] === 'object'
            ? (res['mission'] as Record<string, unknown>)
            : null;
        const wfRunId = String(
          missionObj?.['workflowRunId'] ?? res['workflowRunId'] ?? 'completed',
        );
        const statusStr = String(
          missionObj?.['status'] ?? res['status'] ?? (input.mode === 'plan' ? 'PLANNED' : 'COMPLETED'),
        );
        const verStr =
          typeof missionObj?.['verificationLevel'] === 'string'
            ? ` (${missionObj['verificationLevel']})`
            : '';
        setLastLaunchSummary(`Run ${wfRunId} → ${statusStr}${verStr}`);
        await refreshAllData({ silent: true });
      } catch (err: unknown) {
        handleApiError(err);
      } finally {
        setActionBusy(false);
      }
    },
    [client, handleApiError, refreshAllData],
  );

  const handleApproveDecision = useCallback(
    async (
      taskId: string,
      decision: 'APPROVE' | 'REWORK' | 'DENY',
      note?: string,
    ): Promise<void> => {
      setActionBusy(true);
      try {
        await client.approveTask(taskId, decision, note, true);
        if (taskDetail?.task.id === taskId) {
          const refreshed = await client.getTaskDetail(taskId);
          setTaskDetail(refreshed);
        }
        await refreshAllData({ silent: true });
      } catch (err: unknown) {
        handleApiError(err);
      } finally {
        setActionBusy(false);
      }
    },
    [client, handleApiError, refreshAllData, taskDetail?.task.id],
  );

  const handleCancelTask = useCallback(
    async (taskId: string): Promise<void> => {
      setActionBusy(true);
      try {
        await client.cancelTask(taskId, true);
        if (taskDetail?.task.id === taskId) {
          const refreshed = await client.getTaskDetail(taskId);
          setTaskDetail(refreshed);
        }
        await refreshAllData({ silent: true });
      } catch (err: unknown) {
        handleApiError(err);
      } finally {
        setActionBusy(false);
      }
    },
    [client, handleApiError, refreshAllData, taskDetail?.task.id],
  );

  const handleRequeueTask = useCallback(
    async (taskId: string): Promise<void> => {
      setActionBusy(true);
      try {
        await client.requeueTask(taskId, true);
        if (taskDetail?.task.id === taskId) {
          const refreshed = await client.getTaskDetail(taskId);
          setTaskDetail(refreshed);
        }
        await refreshAllData({ silent: true });
      } catch (err: unknown) {
        handleApiError(err);
      } finally {
        setActionBusy(false);
      }
    },
    [client, handleApiError, refreshAllData, taskDetail?.task.id],
  );

  const commandActions: readonly CommandPaletteAction[] = useMemo(() => {
    const navActions: CommandPaletteAction[] = STUDIO_VIEWS.map((v) => ({
      id: `nav-${v.key}`,
      label: `Go to ${v.label}`,
      category: 'Navigation',
      keywords: [v.key, v.label, v.group, v.description],
      ...(v.shortcutHint ? { shortcut: v.shortcutHint } : {}),
      onSelect: () => handleNavigate(v.key),
    }));

    return [
      ...navActions,
      {
        id: 'act-toggle-theme',
        label: `Switch to ${theme === 'light' ? 'Dark' : 'Light'} Theme`,
        category: 'Theme',
        keywords: ['theme', 'dark', 'light', 'argon', 'lumina'],
        onSelect: handleToggleTheme,
      },
      {
        id: 'act-refresh',
        label: 'Refresh Control-Plane Telemetry',
        category: 'Quick Action',
        keywords: ['refresh', 'reload', 'sync', 'sqlite'],
        onSelect: () => {
          void refreshAllData();
        },
      },
      {
        id: 'act-shortcuts',
        label: 'Show Keyboard Shortcuts Reference',
        category: 'Quick Action',
        keywords: ['help', 'keyboard', 'shortcuts'],
        shortcut: '?',
        onSelect: () => setShortcutsOpen(true),
      },
    ];
  }, [handleNavigate, handleToggleTheme, refreshAllData, theme]);

  const currentViewMeta = VIEW_BY_KEY[activeView];
  const groups = ['Control Plane', 'Execution & Quality', 'Governance & State'] as const;

  return (
    <div className="flex h-screen w-full overflow-hidden">
      {/* Sidebar Navigation */}
      <aside
        aria-label="Forge Studio Primary Navigation"
        style={{
          backgroundColor: 'var(--nf-bg-surface)',
          borderColor: 'var(--nf-border)',
        }}
        className={`${
          mobileNavOpen ? 'fixed inset-y-0 left-0 z-40 flex' : 'hidden lg:flex'
        } w-64 shrink-0 flex-col border-r`}
      >
        <div
          style={{ borderColor: 'var(--nf-border)' }}
          className="flex h-14 items-center justify-between border-b px-4"
        >
          <div className="flex items-center gap-2.5">
            <div
              style={{ backgroundColor: 'var(--nf-accent-azure)' }}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-xs font-bold text-white"
            >
              NF
            </div>
            <div>
              <div className="text-sm font-bold tracking-tight">NexaForge Studio</div>
              <div style={{ color: 'var(--nf-ink-muted)' }} className="nf-mono text-[10px]">
                LOCAL CONTROL PLANE
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setMobileNavOpen(false)}
            aria-label="Close Navigation Menu"
            className="nf-btn p-1 lg:hidden"
          >
            <X size={14} />
          </button>
        </div>

        <nav className="flex-1 overflow-y-auto px-2.5 py-3 space-y-4">
          {groups.map((grp) => (
            <div key={grp}>
              <div
                style={{ color: 'var(--nf-ink-muted)' }}
                className="px-2.5 pb-1.5 text-[10px] font-semibold uppercase tracking-wider"
              >
                {grp}
              </div>
              <div className="space-y-0.5">
                {STUDIO_VIEWS.filter((v) => v.group === grp).map((view) => {
                  const isActive = activeView === view.key;
                  return (
                    <button
                      key={view.key}
                      type="button"
                      data-testid={`nav-${view.key}`}
                      aria-current={isActive ? 'page' : undefined}
                      onClick={() => handleNavigate(view.key)}
                      className={`nf-focus-ring flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left text-xs font-medium transition ${
                        isActive ? 'nf-active-rail font-semibold' : 'hover:opacity-85'
                      }`}
                    >
                      <span className="flex items-center gap-2.5">
                        {renderNavIcon(view.key)}
                        <span>{view.label}</span>
                      </span>
                      {view.key === 'tasks' && (overview?.pendingApprovalsCount ?? 0) > 0 ? (
                        <StatusBadge
                          label={String(overview?.pendingApprovalsCount)}
                          tone="amber"
                          mono
                        />
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>

        <div
          style={{ borderColor: 'var(--nf-border)', color: 'var(--nf-ink-muted)' }}
          className="border-t px-4 py-3 text-[11px] nf-mono flex items-center justify-between"
        >
          <span>127.0.0.1 LOOPBACK</span>
          <span>v0.4.0</span>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* Sticky Argon Lumina Glass Header */}
        <header className="nf-glass-header flex h-14 shrink-0 items-center justify-between gap-3 px-4 lg:px-6">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Open Navigation Menu"
              className="nf-btn p-1.5 lg:hidden"
            >
              <Menu size={15} />
            </button>
            <div className="truncate">
              <h1 className="truncate text-sm font-semibold tracking-tight">
                {currentViewMeta.label}
              </h1>
            </div>
          </div>

          {/* Search & Header Controls */}
          <div className="flex items-center gap-2">
            <div className="relative hidden sm:block">
              <Search
                size={13}
                style={{ color: 'var(--nf-ink-muted)' }}
                className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2"
              />
              <input
                ref={searchInputRef}
                type="search"
                value={globalQuery}
                onChange={(e) => setGlobalQuery(e.target.value)}
                placeholder="Search (/ to focus)…"
                aria-label="Global Studio Search"
                data-testid="global-search-input"
                style={{ paddingLeft: '2.125rem' }}
                className="nf-input w-44 pl-8 lg:w-60"
              />
            </div>

            <button
              type="button"
              data-testid="open-command-palette"
              onClick={() => setCommandPaletteOpen(true)}
              aria-label="Open Command Palette"
              className="nf-btn"
            >
              <Command size={13} />
              <span className="hidden md:inline">Palette</span>
              <kbd
                style={{
                  backgroundColor: 'var(--nf-bg-muted)',
                  borderColor: 'var(--nf-border-strong)',
                }}
                className="nf-mono hidden rounded border px-1 text-[10px] md:inline"
              >
                Ctrl+K
              </kbd>
            </button>

            <div className="hidden xl:flex items-center gap-1.5">
              <Activity
                size={13}
                style={{
                  color:
                    sseState === 'connected'
                      ? 'var(--nf-accent-emerald)'
                      : 'var(--nf-accent-amber)',
                }}
              />
              <StatusBadge
                label={sseState === 'connected' ? 'SSE LIVE' : `SSE ${sseState.toUpperCase()}`}
                tone={sseState === 'connected' ? 'emerald' : 'amber'}
                mono
              />
            </div>

            <button
              type="button"
              data-testid="theme-toggle"
              onClick={handleToggleTheme}
              aria-label="Toggle Light and Dark Theme"
              title={`Switch to ${theme === 'light' ? 'Dark' : 'Light'} mode`}
              className="nf-btn"
            >
              {theme === 'light' ? <Moon size={14} /> : <Sun size={14} />}
              <span className="hidden sm:inline">{theme === 'light' ? 'Dark' : 'Light'}</span>
            </button>

            <button
              type="button"
              onClick={() => setShortcutsOpen(true)}
              aria-label="Keyboard Shortcuts Help"
              title="Keyboard Shortcuts (?)"
              className="nf-btn px-2"
            >
              <HelpCircle size={14} />
            </button>

            <button
              type="button"
              onClick={() => void refreshAllData()}
              aria-label="Refresh Studio Data"
              title="Refresh Studio Data"
              className="nf-btn px-2"
            >
              <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            </button>
          </div>
        </header>

        {/* Main Scrollable Viewport */}
        <main className="flex-1 overflow-y-auto px-4 py-5 lg:px-6">
          <div className="mx-auto max-w-7xl space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p style={{ color: 'var(--nf-ink-muted)' }} className="text-xs">
                {currentViewMeta.description}
              </p>
              <GlobalSearchChip query={globalQuery} onClear={() => setGlobalQuery('')} />
            </div>

            {errorBanner ? (
              <ErrorBanner
                message={errorBanner}
                onRetry={() => {
                  void refreshAllData();
                }}
              />
            ) : null}

            {activeView === 'overview' ? (
              <OverviewView
                overview={overview}
                workflows={workflows}
                defaultRoutingPolicy={defaultRoutingPolicy}
                globalQuery={globalQuery}
                busy={actionBusy}
                onNavigate={handleNavigate}
                onLaunchRun={handleLaunchRun}
              />
            ) : null}

            {activeView === 'projects' ? (
              <ProjectsView
                projects={projects}
                workspaces={workspaces}
                settings={settings}
                globalQuery={globalQuery}
                onRefresh={() => {
                  void refreshAllData();
                }}
              />
            ) : null}

            {activeView === 'agents' ? (
              <AgentFleetView
                agentsData={agents}
                probesData={probes}
                globalQuery={globalQuery}
                busyAgentId={busyAgentId}
                probing={probingAgents}
                onToggleAgent={async (agentId, enabled) => {
                  setBusyAgentId(agentId);
                  try {
                    await client.toggleAgent(agentId, enabled);
                    const updatedAgents = await client.getAgents(true);
                    setAgents(updatedAgents);
                    const updatedOv = await client.getOverview();
                    setOverview(updatedOv);
                  } catch (err: unknown) {
                    handleApiError(err);
                  } finally {
                    setBusyAgentId(null);
                  }
                }}
                onSeedAgents={async () => {
                  try {
                    await client.seedDefaultAgents(true);
                    const updatedAgents = await client.getAgents(true);
                    setAgents(updatedAgents);
                  } catch (err: unknown) {
                    handleApiError(err);
                  }
                }}
                onProbeAgents={async () => {
                  setProbingAgents(true);
                  try {
                    const res = await client.probeAgents();
                    setProbes(res);
                  } catch (err: unknown) {
                    handleApiError(err);
                  } finally {
                    setProbingAgents(false);
                  }
                }}
              />
            ) : null}

            {activeView === 'tasks' ? (
              <TaskBoardView
                tasks={tasks}
                runs={runs}
                stateFilter={taskStateFilter}
                runFilter={taskRunFilter}
                globalQuery={globalQuery}
                actionBusy={actionBusy}
                onStateFilterChange={setTaskStateFilter}
                onRunFilterChange={setTaskRunFilter}
                onInspectTask={(tid) => {
                  void handleInspectTask(tid);
                }}
                onApproveDecision={(tid, dec) => handleApproveDecision(tid, dec)}
                onCancelTask={handleCancelTask}
                onRequeueTask={handleRequeueTask}
              />
            ) : null}

            {activeView === 'swarm' ? (
              <SwarmMonitorView
                swarm={swarm}
                runs={runs}
                agentsData={agents}
                approvals={approvals}
                ledger={ledger}
                liveEvents={liveEvents}
                selectedRunId={selectedSwarmRunId}
                actionBusy={actionBusy}
                onSelectRun={(runId) => {
                  selectedSwarmRunIdRef.current = runId;
                  setSelectedSwarmRunId(runId);
                  const reqSeq = ++swarmReqSeqRef.current;
                  void client
                    .getSwarm(runId)
                    .then((res) => {
                      if (reqSeq === swarmReqSeqRef.current) {
                        setSwarm(res);
                      }
                    })
                    .catch(handleApiError);
                }}
                onInspectTask={(tid) => {
                  void handleInspectTask(tid);
                }}
                onExplainRoute={async (tid): Promise<RoutingDecision | null> => {
                  try {
                    return await client.explainTaskRouting(tid);
                  } catch (err: unknown) {
                    handleApiError(err);
                    return null;
                  }
                }}
                onApproveDecision={(tid, dec) => handleApproveDecision(tid, dec)}
                onCancelRun={async (runId) => {
                  setActionBusy(true);
                  try {
                    await client.cancelRun(runId);
                    await refreshAllData({ silent: true });
                  } catch (err: unknown) {
                    handleApiError(err);
                  } finally {
                    setActionBusy(false);
                  }
                }}
                onResumeRun={async (runId) => {
                  setActionBusy(true);
                  try {
                    await client.resumeRun(runId);
                    await refreshAllData({ silent: true });
                  } catch (err: unknown) {
                    handleApiError(err);
                  } finally {
                    setActionBusy(false);
                  }
                }}
                onExportRun={async (runId) => {
                  setActionBusy(true);
                  try {
                    await client.exportRunAudit(runId);
                  } catch (err: unknown) {
                    handleApiError(err);
                  } finally {
                    setActionBusy(false);
                  }
                }}
              />
            ) : null}

            {activeView === 'workflows' ? (
              <WorkflowBuilderView
                workflows={workflows}
                defaultRoutingPolicy={defaultRoutingPolicy}
                globalQuery={globalQuery}
                busy={actionBusy}
                lastLaunchSummary={lastLaunchSummary}
                onLaunchWorkflow={handleLaunchRun}
                onNavigate={handleNavigate}
              />
            ) : null}

            {activeView === 'benchmarks' ? (
              <BenchmarkView
                benchmarks={benchmarks}
                includeDemo={includeDemoBenchmarks}
                categoryFilter={benchmarkCatFilter}
                globalQuery={globalQuery}
                onToggleDemo={(inc) => {
                  includeDemoBenchmarksRef.current = inc;
                  setIncludeDemoBenchmarks(inc);
                  const reqSeq = ++benchReqSeqRef.current;
                  void client
                    .getBenchmarks({
                      includeDemo: inc,
                      ...(benchmarkCatFilterRef.current !== 'ALL'
                        ? { category: benchmarkCatFilterRef.current }
                        : {}),
                    })
                    .then((res) => {
                      if (reqSeq === benchReqSeqRef.current) setBenchmarks(res);
                    })
                    .catch(handleApiError);
                }}
                onCategoryChange={(cat) => {
                  benchmarkCatFilterRef.current = cat;
                  setBenchmarkCatFilter(cat);
                  const reqSeq = ++benchReqSeqRef.current;
                  void client
                    .getBenchmarks({
                      includeDemo: includeDemoBenchmarksRef.current,
                      ...(cat !== 'ALL' ? { category: cat } : {}),
                    })
                    .then((res) => {
                      if (reqSeq === benchReqSeqRef.current) setBenchmarks(res);
                    })
                    .catch(handleApiError);
                }}
              />
            ) : null}

            {activeView === 'verification' ? (
              <VerificationCenterView
                verifications={verifications}
                tasks={tasks}
                globalQuery={globalQuery}
                onInspectTask={(tid) => {
                  void handleInspectTask(tid);
                }}
              />
            ) : null}

            {activeView === 'workspaces' ? (
              <GitWorkspacesView
                workspaces={workspaces}
                globalQuery={globalQuery}
                onRefresh={() => {
                  void client.getWorkspaces().then(setWorkspaces).catch(handleApiError);
                }}
              />
            ) : null}

            {activeView === 'memory' ? (
              <MemoryExplorerView
                memories={memories}
                handoffs={handoffs}
                searchQuery={memoryQuery}
                categoryFilter={memoryCategory}
                busy={actionBusy}
                onSearchChange={(qVal) => {
                  memoryQueryRef.current = qVal;
                  setMemoryQuery(qVal);
                  const reqSeq = ++memReqSeqRef.current;
                  void client
                    .listMemory({
                      ...(qVal.trim() ? { query: qVal.trim() } : {}),
                      ...(memoryCategoryRef.current !== 'ALL'
                        ? { category: memoryCategoryRef.current }
                        : {}),
                    })
                    .then((res) => {
                      if (reqSeq === memReqSeqRef.current) setMemories(res);
                    })
                    .catch(handleApiError);
                }}
                onCategoryChange={(cat) => {
                  memoryCategoryRef.current = cat;
                  setMemoryCategory(cat);
                  const reqSeq = ++memReqSeqRef.current;
                  void client
                    .listMemory({
                      ...(memoryQueryRef.current.trim()
                        ? { query: memoryQueryRef.current.trim() }
                        : {}),
                      ...(cat !== 'ALL' ? { category: cat } : {}),
                    })
                    .then((res) => {
                      if (reqSeq === memReqSeqRef.current) setMemories(res);
                    })
                    .catch(handleApiError);
                }}
                onExecuteSearch={async () => {
                  try {
                    const hits = await client.listMemory({
                      ...(memoryQuery.trim() ? { query: memoryQuery.trim() } : {}),
                      ...(memoryCategory !== 'ALL' ? { category: memoryCategory } : {}),
                    });
                    setMemories(hits);
                  } catch (err: unknown) {
                    handleApiError(err);
                  }
                }}
                onAddMemory={async (input) => {
                  setActionBusy(true);
                  try {
                    await client.addMemory(input);
                    const updated = await client.listMemory({
                      ...(memoryQuery.trim() ? { query: memoryQuery.trim() } : {}),
                      ...(memoryCategory !== 'ALL' ? { category: memoryCategory } : {}),
                    });
                    setMemories(updated);
                  } catch (err: unknown) {
                    handleApiError(err);
                  } finally {
                    setActionBusy(false);
                  }
                }}
                onDeleteMemory={async (memoryId) => {
                  setActionBusy(true);
                  try {
                    await client.deleteMemory(memoryId);
                    const updated = await client.listMemory({
                      ...(memoryQuery.trim() ? { query: memoryQuery.trim() } : {}),
                      ...(memoryCategory !== 'ALL' ? { category: memoryCategory } : {}),
                    });
                    setMemories(updated);
                  } catch (err: unknown) {
                    handleApiError(err);
                  } finally {
                    setActionBusy(false);
                  }
                }}
              />
            ) : null}

            {activeView === 'skills' ? (
              <SkillsRegistryView
                skills={skills}
                lastVerifyResult={lastSkillVerify}
                globalQuery={globalQuery}
                busySkillId={busySkillId}
                onVerifySkill={async (skillId) => {
                  setBusySkillId(skillId);
                  try {
                    const res = await client.verifySkill(skillId);
                    setLastSkillVerify(res);
                  } catch (err: unknown) {
                    handleApiError(err);
                  } finally {
                    setBusySkillId(null);
                  }
                }}
                onToggleSkill={async (skillId, enabled) => {
                  setBusySkillId(skillId);
                  try {
                    await client.updateSkill({
                      skillId,
                      action: enabled ? 'enable' : 'disable',
                      enabled,
                    });
                    const updated = await client.listSkills();
                    setSkills(updated);
                  } catch (err: unknown) {
                    handleApiError(err);
                  } finally {
                    setBusySkillId(null);
                  }
                }}
                onSeedSkills={async () => {
                  try {
                    await client.updateSkill({ action: 'seed' });
                    const updated = await client.listSkills();
                    setSkills(updated);
                  } catch (err: unknown) {
                    handleApiError(err);
                  }
                }}
              />
            ) : null}

            {activeView === 'budget' ? (
              <BudgetAnalyticsView
                budget={budget}
                ledger={ledger}
                busy={actionBusy}
                onSavePolicy={async (input) => {
                  setActionBusy(true);
                  try {
                    await client.updateBudgetPolicy(input);
                    const [bud, led] = await Promise.all([
                      client.getBudget(),
                      client.listBudgetLedger(),
                    ]);
                    setBudget(bud);
                    setLedger(led);
                  } catch (err: unknown) {
                    handleApiError(err);
                  } finally {
                    setActionBusy(false);
                  }
                }}
              />
            ) : null}

            {activeView === 'logs' ? (
              <ExecutionLogsView
                eventsPayload={eventsPayload}
                liveEvents={liveEvents}
                runs={runs}
                globalQuery={globalQuery}
                onRefresh={() => {
                  void client
                    .listEvents({ limit: 200 })
                    .then(setEventsPayload)
                    .catch(handleApiError);
                }}
              />
            ) : null}

            {activeView === 'settings' ? (
              <SettingsView
                settings={settings}
                doctor={doctor}
                theme={theme}
                defaultRoutingPolicy={defaultRoutingPolicy}
                doctorBusy={doctorBusy}
                onToggleTheme={handleToggleTheme}
                onChangeDefaultPolicy={(pol) => {
                  setDefaultRoutingPolicy(pol);
                  persistRoutingPolicy(pol);
                }}
                onRunDoctor={async () => {
                  setDoctorBusy(true);
                  try {
                    const rep = await client.getDoctor();
                    setDoctor(rep);
                  } catch (err: unknown) {
                    handleApiError(err);
                  } finally {
                    setDoctorBusy(false);
                  }
                }}
              />
            ) : null}
          </div>
        </main>
      </div>

      {/* Modals & Drawers */}
      <CommandPaletteModal
        open={commandPaletteOpen}
        actions={commandActions}
        onClose={() => setCommandPaletteOpen(false)}
      />
      <ShortcutsHelpModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
      <AuthSessionModal
        open={authModalOpen}
        errorMessage={authErrorMessage}
        onClose={() => setAuthModalOpen(false)}
        onAuthenticate={async (token) => {
          try {
            await client.exchangeSessionToken(token);
            setAuthModalOpen(false);
            setAuthErrorMessage(null);
            await refreshAllData();
          } catch (err: unknown) {
            setAuthErrorMessage(err instanceof Error ? err.message : String(err));
          }
        }}
      />
      <TaskDetailDrawer
        detail={taskDetail}
        loading={taskDetailLoading}
        actionBusy={actionBusy}
        onClose={() => setTaskDetail(null)}
        onApproveDecision={handleApproveDecision}
        onCancelTask={handleCancelTask}
        onRequeueTask={handleRequeueTask}
      />
    </div>
  );
}
