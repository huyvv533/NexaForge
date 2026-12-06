// SPDX-License-Identifier: Apache-2.0
export { canonicalJsonStringify, sha256Hex } from './canonical.js';
export {
  closeDatabase,
  openDatabase,
  withImmediateTransaction,
  type IntegrityCheckResult,
  type NexaDatabase,
  type OpenDatabaseOptions,
} from './connection.js';
export {
  BUILTIN_MIGRATIONS,
  INITIAL_MIGRATION_SQL,
  runMigrations,
  type MigrationDefinition,
  type MigrationRecord,
} from './migrations.js';
export {
  EventStore,
  GENESIS_PREV_HASH,
  type AppendEventInput,
  type EventChainVerificationResult,
  type ListEventsFilter,
} from './event-store.js';
export {
  AgentProfileRepository,
  AttemptRepository,
  CheckpointRepository,
  DagEdgeRepository,
  LeaseRepository,
  OwnershipLockRepository,
  ProjectRepository,
  TaskRepository,
  WorkflowRunRepository,
  WorktreeRepository,
  createRepositories,
  type AgentProfileRowInput,
  type CreateTaskRowInput,
  type DatabaseRepositories,
  type PersistedTaskRow,
  type ProjectRecord,
  type WorkflowRunRecord,
  type WorkflowRunStatus,
} from './repositories.js';
