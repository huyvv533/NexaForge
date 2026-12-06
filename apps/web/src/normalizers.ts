// SPDX-License-Identifier: Apache-2.0
import { VERIFICATION_LADDER } from './constants.js';
import type {
  ApprovalKind,
  ApprovalStatus,
  CommandPaletteAction,
  DagEdge,
  DagLayoutResult,
  DagPositionedEdge,
  DagPositionedNode,
  EventRecord,
  EventType,
  IsolationTier,
  MemoryEntry,
  NormalizedApprovalRecord,
  NormalizedLeaseRecord,
  NormalizedMemoryItem,
  NormalizedOwnershipLock,
  NormalizedProjectRecord,
  NormalizedWorktreeRecord,
  Permission,
  Task,
  TaskState,
  VerificationLevel,
  WorkflowDefinition,
  WorktreeState,
} from './types.js';

function isRecord(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

export function toIsoTimestamp(raw: unknown): string {
  if (typeof raw === 'string' && raw.length > 0) {
    const asNum = Number(raw);
    if (Number.isFinite(asNum) && /^\d+$/.test(raw)) {
      return new Date(asNum).toISOString();
    }
    return raw;
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return new Date(raw).toISOString();
  }
  return new Date(0).toISOString();
}

export function normalizeProjectRow(raw: unknown): NormalizedProjectRecord | null {
  if (!isRecord(raw)) return null;
  const id = typeof raw['id'] === 'string' ? raw['id'] : '';
  if (!id) return null;
  return {
    id,
    name: typeof raw['name'] === 'string' ? raw['name'] : id,
    rootRealpath:
      typeof raw['rootRealpath'] === 'string'
        ? raw['rootRealpath']
        : typeof raw['root_realpath'] === 'string'
          ? raw['root_realpath']
          : '',
    defaultBranch:
      typeof raw['defaultBranch'] === 'string'
        ? raw['defaultBranch']
        : typeof raw['default_branch'] === 'string'
          ? raw['default_branch']
          : 'main',
    isolationTier: (
      typeof raw['isolationTier'] === 'string'
        ? raw['isolationTier']
        : typeof raw['isolation_tier'] === 'string'
          ? raw['isolation_tier']
          : 'T1_RESTRICTED_ENV'
    ) as IsolationTier,
    createdAt: toIsoTimestamp(raw['createdAt'] ?? raw['created_at']),
    updatedAt: toIsoTimestamp(raw['updatedAt'] ?? raw['updated_at']),
  };
}

export function normalizeWorktreeRow(raw: unknown): NormalizedWorktreeRecord | null {
  if (!isRecord(raw)) return null;
  const id = typeof raw['id'] === 'string' ? raw['id'] : '';
  if (!id) return null;
  return {
    id,
    projectId: String(raw['projectId'] ?? raw['project_id'] ?? ''),
    workflowRunId: String(raw['workflowRunId'] ?? raw['workflow_run_id'] ?? ''),
    taskId: String(raw['taskId'] ?? raw['task_id'] ?? ''),
    attemptId: String(raw['attemptId'] ?? raw['attempt_id'] ?? ''),
    path: String(raw['path'] ?? ''),
    branchName: String(raw['branchName'] ?? raw['branch_name'] ?? ''),
    baseBranch: String(raw['baseBranch'] ?? raw['base_branch'] ?? 'main'),
    baseCommitSha: String(raw['baseCommitSha'] ?? raw['base_commit_sha'] ?? ''),
    headCommitSha:
      typeof (raw['headCommitSha'] ?? raw['head_commit_sha']) === 'string'
        ? String(raw['headCommitSha'] ?? raw['head_commit_sha'])
        : null,
    landedCommitSha:
      typeof (raw['landedCommitSha'] ?? raw['landed_commit_sha']) === 'string'
        ? String(raw['landedCommitSha'] ?? raw['landed_commit_sha'])
        : null,
    isolationTier: (
      raw['isolationTier'] ??
      raw['isolation_tier'] ??
      'T1_RESTRICTED_ENV'
    ) as IsolationTier,
    state: (raw['state'] ?? 'ACTIVE') as WorktreeState,
    createdAt: toIsoTimestamp(raw['createdAt'] ?? raw['created_at']),
    updatedAt: toIsoTimestamp(raw['updatedAt'] ?? raw['updated_at']),
  };
}

export function normalizeOwnershipLockRow(raw: unknown): NormalizedOwnershipLock | null {
  if (!isRecord(raw)) return null;
  const taskId = String(raw['taskId'] ?? raw['task_id'] ?? '');
  const glob = String(raw['glob'] ?? '');
  if (!taskId || !glob) return null;
  return {
    workflowRunId: String(raw['workflowRunId'] ?? raw['workflow_run_id'] ?? ''),
    taskId,
    leaseId: String(raw['leaseId'] ?? raw['lease_id'] ?? ''),
    mode: raw['mode'] === 'READ' ? 'READ' : 'WRITE',
    glob,
    acquiredAt: toIsoTimestamp(raw['acquiredAt'] ?? raw['acquired_at']),
  };
}

export function normalizeLeaseRow(raw: unknown): NormalizedLeaseRecord | null {
  if (!isRecord(raw)) return null;
  const id = String(raw['id'] ?? '');
  const taskId = String(raw['taskId'] ?? raw['task_id'] ?? '');
  if (!id || !taskId) return null;
  return {
    id,
    taskId,
    workerId: String(raw['workerId'] ?? raw['worker_id'] ?? ''),
    processId: Number(raw['processId'] ?? raw['process_id'] ?? 0),
    fencingToken: Number(raw['fencingToken'] ?? raw['fencing_token'] ?? 1),
    acquiredAt: toIsoTimestamp(raw['acquiredAt'] ?? raw['acquired_at']),
    heartbeatAt: toIsoTimestamp(raw['heartbeatAt'] ?? raw['heartbeat_at']),
    expiresAt: toIsoTimestamp(raw['expiresAt'] ?? raw['expires_at']),
    ttlMs: Number(raw['ttlMs'] ?? raw['ttl_ms'] ?? 30_000),
  };
}

export function normalizeApprovalRow(raw: unknown): NormalizedApprovalRecord | null {
  if (!isRecord(raw)) return null;
  const id = String(raw['id'] ?? '');
  if (!id) return null;
  let perms: Permission[] = [];
  if (Array.isArray(raw['requestedPermissions'])) {
    perms = raw['requestedPermissions'].filter((p): p is Permission => typeof p === 'string');
  } else if (typeof raw['requested_permissions_json'] === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw['requested_permissions_json']);
      if (Array.isArray(parsed)) {
        perms = parsed.filter((p): p is Permission => typeof p === 'string');
      }
    } catch {
      perms = [];
    }
  }
  const decidedRaw = raw['decidedAt'] ?? raw['decided_at'];
  return {
    id,
    projectId: String(raw['projectId'] ?? raw['project_id'] ?? ''),
    workflowRunId: String(raw['workflowRunId'] ?? raw['workflow_run_id'] ?? ''),
    taskId: String(raw['taskId'] ?? raw['task_id'] ?? ''),
    kind: (raw['kind'] ?? 'COMPLETION_SIGNOFF') as ApprovalKind,
    requestedPermissions: perms,
    reason: String(raw['reason'] ?? ''),
    verificationId:
      typeof (raw['verificationId'] ?? raw['verification_id']) === 'string'
        ? String(raw['verificationId'] ?? raw['verification_id'])
        : null,
    status: (raw['status'] ?? 'PENDING') as ApprovalStatus,
    decisionNote:
      typeof (raw['decisionNote'] ?? raw['decision_note']) === 'string'
        ? String(raw['decisionNote'] ?? raw['decision_note'])
        : null,
    requestedAt: toIsoTimestamp(raw['requestedAt'] ?? raw['requested_at']),
    expiresAt: toIsoTimestamp(raw['expiresAt'] ?? raw['expires_at']),
    decidedAt: decidedRaw !== null && decidedRaw !== undefined ? toIsoTimestamp(decidedRaw) : null,
  };
}

export function normalizeMemoryResponse(raw: unknown): readonly NormalizedMemoryItem[] {
  if (!Array.isArray(raw)) return [];
  const out: NormalizedMemoryItem[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    if (isRecord(item['entry']) && typeof item['entry']['id'] === 'string') {
      out.push({
        entry: item['entry'] as unknown as MemoryEntry,
        score: typeof item['score'] === 'number' ? item['score'] : null,
        snippet: typeof item['snippet'] === 'string' ? item['snippet'] : null,
      });
    } else if (typeof item['id'] === 'string' && typeof item['title'] === 'string') {
      out.push({
        entry: item as unknown as MemoryEntry,
        score: null,
        snippet: null,
      });
    }
  }
  return out;
}

export function computeIndependentVerificationRate(
  verificationCounts: Readonly<Record<string, number>>,
  taskCount: number,
): {
  readonly verifiedCount: number;
  readonly ratio: number;
  readonly formattedPercent: string;
} {
  if (taskCount <= 0) {
    return { verifiedCount: 0, ratio: 0, formattedPercent: '0.0%' };
  }
  const indep = verificationCounts['INDEPENDENTLY_VERIFIED'] ?? 0;
  const human = verificationCounts['HUMAN_APPROVED'] ?? 0;
  const verifiedCount = indep + human;
  const ratio = Math.min(1, Math.max(0, verifiedCount / taskCount));
  return {
    verifiedCount,
    ratio,
    formattedPercent: `${(ratio * 100).toFixed(1)}%`,
  };
}

export function buildVerificationLadderRows(
  verificationCounts: Readonly<Record<string, number>>,
): readonly {
  readonly level: VerificationLevel;
  readonly ordinal: number;
  readonly shortLabel: string;
  readonly description: string;
  readonly count: number;
}[] {
  return VERIFICATION_LADDER.map((rung) => ({
    ...rung,
    count: verificationCounts[rung.level] ?? 0,
  }));
}

export function analyzeWorkflowDefinitionDag(def: WorkflowDefinition): {
  readonly layers: readonly (readonly string[])[];
  readonly edges: readonly {
    readonly fromKey: string;
    readonly toKey: string;
    readonly kind: 'HARD' | 'CONDITIONAL';
  }[];
  readonly parallelBranchCount: number;
  readonly reviewGateCount: number;
  readonly approvalGateCount: number;
} {
  const keys = def.nodes.map((n) => n.key);
  const keySet = new Set(keys);
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  const edges: Array<{ fromKey: string; toKey: string; kind: 'HARD' | 'CONDITIONAL' }> = [];

  for (const k of keys) {
    inDegree.set(k, 0);
    dependents.set(k, []);
  }

  for (const node of def.nodes) {
    for (const dep of node.taskTemplate.dependsOn) {
      if (!keySet.has(dep)) continue;
      inDegree.set(node.key, (inDegree.get(node.key) ?? 0) + 1);
      dependents.get(dep)?.push(node.key);
      edges.push({
        fromKey: dep,
        toKey: node.key,
        kind: node.mode === 'CONDITIONAL' || node.when ? 'CONDITIONAL' : 'HARD',
      });
    }
  }

  const layers: string[][] = [];
  const placed = new Set<string>();
  let frontier = keys.filter((k) => (inDegree.get(k) ?? 0) === 0);

  while (frontier.length > 0) {
    layers.push(frontier);
    const nextFrontier: string[] = [];
    for (const k of frontier) {
      placed.add(k);
      for (const child of dependents.get(k) ?? []) {
        const nextDeg = (inDegree.get(child) ?? 1) - 1;
        inDegree.set(child, nextDeg);
        if (nextDeg === 0 && !placed.has(child)) {
          nextFrontier.push(child);
        }
      }
    }
    frontier = nextFrontier;
  }

  const remaining = keys.filter((k) => !placed.has(k));
  if (remaining.length > 0) {
    layers.push(remaining);
  }

  const parallelBranchCount = layers.filter((l) => l.length > 1).length;
  const reviewGateCount = def.nodes.filter((n) => n.taskTemplate.kind === 'REVIEW').length;
  const approvalGateCount = def.nodes.filter(
    (n) => n.mode === 'APPROVAL_GATE' || n.taskTemplate.kind === 'APPROVAL',
  ).length;

  return {
    layers,
    edges,
    parallelBranchCount,
    reviewGateCount,
    approvalGateCount,
  };
}

export function computeDagLayout(
  inputNodes: readonly {
    readonly id: string;
    readonly key: string;
    readonly title: string;
    readonly subtitle: string;
    readonly state: string;
  }[],
  inputEdges: readonly {
    readonly fromId: string;
    readonly toId: string;
    readonly kind: 'HARD' | 'CONDITIONAL';
  }[],
): DagLayoutResult {
  const nodeWidth = 196;
  const nodeHeight = 76;
  const colGap = 48;
  const rowGap = 24;
  const padX = 18;
  const padY = 20;

  if (inputNodes.length === 0) {
    return { width: 480, height: 160, layers: [], nodes: [], edges: [] };
  }

  const nodeMap = new Map(inputNodes.map((n) => [n.id, n]));
  const inDeg = new Map<string, number>();
  const children = new Map<string, string[]>();

  for (const n of inputNodes) {
    inDeg.set(n.id, 0);
    children.set(n.id, []);
  }
  for (const e of inputEdges) {
    if (!nodeMap.has(e.fromId) || !nodeMap.has(e.toId)) continue;
    inDeg.set(e.toId, (inDeg.get(e.toId) ?? 0) + 1);
    children.get(e.fromId)?.push(e.toId);
  }

  const layers: string[][] = [];
  const visited = new Set<string>();
  let current = inputNodes.filter((n) => (inDeg.get(n.id) ?? 0) === 0).map((n) => n.id);

  while (current.length > 0) {
    layers.push(current);
    const next: string[] = [];
    for (const id of current) {
      visited.add(id);
      for (const childId of children.get(id) ?? []) {
        const rem = (inDeg.get(childId) ?? 1) - 1;
        inDeg.set(childId, rem);
        if (rem === 0 && !visited.has(childId)) {
          next.push(childId);
        }
      }
    }
    current = next;
  }

  const unvisited = inputNodes.filter((n) => !visited.has(n.id)).map((n) => n.id);
  if (unvisited.length > 0) {
    layers.push(unvisited);
  }

  const maxRows = Math.max(1, ...layers.map((l) => l.length));
  const totalHeight = padY * 2 + maxRows * nodeHeight + Math.max(0, maxRows - 1) * rowGap;
  const totalWidth =
    padX * 2 + layers.length * nodeWidth + Math.max(0, layers.length - 1) * colGap;

  const positionedNodes: DagPositionedNode[] = [];
  const posById = new Map<string, DagPositionedNode>();

  layers.forEach((layerIds, colIdx) => {
    const colHeight = layerIds.length * nodeHeight + Math.max(0, layerIds.length - 1) * rowGap;
    const startY = Math.max(padY, Math.round((totalHeight - colHeight) / 2));
    const x = padX + colIdx * (nodeWidth + colGap);

    layerIds.forEach((id, rowIdx) => {
      const raw = nodeMap.get(id);
      if (!raw) return;
      const y = startY + rowIdx * (nodeHeight + rowGap);
      const positioned: DagPositionedNode = {
        ...raw,
        layer: colIdx,
        row: rowIdx,
        x,
        y,
        width: nodeWidth,
        height: nodeHeight,
      };
      positionedNodes.push(positioned);
      posById.set(id, positioned);
    });
  });

  const positionedEdges: DagPositionedEdge[] = [];
  for (const e of inputEdges) {
    const src = posById.get(e.fromId);
    const dst = posById.get(e.toId);
    if (!src || !dst) continue;
    const x1 = src.x + src.width;
    const y1 = src.y + Math.round(src.height / 2);
    const x2 = dst.x;
    const y2 = dst.y + Math.round(dst.height / 2);
    const ctrlOffset = Math.max(28, Math.round(Math.abs(x2 - x1) * 0.45));
    const pathD = `M ${String(x1)} ${String(y1)} C ${String(x1 + ctrlOffset)} ${String(y1)}, ${String(x2 - ctrlOffset)} ${String(y2)}, ${String(x2)} ${String(y2)}`;
    positionedEdges.push({
      fromId: e.fromId,
      toId: e.toId,
      kind: e.kind,
      pathD,
    });
  }

  return {
    width: totalWidth,
    height: totalHeight,
    layers,
    nodes: positionedNodes,
    edges: positionedEdges,
  };
}

export function computeSwarmTaskDagLayout(
  tasks: readonly Task[],
  edges: readonly DagEdge[],
): DagLayoutResult {
  return computeDagLayout(
    tasks.map((t) => ({
      id: t.id,
      key: t.key,
      title: t.spec.title,
      subtitle: `${t.spec.kind} · ${t.verificationLevel ?? 'UNVERIFIED'}`,
      state: t.state,
    })),
    edges.map((e) => ({
      fromId: e.fromTaskId,
      toId: e.toTaskId,
      kind: e.kind,
    })),
  );
}

export function filterTasks(
  tasks: readonly Task[],
  opts: {
    readonly state?: TaskState | 'ALL';
    readonly runId?: string | 'ALL';
    readonly query?: string;
  },
): readonly Task[] {
  const q = (opts.query ?? '').trim().toLowerCase();
  return tasks.filter((t) => {
    if (opts.state && opts.state !== 'ALL' && t.state !== opts.state) {
      return false;
    }
    if (opts.runId && opts.runId !== 'ALL' && t.workflowRunId !== opts.runId) {
      return false;
    }
    if (q.length > 0) {
      const hay = `${t.id} ${t.key} ${t.spec.title} ${t.spec.goal} ${t.state} ${t.assignedAgentId ?? ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function filterEvents(
  events: readonly EventRecord[],
  opts: {
    readonly type?: EventType | 'ALL';
    readonly runId?: string | 'ALL';
    readonly query?: string;
  },
): readonly EventRecord[] {
  const q = (opts.query ?? '').trim().toLowerCase();
  return events.filter((evt) => {
    if (opts.type && opts.type !== 'ALL' && evt.type !== opts.type) {
      return false;
    }
    if (opts.runId && opts.runId !== 'ALL' && evt.workflowRunId !== opts.runId) {
      return false;
    }
    if (q.length > 0) {
      const hay = `${String(evt.seq)} ${evt.id} ${evt.type} ${evt.taskId ?? ''} ${evt.workflowRunId ?? ''} ${evt.hash} ${JSON.stringify(evt.payload)}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function filterCommandPaletteActions(
  actions: readonly CommandPaletteAction[],
  query: string,
): readonly CommandPaletteAction[] {
  const q = query.trim().toLowerCase();
  if (!q) return actions;
  return actions.filter((action) => {
    if (action.label.toLowerCase().includes(q)) return true;
    if (action.category.toLowerCase().includes(q)) return true;
    return action.keywords.some((kw) => kw.toLowerCase().includes(q));
  });
}

export function parseSseBlock(rawBlock: string): {
  readonly id: number | null;
  readonly eventType: string | null;
  readonly event: EventRecord | null;
} {
  const lines = rawBlock.split(/\r?\n/);
  let id: number | null = null;
  let eventType: string | null = null;
  const dataParts: string[] = [];

  for (const line of lines) {
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('id:')) {
      const parsedId = Number(line.slice(3).trim());
      if (Number.isFinite(parsedId)) id = parsedId;
    } else if (line.startsWith('event:')) {
      eventType = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      dataParts.push(line.slice(5).trim());
    }
  }

  if (dataParts.length === 0) {
    return { id, eventType, event: null };
  }

  try {
    const parsed: unknown = JSON.parse(dataParts.join('\n'));
    if (isRecord(parsed) && typeof parsed['seq'] === 'number' && typeof parsed['type'] === 'string') {
      return {
        id: id ?? parsed['seq'],
        eventType: eventType ?? parsed['type'],
        event: parsed as unknown as EventRecord,
      };
    }
  } catch {
    // ignore malformed frame
  }
  return { id, eventType, event: null };
}

export function formatUsd(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) {
    return '—';
  }
  if (amount === 0) return '$0.0000';
  if (amount < 0.01) return `$${amount.toFixed(4)}`;
  return `$${amount.toFixed(2)}`;
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) {
    return '—';
  }
  if (ms < 1_000) return `${String(Math.round(ms))}ms`;
  const secs = ms / 1_000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const remSecs = Math.round(secs % 60);
  return `${String(mins)}m ${String(remSecs)}s`;
}

export function shortDigest(sha: string | null | undefined, chars = 10): string {
  if (!sha) return '—';
  return sha.length <= chars ? sha : sha.slice(0, chars);
}

export function formatTimestampShort(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().replace('T', ' ').slice(0, 19) + 'Z';
}
