// SPDX-License-Identifier: Apache-2.0
import { useEffect, useState, type ReactElement } from 'react';
import {
  CheckCircle2,
  Command,
  KeyRound,
  Keyboard,
  RotateCcw,
  Search,
  Slash,
  X,
  XCircle,
} from 'lucide-react';
import { GATE_METADATA } from '../constants.js';
import {
  filterCommandPaletteActions,
  formatTimestampShort,
  shortDigest,
} from '../normalizers.js';
import type { CommandPaletteAction, StudioTaskDetailData } from '../types.js';
import { MonoDigest, ProvenanceBadge, StatusBadge, VerificationLevelBadge } from './Primitives.js';

export function CommandPaletteModal(props: {
  readonly open: boolean;
  readonly actions: readonly CommandPaletteAction[];
  readonly onClose: () => void;
}): ReactElement | null {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    if (props.open) {
      setQuery('');
      setActiveIndex(0);
    }
  }, [props.open]);

  if (!props.open) return null;

  const filtered = filterCommandPaletteActions(props.actions, query);
  const clampedIdx = filtered.length > 0 ? Math.min(activeIndex, filtered.length - 1) : 0;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Forge Studio Command Palette"
      className="fixed inset-0 z-50 flex items-start justify-center bg-slate-950/50 px-4 pt-20 backdrop-blur-xs"
      onClick={props.onClose}
    >
      <div
        style={{ boxShadow: 'var(--nf-shadow-modal)' }}
        className="nf-surface-elevated w-full max-w-xl overflow-hidden rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div
          style={{ borderColor: 'var(--nf-border)' }}
          className="flex items-center gap-2.5 border-b px-4 py-3"
        >
          <Command size={16} style={{ color: 'var(--nf-accent-azure)' }} aria-hidden="true" />
          <input
            type="text"
            autoFocus
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                props.onClose();
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setActiveIndex((prev) =>
                  filtered.length > 0 ? (prev + 1) % filtered.length : 0,
                );
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setActiveIndex((prev) =>
                  filtered.length > 0 ? (prev - 1 + filtered.length) % filtered.length : 0,
                );
              } else if (e.key === 'Enter') {
                const chosen = filtered[clampedIdx];
                if (chosen) {
                  e.preventDefault();
                  chosen.onSelect();
                  props.onClose();
                }
              }
            }}
            placeholder="Jump to any view, toggle theme, or trigger a control-plane action…"
            aria-label="Command Palette Search"
            className="w-full bg-transparent text-sm outline-none"
          />
          <button
            type="button"
            onClick={props.onClose}
            aria-label="Close Command Palette"
            className="nf-btn px-2 py-1 text-xs"
          >
            Esc
          </button>
        </div>

        <div className="max-h-80 overflow-y-auto p-2" role="listbox" aria-label="Matching commands">
          {filtered.length === 0 ? (
            <div style={{ color: 'var(--nf-ink-muted)' }} className="px-4 py-8 text-center text-xs">
              No matching Studio views or commands for &ldquo;{query}&rdquo;.
            </div>
          ) : (
            filtered.map((item, idx) => {
              const active = idx === clampedIdx;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={active}
                  onClick={() => {
                    item.onSelect();
                    props.onClose();
                  }}
                  onMouseEnter={() => setActiveIndex(idx)}
                  style={{
                    backgroundColor: active ? 'var(--nf-accent-azure-soft)' : 'transparent',
                  }}
                  className="flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-xs transition-colors"
                >
                  <div className="flex items-center gap-2.5">
                    <StatusBadge label={item.category} tone={active ? 'azure' : 'neutral'} />
                    <span className="font-medium">{item.label}</span>
                  </div>
                  {item.shortcut ? (
                    <kbd
                      style={{
                        backgroundColor: 'var(--nf-bg-muted)',
                        borderColor: 'var(--nf-border-strong)',
                        color: 'var(--nf-ink-muted)',
                      }}
                      className="nf-mono rounded border px-1.5 py-0.5 text-[10px]"
                    >
                      {item.shortcut}
                    </kbd>
                  ) : null}
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}

export function ShortcutsHelpModal(props: {
  readonly open: boolean;
  readonly onClose: () => void;
}): ReactElement | null {
  if (!props.open) return null;

  const shortcuts: readonly { readonly keys: string; readonly description: string }[] = [
    { keys: 'Ctrl + K / Cmd + K', description: 'Open Command Palette (jump to any of the 14 views or actions)' },
    { keys: '/', description: 'Focus global search filter in the top header' },
    { keys: '?', description: 'Toggle this keyboard shortcuts reference modal' },
    { keys: 'Esc', description: 'Close active modal, palette, or task detail drawer' },
  ];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Keyboard Shortcuts"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 px-4 backdrop-blur-xs"
      onClick={props.onClose}
    >
      <div
        style={{ boxShadow: 'var(--nf-shadow-modal)' }}
        className="nf-surface-elevated w-full max-w-md rounded-2xl p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Keyboard size={17} style={{ color: 'var(--nf-accent-azure)' }} aria-hidden="true" />
            <h2 className="text-sm font-semibold">Keyboard Shortcuts</h2>
          </div>
          <button
            type="button"
            onClick={props.onClose}
            aria-label="Close Keyboard Shortcuts"
            className="nf-btn p-1.5"
          >
            <X size={14} />
          </button>
        </div>

        <div className="mt-4 space-y-2.5">
          {shortcuts.map((s) => (
            <div
              key={s.keys}
              style={{ borderColor: 'var(--nf-border)' }}
              className="flex items-center justify-between gap-4 border-b pb-2 text-xs last:border-b-0"
            >
              <span style={{ color: 'var(--nf-ink-secondary)' }}>{s.description}</span>
              <kbd
                style={{
                  backgroundColor: 'var(--nf-bg-muted)',
                  borderColor: 'var(--nf-border-strong)',
                }}
                className="nf-mono shrink-0 rounded border px-2 py-0.5 text-[11px] font-medium"
              >
                {s.keys}
              </kbd>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export function AuthSessionModal(props: {
  readonly open: boolean;
  readonly errorMessage: string | null;
  readonly onAuthenticate: (token: string) => Promise<void>;
  readonly onClose: () => void;
}): ReactElement | null {
  const [tokenInput, setTokenInput] = useState('');
  const [submitting, setSubmitting] = useState(false);

  if (!props.open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Authenticate Loopback Studio Session"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 px-4 backdrop-blur-xs"
    >
      <div
        style={{ boxShadow: 'var(--nf-shadow-modal)' }}
        className="nf-surface-elevated w-full max-w-md rounded-2xl p-6"
      >
        <div className="flex items-center gap-2.5">
          <KeyRound size={18} style={{ color: 'var(--nf-accent-azure)' }} aria-hidden="true" />
          <h2 className="text-sm font-semibold">Loopback Session Token Required</h2>
        </div>
        <p style={{ color: 'var(--nf-ink-muted)' }} className="mt-2 text-xs leading-relaxed">
          Forge Studio enforces CSPRNG session authentication on <code className="nf-mono">127.0.0.1</code>.
          Open the authenticated bootstrap URL printed by <code className="nf-mono">nexaforge dashboard</code>,
          or paste the token from <code className="nf-mono">.nexaforge/runtime/session.token</code>.
        </p>

        {props.errorMessage ? (
          <div
            style={{
              backgroundColor: 'var(--nf-accent-rose-soft)',
              borderColor: 'var(--nf-accent-rose)',
              color: 'var(--nf-accent-rose-ink)',
            }}
            className="mt-3 rounded-lg border px-3 py-2 text-xs"
          >
            {props.errorMessage}
          </div>
        ) : null}

        <form
          className="mt-4 space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!tokenInput.trim() || submitting) return;
            setSubmitting(true);
            void props.onAuthenticate(tokenInput.trim()).finally(() => {
              setSubmitting(false);
            });
          }}
        >
          <label className="block text-xs font-medium">
            CSPRNG Session Token
            <input
              type="password"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="Paste session token…"
              className="nf-input nf-mono mt-1 w-full"
              required
            />
          </label>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={props.onClose} className="nf-btn">
              Dismiss
            </button>
            <button type="submit" disabled={submitting} className="nf-btn nf-btn-primary">
              {submitting ? 'Verifying…' : 'Exchange Session Cookie'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export function TaskDetailDrawer(props: {
  readonly detail: StudioTaskDetailData | null;
  readonly loading: boolean;
  readonly actionBusy: boolean;
  readonly onClose: () => void;
  readonly onApproveDecision: (
    taskId: string,
    decision: 'APPROVE' | 'REWORK' | 'DENY',
    note: string,
  ) => Promise<void>;
  readonly onCancelTask: (taskId: string) => Promise<void>;
  readonly onRequeueTask: (taskId: string) => Promise<void>;
}): ReactElement | null {
  const [operatorNote, setOperatorNote] = useState('');

  if (!props.detail && !props.loading) return null;

  const task = props.detail?.task ?? null;
  const canApprove = task?.state === 'AWAITING_APPROVAL';
  const canRequeue = task?.state === 'FAILED' || task?.state === 'BLOCKED';
  const canCancel =
    task !== null &&
    task.state !== 'COMPLETED' &&
    task.state !== 'FAILED' &&
    task.state !== 'CANCELLED';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Task Detail Inspector"
      className="fixed inset-0 z-40 flex justify-end bg-slate-950/40 backdrop-blur-xs"
      onClick={props.onClose}
    >
      <div
        style={{ boxShadow: 'var(--nf-shadow-modal)' }}
        className="nf-surface-elevated h-full w-full max-w-2xl overflow-y-auto p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              {task ? <StatusBadge label={task.state} mono /> : null}
              {task ? <VerificationLevelBadge level={task.verificationLevel} /> : null}
              {task ? <MonoDigest value={task.id} chars={18} /> : null}
            </div>
            <h2 className="mt-2 text-base font-semibold">
              {task ? `${task.key} — ${task.spec.title}` : 'Loading task telemetry…'}
            </h2>
          </div>
          <button
            type="button"
            onClick={props.onClose}
            aria-label="Close Task Drawer"
            className="nf-btn p-1.5"
          >
            <X size={15} />
          </button>
        </div>

        {task && props.detail ? (
          <div className="mt-5 space-y-5 text-xs">
            {/* Lifecycle Operator Controls */}
            <div
              style={{
                backgroundColor: 'var(--nf-bg-muted)',
                borderColor: 'var(--nf-border-strong)',
              }}
              className="rounded-xl border p-4 space-y-3"
            >
              <div className="flex items-center justify-between">
                <span className="font-semibold">Operator Lifecycle Controls</span>
                <span style={{ color: 'var(--nf-ink-muted)' }} className="nf-mono text-[11px]">
                  version={String(task.version)} · attempt={String(task.attempt)}/{String(task.spec.retry.maxAttempts)}
                </span>
              </div>

              <input
                type="text"
                value={operatorNote}
                onChange={(e) => setOperatorNote(e.target.value)}
                placeholder="Optional operator rationale / rework note…"
                aria-label="Operator Decision Note"
                className="nf-input w-full"
              />

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={!canApprove || props.actionBusy}
                  onClick={() => void props.onApproveDecision(task.id, 'APPROVE', operatorNote)}
                  className="nf-btn nf-btn-emerald"
                >
                  <CheckCircle2 size={13} />
                  Approve
                </button>
                <button
                  type="button"
                  disabled={!canApprove || props.actionBusy}
                  onClick={() => void props.onApproveDecision(task.id, 'REWORK', operatorNote)}
                  className="nf-btn nf-btn-amber"
                >
                  <RotateCcw size={13} />
                  Rework
                </button>
                <button
                  type="button"
                  disabled={!canApprove || props.actionBusy}
                  onClick={() => void props.onApproveDecision(task.id, 'DENY', operatorNote)}
                  className="nf-btn nf-btn-rose"
                >
                  <XCircle size={13} />
                  Deny
                </button>
                <button
                  type="button"
                  disabled={!canRequeue || props.actionBusy}
                  onClick={() => void props.onRequeueTask(task.id)}
                  className="nf-btn"
                >
                  <RotateCcw size={13} />
                  Requeue
                </button>
                <button
                  type="button"
                  disabled={!canCancel || props.actionBusy}
                  onClick={() => void props.onCancelTask(task.id)}
                  className="nf-btn nf-btn-rose"
                >
                  <Slash size={13} />
                  Cancel
                </button>
              </div>
            </div>

            {/* Specification & Scope */}
            <div className="nf-surface rounded-xl p-4 space-y-2">
              <div className="font-semibold">Goal & Ownership Contract</div>
              <p style={{ color: 'var(--nf-ink-secondary)' }} className="leading-relaxed">
                {task.spec.goal}
              </p>
              <div className="flex flex-wrap gap-2 pt-1">
                <StatusBadge label={`Kind: ${task.spec.kind}`} tone="neutral" mono />
                <StatusBadge label={`Risk: ${task.spec.riskTier}`} tone="neutral" mono />
                <StatusBadge label={`Category: ${task.spec.category}`} tone="neutral" mono />
                <StatusBadge
                  label={`Write: ${task.spec.ownership.write.join(', ') || '(read-only)'}`}
                  tone="azure"
                  mono
                />
              </div>
            </div>

            {/* Latest Routing Rationale */}
            <div className="nf-surface rounded-xl p-4 space-y-2">
              <div className="font-semibold">
                Router Decisions ({String(props.detail.routingDecisions.length)})
              </div>
              {props.detail.routingDecisions.length === 0 ? (
                <p style={{ color: 'var(--nf-ink-muted)' }}>No routing decision recorded yet.</p>
              ) : (
                props.detail.routingDecisions.slice(0, 2).map((rd, idx) => (
                  <div
                    key={`${rd.inputsDigest}-${String(idx)}`}
                    style={{ borderColor: 'var(--nf-border)' }}
                    className="rounded-lg border p-3 space-y-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium">
                        {rd.role} · Policy <code className="nf-mono">{rd.policy}</code> →{' '}
                        <code className="nf-mono">{rd.chosenAgentId ?? 'NONE'}</code>
                      </span>
                      <MonoDigest value={rd.inputsDigest} prefix="digest" />
                    </div>
                    <p style={{ color: 'var(--nf-ink-muted)' }}>{rd.explanation}</p>
                    {rd.ranked[0] ? (
                      <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                        {rd.ranked[0].breakdown.map((b) => (
                          <div
                            key={b.component}
                            style={{ backgroundColor: 'var(--nf-bg-muted)' }}
                            className="rounded px-2 py-1"
                          >
                            <div className="flex items-center justify-between">
                              <span className="font-medium">{b.component}</span>
                              <ProvenanceBadge provenance={b.provenance} />
                            </div>
                            <div className="nf-mono mt-0.5 text-[11px]">
                              score={b.score.toFixed(2)} × w={b.weight.toFixed(2)} ={' '}
                              {b.contribution.toFixed(3)}
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ))
              )}
            </div>

            {/* 8-Gate Verification Reports */}
            <div className="nf-surface rounded-xl p-4 space-y-2">
              <div className="font-semibold">
                8-Gate Verification Evidence ({String(props.detail.verifications.length)})
              </div>
              {props.detail.verifications.length === 0 ? (
                <p style={{ color: 'var(--nf-ink-muted)' }}>
                  No G1–G8 verification report generated yet.
                </p>
              ) : (
                props.detail.verifications.map((ver) => (
                  <div
                    key={ver.id}
                    style={{ borderColor: 'var(--nf-border)' }}
                    className="rounded-lg border p-3 space-y-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <StatusBadge label={ver.finalDecision} mono />
                        <VerificationLevelBadge level={ver.verificationLevel} />
                      </div>
                      <MonoDigest value={ver.reportSha256} prefix="sha256" />
                    </div>
                    <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                      {ver.gates.map((g) => {
                        const meta = GATE_METADATA.find((m) => m.id === g.gate);
                        return (
                          <div
                            key={g.gate}
                            style={{ backgroundColor: 'var(--nf-bg-muted)' }}
                            className="rounded px-2 py-1.5"
                            title={g.summary}
                          >
                            <div className="flex items-center justify-between">
                              <span className="nf-mono font-semibold">{meta?.code ?? g.gate}</span>
                              <StatusBadge label={g.outcome} mono />
                            </div>
                            <div
                              style={{ color: 'var(--nf-ink-muted)' }}
                              className="mt-0.5 truncate text-[10px]"
                            >
                              {meta?.label ?? g.gate}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                    {ver.reworkInstructions ? (
                      <div
                        style={{
                          backgroundColor: 'var(--nf-accent-amber-soft)',
                          color: 'var(--nf-accent-amber-ink)',
                        }}
                        className="rounded p-2 text-[11px]"
                      >
                        Rework Instructions: {ver.reworkInstructions}
                      </div>
                    ) : null}
                  </div>
                ))
              )}
            </div>

            {/* Attempts & Events */}
            <div className="nf-surface rounded-xl p-4 space-y-2">
              <div className="font-semibold">
                Attempts ({String(props.detail.attempts.length)}) & Task Events ({String(props.detail.events.length)})
              </div>
              {props.detail.attempts.map((att) => (
                <div
                  key={att.id}
                  style={{ backgroundColor: 'var(--nf-bg-muted)' }}
                  className="flex flex-wrap items-center justify-between gap-2 rounded px-3 py-1.5"
                >
                  <span className="nf-mono">
                    Attempt #{String(att.attempt)} · {att.agentId}
                  </span>
                  <div className="flex items-center gap-2">
                    <StatusBadge label={att.outcome} mono />
                    <span className="nf-mono text-[11px]">
                      base:{shortDigest(att.baseCommit, 8)} → head:{shortDigest(att.checkpointCommit, 8)}
                    </span>
                  </div>
                </div>
              ))}
              <div className="max-h-40 overflow-y-auto space-y-1 pt-1">
                {props.detail.events.slice(-12).map((evt) => (
                  <div
                    key={evt.id}
                    style={{ color: 'var(--nf-ink-secondary)' }}
                    className="nf-mono flex items-center justify-between gap-2 text-[11px]"
                  >
                    <span>
                      #{String(evt.seq)} {evt.type}
                    </span>
                    <span style={{ color: 'var(--nf-ink-muted)' }}>
                      {formatTimestampShort(evt.occurredAt)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function GlobalSearchChip(props: {
  readonly query: string;
  readonly onClear: () => void;
}): ReactElement | null {
  if (!props.query.trim()) return null;
  return (
    <span
      style={{
        backgroundColor: 'var(--nf-accent-azure-soft)',
        borderColor: 'var(--nf-accent-azure)',
        color: 'var(--nf-accent-azure-ink)',
      }}
      className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium"
    >
      <Search size={11} />
      Filter: &ldquo;{props.query}&rdquo;
      <button
        type="button"
        onClick={props.onClear}
        aria-label="Clear Global Search Filter"
        className="ml-0.5 hover:opacity-75"
      >
        <X size={11} />
      </button>
    </span>
  );
}
