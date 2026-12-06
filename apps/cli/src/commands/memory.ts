/**
 * Apache-2.0 — `nexaforge memory [search|list|add|delete|handoffs|export|import] ... [--dir <path>] [--json]`
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  CLI_EXIT_CODES,
  createNexaError,
  nowIso,
  ProjectId,
  type Actor,
  type CliExitCode,
} from '@nexaforge/contracts';
import {
  createHandoffManager,
  createMemoryManager,
  type AnyMemoryCategory,
} from '@nexaforge/memory';
import { mapErrorCodeToCliExit, openCliProjectContext } from '../context.js';
import { renderAsciiTable, writeCliError, writeJsonStdout, type CliIo } from '../format.js';

const CLI_HUMAN_ACTOR: Extract<Actor, { kind: 'HUMAN' }> = {
  kind: 'HUMAN',
  userLabel: 'cli-operator',
  channel: 'cli',
};

export interface RunMemoryCommandOptions {
  readonly dir?: string;
  readonly subcommand: string;
  readonly target?: string;
  readonly key?: string;
  readonly title?: string;
  readonly body?: string;
  readonly category?: string;
  readonly tags?: string;
  readonly outPath?: string;
  readonly taskId?: string;
  readonly runId?: string;
  readonly hard: boolean;
  readonly rejectSecrets: boolean;
  readonly limit: number;
  readonly json: boolean;
}

export async function runMemoryCommand(
  opts: RunMemoryCommandOptions,
  io: CliIo,
): Promise<CliExitCode> {
  const ctxRes = await openCliProjectContext(io, {
    ...(opts.dir !== undefined ? { dir: opts.dir } : {}),
    autoInitializeDb: true,
  });
  if (!ctxRes.ok) {
    writeCliError(io, ctxRes.error.error, { json: opts.json });
    return ctxRes.error.exitCode;
  }

  const ctx = ctxRes.value;
  try {
    const memoryManager = createMemoryManager({
      db: ctx.db,
      eventStore: ctx.eventStore,
      secretPolicy: opts.rejectSecrets ? 'REJECT' : 'REDACT',
    });
    const handoffManager = createHandoffManager({
      db: ctx.db,
      memoryManager,
      eventStore: ctx.eventStore,
    });

    if (opts.subcommand === 'list') {
      const entries = memoryManager.queryMemory({
        projectId: ctx.project.id,
        limit: opts.limit,
      });
      if (opts.json) {
        writeJsonStdout(io, {
          count: entries.length,
          entries,
          queriedAt: nowIso(),
        });
      } else if (entries.length === 0) {
        io.stdout('No memory entries stored for this project.\n');
      } else {
        io.stdout(
          renderAsciiTable(
            ['MEMORY ID', 'CATEGORY', 'KEY', 'VER', 'TITLE'],
            entries.map((e) => [
              e.id,
              e.category,
              e.key,
              `v${String(e.version)}`,
              e.title,
            ]),
          ),
        );
      }
      return CLI_EXIT_CODES.OK;
    }

    if (opts.subcommand === 'search') {
      if (!opts.target || opts.target.trim().length === 0) {
        writeCliError(
          io,
          createNexaError('E_VALIDATION', `Provide '<query>' for 'nexaforge memory search'`),
          { json: opts.json },
        );
        return CLI_EXIT_CODES.USAGE;
      }
      const searched = memoryManager.searchMemory({
        projectId: ctx.project.id,
        query: opts.target,
        limit: opts.limit,
      });
      if (!searched.ok) {
        writeCliError(io, searched.error, { json: opts.json });
        return mapErrorCodeToCliExit(searched.error.code);
      }
      if (opts.json) {
        writeJsonStdout(io, {
          query: opts.target,
          count: searched.value.length,
          hits: searched.value,
          queriedAt: nowIso(),
        });
      } else if (searched.value.length === 0) {
        io.stdout(`No FTS5 matches for '${opts.target}'.\n`);
      } else {
        io.stdout(
          renderAsciiTable(
            ['MEMORY ID', 'CATEGORY', 'SCORE', 'TITLE', 'SNIPPET'],
            searched.value.map((h) => [
              h.entry.id,
              h.entry.category,
              h.score.toFixed(3),
              h.entry.title,
              h.snippet.slice(0, 60),
            ]),
          ),
        );
      }
      return CLI_EXIT_CODES.OK;
    }

    if (opts.subcommand === 'add') {
      if (!opts.key || !opts.title || !opts.body) {
        writeCliError(
          io,
          createNexaError(
            'E_VALIDATION',
            `'nexaforge memory add' requires --key <key>, --title <title>, and --body <text>`,
          ),
          { json: opts.json },
        );
        return CLI_EXIT_CODES.USAGE;
      }
      const parsedTags = opts.tags
        ? opts.tags
            .split(',')
            .map((t) => t.trim())
            .filter((t) => t.length > 0)
        : [];

      const written = memoryManager.upsertMemory({
        projectId: ProjectId.parse(ctx.project.id),
        category: (opts.category ?? 'CODEBASE_FACT') as AnyMemoryCategory,
        scope: 'PROJECT',
        key: opts.key,
        title: opts.title,
        body: opts.body,
        tags: parsedTags,
        trust: 'CONTROL_PLANE',
        createdBy: CLI_HUMAN_ACTOR,
      });
      if (!written.ok) {
        writeCliError(io, written.error, { json: opts.json });
        return mapErrorCodeToCliExit(written.error.code);
      }
      if (opts.json) {
        writeJsonStdout(io, written.value);
      } else {
        io.stdout(
          `Stored memory ${written.value.entry.id} (${written.value.entry.key}@v${String(written.value.entry.version)}, redactions=${String(written.value.redactionCount)})\n`,
        );
      }
      return CLI_EXIT_CODES.OK;
    }

    if (opts.subcommand === 'delete') {
      if (!opts.target) {
        writeCliError(
          io,
          createNexaError('E_VALIDATION', `Provide '<memoryId>' for 'nexaforge memory delete'`),
          { json: opts.json },
        );
        return CLI_EXIT_CODES.USAGE;
      }
      const deleted = memoryManager.deleteMemory(opts.target, {
        hard: opts.hard,
        actor: CLI_HUMAN_ACTOR,
      });
      if (!deleted.ok) {
        writeCliError(io, deleted.error, { json: opts.json });
        return mapErrorCodeToCliExit(deleted.error.code);
      }
      if (opts.json) {
        writeJsonStdout(io, deleted.value);
      } else {
        io.stdout(`Deleted memory ${opts.target} (hard=${String(opts.hard)})\n`);
      }
      return CLI_EXIT_CODES.OK;
    }

    if (opts.subcommand === 'handoffs') {
      const handoffs = handoffManager.listHandoffs({
        projectId: ctx.project.id,
        ...(opts.taskId ? { taskId: opts.taskId } : {}),
        ...(opts.runId ? { workflowRunId: opts.runId } : {}),
      });
      if (opts.json) {
        writeJsonStdout(io, {
          count: handoffs.length,
          handoffs,
          queriedAt: nowIso(),
        });
      } else if (handoffs.length === 0) {
        io.stdout('No handoff packages recorded.\n');
      } else {
        io.stdout(
          renderAsciiTable(
            ['HANDOFF ID', 'TASK ID', 'REASON', 'ATTEMPT', 'SECRET SCAN'],
            handoffs.map((h) => [
              h.id,
              h.taskId,
              h.reason,
              `${String(h.fromAttempt)}->${String(h.toAttempt)}`,
              String(h.secretScanPassed),
            ]),
          ),
        );
      }
      return CLI_EXIT_CODES.OK;
    }

    if (opts.subcommand === 'export') {
      const exported = memoryManager.exportMemory({ projectId: ProjectId.parse(ctx.project.id) });
      if (!exported.ok) {
        writeCliError(io, exported.error, { json: opts.json });
        return mapErrorCodeToCliExit(exported.error.code);
      }
      if (opts.outPath) {
        const outAbs = path.resolve(io.cwd, opts.outPath);
        fs.mkdirSync(path.dirname(outAbs), { recursive: true });
        fs.writeFileSync(outAbs, `${exported.value.json}\n`, 'utf8');
      }
      if (opts.json) {
        writeJsonStdout(io, {
          outPath: opts.outPath ? path.resolve(io.cwd, opts.outPath) : null,
          secretScanPassed: exported.value.secretScanPassed,
          bundle: exported.value.bundle,
        });
      } else {
        io.stdout(
          `Exported ${String(exported.value.bundle.entries.length)} memory entries (secretScanPassed=true)${opts.outPath ? ` to ${path.resolve(io.cwd, opts.outPath)}` : ''}\n`,
        );
      }
      return CLI_EXIT_CODES.OK;
    }

    if (opts.subcommand === 'import') {
      if (!opts.target) {
        writeCliError(
          io,
          createNexaError('E_VALIDATION', `Provide '<bundleFile>' for 'nexaforge memory import'`),
          { json: opts.json },
        );
        return CLI_EXIT_CODES.USAGE;
      }
      const inAbs = path.resolve(io.cwd, opts.target);
      if (!fs.existsSync(inAbs)) {
        writeCliError(
          io,
          createNexaError('E_NOT_FOUND', `Memory bundle file '${inAbs}' does not exist`),
          { json: opts.json },
        );
        return CLI_EXIT_CODES.USAGE;
      }
      const rawJson = fs.readFileSync(inAbs, 'utf8');
      const imported = memoryManager.importMemory(rawJson, {
        targetProjectId: ProjectId.parse(ctx.project.id),
        actor: CLI_HUMAN_ACTOR,
      });
      if (!imported.ok) {
        writeCliError(io, imported.error, { json: opts.json });
        return mapErrorCodeToCliExit(imported.error.code);
      }
      if (opts.json) {
        writeJsonStdout(io, imported.value);
      } else {
        io.stdout(`Imported ${String(imported.value.importedCount)} memory entries.\n`);
      }
      return CLI_EXIT_CODES.OK;
    }

    writeCliError(
      io,
      createNexaError(
        'E_VALIDATION',
        `Unknown memory subcommand '${opts.subcommand}'. Expected search, list, add, delete, handoffs, export, or import.`,
      ),
      { json: opts.json },
    );
    return CLI_EXIT_CODES.USAGE;
  } finally {
    ctx.close();
  }
}
