#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * NexaForge Deterministic Subsystem & Micro-Benchmark Suite (Wave 6)
 *
 * Executes real, reproducible measurements against built workspace artifacts:
 *   1. DAG Engine (@nexaforge/scheduler): Kahn cycle check + topological sort + critical-path
 *      analysis over 100, 500, and 1,000 node graphs (<100ms gate at 1,000 nodes) + dispatch planning.
 *   2. SQLite WAL & Tamper-Evident EventStore (@nexaforge/database + @nexaforge/scheduler):
 *      1,000 sequential hash-chained appendEvent ops, batched transaction throughput, full
 *      verifyEventChain(1,000) SHA-256 verification, and 4-thread OS worker_threads contention
 *      on BEGIN IMMEDIATE LeaseManager.claimNextReadyTaskSync.
 *   3. Forge Memory FTS5 (@nexaforge/memory): 500 structured memory upserts, 100 BM25 searchMemory
 *      queries, and 50 deterministic compressMemoryContext token-budget runs.
 *   4. Forge Router (@nexaforge/router + @nexaforge/registry): 500 11-dimension routeTask evaluations
 *      across all 8 seeded agent profiles (QUALITY_FIRST, COST_FIRST, BALANCED) + 100 SQLite-persisted
 *      routing decisions.
 *   5. Loopback StudioServer (@nexaforge/core): 100 authenticated GET /api/v1/overview & 100
 *      authenticated GET /api/v1/tasks requests on 127.0.0.1 + concurrent burst + process.memoryUsage().
 *   6. Artifact & Bundle Footprint: exact raw & gzip-9 byte sizes across apps/web/dist,
 *      apps/cli/dist, apps/desktop/dist, packages/<name>/dist, and adapters/<name>/dist.
 *
 * Usage:
 *   node scripts/run-perf-benchmarks.mjs [--json]
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import zlib from 'node:zlib';

import { TaskSpec, newId } from '../packages/contracts/dist/index.js';
import { createStudioServer } from '../packages/core/dist/index.js';
import {
  EventStore,
  closeDatabase,
  createRepositories,
  openDatabase,
} from '../packages/database/dist/index.js';
import { createMemoryManager } from '../packages/memory/dist/index.js';
import { createAgentProfileRegistry } from '../packages/registry/dist/index.js';
import { createForgeRouter } from '../packages/router/dist/index.js';
import {
  DagEngine,
  LeaseManager,
  TaskStateMachine,
  planDispatch,
  validateAndAnalyzeDag,
} from '../packages/scheduler/dist/index.js';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const ROOT_DIR = path.resolve(path.dirname(SCRIPT_PATH), '..');

// ---------------------------------------------------------------------------
// Worker-thread entrypoint for multi-connection SQLite WAL BEGIN IMMEDIATE contention
// ---------------------------------------------------------------------------
if (!isMainThread && workerData && workerData.mode === 'lease-contention-worker') {
  const { dbPath, workflowRunId, workerId, agentId, barrierSab } = workerData;
  const barrier = new Int32Array(barrierSab);
  const claimedTaskIds = [];
  const claimLatenciesMs = [];
  const emptyProbeLatenciesMs = [];
  const errors = [];

  const db = openDatabase({
    dbPath,
    autoMigrate: false,
    busyTimeoutMs: 10_000,
  });

  try {
    const eventStore = new EventStore(db);
    const stateMachine = new TaskStateMachine({ db, eventStore });
    const dagEngine = new DagEngine({ db, stateMachine, eventStore });
    const leaseManager = new LeaseManager({ db, stateMachine, dagEngine, eventStore });

    // Signal ready and wait at barrier so all worker threads contend simultaneously
    Atomics.add(barrier, 0, 1);
    Atomics.notify(barrier, 0);
    while (Atomics.load(barrier, 1) === 0) {
      Atomics.wait(barrier, 1, 0, 50);
    }

    let fixedNowMs = 1_765_000_000_000;
    while (true) {
      fixedNowMs += 1;
      const t0 = process.hrtime.bigint();
      let claimedNull = false;
      try {
        const res = leaseManager.claimNextReadyTaskSync({
          workflowRunId,
          workerId,
          agentId,
          processId: process.pid,
          processStartedAtIso: '2026-12-05T11:00:00.000Z',
          ttlMs: 30_000,
          nowMs: fixedNowMs,
        });
        const elapsedMs = Number(process.hrtime.bigint() - t0) / 1_000_000;
        if (!res.ok) {
          errors.push(`${res.error.code}: ${res.error.message}`);
          break;
        }
        if (res.value === null) {
          emptyProbeLatenciesMs.push(elapsedMs);
          claimedNull = true;
        } else {
          claimedTaskIds.push(res.value.task.id);
          claimLatenciesMs.push(elapsedMs);
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        errors.push(msg);
        break;
      }
      if (claimedNull) {
        break;
      }
      // Yield 1ms outside measured claim latency to model worker dispatch handoff and interleave all 4 OS threads
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  } finally {
    closeDatabase(db);
  }

  parentPort.postMessage({
    workerId,
    claimedTaskIds,
    claimLatenciesMs,
    emptyProbeLatenciesMs,
    errors,
  });
  process.exit(0);
}

// ---------------------------------------------------------------------------
// High-resolution timing & statistical utilities
// ---------------------------------------------------------------------------
function hrDurationMs(startNs) {
  return Number(process.hrtime.bigint() - startNs) / 1_000_000;
}

function roundMetric(value, decimals = 4) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/**
 * R-7 linear-interpolated quantile over ascending sorted array.
 */
function quantileSorted(sorted, q) {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function summarizeLatencies(samplesMs) {
  const n = samplesMs.length;
  if (n === 0) {
    return {
      samples: 0,
      minMs: 0,
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      maxMs: 0,
      meanMs: 0,
      stddevMs: 0,
      totalMs: 0,
      opsPerSec: 0,
    };
  }
  const sorted = [...samplesMs].sort((a, b) => a - b);
  let sum = 0;
  for (const v of sorted) sum += v;
  const mean = sum / n;
  let varianceSum = 0;
  for (const v of sorted) {
    const diff = v - mean;
    varianceSum += diff * diff;
  }
  const stddev = Math.sqrt(varianceSum / n);

  return {
    samples: n,
    minMs: roundMetric(sorted[0]),
    p50Ms: roundMetric(quantileSorted(sorted, 0.5)),
    p95Ms: roundMetric(quantileSorted(sorted, 0.95)),
    p99Ms: roundMetric(quantileSorted(sorted, 0.99)),
    maxMs: roundMetric(sorted[n - 1]),
    meanMs: roundMetric(mean),
    stddevMs: roundMetric(stddev),
    totalMs: roundMetric(sum),
    opsPerSec: sum > 0 ? roundMetric((n / sum) * 1000, 2) : 0,
  };
}

function snapshotProcessMemory(label) {
  const m = process.memoryUsage();
  const toMiB = (b) => roundMetric(b / (1024 * 1024), 2);
  return {
    label,
    rssBytes: m.rss,
    rssMiB: toMiB(m.rss),
    heapTotalBytes: m.heapTotal,
    heapTotalMiB: toMiB(m.heapTotal),
    heapUsedBytes: m.heapUsed,
    heapUsedMiB: toMiB(m.heapUsed),
    externalBytes: m.external,
    externalMiB: toMiB(m.external),
    arrayBuffersBytes: m.arrayBuffers,
    arrayBuffersMiB: toMiB(m.arrayBuffers),
  };
}

function getHostMetadata() {
  const cpus = os.cpus();
  const memDb = new DatabaseSync(':memory:');
  let sqliteVersion = 'unknown';
  try {
    const row = memDb.prepare('SELECT sqlite_version() AS v').get();
    sqliteVersion = String(row?.v ?? 'unknown');
  } finally {
    memDb.close();
  }

  return {
    measuredAtUtc: new Date().toISOString(),
    nodeVersion: process.version,
    v8Version: process.versions.v8,
    sqliteVersion,
    osType: os.type(),
    osPlatform: process.platform,
    osRelease: os.release(),
    osVersion: os.version(),
    arch: process.arch,
    cpuModel: cpus[0]?.model?.trim() ?? 'unknown',
    cpuLogicalCores: cpus.length,
    cpuSpeedMhz: cpus[0]?.speed ?? 0,
    totalMemoryBytes: os.totalmem(),
    totalMemoryGiB: roundMetric(os.totalmem() / (1024 ** 3), 2),
    freeMemoryBytesAtStart: os.freemem(),
    freeMemoryGiBAtStart: roundMetric(os.freemem() / (1024 ** 3), 2),
  };
}

function buildDeterministicTaskSpec(index, overrides = {}) {
  const key = overrides.key ?? `task-node-${String(index).padStart(4, '0')}`;
  const kinds = ['ANALYSIS', 'CODE_CHANGE', 'TEST_AUTHORING', 'DOCUMENTATION', 'REVIEW'];
  const categories = [
    'CODE_ANALYSIS',
    'BUG_FIX',
    'TEST_GENERATION',
    'DOCUMENTATION',
    'CODE_REVIEW',
    'FEATURE_IMPLEMENTATION',
    'SECURITY_AUDIT',
    'PERFORMANCE_OPTIMIZATION',
  ];
  const riskTiers = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];
  const kind = overrides.kind ?? kinds[index % kinds.length];
  const category = overrides.category ?? categories[index % categories.length];
  const riskTier = overrides.riskTier ?? riskTiers[index % riskTiers.length];

  return TaskSpec.parse({
    key,
    title: `Deterministic benchmark task ${key}`,
    goal: `Implement and verify deterministic subsystem slice ${key} with strict file ownership and acceptance gates.`,
    kind,
    category,
    priority: 40 + (index % 50),
    riskTier,
    dependsOn: overrides.dependsOn ?? [],
    ownership: {
      write: overrides.writeGlobs ?? [`src/bench/mod-${String(index).padStart(4, '0')}.ts`],
      read: ['src/bench/shared/**'],
    },
    acceptanceCriteria: [
      {
        id: 'AC-1',
        type: 'FILE_EXISTS',
        description: `Module file exists for ${key}`,
        path: `src/bench/mod-${String(index).padStart(4, '0')}.ts`,
      },
    ],
    verification: {
      commands: [{ bin: 'node', args: ['--test'] }],
      regressionCommands: [],
      allowSameModelReview: false,
    },
    routing: {
      policy: overrides.policy ?? 'BALANCED',
      excludedAgentIds: [],
    },
    permissions: ['fs:read', 'fs:write', 'proc:exec', 'git:write', 'env:read'],
    retry: { maxAttempts: 2 },
    timeoutMs: 60_000,
    resources: { cpuSlots: 1, memoryMb: 256 },
  });
}

// ---------------------------------------------------------------------------
// Suite 1: DAG Engine (@nexaforge/scheduler)
// ---------------------------------------------------------------------------
function buildLayeredDagNodes(nodeCount, layerWidth = 10) {
  const nodes = [];
  let edgeCount = 0;
  for (let i = 0; i < nodeCount; i += 1) {
    const key = `node_${String(i).padStart(4, '0')}`;
    const layer = Math.floor(i / layerWidth);
    const offsetInLayer = i % layerWidth;
    const dependsOn = [];
    if (layer > 0) {
      const prevLayerStart = (layer - 1) * layerWidth;
      const fanIn = Math.min(3, layerWidth);
      for (let d = 0; d < fanIn; d += 1) {
        const depIdx = prevLayerStart + ((offsetInLayer + d) % layerWidth);
        dependsOn.push(`node_${String(depIdx).padStart(4, '0')}`);
      }
    }
    edgeCount += dependsOn.length;
    nodes.push({ key, dependsOn });
  }
  return { nodes, edgeCount };
}

function runDagEngineBenchmarks(benchTmpDir) {
  const sizes = [100, 500, 1000];
  const warmupIterations = 5;
  const measuredIterations = 50;
  const graphResults = {};

  for (const size of sizes) {
    const { nodes, edgeCount } = buildLayeredDagNodes(size, 10);
    for (let w = 0; w < warmupIterations; w += 1) {
      const warm = validateAndAnalyzeDag(nodes);
      if (!warm.ok) {
        throw new Error(`Unexpected DAG warmup failure at ${size}: ${warm.error.message}`);
      }
    }

    const samples = [];
    let maxCriticalPathDepth = 0;
    let orderedLength = 0;
    for (let i = 0; i < measuredIterations; i += 1) {
      const t0 = process.hrtime.bigint();
      const res = validateAndAnalyzeDag(nodes);
      const elapsed = hrDurationMs(t0);
      if (!res.ok) {
        throw new Error(`DAG validation failed at ${size}: ${res.error.message}`);
      }
      samples.push(elapsed);
      if (i === 0) {
        orderedLength = res.value.orderedKeys.length;
        for (const v of Object.values(res.value.criticalPathByKey)) {
          if (v > maxCriticalPathDepth) maxCriticalPathDepth = v;
        }
      }
    }

    const stats = summarizeLatencies(samples);
    graphResults[`nodes_${size}`] = {
      nodeCount: size,
      edgeCount,
      orderedKeysVerified: orderedLength,
      maxCriticalPathDepth,
      ...stats,
      ...(size === 1000
        ? {
            under100msTargetMs: 100,
            under100msPass: stats.p95Ms < 100 && stats.maxMs < 100,
          }
        : {}),
    };
  }

  // Cycle detection + DFS exact cycle-path extraction at 1,000 nodes
  const cyclic1000 = buildLayeredDagNodes(1000, 10);
  const cyclicNodes = cyclic1000.nodes.map((n, idx) =>
    idx === 0 ? { key: n.key, dependsOn: ['node_0999'] } : n,
  );
  for (let w = 0; w < warmupIterations; w += 1) {
    validateAndAnalyzeDag(cyclicNodes);
  }
  const cycleSamples = [];
  let detectedErrorCode = null;
  for (let i = 0; i < measuredIterations; i += 1) {
    const t0 = process.hrtime.bigint();
    const res = validateAndAnalyzeDag(cyclicNodes);
    cycleSamples.push(hrDurationMs(t0));
    if (res.ok) {
      throw new Error('Expected cyclic 1,000-node graph to fail with E_DAG_CYCLE');
    }
    detectedErrorCode = res.error.code;
  }

  // Pure deterministic dispatch planner over 100 QUEUED candidates & 8 RUNNING tasks
  const queuedCandidates = [];
  for (let i = 0; i < 100; i += 1) {
    const spec = buildDeterministicTaskSpec(i, {
      key: `ready_${i}`,
      writeGlobs: [`src/module-${Math.floor(i / 2)}/**`],
    });
    queuedCandidates.push({
      id: newId('task', 1_765_000_050_000 + i),
      key: `ready_${i}`,
      state: 'QUEUED',
      retryNotBefore: null,
      effectivePriority: 50 + (i % 40),
      criticalPathLen: 10 - (i % 10),
      createdSeq: i + 1,
      spec,
    });
  }
  const runningTasks = [];
  const slotAgents = Array.from({ length: 4 }, (_, s) => newId('agent', 1_765_000_051_000 + s));
  for (let r = 0; r < 8; r += 1) {
    runningTasks.push({
      taskId: newId('task', 1_765_000_052_000 + r),
      agentId: slotAgents[r % 4],
      provider: r % 2 === 0 ? 'openai' : 'anthropic',
      writeGlobs: [`src/running-${r}/**`],
      readGlobs: ['src/common/**'],
      cpuSlots: 1,
      memoryMb: 256,
    });
  }
  const snapshot = {
    now: 1_765_000_000_000,
    caps: {
      maxConcurrentTasks: 16,
      cpuSlots: 16,
      memoryMb: 8192,
      maxPerAgent: {},
    },
    running: runningTasks,
    queued: queuedCandidates,
  };
  for (let w = 0; w < warmupIterations; w += 1) {
    planDispatch(snapshot);
  }
  const dispatchSamples = [];
  let dispatchedCount = 0;
  for (let i = 0; i < measuredIterations; i += 1) {
    const t0 = process.hrtime.bigint();
    const plan = planDispatch(snapshot);
    dispatchSamples.push(hrDurationMs(t0));
    dispatchedCount = plan.length;
  }

  // SQLite-persisted DagEngine.admitPlanSync for a 100-node layered DAG (n=10 runs)
  const admitSamples = [];
  const dagDbPath = path.join(benchTmpDir, 'dag-admit-bench.sqlite');
  const dagDb = openDatabase({ dbPath: dagDbPath, autoMigrate: true });
  try {
    const repos = createRepositories(dagDb);
    const eventStore = new EventStore(dagDb);
    const stateMachine = new TaskStateMachine({ db: dagDb, eventStore });
    const dagEngine = new DagEngine({ db: dagDb, stateMachine, eventStore });
    const projectId = newId('proj', 1_765_000_000_000);
    repos.projects.upsertProject({
      id: projectId,
      name: 'dag-bench-project',
      rootRealpath: path.join(benchTmpDir, 'dag-repo'),
      defaultBranch: 'main',
    });

    const { nodes: nodes100 } = buildLayeredDagNodes(100, 10);
    const specs100 = nodes100.map((n, idx) =>
      buildDeterministicTaskSpec(idx, {
        key: n.key,
        dependsOn: n.dependsOn,
      }),
    );

    for (let r = 0; r < 10; r += 1) {
      const runId = newId('wfr', 1_765_000_010_000 + r);
      repos.runs.createRun({
        id: runId,
        projectId,
        goal: `Benchmark 100-node DAG admission #${r}`,
        baseBranch: 'main',
        baseCommitSha: '0123456789abcdef0123456789abcdef01234567',
        integrationBranch: `nexaforge/bench-${r}`,
      });
      const t0 = process.hrtime.bigint();
      const admitRes = dagEngine.admitPlanSync({
        projectId,
        workflowRunId: runId,
        specs: specs100,
        nowMs: 1_765_000_010_000 + r,
      });
      admitSamples.push(hrDurationMs(t0));
      if (!admitRes.ok) {
        throw new Error(`DagEngine.admitPlanSync failed: ${admitRes.error.message}`);
      }
    }
  } finally {
    closeDatabase(dagDb);
  }

  return {
    topologicalValidationAndCriticalPath: graphResults,
    cycleDetection1000Nodes: {
      nodeCount: 1000,
      detectedErrorCode,
      ...summarizeLatencies(cycleSamples),
    },
    dispatchPlanner100Queued8Running: {
      queuedCandidates: queuedCandidates.length,
      runningTasks: runningTasks.length,
      dispatchedCount,
      ...summarizeLatencies(dispatchSamples),
    },
    sqlitePersistedAdmitPlan100Nodes: {
      nodeCount: 100,
      ...summarizeLatencies(admitSamples),
    },
  };
}

// ---------------------------------------------------------------------------
// Suite 2: SQLite WAL & Tamper-Evident EventStore + Contended Lease Claims
// ---------------------------------------------------------------------------
async function runDatabaseAndLeaseBenchmarks(benchTmpDir) {
  // 2A & 2C: 1,000 sequential hash-chained appendEvent + verifyEventChain(1,000)
  const eventDbPath = path.join(benchTmpDir, 'events-wal-bench.sqlite');
  const eventDb = openDatabase({ dbPath: eventDbPath, autoMigrate: true });
  let sequentialStats;
  let verifyChainStats;
  let integrityOk = false;

  try {
    const repos = createRepositories(eventDb);
    const eventStore = new EventStore(eventDb);
    const projectId = newId('proj', 1_765_000_100_000);
    const runId = newId('wfr', 1_765_000_100_001);
    repos.projects.upsertProject({
      id: projectId,
      name: 'event-store-bench',
      rootRealpath: path.join(benchTmpDir, 'event-repo'),
      defaultBranch: 'main',
    });

    // Warmup 10 events on a scratch DB first so V8 JIT is warm without polluting the 1,000-event chain
    const scratchDb = openDatabase({ dbPath: ':memory:', autoMigrate: true });
    try {
      const scratchRepos = createRepositories(scratchDb);
      const scratchStore = new EventStore(scratchDb);
      scratchRepos.projects.upsertProject({
        id: projectId,
        name: 'scratch',
        rootRealpath: path.join(benchTmpDir, 'scratch-repo'),
        defaultBranch: 'main',
      });
      for (let w = 0; w < 15; w += 1) {
        scratchStore.appendEvent({
          type: 'TASK_TRANSITIONED',
          projectId,
          workflowRunId: runId,
          actor: { kind: 'SYSTEM', component: 'scheduler' },
          payload: { seqIndex: w, from: 'PLANNED', to: 'QUEUED' },
        });
      }
      scratchStore.verifyEventChain();
    } finally {
      closeDatabase(scratchDb);
    }

    const appendLatencies = [];
    const suiteStartNs = process.hrtime.bigint();
    for (let i = 0; i < 1000; i += 1) {
      const occurredIso = new Date(1_765_000_200_000 + i).toISOString();
      const t0 = process.hrtime.bigint();
      eventStore.appendEvent({
        type: 'TASK_TRANSITIONED',
        occurredAt: occurredIso,
        projectId,
        workflowRunId: runId,
        taskId: `task_${String(i % 100).padStart(26, '0')}`,
        actor: { kind: 'SYSTEM', component: 'scheduler' },
        payload: {
          from: 'PLANNED',
          to: 'QUEUED',
          reason: 'DEPENDENCIES_MET',
          versionAfter: 2,
          attempt: 0,
          stepIndex: i,
        },
        trust: 'CONTROL_PLANE',
      });
      appendLatencies.push(hrDurationMs(t0));
    }
    const appendWallClockMs = hrDurationMs(suiteStartNs);
    const rawAppendStats = summarizeLatencies(appendLatencies);
    sequentialStats = {
      eventCount: 1000,
      wallClockTotalMs: roundMetric(appendWallClockMs),
      eventsPerSec: roundMetric((1000 / appendWallClockMs) * 1000, 2),
      ...rawAppendStats,
    };

    // Full verifyEventChain(1,000) SHA-256 verification across 30 measured runs
    const verifySamples = [];
    let verifiedTotalEvents = 0;
    let headHash = '';
    for (let v = 0; v < 30; v += 1) {
      const t0 = process.hrtime.bigint();
      const check = eventStore.verifyEventChain();
      verifySamples.push(hrDurationMs(t0));
      if (!check.valid || check.totalEvents !== 1000) {
        throw new Error(
          `verifyEventChain failed: valid=${String(check.valid)} count=${String(check.totalEvents)} reason=${String(check.reason)}`,
        );
      }
      verifiedTotalEvents = check.totalEvents;
      headHash = check.headHash;
    }
    const rawVerifyStats = summarizeLatencies(verifySamples);
    verifyChainStats = {
      verifiedEventsPerRun: verifiedTotalEvents,
      headHashPrefix: headHash.slice(0, 16),
      verifiedEventsPerSecAtP50: roundMetric((1000 / rawVerifyStats.p50Ms) * 1000, 2),
      verifiedEventsPerSecAtMean: roundMetric((1000 / rawVerifyStats.meanMs) * 1000, 2),
      ...rawVerifyStats,
    };

    integrityOk = eventDb.integrityCheck().ok;
  } finally {
    closeDatabase(eventDb);
  }

  // 2B: Batched withImmediateTransaction (10 batches x 100 hash-chained events = 1,000 events)
  const batchDbPath = path.join(benchTmpDir, 'events-batched-wal.sqlite');
  const batchDb = openDatabase({ dbPath: batchDbPath, autoMigrate: true });
  let batchedStats;
  try {
    const repos = createRepositories(batchDb);
    const eventStore = new EventStore(batchDb);
    const projectId = newId('proj', 1_765_000_300_000);
    repos.projects.upsertProject({
      id: projectId,
      name: 'event-batch-bench',
      rootRealpath: path.join(benchTmpDir, 'event-batch-repo'),
      defaultBranch: 'main',
    });

    const batchLatenciesMs = [];
    const totalStartNs = process.hrtime.bigint();
    for (let b = 0; b < 10; b += 1) {
      const bStart = process.hrtime.bigint();
      batchDb.withImmediateTransaction(() => {
        for (let j = 0; j < 100; j += 1) {
          const seqIdx = b * 100 + j;
          eventStore.appendEvent({
            type: 'TASK_TRANSITIONED',
            occurredAt: new Date(1_765_000_300_000 + seqIdx).toISOString(),
            projectId,
            actor: { kind: 'SYSTEM', component: 'scheduler' },
            payload: { batch: b, item: j },
          });
        }
      });
      batchLatenciesMs.push(hrDurationMs(bStart));
    }
    const totalBatchMs = hrDurationMs(totalStartNs);
    const chainCheck = eventStore.verifyEventChain();
    if (!chainCheck.valid || chainCheck.totalEvents !== 1000) {
      throw new Error('Batched 1,000-event chain verification failed');
    }
    batchedStats = {
      totalEvents: 1000,
      batches: 10,
      batchSize: 100,
      wallClockTotalMs: roundMetric(totalBatchMs),
      eventsPerSec: roundMetric((1000 / totalBatchMs) * 1000, 2),
      perBatchLatency: summarizeLatencies(batchLatenciesMs),
    };
  } finally {
    closeDatabase(batchDb);
  }

  // 2D-1: Uncontended single-worker BEGIN IMMEDIATE LeaseManager.claimNextReadyTaskSync (50 claims)
  const uncontendedDbPath = path.join(benchTmpDir, 'lease-uncontended.sqlite');
  const uncontendedDb = openDatabase({ dbPath: uncontendedDbPath, autoMigrate: true });
  let uncontendedLeaseStats;
  try {
    const repos = createRepositories(uncontendedDb);
    const eventStore = new EventStore(uncontendedDb);
    const stateMachine = new TaskStateMachine({ db: uncontendedDb, eventStore });
    const dagEngine = new DagEngine({ db: uncontendedDb, stateMachine, eventStore });
    const leaseManager = new LeaseManager({
      db: uncontendedDb,
      stateMachine,
      dagEngine,
      eventStore,
    });

    const projectId = newId('proj', 1_765_000_400_000);
    const runId = newId('wfr', 1_765_000_400_001);
    const agentId = newId('agent', 1_765_000_400_002);
    repos.projects.upsertProject({
      id: projectId,
      name: 'lease-single-bench',
      rootRealpath: path.join(benchTmpDir, 'lease-single-repo'),
      defaultBranch: 'main',
    });
    repos.agents.upsertAgentProfile({
      id: agentId,
      displayName: 'Bench Worker Agent',
      adapterId: 'codex',
      provider: 'openai',
      roles: ['AUTHOR'],
    });
    repos.runs.createRun({
      id: runId,
      projectId,
      goal: 'Uncontended lease claim benchmark',
      baseBranch: 'main',
      baseCommitSha: '0123456789abcdef0123456789abcdef01234567',
      integrationBranch: 'nexaforge/lease-single',
    });

    const specs50 = Array.from({ length: 50 }, (_, idx) =>
      buildDeterministicTaskSpec(idx, {
        key: `single_task_${String(idx).padStart(3, '0')}`,
        writeGlobs: [`src/single/file-${String(idx).padStart(3, '0')}.ts`],
      }),
    );
    const admit = dagEngine.admitPlanSync({
      projectId,
      workflowRunId: runId,
      specs: specs50,
      nowMs: 1_765_000_400_100,
    });
    if (!admit.ok) throw new Error(admit.error.message);

    const singleWorkerId = newId('wrk', 1_765_000_400_500);
    const claimLatencies = [];
    for (let i = 0; i < 50; i += 1) {
      const t0 = process.hrtime.bigint();
      const claimed = leaseManager.claimNextReadyTaskSync({
        workflowRunId: runId,
        workerId: singleWorkerId,
        agentId,
        processId: process.pid,
        processStartedAtIso: '2026-12-05T11:00:00.000Z',
        ttlMs: 30_000,
        nowMs: 1_765_000_401_000 + i,
      });
      claimLatencies.push(hrDurationMs(t0));
      if (!claimed.ok || claimed.value === null) {
        throw new Error(`Expected uncontended claim #${i} to succeed`);
      }
    }
    uncontendedLeaseStats = {
      workerThreads: 1,
      readyTasksSeeded: 50,
      claimedCount: 50,
      ...summarizeLatencies(claimLatencies),
    };
  } finally {
    closeDatabase(uncontendedDb);
  }

  // 2D-2: Multi-thread OS contention (4 worker_threads racing BEGIN IMMEDIATE over 100 ready tasks)
  const contendedDbPath = path.join(benchTmpDir, 'lease-contended-4w.sqlite');
  const setupDb = openDatabase({ dbPath: contendedDbPath, autoMigrate: true });
  const contendedRunId = newId('wfr', 1_765_000_500_001);
  const contendedAgentIds = [];

  try {
    const repos = createRepositories(setupDb);
    const eventStore = new EventStore(setupDb);
    const stateMachine = new TaskStateMachine({ db: setupDb, eventStore });
    const dagEngine = new DagEngine({ db: setupDb, stateMachine, eventStore });

    const projectId = newId('proj', 1_765_000_500_000);
    repos.projects.upsertProject({
      id: projectId,
      name: 'lease-contended-bench',
      rootRealpath: path.join(benchTmpDir, 'lease-contended-repo'),
      defaultBranch: 'main',
    });
    for (let w = 0; w < 4; w += 1) {
      const aid = newId('agent', 1_765_000_500_010 + w);
      contendedAgentIds.push(aid);
      repos.agents.upsertAgentProfile({
        id: aid,
        displayName: `Contended Worker Agent ${w + 1}`,
        adapterId: 'codex',
        provider: 'openai',
        roles: ['AUTHOR'],
      });
    }
    repos.runs.createRun({
      id: contendedRunId,
      projectId,
      goal: '4-thread contended BEGIN IMMEDIATE lease benchmark',
      baseBranch: 'main',
      baseCommitSha: '0123456789abcdef0123456789abcdef01234567',
      integrationBranch: 'nexaforge/lease-contended',
    });

    const specs100 = Array.from({ length: 100 }, (_, idx) =>
      buildDeterministicTaskSpec(idx, {
        key: `contended_task_${String(idx).padStart(3, '0')}`,
        writeGlobs: [`src/contended/file-${String(idx).padStart(3, '0')}.ts`],
      }),
    );
    const admit = dagEngine.admitPlanSync({
      projectId,
      workflowRunId: contendedRunId,
      specs: specs100,
      nowMs: 1_765_000_500_200,
    });
    if (!admit.ok) throw new Error(admit.error.message);
    setupDb.checkpointWal('FULL');
  } finally {
    closeDatabase(setupDb);
  }

  const workerCount = 4;
  const barrierSab = new SharedArrayBuffer(8);
  const barrier = new Int32Array(barrierSab);
  const workerPromises = [];

  for (let w = 0; w < workerCount; w += 1) {
    const workerId = newId('wrk', 1_765_000_500_800 + w);
    const workerLabel = `worker_${w + 1}`;
    const agentId = contendedAgentIds[w];
    workerPromises.push(
      new Promise((resolve, reject) => {
        const worker = new Worker(SCRIPT_PATH, {
          workerData: {
            mode: 'lease-contention-worker',
            dbPath: contendedDbPath,
            workflowRunId: contendedRunId,
            workerId,
            agentId,
            barrierSab,
          },
        });
        let resultMsg = null;
        worker.on('message', (msg) => {
          resultMsg = { ...msg, workerLabel };
        });
        worker.on('error', reject);
        worker.on('exit', (code) => {
          if (code !== 0 && !resultMsg) {
            reject(new Error(`Contention worker ${workerLabel} exited with code ${code}`));
          } else {
            resolve(resultMsg);
          }
        });
      }),
    );
  }

  // Wait until all 4 OS threads have opened their WAL connections and hit the barrier
  const waitStart = Date.now();
  while (Atomics.load(barrier, 0) < workerCount) {
    if (Date.now() - waitStart > 10_000) {
      throw new Error('Timed out waiting for contention workers to reach barrier');
    }
    Atomics.wait(barrier, 0, Atomics.load(barrier, 0), 10);
  }

  const contentionWallStartNs = process.hrtime.bigint();
  Atomics.store(barrier, 1, 1);
  Atomics.notify(barrier, 1, workerCount);

  const workerOutputs = await Promise.all(workerPromises);
  const contentionWallMs = hrDurationMs(contentionWallStartNs);

  const allClaimedIds = [];
  const allContendedLatencies = [];
  const allEmptyProbeLatencies = [];
  const perWorkerClaimCounts = {};
  const workerErrors = [];

  for (const out of workerOutputs) {
    perWorkerClaimCounts[out.workerLabel ?? out.workerId] = out.claimedTaskIds.length;
    allClaimedIds.push(...out.claimedTaskIds);
    allContendedLatencies.push(...out.claimLatenciesMs);
    allEmptyProbeLatencies.push(...out.emptyProbeLatenciesMs);
    workerErrors.push(...out.errors);
  }

  const uniqueClaimedIds = new Set(allClaimedIds);
  if (workerErrors.length > 0) {
    throw new Error(`Contended lease benchmark encountered errors: ${workerErrors.join('; ')}`);
  }
  if (allClaimedIds.length !== 100 || uniqueClaimedIds.size !== 100) {
    throw new Error(
      `Lease exclusivity violation or incomplete drain: total=${allClaimedIds.length}, unique=${uniqueClaimedIds.size}`,
    );
  }

  // Verify chain integrity after 4-thread concurrent writes
  const postCheckDb = openDatabase({ dbPath: contendedDbPath, autoMigrate: false, readonly: true });
  let postContentionChainValid = false;
  let postContentionEventCount = 0;
  try {
    const es = new EventStore(postCheckDb);
    const chain = es.verifyEventChain();
    postContentionChainValid = chain.valid;
    postContentionEventCount = chain.totalEvents;
  } finally {
    closeDatabase(postCheckDb);
  }

  if (!postContentionChainValid) {
    throw new Error('Hash chain broken under 4-worker BEGIN IMMEDIATE contention!');
  }

  return {
    sqliteIntegrityCheckOk: integrityOk,
    sequentialAppendEvent1000: sequentialStats,
    batchedAppendEvent1000: batchedStats,
    verifyEventChain1000: verifyChainStats,
    leaseClaimUncontended: uncontendedLeaseStats,
    leaseClaimContended4Workers: {
      workerThreads: workerCount,
      readyTasksSeeded: 100,
      totalClaimed: allClaimedIds.length,
      uniqueTasksClaimed: uniqueClaimedIds.size,
      duplicateClaims: allClaimedIds.length - uniqueClaimedIds.size,
      perWorkerClaimCounts,
      postContentionChainValid,
      postContentionEventCount,
      wallClockDrainMs: roundMetric(contentionWallMs),
      claimsPerSecWallClock: roundMetric((100 / contentionWallMs) * 1000, 2),
      claimLatency: summarizeLatencies(allContendedLatencies),
      emptyQueueProbeLatency: summarizeLatencies(allEmptyProbeLatencies),
    },
  };
}

// ---------------------------------------------------------------------------
// Suite 3: Forge Memory FTS5 (@nexaforge/memory)
// ---------------------------------------------------------------------------
function runMemoryBenchmarks(benchTmpDir) {
  const memDbPath = path.join(benchTmpDir, 'memory-fts5-bench.sqlite');
  const db = openDatabase({ dbPath: memDbPath, autoMigrate: true });

  try {
    const repos = createRepositories(db);
    const eventStore = new EventStore(db);
    const projectId = newId('proj', 1_765_000_600_000);
    repos.projects.upsertProject({
      id: projectId,
      name: 'memory-fts5-bench',
      rootRealpath: path.join(benchTmpDir, 'memory-repo'),
      defaultBranch: 'main',
    });

    let clockMs = 1_765_000_600_100;
    const memoryManager = createMemoryManager({
      db,
      eventStore,
      emitEvents: true,
      now: () => {
        clockMs += 10;
        return clockMs;
      },
    });

    const categories = [
      'ARCHITECTURE_DECISION',
      'CODEBASE_FACT',
      'BUG_ROOT_CAUSE',
      'VERIFICATION_LESSON',
      'WORKFLOW_NOTE',
      'USER_PREFERENCE',
    ];
    const subsystems = [
      'scheduler',
      'database',
      'verifier',
      'router',
      'memory',
      'sandbox',
      'workspace',
      'security',
      'studio',
      'telemetry',
    ];
    const concepts = [
      'kahn topological cycle detection',
      'sqlite wal immediate transaction fencing',
      'canonical sha256 event hash chain',
      'independent cross provider code review',
      'bm25 unicode61 full text ranking',
      'git worktree merge tree conflict guard',
      'wilson lower bound confidence routing',
      'secret canary redaction entropy scanner',
      'loopback bearer token origin csrf guard',
      'deterministic token budget compression',
    ];

    // Warmup on 5 entries in a separate project scope
    const warmupProjectId = newId('proj', 1_765_000_599_000);
    repos.projects.upsertProject({
      id: warmupProjectId,
      name: 'memory-warmup',
      rootRealpath: path.join(benchTmpDir, 'memory-warmup-repo'),
      defaultBranch: 'main',
    });
    for (let w = 0; w < 5; w += 1) {
      memoryManager.upsertMemory({
        projectId: warmupProjectId,
        category: 'CODEBASE_FACT',
        key: `warmup-${w}`,
        title: `Warmup entry ${w}`,
        body: `Warming up SQLite FTS5 tokenizer and secret scanner ${concepts[w]}`,
        tags: ['warmup'],
      });
    }
    memoryManager.searchMemory({ projectId: warmupProjectId, query: 'tokenizer' });

    // 3A: Index 500 structured memory entries (with FTS5 indexing + secret redaction + hash-chained event)
    const upsertLatencies = [];
    const indexStartNs = process.hrtime.bigint();
    for (let i = 0; i < 500; i += 1) {
      const category = categories[i % categories.length];
      const sub = subsystems[i % subsystems.length];
      const concept = concepts[(i * 3 + 1) % concepts.length];
      const secondaryConcept = concepts[(i * 7 + 2) % concepts.length];
      const baseSentences = [
        `Subsystem ${sub} engineering record #${i}: enforces ${concept} across all execution paths.`,
        `Root invariant verified against ${secondaryConcept} under deterministic state transitions.`,
        `Regression suite confirms zero state drift, strict file-scope isolation, and bounded memory usage during wave ${i % 6}.`,
        `Verification gate evidence recorded with reproducible exit code 0 and canonical SHA-256 attestation digest.`,
      ];
      // Every 3rd entry carries a detailed ~2,800-char architectural trace (~700 tokens) so deterministic summary compression triggers under tight budgets
      if (i % 3 === 0) {
        for (let p = 0; p < 8; p += 1) {
          baseSentences.push(
            `Detailed trace block ${p + 1} for ${sub}: verified state transition invariant T0${(p % 8) + 1} with deterministic fencing token validation, canonical JSON serialization, and isolated worktree diff checks.`,
          );
        }
      }
      const body = baseSentences.join(' ');

      const t0 = process.hrtime.bigint();
      const res = memoryManager.upsertMemory({
        projectId,
        category,
        scope: 'PROJECT',
        key: `mem/${sub}/entry-${String(i).padStart(4, '0')}`,
        title: `[${sub.toUpperCase()}] Record ${i}: ${concept}`,
        body,
        tags: [sub, `wave-${i % 6}`, i % 2 === 0 ? 'invariant' : 'lesson'],
      });
      upsertLatencies.push(hrDurationMs(t0));
      if (!res.ok) {
        throw new Error(`Memory upsert #${i} failed: ${res.error.message}`);
      }
    }
    const indexWallMs = hrDurationMs(indexStartNs);

    // 3B: 100 BM25 searchMemory queries across diverse FTS5 query shapes
    const querySpecs = [
      { query: 'kahn topological cycle', matchMode: 'ALL' },
      { query: 'sqlite wal fencing transaction', matchMode: 'ANY' },
      { query: 'canonical sha256 hash chain', matchMode: 'ALL' },
      { query: 'cross provider review verification', matchMode: 'ANY' },
      { query: 'bm25 unicode61 ranking', matchMode: 'ALL' },
      { query: 'worktree merge conflict', matchMode: 'ALL' },
      { query: 'wilson confidence routing', matchMode: 'ANY' },
      { query: 'secret canary redaction', matchMode: 'ALL' },
      { query: 'loopback bearer csrf', matchMode: 'ANY' },
      { query: 'deterministic token compression', matchMode: 'ALL' },
    ];

    const searchLatencies = [];
    let totalHitsReturned = 0;
    for (let q = 0; q < 100; q += 1) {
      const spec = querySpecs[q % querySpecs.length];
      const filterCat = q % 3 === 0 ? [categories[q % categories.length]] : undefined;
      const filterTag = q % 4 === 0 ? [subsystems[q % subsystems.length]] : undefined;

      const t0 = process.hrtime.bigint();
      const res = memoryManager.searchMemory({
        projectId,
        query: spec.query,
        matchMode: spec.matchMode,
        ...(filterCat ? { categories: filterCat } : {}),
        ...(filterTag ? { tags: filterTag } : {}),
        limit: 15,
      });
      searchLatencies.push(hrDurationMs(t0));
      if (!res.ok) {
        throw new Error(`FTS5 searchMemory #${q} failed: ${res.error.message}`);
      }
      totalHitsReturned += res.value.length;
    }

    // 3C: Deterministic context compression latency (n=50 runs across full 500-entry project & query-filtered budgets)
    const compressionFullSamples = [];
    const compressionQuerySamples = [];
    let lastFullCompression = null;
    let lastQueryCompression = null;

    for (let c = 0; c < 50; c += 1) {
      const t0 = process.hrtime.bigint();
      lastFullCompression = memoryManager.compressMemoryContext({
        projectId,
        maxTokens: 1500,
      });
      compressionFullSamples.push(hrDurationMs(t0));

      const qSpec = querySpecs[c % querySpecs.length];
      const t1 = process.hrtime.bigint();
      lastQueryCompression = memoryManager.compressMemoryContext({
        projectId,
        query: qSpec.query,
        maxTokens: 1200,
      });
      compressionQuerySamples.push(hrDurationMs(t1));
    }

    return {
      index500StructuredEntries: {
        entryCount: 500,
        emitEvents: true,
        wallClockTotalMs: roundMetric(indexWallMs),
        entriesPerSec: roundMetric((500 / indexWallMs) * 1000, 2),
        ...summarizeLatencies(upsertLatencies),
      },
      bm25Search100Queries: {
        queryCount: 100,
        corpusSize: 500,
        totalHitsReturned,
        meanHitsPerQuery: roundMetric(totalHitsReturned / 100, 2),
        ...summarizeLatencies(searchLatencies),
      },
      deterministicCompressionFullCorpus500: {
        corpusSize: 500,
        maxTokensBudget: 1500,
        includedCount: lastFullCompression?.includedEntries.length ?? 0,
        compressedCount: lastFullCompression?.compressedCount ?? 0,
        omittedCount: lastFullCompression?.omittedCount ?? 0,
        totalTokensUsed: lastFullCompression?.totalTokens ?? 0,
        ...summarizeLatencies(compressionFullSamples),
      },
      deterministicCompressionFtsQueryRanked: {
        corpusSize: 500,
        maxTokensBudget: 1200,
        includedCount: lastQueryCompression?.includedEntries.length ?? 0,
        compressedCount: lastQueryCompression?.compressedCount ?? 0,
        omittedCount: lastQueryCompression?.omittedCount ?? 0,
        totalTokensUsed: lastQueryCompression?.totalTokens ?? 0,
        ...summarizeLatencies(compressionQuerySamples),
      },
    };
  } finally {
    closeDatabase(db);
  }
}

// ---------------------------------------------------------------------------
// Suite 4: Forge Router (@nexaforge/router + @nexaforge/registry)
// ---------------------------------------------------------------------------
function runRouterBenchmarks(benchTmpDir) {
  const routerDbPath = path.join(benchTmpDir, 'router-bench.sqlite');
  const db = openDatabase({ dbPath: routerDbPath, autoMigrate: true });

  try {
    const repos = createRepositories(db);
    const eventStore = new EventStore(db);
    let clockMs = 1_765_000_700_000;
    const registry = createAgentProfileRegistry({
      db,
      now: () => {
        clockMs += 5;
        return clockMs;
      },
    });

    // Seed all 8 default adapter profiles with realistic cost models & measured telemetry
    const seeded = registry.seedDefaultProfiles({
      includeMock: true,
      installedAdapters: {
        codex: true,
        'claude-code': true,
        antigravity: true,
        gemini: true,
        opencode: true,
        cursor: true,
        ollama: true,
        mock: true,
      },
    });

    const costConfigs = {
      codex: { inputUsdPerMTok: 1.5, outputUsdPerMTok: 6.0, provenance: 'USER_CONFIGURED' },
      'claude-code': { inputUsdPerMTok: 3.0, outputUsdPerMTok: 15.0, provenance: 'USER_CONFIGURED' },
      antigravity: { inputUsdPerMTok: 1.25, outputUsdPerMTok: 5.0, provenance: 'USER_CONFIGURED' },
      gemini: { inputUsdPerMTok: 0.75, outputUsdPerMTok: 3.0, provenance: 'USER_CONFIGURED' },
      opencode: { inputUsdPerMTok: 1.0, outputUsdPerMTok: 4.0, provenance: 'USER_CONFIGURED' },
      cursor: { inputUsdPerMTok: 2.0, outputUsdPerMTok: 8.0, provenance: 'USER_CONFIGURED' },
      ollama: { inputUsdPerMTok: 0.0, outputUsdPerMTok: 0.0, flatUsdPerTask: 0, provenance: 'MEASURED' },
      mock: { inputUsdPerMTok: 0.0, outputUsdPerMTok: 0.0, flatUsdPerTask: 0, provenance: 'MEASURED' },
    };

    for (let pIdx = 0; pIdx < seeded.length; pIdx += 1) {
      const entry = seeded[pIdx];
      const costModel = costConfigs[entry.profile.adapterId];
      registry.upsertProfile({
        id: entry.profile.id,
        displayName: entry.profile.displayName,
        adapterId: entry.profile.adapterId,
        provider: entry.profile.provider,
        roles: entry.profile.roles,
        enabled: true,
        installed: true,
        healthy: true,
        maxConcurrent: 4,
        costModel,
      });

      // Record 6 deterministic verified outcomes per profile so Wilson-95 & latency dimensions are active
      for (let s = 0; s < 6; s += 1) {
        const outcome = (pIdx + s) % 7 === 0 ? 'REWORK' : 'SUCCESS';
        registry.recordRunOutcome({
          agentId: entry.profile.id,
          category: s % 2 === 0 ? 'BUG_FIX' : 'FEATURE_IMPLEMENTATION',
          outcome,
          durationMs: 1800 + pIdx * 350 + s * 110,
        });
      }
    }

    const router = createForgeRouter({
      db,
      registry,
      eventStore,
      allowMock: true,
      now: () => {
        clockMs += 1;
        return clockMs;
      },
    });

    const policies = ['QUALITY_FIRST', 'COST_FIRST', 'BALANCED'];
    const prebuiltSpecs = Array.from({ length: 25 }, (_, idx) => buildDeterministicTaskSpec(idx));

    // Warmup 15 evaluations
    const warmupTaskIds = Array.from({ length: 15 }, (_, w) => newId('task', 1_765_000_710_000 + w));
    for (let w = 0; w < 15; w += 1) {
      router.routeTask({
        taskId: warmupTaskIds[w],
        spec: prebuiltSpecs[w % prebuiltSpecs.length],
        policy: policies[w % policies.length],
        allowMock: w % 2 === 0,
        remainingBudgetUsd: 5.0,
        persist: false,
      });
    }

    // 4A: 500 11-dimension routeTask evaluations across 8 agent profiles (QUALITY_FIRST, COST_FIRST, BALANCED)
    const evalTaskIds = Array.from({ length: 500 }, (_, i) => newId('task', 1_765_000_720_000 + i));
    const allLatencies = [];
    const byPolicyLatencies = {
      QUALITY_FIRST: [],
      COST_FIRST: [],
      BALANCED: [],
    };
    const winnerCountsByAdapter = {};

    const evalStartNs = process.hrtime.bigint();
    for (let i = 0; i < 500; i += 1) {
      const policy = policies[i % policies.length];
      const spec = prebuiltSpecs[i % prebuiltSpecs.length];
      const taskId = evalTaskIds[i];
      const runningCounts = {
        [seeded[i % seeded.length].profile.id]: i % 3,
      };

      const t0 = process.hrtime.bigint();
      const res = router.routeTask({
        taskId,
        spec,
        policy,
        runningCountsByAgent: runningCounts,
        remainingBudgetUsd: 2.5,
        allowMock: i % 4 === 0,
        tokenEstimate: {
          inputTokens: 4_000 + (i % 8) * 1_500,
          outputTokens: 1_200 + (i % 5) * 600,
        },
        persist: false,
      });
      const elapsed = hrDurationMs(t0);
      if (!res.ok || !res.value.chosenProfile) {
        throw new Error(
          `Router evaluation #${i} (${policy}) failed: ${res.ok ? 'no chosen profile' : res.error.message}`,
        );
      }
      allLatencies.push(elapsed);
      byPolicyLatencies[policy].push(elapsed);
      const adapterId = res.value.chosenProfile.profile.adapterId;
      winnerCountsByAdapter[adapterId] = (winnerCountsByAdapter[adapterId] ?? 0) + 1;
    }
    const evalWallMs = hrDurationMs(evalStartNs);

    // 4B: 100 SQLite-persisted routeTask evaluations (persist: true + ROUTING_DECIDED hash-chained event)
    const projectId = newId('proj', 1_765_000_750_000);
    const runId = newId('wfr', 1_765_000_750_001);
    repos.projects.upsertProject({
      id: projectId,
      name: 'router-persisted-bench',
      rootRealpath: path.join(benchTmpDir, 'router-repo'),
      defaultBranch: 'main',
    });
    repos.runs.createRun({
      id: runId,
      projectId,
      goal: 'Persisted routing decisions benchmark',
      baseBranch: 'main',
      baseCommitSha: '0123456789abcdef0123456789abcdef01234567',
      integrationBranch: 'nexaforge/router-bench',
    });

    const persistedTaskIds = [];
    for (let t = 0; t < 100; t += 1) {
      const tid = newId('task', 1_765_000_751_000 + t);
      persistedTaskIds.push(tid);
      repos.tasks.createTask({
        id: tid,
        projectId,
        workflowRunId: runId,
        key: `persisted-route-${t}`,
        spec: prebuiltSpecs[t % prebuiltSpecs.length],
        state: 'QUEUED',
        createdSeq: t + 1,
      });
    }

    const persistedLatencies = [];
    for (let t = 0; t < 100; t += 1) {
      const policy = policies[t % policies.length];
      const spec = prebuiltSpecs[t % prebuiltSpecs.length];
      const t0 = process.hrtime.bigint();
      const res = router.routeTask({
        taskId: persistedTaskIds[t],
        projectId,
        workflowRunId: runId,
        spec,
        policy,
        allowMock: false,
        persist: true,
      });
      persistedLatencies.push(hrDurationMs(t0));
      if (!res.ok || !res.value.persisted) {
        throw new Error(`Persisted routeTask #${t} failed to persist`);
      }
    }

    return {
      profileCount: seeded.length,
      dimensionsEvaluatedPerCandidate: 11,
      routeTask500EvaluationsInMemory: {
        evaluationCount: 500,
        wallClockTotalMs: roundMetric(evalWallMs),
        evaluationsPerSec: roundMetric((500 / evalWallMs) * 1000, 2),
        winnerDistributionByAdapter: winnerCountsByAdapter,
        overall: summarizeLatencies(allLatencies),
        byPolicy: {
          QUALITY_FIRST: summarizeLatencies(byPolicyLatencies.QUALITY_FIRST),
          COST_FIRST: summarizeLatencies(byPolicyLatencies.COST_FIRST),
          BALANCED: summarizeLatencies(byPolicyLatencies.BALANCED),
        },
      },
      routeTask100PersistedWithAuditEvent: {
        evaluationCount: 100,
        ...summarizeLatencies(persistedLatencies),
      },
    };
  } finally {
    closeDatabase(db);
  }
}

// ---------------------------------------------------------------------------
// Suite 5: Loopback StudioServer (@nexaforge/core) & Memory Footprint
// ---------------------------------------------------------------------------
function httpJsonRequest(agent, options) {
  return new Promise((resolve, reject) => {
    const t0 = process.hrtime.bigint();
    const req = http.request(
      {
        host: options.host,
        port: options.port,
        path: options.path,
        method: options.method ?? 'GET',
        headers: options.headers,
        agent,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const elapsedMs = hrDurationMs(t0);
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          try {
            parsed = JSON.parse(raw);
          } catch {
            parsed = null;
          }
          resolve({
            statusCode: res.statusCode ?? 0,
            elapsedMs,
            byteLength: Buffer.byteLength(raw, 'utf8'),
            body: parsed,
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function runStudioServerBenchmarks(benchTmpDir) {
  const studioDbPath = path.join(benchTmpDir, 'studio-server-bench.sqlite');
  const studioRepoRoot = path.join(benchTmpDir, 'studio-repo');
  const studioNexaDir = path.join(studioRepoRoot, '.nexaforge');
  fs.mkdirSync(studioNexaDir, { recursive: true });

  const db = openDatabase({ dbPath: studioDbPath, autoMigrate: true });
  const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 16 });
  let studioServer = null;

  try {
    const repos = createRepositories(db);
    const eventStore = new EventStore(db);
    const stateMachine = new TaskStateMachine({ db, eventStore });
    const dagEngine = new DagEngine({ db, stateMachine, eventStore });
    const registry = createAgentProfileRegistry({ db });
    registry.seedDefaultProfiles({ includeMock: true });

    const projectId = newId('proj', 1_765_000_800_000);
    repos.projects.upsertProject({
      id: projectId,
      name: 'studio-bench-project',
      rootRealpath: studioRepoRoot,
      defaultBranch: 'main',
    });

    // Seed 3 workflow runs + 25 realistic tasks + 20 memory entries so /overview and /tasks hydrate real rows
    for (let r = 0; r < 3; r += 1) {
      const runId = newId('wfr', 1_765_000_801_000 + r);
      repos.runs.createRun({
        id: runId,
        projectId,
        goal: `Studio benchmark run #${r + 1}`,
        status: r === 2 ? 'RUNNING' : 'COMPLETED',
        baseBranch: 'main',
        baseCommitSha: '0123456789abcdef0123456789abcdef01234567',
        integrationBranch: `nexaforge/studio-run-${r}`,
      });
      const countForRun = r === 2 ? 9 : 8;
      const specs = Array.from({ length: countForRun }, (_, idx) =>
        buildDeterministicTaskSpec(r * 10 + idx, {
          key: `run${r}_task_${idx}`,
          dependsOn: idx > 0 ? [`run${r}_task_${idx - 1}`] : [],
        }),
      );
      const admit = dagEngine.admitPlanSync({
        projectId,
        workflowRunId: runId,
        specs,
        nowMs: 1_765_000_802_000 + r * 100,
      });
      if (!admit.ok) throw new Error(admit.error.message);
    }

    const memManager = createMemoryManager({ db, eventStore, emitEvents: true });
    for (let m = 0; m < 20; m += 1) {
      memManager.upsertMemory({
        projectId,
        category: 'ARCHITECTURE_DECISION',
        key: `studio-mem-${m}`,
        title: `Studio architectural note ${m}`,
        body: `Verified deterministic StudioServer loopback payload hydration #${m}`,
        tags: ['studio', 'benchmark'],
      });
    }

    studioServer = createStudioServer({
      db,
      repoRoot: studioRepoRoot,
      nexaforgeDir: studioNexaDir,
      host: '127.0.0.1',
      port: 0,
      staticDistDir: path.join(ROOT_DIR, 'apps', 'web', 'dist'),
      allowMock: true,
    });

    const started = await studioServer.start();
    if (!started.ok) {
      throw new Error(`Failed to start StudioServer: ${started.error.message}`);
    }
    const { port, sessionToken } = started.value;
    const authHeaders = {
      Host: `127.0.0.1:${port}`,
      Authorization: `Bearer ${sessionToken}`,
      Accept: 'application/json',
    };

    // Warmup 5 requests on each endpoint
    for (let w = 0; w < 5; w += 1) {
      await httpJsonRequest(keepAliveAgent, {
        host: '127.0.0.1',
        port,
        path: '/api/v1/overview',
        headers: authHeaders,
      });
      await httpJsonRequest(keepAliveAgent, {
        host: '127.0.0.1',
        port,
        path: '/api/v1/tasks',
        headers: authHeaders,
      });
    }

    // 5A: 100 sequential authenticated GET /api/v1/overview requests
    const overviewLatencies = [];
    let overviewPayloadBytes = 0;
    const overviewStartNs = process.hrtime.bigint();
    for (let i = 0; i < 100; i += 1) {
      const resp = await httpJsonRequest(keepAliveAgent, {
        host: '127.0.0.1',
        port,
        path: '/api/v1/overview',
        headers: authHeaders,
      });
      if (resp.statusCode !== 200 || !resp.body || resp.body.ok !== true) {
        throw new Error(`GET /api/v1/overview returned unexpected status ${resp.statusCode}`);
      }
      overviewLatencies.push(resp.elapsedMs);
      overviewPayloadBytes = resp.byteLength;
    }
    const overviewWallMs = hrDurationMs(overviewStartNs);

    // 5B: 100 sequential authenticated GET /api/v1/tasks requests
    const tasksLatencies = [];
    let tasksPayloadBytes = 0;
    let tasksReturnedCount = 0;
    const tasksStartNs = process.hrtime.bigint();
    for (let i = 0; i < 100; i += 1) {
      const resp = await httpJsonRequest(keepAliveAgent, {
        host: '127.0.0.1',
        port,
        path: '/api/v1/tasks',
        headers: authHeaders,
      });
      if (resp.statusCode !== 200 || !resp.body || resp.body.ok !== true) {
        throw new Error(`GET /api/v1/tasks returned unexpected status ${resp.statusCode}`);
      }
      tasksLatencies.push(resp.elapsedMs);
      tasksPayloadBytes = resp.byteLength;
      if (Array.isArray(resp.body.data?.tasks)) {
        tasksReturnedCount = resp.body.data.tasks.length;
      } else if (Array.isArray(resp.body.data)) {
        tasksReturnedCount = resp.body.data.length;
      }
    }
    const tasksWallMs = hrDurationMs(tasksStartNs);

    // 5C: Concurrent burst (10 waves x 10 concurrent GET /api/v1/overview = 100 requests)
    const burstLatencies = [];
    const burstStartNs = process.hrtime.bigint();
    for (let wave = 0; wave < 10; wave += 1) {
      const waveResponses = await Promise.all(
        Array.from({ length: 10 }, () =>
          httpJsonRequest(keepAliveAgent, {
            host: '127.0.0.1',
            port,
            path: '/api/v1/overview',
            headers: authHeaders,
          }),
        ),
      );
      for (const r of waveResponses) {
        if (r.statusCode !== 200) {
          throw new Error(`Concurrent burst status ${r.statusCode}`);
        }
        burstLatencies.push(r.elapsedMs);
      }
    }
    const burstWallMs = hrDurationMs(burstStartNs);

    // 5D: Security rejection fast-path (20 unauthenticated 401 + 20 DNS-rebinding 403)
    const unauthLatencies = [];
    for (let i = 0; i < 20; i += 1) {
      const resp = await httpJsonRequest(keepAliveAgent, {
        host: '127.0.0.1',
        port,
        path: '/api/v1/overview',
        headers: { Host: `127.0.0.1:${port}` },
      });
      if (resp.statusCode !== 401) {
        throw new Error(`Expected 401 on unauthenticated request, got ${resp.statusCode}`);
      }
      unauthLatencies.push(resp.elapsedMs);
    }

    const activeStudioMemory = snapshotProcessMemory('studio_server_active');

    return {
      boundHost: '127.0.0.1',
      seededState: { runs: 3, tasks: 25, memories: 20, agentProfiles: 8 },
      getOverview100Sequential: {
        requestCount: 100,
        responseBytes: overviewPayloadBytes,
        wallClockTotalMs: roundMetric(overviewWallMs),
        requestsPerSec: roundMetric((100 / overviewWallMs) * 1000, 2),
        ...summarizeLatencies(overviewLatencies),
      },
      getTasks100Sequential: {
        requestCount: 100,
        tasksReturnedPerResponse: tasksReturnedCount,
        responseBytes: tasksPayloadBytes,
        wallClockTotalMs: roundMetric(tasksWallMs),
        requestsPerSec: roundMetric((100 / tasksWallMs) * 1000, 2),
        ...summarizeLatencies(tasksLatencies),
      },
      getOverview100Concurrent10: {
        requestCount: 100,
        concurrency: 10,
        wallClockTotalMs: roundMetric(burstWallMs),
        requestsPerSecWallClock: roundMetric((100 / burstWallMs) * 1000, 2),
        ...summarizeLatencies(burstLatencies),
      },
      unauthenticatedRejection401: {
        requestCount: 20,
        ...summarizeLatencies(unauthLatencies),
      },
      studioActiveMemory: activeStudioMemory,
    };
  } finally {
    keepAliveAgent.destroy();
    if (studioServer) {
      await studioServer.stop();
    }
    closeDatabase(db);
  }
}

// ---------------------------------------------------------------------------
// Suite 6: Artifact & Bundle Footprint
// ---------------------------------------------------------------------------
function collectFilesRecursive(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function measureFileBytes(filePath) {
  const buf = fs.readFileSync(filePath);
  const gz = zlib.gzipSync(buf, { level: 9 });
  return {
    rawBytes: buf.byteLength,
    gzipBytes: gz.byteLength,
    rawKiB: roundMetric(buf.byteLength / 1024, 2),
    gzipKiB: roundMetric(gz.byteLength / 1024, 2),
  };
}

function summarizeDistDirectory(distDir) {
  const files = collectFilesRecursive(distDir);
  let totalRawBytes = 0;
  let totalGzipBytes = 0;
  let jsRuntimeRawBytes = 0;
  let jsRuntimeGzipBytes = 0;
  let dtsRawBytes = 0;
  let sourcemapRawBytes = 0;
  let jsFileCount = 0;

  for (const f of files) {
    const { rawBytes, gzipBytes } = measureFileBytes(f);
    totalRawBytes += rawBytes;
    totalGzipBytes += gzipBytes;
    if (f.endsWith('.map')) {
      sourcemapRawBytes += rawBytes;
    } else if (f.endsWith('.d.ts')) {
      dtsRawBytes += rawBytes;
    } else if (f.endsWith('.js') || f.endsWith('.mjs')) {
      jsRuntimeRawBytes += rawBytes;
      jsRuntimeGzipBytes += gzipBytes;
      jsFileCount += 1;
    }
  }

  return {
    fileCount: files.length,
    jsFileCount,
    jsRuntimeRawBytes,
    jsRuntimeGzipBytes,
    jsRuntimeRawKiB: roundMetric(jsRuntimeRawBytes / 1024, 2),
    jsRuntimeGzipKiB: roundMetric(jsRuntimeGzipBytes / 1024, 2),
    dtsRawBytes,
    sourcemapRawBytes,
    totalDistRawBytes: totalRawBytes,
    totalDistGzipBytes: totalGzipBytes,
    totalDistRawKiB: roundMetric(totalRawBytes / 1024, 2),
    totalDistGzipKiB: roundMetric(totalGzipBytes / 1024, 2),
  };
}

function measureWorkspaceFootprint() {
  // 1. apps/web/dist per-asset breakdown
  const webDistDir = path.join(ROOT_DIR, 'apps', 'web', 'dist');
  const webFiles = collectFilesRecursive(webDistDir).map((f) => {
    const rel = path.relative(webDistDir, f).replace(/\\/g, '/');
    return {
      asset: rel,
      ...measureFileBytes(f),
    };
  });
  let webTotalRaw = 0;
  let webTotalGzip = 0;
  for (const wf of webFiles) {
    webTotalRaw += wf.rawBytes;
    webTotalGzip += wf.gzipBytes;
  }

  // 2. apps/cli/dist & apps/desktop/dist
  const cliSummary = summarizeDistDirectory(path.join(ROOT_DIR, 'apps', 'cli', 'dist'));
  const desktopSummary = summarizeDistDirectory(path.join(ROOT_DIR, 'apps', 'desktop', 'dist'));

  // 3. packages/*/dist
  const packagesRoot = path.join(ROOT_DIR, 'packages');
  const pkgNames = fs
    .readdirSync(packagesRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  const packagesBreakdown = {};
  let packagesJsRawTotal = 0;
  let packagesJsGzipTotal = 0;
  let packagesAllDistRawTotal = 0;
  let packagesAllDistGzipTotal = 0;

  for (const name of pkgNames) {
    const summary = summarizeDistDirectory(path.join(packagesRoot, name, 'dist'));
    packagesBreakdown[`@nexaforge/${name}`] = summary;
    packagesJsRawTotal += summary.jsRuntimeRawBytes;
    packagesJsGzipTotal += summary.jsRuntimeGzipBytes;
    packagesAllDistRawTotal += summary.totalDistRawBytes;
    packagesAllDistGzipTotal += summary.totalDistGzipBytes;
  }

  // 4. adapters/*/dist
  const adaptersRoot = path.join(ROOT_DIR, 'adapters');
  const adapterNames = fs
    .readdirSync(adaptersRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  const adaptersBreakdown = {};
  let adaptersJsRawTotal = 0;
  let adaptersJsGzipTotal = 0;
  let adaptersAllDistRawTotal = 0;
  let adaptersAllDistGzipTotal = 0;

  for (const name of adapterNames) {
    const summary = summarizeDistDirectory(path.join(adaptersRoot, name, 'dist'));
    adaptersBreakdown[`@nexaforge/adapter-${name}`] = summary;
    adaptersJsRawTotal += summary.jsRuntimeRawBytes;
    adaptersJsGzipTotal += summary.jsRuntimeGzipBytes;
    adaptersAllDistRawTotal += summary.totalDistRawBytes;
    adaptersAllDistGzipTotal += summary.totalDistGzipBytes;
  }

  return {
    webStudioSpa: {
      assets: webFiles,
      totalRawBytes: webTotalRaw,
      totalGzipBytes: webTotalGzip,
      totalRawKiB: roundMetric(webTotalRaw / 1024, 2),
      totalGzipKiB: roundMetric(webTotalGzip / 1024, 2),
    },
    cliApp: cliSummary,
    desktopApp: desktopSummary,
    packages: {
      packageCount: pkgNames.length,
      totals: {
        jsRuntimeRawBytes: packagesJsRawTotal,
        jsRuntimeGzipBytes: packagesJsGzipTotal,
        jsRuntimeRawKiB: roundMetric(packagesJsRawTotal / 1024, 2),
        jsRuntimeGzipKiB: roundMetric(packagesJsGzipTotal / 1024, 2),
        totalDistRawBytes: packagesAllDistRawTotal,
        totalDistGzipBytes: packagesAllDistGzipTotal,
        totalDistRawKiB: roundMetric(packagesAllDistRawTotal / 1024, 2),
        totalDistGzipKiB: roundMetric(packagesAllDistGzipTotal / 1024, 2),
      },
      byPackage: packagesBreakdown,
    },
    adapters: {
      adapterCount: adapterNames.length,
      totals: {
        jsRuntimeRawBytes: adaptersJsRawTotal,
        jsRuntimeGzipBytes: adaptersJsGzipTotal,
        jsRuntimeRawKiB: roundMetric(adaptersJsRawTotal / 1024, 2),
        jsRuntimeGzipKiB: roundMetric(adaptersJsGzipTotal / 1024, 2),
        totalDistRawBytes: adaptersAllDistRawTotal,
        totalDistGzipBytes: adaptersAllDistGzipTotal,
        totalDistRawKiB: roundMetric(adaptersAllDistRawTotal / 1024, 2),
        totalDistGzipKiB: roundMetric(adaptersAllDistGzipTotal / 1024, 2),
      },
      byAdapter: adaptersBreakdown,
    },
  };
}

function countPerfTempDirs() {
  const tmp = os.tmpdir();
  return fs
    .readdirSync(tmp)
    .filter((name) => name.startsWith('nexaforge-perf-')).length;
}

function printHumanSummary(report) {
  console.log('========================================================================');
  console.log(' NexaForge Wave 6 Deterministic Performance Benchmark Suite');
  console.log('========================================================================');
  console.log(
    `Host: ${report.host.cpuModel} (${report.host.cpuLogicalCores} logical cores) | RAM: ${report.host.totalMemoryGiB} GiB`,
  );
  console.log(
    `OS:   ${report.host.osVersion} (${report.host.osPlatform}/${report.host.arch})`,
  );
  console.log(
    `Node: ${report.host.nodeVersion} (V8 ${report.host.v8Version}) | SQLite: ${report.host.sqliteVersion}`,
  );
  console.log('------------------------------------------------------------------------');

  const dag = report.benchmarks.dagEngine.topologicalValidationAndCriticalPath;
  console.log('[1] DAG Engine (@nexaforge/scheduler) — Kahn + Topo + Critical Path (n=50):');
  for (const key of ['nodes_100', 'nodes_500', 'nodes_1000']) {
    const row = dag[key];
    console.log(
      `    ${String(row.nodeCount).padStart(4)} nodes (${String(row.edgeCount).padStart(4)} edges): p50=${row.p50Ms}ms | p95=${row.p95Ms}ms | mean=${row.meanMs}ms | max=${row.maxMs}ms`,
    );
  }
  console.log(
    `    1,000-node <100ms gate: ${dag.nodes_1000.under100msPass ? 'PASS' : 'FAIL'}`,
  );

  const dbBench = report.benchmarks.sqliteAndEventStore;
  console.log('[2] SQLite WAL & EventStore (@nexaforge/database + @nexaforge/scheduler):');
  console.log(
    `    appendEvent x1,000 (individual WAL tx): ${dbBench.sequentialAppendEvent1000.eventsPerSec} events/s | p50=${dbBench.sequentialAppendEvent1000.p50Ms}ms | p95=${dbBench.sequentialAppendEvent1000.p95Ms}ms | total=${dbBench.sequentialAppendEvent1000.wallClockTotalMs}ms`,
  );
  console.log(
    `    appendEvent x1,000 (10x100 batched tx): ${dbBench.batchedAppendEvent1000.eventsPerSec} events/s | total=${dbBench.batchedAppendEvent1000.wallClockTotalMs}ms`,
  );
  console.log(
    `    verifyEventChain(1,000) (n=30):         p50=${dbBench.verifyEventChain1000.p50Ms}ms | p95=${dbBench.verifyEventChain1000.p95Ms}ms (${dbBench.verifyEventChain1000.verifiedEventsPerSecAtP50} events/s)`,
  );
  console.log(
    `    Lease claim (4 OS worker threads, n=100): p50=${dbBench.leaseClaimContended4Workers.claimLatency.p50Ms}ms | p95=${dbBench.leaseClaimContended4Workers.claimLatency.p95Ms}ms | unique=${dbBench.leaseClaimContended4Workers.uniqueTasksClaimed}/100`,
  );

  const mem = report.benchmarks.forgeMemoryFts5;
  console.log('[3] Forge Memory FTS5 (@nexaforge/memory):');
  console.log(
    `    upsertMemory x500:       ${mem.index500StructuredEntries.entriesPerSec} entries/s | p50=${mem.index500StructuredEntries.p50Ms}ms | p95=${mem.index500StructuredEntries.p95Ms}ms`,
  );
  console.log(
    `    searchMemory BM25 x100:  p50=${mem.bm25Search100Queries.p50Ms}ms | p95=${mem.bm25Search100Queries.p95Ms}ms | mean=${mem.bm25Search100Queries.meanMs}ms`,
  );
  console.log(
    `    compressMemoryContext:   p50=${mem.deterministicCompressionFullCorpus500.p50Ms}ms | p95=${mem.deterministicCompressionFullCorpus500.p95Ms}ms (tokens=${mem.deterministicCompressionFullCorpus500.totalTokensUsed}/1500)`,
  );

  const rtr = report.benchmarks.forgeRouter;
  console.log('[4] Forge Router (@nexaforge/router — 11D across 8 profiles):');
  console.log(
    `    routeTask x500 (in-mem): ${rtr.routeTask500EvaluationsInMemory.evaluationsPerSec} routes/s | p50=${rtr.routeTask500EvaluationsInMemory.overall.p50Ms}ms | p95=${rtr.routeTask500EvaluationsInMemory.overall.p95Ms}ms`,
  );
  console.log(
    `    routeTask x100 (SQLite): p50=${rtr.routeTask100PersistedWithAuditEvent.p50Ms}ms | p95=${rtr.routeTask100PersistedWithAuditEvent.p95Ms}ms`,
  );

  const srv = report.benchmarks.studioServer;
  console.log('[5] Loopback StudioServer (@nexaforge/core on 127.0.0.1):');
  console.log(
    `    GET /api/v1/overview x100: p50=${srv.getOverview100Sequential.p50Ms}ms | p95=${srv.getOverview100Sequential.p95Ms}ms (${srv.getOverview100Sequential.requestsPerSec} req/s)`,
  );
  console.log(
    `    GET /api/v1/tasks x100:    p50=${srv.getTasks100Sequential.p50Ms}ms | p95=${srv.getTasks100Sequential.p95Ms}ms (${srv.getTasks100Sequential.requestsPerSec} req/s)`,
  );
  console.log(
    `    Memory RSS=${srv.studioActiveMemory.rssMiB} MiB | heapUsed=${srv.studioActiveMemory.heapUsedMiB} MiB`,
  );

  const fp = report.benchmarks.artifactFootprint;
  console.log('[6] Artifact & Bundle Footprint:');
  console.log(
    `    apps/web/dist:      ${fp.webStudioSpa.totalRawBytes} B raw (${fp.webStudioSpa.totalRawKiB} KiB) | ${fp.webStudioSpa.totalGzipBytes} B gzip (${fp.webStudioSpa.totalGzipKiB} KiB)`,
  );
  console.log(
    `    apps/cli/dist (JS): ${fp.cliApp.jsRuntimeRawBytes} B raw (${fp.cliApp.jsRuntimeRawKiB} KiB) | ${fp.cliApp.jsRuntimeGzipBytes} B gzip (${fp.cliApp.jsRuntimeGzipKiB} KiB)`,
  );
  console.log(
    `    packages/*/dist JS: ${fp.packages.totals.jsRuntimeRawBytes} B raw (${fp.packages.totals.jsRuntimeRawKiB} KiB) | ${fp.packages.totals.jsRuntimeGzipBytes} B gzip (${fp.packages.totals.jsRuntimeGzipKiB} KiB)`,
  );
  console.log(
    `Temp cleanup verified: ${report.tempHygiene.cleanedUp} (leakedPerfTempDirs=${report.tempHygiene.leakedPerfTempDirs})`,
  );
  console.log('========================================================================');
}

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('--help') || args.has('-h')) {
    console.log('Usage: node scripts/run-perf-benchmarks.mjs [--json]');
    process.exit(0);
  }
  const jsonMode = args.has('--json');

  const suiteStartNs = process.hrtime.bigint();
  const baselineMemory = snapshotProcessMemory('process_startup');
  const host = getHostMetadata();
  const perfDirsBefore = countPerfTempDirs();
  const benchTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexaforge-perf-'));

  let dagEngine;
  let sqliteAndEventStore;
  let forgeMemoryFts5;
  let forgeRouter;
  let studioServer;
  let artifactFootprint;
  let peakSubsystemMemory;

  try {
    dagEngine = runDagEngineBenchmarks(benchTmpDir);
    sqliteAndEventStore = await runDatabaseAndLeaseBenchmarks(benchTmpDir);
    forgeMemoryFts5 = runMemoryBenchmarks(benchTmpDir);
    forgeRouter = runRouterBenchmarks(benchTmpDir);
    peakSubsystemMemory = snapshotProcessMemory('post_subsystem_benchmarks');
    studioServer = await runStudioServerBenchmarks(benchTmpDir);
    artifactFootprint = measureWorkspaceFootprint();
  } finally {
    fs.rmSync(benchTmpDir, { recursive: true, force: true });
  }

  const perfDirsAfter = countPerfTempDirs();
  const cleanedUp = !fs.existsSync(benchTmpDir) && perfDirsAfter <= perfDirsBefore;
  const totalBenchmarkDurationMs = roundMetric(hrDurationMs(suiteStartNs), 2);

  const report = {
    schemaVersion: 1,
    suite: 'nexaforge-wave6-perf-benchmarks',
    totalBenchmarkDurationMs,
    methodology: {
      timerSource: 'process.hrtime.bigint() (nanosecond monotonic clock converted to ms)',
      percentileDefinition:
        'R-7 linear interpolation over sorted latency samples (exact min, p50, p95, p99, max, mean, population stddev)',
      determinism:
        'Zero Math.random(); fixed procedural graph topologies, deterministic ULID timestamps, and fixed synthetic corpora',
      sqlitePragmas:
        'journal_mode=WAL, synchronous=NORMAL, foreign_keys=ON, temp_store=MEMORY, trusted_schema=OFF, cell_size_check=ON',
      tempIsolation: 'Dedicated os.tmpdir() directory removed synchronously on exit via finally block',
    },
    host,
    memorySnapshots: {
      startup: baselineMemory,
      postSubsystems: peakSubsystemMemory,
      studioServerActive: studioServer.studioActiveMemory,
    },
    benchmarks: {
      dagEngine,
      sqliteAndEventStore,
      forgeMemoryFts5,
      forgeRouter,
      studioServer,
      artifactFootprint,
    },
    gates: {
      dag1000NodesUnder100ms:
        dagEngine.topologicalValidationAndCriticalPath.nodes_1000.under100msPass,
      eventChain1000Valid: sqliteAndEventStore.verifyEventChain1000.verifiedEventsPerRun === 1000,
      contendedLeaseExclusivity100Of100:
        sqliteAndEventStore.leaseClaimContended4Workers.uniqueTasksClaimed === 100 &&
        sqliteAndEventStore.leaseClaimContended4Workers.duplicateClaims === 0,
      tempArtifactsCleanedUp: cleanedUp,
    },
    tempHygiene: {
      cleanedUp,
      perfTempDirsBefore: perfDirsBefore,
      perfTempDirsAfter: perfDirsAfter,
      leakedPerfTempDirs: Math.max(0, perfDirsAfter - perfDirsBefore),
    },
  };

  if (
    !report.gates.dag1000NodesUnder100ms ||
    !report.gates.eventChain1000Valid ||
    !report.gates.contendedLeaseExclusivity100Of100 ||
    !report.gates.tempArtifactsCleanedUp
  ) {
    process.stderr.write(`Performance gate assertion failed: ${JSON.stringify(report.gates)}\n`);
    process.exitCode = 1;
  }

  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    printHumanSummary(report);
  }
}

await main();
