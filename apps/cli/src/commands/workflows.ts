/**
 * Apache-2.0 — `nexaforge workflows [list|inspect|validate] [<idOrFile>] [--json]`
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  CLI_EXIT_CODES,
  createNexaError,
  nowIso,
  type CliExitCode,
} from '@nexaforge/contracts';
import { createWorkflowCatalog, createWorkflowCompiler } from '@nexaforge/workflows';
import { mapErrorCodeToCliExit } from '../context.js';
import { renderAsciiTable, writeCliError, writeJsonStdout, type CliIo } from '../format.js';

export interface RunWorkflowsCommandOptions {
  readonly subcommand: string;
  readonly target?: string;
  readonly json: boolean;
}

export async function runWorkflowsCommand(
  opts: RunWorkflowsCommandOptions,
  io: CliIo,
): Promise<CliExitCode> {
  const catalog = createWorkflowCatalog();
  const compiler = createWorkflowCompiler({ catalog });

  if (opts.subcommand === 'list') {
    const workflows = catalog.listWorkflows();
    if (opts.json) {
      writeJsonStdout(io, {
        count: workflows.length,
        workflows,
        queriedAt: nowIso(),
      });
    } else {
      io.stdout(
        renderAsciiTable(
          ['WORKFLOW ID', 'VERSION', 'NODES', 'TITLE'],
          workflows.map((w) => [
            w.id,
            w.version,
            String(w.nodes.length),
            w.title,
          ]),
        ),
      );
    }
    return CLI_EXIT_CODES.OK;
  }

  if (opts.subcommand === 'inspect') {
    if (!opts.target) {
      writeCliError(
        io,
        createNexaError('E_VALIDATION', `Provide '<workflowId>' for 'nexaforge workflows inspect'`),
        { json: opts.json },
      );
      return CLI_EXIT_CODES.USAGE;
    }
    const inspected = catalog.inspectWorkflow(opts.target);
    if (!inspected.ok) {
      writeCliError(io, inspected.error, { json: opts.json });
      return CLI_EXIT_CODES.FAILURE;
    }
    if (opts.json) {
      writeJsonStdout(io, inspected.value);
    } else {
      const def = inspected.value.definition;
      io.stdout(
        [
          `Workflow ${def.id} v${def.version} — ${def.title}`,
          `  Description : ${def.description}`,
          `  Nodes       : ${String(def.nodes.length)}`,
          `  Checksum    : ${def.checksum}`,
          '',
        ].join('\n'),
      );
      io.stdout(
        renderAsciiTable(
          ['NODE KEY', 'MODE', 'KIND', 'RISK', 'DEPENDS ON'],
          def.nodes.map((n) => [
            n.key,
            n.mode,
            n.taskTemplate.kind,
            n.taskTemplate.riskTier,
            n.taskTemplate.dependsOn.join(', ') || '-',
          ]),
        ),
      );
    }
    return CLI_EXIT_CODES.OK;
  }

  if (opts.subcommand === 'validate') {
    if (opts.target) {
      const candidatePath = path.resolve(io.cwd, opts.target);
      if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
        const validatedFile = compiler.validateWorkflowFile(candidatePath);
        if (!validatedFile.ok) {
          writeCliError(io, validatedFile.error, { json: opts.json });
          return mapErrorCodeToCliExit(validatedFile.error.code);
        }
        if (opts.json) {
          writeJsonStdout(io, validatedFile.value);
        } else {
          io.stdout(
            `Workflow file '${candidatePath}' VALID (${String(validatedFile.value.nodeCount)} nodes, acyclic DAG).\n`,
          );
        }
        return validatedFile.value.valid ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.FAILURE;
      }

      const compiled = compiler.compileById(opts.target);
      if (!compiled.ok) {
        writeCliError(io, compiled.error, { json: opts.json });
        return mapErrorCodeToCliExit(compiled.error.code);
      }
      const report = {
        valid: true,
        workflowId: compiled.value.workflowId,
        nodeCount: compiled.value.specs.length,
        planDigest: compiled.value.planDigest,
        validatedAt: nowIso(),
      };
      if (opts.json) {
        writeJsonStdout(io, report);
      } else {
        io.stdout(`Workflow '${opts.target}' VALID (digest ${report.planDigest}).\n`);
      }
      return CLI_EXIT_CODES.OK;
    }

    const allBuiltins = catalog.validateAllBuiltinWorkflows();
    if (!allBuiltins.ok) {
      writeCliError(io, allBuiltins.error, { json: opts.json });
      return mapErrorCodeToCliExit(allBuiltins.error.code);
    }
    const allValid = allBuiltins.value.every((r) => r.valid);
    if (opts.json) {
      writeJsonStdout(io, {
        ok: allValid,
        count: allBuiltins.value.length,
        results: allBuiltins.value,
        validatedAt: nowIso(),
      });
    } else {
      io.stdout(
        renderAsciiTable(
          ['WORKFLOW ID', 'VALID', 'NODES'],
          allBuiltins.value.map((r) => [
            r.definition.id,
            r.valid ? 'PASS' : 'FAIL',
            String(r.nodeCount),
          ]),
        ),
      );
    }
    return allValid ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.FAILURE;
  }

  writeCliError(
    io,
    createNexaError(
      'E_VALIDATION',
      `Unknown workflows subcommand '${opts.subcommand}'. Expected list, inspect, or validate.`,
    ),
    { json: opts.json },
  );
  return CLI_EXIT_CODES.USAGE;
}
