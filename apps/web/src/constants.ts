// SPDX-License-Identifier: Apache-2.0
import type {
  AdapterId,
  BenchmarkCategory,
  CapabilityName,
  EventType,
  ForgeViewKey,
  GateId,
  MemoryCategory,
  Provenance,
  RoutingPolicyName,
  TaskState,
  VerificationLevel,
  ViewNavDefinition,
} from './types.js';

export const STUDIO_VIEWS: readonly ViewNavDefinition[] = [
  {
    key: 'overview',
    label: 'Overview',
    shortLabel: 'Overview',
    group: 'Control Plane',
    description: 'Real-time mission telemetry, 13-state task matrix, verification ladder, and quick-run launcher.',
    shortcutHint: 'G O',
  },
  {
    key: 'projects',
    label: 'Projects',
    shortLabel: 'Projects',
    group: 'Control Plane',
    description: 'Registered repositories, Git branch/HEAD state, working-tree cleanliness, and .nexaforge state root.',
    shortcutHint: 'G P',
  },
  {
    key: 'agents',
    label: 'Agent Fleet',
    shortLabel: 'Agents',
    group: 'Control Plane',
    description: 'All 8 CLI/local adapters, live discovery & health probes, capabilities matrix, and dispatch toggles.',
    shortcutHint: 'G A',
  },
  {
    key: 'workflows',
    label: 'Workflow Builder',
    shortLabel: 'Workflows',
    group: 'Control Plane',
    description: 'Inspect all 10 canonical multi-agent DAG workflows, parallel stages, parameters, and launch runs.',
    shortcutHint: 'G W',
  },
  {
    key: 'tasks',
    label: 'Task Board',
    shortLabel: 'Tasks',
    group: 'Execution & Quality',
    description: 'Filterable 13-state task lifecycle board with evidence inspection and Approve / Rework / Deny / Cancel / Requeue controls.',
    shortcutHint: 'G T',
  },
  {
    key: 'swarm',
    label: 'Swarm Monitor',
    shortLabel: 'Swarm',
    group: 'Execution & Quality',
    description: 'Live active/waiting leases, topological DAG canvas, router score rationale, SSE feed, and approval alerts.',
    shortcutHint: 'G S',
  },
  {
    key: 'verification',
    label: 'Verification Center',
    shortLabel: 'Verification',
    group: 'Execution & Quality',
    description: '8-gate deterministic verification pipeline (G1–G8), 5 distinct VerificationLevels, scope & security scan results.',
    shortcutHint: 'G V',
  },
  {
    key: 'benchmarks',
    label: 'Agent Benchmark',
    shortLabel: 'Benchmarks',
    group: 'Execution & Quality',
    description: '13-category scorecard & Wilson lower-95% leaderboard with strict MEASURED / UNRATED / opt-in DEMO provenance.',
    shortcutHint: 'G B',
  },
  {
    key: 'workspaces',
    label: 'Git Workspaces',
    shortLabel: 'Workspaces',
    group: 'Governance & State',
    description: 'Isolated task worktrees, integration branches, active write/read ownership_locks, and T0/T1 boundary posture.',
  },
  {
    key: 'memory',
    label: 'Memory Explorer',
    shortLabel: 'Memory',
    group: 'Governance & State',
    description: 'SQLite FTS5 BM25 search, versioned project memory CRUD, and secret-scrubbed HandoffPackage inspector.',
  },
  {
    key: 'skills',
    label: 'Skills Registry',
    shortLabel: 'Skills',
    group: 'Governance & State',
    description: 'Installed skill bundles, SHA-256 manifest & file checksum verification, permissions, and execution controls.',
  },
  {
    key: 'budget',
    label: 'Budget Analytics',
    shortLabel: 'Budget',
    group: 'Governance & State',
    description: '4-tier cost provenance ledger (MEASURED, ESTIMATED, USER_CONFIGURED, UNKNOWN), hard-cap bars, and policy editor.',
  },
  {
    key: 'logs',
    label: 'Execution Logs',
    shortLabel: 'Logs',
    group: 'Governance & State',
    description: 'Live SSE event stream and append-only SHA-256 hash-chained SQLite audit log inspector.',
  },
  {
    key: 'settings',
    label: 'Settings',
    shortLabel: 'Settings',
    group: 'Governance & State',
    description: 'Live Doctor diagnostics, 127.0.0.1 loopback security status, zero-telemetry guarantee, and theme/routing preferences.',
  },
] as const;

export const VIEW_BY_KEY: Readonly<Record<ForgeViewKey, ViewNavDefinition>> = Object.fromEntries(
  STUDIO_VIEWS.map((v) => [v.key, v]),
) as unknown as Readonly<Record<ForgeViewKey, ViewNavDefinition>>;

export const ALL_TASK_STATES: readonly TaskState[] = [
  'CREATED',
  'PLANNED',
  'QUEUED',
  'ASSIGNED',
  'RUNNING',
  'REVIEWING',
  'VERIFYING',
  'AWAITING_APPROVAL',
  'RETRYING',
  'BLOCKED',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
] as const;

export const ALL_ADAPTER_IDS: readonly AdapterId[] = [
  'codex',
  'antigravity',
  'claude-code',
  'gemini',
  'opencode',
  'cursor',
  'ollama',
  'mock',
] as const;

export const ALL_CAPABILITY_NAMES: readonly CapabilityName[] = [
  'nonInteractiveExecution',
  'streamingOutput',
  'structuredEvents',
  'cancellation',
  'sessionResume',
  'modelSelection',
  'workingDirectory',
  'nativeSandbox',
  'nativeWorktree',
  'toolPermissionControl',
  'structuredFinalOutput',
  'usageReporting',
  'costReporting',
  'artifactCollection',
  'healthCheck',
  'quotaReporting',
] as const;

export const VERIFICATION_LADDER: readonly {
  readonly level: VerificationLevel;
  readonly ordinal: number;
  readonly shortLabel: string;
  readonly description: string;
}[] = [
  {
    level: 'AGENT_REPORTED_SUCCESS',
    ordinal: 0,
    shortLabel: 'L0 · Agent Claimed',
    description: 'Untrusted agent self-report only; never sufficient to complete a task.',
  },
  {
    level: 'PROCESS_EXITED_OK',
    ordinal: 1,
    shortLabel: 'L1 · Process Exited 0',
    description: 'Subprocess exited cleanly (G1) and respected write scope (G2), before test proof.',
  },
  {
    level: 'TESTS_PASSED',
    ordinal: 2,
    shortLabel: 'L2 · Tests Passed',
    description: 'Deterministic verification & regression commands passed (G3–G5, G7) without tamper.',
  },
  {
    level: 'INDEPENDENTLY_VERIFIED',
    ordinal: 3,
    shortLabel: 'L3 · Independently Verified',
    description: 'All 8 gates passed including cross-provider/model independent review (G6).',
  },
  {
    level: 'HUMAN_APPROVED',
    ordinal: 4,
    shortLabel: 'L4 · Human Approved',
    description: 'Explicit human operator sign-off recorded on top of independent verification.',
  },
] as const;

export const GATE_METADATA: readonly {
  readonly id: GateId;
  readonly code: string;
  readonly label: string;
  readonly description: string;
}[] = [
  {
    id: 'G1_EXECUTION_PROOF',
    code: 'G1',
    label: 'Execution Proof',
    description: 'Validates real subprocess execution, exit status, and artifact SHA-256 integrity.',
  },
  {
    id: 'G2_FILE_SCOPE',
    code: 'G2',
    label: 'File Scope Containment',
    description: 'Verifies git diff modified paths stay strictly inside declared ownership.write globs.',
  },
  {
    id: 'G3_TEST_EXECUTION',
    code: 'G3',
    label: 'Test Execution & Anti-Tamper',
    description: 'Executes pinned verification commands and rejects skipped/weakened test tampering.',
  },
  {
    id: 'G4_REGRESSION',
    code: 'G4',
    label: 'Regression Suite',
    description: 'Runs broader suite checks ensuring zero collateral regressions on upstream modules.',
  },
  {
    id: 'G5_SECURITY_SCAN',
    code: 'G5',
    label: 'Security & Secret Scan',
    description: 'Scans diffs for leaked credentials, shell-injection patterns, and path traversal.',
  },
  {
    id: 'G6_INDEPENDENT_REVIEW',
    code: 'G6',
    label: 'Independent Agent Review',
    description: 'Cross-agent/provider code review checking diff quality and acceptance criteria.',
  },
  {
    id: 'G7_ACCEPTANCE_CRITERIA',
    code: 'G7',
    label: 'Acceptance Criteria',
    description: 'Evaluates deterministic FILE_EXISTS, FILE_CONTAINS, COMMAND, and ARTIFACT_SCHEMA rules.',
  },
  {
    id: 'G8_FINAL_DECISION',
    code: 'G8',
    label: 'Final Gate Decision',
    description: 'Synthesizes G1–G7 outcomes into ACCEPT, REWORK, or REJECT and computes VerificationLevel.',
  },
] as const;

export const ALL_BENCHMARK_CATEGORIES: readonly BenchmarkCategory[] = [
  'BUG_FIX',
  'FEATURE_IMPLEMENTATION',
  'REFACTORING',
  'TEST_GENERATION',
  'CODE_REVIEW',
  'DOCUMENTATION',
  'CODE_ANALYSIS',
  'SECURITY_AUDIT',
  'DEPENDENCY_UPGRADE',
  'UI_FRONTEND',
  'DEVOPS_CI',
  'DATA_MIGRATION',
  'PERFORMANCE_OPTIMIZATION',
] as const;

export const ALL_MEMORY_CATEGORIES: readonly MemoryCategory[] = [
  'ARCHITECTURE_DECISION',
  'CODEBASE_FACT',
  'BUG_ROOT_CAUSE',
  'VERIFICATION_LESSON',
  'WORKFLOW_NOTE',
  'USER_PREFERENCE',
] as const;

export const COST_PROVENANCE_TIERS: readonly {
  readonly tier: Provenance;
  readonly label: string;
  readonly description: string;
}[] = [
  {
    tier: 'MEASURED',
    label: 'Measured (Adapter Reported)',
    description: 'Exact token/USD usage reported directly by the underlying provider CLI.',
  },
  {
    tier: 'ESTIMATED',
    label: 'Estimated (Token/Char Model)',
    description: 'Approximated from prompt/output character counts and profile rate cards.',
  },
  {
    tier: 'USER_CONFIGURED',
    label: 'User Configured (Flat Rate)',
    description: 'Operator-configured flat USD per task; tracked separately from measured spend.',
  },
  {
    tier: 'UNKNOWN',
    label: 'Unknown Cost',
    description: 'Adapter did not report usage and no rate card was configured; counted honestly.',
  },
] as const;

export const ROUTING_POLICY_OPTIONS: readonly RoutingPolicyName[] = [
  'BALANCED',
  'QUALITY_FIRST',
  'COST_FIRST',
] as const;

export const ALL_EVENT_TYPES: readonly EventType[] = [
  'RUN_CREATED',
  'GOAL_ANALYZED',
  'PLAN_ADMITTED',
  'PLAN_REJECTED',
  'RUN_COMPLETED',
  'RUN_FAILED',
  'RUN_CANCELLED',
  'TASK_CREATED',
  'TASK_TRANSITIONED',
  'CANCEL_REQUESTED',
  'TASK_CANCELLED',
  'RETRY_SCHEDULED',
  'PRIORITY_AGED',
  'DEADLOCK_DETECTED',
  'LEASE_ACQUIRED',
  'LEASE_RELEASED',
  'LEASE_EXPIRED',
  'LEASE_RECLAIMED',
  'RECOVERY_STARTED',
  'RECOVERED_ORPHAN',
  'RECOVERY_COMPLETED',
  'ROUTING_DECIDED',
  'ROUTER_FALLBACK',
  'SESSION_STARTED',
  'AGENT_EXITED',
  'AGENT_CRASHED',
  'TIMEOUT_FIRED',
  'PROCESS_TREE_KILLED',
  'ARTIFACT_COLLECTED',
  'USAGE_RECORDED',
  'REVIEW_SUBMITTED',
  'GATE_STARTED',
  'GATE_PASSED',
  'GATE_FAILED',
  'GATE_ERROR',
  'GATE_NOT_APPLICABLE',
  'VERIFICATION_DECIDED',
  'SCOPE_VIOLATION',
  'PATH_ESCAPE_BLOCKED',
  'PERMISSION_DENIED',
  'APPROVAL_REQUESTED',
  'APPROVAL_DECIDED',
  'SECRET_REDACTED',
  'WORKTREE_CREATED',
  'WORKTREE_CHECKPOINTED',
  'WORKTREE_ROLLED_BACK',
  'WORKTREE_DISCARDED',
  'MERGE_CONFLICT_DETECTED',
  'CHANGES_LANDED',
  'BUDGET_THRESHOLD_REACHED',
  'BUDGET_PAUSED',
  'MEMORY_WRITTEN',
  'MEMORY_DELETED',
  'HANDOFF_CREATED',
  'SKILL_INSTALLED',
  'SKILL_REJECTED',
  'CHECKPOINT_WRITTEN',
] as const;
