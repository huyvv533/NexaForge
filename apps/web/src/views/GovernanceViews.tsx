// SPDX-License-Identifier: Apache-2.0
import { useState, type ReactElement } from 'react';
import {
  CheckCircle2,
  Database,
  DollarSign,
  GitBranch,
  Link2,
  Lock,
  Moon,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Sun,
  Trash2,
} from 'lucide-react';
import {
  ALL_EVENT_TYPES,
  ALL_MEMORY_CATEGORIES,
  COST_PROVENANCE_TIERS,
  ROUTING_POLICY_OPTIONS,
} from '../constants.js';
import {
  filterEvents,
  formatTimestampShort,
  formatUsd,
  shortDigest,
} from '../normalizers.js';
import type {
  BudgetLedgerEntry,
  BudgetScope,
  CreateMemoryInput,
  DoctorReport,
  EventRecord,
  EventType,
  HandoffPackage,
  MemoryCategory,
  NormalizedMemoryItem,
  RoutingPolicyName,
  StudioBudgetPayload,
  StudioEventsPayload,
  StudioInstalledSkill,
  StudioRunSummary,
  StudioSettingsPayload,
  StudioSkillVerificationResult,
  StudioTheme,
  StudioWorkspacesPayload,
  UpdateBudgetPolicyInput,
} from '../types.js';
import {
  EmptyStateCard,
  MetricCard,
  MonoDigest,
  NonSandboxNoticeBanner,
  ProvenanceBadge,
  SectionCard,
  StatusBadge,
} from '../components/Primitives.js';

// ============================================================================
// 9. Git Workspaces View
// ============================================================================

export function GitWorkspacesView(props: {
  readonly workspaces: StudioWorkspacesPayload | null;
  readonly globalQuery: string;
  readonly onRefresh: () => void;
}): ReactElement {
  const iso = props.workspaces?.isolation ?? null;
  const ws = props.workspaces?.workspace ?? null;
  const worktrees = props.workspaces?.worktrees ?? [];
  const locks = props.workspaces?.ownershipLocks ?? [];
  const q = props.globalQuery.trim().toLowerCase();

  const filteredWorktrees = worktrees.filter(
    (wt) =>
      !q ||
      wt.id.toLowerCase().includes(q) ||
      wt.branchName.toLowerCase().includes(q) ||
      wt.state.toLowerCase().includes(q) ||
      wt.path.toLowerCase().includes(q),
  );

  return (
    <div className="space-y-6" data-testid="view-workspaces">
      <NonSandboxNoticeBanner
        tier={iso?.tier ?? 'T1_RESTRICTED_ENV'}
        warning={
          iso?.warning ??
          'T0_WORKTREE and T1_RESTRICTED_ENV isolate Git working trees and environment variables, NOT kernel-level container/VM sandboxes.'
        }
      />

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <MetricCard
          label="Primary Branch"
          value={ws?.currentBranch ?? 'detached'}
          detail={`HEAD ${shortDigest(ws?.headCommitSha, 12)}`}
          accent="azure"
        />
        <MetricCard
          label="Recorded Worktrees"
          value={worktrees.length}
          detail={`${String(worktrees.filter((w) => w.state === 'ACTIVE').length)} active · ${String(worktrees.filter((w) => w.state === 'LANDED').length)} landed`}
          accent="emerald"
        />
        <MetricCard
          label="Active Ownership Locks"
          value={locks.length}
          detail="Glob-level parallel conflict prevention"
          accent={locks.length > 0 ? 'amber' : 'azure'}
        />
        <MetricCard
          label="Isolation Classification"
          value={iso?.tier ?? 'T1_RESTRICTED_ENV'}
          detail={iso?.isSecuritySandbox ? 'Preventive Sandbox' : 'Non-Sandbox Worktree + Env'}
          accent="amber"
        />
      </div>

      <SectionCard
        title={`Task Git Worktrees (${String(filteredWorktrees.length)})`}
        subtitle="Isolated Git branches and worktree directories provisioned per task attempt."
        actions={
          <button type="button" onClick={props.onRefresh} className="nf-btn">
            <RefreshCw size={13} />
            Refresh
          </button>
        }
      >
        {filteredWorktrees.length === 0 ? (
          <EmptyStateCard
            title="No Task Worktrees Provisioned Yet"
            description="Each task attempt provisions an isolated git worktree under .nexaforge/worktrees and lands deterministically onto the run integration branch."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr style={{ color: 'var(--nf-ink-muted)', borderColor: 'var(--nf-border)' }} className="border-b">
                  <th className="pb-2 font-medium">Worktree</th>
                  <th className="pb-2 font-medium">Branch</th>
                  <th className="pb-2 font-medium">State</th>
                  <th className="pb-2 font-medium">Commits (Base → Head → Landed)</th>
                  <th className="pb-2 font-medium">Path</th>
                </tr>
              </thead>
              <tbody className="divide-y" style={{ borderColor: 'var(--nf-border)' }}>
                {filteredWorktrees.map((wt) => (
                  <tr key={wt.id}>
                    <td className="py-2.5 pr-2">
                      <MonoDigest value={wt.id} chars={14} />
                    </td>
                    <td className="nf-mono py-2.5 pr-2 font-medium">
                      <span className="inline-flex items-center gap-1">
                        <GitBranch size={12} style={{ color: 'var(--nf-accent-azure)' }} />
                        {wt.branchName}
                      </span>
                    </td>
                    <td className="py-2.5 pr-2">
                      <StatusBadge label={wt.state} mono />
                    </td>
                    <td className="nf-mono py-2.5 pr-2">
                      {shortDigest(wt.baseCommitSha, 8)} → {shortDigest(wt.headCommitSha, 8)} →{' '}
                      {shortDigest(wt.landedCommitSha, 8)}
                    </td>
                    <td className="nf-mono py-2.5 break-all text-[11px]">{wt.path}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </SectionCard>

      <SectionCard
        title={`Active File Ownership Locks (${String(locks.length)})`}
        subtitle="SQLite ownership_locks preventing overlapping parallel writes."
      >
        {locks.length === 0 ? (
          <p style={{ color: 'var(--nf-ink-muted)' }} className="text-xs">
            Zero active ownership_locks (no tasks currently holding write/read leases).
          </p>
        ) : (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3 text-xs">
            {locks.map((lk) => (
              <div
                key={`${lk.taskId}-${lk.mode}-${lk.glob}`}
                style={{ backgroundColor: 'var(--nf-bg-muted)' }}
                className="flex items-center justify-between gap-2 rounded-lg p-2.5"
              >
                <div className="flex items-center gap-2">
                  <Lock size={13} style={{ color: 'var(--nf-accent-amber)' }} />
                  <span className="nf-mono font-semibold">{lk.glob}</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <StatusBadge label={lk.mode} tone={lk.mode === 'WRITE' ? 'amber' : 'azure'} mono />
                  <MonoDigest value={lk.taskId} chars={12} />
                </div>
              </div>
            ))}
          </div>
        )}
      </SectionCard>
    </div>
  );
}

// ============================================================================
// 10. Memory Explorer View
// ============================================================================

export function MemoryExplorerView(props: {
  readonly memories: readonly NormalizedMemoryItem[];
  readonly handoffs: readonly HandoffPackage[];
  readonly searchQuery: string;
  readonly categoryFilter: MemoryCategory | 'ALL';
  readonly busy: boolean;
  readonly onSearchChange: (q: string) => void;
  readonly onCategoryChange: (cat: MemoryCategory | 'ALL') => void;
  readonly onExecuteSearch: () => Promise<void>;
  readonly onAddMemory: (input: CreateMemoryInput) => Promise<void>;
  readonly onDeleteMemory: (memoryId: string) => Promise<void>;
}): ReactElement {
  const [key, setKey] = useState('');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [category, setCategory] = useState<MemoryCategory>('ARCHITECTURE_DECISION');
  const [tagsRaw, setTagsRaw] = useState('');

  return (
    <div className="space-y-6" data-testid="view-memory">
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* FTS5 Search & Memory Entries */}
        <div className="space-y-6 lg:col-span-7">
          <SectionCard
            title={`SQLite FTS5 BM25 Memory Explorer (${String(props.memories.length)})`}
            subtitle="Full-text indexed, versioned project facts, root-cause notes, and verification lessons."
          >
            <form
              className="flex flex-wrap gap-2 text-xs"
              onSubmit={(e) => {
                e.preventDefault();
                void props.onExecuteSearch();
              }}
            >
              <input
                type="search"
                value={props.searchQuery}
                onChange={(e) => props.onSearchChange(e.target.value)}
                placeholder="FTS5 full-text query (e.g. loopback, sqlite, architecture)…"
                aria-label="Search Project Memory (FTS5)"
                data-testid="memory-search-input"
                className="nf-input flex-1 min-w-48"
              />
              <select
                value={props.categoryFilter}
                onChange={(e) =>
                  props.onCategoryChange(e.target.value as MemoryCategory | 'ALL')
                }
                aria-label="Filter Memory Category"
                className="nf-input"
              >
                <option value="ALL">All Categories</option>
                {ALL_MEMORY_CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
              <button
                type="submit"
                data-testid="memory-search-submit"
                className="nf-btn nf-btn-primary"
              >
                <Search size={13} />
                Search FTS5
              </button>
            </form>

            <div className="mt-4 space-y-3">
              {props.memories.length === 0 ? (
                <EmptyStateCard
                  title="No Matching Memory Entries"
                  description="Add a versioned project memory entry on the right or clear the current FTS5 search query."
                />
              ) : (
                props.memories.map(({ entry, score, snippet }) => (
                  <div
                    key={entry.id}
                    data-testid={`memory-entry-${entry.key}`}
                    style={{ borderColor: 'var(--nf-border)' }}
                    className="rounded-xl border p-3.5 space-y-2 text-xs"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-semibold">{entry.title}</span>
                          <StatusBadge label={entry.category} tone="azure" mono />
                          <StatusBadge label={`v${String(entry.version)}`} tone="neutral" mono />
                          {score !== null ? (
                            <StatusBadge label={`BM25 ${score.toFixed(2)}`} tone="emerald" mono />
                          ) : null}
                        </div>
                        <div style={{ color: 'var(--nf-ink-muted)' }} className="nf-mono mt-0.5 text-[11px]">
                          key={entry.key} · ~{String(entry.tokenEstimate)} tok · trust={entry.trust}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={props.busy}
                        onClick={() => void props.onDeleteMemory(entry.id)}
                        aria-label={`Delete memory ${entry.title}`}
                        className="nf-btn nf-btn-rose px-2 py-1"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                    <p style={{ color: 'var(--nf-ink-secondary)' }} className="whitespace-pre-wrap leading-relaxed">
                      {snippet ?? entry.body}
                    </p>
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <div className="flex flex-wrap gap-1">
                        {entry.tags.map((tag) => (
                          <StatusBadge key={tag} label={`#${tag}`} tone="neutral" mono />
                        ))}
                      </div>
                      <MonoDigest value={entry.contentSha256} prefix="sha256" />
                    </div>
                  </div>
                ))
              )}
            </div>
          </SectionCard>
        </div>

        {/* Add Memory Form + Secret-Free Handoff Inspector */}
        <div className="space-y-6 lg:col-span-5">
          <SectionCard
            title="Write Versioned Memory Entry"
            subtitle="Automatically scanned & redacted for secrets before SQLite FTS5 indexing."
          >
            <form
              className="space-y-3 text-xs"
              onSubmit={(e) => {
                e.preventDefault();
                if (!key.trim() || !title.trim() || !body.trim()) return;
                const tags = tagsRaw
                  .split(',')
                  .map((t) => t.trim())
                  .filter((t) => t.length > 0);
                void props
                  .onAddMemory({
                    key: key.trim(),
                    title: title.trim(),
                    body: body.trim(),
                    category,
                    tags,
                  })
                  .then(() => {
                    setKey('');
                    setTitle('');
                    setBody('');
                    setTagsRaw('');
                  });
              }}
            >
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block font-medium">
                  Memory Key *
                  <input
                    type="text"
                    value={key}
                    onChange={(e) => setKey(e.target.value)}
                    placeholder="arch:loopback-guard"
                    data-testid="memory-key-input"
                    className="nf-input nf-mono mt-1 w-full"
                    required
                  />
                </label>
                <label className="block font-medium">
                  Category
                  <select
                    value={category}
                    onChange={(e) => setCategory(e.target.value as MemoryCategory)}
                    aria-label="New Memory Category"
                    className="nf-input mt-1 w-full"
                  >
                    {ALL_MEMORY_CATEGORIES.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <label className="block font-medium">
                Title *
                <input
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="Concise memory summary"
                  data-testid="memory-title-input"
                  className="nf-input mt-1 w-full"
                  required
                />
              </label>

              <label className="block font-medium">
                Body *
                <textarea
                  rows={3}
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  placeholder="Detailed technical fact, root cause, or convention…"
                  data-testid="memory-body-input"
                  className="nf-input mt-1 w-full"
                  required
                />
              </label>

              <label className="block font-medium">
                Tags (comma-separated)
                <input
                  type="text"
                  value={tagsRaw}
                  onChange={(e) => setTagsRaw(e.target.value)}
                  placeholder="sqlite, security, verification"
                  className="nf-input mt-1 w-full"
                />
              </label>

              <button
                type="submit"
                data-testid="add-memory-submit"
                disabled={props.busy}
                className="nf-btn nf-btn-primary w-full"
              >
                <Plus size={14} />
                {props.busy ? 'Persisting…' : 'Save Memory to SQLite FTS5'}
              </button>
            </form>
          </SectionCard>

          <SectionCard
            title={`Secret-Free HandoffPackage Inspector (${String(props.handoffs.length)})`}
            subtitle="Cross-agent context transfers verified secret-free (secretScanPassed: true)."
          >
            {props.handoffs.length === 0 ? (
              <p style={{ color: 'var(--nf-ink-muted)' }} className="text-xs">
                No cross-agent HandoffPackages generated yet (triggered on DAG downstream edges, quota fallback, or gate rework).
              </p>
            ) : (
              <div className="max-h-80 overflow-y-auto space-y-2.5 text-xs">
                {props.handoffs.map((h) => (
                  <div
                    key={h.id}
                    style={{ backgroundColor: 'var(--nf-bg-muted)' }}
                    className="rounded-lg p-3 space-y-1.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <StatusBadge label={h.reason} tone="azure" mono />
                      <StatusBadge
                        label={`SECRET_FREE (redacted:${String(h.redactionCount)})`}
                        tone="emerald"
                        mono
                      />
                    </div>
                    <div className="nf-mono text-[11px]">
                      task={shortDigest(h.taskId, 14)} · attempt {String(h.fromAttempt)}→{String(h.toAttempt)}
                    </div>
                    <p style={{ color: 'var(--nf-ink-secondary)' }} className="line-clamp-2">
                      {h.goalSummary}
                    </p>
                    <MonoDigest value={h.packageSha256} prefix="sha256" />
                  </div>
                ))}
              </div>
            )}
          </SectionCard>
        </div>
      </div>
    </div>
  );
}

// ============================================================================
// 11. Skills Registry View
// ============================================================================

export function SkillsRegistryView(props: {
  readonly skills: readonly StudioInstalledSkill[];
  readonly lastVerifyResult: StudioSkillVerificationResult | null;
  readonly globalQuery: string;
  readonly busySkillId: string | null;
  readonly onVerifySkill: (skillId: string) => Promise<void>;
  readonly onToggleSkill: (skillId: string, enabled: boolean) => Promise<void>;
  readonly onSeedSkills: () => Promise<void>;
}): ReactElement {
  const q = props.globalQuery.trim().toLowerCase();
  const filtered = props.skills.filter(
    (s) =>
      !q ||
      s.id.toLowerCase().includes(q) ||
      s.name.toLowerCase().includes(q) ||
      s.metadata.description.toLowerCase().includes(q),
  );

  return (
    <div className="space-y-6" data-testid="view-skills">
      <SectionCard
        title={`Skills Registry & SHA-256 Integrity Gate (${String(filtered.length)})`}
        subtitle="Checksum-pinned prompt & capability bundles with default-deny UNVERIFIED external guard and permission gating."
        actions={
          <button type="button" onClick={() => void props.onSeedSkills()} className="nf-btn">
            <Sparkles size={13} />
            Seed Built-in Skills
          </button>
        }
      >
        {props.lastVerifyResult ? (
          <div
            style={{
              backgroundColor: props.lastVerifyResult.valid
                ? 'var(--nf-accent-emerald-soft)'
                : 'var(--nf-accent-rose-soft)',
              borderColor: props.lastVerifyResult.valid
                ? 'var(--nf-accent-emerald)'
                : 'var(--nf-accent-rose)',
              color: props.lastVerifyResult.valid
                ? 'var(--nf-accent-emerald-ink)'
                : 'var(--nf-accent-rose-ink)',
            }}
            className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs font-medium"
          >
            <span>
              Checksum Verification [{props.lastVerifyResult.id}]: {props.lastVerifyResult.message} (
              {String(props.lastVerifyResult.verifiedFiles)} files verified)
            </span>
            <MonoDigest value={props.lastVerifyResult.manifestSha256} prefix="manifest" />
          </div>
        ) : null}

        {filtered.length === 0 ? (
          <EmptyStateCard
            title="No Skills Installed in Registry"
            description="Seed the 4 built-in SHA-256 pinned skills (code-analyzer, tdd-bugfix, security-scanner, doc-synchronizer) to inspect manifests and verify checksums."
            action={
              <button
                type="button"
                onClick={() => void props.onSeedSkills()}
                className="nf-btn nf-btn-primary"
              >
                Seed 4 Built-in Skills
              </button>
            }
          />
        ) : (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            {filtered.map((skill) => {
              const isBusy = props.busySkillId === skill.id;
              return (
                <div
                  key={skill.id}
                  style={{ borderColor: 'var(--nf-border-strong)' }}
                  className="rounded-xl border p-4 space-y-3 text-xs"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold">{skill.name}</span>
                        <StatusBadge label={`v${skill.version}`} tone="neutral" mono />
                        <StatusBadge label={skill.trustTier} mono />
                        <StatusBadge
                          label={skill.enabled ? 'ENABLED' : 'DISABLED'}
                          tone={skill.enabled ? 'emerald' : 'neutral'}
                          mono
                        />
                      </div>
                      <div style={{ color: 'var(--nf-ink-muted)' }} className="nf-mono mt-0.5 text-[11px]">
                        id={skill.id} · author={skill.metadata.author} · {skill.metadata.license}
                      </div>
                    </div>

                    <div className="flex gap-1.5">
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void props.onVerifySkill(skill.id)}
                        className="nf-btn"
                      >
                        <ShieldCheck size={13} />
                        Verify SHA-256
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void props.onToggleSkill(skill.id, !skill.enabled)}
                        className={`nf-btn ${skill.enabled ? 'nf-btn-emerald' : ''}`}
                      >
                        {skill.enabled ? 'Disable' : 'Enable'}
                      </button>
                    </div>
                  </div>

                  <p style={{ color: 'var(--nf-ink-secondary)' }}>{skill.metadata.description}</p>

                  <div className="flex flex-wrap gap-1.5">
                    {skill.metadata.permissions.map((perm) => (
                      <StatusBadge
                        key={perm}
                        label={perm === 'net:outbound' ? `${perm} (APPROVAL REQ)` : perm}
                        tone={perm === 'net:outbound' ? 'amber' : 'azure'}
                        mono
                      />
                    ))}
                  </div>

                  <div
                    style={{ backgroundColor: 'var(--nf-bg-muted)' }}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg p-2"
                  >
                    <span className="nf-mono text-[11px]">
                      {String(skill.manifest.files.length)} files · entry={skill.metadata.entryPoint}
                    </span>
                    <MonoDigest value={skill.manifest.manifestSha256} prefix="sha256" />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </SectionCard>
    </div>
  );
}

// ============================================================================
// 12. Budget Analytics View
// ============================================================================

export function BudgetAnalyticsView(props: {
  readonly budget: StudioBudgetPayload | null;
  readonly ledger: readonly BudgetLedgerEntry[];
  readonly busy: boolean;
  readonly onSavePolicy: (input: UpdateBudgetPolicyInput) => Promise<void>;
}): ReactElement {
  const summary = props.budget?.summary ?? null;
  const [scope, setScope] = useState<BudgetScope>('PROJECT');
  const [hardCapUsdRaw, setHardCapUsdRaw] = useState<string>(
    summary?.policy.hardCapUsd !== null && summary?.policy.hardCapUsd !== undefined
      ? String(summary.policy.hardCapUsd)
      : '25',
  );
  const [hardCapTokensRaw, setHardCapTokensRaw] = useState<string>(
    summary?.policy.hardCapTokens !== null && summary?.policy.hardCapTokens !== undefined
      ? String(summary.policy.hardCapTokens)
      : '',
  );
  const [softWarnRatioRaw, setSoftWarnRatioRaw] = useState<string>(
    String(summary?.policy.softWarnRatio ?? 0.8),
  );

  const hardCap = summary?.policy.hardCapUsd ?? null;
  const totalUsd = summary?.totalAccountedUsd ?? 0;
  const utilizationPct =
    hardCap && hardCap > 0 ? Math.min(100, (totalUsd / hardCap) * 100) : 0;

  return (
    <div className="space-y-6" data-testid="view-budget">
      {/* 4-Tier Provenance Cards */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <MetricCard
          label="1. MEASURED Spend"
          value={formatUsd(summary?.measuredUsd ?? 0)}
          detail={COST_PROVENANCE_TIERS[0]?.description}
          accent="emerald"
          badge={<ProvenanceBadge provenance="MEASURED" />}
        />
        <MetricCard
          label="2. ESTIMATED Spend"
          value={formatUsd(summary?.estimatedUsd ?? 0)}
          detail={COST_PROVENANCE_TIERS[1]?.description}
          accent="amber"
          badge={<ProvenanceBadge provenance="ESTIMATED" />}
        />
        <MetricCard
          label="3. USER_CONFIGURED Spend"
          value={formatUsd(summary?.userConfiguredUsd ?? 0)}
          detail={COST_PROVENANCE_TIERS[2]?.description}
          accent="amber"
          badge={<ProvenanceBadge provenance="USER_CONFIGURED" />}
        />
        <MetricCard
          label="4. UNKNOWN Cost Entries"
          value={`${String(summary?.unknownCostEntryCount ?? 0)} entries`}
          detail={COST_PROVENANCE_TIERS[3]?.description}
          accent="neutral"
          badge={<ProvenanceBadge provenance="UNKNOWN" />}
        />
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Cap Bar & Utilization */}
        <SectionCard
          title="Budget Cap Utilization & Auto-Pause Guard"
          subtitle="Hard caps trigger AUTO_PAUSE_CHECKPOINT before dispatch so runs never silently overrun limits."
          className="lg:col-span-7"
        >
          {!summary ? (
            <EmptyStateCard
              title="No Project Budget Summary Yet"
              description="Configure a budget policy on the right to enforce soft warning thresholds and hard USD/token caps."
            />
          ) : (
            <div className="space-y-4 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <StatusBadge label={summary.state} mono />
                  <span className="nf-mono">
                    Total Accounted: <strong>{formatUsd(summary.totalAccountedUsd)}</strong> /{' '}
                    {hardCap !== null ? formatUsd(hardCap) : 'Uncapped'}
                  </span>
                </div>
                <span className="nf-mono">
                  Remaining: {summary.remainingUsd !== null ? formatUsd(summary.remainingUsd) : '∞'}
                </span>
              </div>

              <div
                style={{ backgroundColor: 'var(--nf-bg-muted)', borderColor: 'var(--nf-border)' }}
                className="relative h-4 w-full overflow-hidden rounded-full border"
              >
                <div
                  style={{
                    width: `${utilizationPct.toFixed(1)}%`,
                    backgroundColor:
                      summary.state === 'PAUSED_HARD_CAP'
                        ? 'var(--nf-accent-rose)'
                        : summary.state === 'WARNING'
                          ? 'var(--nf-accent-amber)'
                          : 'var(--nf-accent-emerald)',
                  }}
                  className="h-full transition-all"
                />
              </div>

              <div style={{ color: 'var(--nf-ink-muted)' }} className="nf-mono flex justify-between text-[11px]">
                <span>0%</span>
                <span>Soft Warn: {Math.round(summary.policy.softWarnRatio * 100)}%</span>
                <span>Hard Cap: {hardCap !== null ? formatUsd(hardCap) : 'None'}</span>
              </div>
            </div>
          )}
        </SectionCard>

        {/* Budget Policy Configuration Form */}
        <SectionCard
          title="Configure Budget Governance Policy"
          subtitle="Persists directly via POST /api/v1/budget."
          className="lg:col-span-5"
        >
          <form
            className="space-y-3 text-xs"
            onSubmit={(e) => {
              e.preventDefault();
              const parsedUsd = hardCapUsdRaw.trim() ? Number(hardCapUsdRaw) : null;
              const parsedTok = hardCapTokensRaw.trim() ? Number(hardCapTokensRaw) : null;
              const parsedWarn = Number(softWarnRatioRaw);
              void props.onSavePolicy({
                scope,
                hardCapUsd: parsedUsd !== null && Number.isFinite(parsedUsd) && parsedUsd > 0 ? parsedUsd : null,
                hardCapTokens:
                  parsedTok !== null && Number.isFinite(parsedTok) && parsedTok > 0
                    ? Math.round(parsedTok)
                    : null,
                softWarnRatio:
                  Number.isFinite(parsedWarn) && parsedWarn >= 0.1 && parsedWarn <= 0.99
                    ? parsedWarn
                    : 0.8,
              });
            }}
          >
            <label className="block font-medium">
              Policy Scope
              <select
                value={scope}
                onChange={(e) => setScope(e.target.value as BudgetScope)}
                aria-label="Budget Policy Scope"
                className="nf-input mt-1 w-full"
              >
                <option value="PROJECT">PROJECT</option>
                <option value="WORKFLOW_RUN">WORKFLOW_RUN</option>
                <option value="TASK">TASK</option>
                <option value="AGENT">AGENT</option>
              </select>
            </label>

            <div className="grid grid-cols-2 gap-3">
              <label className="block font-medium">
                Hard Cap (USD)
                <input
                  type="number"
                  step="0.01"
                  min="0.01"
                  value={hardCapUsdRaw}
                  onChange={(e) => setHardCapUsdRaw(e.target.value)}
                  placeholder="25.00"
                  className="nf-input nf-mono mt-1 w-full"
                />
              </label>
              <label className="block font-medium">
                Soft Warn Ratio (0.1–0.99)
                <input
                  type="number"
                  step="0.05"
                  min="0.1"
                  max="0.99"
                  value={softWarnRatioRaw}
                  onChange={(e) => setSoftWarnRatioRaw(e.target.value)}
                  className="nf-input nf-mono mt-1 w-full"
                />
              </label>
            </div>

            <label className="block font-medium">
              Hard Cap Tokens (Optional)
              <input
                type="number"
                step="1000"
                min="100"
                value={hardCapTokensRaw}
                onChange={(e) => setHardCapTokensRaw(e.target.value)}
                placeholder="e.g. 500000"
                className="nf-input nf-mono mt-1 w-full"
              />
            </label>

            <button
              type="submit"
              data-testid="save-budget-policy-btn"
              disabled={props.busy}
              className="nf-btn nf-btn-primary w-full"
            >
              <DollarSign size={14} />
              {props.busy ? 'Saving Policy…' : 'Save Budget Policy'}
            </button>
          </form>
        </SectionCard>
      </div>

      {/* Provenance-Separated Ledger */}
      <SectionCard
        title={`Append-Only Cost Ledger (${String(props.ledger.length)} entries)`}
        subtitle="Every attempt records explicit cost provenance and calculation methodology."
      >
        {props.ledger.length === 0 ? (
          <p style={{ color: 'var(--nf-ink-muted)' }} className="text-xs">
            No ledger entries recorded yet.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr style={{ color: 'var(--nf-ink-muted)', borderColor: 'var(--nf-border)' }} className="border-b">
                  <th className="pb-2 font-medium">Recorded</th>
                  <th className="pb-2 font-medium">Task</th>
                  <th className="pb-2 font-medium">Agent</th>
                  <th className="pb-2 font-medium">Provenance</th>
                  <th className="pb-2 font-medium">Tokens (In / Out)</th>
                  <th className="pb-2 font-medium">Cost USD</th>
                  <th className="pb-2 font-medium">Note</th>
                </tr>
              </thead>
              <tbody className="divide-y" style={{ borderColor: 'var(--nf-border)' }}>
                {props.ledger.slice(0, 50).map((entry) => (
                  <tr key={entry.id}>
                    <td className="nf-mono py-2 pr-2">{formatTimestampShort(entry.recordedAt)}</td>
                    <td className="py-2 pr-2">
                      <MonoDigest value={entry.taskId} chars={14} />
                    </td>
                    <td className="nf-mono py-2 pr-2">{shortDigest(entry.agentId, 14)}</td>
                    <td className="py-2 pr-2">
                      <ProvenanceBadge provenance={entry.provenance} />
                    </td>
                    <td className="nf-mono py-2 pr-2">
                      {entry.inputTokens ?? '—'} / {entry.outputTokens ?? '—'}
                    </td>
                    <td className="nf-mono py-2 pr-2 font-semibold">{formatUsd(entry.costUsd)}</td>
                    <td style={{ color: 'var(--nf-ink-muted)' }} className="py-2">
                      {entry.calculationNote}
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
// 13. Execution Logs View
// ============================================================================

export function ExecutionLogsView(props: {
  readonly eventsPayload: StudioEventsPayload | null;
  readonly liveEvents: readonly EventRecord[];
  readonly runs: readonly StudioRunSummary[];
  readonly globalQuery: string;
  readonly onRefresh: () => void;
}): ReactElement {
  const [typeFilter, setTypeFilter] = useState<EventType | 'ALL'>('ALL');
  const [runFilter, setRunFilter] = useState<string>('ALL');
  const [paused, setPaused] = useState(false);

  // Merge persisted events + live SSE events deduplicated by seq
  const bySeq = new Map<number, EventRecord>();
  for (const e of props.eventsPayload?.events ?? []) {
    bySeq.set(e.seq, e);
  }
  if (!paused) {
    for (const e of props.liveEvents) {
      bySeq.set(e.seq, e);
    }
  }
  const merged = [...bySeq.values()].sort((a, b) => b.seq - a.seq);
  const filtered = filterEvents(merged, {
    type: typeFilter,
    runId: runFilter,
    query: props.globalQuery,
  });

  const chainValid = props.eventsPayload?.chainValid ?? true;
  const head = props.eventsPayload?.head ?? { seq: 0, hash: '0'.repeat(64) };

  return (
    <div className="space-y-6" data-testid="view-logs">
      <SectionCard
        title="Append-Only Hash-Chained Execution Logs & Live SSE Stream"
        subtitle="SQLite triggers forbid UPDATE/DELETE on events; each envelope hashes prevHash + canonicalJson(envelope)."
        actions={
          <>
            <StatusBadge
              label={chainValid ? `CHAIN VALID (seq #${String(head.seq)})` : 'CHAIN TAMPERED'}
              tone={chainValid ? 'emerald' : 'rose'}
              mono
            />
            <button
              type="button"
              onClick={() => setPaused((p) => !p)}
              className="nf-btn"
            >
              {paused ? <Play size={13} /> : <Pause size={13} />}
              {paused ? 'Resume Live Tail' : 'Pause Live Tail'}
            </button>
            <button type="button" onClick={props.onRefresh} className="nf-btn">
              <RefreshCw size={13} />
              Verify Chain
            </button>
          </>
        }
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 text-xs">
          <select
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value as EventType | 'ALL')}
            aria-label="Filter Event Type"
            className="nf-input"
          >
            <option value="ALL">All 58 Canonical Event Types</option>
            {ALL_EVENT_TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>

          <select
            value={runFilter}
            onChange={(e) => setRunFilter(e.target.value)}
            aria-label="Filter Events by Run"
            className="nf-input"
          >
            <option value="ALL">All Workflow Runs</option>
            {props.runs.map((r) => (
              <option key={r.id} value={r.id}>
                {shortDigest(r.id, 14)} · {r.workflowId ?? 'custom'}
              </option>
            ))}
          </select>
        </div>

        <div className="mt-4 space-y-2">
          {filtered.length === 0 ? (
            <EmptyStateCard
              title="No Matching Events in Chain"
              description="Events appear here in real time as workflows plan, acquire leases, execute tasks, and pass G1–G8 verification."
            />
          ) : (
            filtered.slice(0, 120).map((evt) => (
              <div
                key={evt.id}
                style={{ backgroundColor: 'var(--nf-bg-muted)', borderColor: 'var(--nf-border)' }}
                className="rounded-lg border p-3 text-xs space-y-1.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="nf-mono font-bold" style={{ color: 'var(--nf-accent-azure)' }}>
                      #{String(evt.seq)}
                    </span>
                    <StatusBadge label={evt.type} tone="azure" mono />
                    <StatusBadge label={evt.trust} tone="neutral" mono />
                    {evt.taskId ? <MonoDigest value={evt.taskId} chars={14} /> : null}
                  </div>
                  <div className="flex items-center gap-2 nf-mono text-[11px]" style={{ color: 'var(--nf-ink-muted)' }}>
                    <Link2 size={12} />
                    <span>
                      {shortDigest(evt.prevHash, 8)} → {shortDigest(evt.hash, 8)}
                    </span>
                    <span>{formatTimestampShort(evt.occurredAt)}</span>
                  </div>
                </div>
                <pre
                  style={{ color: 'var(--nf-ink-secondary)' }}
                  className="nf-mono overflow-x-auto text-[11px] leading-relaxed m-0"
                >
                  {JSON.stringify(evt.payload)}
                </pre>
              </div>
            ))
          )}
        </div>
      </SectionCard>
    </div>
  );
}

// ============================================================================
// 14. Settings & Doctor View
// ============================================================================

export function SettingsView(props: {
  readonly settings: StudioSettingsPayload | null;
  readonly doctor: DoctorReport | null;
  readonly theme: StudioTheme;
  readonly defaultRoutingPolicy: RoutingPolicyName;
  readonly doctorBusy: boolean;
  readonly onToggleTheme: () => void;
  readonly onChangeDefaultPolicy: (policy: RoutingPolicyName) => void;
  readonly onRunDoctor: () => Promise<void>;
}): ReactElement {
  const s = props.settings;
  const doc = props.doctor;

  return (
    <div className="space-y-6" data-testid="view-settings">
      {/* Security, Loopback & Zero-Telemetry Cards */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <MetricCard
          label="Loopback Binding"
          value={s ? `${s.host}:${String(s.port)}` : '127.0.0.1'}
          detail="0.0.0.0 rejected; DNS-rebinding Host + Origin CSRF guard active"
          accent="emerald"
          badge={<StatusBadge label="LOOPBACK ONLY" tone="emerald" mono />}
        />
        <MetricCard
          label="Outbound Telemetry"
          value="OFF (Zero Phone-Home)"
          detail="100% local SQLite WAL storage; zero analytics beacons"
          accent="emerald"
          badge={<Database size={14} style={{ color: 'var(--nf-accent-emerald)' }} />}
        />
        <MetricCard
          label="Doctor Health Status"
          value={doc ? (doc.ok ? 'HEALTHY' : 'ISSUES_FOUND') : 'Checking…'}
          detail={doc ? `${doc.nodeVersion} · ${doc.platform}` : 'Node >= 24 + node:sqlite'}
          accent={doc?.ok !== false ? 'emerald' : 'rose'}
        />
        <MetricCard
          label="Mock / Demo Gate"
          value={s?.allowMock ? 'MOCK_ALLOWED' : 'PRODUCTION_STRICT'}
          detail={s?.isDemoMode ? 'Demo mode enabled' : 'Demo benchmarks opt-in only'}
          accent={s?.allowMock ? 'amber' : 'azure'}
        />
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Live Doctor Checks */}
        <SectionCard
          title="Live Control-Plane Doctor Diagnostics (/api/v1/doctor)"
          subtitle="Real-time checks across Node 24 SQLite WAL, SHA-256 event chain, Git worktrees, optional Rust/Tauri toolchain, and host CLIs."
          actions={
            <button
              type="button"
              disabled={props.doctorBusy}
              onClick={() => void props.onRunDoctor()}
              className="nf-btn nf-btn-primary"
            >
              <RefreshCw size={13} />
              {props.doctorBusy ? 'Probing…' : 'Run Doctor Checks'}
            </button>
          }
          className="lg:col-span-7"
        >
          <div className="space-y-2.5 text-xs">
            {(doc?.checks ?? []).map((chk) => (
              <div
                key={chk.id}
                style={{ backgroundColor: 'var(--nf-bg-muted)' }}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg p-3"
              >
                <div>
                  <div className="font-semibold">{chk.label}</div>
                  <div style={{ color: 'var(--nf-ink-muted)' }} className="nf-mono mt-0.5 text-[11px]">
                    {chk.detail}
                  </div>
                </div>
                <StatusBadge label={chk.status} mono />
              </div>
            ))}

            {doc && doc.discoveredAgents.length > 0 ? (
              <div className="pt-2">
                <div className="mb-2 font-semibold">Discovered Host Adapter Binaries</div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {doc.discoveredAgents.map((ag) => (
                    <div
                      key={ag.adapterId}
                      style={{ borderColor: 'var(--nf-border)' }}
                      className="flex items-center justify-between rounded-lg border px-3 py-2"
                    >
                      <span className="nf-mono font-medium">{ag.adapterId}</span>
                      <StatusBadge
                        label={ag.installed ? `INSTALLED ${ag.version ?? ''}`.trim() : 'NOT_FOUND'}
                        tone={ag.installed ? 'emerald' : 'neutral'}
                        mono
                      />
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        </SectionCard>

        {/* Operator Preferences */}
        <SectionCard
          title="Studio Appearance & Routing Preferences"
          subtitle="Persisted locally in browser storage; zero external sync."
          className="lg:col-span-5"
        >
          <div className="space-y-4 text-xs">
            <div
              style={{ backgroundColor: 'var(--nf-bg-muted)' }}
              className="flex items-center justify-between rounded-lg p-3"
            >
              <div>
                <div className="font-semibold">Color Theme (Argon Lumina / Carbon Slate)</div>
                <div style={{ color: 'var(--nf-ink-muted)' }} className="mt-0.5">
                  Active mode: <strong className="nf-mono uppercase">{props.theme}</strong>
                </div>
              </div>
              <button type="button" onClick={props.onToggleTheme} className="nf-btn">
                {props.theme === 'light' ? <Moon size={14} /> : <Sun size={14} />}
                Switch to {props.theme === 'light' ? 'Dark' : 'Light'}
              </button>
            </div>

            <div>
              <label className="block font-semibold">
                Default Workflow Routing Policy
                <select
                  value={props.defaultRoutingPolicy}
                  onChange={(e) =>
                    props.onChangeDefaultPolicy(e.target.value as RoutingPolicyName)
                  }
                  aria-label="Default Routing Policy Preference"
                  className="nf-input mt-1.5 w-full"
                >
                  {ROUTING_POLICY_OPTIONS.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            {s?.builtinPolicies ? (
              <div className="space-y-2 pt-1">
                <div className="font-semibold">Built-in Policy Weight Reference</div>
                {Object.entries(s.builtinPolicies).map(([polName, weights]) => (
                  <div
                    key={polName}
                    style={{ borderColor: 'var(--nf-border)' }}
                    className="rounded-lg border p-2.5"
                  >
                    <div className="nf-mono font-semibold">{polName}</div>
                    <div style={{ color: 'var(--nf-ink-muted)' }} className="nf-mono mt-1 text-[11px]">
                      {Object.entries(weights)
                        .filter(([, w]) => w > 0)
                        .map(([k, w]) => `${k}:${w.toFixed(2)}`)
                        .join(' · ')}
                    </div>
                  </div>
                ))}
              </div>
            ) : null}

            <div style={{ color: 'var(--nf-ink-muted)' }} className="flex items-center gap-1.5 pt-1 text-[11px]">
              <CheckCircle2 size={13} style={{ color: 'var(--nf-accent-emerald)' }} />
              Session authenticated via HttpOnly SameSite=Strict loopback cookie.
            </div>
          </div>
        </SectionCard>
      </div>
    </div>
  );
}
