// SPDX-License-Identifier: Apache-2.0
import { useState, type ReactElement } from 'react';
import {
  Activity,
  CheckCircle2,
  Cpu,
  Download,
  FolderGit2,
  GitBranch,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Slash,
  Sliders,
  Sparkles,
  XCircle,
} from 'lucide-react';
import {
  ALL_ADAPTER_IDS,
  ALL_CAPABILITY_NAMES,
  ALL_TASK_STATES,
  ROUTING_POLICY_OPTIONS,
} from '../constants.js';
import {
  analyzeWorkflowDefinitionDag,
  buildVerificationLadderRows,
  computeDagLayout,
  computeIndependentVerificationRate,
  computeSwarmTaskDagLayout,
  filterTasks,
  formatTimestampShort,
  formatUsd,
  shortDigest,
} from '../normalizers.js';
import type {
  BudgetLedgerEntry,
  EventRecord,
  ForgeViewKey,
  NormalizedApprovalRecord,
  NormalizedProjectRecord,
  RoutingDecision,
  RoutingPolicyName,
  StartOrPlanRunInput,
  StudioAdapterProbesPayload,
  StudioAgentsPayload,
  StudioOverviewData,
  StudioRunSummary,
  StudioSettingsPayload,
  StudioSwarmData,
  StudioWorkspacesPayload,
  Task,
  TaskState,
  WorkflowDefinition,
} from '../types.js';
import {
  DagGraphCanvas,
  EmptyStateCard,
  MetricCard,
  MonoDigest,
  NonSandboxNoticeBanner,
  ProvenanceBadge,
  SectionCard,
  StatusBadge,
  VerificationLevelBadge,
} from '../components/Primitives.js';

// ============================================================================
// 1. Overview View
// ============================================================================

export function OverviewView(props: {
  readonly overview: StudioOverviewData | null;
  readonly workflows: readonly WorkflowDefinition[];
  readonly defaultRoutingPolicy: RoutingPolicyName;
  readonly globalQuery: string;
  readonly busy: boolean;
  readonly onNavigate: (view: ForgeViewKey, stateFilter?: TaskState) => void;
  readonly onLaunchRun: (input: StartOrPlanRunInput) => Promise<void>;
}): ReactElement {
  const [selectedTemplate, setSelectedTemplate] = useState<string>('software-development');
  const [customGoal, setCustomGoal] = useState<string>('');
  const [policy, setPolicy] = useState<RoutingPolicyName>(props.defaultRoutingPolicy);
  const [allowDirtyRepo, setAllowDirtyRepo] = useState<boolean>(true);

  const ov = props.overview;
  const verRate = computeIndependentVerificationRate(
    ov?.verificationCounts ?? {},
    ov?.taskCount ?? 0,
  );
  const ladderRows = buildVerificationLadderRows(ov?.verificationCounts ?? {});
  const q = props.globalQuery.trim().toLowerCase();
  const filteredRuns = (ov?.recentRuns ?? []).filter(
    (r) =>
      !q ||
      r.id.toLowerCase().includes(q) ||
      r.goal.toLowerCase().includes(q) ||
      (r.workflowId ?? '').toLowerCase().includes(q) ||
      r.status.toLowerCase().includes(q),
  );

  return (
    <div className="space-y-6" data-testid="view-overview">
      {/* Top KPI Grid */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <MetricCard
          label="Projects & Runs"
          value={`${String(ov?.projectCount ?? 0)} / ${String(ov?.runCount ?? 0)}`}
          detail={`${String(ov?.taskCount ?? 0)} total tasks · ${String(ov?.activeLeasesCount ?? 0)} active leases`}
          accent="azure"
          badge={<StatusBadge label="LOCAL WAL" tone="azure" mono />}
        />
        <MetricCard
          label="Independent Verification Rate"
          value={verRate.formattedPercent}
          detail={`${String(verRate.verifiedCount)} of ${String(ov?.taskCount ?? 0)} tasks at L3/L4`}
          accent="emerald"
          badge={<StatusBadge label="8-GATE" tone="emerald" mono />}
        />
        <MetricCard
          label="Healthy Agent Fleet"
          value={`${String(ov?.healthyAgentCount ?? 0)} / ${String(ov?.agentCount ?? 0)}`}
          detail={`${String(ov?.pendingApprovalsCount ?? 0)} pending approvals · ${String(ov?.memoryEntryCount ?? 0)} memories`}
          accent={(ov?.pendingApprovalsCount ?? 0) > 0 ? 'amber' : 'azure'}
          badge={
            (ov?.pendingApprovalsCount ?? 0) > 0 ? (
              <StatusBadge label={`${String(ov?.pendingApprovalsCount)} APPROVAL`} tone="amber" mono />
            ) : (
              <StatusBadge label="READY" tone="emerald" mono />
            )
          }
        />
        <MetricCard
          label="Accounted Spend"
          value={formatUsd(ov?.budgetSummary?.totalAccountedUsd ?? 0)}
          detail={`Measured ${formatUsd(ov?.budgetSummary?.measuredUsd ?? 0)} · Est ${formatUsd(ov?.budgetSummary?.estimatedUsd ?? 0)}`}
          accent={ov?.budgetSummary?.state === 'PAUSED_HARD_CAP' ? 'rose' : 'amber'}
          badge={<StatusBadge label={ov?.budgetSummary?.state ?? 'NO_CAP'} mono />}
        />
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Quick-Run Launcher */}
        <SectionCard
          title="Quick-Run Mission Launcher"
          subtitle="Dispatch a real multi-agent DAG workflow or ad-hoc engineering goal directly against the local repository."
          className="lg:col-span-5"
        >
          <form
            className="space-y-3 text-xs"
            onSubmit={(e) => {
              e.preventDefault();
              void props.onLaunchRun({
                mode: 'run',
                templateId: selectedTemplate || undefined,
                ...(customGoal.trim() ? { goal: customGoal.trim() } : {}),
                routingPolicy: policy,
                allowDirtyRepo,
              });
            }}
          >
            <label className="block font-medium">
              Workflow Template
              <select
                value={selectedTemplate}
                onChange={(e) => setSelectedTemplate(e.target.value)}
                aria-label="Quick Run Workflow Template"
                className="nf-input mt-1 w-full"
              >
                <option value="">(Custom Goal Decomposition)</option>
                {props.workflows.map((wf) => (
                  <option key={wf.id} value={wf.id}>
                    {wf.id} — {wf.title}
                  </option>
                ))}
              </select>
            </label>

            <label className="block font-medium">
              Mission Goal Override (Optional for Template)
              <input
                type="text"
                value={customGoal}
                onChange={(e) => setCustomGoal(e.target.value)}
                placeholder="e.g. Harden input validation and add regression tests"
                className="nf-input mt-1 w-full"
              />
            </label>

            <div className="grid grid-cols-2 gap-3">
              <label className="block font-medium">
                Routing Policy
                <select
                  value={policy}
                  onChange={(e) => setPolicy(e.target.value as RoutingPolicyName)}
                  aria-label="Quick Run Routing Policy"
                  className="nf-input mt-1 w-full"
                >
                  {ROUTING_POLICY_OPTIONS.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex items-center gap-2 pt-5 font-medium">
                <input
                  type="checkbox"
                  checked={allowDirtyRepo}
                  onChange={(e) => setAllowDirtyRepo(e.target.checked)}
                />
                Allow dirty worktree
              </label>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <button
                type="button"
                onClick={() => props.onNavigate('workflows')}
                className="nf-btn"
              >
                <Sliders size={13} />
                Open Full Builder
              </button>
              <button
                type="submit"
                disabled={props.busy || (!selectedTemplate && !customGoal.trim())}
                className="nf-btn nf-btn-primary"
              >
                <Play size={13} />
                {props.busy ? 'Dispatching…' : 'Launch Run'}
              </button>
            </div>
          </form>
        </SectionCard>

        {/* 13-State Task Lifecycle Matrix */}
        <SectionCard
          title="13-State Deterministic Task Matrix"
          subtitle="Click any canonical state cell to inspect matching tasks on the Task Board."
          className="lg:col-span-7"
        >
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
            {ALL_TASK_STATES.map((st) => {
              const cnt = ov?.taskStateCounts[st] ?? 0;
              return (
                <button
                  key={st}
                  type="button"
                  onClick={() => props.onNavigate('tasks', st)}
                  style={{
                    backgroundColor: 'var(--nf-bg-muted)',
                    borderColor: cnt > 0 ? 'var(--nf-border-strong)' : 'var(--nf-border)',
                  }}
                  className="nf-focus-ring min-w-0 overflow-hidden flex flex-col items-start justify-between rounded-lg border p-2.5 text-left transition hover:opacity-90"
                >
                  <StatusBadge label={st} mono />
                  <span className="nf-tabular mt-2 text-lg font-bold">{String(cnt)}</span>
                </button>
              );
            })}
          </div>
        </SectionCard>
      </div>

      {/* Verification Ladder + Recent Runs */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <SectionCard
          title="5-Level Verification Evidence Ladder"
          subtitle="Levels are strictly ordered and never conflated: L0–L2 do not satisfy independent verification."
          className="lg:col-span-5"
        >
          <div className="space-y-2.5 text-xs">
            {ladderRows.map((row) => (
              <div
                key={row.level}
                style={{
                  backgroundColor: 'var(--nf-bg-muted)',
                  borderColor: 'var(--nf-border)',
                }}
                className="rounded-lg border p-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <VerificationLevelBadge level={row.level} />
                  <span className="nf-mono font-bold">{String(row.count)} tasks</span>
                </div>
                <p style={{ color: 'var(--nf-ink-muted)' }} className="mt-1 text-[11px]">
                  {row.description}
                </p>
              </div>
            ))}
          </div>
        </SectionCard>

        <SectionCard
          title="Recent Workflow Runs & Event Chain Integrity"
          subtitle={
            ov
              ? `SHA-256 Event Chain seq #${String(ov.eventChain.head.seq)} (${ov.eventChain.valid ? 'VALID' : 'BROKEN'})`
              : 'Loading run history…'
          }
          actions={
            ov ? (
              <MonoDigest value={ov.eventChain.head.hash} prefix={`seq#${String(ov.eventChain.head.seq)}`} />
            ) : null
          }
          className="lg:col-span-7"
        >
          {filteredRuns.length === 0 ? (
            <EmptyStateCard
              title="No Workflow Runs Recorded Yet"
              description="Use the Quick-Run Mission Launcher or Workflow Builder to plan and execute your first verified multi-agent run."
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr style={{ color: 'var(--nf-ink-muted)', borderColor: 'var(--nf-border)' }} className="border-b">
                    <th className="pb-2 font-medium">Run ID</th>
                    <th className="pb-2 font-medium">Workflow / Goal</th>
                    <th className="pb-2 font-medium">Status</th>
                    <th className="pb-2 font-medium">Progress</th>
                    <th className="pb-2 font-medium">Started</th>
                  </tr>
                </thead>
                <tbody className="divide-y" style={{ borderColor: 'var(--nf-border)' }}>
                  {filteredRuns.map((run) => (
                    <tr key={run.id} className="hover:opacity-90">
                      <td className="py-2.5 pr-2">
                        <button
                          type="button"
                          onClick={() => props.onNavigate('swarm')}
                          className="nf-mono underline decoration-dotted"
                        >
                          {shortDigest(run.id, 14)}
                        </button>
                      </td>
                      <td className="py-2.5 pr-2">
                        <div className="font-medium">{run.workflowId ?? 'custom-plan'}</div>
                        <div style={{ color: 'var(--nf-ink-muted)' }} className="max-w-xs truncate">
                          {run.goal}
                        </div>
                      </td>
                      <td className="py-2.5 pr-2">
                        <StatusBadge label={run.status} mono />
                      </td>
                      <td className="nf-mono py-2.5 pr-2">
                        {String(run.completedCount)}/{String(run.taskTotal)}
                      </td>
                      <td style={{ color: 'var(--nf-ink-muted)' }} className="nf-mono py-2.5">
                        {formatTimestampShort(run.startedAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </SectionCard>
      </div>
    </div>
  );
}

// ============================================================================
// 2. Projects View
// ============================================================================

export function ProjectsView(props: {
  readonly projects: readonly NormalizedProjectRecord[];
  readonly workspaces: StudioWorkspacesPayload | null;
  readonly settings: StudioSettingsPayload | null;
  readonly globalQuery: string;
  readonly onRefresh: () => void;
}): ReactElement {
  const ws = props.workspaces?.workspace ?? null;
  const iso = props.workspaces?.isolation ?? props.settings?.isolation ?? null;
  const q = props.globalQuery.trim().toLowerCase();
  const filtered = props.projects.filter(
    (p) =>
      !q ||
      p.id.toLowerCase().includes(q) ||
      p.name.toLowerCase().includes(q) ||
      p.rootRealpath.toLowerCase().includes(q),
  );

  return (
    <div className="space-y-6" data-testid="view-projects">
      {iso && !iso.isSecuritySandbox ? (
        <NonSandboxNoticeBanner tier={iso.tier} warning={iso.warning} />
      ) : null}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <MetricCard
          label="Active Git Branch"
          value={ws?.currentBranch ?? 'detached / none'}
          detail={ws?.isGitRepo ? 'Git repository detected' : 'Not a Git repository'}
          accent="azure"
          badge={<GitBranch size={15} style={{ color: 'var(--nf-accent-azure)' }} />}
        />
        <MetricCard
          label="HEAD Commit SHA"
          value={shortDigest(ws?.headCommitSha, 12)}
          detail={ws?.headCommitSha ?? 'No HEAD commit'}
          accent="emerald"
        />
        <MetricCard
          label="Working Tree Status"
          value={ws?.isDirty ? `${String(ws.dirtyFiles.length)} Dirty` : 'Clean'}
          detail={ws?.isDirty ? ws.dirtyFiles.slice(0, 3).join(', ') : 'Zero uncommitted tracked/untracked diffs'}
          accent={ws?.isDirty ? 'amber' : 'emerald'}
        />
        <MetricCard
          label=".nexaforge Control Dir"
          value={ws?.nexaforgeInitialized ? 'Initialized' : 'Runtime Active'}
          detail={props.settings?.nexaforgeDir ?? ws?.nexaforgeDir ?? '—'}
          accent="azure"
        />
      </div>

      <SectionCard
        title="Workspace Repository Telemetry"
        subtitle="Live filesystem & Git control-plane state inspected on the loopback host."
        actions={
          <button type="button" onClick={props.onRefresh} className="nf-btn">
            <RefreshCw size={13} />
            Refresh
          </button>
        }
      >
        <div className="grid grid-cols-1 gap-3 text-xs md:grid-cols-2">
          <div style={{ backgroundColor: 'var(--nf-bg-muted)' }} className="rounded-lg p-3">
            <div style={{ color: 'var(--nf-ink-muted)' }}>Canonical Repository Root</div>
            <div className="nf-mono mt-1 break-all font-medium">
              {ws?.rootRealpath ?? props.settings?.repoRoot ?? '—'}
            </div>
          </div>
          <div style={{ backgroundColor: 'var(--nf-bg-muted)' }} className="rounded-lg p-3">
            <div style={{ color: 'var(--nf-ink-muted)' }}>State & Runtime Directory</div>
            <div className="nf-mono mt-1 break-all font-medium">
              {ws?.nexaforgeDir ?? props.settings?.nexaforgeDir ?? '—'}
            </div>
          </div>
        </div>
      </SectionCard>

      <SectionCard
        title={`Registered SQLite Projects (${String(filtered.length)})`}
        subtitle="Projects persisted in the local WAL database."
      >
        {filtered.length === 0 ? (
          <EmptyStateCard
            title="No Registered Project Rows Yet"
            description="A project record is automatically upserted in SQLite when you run nexaforge init, launch a workflow run, or add a memory entry."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr style={{ color: 'var(--nf-ink-muted)', borderColor: 'var(--nf-border)' }} className="border-b">
                  <th className="pb-2 font-medium">Project ID</th>
                  <th className="pb-2 font-medium">Name</th>
                  <th className="pb-2 font-medium">Root Realpath</th>
                  <th className="pb-2 font-medium">Default Branch</th>
                  <th className="pb-2 font-medium">Isolation Tier</th>
                  <th className="pb-2 font-medium">Updated</th>
                </tr>
              </thead>
              <tbody className="divide-y" style={{ borderColor: 'var(--nf-border)' }}>
                {filtered.map((proj) => (
                  <tr key={proj.id}>
                    <td className="py-2.5 pr-2">
                      <MonoDigest value={proj.id} chars={16} />
                    </td>
                    <td className="py-2.5 pr-2 font-semibold">
                      <span className="inline-flex items-center gap-1.5">
                        <FolderGit2 size={14} style={{ color: 'var(--nf-accent-azure)' }} />
                        {proj.name}
                      </span>
                    </td>
                    <td className="nf-mono py-2.5 pr-2 break-all">{proj.rootRealpath}</td>
                    <td className="nf-mono py-2.5 pr-2">{proj.defaultBranch}</td>
                    <td className="py-2.5 pr-2">
                      <StatusBadge label={proj.isolationTier} tone="amber" mono />
                    </td>
                    <td style={{ color: 'var(--nf-ink-muted)' }} className="nf-mono py-2.5">
                      {formatTimestampShort(proj.updatedAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </SectionCard>
    </div>
  );
}

// ============================================================================
// 3. Agent Fleet View
// ============================================================================

export function AgentFleetView(props: {
  readonly agentsData: StudioAgentsPayload | null;
  readonly probesData: StudioAdapterProbesPayload | null;
  readonly globalQuery: string;
  readonly busyAgentId: string | null;
  readonly probing: boolean;
  readonly onToggleAgent: (agentId: string, enabled: boolean) => Promise<void>;
  readonly onSeedAgents: () => Promise<void>;
  readonly onProbeAgents: () => Promise<void>;
}): ReactElement {
  const profiles = props.agentsData?.profiles ?? [];
  const q = props.globalQuery.trim().toLowerCase();
  const filtered = profiles.filter(
    (a) =>
      !q ||
      a.profile.displayName.toLowerCase().includes(q) ||
      a.profile.adapterId.toLowerCase().includes(q) ||
      a.profile.provider.toLowerCase().includes(q) ||
      a.profile.roles.some((r) => r.toLowerCase().includes(q)),
  );

  const probeByAdapter = new Map(
    (props.probesData?.probes ?? []).map((p) => [p.adapterId, p]),
  );

  return (
    <div className="space-y-6" data-testid="view-agents">
      <SectionCard
        title="8-Adapter Unified SDK Coverage"
        subtitle="Supported CLI & local model adapters: codex, antigravity, claude-code, gemini, opencode, cursor, ollama, mock."
        actions={
          <>
            {profiles.length < 8 ? (
              <button type="button" onClick={() => void props.onSeedAgents()} className="nf-btn">
                <Sparkles size={13} />
                Seed Default 8 Profiles
              </button>
            ) : null}
            <button
              type="button"
              disabled={props.probing}
              onClick={() => void props.onProbeAgents()}
              className="nf-btn nf-btn-primary"
            >
              <Activity size={13} />
              {props.probing ? 'Probing Host CLIs…' : 'Probe Adapter Health'}
            </button>
          </>
        }
      >
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 lg:grid-cols-8">
          {ALL_ADAPTER_IDS.map((adapterId) => {
            const matching = profiles.filter((p) => p.profile.adapterId === adapterId);
            const anyEnabled = matching.some((m) => m.profile.enabled);
            const probe = probeByAdapter.get(adapterId);
            return (
              <div
                key={adapterId}
                style={{
                  backgroundColor: 'var(--nf-bg-muted)',
                  borderColor: anyEnabled ? 'var(--nf-accent-azure)' : 'var(--nf-border)',
                }}
                className="rounded-lg border p-2.5 text-xs"
              >
                <div className="nf-mono font-semibold">{adapterId}</div>
                <div className="mt-1 flex flex-wrap gap-1">
                  <StatusBadge
                    label={
                      matching.length > 0
                        ? anyEnabled
                          ? 'ENABLED'
                          : 'DISABLED'
                        : 'UNSEEDED'
                    }
                    tone={matching.length > 0 ? (anyEnabled ? 'emerald' : 'neutral') : 'amber'}
                    mono
                  />
                  {probe ? (
                    <StatusBadge label={probe.health.status} mono />
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      </SectionCard>

      {filtered.length === 0 ? (
        <EmptyStateCard
          title="No Agent Profiles Registered in SQLite"
          description="Seed the 8 neutral zero-bias adapter profiles to inspect capabilities and toggle routing eligibility."
          action={
            <button
              type="button"
              onClick={() => void props.onSeedAgents()}
              className="nf-btn nf-btn-primary"
            >
              Seed Default 8 Profiles
            </button>
          }
        />
      ) : (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          {filtered.map((entry) => {
            const p = entry.profile;
            const supportedCount = ALL_CAPABILITY_NAMES.filter(
              (c) => entry.capabilities[c] === 'SUPPORTED',
            ).length;
            const isBusy = props.busyAgentId === p.id;
            return (
              <div key={p.id} className="nf-surface rounded-xl p-5 space-y-3 text-xs">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Cpu size={15} style={{ color: 'var(--nf-accent-azure)' }} />
                      <h3 className="text-sm font-semibold">{p.displayName}</h3>
                      <StatusBadge label={p.adapterId} tone="azure" mono />
                      <StatusBadge
                        label={entry.healthy ? 'HEALTHY' : 'UNHEALTHY'}
                        tone={entry.healthy ? 'emerald' : 'rose'}
                        mono
                      />
                      <StatusBadge label={`Quota:${entry.quotaState}`} mono />
                    </div>
                    <div style={{ color: 'var(--nf-ink-muted)' }} className="nf-mono mt-1">
                      {p.id} · provider={p.provider} · roles={p.roles.join(',')} · egress={entry.networkEgress}
                    </div>
                  </div>

                  <button
                    type="button"
                    role="switch"
                    aria-checked={p.enabled}
                    aria-label={`Toggle ${p.displayName}`}
                    data-testid={`toggle-agent-${p.adapterId}`}
                    disabled={isBusy}
                    onClick={() => void props.onToggleAgent(p.id, !p.enabled)}
                    className={`nf-btn ${p.enabled ? 'nf-btn-emerald' : ''}`}
                  >
                    {isBusy ? 'Saving…' : p.enabled ? 'Enabled' : 'Disabled'}
                  </button>
                </div>

                <div className="grid grid-cols-3 gap-2">
                  <div style={{ backgroundColor: 'var(--nf-bg-muted)' }} className="rounded p-2">
                    <div style={{ color: 'var(--nf-ink-muted)' }}>Telemetry Runs</div>
                    <div className="nf-mono mt-0.5 font-semibold">
                      {String(entry.telemetry.totalRuns)} ({entry.telemetry.provenance})
                    </div>
                  </div>
                  <div style={{ backgroundColor: 'var(--nf-bg-muted)' }} className="rounded p-2">
                    <div style={{ color: 'var(--nf-ink-muted)' }}>Cost Provenance</div>
                    <div className="mt-0.5">
                      <ProvenanceBadge provenance={p.costModel.provenance} />
                    </div>
                  </div>
                  <div style={{ backgroundColor: 'var(--nf-bg-muted)' }} className="rounded p-2">
                    <div style={{ color: 'var(--nf-ink-muted)' }}>Capabilities</div>
                    <div className="nf-mono mt-0.5 font-semibold">
                      {String(supportedCount)}/16 SUPPORTED
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap gap-1">
                  {ALL_CAPABILITY_NAMES.map((cap) => {
                    const status = entry.capabilities[cap] ?? 'UNVERIFIED';
                    if (status === 'UNSUPPORTED') return null;
                    return (
                      <span
                        key={cap}
                        style={{
                          backgroundColor: 'var(--nf-bg-muted)',
                          color:
                            status === 'SUPPORTED'
                              ? 'var(--nf-ink-primary)'
                              : 'var(--nf-ink-muted)',
                        }}
                        className="nf-mono rounded px-1.5 py-0.5 text-[10px]"
                        title={`${cap}: ${status}`}
                      >
                        {cap}
                      </span>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ============================================================================
// 4. Task Board View
// ============================================================================

export function TaskBoardView(props: {
  readonly tasks: readonly Task[];
  readonly runs: readonly StudioRunSummary[];
  readonly stateFilter: TaskState | 'ALL';
  readonly runFilter: string | 'ALL';
  readonly globalQuery: string;
  readonly actionBusy: boolean;
  readonly onStateFilterChange: (state: TaskState | 'ALL') => void;
  readonly onRunFilterChange: (runId: string | 'ALL') => void;
  readonly onInspectTask: (taskId: string) => void;
  readonly onApproveDecision: (
    taskId: string,
    decision: 'APPROVE' | 'REWORK' | 'DENY',
  ) => Promise<void>;
  readonly onCancelTask: (taskId: string) => Promise<void>;
  readonly onRequeueTask: (taskId: string) => Promise<void>;
}): ReactElement {
  const [localQuery, setLocalQuery] = useState('');
  const combinedQuery = [props.globalQuery, localQuery].filter(Boolean).join(' ').trim();

  const filtered = filterTasks(props.tasks, {
    state: props.stateFilter,
    runId: props.runFilter,
    query: combinedQuery,
  });

  const countsByState = new Map<TaskState, number>();
  for (const st of ALL_TASK_STATES) countsByState.set(st, 0);
  for (const t of props.tasks) {
    countsByState.set(t.state, (countsByState.get(t.state) ?? 0) + 1);
  }

  return (
    <div className="space-y-5" data-testid="view-tasks">
      {/* 13-State Filter Strip */}
      <SectionCard
        title={`13-State Task Lifecycle Board (${String(filtered.length)} of ${String(props.tasks.length)})`}
        subtitle="Filter by any canonical TaskState or workflow run, inspect 8-gate evidence, and execute operator transitions."
      >
        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            onClick={() => props.onStateFilterChange('ALL')}
            className={`nf-btn text-xs ${props.stateFilter === 'ALL' ? 'nf-btn-primary' : ''}`}
          >
            ALL ({String(props.tasks.length)})
          </button>
          {ALL_TASK_STATES.map((st) => {
            const cnt = countsByState.get(st) ?? 0;
            const active = props.stateFilter === st;
            return (
              <button
                key={st}
                type="button"
                onClick={() => props.onStateFilterChange(st)}
                className={`nf-btn nf-mono text-[11px] ${active ? 'nf-btn-primary' : ''}`}
              >
                {st} ({String(cnt)})
              </button>
            );
          })}
        </div>

        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <select
            value={props.runFilter}
            onChange={(e) => props.onRunFilterChange(e.target.value)}
            aria-label="Filter Tasks by Run"
            className="nf-input"
          >
            <option value="ALL">All Workflow Runs ({String(props.runs.length)})</option>
            {props.runs.map((r) => (
              <option key={r.id} value={r.id}>
                {shortDigest(r.id, 14)} · {r.workflowId ?? 'custom'} · {r.status}
              </option>
            ))}
          </select>
          <input
            type="search"
            value={localQuery}
            onChange={(e) => setLocalQuery(e.target.value)}
            placeholder="Filter tasks by key, title, goal, or assigned agent…"
            aria-label="Filter Task Board"
            className="nf-input"
          />
        </div>
      </SectionCard>

      {filtered.length === 0 ? (
        <EmptyStateCard
          title="No Matching Tasks"
          description="Launch a workflow from Workflow Builder or clear the active state/search filter."
        />
      ) : (
        <div className="space-y-3">
          {filtered.map((task) => {
            const canApprove = task.state === 'AWAITING_APPROVAL';
            const canRequeue = task.state === 'FAILED' || task.state === 'BLOCKED';
            const canCancel =
              task.state !== 'COMPLETED' &&
              task.state !== 'FAILED' &&
              task.state !== 'CANCELLED';

            return (
              <div
                key={task.id}
                data-testid={`task-card-${task.key}`}
                className="nf-surface rounded-xl p-4 text-xs flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between"
              >
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <StatusBadge label={task.state} mono />
                    <VerificationLevelBadge level={task.verificationLevel} />
                    <span className="nf-mono font-semibold">{task.key}</span>
                    <MonoDigest value={task.id} chars={14} />
                    <StatusBadge label={task.spec.kind} tone="neutral" mono />
                    <StatusBadge label={`Risk:${task.spec.riskTier}`} tone="neutral" mono />
                  </div>
                  <div className="text-sm font-medium">{task.spec.title}</div>
                  <div style={{ color: 'var(--nf-ink-muted)' }} className="nf-mono text-[11px]">
                    run={shortDigest(task.workflowRunId, 14)} · agent={task.assignedAgentId ?? 'unassigned'} · attempt={String(task.attempt)}/{String(task.spec.retry.maxAttempts)} · write=[{task.spec.ownership.write.join(', ') || 'read-only'}]
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => props.onInspectTask(task.id)}
                    className="nf-btn"
                  >
                    Inspect
                  </button>
                  <button
                    type="button"
                    disabled={!canApprove || props.actionBusy}
                    onClick={() => void props.onApproveDecision(task.id, 'APPROVE')}
                    className="nf-btn nf-btn-emerald"
                    title="Approve task (AWAITING_APPROVAL)"
                  >
                    <CheckCircle2 size={13} />
                    Approve
                  </button>
                  <button
                    type="button"
                    disabled={!canApprove || props.actionBusy}
                    onClick={() => void props.onApproveDecision(task.id, 'REWORK')}
                    className="nf-btn nf-btn-amber"
                    title="Request rework (AWAITING_APPROVAL)"
                  >
                    <RotateCcw size={13} />
                    Rework
                  </button>
                  <button
                    type="button"
                    disabled={!canApprove || props.actionBusy}
                    onClick={() => void props.onApproveDecision(task.id, 'DENY')}
                    className="nf-btn nf-btn-rose"
                    title="Deny task (AWAITING_APPROVAL)"
                  >
                    <XCircle size={13} />
                    Deny
                  </button>
                  <button
                    type="button"
                    disabled={!canRequeue || props.actionBusy}
                    onClick={() => void props.onRequeueTask(task.id)}
                    className="nf-btn"
                    title="Requeue FAILED or BLOCKED task"
                  >
                    <RotateCcw size={13} />
                    Requeue
                  </button>
                  <button
                    type="button"
                    disabled={!canCancel || props.actionBusy}
                    onClick={() => void props.onCancelTask(task.id)}
                    className="nf-btn nf-btn-rose"
                    title="Cancel active/queued task"
                  >
                    <Slash size={13} />
                    Cancel
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ============================================================================
// 5. Swarm Monitor View
// ============================================================================

export function SwarmMonitorView(props: {
  readonly swarm: StudioSwarmData | null;
  readonly runs: readonly StudioRunSummary[];
  readonly agentsData: StudioAgentsPayload | null;
  readonly approvals: readonly NormalizedApprovalRecord[];
  readonly ledger: readonly BudgetLedgerEntry[];
  readonly liveEvents: readonly EventRecord[];
  readonly selectedRunId: string | null;
  readonly actionBusy: boolean;
  readonly onSelectRun: (runId: string) => void;
  readonly onInspectTask: (taskId: string) => void;
  readonly onExplainRoute: (taskId: string) => Promise<RoutingDecision | null>;
  readonly onApproveDecision: (
    taskId: string,
    decision: 'APPROVE' | 'REWORK' | 'DENY',
  ) => Promise<void>;
  readonly onCancelRun: (runId: string) => Promise<void>;
  readonly onResumeRun: (runId: string) => Promise<void>;
  readonly onExportRun: (runId: string) => Promise<void>;
}): ReactElement {
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [liveExplain, setLiveExplain] = useState<RoutingDecision | null>(null);

  const run = props.swarm?.run ?? null;
  const nodes = props.swarm?.nodes ?? [];
  const edges = props.swarm?.edges ?? [];
  const leases = props.swarm?.activeLeases ?? [];
  const locks = props.swarm?.ownershipLocks ?? [];
  const decisions = props.swarm?.routingDecisions ?? [];

  const dagLayout = computeSwarmTaskDagLayout(nodes, edges);
  const pendingApprovals = props.approvals.filter(
    (a) => a.status === 'PENDING' && (!run || a.workflowRunId === run.id),
  );

  const runLedger = run ? props.ledger.filter((l) => l.workflowRunId === run.id) : props.ledger;
  let measuredCost = 0;
  let estimatedCost = 0;
  for (const item of runLedger) {
    if (item.costUsd !== null) {
      if (item.provenance === 'MEASURED') measuredCost += item.costUsd;
      else estimatedCost += item.costUsd;
    }
  }

  const allProfiles = props.agentsData?.profiles ?? [];
  const activeAgentIds = new Set<string>(
    nodes
      .filter((t) => t.state === 'RUNNING' || t.state === 'ASSIGNED' || t.state === 'REVIEWING')
      .map((t) => t.assignedAgentId)
      .filter((id): id is NonNullable<typeof id> => id !== null),
  );

  const displayedDecision = liveExplain ?? decisions[0] ?? null;

  return (
    <div className="space-y-6" data-testid="view-swarm">
      {/* Run Picker & Mission Controls */}
      <SectionCard
        title="Swarm Orchestration & Topological DAG Monitor"
        subtitle="Real-time multi-agent lease activity, Git branch/worktree locks, router score breakdown, and live SSE event stream."
        actions={
          run ? (
            <>
              <button
                type="button"
                disabled={props.actionBusy}
                onClick={() => void props.onResumeRun(run.id)}
                className="nf-btn"
              >
                <Play size={13} />
                Resume
              </button>
              <button
                type="button"
                disabled={props.actionBusy}
                onClick={() => void props.onExportRun(run.id)}
                className="nf-btn"
              >
                <Download size={13} />
                Export Audit Bundle
              </button>
              <button
                type="button"
                disabled={props.actionBusy || run.status === 'COMPLETED' || run.status === 'CANCELLED'}
                onClick={() => void props.onCancelRun(run.id)}
                className="nf-btn nf-btn-rose"
              >
                <Slash size={13} />
                Cancel Run
              </button>
            </>
          ) : null
        }
      >
        <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
          <select
            value={props.selectedRunId ?? run?.id ?? ''}
            onChange={(e) => {
              if (e.target.value) props.onSelectRun(e.target.value);
            }}
            aria-label="Select Swarm Workflow Run"
            className="nf-input min-w-72"
          >
            {props.runs.length === 0 ? <option value="">No runs recorded yet</option> : null}
            {props.runs.map((r) => (
              <option key={r.id} value={r.id}>
                {shortDigest(r.id, 14)} · {r.workflowId ?? 'custom'} · {r.status} ({String(r.completedCount)}/{String(r.taskTotal)})
              </option>
            ))}
          </select>

          {run ? (
            <div className="flex flex-wrap items-center gap-2">
              <StatusBadge label={run.status} mono />
              <StatusBadge label={`base:${run.baseBranch}`} tone="neutral" mono />
              <StatusBadge label={`int:${run.integrationBranch}`} tone="azure" mono />
              <StatusBadge label={`Measured ${formatUsd(measuredCost)}`} tone="emerald" mono />
              <StatusBadge label={`Est/Config ${formatUsd(estimatedCost)}`} tone="amber" mono />
            </div>
          ) : null}
        </div>
      </SectionCard>

      {/* Pending Approval Alerts */}
      {pendingApprovals.length > 0 ? (
        <SectionCard
          title={`Pending Human Approval Gates (${String(pendingApprovals.length)})`}
          subtitle="Tasks paused in AWAITING_APPROVAL waiting for explicit studio operator decision."
        >
          <div className="space-y-2 text-xs">
            {pendingApprovals.map((appr) => (
              <div
                key={appr.id}
                style={{
                  backgroundColor: 'var(--nf-accent-amber-soft)',
                  borderColor: 'var(--nf-accent-amber)',
                }}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3"
              >
                <div>
                  <div className="flex items-center gap-2 font-semibold">
                    <ShieldAlert size={14} />
                    <span>{appr.kind}</span>
                    <MonoDigest value={appr.taskId} chars={16} />
                  </div>
                  <p className="mt-1">{appr.reason}</p>
                </div>
                <div className="flex gap-1.5">
                  <button
                    type="button"
                    onClick={() => void props.onApproveDecision(appr.taskId, 'APPROVE')}
                    className="nf-btn nf-btn-emerald"
                  >
                    Approve
                  </button>
                  <button
                    type="button"
                    onClick={() => void props.onApproveDecision(appr.taskId, 'REWORK')}
                    className="nf-btn nf-btn-amber"
                  >
                    Rework
                  </button>
                  <button
                    type="button"
                    onClick={() => void props.onApproveDecision(appr.taskId, 'DENY')}
                    className="nf-btn nf-btn-rose"
                  >
                    Deny
                  </button>
                </div>
              </div>
            ))}
          </div>
        </SectionCard>
      ) : null}

      {/* DAG Graph Canvas */}
      <SectionCard
        title={`Execution DAG (${String(nodes.length)} Tasks · ${String(edges.length)} Dependency Edges)`}
        subtitle="Click any DAG task node to inspect its 8-gate verification drawer and recompute live Router score breakdown."
      >
        <DagGraphCanvas
          layout={dagLayout}
          selectedNodeId={selectedNodeId}
          onSelectNode={(nodeId) => {
            setSelectedNodeId(nodeId);
            void props.onExplainRoute(nodeId).then((explained) => {
              if (explained) setLiveExplain(explained);
            });
            props.onInspectTask(nodeId);
          }}
        />
      </SectionCard>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Active vs Waiting Agents & Ownership Locks */}
        <SectionCard
          title="Active Leases vs Waiting Fleet"
          subtitle={`${String(leases.length)} active worker leases · ${String(locks.length)} active ownership locks`}
          className="lg:col-span-5"
        >
          <div className="space-y-2 text-xs">
            {allProfiles.length === 0 ? (
              <p style={{ color: 'var(--nf-ink-muted)' }}>No agent profiles registered yet.</p>
            ) : (
              allProfiles.map((ag) => {
                const isActive = activeAgentIds.has(ag.profile.id);
                const currentTask = nodes.find((t) => t.assignedAgentId === ag.profile.id);
                return (
                  <div
                    key={ag.profile.id}
                    style={{ backgroundColor: 'var(--nf-bg-muted)' }}
                    className="flex items-center justify-between gap-2 rounded-lg p-2.5"
                  >
                    <div>
                      <div className="font-semibold">
                        {ag.profile.displayName}{' '}
                        <span style={{ color: 'var(--nf-ink-muted)' }} className="nf-mono">
                          ({ag.profile.adapterId})
                        </span>
                      </div>
                      <div style={{ color: 'var(--nf-ink-muted)' }} className="nf-mono text-[11px]">
                        {currentTask
                          ? `task=${currentTask.key} (${currentTask.state})`
                          : 'Idle / waiting for router dispatch'}
                      </div>
                    </div>
                    <StatusBadge
                      label={isActive ? 'ACTIVE' : ag.profile.enabled ? 'WAITING' : 'DISABLED'}
                      tone={isActive ? 'emerald' : ag.profile.enabled ? 'azure' : 'neutral'}
                      mono
                    />
                  </div>
                );
              })
            )}
          </div>
        </SectionCard>

        {/* Router Selection Rationale & Score Breakdown */}
        <SectionCard
          title="Deterministic Router Selection Rationale"
          subtitle="Weighted multi-factor score breakdown across quality, reliability, cost, latency, capabilityFit, and loadHeadroom."
          actions={
            nodes[0] ? (
              <button
                type="button"
                onClick={() => {
                  const targetId = selectedNodeId ?? nodes[0]!.id;
                  void props.onExplainRoute(targetId).then((res) => {
                    if (res) setLiveExplain(res);
                  });
                }}
                className="nf-btn"
              >
                Explain Selected Task
              </button>
            ) : null
          }
          className="lg:col-span-7"
        >
          {!displayedDecision ? (
            <EmptyStateCard
              title="No Routing Decision Selected"
              description="Execute a workflow run or click Explain Selected Task to inspect candidate rankings and exclusion reasons."
            />
          ) : (
            <div className="space-y-3 text-xs">
              <div
                style={{ backgroundColor: 'var(--nf-bg-muted)' }}
                className="rounded-lg p-3 space-y-1.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold">
                    Task <MonoDigest value={displayedDecision.taskId} chars={14} /> · Role{' '}
                    <code className="nf-mono">{displayedDecision.role}</code> · Policy{' '}
                    <code className="nf-mono">{displayedDecision.policy}</code>
                  </span>
                  <StatusBadge
                    label={`Chosen: ${shortDigest(displayedDecision.chosenAgentId, 16)}`}
                    tone="emerald"
                    mono
                  />
                </div>
                <p style={{ color: 'var(--nf-ink-secondary)' }}>{displayedDecision.explanation}</p>
              </div>

              {displayedDecision.ranked.slice(0, 3).map((cand, idx) => (
                <div
                  key={cand.agentId}
                  style={{ borderColor: 'var(--nf-border)' }}
                  className="rounded-lg border p-3 space-y-2"
                >
                  <div className="flex items-center justify-between font-semibold">
                    <span className="nf-mono">
                      #{String(idx + 1)} {cand.agentId}
                    </span>
                    <span className="nf-mono">Total Score: {cand.total.toFixed(4)}</span>
                  </div>
                  <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                    {cand.breakdown.map((b) => (
                      <div
                        key={b.component}
                        style={{ backgroundColor: 'var(--nf-bg-muted)' }}
                        className="rounded px-2 py-1"
                      >
                        <div className="flex items-center justify-between">
                          <span className="font-medium">{b.component}</span>
                          <ProvenanceBadge provenance={b.provenance} />
                        </div>
                        <div className="nf-mono text-[11px]">
                          {b.score.toFixed(2)} × {b.weight.toFixed(2)} = {b.contribution.toFixed(3)}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))}

              {displayedDecision.excluded.length > 0 ? (
                <div style={{ color: 'var(--nf-ink-muted)' }} className="text-[11px]">
                  Excluded ({String(displayedDecision.excluded.length)}):{' '}
                  {displayedDecision.excluded
                    .map((ex) => `${shortDigest(ex.agentId, 12)} [${ex.reason}]`)
                    .join(' · ')}
                </div>
              ) : null}
            </div>
          )}
        </SectionCard>
      </div>

      {/* Live SSE Feed */}
      <SectionCard
        title={`Live SSE Execution Feed (${String(props.liveEvents.length)} recent events)`}
        subtitle="Real-time events streamed over GET /api/v1/events/stream."
      >
        <div
          style={{ backgroundColor: 'var(--nf-bg-muted)' }}
          className="max-h-56 overflow-y-auto rounded-lg p-3 space-y-1 text-xs nf-mono"
        >
          {props.liveEvents.length === 0 ? (
            <div style={{ color: 'var(--nf-ink-muted)' }}>
              Stream connected — awaiting workflow execution events…
            </div>
          ) : (
            props.liveEvents.slice(0, 30).map((evt) => (
              <div key={evt.id} className="flex flex-wrap items-center justify-between gap-2 py-0.5">
                <span>
                  <strong style={{ color: 'var(--nf-accent-azure)' }}>#{String(evt.seq)}</strong>{' '}
                  {evt.type}{' '}
                  {evt.taskId ? `(${shortDigest(evt.taskId, 12)})` : ''}
                </span>
                <span style={{ color: 'var(--nf-ink-muted)' }}>
                  {shortDigest(evt.hash, 10)} · {formatTimestampShort(evt.occurredAt)}
                </span>
              </div>
            ))
          )}
        </div>
      </SectionCard>
    </div>
  );
}

// ============================================================================
// 6. Workflow Builder View
// ============================================================================

export function WorkflowBuilderView(props: {
  readonly workflows: readonly WorkflowDefinition[];
  readonly defaultRoutingPolicy: RoutingPolicyName;
  readonly globalQuery: string;
  readonly busy: boolean;
  readonly lastLaunchSummary: string | null;
  readonly onLaunchWorkflow: (input: StartOrPlanRunInput) => Promise<void>;
  readonly onNavigate: (view: ForgeViewKey) => void;
}): ReactElement {
  const [selectedId, setSelectedId] = useState<string>('software-development');
  const [paramValues, setParamValues] = useState<Record<string, string>>({});
  const [goalOverride, setGoalOverride] = useState<string>('');
  const [routingPolicy, setRoutingPolicy] = useState<RoutingPolicyName>(props.defaultRoutingPolicy);
  const [execMode, setExecMode] = useState<'run' | 'plan'>('run');
  const [allowDirtyRepo, setAllowDirtyRepo] = useState<boolean>(true);

  const q = props.globalQuery.trim().toLowerCase();
  const visibleWorkflows = props.workflows.filter(
    (w) =>
      !q ||
      w.id.toLowerCase().includes(q) ||
      w.title.toLowerCase().includes(q) ||
      w.description.toLowerCase().includes(q),
  );

  const activeWf =
    props.workflows.find((w) => w.id === selectedId) ?? visibleWorkflows[0] ?? null;

  const analysis = activeWf ? analyzeWorkflowDefinitionDag(activeWf) : null;
  const previewLayout = activeWf
    ? computeDagLayout(
        activeWf.nodes.map((n) => ({
          id: n.key,
          key: n.key,
          title: n.taskTemplate.title,
          subtitle: `${n.mode} · ${n.taskTemplate.kind}`,
          state: n.mode === 'APPROVAL_GATE' ? 'AWAITING_APPROVAL' : 'PLANNED',
        })),
        (analysis?.edges ?? []).map((e) => ({
          fromId: e.fromKey,
          toId: e.toKey,
          kind: e.kind,
        })),
      )
    : { width: 480, height: 160, layers: [], nodes: [], edges: [] };

  return (
    <div className="space-y-6" data-testid="view-workflows">
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* 10 Built-in Workflows Catalog */}
        <SectionCard
          title={`Built-in Workflow Catalog (${String(visibleWorkflows.length)})`}
          subtitle="All 10 canonical multi-agent engineering DAG templates."
          className="lg:col-span-4"
        >
          <div className="space-y-2">
            {visibleWorkflows.map((wf) => {
              const selected = activeWf?.id === wf.id;
              return (
                <button
                  key={wf.id}
                  type="button"
                  data-testid={`workflow-item-${wf.id}`}
                  onClick={() => {
                    setSelectedId(wf.id);
                    const defaults: Record<string, string> = {};
                    for (const p of wf.parameters) {
                      if (p.defaultValue !== undefined) defaults[p.name] = p.defaultValue;
                    }
                    setParamValues(defaults);
                  }}
                  style={{
                    backgroundColor: selected ? 'var(--nf-accent-azure-soft)' : 'var(--nf-bg-muted)',
                    borderColor: selected ? 'var(--nf-accent-azure)' : 'var(--nf-border)',
                  }}
                  className="w-full rounded-xl border p-3 text-left text-xs transition"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="nf-mono font-semibold">{wf.id}</span>
                    <StatusBadge label={`${String(wf.nodes.length)} nodes`} tone="neutral" mono />
                  </div>
                  <div className="mt-1 font-medium">{wf.title}</div>
                  <div style={{ color: 'var(--nf-ink-muted)' }} className="mt-0.5 line-clamp-2 text-[11px]">
                    {wf.description}
                  </div>
                </button>
              );
            })}
          </div>
        </SectionCard>

        {/* Inspector + Launch Configuration */}
        <div className="space-y-6 lg:col-span-8">
          {activeWf && analysis ? (
            <>
              <SectionCard
                title={`${activeWf.title} (${activeWf.id}@${activeWf.version})`}
                subtitle={activeWf.description}
                actions={<MonoDigest value={activeWf.checksum} prefix="sha256" />}
              >
                <div className="mb-4 flex flex-wrap gap-2">
                  <StatusBadge label={`${String(activeWf.nodes.length)} DAG Nodes`} tone="azure" mono />
                  <StatusBadge
                    label={`${String(analysis.layers.length)} Topological Stages`}
                    tone="neutral"
                    mono
                  />
                  <StatusBadge
                    label={`${String(analysis.parallelBranchCount)} Parallel Groups`}
                    tone="emerald"
                    mono
                  />
                  <StatusBadge
                    label={`${String(analysis.reviewGateCount)} Independent Review Gates`}
                    tone="emerald"
                    mono
                  />
                </div>

                <DagGraphCanvas
                  layout={previewLayout}
                  ariaLabel={`DAG topology preview for ${activeWf.id}`}
                />

                {/* Parallel Stage Breakdown */}
                <div className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-3 text-xs">
                  {analysis.layers.map((layerKeys, idx) => (
                    <div
                      key={`stage-${String(idx)}`}
                      style={{ backgroundColor: 'var(--nf-bg-muted)' }}
                      className="rounded-lg p-2.5"
                    >
                      <div className="font-semibold">
                        Stage {String(idx + 1)}{' '}
                        {layerKeys.length > 1 ? '(Parallel Group)' : '(Sequential)'}
                      </div>
                      <div style={{ color: 'var(--nf-ink-secondary)' }} className="nf-mono mt-1 text-[11px]">
                        {layerKeys.join(', ')}
                      </div>
                    </div>
                  ))}
                </div>
              </SectionCard>

              <SectionCard
                title="Configure Parameters & Launch Workflow Run"
                subtitle="Compiles the workflow DAG into SQLite tasks, provisions isolated Git worktrees, and runs 8-gate verification."
              >
                {props.lastLaunchSummary ? (
                  <div
                    style={{
                      backgroundColor: 'var(--nf-accent-emerald-soft)',
                      borderColor: 'var(--nf-accent-emerald)',
                      color: 'var(--nf-accent-emerald-ink)',
                    }}
                    className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs font-medium"
                  >
                    <span>{props.lastLaunchSummary}</span>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => props.onNavigate('tasks')}
                        className="nf-btn nf-btn-emerald"
                      >
                        View Task Board
                      </button>
                      <button
                        type="button"
                        onClick={() => props.onNavigate('verification')}
                        className="nf-btn nf-btn-emerald"
                      >
                        View Verification
                      </button>
                    </div>
                  </div>
                ) : null}

                <form
                  className="space-y-3 text-xs"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const mergedParams: Record<string, string> = {};
                    for (const p of activeWf.parameters) {
                      const v = paramValues[p.name] ?? p.defaultValue ?? '';
                      if (v.length > 0) mergedParams[p.name] = v;
                    }
                    void props.onLaunchWorkflow({
                      mode: execMode,
                      templateId: activeWf.id,
                      params: mergedParams,
                      ...(goalOverride.trim() ? { goal: goalOverride.trim() } : {}),
                      routingPolicy,
                      allowDirtyRepo,
                    });
                  }}
                >
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    {activeWf.parameters.map((param) => (
                      <label key={param.name} className="block font-medium">
                        <span className="nf-mono">{param.name}</span>
                        {param.required ? ' *' : ''}
                        <input
                          type="text"
                          value={paramValues[param.name] ?? param.defaultValue ?? ''}
                          onChange={(e) =>
                            setParamValues((prev) => ({
                              ...prev,
                              [param.name]: e.target.value,
                            }))
                          }
                          placeholder={param.description}
                          className="nf-input mt-1 w-full"
                        />
                      </label>
                    ))}
                  </div>

                  <label className="block font-medium">
                    Mission Goal Override (Optional)
                    <input
                      type="text"
                      value={goalOverride}
                      onChange={(e) => setGoalOverride(e.target.value)}
                      placeholder="Optional custom goal context injected into workflow compilation…"
                      className="nf-input mt-1 w-full"
                    />
                  </label>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <label className="block font-medium">
                      Dispatch Mode
                      <select
                        value={execMode}
                        onChange={(e) => setExecMode(e.target.value as 'run' | 'plan')}
                        aria-label="Workflow Dispatch Mode"
                        className="nf-input mt-1 w-full"
                      >
                        <option value="run">Execute Full Verified Run</option>
                        <option value="plan">Admit Plan Only (PLANNED)</option>
                      </select>
                    </label>

                    <label className="block font-medium">
                      Routing Policy
                      <select
                        value={routingPolicy}
                        onChange={(e) => setRoutingPolicy(e.target.value as RoutingPolicyName)}
                        aria-label="Workflow Routing Policy"
                        className="nf-input mt-1 w-full"
                      >
                        {ROUTING_POLICY_OPTIONS.map((p) => (
                          <option key={p} value={p}>
                            {p}
                          </option>
                        ))}
                      </select>
                    </label>

                    <label className="flex items-center gap-2 pt-5 font-medium">
                      <input
                        type="checkbox"
                        checked={allowDirtyRepo}
                        onChange={(e) => setAllowDirtyRepo(e.target.checked)}
                      />
                      Allow dirty worktree
                    </label>
                  </div>

                  <div className="flex justify-end pt-2">
                    <button
                      type="submit"
                      data-testid="launch-workflow-btn"
                      disabled={props.busy}
                      className="nf-btn nf-btn-primary"
                    >
                      <Play size={14} />
                      {props.busy
                        ? 'Executing Workflow…'
                        : execMode === 'run'
                          ? 'Launch Workflow Run'
                          : 'Create Execution Plan'}
                    </button>
                  </div>
                </form>
              </SectionCard>
            </>
          ) : (
            <EmptyStateCard
              title="No Workflow Template Selected"
              description="Select one of the 10 built-in workflows on the left to inspect its DAG and launch a run."
            />
          )}
        </div>
      </div>
    </div>
  );
}
