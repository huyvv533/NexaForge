/**
 * Apache-2.0 — Shared workspace, SQLite WAL, 8-Adapter Registry & Orchestrator context for @nexaforge/cli
 */
import fs from 'node:fs';
import path from 'node:path';
import { createAntigravityAdapter } from '@nexaforge/adapter-antigravity';
import { createClaudeCodeAdapter } from '@nexaforge/adapter-claude-code';
import { createCodexAdapter } from '@nexaforge/adapter-codex';
import { createCursorAdapter } from '@nexaforge/adapter-cursor';
import { createGeminiAdapter } from '@nexaforge/adapter-gemini';
import { createMockAdapter } from '@nexaforge/adapter-mock';
import { createOllamaAdapter } from '@nexaforge/adapter-ollama';
import { createOpenCodeAdapter } from '@nexaforge/adapter-opencode';
import {
  CLI_EXIT_CODES,
  createNexaError,
  err,
  newId,
  nowIso,
  ok,
  type CliExitCode,
  type ErrorCode,
  type NexaError,
  type Result,
} from '@nexaforge/contracts';
import { createOrchestrator, type ForgeOrchestrator } from '@nexaforge/core';
import {
  closeDatabase,
  createRepositories,
  EventStore,
  openDatabase,
  type DatabaseRepositories,
  type NexaDatabase,
  type ProjectRecord,
} from '@nexaforge/database';
import { createAgentProfileRegistry, type AgentProfileRegistry } from '@nexaforge/registry';
import { createForgeRouter, type ForgeRouter } from '@nexaforge/router';
import { AdapterRegistry, isMockExecutionPermitted } from '@nexaforge/sdk';
import { detectWorkspace, type WorkspaceInfo } from '@nexaforge/workspace';
import type { CliIo } from './format.js';

export function mapErrorCodeToCliExit(code: ErrorCode): CliExitCode {
  switch (code) {
    case 'E_VALIDATION':
    case 'E_DAG_CYCLE':
    case 'E_DAG_INVALID':
      return CLI_EXIT_CODES.USAGE;
    case 'E_PERMISSION_DENIED':
    case 'E_APPROVAL_REQUIRED':
    case 'E_CHECKSUM_MISMATCH':
    case 'E_SECRET_DETECTED':
    case 'E_PATH_ESCAPE':
    case 'E_SCOPE_VIOLATION':
    case 'E_AUTH_REQUIRED':
    case 'E_ORIGIN_REJECTED':
      return CLI_EXIT_CODES.POLICY_DENIED;
    case 'E_MERGE_CONFLICT':
    case 'E_BUDGET_EXCEEDED':
    case 'E_WORKSPACE_DIRTY':
    case 'E_DEADLOCK':
    case 'E_LEASE_CONFLICT':
      return CLI_EXIT_CODES.CONFLICT_BLOCKED;
    case 'E_CANCELLED':
      return CLI_EXIT_CODES.INTERRUPTED;
    default:
      return CLI_EXIT_CODES.FAILURE;
  }
}

export function buildAllAdaptersRegistry(
  io: CliIo,
  opts?: { readonly allowMock?: boolean },
): AdapterRegistry {
  const allowMock =
    opts?.allowMock === true || isMockExecutionPermitted({ env: io.env });
  const registry = new AdapterRegistry();
  registry.register(createCodexAdapter({ env: io.env }));
  registry.register(createAntigravityAdapter({ env: io.env }));
  registry.register(createClaudeCodeAdapter({ env: io.env }));
  registry.register(createGeminiAdapter({ env: io.env }));
  registry.register(createOpenCodeAdapter({ env: io.env }));
  registry.register(createCursorAdapter({ env: io.env }));
  registry.register(createOllamaAdapter());
  registry.register(
    createMockAdapter({
      allowMock,
      env: io.env,
    }),
  );
  return registry;
}

export interface OpenCliContextOptions {
  readonly dir?: string;
  readonly allowMock?: boolean;
  /**
   * When true, auto-creates `.nexaforge/state/nexaforge.db` and upserts the project row if missing
   * (used by `plan`, `run`, `workflows`, `skills`, `benchmark`, `memory`, `dashboard`).
   * When false, requires `nexaforge init` to have been run first (else returns CONFIG_ENV exit 3).
   */
  readonly autoInitializeDb?: boolean;
}

export interface CliProjectContext {
  readonly workspace: WorkspaceInfo;
  readonly rootRealpath: string;
  readonly nexaforgeDir: string;
  readonly dbPath: string;
  readonly db: NexaDatabase;
  readonly repos: DatabaseRepositories;
  readonly eventStore: EventStore;
  readonly project: ProjectRecord;
  readonly allowMock: boolean;
  readonly adapterRegistry: AdapterRegistry;
  readonly profileRegistry: AgentProfileRegistry;
  readonly router: ForgeRouter;
  createOrchestratorInstance(extra?: {
    readonly maxConcurrentTasks?: number;
  }): ForgeOrchestrator;
  close(): void;
}

export async function openCliProjectContext(
  io: CliIo,
  opts: OpenCliContextOptions = {},
): Promise<Result<CliProjectContext, { readonly exitCode: CliExitCode; readonly error: NexaError }>> {
  const targetDir = opts.dir ? path.resolve(io.cwd, opts.dir) : io.cwd;
  const detected = await detectWorkspace(targetDir, { isolationTier: 'T1_RESTRICTED_ENV' });
  if (!detected.ok) {
    return err({ exitCode: CLI_EXIT_CODES.CONFIG_ENV, error: detected.error });
  }

  const ws = detected.value;
  const rootRealpath = ws.rootRealpath;
  const nexaforgeDir = path.join(rootRealpath, '.nexaforge');
  const stateDir = path.join(nexaforgeDir, 'state');
  const dbPath = path.join(stateDir, 'nexaforge.db');

  if (!fs.existsSync(dbPath) && opts.autoInitializeDb !== true) {
    return err({
      exitCode: CLI_EXIT_CODES.CONFIG_ENV,
      error: createNexaError(
        'E_NOT_FOUND',
        `No NexaForge state database found at '${dbPath}'. Run 'nexaforge init' first.`,
        { retriable: false, details: { dbPath, rootRealpath } },
      ),
    });
  }

  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(nexaforgeDir, 'runtime'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(nexaforgeDir, 'worktrees'), { recursive: true, mode: 0o700 });

  const db = openDatabase({ dbPath, autoMigrate: true });
  try {
    const repos = createRepositories(db);
    const eventStore = new EventStore(db);

    let project = repos.projects.getProjectByRoot(rootRealpath) ?? undefined;
    if (!project) {
      project = repos.projects.upsertProject({
        id: newId('proj'),
        name: path.basename(rootRealpath) || 'nexaforge-project',
        rootRealpath,
        defaultBranch: ws.currentBranch ?? 'main',
        isolationTier: 'T1_RESTRICTED_ENV',
        nowIso: nowIso(),
      });
    }

    const allowMock =
      opts.allowMock === true || isMockExecutionPermitted({ env: io.env });
    const adapterRegistry = buildAllAdaptersRegistry(io, { allowMock });
    const profileRegistry = createAgentProfileRegistry({ db });

    // Ensure profiles exist in SQLite so routing, inspection, and benchmarks always have canonical profiles
    if (profileRegistry.listProfiles({ includeMock: true }).length === 0) {
      profileRegistry.seedDefaultProfiles({ includeMock: true });
    }
    if (allowMock) {
      const mockEntry = profileRegistry
        .listProfiles({ adapterId: 'mock', includeMock: true })[0];
      if (mockEntry) {
        profileRegistry.upsertProfile({
          ...mockEntry.profile,
          enabled: true,
          settings: { ...mockEntry.profile.settings, allowMock: true },
        });
      }
    }

    const router = createForgeRouter({
      db,
      registry: profileRegistry,
      eventStore,
      allowMock,
    });

    const projectRecord = project;

    return ok({
      workspace: ws,
      rootRealpath,
      nexaforgeDir,
      dbPath,
      db,
      repos,
      eventStore,
      project: projectRecord,
      allowMock,
      adapterRegistry,
      profileRegistry,
      router,
      createOrchestratorInstance(extra) {
        return createOrchestrator({
          db,
          repoRoot: rootRealpath,
          adapterRegistry,
          profileRegistry,
          router,
          allowMock,
          isolationTier: projectRecord.isolationTier,
          retryBackoffOverrideMs: 50,
          pollIntervalMs: 25,
          ...(extra?.maxConcurrentTasks !== undefined
            ? { concurrencyCaps: { maxConcurrentTasks: extra.maxConcurrentTasks } }
            : {}),
        });
      },
      close() {
        closeDatabase(db);
      },
    });
  } catch (cause) {
    closeDatabase(db);
    return err({
      exitCode: CLI_EXIT_CODES.CONFIG_ENV,
      error: createNexaError(
        'E_INTERNAL',
        `Failed to open project database: ${cause instanceof Error ? cause.message : String(cause)}`,
      ),
    });
  }
}
