// SPDX-License-Identifier: Apache-2.0
import {
  DagEdge,
  createNexaError,
  err,
  ok,
  type NexaError,
  type Result,
  type TaskId,
  type WorkflowRunId,
} from '@nexaforge/contracts';
import type { CompiledWorkflowEdge, WorkflowOverlapWarning } from './types.js';

export interface DagAnalysisResult {
  readonly topologicalOrder: readonly string[];
  readonly parallelGroups: readonly (readonly string[])[];
  readonly criticalPathByKey: Readonly<Record<string, number>>;
}

export function workflowGlobsOverlap(globA: string, globB: string): boolean {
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
    return normA === normB || normA.startsWith(`${normB}/`) || normB.startsWith(`${normA}/`);
  }

  if (prefA.length === 0 || prefB.length === 0) {
    return true;
  }

  return prefA.startsWith(prefB) || prefB.startsWith(prefA);
}

export function anyWorkflowGlobsOverlap(
  globsA: readonly string[],
  globsB: readonly string[],
): boolean {
  for (const a of globsA) {
    for (const b of globsB) {
      if (workflowGlobsOverlap(a, b)) {
        return true;
      }
    }
  }
  return false;
}

function extractCyclePath(
  remainingKeys: readonly string[],
  adj: ReadonlyMap<string, readonly string[]>,
): readonly string[] {
  const color = new Map<string, 0 | 1 | 2>();
  const parent = new Map<string, string>();
  const remainingSet = new Set<string>(remainingKeys);

  for (const key of remainingKeys) {
    color.set(key, 0);
  }

  for (const startKey of remainingKeys) {
    if (color.get(startKey) !== 0) {
      continue;
    }

    const dfs = (u: string): readonly string[] | null => {
      color.set(u, 1);
      const neighbors = [...(adj.get(u) ?? [])].filter((v) => remainingSet.has(v)).sort();
      for (const v of neighbors) {
        const state = color.get(v) ?? 0;
        if (state === 1) {
          const cycle: string[] = [v];
          let cur: string | undefined = u;
          while (cur !== undefined && cur !== v) {
            cycle.push(cur);
            cur = parent.get(cur);
          }
          cycle.push(v);
          cycle.reverse();
          return cycle;
        }
        if (state === 0) {
          parent.set(v, u);
          const found = dfs(v);
          if (found) {
            return found;
          }
        }
      }
      color.set(u, 2);
      return null;
    };

    const cycle = dfs(startKey);
    if (cycle) {
      return cycle;
    }
  }

  return remainingKeys;
}

/**
 * Deterministic Kahn topological sort + parallel wave grouping + critical path length calculator.
 */
export function analyzeWorkflowDag(
  nodes: readonly {
    readonly key: string;
    readonly dependsOn: readonly string[];
    readonly writeGlobs: readonly string[];
  }[],
): Result<
  DagAnalysisResult & { readonly parallelOverlapWarnings: readonly WorkflowOverlapWarning[] },
  NexaError
> {
  const keySet = new Set<string>();
  for (const node of nodes) {
    if (keySet.has(node.key)) {
      return err(
        createNexaError('E_DAG_INVALID', `Duplicate workflow node key '${node.key}'`, {
          details: { duplicateKey: node.key },
        }),
      );
    }
    keySet.add(node.key);
  }

  const adj = new Map<string, string[]>();
  const depsMap = new Map<string, string[]>();
  const inDegree = new Map<string, number>();

  for (const node of nodes) {
    adj.set(node.key, []);
    depsMap.set(node.key, []);
    inDegree.set(node.key, 0);
  }

  for (const node of nodes) {
    const seen = new Set<string>();
    for (const dep of node.dependsOn) {
      if (dep === node.key) {
        return err(
          createNexaError('E_DAG_CYCLE', `Workflow self-dependency cycle: ${dep} -> ${dep}`, {
            details: { cyclePath: [dep, dep] },
          }),
        );
      }
      if (!keySet.has(dep)) {
        return err(
          createNexaError(
            'E_DAG_INVALID',
            `Workflow node '${node.key}' depends on unknown node '${dep}'`,
            { details: { nodeKey: node.key, missingDependency: dep } },
          ),
        );
      }
      if (seen.has(dep)) {
        continue;
      }
      seen.add(dep);
      adj.get(dep)?.push(node.key);
      depsMap.get(node.key)?.push(dep);
      inDegree.set(node.key, (inDegree.get(node.key) ?? 0) + 1);
    }
  }

  const topologicalOrder: string[] = [];
  const parallelGroups: string[][] = [];
  const workingInDegree = new Map<string, number>(inDegree);

  let currentWave = [...keySet].filter((k) => (workingInDegree.get(k) ?? 0) === 0).sort();

  while (currentWave.length > 0) {
    parallelGroups.push(currentWave);
    topologicalOrder.push(...currentWave);

    const nextWave: string[] = [];
    for (const u of currentWave) {
      const children = [...(adj.get(u) ?? [])].sort();
      for (const v of children) {
        const nextDeg = (workingInDegree.get(v) ?? 0) - 1;
        workingInDegree.set(v, nextDeg);
        if (nextDeg === 0) {
          nextWave.push(v);
        }
      }
    }
    nextWave.sort();
    currentWave = nextWave;
  }

  if (topologicalOrder.length !== nodes.length) {
    const placed = new Set<string>(topologicalOrder);
    const remaining = nodes.map((n) => n.key).filter((k) => !placed.has(k));
    const cyclePath = extractCyclePath(remaining, adj);
    return err(
      createNexaError('E_DAG_CYCLE', `Workflow DAG cycle detected: ${cyclePath.join(' -> ')}`, {
        details: { cyclePath },
      }),
    );
  }

  // Critical path length from each node to sink (1 + max child criticalPath)
  const criticalPathByKey: Record<string, number> = {};
  for (let i = topologicalOrder.length - 1; i >= 0; i -= 1) {
    const key = topologicalOrder[i]!;
    const children = adj.get(key) ?? [];
    let maxChildLen = 0;
    for (const child of children) {
      const childLen = criticalPathByKey[child] ?? 1;
      if (childLen > maxChildLen) {
        maxChildLen = childLen;
      }
    }
    criticalPathByKey[key] = 1 + maxChildLen;
  }

  // Reachability check to flag parallel sibling write-glob overlaps
  const ancestorsByKey = new Map<string, Set<string>>();
  for (const key of topologicalOrder) {
    const anc = new Set<string>();
    for (const dep of depsMap.get(key) ?? []) {
      anc.add(dep);
      for (const trans of ancestorsByKey.get(dep) ?? []) {
        anc.add(trans);
      }
    }
    ancestorsByKey.set(key, anc);
  }

  const parallelOverlapWarnings: WorkflowOverlapWarning[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const a = nodes[i]!;
    if (a.writeGlobs.length === 0) continue;
    for (let j = i + 1; j < nodes.length; j += 1) {
      const b = nodes[j]!;
      if (b.writeGlobs.length === 0) continue;
      const ordered =
        (ancestorsByKey.get(a.key)?.has(b.key) ?? false) ||
        (ancestorsByKey.get(b.key)?.has(a.key) ?? false);
      if (!ordered && anyWorkflowGlobsOverlap(a.writeGlobs, b.writeGlobs)) {
        parallelOverlapWarnings.push({
          taskKeyA: a.key,
          taskKeyB: b.key,
          globsA: a.writeGlobs,
          globsB: b.writeGlobs,
        });
      }
    }
  }

  return ok({
    topologicalOrder,
    parallelGroups,
    criticalPathByKey,
    parallelOverlapWarnings,
  });
}

export function materializeDagEdges(
  workflowRunId: WorkflowRunId,
  edges: readonly CompiledWorkflowEdge[],
  taskIdByKey: Readonly<Record<string, TaskId>>,
): Result<readonly DagEdge[], NexaError> {
  const out: DagEdge[] = [];
  for (const edge of edges) {
    const fromTaskId = taskIdByKey[edge.fromKey];
    const toTaskId = taskIdByKey[edge.toKey];
    if (!fromTaskId || !toTaskId) {
      return err(
        createNexaError(
          'E_DAG_INVALID',
          `Cannot materialize DAG edge '${edge.fromKey}' -> '${edge.toKey}': missing TaskId mapping`,
          { details: { fromKey: edge.fromKey, toKey: edge.toKey } },
        ),
      );
    }
    const parsed = DagEdge.safeParse({
      workflowRunId,
      fromTaskId,
      toTaskId,
      kind: edge.kind,
      ...(edge.condition ? { condition: edge.condition } : {}),
    });
    if (!parsed.success) {
      return err(
        createNexaError(
          'E_DAG_INVALID',
          `Invalid materialized DagEdge '${edge.fromKey}' -> '${edge.toKey}': ${parsed.error.issues.map((i) => i.message).join('; ')}`,
          { details: { issues: parsed.error.issues } },
        ),
      );
    }
    out.push(parsed.data);
  }
  return ok(out);
}
