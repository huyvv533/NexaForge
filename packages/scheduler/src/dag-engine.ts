// SPDX-License-Identifier: Apache-2.0
import {
  TaskSpec,
  createNexaError,
  err,
  newId,
  ok,
  type Actor,
  type ConcurrencyCaps,
  type DagEdge,
  type DagEdgeCondition,
  type EventRecord,
  type NexaError,
  type Result,
  type RunningTaskSummary,
  type SchedulerSnapshot,
  type Task,
} from '@nexaforge/contracts';
import {
  EventStore,
  createRepositories,
  type DatabaseRepositories,
  type NexaDatabase,
  type PersistedTaskRow,
} from '@nexaforge/database';
import type { EventBus } from '@nexaforge/event-bus';
import type { TaskStateMachine } from './state-machine.js';

export interface DagTopologicalResult {
  readonly orderedKeys: readonly string[];
  readonly criticalPathByKey: Readonly<Record<string, number>>;
}

export interface AdmitPlanInput {
  readonly projectId: string;
  readonly workflowRunId: string;
  readonly specs: readonly TaskSpec[];
  readonly conditionalEdges?: readonly {
    readonly fromKey: string;
    readonly toKey: string;
    readonly condition: DagEdgeCondition;
  }[];
  readonly nowMs?: number;
}

export interface AdmitPlanOutput {
  readonly tasks: readonly PersistedTaskRow[];
  readonly edges: readonly DagEdge[];
  readonly topologicalOrder: readonly string[];
  readonly events: readonly EventRecord[];
}

export interface DispatchPlanItem {
  readonly taskId: string;
  readonly key: string;
}

export interface DeadlockResolution {
  readonly detected: boolean;
  readonly cycleTaskIds: readonly string[];
  readonly victimTaskId: string | null;
  readonly error: NexaError | null;
}

const SCHEDULER_ACTOR: Actor = { kind: 'SYSTEM', component: 'scheduler' };

/**
 * Conservative, deterministic glob overlap detector.
 * Returns true if two repo-relative POSIX globs can match at least one common path.
 */
export function writeGlobsOverlap(globA: string, globB: string): boolean {
  const normA = globA.replace(/\\/g, '/').replace(/^\/+/, '');
  const normB = globB.replace(/\\/g, '/').replace(/^\/+/, '');
  if (normA === normB || normA === '**' || normB === '**' || normA === '**/*' || normB === '**/*') {
    return true;
  }

  const staticPrefix = (g: string): string => {
    const idx = g.search(/[*?[\]{}]/);
    return idx === -1 ? g : g.slice(0, idx);
  };

  const hasWildcard = (g: string): boolean => /[*?[\]{}]/.test(g);

  const prefA = staticPrefix(normA);
  const prefB = staticPrefix(normB);

  if (!hasWildcard(normA) && !hasWildcard(normB)) {
    return (
      normA === normB ||
      normA.startsWith(`${normB}/`) ||
      normB.startsWith(`${normA}/`)
    );
  }

  if (prefA.length === 0 || prefB.length === 0) {
    return true;
  }

  return prefA.startsWith(prefB) || prefB.startsWith(prefA);
}

export function anyWriteGlobsOverlap(
  globsA: readonly string[],
  globsB: readonly string[],
): boolean {
  for (const a of globsA) {
    for (const b of globsB) {
      if (writeGlobsOverlap(a, b)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Pure O(V + E) Kahn topological sort + exact DFS cycle path extractor (`CE-1`).
 */
export function validateAndAnalyzeDag(
  nodes: readonly { readonly key: string; readonly dependsOn: readonly string[] }[],
): Result<DagTopologicalResult, NexaError> {
  const keySet = new Set<string>();
  for (const node of nodes) {
    if (keySet.has(node.key)) {
      return err(
        createNexaError('E_DAG_INVALID', `Duplicate task key '${node.key}' in plan`, {
          details: { duplicateKey: node.key },
        }),
      );
    }
    keySet.add(node.key);
  }

  const adj = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  for (const node of nodes) {
    adj.set(node.key, []);
    inDegree.set(node.key, 0);
  }

  for (const node of nodes) {
    const seenDeps = new Set<string>();
    for (const dep of node.dependsOn) {
      if (dep === node.key) {
        return err(
          createNexaError('E_DAG_CYCLE', `Self-dependency cycle detected: ${dep} -> ${dep}`, {
            details: { cyclePath: [dep, dep] },
          }),
        );
      }
      if (!keySet.has(dep)) {
        return err(
          createNexaError(
            'E_DAG_INVALID',
            `Task '${node.key}' depends on unknown task key '${dep}'`,
            { details: { taskKey: node.key, missingDependency: dep } },
          ),
        );
      }
      if (seenDeps.has(dep)) {
        continue;
      }
      seenDeps.add(dep);
      adj.get(dep)?.push(node.key);
      inDegree.set(node.key, (inDegree.get(node.key) ?? 0) + 1);
    }
  }

  // Deterministic queue order (lexicographical by key)
  const ready: string[] = [];
  for (const node of nodes) {
    if ((inDegree.get(node.key) ?? 0) === 0) {
      ready.push(node.key);
    }
  }
  ready.sort();

  const orderedKeys: string[] = [];
  let headIdx = 0;
  while (headIdx < ready.length) {
    const current = ready[headIdx++];
    if (current === undefined) {
      break;
    }
    orderedKeys.push(current);
    const outgoing = adj.get(current) ?? [];
    for (const next of outgoing) {
      const deg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, deg);
      if (deg === 0) {
        ready.push(next);
        // Keep remaining slice sorted for deterministic topo order
        const tail = ready.slice(headIdx).sort();
        ready.splice(headIdx, ready.length - headIdx, ...tail);
      }
    }
  }

  if (orderedKeys.length < nodes.length) {
    const cyclePath = extractExactCyclePath(nodes, adj, new Set(orderedKeys));
    return err(
      createNexaError(
        'E_DAG_CYCLE',
        `DAG dependency cycle detected: ${cyclePath.join(' -> ')}`,
        { details: { cyclePath } },
      ),
    );
  }

  // Critical-path length in reverse topological order: sinks = 0, others = 1 + max(children)
  const cpl: Record<string, number> = {};
  for (let i = orderedKeys.length - 1; i >= 0; i -= 1) {
    const key = orderedKeys[i];
    if (key === undefined) {
      continue;
    }
    const children = adj.get(key) ?? [];
    let best = 0;
    for (const child of children) {
      const candidate = 1 + (cpl[child] ?? 0);
      if (candidate > best) {
        best = candidate;
      }
    }
    cpl[key] = best;
  }

  return ok({
    orderedKeys,
    criticalPathByKey: cpl,
  });
}

function extractExactCyclePath(
  nodes: readonly { readonly key: string }[],
  adj: ReadonlyMap<string, readonly string[]>,
  processed: ReadonlySet<string>,
): readonly string[] {
  const color = new Map<string, 0 | 1 | 2>(); // 0 = unvisited, 1 = visiting, 2 = done
  const parent = new Map<string, string>();

  const remainingKeys = nodes
    .map((n) => n.key)
    .filter((k) => !processed.has(k))
    .sort();

  for (const startKey of remainingKeys) {
    if ((color.get(startKey) ?? 0) !== 0) {
      continue;
    }

    const stack: Array<{ key: string; nextIdx: number }> = [{ key: startKey, nextIdx: 0 }];
    color.set(startKey, 1);

    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (!top) {
        break;
      }
      const neighbors = (adj.get(top.key) ?? []).filter((n) => !processed.has(n));
      if (top.nextIdx >= neighbors.length) {
        color.set(top.key, 2);
        stack.pop();
        continue;
      }

      const next = neighbors[top.nextIdx];
      top.nextIdx += 1;
      if (next === undefined) {
        continue;
      }

      const nextState = color.get(next) ?? 0;
      if (nextState === 1) {
        const pathKeys: string[] = [next];
        let cursor: string | undefined = top.key;
        while (cursor !== undefined && cursor !== next) {
          pathKeys.push(cursor);
          cursor = parent.get(cursor);
        }
        pathKeys.push(next);
        pathKeys.reverse();
        return pathKeys;
      }
      if (nextState === 0) {
        parent.set(next, top.key);
        color.set(next, 1);
        stack.push({ key: next, nextIdx: 0 });
      }
    }
  }

  return remainingKeys.length > 0 ? [remainingKeys[0] ?? 'unknown', remainingKeys[0] ?? 'unknown'] : [];
}

/**
 * Pure deterministic dispatch planner (`DATA_CONTRACTS.md` §4.6).
 * Zero randomness, zero wall-clock reads outside `snapshot.now`, zero LLM calls.
 */
export function planDispatch(snapshot: SchedulerSnapshot): readonly DispatchPlanItem[] {
  const eligible = snapshot.queued.filter(
    (t) =>
      t.state === 'QUEUED' &&
      (t.retryNotBefore === null || Date.parse(t.retryNotBefore) <= snapshot.now),
  );

  const sorted = [...eligible].sort((a, b) => {
    if (b.effectivePriority !== a.effectivePriority) {
      return b.effectivePriority - a.effectivePriority;
    }
    if (b.criticalPathLen !== a.criticalPathLen) {
      return b.criticalPathLen - a.criticalPathLen;
    }
    if (a.createdSeq !== b.createdSeq) {
      return a.createdSeq - b.createdSeq;
    }
    return a.id.localeCompare(b.id);
  });

  let activeCount = snapshot.running.length;
  let usedCpu = snapshot.running.reduce((sum, r) => sum + r.cpuSlots, 0);
  let usedMem = snapshot.running.reduce((sum, r) => sum + r.memoryMb, 0);
  const perAgentCount = new Map<string, number>();
  const perProviderCount = new Map<string, number>();
  const activeWriteGlobs: string[][] = snapshot.running.map((r) => [...r.writeGlobs]);

  for (const r of snapshot.running) {
    perAgentCount.set(r.agentId, (perAgentCount.get(r.agentId) ?? 0) + 1);
    perProviderCount.set(r.provider, (perProviderCount.get(r.provider) ?? 0) + 1);
  }

  const chosen: DispatchPlanItem[] = [];

  for (const candidate of sorted) {
    if (activeCount >= snapshot.caps.maxConcurrentTasks) {
      break;
    }
    const reqCpu = candidate.spec.resources.cpuSlots;
    const reqMem = candidate.spec.resources.memoryMb;
    if (usedCpu + reqCpu > snapshot.caps.cpuSlots || usedMem + reqMem > snapshot.caps.memoryMb) {
      continue;
    }

    const pinnedAgent = candidate.spec.routing.pinnedAgentId;
    if (pinnedAgent !== undefined) {
      const cap = snapshot.caps.maxPerAgent[pinnedAgent];
      if (cap !== undefined && (perAgentCount.get(pinnedAgent) ?? 0) >= cap) {
        continue;
      }
    }

    const candidateGlobs = candidate.spec.ownership.write;
    if (candidateGlobs.length > 0) {
      const hasConflict = activeWriteGlobs.some((runningGlobs) =>
        anyWriteGlobsOverlap(candidateGlobs, runningGlobs),
      );
      if (hasConflict) {
        continue;
      }
    }

    chosen.push({ taskId: candidate.id, key: candidate.key });
    activeCount += 1;
    usedCpu += reqCpu;
    usedMem += reqMem;
    if (pinnedAgent !== undefined) {
      perAgentCount.set(pinnedAgent, (perAgentCount.get(pinnedAgent) ?? 0) + 1);
    }
    if (candidateGlobs.length > 0) {
      activeWriteGlobs.push([...candidateGlobs]);
    }
  }

  return chosen;
}

export class DagEngine {
  private readonly nexaDb: NexaDatabase;
  private readonly repos: DatabaseRepositories;
  private readonly eventStore: EventStore;
  private readonly eventBus: EventBus | undefined;
  private readonly stateMachine: TaskStateMachine;

  public constructor(options: {
    readonly db: NexaDatabase;
    readonly stateMachine: TaskStateMachine;
    readonly eventStore?: EventStore;
    readonly eventBus?: EventBus;
  }) {
    this.nexaDb = options.db;
    this.repos = createRepositories(options.db);
    this.stateMachine = options.stateMachine;
    this.eventStore = options.eventStore ?? new EventStore(options.db);
    this.eventBus = options.eventBus;
  }

  /**
   * Validates all TaskSpecs and DAG edges BEFORE writing any row to SQLite (`CE-1`).
   * Admits tasks CREATED -> PLANNED, and immediately promotes root tasks (0 deps) PLANNED -> QUEUED.
   */
  public async admitPlan(
    input: AdmitPlanInput,
  ): Promise<Result<AdmitPlanOutput, NexaError>> {
    const res = this.admitPlanSync(input);
    if (!res.ok) {
      return res;
    }
    if (this.eventBus && res.value.events.length > 0) {
      await this.eventBus.publishBatch(res.value.events);
    }
    return res;
  }

  public admitPlanSync(input: AdmitPlanInput): Result<AdmitPlanOutput, NexaError> {
    if (input.specs.length === 0) {
      return err(
        createNexaError('E_VALIDATION', 'Plan must contain at least one TaskSpec'),
      );
    }

    // 1. Validate every TaskSpec via Zod schema before touching SQLite
    const parsedSpecs: TaskSpec[] = [];
    for (const rawSpec of input.specs) {
      const parsed = TaskSpec.safeParse(rawSpec);
      if (!parsed.success) {
        return err(
          createNexaError('E_VALIDATION', `Invalid TaskSpec '${rawSpec.key}': ${parsed.error.message}`, {
            details: { key: rawSpec.key, issues: parsed.error.issues },
          }),
        );
      }
      parsedSpecs.push(parsed.data);
    }

    // 2. Merge conditional edges into dependency check
    const condMap = new Map<string, DagEdgeCondition>();
    const extraDepsByKey = new Map<string, string[]>();
    for (const ce of input.conditionalEdges ?? []) {
      condMap.set(`${ce.fromKey}->${ce.toKey}`, ce.condition);
      const list = extraDepsByKey.get(ce.toKey) ?? [];
      list.push(ce.fromKey);
      extraDepsByKey.set(ce.toKey, list);
    }

    const dagAnalysis = validateAndAnalyzeDag(
      parsedSpecs.map((s) => ({
        key: s.key,
        dependsOn: [...s.dependsOn, ...(extraDepsByKey.get(s.key) ?? [])],
      })),
    );
    if (!dagAnalysis.ok) {
      return dagAnalysis;
    }

    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();

    return this.nexaDb.withImmediateTransaction((): Result<AdmitPlanOutput, NexaError> => {
      const createdByKey = new Map<string, PersistedTaskRow>();
      const createdItems: Array<{ readonly spec: TaskSpec; readonly created: PersistedTaskRow }> = [];
      const allEvents: EventRecord[] = [];

      let seqCounter = this.repos.tasks.listTasksByRun(input.workflowRunId).length + 1;

      for (const spec of parsedSpecs) {
        const taskId = newId('task', nowMs);
        const cpl = dagAnalysis.value.criticalPathByKey[spec.key] ?? 0;
        const created = this.repos.tasks.createTask({
          id: taskId,
          projectId: input.projectId,
          workflowRunId: input.workflowRunId,
          key: spec.key,
          spec,
          state: 'CREATED',
          criticalPathLen: cpl,
          createdSeq: seqCounter++,
          createdAt: nowIso,
        });
        createdByKey.set(spec.key, created);
        createdItems.push({ spec, created });

        allEvents.push(
          this.eventStore.appendEvent({
            type: 'TASK_CREATED',
            occurredAt: nowIso,
            projectId: input.projectId,
            workflowRunId: input.workflowRunId,
            taskId: created.id,
            actor: SCHEDULER_ACTOR,
            payload: { key: spec.key, priority: spec.priority, criticalPathLen: cpl },
            trust: 'CONTROL_PLANE',
          }),
        );
      }

      const edges: DagEdge[] = [];
      for (const { spec, created: toTask } of createdItems) {
        const combinedDeps = new Set([
          ...spec.dependsOn,
          ...(extraDepsByKey.get(spec.key) ?? []),
        ]);
        for (const depKey of combinedDeps) {
          const fromTask = createdByKey.get(depKey);
          if (fromTask) {
            const condition = condMap.get(`${depKey}->${spec.key}`);
            const edge: DagEdge = {
              workflowRunId: input.workflowRunId as DagEdge['workflowRunId'],
              fromTaskId: fromTask.id,
              toTaskId: toTask.id,
              kind: condition ? 'CONDITIONAL' : 'HARD',
              ...(condition ? { condition } : {}),
            };
            this.repos.dagEdges.insertEdge(edge);
            edges.push(edge);
          }
        }
      }

      // Transition all tasks CREATED -> PLANNED (T01), then root tasks PLANNED -> QUEUED (T03)
      const finalTasks: PersistedTaskRow[] = [];
      for (const { created } of createdItems) {
        const t01 = this.stateMachine.transitionSync({
          taskId: created.id,
          from: 'CREATED',
          to: 'PLANNED',
          expectedVersion: created.version,
          reason: 'PLAN_ADMITTED',
          actor: SCHEDULER_ACTOR,
          nowMs,
        });
        if (!t01.ok) {
          return t01;
        }
        allEvents.push(...t01.value.events);

        const deps = this.repos.dagEdges.listDependencies(created.id);
        if (deps.length === 0) {
          const t03 = this.stateMachine.transitionSync({
            taskId: created.id,
            from: 'PLANNED',
            to: 'QUEUED',
            expectedVersion: t01.value.task.version,
            reason: 'DEPENDENCIES_MET',
            actor: SCHEDULER_ACTOR,
            nowMs,
          });
          if (!t03.ok) {
            return t03;
          }
          allEvents.push(...t03.value.events);
          finalTasks.push(t03.value.task);
        } else {
          finalTasks.push(t01.value.task);
        }
      }

      allEvents.push(
        this.eventStore.appendEvent({
          type: 'PLAN_ADMITTED',
          occurredAt: nowIso,
          projectId: input.projectId,
          workflowRunId: input.workflowRunId,
          taskId: null,
          actor: SCHEDULER_ACTOR,
          payload: {
            taskCount: finalTasks.length,
            edgeCount: edges.length,
            topologicalOrder: dagAnalysis.value.orderedKeys,
          },
          trust: 'CONTROL_PLANE',
        }),
      );

      return ok({
        tasks: finalTasks,
        edges,
        topologicalOrder: dagAnalysis.value.orderedKeys,
        events: allEvents,
      });
    });
  }

  public listReadyQueue(workflowRunId: string, nowMs: number = Date.now()): readonly PersistedTaskRow[] {
    return this.repos.tasks.listReadyQueuedTasks(workflowRunId, nowMs);
  }

  public computeDispatchPlan(
    workflowRunId: string,
    running: readonly RunningTaskSummary[],
    caps: ConcurrencyCaps,
    nowMs: number = Date.now(),
  ): readonly DispatchPlanItem[] {
    const queued = this.repos.tasks.listReadyQueuedTasks(workflowRunId, nowMs);
    return planDispatch({
      now: nowMs,
      queued,
      running,
      caps,
    });
  }

  /**
   * Propagates upstream COMPLETED / FAILED / CANCELLED across downstream dependents.
   */
  public async propagateTerminalState(
    upstreamTaskId: string,
    options?: {
      readonly nowMs?: number;
      readonly evaluateCondition?: (edge: DagEdge) => boolean;
    },
  ): Promise<Result<readonly EventRecord[], NexaError>> {
    const res = this.propagateTerminalStateSync(upstreamTaskId, options);
    if (!res.ok) {
      return res;
    }
    if (this.eventBus && res.value.length > 0) {
      await this.eventBus.publishBatch(res.value);
    }
    return res;
  }

  public propagateTerminalStateSync(
    upstreamTaskId: string,
    options?: {
      readonly nowMs?: number;
      readonly evaluateCondition?: (edge: DagEdge) => boolean;
    },
  ): Result<readonly EventRecord[], NexaError> {
    const nowMs = options?.nowMs ?? Date.now();
    const collectedEvents: EventRecord[] = [];

    return this.nexaDb.withImmediateTransaction((): Result<readonly EventRecord[], NexaError> => {
      const queue: string[] = [upstreamTaskId];

      while (queue.length > 0) {
        const currentId = queue.shift();
        if (!currentId) {
          break;
        }
        const upstream = this.repos.tasks.getTaskById(currentId);
        if (!upstream) {
          continue;
        }

        const outEdges = this.repos.dagEdges.listDependents(upstream.id);
        for (const edge of outEdges) {
          const dependent = this.repos.tasks.getTaskById(edge.toTaskId);
          if (!dependent) {
            continue;
          }

          if (upstream.state === 'COMPLETED') {
            if (edge.kind === 'CONDITIONAL' && options?.evaluateCondition) {
              const condMet = options.evaluateCondition(edge);
              if (!condMet && dependent.state === 'PLANNED') {
                const cancelRes = this.stateMachine.transitionSync({
                  taskId: dependent.id,
                  from: 'PLANNED',
                  to: 'CANCELLED',
                  expectedVersion: dependent.version,
                  reason: 'UPSTREAM_CANCELLED',
                  actor: SCHEDULER_ACTOR,
                  nowMs,
                });
                if (!cancelRes.ok) {
                  return cancelRes;
                }
                collectedEvents.push(...cancelRes.value.events);
                queue.push(dependent.id);
                continue;
              }
            }

            if (dependent.state === 'PLANNED' || dependent.state === 'BLOCKED') {
              const allDepIds = this.repos.dagEdges.listDependencies(dependent.id);
              const allCompleted = allDepIds.every((depId) => {
                const depTask = this.repos.tasks.getTaskById(depId);
                return depTask?.state === 'COMPLETED';
              });
              if (allCompleted) {
                const reason =
                  dependent.state === 'PLANNED' ? 'DEPENDENCIES_MET' : 'BLOCKER_CLEARED';
                const promoteRes = this.stateMachine.transitionSync({
                  taskId: dependent.id,
                  from: dependent.state,
                  to: 'QUEUED',
                  expectedVersion: dependent.version,
                  reason,
                  actor: SCHEDULER_ACTOR,
                  nowMs,
                });
                if (!promoteRes.ok) {
                  return promoteRes;
                }
                collectedEvents.push(...promoteRes.value.events);
              }
            }
          } else if (upstream.state === 'FAILED') {
            if (dependent.state === 'PLANNED') {
              const blockRes = this.stateMachine.transitionSync({
                taskId: dependent.id,
                from: 'PLANNED',
                to: 'BLOCKED',
                expectedVersion: dependent.version,
                reason: 'UPSTREAM_FAILED',
                actor: SCHEDULER_ACTOR,
                error: createNexaError(
                  'E_INTERNAL',
                  `Blocked because upstream task '${upstream.key}' (${upstream.id}) FAILED`,
                  { retriable: false, details: { upstreamTaskId: upstream.id } },
                ),
                nowMs,
              });
              if (!blockRes.ok) {
                return blockRes;
              }
              collectedEvents.push(...blockRes.value.events);
            }
          } else if (upstream.state === 'CANCELLED') {
            if (
              dependent.state === 'PLANNED' ||
              dependent.state === 'QUEUED' ||
              dependent.state === 'BLOCKED'
            ) {
              if (dependent.spec.onUpstreamCancel === 'BLOCK' && dependent.state === 'PLANNED') {
                const blockRes = this.stateMachine.transitionSync({
                  taskId: dependent.id,
                  from: 'PLANNED',
                  to: 'BLOCKED',
                  expectedVersion: dependent.version,
                  reason: 'UPSTREAM_CANCELLED',
                  actor: SCHEDULER_ACTOR,
                  error: createNexaError(
                    'E_CANCELLED',
                    `Blocked because upstream task '${upstream.key}' was CANCELLED`,
                    { retriable: false, details: { upstreamTaskId: upstream.id } },
                  ),
                  nowMs,
                });
                if (!blockRes.ok) {
                  return blockRes;
                }
                collectedEvents.push(...blockRes.value.events);
              } else if (dependent.spec.onUpstreamCancel === 'CANCEL') {
                const cancelRes = this.stateMachine.transitionSync({
                  taskId: dependent.id,
                  from: dependent.state,
                  to: 'CANCELLED',
                  expectedVersion: dependent.version,
                  reason: 'UPSTREAM_CANCELLED',
                  actor: SCHEDULER_ACTOR,
                  nowMs,
                });
                if (!cancelRes.ok) {
                  return cancelRes;
                }
                collectedEvents.push(...cancelRes.value.events);
                queue.push(dependent.id);
              }
            }
          }
        }
      }

      return ok(collectedEvents);
    });
  }

  /**
   * Detects cyclic wait-for deadlocks among BLOCKED tasks and deterministically breaks
   * the cycle by failing the lowest-priority, newest-created victim (`E_DEADLOCK` -> T21).
   */
  public async detectAndResolveDeadlock(
    workflowRunId: string,
    waitForEdges: readonly { readonly waiterTaskId: string; readonly holderTaskId: string }[],
    nowMs: number = Date.now(),
  ): Promise<Result<DeadlockResolution, NexaError>> {
    const blockedTasks = this.repos.tasks
      .listTasksByRun(workflowRunId)
      .filter((t) => t.state === 'BLOCKED');

    if (blockedTasks.length < 2 || waitForEdges.length === 0) {
      return ok({
        detected: false,
        cycleTaskIds: [],
        victimTaskId: null,
        error: null,
      });
    }

    const blockedMap = new Map<string, PersistedTaskRow>();
    for (const t of blockedTasks) {
      blockedMap.set(t.id, t);
    }

    const nodes = blockedTasks.map((t) => ({
      key: t.id,
      dependsOn: waitForEdges
        .filter((e) => e.waiterTaskId === t.id && blockedMap.has(e.holderTaskId))
        .map((e) => e.holderTaskId),
    }));

    const check = validateAndAnalyzeDag(nodes);
    if (check.ok) {
      return ok({
        detected: false,
        cycleTaskIds: [],
        victimTaskId: null,
        error: null,
      });
    }

    const cyclePath = (check.error.details['cyclePath'] as readonly string[] | undefined) ?? [];
    const uniqueCycleIds = [...new Set(cyclePath)];
    const cycleTasks = uniqueCycleIds
      .map((id) => blockedMap.get(id))
      .filter((t): t is PersistedTaskRow => t !== undefined);

    // Victim = lowest effectivePriority, then highest (newest) createdSeq, then lexicographical id
    cycleTasks.sort((a, b) => {
      if (a.effectivePriority !== b.effectivePriority) {
        return a.effectivePriority - b.effectivePriority;
      }
      if (b.createdSeq !== a.createdSeq) {
        return b.createdSeq - a.createdSeq;
      }
      return b.id.localeCompare(a.id);
    });

    const victim = cycleTasks[0];
    if (!victim) {
      return ok({
        detected: false,
        cycleTaskIds: [],
        victimTaskId: null,
        error: null,
      });
    }

    const deadlockError = createNexaError(
      'E_DEADLOCK',
      `Wait-for cycle detected across tasks: ${cyclePath.join(' -> ')}`,
      { retriable: false, details: { cyclePath, victimTaskId: victim.id } },
    );

    const failRes = await this.stateMachine.transition({
      taskId: victim.id,
      from: 'BLOCKED',
      to: 'FAILED',
      expectedVersion: victim.version,
      reason: 'DEADLOCK_DETECTED',
      actor: SCHEDULER_ACTOR,
      error: deadlockError,
      nowMs,
    });
    if (!failRes.ok) {
      return failRes;
    }

    const deadEvent = this.eventStore.appendEvent({
      type: 'DEADLOCK_DETECTED',
      occurredAt: new Date(nowMs).toISOString(),
      projectId: victim.projectId,
      workflowRunId: victim.workflowRunId,
      taskId: victim.id,
      actor: SCHEDULER_ACTOR,
      payload: { cyclePath, victimTaskId: victim.id },
      trust: 'CONTROL_PLANE',
    });
    if (this.eventBus) {
      await this.eventBus.publish(deadEvent);
    }

    return ok({
      detected: true,
      cycleTaskIds: uniqueCycleIds,
      victimTaskId: victim.id,
      error: deadlockError,
    });
  }
}
