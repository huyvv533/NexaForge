// SPDX-License-Identifier: Apache-2.0
import { useState, type ReactElement } from 'react';
import { Award, CheckCircle2, ShieldAlert, ShieldCheck } from 'lucide-react';
import {
  ALL_BENCHMARK_CATEGORIES,
  GATE_METADATA,
  VERIFICATION_LADDER,
} from '../constants.js';
import {
  formatDurationMs,
  formatTimestampShort,
  formatUsd,
  shortDigest,
} from '../normalizers.js';
import type {
  BenchmarkCategory,
  StudioBenchmarksPayload,
  StudioVerificationRecord,
  Task,
} from '../types.js';
import {
  EmptyStateCard,
  MonoDigest,
  ProvenanceBadge,
  SectionCard,
  StatusBadge,
  VerificationLevelBadge,
} from '../components/Primitives.js';

// ============================================================================
// 7. Agent Benchmark View
// ============================================================================

export function BenchmarkView(props: {
  readonly benchmarks: StudioBenchmarksPayload | null;
  readonly includeDemo: boolean;
  readonly categoryFilter: BenchmarkCategory | 'ALL';
  readonly globalQuery: string;
  readonly onToggleDemo: (includeDemo: boolean) => void;
  readonly onCategoryChange: (cat: BenchmarkCategory | 'ALL') => void;
}): ReactElement {
  const leaderboard = props.benchmarks?.leaderboard ?? [];
  const runs = props.benchmarks?.runs ?? [];
  const cases = props.benchmarks?.cases ?? [];
  const q = props.globalQuery.trim().toLowerCase();

  const filteredLeaderboard = leaderboard.filter(
    (entry) =>
      (!q ||
        entry.agentId.toLowerCase().includes(q) ||
        entry.category.toLowerCase().includes(q) ||
        entry.directiveDomain.toLowerCase().includes(q) ||
        entry.provenance.toLowerCase().includes(q)) &&
      (props.categoryFilter === 'ALL' || entry.category === props.categoryFilter),
  );

  return (
    <div className="space-y-6" data-testid="view-benchmarks">
      {/* Honest Provenance Disclosure Header */}
      <SectionCard
        title="13-Category Agent Benchmark Scorecard & Leaderboard"
        subtitle="Zero hardcoded vendor favoritism: agents remain UNRATED / INSUFFICIENT_DATA until real benchmark runs complete (n >= 5 for MEASURED)."
        actions={
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium">
            <input
              type="checkbox"
              checked={props.includeDemo}
              onChange={(e) => props.onToggleDemo(e.target.checked)}
              data-testid="toggle-benchmark-demo"
            />
            <span>Include Opt-In Seed Fixtures</span>
            <StatusBadge label="DEMO" tone="amber" mono />
          </label>
        }
      >
        {props.includeDemo ? (
          <div
            role="note"
            style={{
              backgroundColor: 'var(--nf-accent-amber-soft)',
              borderColor: 'var(--nf-accent-amber)',
              color: 'var(--nf-accent-amber-ink)',
            }}
            className="mb-4 rounded-lg border px-3 py-2 text-xs font-medium"
          >
            DEMO MODE ACTIVE — Seed benchmark rows are explicitly badged <code className="nf-mono">DEMO</code> and are excluded from production routing unless demo mode is explicitly enabled.
          </div>
        ) : null}

        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            onClick={() => props.onCategoryChange('ALL')}
            className={`nf-btn text-xs ${props.categoryFilter === 'ALL' ? 'nf-btn-primary' : ''}`}
          >
            All 13 Categories
          </button>
          {ALL_BENCHMARK_CATEGORIES.map((cat) => (
            <button
              key={cat}
              type="button"
              onClick={() => props.onCategoryChange(cat)}
              className={`nf-btn nf-mono text-[11px] ${props.categoryFilter === cat ? 'nf-btn-primary' : ''}`}
            >
              {cat}
            </button>
          ))}
        </div>
      </SectionCard>

      {/* Leaderboard Table */}
      <SectionCard
        title={`Category Scorecard (${String(filteredLeaderboard.length)} rows)`}
        subtitle="Ranked conservatively using Wilson 95% lower confidence bound and composite quality."
      >
        {filteredLeaderboard.length === 0 ? (
          <EmptyStateCard
            title="No Measured Benchmark Rows Yet (UNRATED)"
            description="All agents start with neutral UNRATED priors. Run `nexaforge benchmark run` or toggle 'Include Opt-In Seed Fixtures (DEMO)' above to inspect sample scorecards."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr style={{ color: 'var(--nf-ink-muted)', borderColor: 'var(--nf-border)' }} className="border-b">
                  <th className="pb-2 font-medium">Agent</th>
                  <th className="pb-2 font-medium">Category</th>
                  <th className="pb-2 font-medium">Provenance</th>
                  <th className="pb-2 font-medium">Samples (n)</th>
                  <th className="pb-2 font-medium">Success Rate</th>
                  <th className="pb-2 font-medium">Wilson L95</th>
                  <th className="pb-2 font-medium">p50 Latency</th>
                  <th className="pb-2 font-medium">Median Cost</th>
                </tr>
              </thead>
              <tbody className="divide-y" style={{ borderColor: 'var(--nf-border)' }}>
                {filteredLeaderboard.slice(0, 65).map((row) => (
                  <tr key={`${row.agentId}-${row.category}-${row.provenance}`}>
                    <td className="nf-mono py-2 pr-2 font-medium">
                      <span className="inline-flex items-center gap-1.5">
                        <Award size={13} style={{ color: 'var(--nf-accent-azure)' }} />
                        {shortDigest(row.agentId, 18)}
                      </span>
                    </td>
                    <td className="nf-mono py-2 pr-2">{row.category}</td>
                    <td className="py-2 pr-2">
                      <div className="flex items-center gap-1">
                        <ProvenanceBadge provenance={row.provenance} />
                        {row.isDemoData && row.provenance !== 'DEMO' ? (
                          <StatusBadge label="DEMO" tone="amber" mono />
                        ) : null}
                      </div>
                    </td>
                    <td className="nf-mono py-2 pr-2">{String(row.n)}</td>
                    <td className="nf-mono py-2 pr-2">
                      {row.successRate !== null ? `${(row.successRate * 100).toFixed(1)}%` : 'UNRATED'}
                    </td>
                    <td className="nf-mono py-2 pr-2">
                      {row.wilsonLower95 !== null ? row.wilsonLower95.toFixed(3) : '—'}
                    </td>
                    <td className="nf-mono py-2 pr-2">{formatDurationMs(row.p50DurationMs)}</td>
                    <td className="nf-mono py-2">
                      {formatUsd(row.medianCostUsd)}{' '}
                      <span style={{ color: 'var(--nf-ink-muted)' }}>({row.costProvenance})</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </SectionCard>

      {/* Canonical 13-Case Suite & Recent Runs */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <SectionCard
          title={`Pinned Benchmark Case Catalog (${String(cases.length)})`}
          subtitle="Checksum-verified deterministic fixtures across all 13 engineering categories."
        >
          <div className="max-h-72 overflow-y-auto space-y-2 text-xs">
            {cases.map((c) => (
              <div
                key={c.id}
                style={{ backgroundColor: 'var(--nf-bg-muted)' }}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg p-2.5"
              >
                <div>
                  <div className="font-semibold">{c.title}</div>
                  <div style={{ color: 'var(--nf-ink-muted)' }} className="nf-mono text-[11px]">
                    {c.id} · {c.category}
                  </div>
                </div>
                <MonoDigest value={c.checksum} prefix="sha256" />
              </div>
            ))}
          </div>
        </SectionCard>

        <SectionCard
          title={`Recorded Benchmark Runs (${String(runs.length)})`}
          subtitle="Individual case executions with 8-gate outcomes and usage provenance."
        >
          {runs.length === 0 ? (
            <p style={{ color: 'var(--nf-ink-muted)' }} className="text-xs">
              No benchmark runs recorded in current view mode.
            </p>
          ) : (
            <div className="max-h-72 overflow-y-auto space-y-2 text-xs">
              {runs.slice(0, 25).map((r) => (
                <div
                  key={r.id}
                  style={{ backgroundColor: 'var(--nf-bg-muted)' }}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg p-2.5"
                >
                  <div>
                    <div className="nf-mono font-semibold">
                      {r.caseId} · {shortDigest(r.agentId, 14)}
                    </div>
                    <div style={{ color: 'var(--nf-ink-muted)' }} className="nf-mono text-[11px]">
                      {formatDurationMs(r.durationMs)} · {formatTimestampShort(r.startedAt)}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <StatusBadge label={r.isDemo ? 'DEMO' : 'MEASURED'} mono />
                    <StatusBadge label={r.finalDecision} mono />
                    <VerificationLevelBadge level={r.verificationLevel} />
                  </div>
                </div>
              ))}
            </div>
          )}
        </SectionCard>
      </div>
    </div>
  );
}

// ============================================================================
// 8. Verification Center View
// ============================================================================

export function VerificationCenterView(props: {
  readonly verifications: readonly StudioVerificationRecord[];
  readonly tasks: readonly Task[];
  readonly globalQuery: string;
  readonly onInspectTask: (taskId: string) => void;
}): ReactElement {
  const [decisionFilter, setDecisionFilter] = useState<'ALL' | 'ACCEPT' | 'REWORK' | 'REJECT'>(
    'ALL',
  );
  const taskById = new Map<string, Task>(props.tasks.map((t) => [t.id, t]));
  const q = props.globalQuery.trim().toLowerCase();

  const filtered = props.verifications.filter((v) => {
    if (decisionFilter !== 'ALL' && v.finalDecision !== decisionFilter) return false;
    if (q) {
      const task = taskById.get(v.taskId);
      const hay = `${v.id} ${v.taskId} ${task?.key ?? ''} ${v.finalDecision} ${v.verificationLevel} ${v.reportSha256}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  return (
    <div className="space-y-6" data-testid="view-verification">
      {/* 5 Distinct Verification Levels Reference */}
      <SectionCard
        title="5 Distinct Verification Levels (Strict Anti-Conflation Contract)"
        subtitle="Agent exit code 0 or self-reported success NEVER marks a task INDEPENDENTLY_VERIFIED."
      >
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-5 text-xs">
          {VERIFICATION_LADDER.map((lvl) => {
            const count = props.verifications.filter((v) => v.verificationLevel === lvl.level).length;
            return (
              <div
                key={lvl.level}
                style={{
                  backgroundColor: 'var(--nf-bg-muted)',
                  borderColor: 'var(--nf-border)',
                }}
                className="rounded-xl border p-3 flex flex-col justify-between gap-2"
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="nf-mono font-bold">L{String(lvl.ordinal)}</span>
                  <span className="nf-mono font-semibold">{String(count)}</span>
                </div>
                <VerificationLevelBadge level={lvl.level} />
                <p style={{ color: 'var(--nf-ink-muted)' }} className="text-[11px] leading-snug">
                  {lvl.description}
                </p>
              </div>
            );
          })}
        </div>
      </SectionCard>

      {/* 8-Gate Reports List */}
      <SectionCard
        title={`8-Gate Verification Reports (${String(filtered.length)})`}
        subtitle="Inspect G1 Execution Proof through G8 Final Decision, diff scope metrics, anti-test-tamper checks, and security findings."
        actions={
          <div className="flex gap-1.5">
            {(['ALL', 'ACCEPT', 'REWORK', 'REJECT'] as const).map((dec) => (
              <button
                key={dec}
                type="button"
                onClick={() => setDecisionFilter(dec)}
                className={`nf-btn nf-mono text-xs ${decisionFilter === dec ? 'nf-btn-primary' : ''}`}
              >
                {dec}
              </button>
            ))}
          </div>
        }
      >
        {filtered.length === 0 ? (
          <EmptyStateCard
            title="No Verification Reports Recorded Yet"
            description="Execute a workflow run to generate signed 8-gate VerificationReports with SHA-256 digests."
          />
        ) : (
          <div className="space-y-4">
            {filtered.map((ver) => {
              const task = taskById.get(ver.taskId);
              const allSecurityFindings = ver.gates.flatMap((g) => g.securityFindings ?? []);
              return (
                <div
                  key={ver.id}
                  style={{ borderColor: 'var(--nf-border-strong)' }}
                  className="rounded-xl border p-4 space-y-3 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusBadge label={ver.finalDecision} mono />
                      <VerificationLevelBadge level={ver.verificationLevel} />
                      <span style={{ color: 'var(--nf-ink-muted)' }} className="nf-mono">
                        (required: {ver.requiredLevel})
                      </span>
                      <button
                        type="button"
                        onClick={() => props.onInspectTask(ver.taskId)}
                        className="nf-mono font-semibold underline decoration-dotted"
                      >
                        {task ? `${task.key} (${shortDigest(ver.taskId, 12)})` : ver.taskId}
                      </button>
                    </div>
                    <div className="flex items-center gap-2">
                      <MonoDigest value={ver.reportSha256} prefix="sha256" />
                      <span style={{ color: 'var(--nf-ink-muted)' }} className="nf-mono">
                        {formatTimestampShort(ver.decidedAt)}
                      </span>
                    </div>
                  </div>

                  {/* 8 Gates Grid */}
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
                    {ver.gates.map((g) => {
                      const meta = GATE_METADATA.find((m) => m.id === g.gate);
                      const metricEntries = Object.entries(g.metrics ?? {});
                      return (
                        <div
                          key={g.gate}
                          style={{ backgroundColor: 'var(--nf-bg-muted)' }}
                          className="rounded-lg p-2.5 space-y-1"
                        >
                          <div className="flex items-center justify-between gap-1">
                            <span className="nf-mono font-semibold">
                              {meta ? `${meta.code} · ${meta.label}` : g.gate}
                            </span>
                            <StatusBadge label={g.outcome} mono />
                          </div>
                          <p style={{ color: 'var(--nf-ink-secondary)' }} className="line-clamp-2 text-[11px]">
                            {g.summary}
                          </p>
                          {metricEntries.length > 0 ? (
                            <div style={{ color: 'var(--nf-ink-muted)' }} className="nf-mono text-[10px]">
                              {metricEntries
                                .slice(0, 3)
                                .map(([k, v]) => `${k}=${String(v)}`)
                                .join(' · ')}
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>

                  {/* Security Findings & Anti-Tamper Banner */}
                  {allSecurityFindings.length > 0 ? (
                    <div
                      style={{
                        backgroundColor: 'var(--nf-accent-rose-soft)',
                        borderColor: 'var(--nf-accent-rose)',
                        color: 'var(--nf-accent-rose-ink)',
                      }}
                      className="rounded-lg border p-2.5 space-y-1"
                    >
                      <div className="flex items-center gap-1.5 font-semibold">
                        <ShieldAlert size={14} />
                        Security Findings ({String(allSecurityFindings.length)})
                      </div>
                      {allSecurityFindings.map((f, idx) => (
                        <div key={`${f.ruleId}-${String(idx)}`} className="nf-mono text-[11px]">
                          [{f.severity}] {f.ruleId} {f.path ? `@ ${f.path}` : ''} — {f.evidenceRedacted}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div style={{ color: 'var(--nf-accent-emerald-ink)' }} className="flex items-center gap-1.5 text-[11px] font-medium">
                      <ShieldCheck size={13} />
                      G2 scope containment, G3 anti-test-tamper, and G5 secret/security scan clean (0 blocking findings).
                    </div>
                  )}

                  {ver.reworkInstructions ? (
                    <div
                      style={{
                        backgroundColor: 'var(--nf-accent-amber-soft)',
                        color: 'var(--nf-accent-amber-ink)',
                      }}
                      className="rounded-lg p-2.5 text-[11px]"
                    >
                      <strong>Rework Instructions:</strong> {ver.reworkInstructions}
                    </div>
                  ) : (
                    <div style={{ color: 'var(--nf-ink-muted)' }} className="flex items-center gap-1 text-[11px]">
                      <CheckCircle2 size={12} />
                      Attempt <code className="nf-mono">{shortDigest(ver.attemptId, 14)}</code> verified deterministically.
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </SectionCard>
    </div>
  );
}
