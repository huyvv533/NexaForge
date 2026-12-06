// SPDX-License-Identifier: Apache-2.0
import type { ReactElement, ReactNode } from 'react';
import { AlertTriangle, Inbox, RefreshCw, ShieldCheck } from 'lucide-react';
import { shortDigest } from '../normalizers.js';
import type {
  BenchmarkProvenance,
  DagLayoutResult,
  Provenance,
  VerificationLevel,
} from '../types.js';

export type BadgeTone = 'azure' | 'emerald' | 'amber' | 'rose' | 'neutral';

export function resolveStateTone(state: string): BadgeTone {
  switch (state) {
    case 'COMPLETED':
    case 'PASS':
    case 'ACCEPT':
    case 'APPROVED':
    case 'HEALTHY':
    case 'INDEPENDENTLY_VERIFIED':
    case 'HUMAN_APPROVED':
    case 'OK':
    case 'LANDED':
    case 'BUILTIN':
    case 'LOCAL_VERIFIED':
    case 'MEASURED':
      return 'emerald';
    case 'RUNNING':
    case 'ASSIGNED':
    case 'REVIEWING':
    case 'VERIFYING':
    case 'ACTIVE':
    case 'TESTS_PASSED':
    case 'PROCESS_EXITED_OK':
    case 'EXTERNAL_PINNED':
      return 'azure';
    case 'AWAITING_APPROVAL':
    case 'RETRYING':
    case 'BLOCKED':
    case 'PENDING':
    case 'REWORK':
    case 'REWORK_REQUESTED':
    case 'WARN':
    case 'WARNING':
    case 'DEGRADED':
    case 'LOW':
    case 'ESTIMATED':
    case 'USER_CONFIGURED':
    case 'INSUFFICIENT_DATA':
    case 'DEMO':
      return 'amber';
    case 'FAILED':
    case 'FAIL':
    case 'ERROR':
    case 'REJECT':
    case 'DENIED':
    case 'EXHAUSTED':
    case 'UNAVAILABLE':
    case 'PAUSED_HARD_CAP':
    case 'CONFLICTED':
    case 'UNVERIFIED':
      return 'rose';
    default:
      return 'neutral';
  }
}

export function StatusBadge(props: {
  readonly label: string;
  readonly tone?: BadgeTone;
  readonly mono?: boolean;
  readonly title?: string;
}): ReactElement {
  const tone = props.tone ?? resolveStateTone(props.label);
  const styleByTone: Readonly<Record<BadgeTone, { bg: string; border: string; color: string }>> = {
    azure: {
      bg: 'var(--nf-accent-azure-soft)',
      border: 'var(--nf-accent-azure)',
      color: 'var(--nf-accent-azure-ink)',
    },
    emerald: {
      bg: 'var(--nf-accent-emerald-soft)',
      border: 'var(--nf-accent-emerald)',
      color: 'var(--nf-accent-emerald-ink)',
    },
    amber: {
      bg: 'var(--nf-accent-amber-soft)',
      border: 'var(--nf-accent-amber)',
      color: 'var(--nf-accent-amber-ink)',
    },
    rose: {
      bg: 'var(--nf-accent-rose-soft)',
      border: 'var(--nf-accent-rose)',
      color: 'var(--nf-accent-rose-ink)',
    },
    neutral: {
      bg: 'var(--nf-bg-muted)',
      border: 'var(--nf-border-strong)',
      color: 'var(--nf-ink-secondary)',
    },
  };
  const s = styleByTone[tone];
  return (
    <span
      title={props.title}
      style={{
        backgroundColor: s.bg,
        borderColor: s.border,
        color: s.color,
      }}
      className={`inline-flex max-w-full items-center gap-1 truncate rounded-md border px-2 py-0.5 text-[11px] font-semibold tracking-tight ${props.mono ? 'nf-mono' : ''}`}
    >
      {props.label}
    </span>
  );
}

export function ProvenanceBadge(props: {
  readonly provenance: Provenance | BenchmarkProvenance;
}): ReactElement {
  const tone = resolveStateTone(props.provenance);
  return <StatusBadge label={props.provenance} tone={tone} mono />;
}

export function VerificationLevelBadge(props: {
  readonly level: VerificationLevel | null | undefined;
}): ReactElement {
  if (!props.level) {
    return <StatusBadge label="NONE" tone="neutral" mono />;
  }
  return <StatusBadge label={props.level} tone={resolveStateTone(props.level)} mono />;
}

export function MonoDigest(props: {
  readonly value: string | null | undefined;
  readonly chars?: number;
  readonly prefix?: string;
}): ReactElement {
  const text = shortDigest(props.value, props.chars ?? 10);
  return (
    <code
      title={props.value ?? undefined}
      style={{
        backgroundColor: 'var(--nf-bg-muted)',
        borderColor: 'var(--nf-border)',
        color: 'var(--nf-ink-secondary)',
      }}
      className="nf-mono inline-block rounded border px-1.5 py-0.5 text-[11px]"
    >
      {props.prefix ? `${props.prefix}:` : ''}
      {text}
    </code>
  );
}

export function MetricCard(props: {
  readonly label: string;
  readonly value: string | number;
  readonly detail?: string;
  readonly badge?: ReactNode;
  readonly accent?: BadgeTone;
}): ReactElement {
  const borderTopColor =
    props.accent === 'emerald'
      ? 'var(--nf-accent-emerald)'
      : props.accent === 'amber'
        ? 'var(--nf-accent-amber)'
        : props.accent === 'rose'
          ? 'var(--nf-accent-rose)'
          : 'var(--nf-accent-azure)';

  return (
    <div
      style={{ borderTop: `2px solid ${borderTopColor}` }}
      className="nf-surface rounded-xl p-4 flex flex-col justify-between gap-2"
    >
      <div className="flex items-center justify-between gap-2">
        <span
          style={{ color: 'var(--nf-ink-muted)' }}
          className="text-xs font-medium uppercase tracking-wider"
        >
          {props.label}
        </span>
        {props.badge}
      </div>
      <div className="nf-tabular text-2xl font-bold tracking-tight">{String(props.value)}</div>
      {props.detail ? (
        <div style={{ color: 'var(--nf-ink-muted)' }} className="text-xs leading-snug">
          {props.detail}
        </div>
      ) : null}
    </div>
  );
}

export function SectionCard(props: {
  readonly title: string;
  readonly subtitle?: string;
  readonly actions?: ReactNode;
  readonly children: ReactNode;
  readonly className?: string;
}): ReactElement {
  return (
    <section className={`nf-surface rounded-xl p-5 ${props.className ?? ''}`}>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold tracking-tight">{props.title}</h2>
          {props.subtitle ? (
            <p style={{ color: 'var(--nf-ink-muted)' }} className="mt-0.5 text-xs">
              {props.subtitle}
            </p>
          ) : null}
        </div>
        {props.actions ? <div className="flex items-center gap-2">{props.actions}</div> : null}
      </div>
      {props.children}
    </section>
  );
}

export function EmptyStateCard(props: {
  readonly title: string;
  readonly description: string;
  readonly action?: ReactNode;
}): ReactElement {
  return (
    <div
      style={{
        backgroundColor: 'var(--nf-bg-muted)',
        borderColor: 'var(--nf-border-strong)',
      }}
      className="flex flex-col items-center justify-center rounded-xl border border-dashed px-6 py-9 text-center"
    >
      <Inbox size={26} style={{ color: 'var(--nf-ink-muted)' }} aria-hidden="true" />
      <h3 className="mt-2.5 text-sm font-semibold">{props.title}</h3>
      <p style={{ color: 'var(--nf-ink-muted)' }} className="mt-1 max-w-md text-xs leading-relaxed">
        {props.description}
      </p>
      {props.action ? <div className="mt-4">{props.action}</div> : null}
    </div>
  );
}

export function ErrorBanner(props: {
  readonly message: string;
  readonly onRetry?: () => void;
}): ReactElement {
  return (
    <div
      role="alert"
      style={{
        backgroundColor: 'var(--nf-accent-rose-soft)',
        borderColor: 'var(--nf-accent-rose)',
        color: 'var(--nf-accent-rose-ink)',
      }}
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 text-xs"
    >
      <div className="flex items-center gap-2 font-medium">
        <AlertTriangle size={16} aria-hidden="true" />
        <span>{props.message}</span>
      </div>
      {props.onRetry ? (
        <button type="button" onClick={props.onRetry} className="nf-btn nf-btn-rose">
          <RefreshCw size={13} aria-hidden="true" />
          Retry
        </button>
      ) : null}
    </div>
  );
}

export function NonSandboxNoticeBanner(props: {
  readonly tier: string;
  readonly warning: string;
}): ReactElement {
  return (
    <div
      role="note"
      style={{
        backgroundColor: 'var(--nf-accent-amber-soft)',
        borderColor: 'var(--nf-accent-amber)',
        color: 'var(--nf-accent-amber-ink)',
      }}
      className="flex items-start gap-3 rounded-xl border px-4 py-3 text-xs"
    >
      <ShieldCheck size={17} className="mt-0.5 shrink-0" aria-hidden="true" />
      <div>
        <div className="font-semibold">
          Honest Isolation Boundary Disclosure — <span className="nf-mono">{props.tier}</span> (Non-Sandbox Host Execution)
        </div>
        <div className="mt-0.5 opacity-95">
          {props.warning ||
            'T0_WORKTREE and T1_RESTRICTED_ENV enforce Git worktree separation, scrubbed environment variables, and post-execution G2 scope verification, NOT OS kernel container/VM sandboxing.'}
        </div>
      </div>
    </div>
  );
}

export function DagGraphCanvas(props: {
  readonly layout: DagLayoutResult;
  readonly selectedNodeId?: string | null;
  readonly onSelectNode?: (nodeId: string) => void;
  readonly ariaLabel?: string;
}): ReactElement {
  const { layout } = props;
  if (layout.nodes.length === 0) {
    return (
      <EmptyStateCard
        title="No DAG Nodes Available"
        description="Plan or launch a workflow run to inspect topological task stages and dependency edges."
      />
    );
  }

  return (
    <div
      style={{
        backgroundColor: 'var(--nf-bg-muted)',
        borderColor: 'var(--nf-border)',
      }}
      className="overflow-x-auto rounded-lg border p-2"
    >
      <svg
        width={layout.width}
        height={layout.height}
        viewBox={`0 0 ${String(layout.width)} ${String(layout.height)}`}
        role="img"
        aria-label={props.ariaLabel ?? 'Workflow Directed Acyclic Graph'}
        style={{ maxWidth: '100%', height: 'auto' }}
        className="block h-auto w-full"
      >
        <defs>
          <marker
            id="nf-dag-arrow"
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--nf-border-strong)" />
          </marker>
        </defs>

        {layout.edges.map((edge) => (
          <path
            key={`${edge.fromId}->${edge.toId}`}
            d={edge.pathD}
            fill="none"
            stroke={
              edge.kind === 'CONDITIONAL' ? 'var(--nf-accent-amber)' : 'var(--nf-border-strong)'
            }
            strokeWidth={edge.kind === 'CONDITIONAL' ? 1.75 : 1.5}
            strokeDasharray={edge.kind === 'CONDITIONAL' ? '5 4' : undefined}
            markerEnd="url(#nf-dag-arrow)"
          />
        ))}

        {layout.nodes.map((node) => {
          const selected = props.selectedNodeId === node.id;
          const tone = resolveStateTone(node.state);
          const strokeColor = selected
            ? 'var(--nf-accent-azure)'
            : tone === 'emerald'
              ? 'var(--nf-accent-emerald)'
              : tone === 'amber'
                ? 'var(--nf-accent-amber)'
                : tone === 'rose'
                  ? 'var(--nf-accent-rose)'
                  : 'var(--nf-border-strong)';

          return (
            <g
              key={node.id}
              transform={`translate(${String(node.x)}, ${String(node.y)})`}
              onClick={() => props.onSelectNode?.(node.id)}
              style={{ cursor: props.onSelectNode ? 'pointer' : 'default' }}
            >
              <rect
                width={node.width}
                height={node.height}
                rx={10}
                ry={10}
                fill="var(--nf-bg-surface)"
                stroke={strokeColor}
                strokeWidth={selected ? 2.25 : 1.35}
              />
              <text
                x={12}
                y={22}
                fill="var(--nf-ink-primary)"
                fontSize="11"
                fontWeight="600"
                className="nf-mono"
              >
                {node.key.length > 21 ? `${node.key.slice(0, 20)}…` : node.key}
              </text>
              <text x={12} y={41} fill="var(--nf-ink-secondary)" fontSize="10.25">
                {node.title.length > 26 ? `${node.title.slice(0, 25)}…` : node.title}
              </text>
              <text
                x={12}
                y={60}
                fill="var(--nf-ink-muted)"
                fontSize="10"
                className="nf-mono"
              >
                {node.state} · L{String(node.layer + 1)}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
