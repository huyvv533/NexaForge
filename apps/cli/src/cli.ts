/**
 * Apache-2.0 — Complete 18-command Forge CLI parser & dispatcher (`node:util` `parseArgs`)
 * Directive §15 canonical surface:
 *   init, doctor, agents list, agents check, run, plan, status, tasks list, tasks inspect,
 *   logs, verify, resume, cancel, benchmark, memory, skills, workflows, dashboard
 * Plus ergonomic extensions: studio (alias of dashboard), approve, export, budget, workspace.
 */
import { parseArgs } from 'node:util';
import {
  CLI_EXIT_CODES,
  createNexaError,
  type CliExitCode,
} from '@nexaforge/contracts';
import { runAgentsCheckCommand, runAgentsListCommand } from './commands/agents.js';
import { runBenchmarkCommand } from './commands/benchmark.js';
import { runDashboardCommand } from './commands/dashboard.js';
import { runDoctorCommand } from './commands/doctor.js';
import { runInitCommand } from './commands/init.js';
import {
  runApproveCommand,
  runCancelCommand,
  runExportCommand,
  runResumeCommand,
} from './commands/lifecycle.js';
import { runLogsCommand } from './commands/logs.js';
import { runMemoryCommand } from './commands/memory.js';
import { runBudgetCommand, runWorkspaceCommand } from './commands/ops.js';
import { runPlanCommand } from './commands/plan.js';
import { runExecuteCommand } from './commands/run.js';
import { runSkillsCommand } from './commands/skills.js';
import { runStatusCommand } from './commands/status.js';
import { runTasksInspectCommand, runTasksListCommand } from './commands/tasks.js';
import { runVerifyCommand } from './commands/verify.js';
import { runWorkflowsCommand } from './commands/workflows.js';
import {
  createDefaultCliIo,
  writeCliError,
  writeJsonStdout,
  type CliIo,
} from './format.js';

export const NEXAFORGE_CLI_VERSION = '0.1.0';

const ROOT_HELP_TEXT = `NexaForge CLI v${NEXAFORGE_CLI_VERSION} — Kubernetes for AI Coding Agents
License: Apache-2.0 | Isolation default: T1_RESTRICTED_ENV (working-copy separation, not an OS sandbox)

Usage:
  nexaforge <command> [subcommand] [options]

Canonical Commands (18):
  init                     Initialize .nexaforge/config.json and SQLite WAL database
  doctor                   Run live host, SQLite WAL+FTS5, Git, privilege & CLI diagnostics
  agents list              List discovered host AI CLI adapters (+ --include-mock)
  agents check [id]        Verify adapter health/binaries or --route-explain <taskId>
  plan [<goal>]            Validate and preview acyclic task/workflow DAG (--workflow <id>)
  run [<goal>]             Execute multi-agent workflow run with 8-gate verification
  status                   Show run summary, 13-state counts, leases, levels & budget
  tasks list               List tasks filtered by --run or --state
  tasks inspect <taskId>   Inspect task spec, attempts, routing, worktrees & 8 gates
  logs [<id>]              Query SHA-256 hash-chained EventStore & attempt logs
  verify [<id>]            Inspect 8-gate report or verify audit bundle (--audit <path>)
  resume [<runId>]         Resume workflow run or --requeue <taskId>
  cancel <id>              Cancel running workflow run or task cleanly
  benchmark <subcmd>       List/inspect/run 13-category benchmarks (list|scores|inspect|run)
  memory <subcmd>          Manage FTS5 memory & handoffs (search|list|add|delete|handoffs|export|import)
  skills <subcmd>          Manage checksum-pinned skills (list|inspect|verify|install)
  workflows <subcmd>       List, inspect, and validate all 10 built-in workflow templates
  dashboard                Start loopback Forge Studio HTTP+SSE server on 127.0.0.1 (alias: studio)

Extensions:
  approve <id>             Approve, request rework, or deny an AWAITING_APPROVAL task
  export --run <id>        Export tamper-evident SHA-256 audit bundle (--out <dir>)
  budget <subcmd>          Inspect provenance-tagged budget status, set-cap, or ledger
  workspace <subcmd>       Inspect or clean up isolated Git worktrees & ownership locks

Global Options:
  -h, --help               Show help for nexaforge or a command
  -v, --version            Print NexaForge CLI version
      --json               Emit machine-parseable JSON to stdout
      --no-color           Disable ANSI styling
`;

const PER_COMMAND_HELP: Readonly<Record<string, string>> = {
  init: `Usage: nexaforge init [--dir <path>] [--force] [--json]\n`,
  doctor: `Usage: nexaforge doctor [--dir <path>] [--json]\n`,
  agents: `Usage:\n  nexaforge agents list [--include-mock] [--json]\n  nexaforge agents check [agentId] [--include-mock] [--route-explain <taskId>] [--dir <path>] [--json]\n`,
  plan: `Usage: nexaforge plan [<goal>] [--workflow <id>] [--param key=val] [--policy <mode>] [--mode <mode>] [--risk <tier>] [--out <file>] [--persist] [--dir <path>] [--json]\n`,
  run: `Usage: nexaforge run [<goal>] [--workflow <id>] [--plan <file>] [--param key=val] [--allow-mock] [--allow-dirty] [--policy <mode>] [--mode <mode>] [--risk <tier>] [--max-parallel <n>] [--budget-usd <n>] [--dir <path>] [--json]\n`,
  status: `Usage: nexaforge status [--run <wfr_id>] [--dir <path>] [--json]\n`,
  tasks: `Usage:\n  nexaforge tasks list [--run <wfr_id>] [--state <TaskState>] [--dir <path>] [--json]\n  nexaforge tasks inspect <taskId> [--dir <path>] [--json]\n`,
  logs: `Usage: nexaforge logs [<id>] [--run <wfr_id>] [--task <taskId>] [--limit <n>] [--dir <path>] [--json]\n`,
  verify: `Usage: nexaforge verify [<taskId-or-runId>] [--audit <bundleOrDbPath>] [--dir <path>] [--json]\n`,
  resume: `Usage: nexaforge resume [<wfr_id>] [--requeue <taskId>] [--allow-mock] [--dir <path>] [--json]\n`,
  cancel: `Usage: nexaforge cancel <wfr_id|task_id> [--no-cascade] [--dir <path>] [--json]\n`,
  approve: `Usage: nexaforge approve <taskId-or-approvalId> [--decision approve|rework|deny] [--note <text>] [--allow-mock] [--dir <path>] [--json]\n`,
  export: `Usage: nexaforge export [--run <wfr_id>] --out <dir> [--dir <path>] [--json]\n`,
  benchmark: `Usage: nexaforge benchmark [list|scores|inspect|run] [<id>] [--category <cat>] [--agent <agentId>] [--include-demo] [--dir <path>] [--json]\n`,
  memory: `Usage: nexaforge memory [search|list|add|delete|handoffs|export|import] [<arg>] [--key <k>] [--title <t>] [--body <b>] [--category <c>] [--tags <csv>] [--out <file>] [--hard] [--reject-secrets] [--dir <path>] [--json]\n`,
  skills: `Usage: nexaforge skills [list|inspect|verify|install] [<idOrDir>] [--approve-external] [--dir <path>] [--json]\n`,
  workflows: `Usage: nexaforge workflows [list|inspect|validate] [<idOrFile>] [--json]\n`,
  dashboard: `Usage: nexaforge dashboard [--port <port>] [--host 127.0.0.1] [--static-dir <dir>] [--print-url] [--no-open] [--once|--healthcheck] [--allow-mock] [--dir <path>] [--json]\n`,
  studio: `Usage: nexaforge studio [--port <port>] [--host 127.0.0.1] [--static-dir <dir>] [--print-url] [--no-open] [--once|--healthcheck] [--allow-mock] [--dir <path>] [--json]\n`,
  budget: `Usage: nexaforge budget [status|set-cap|ledger] [--budget-usd <n>] [--daily-usd <n>] [--per-task-usd <n>] [--run <id>] [--task <id>] [--dir <path>] [--json]\n`,
  workspace: `Usage: nexaforge workspace [list|cleanup] [<worktreeId>] [--run <id>] [--dir <path>] [--json]\n`,
};

export async function runCli(
  rawArgv: readonly string[],
  io: CliIo = createDefaultCliIo(),
): Promise<CliExitCode> {
  const wantsJson = rawArgv.includes('--json');

  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...rawArgv],
      strict: true,
      allowPositionals: true,
      options: {
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
        json: { type: 'boolean', default: false },
        'no-color': { type: 'boolean', default: false },
        dir: { type: 'string' },
        force: { type: 'boolean', default: false },
        'include-mock': { type: 'boolean', default: false },
        'allow-mock': { type: 'boolean', default: false },
        'allow-dirty': { type: 'boolean', default: false },
        'route-explain': { type: 'string' },
        workflow: { type: 'string' },
        plan: { type: 'string' },
        mode: { type: 'string' },
        risk: { type: 'string' },
        param: { type: 'string', multiple: true },
        policy: { type: 'string' },
        out: { type: 'string' },
        persist: { type: 'boolean', default: false },
        run: { type: 'string' },
        task: { type: 'string' },
        state: { type: 'string' },
        limit: { type: 'string' },
        audit: { type: 'string' },
        requeue: { type: 'string' },
        'no-cascade': { type: 'boolean', default: false },
        decision: { type: 'string' },
        note: { type: 'string' },
        category: { type: 'string' },
        agent: { type: 'string' },
        'include-demo': { type: 'boolean', default: false },
        key: { type: 'string' },
        title: { type: 'string' },
        body: { type: 'string' },
        tags: { type: 'string' },
        hard: { type: 'boolean', default: false },
        'reject-secrets': { type: 'boolean', default: false },
        approve: { type: 'boolean', default: false },
        'approve-external': { type: 'boolean', default: false },
        port: { type: 'string' },
        host: { type: 'string' },
        'static-dir': { type: 'string' },
        'print-url': { type: 'boolean', default: false },
        'no-open': { type: 'boolean', default: false },
        once: { type: 'boolean', default: false },
        healthcheck: { type: 'boolean', default: false },
        'max-parallel': { type: 'string' },
        'budget-usd': { type: 'string' },
        'daily-usd': { type: 'string' },
        'per-task-usd': { type: 'string' },
      },
    });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : 'Invalid CLI arguments';
    writeCliError(
      io,
      createNexaError('E_VALIDATION', message, { retriable: false }),
      { json: wantsJson },
    );
    return CLI_EXIT_CODES.USAGE;
  }

  const v = parsed.values as Record<string, unknown>;
  const positionals = parsed.positionals;
  const json = v['json'] === true;
  const dir = typeof v['dir'] === 'string' ? v['dir'] : undefined;
  const allowMock = v['allow-mock'] === true || v['include-mock'] === true;

  if (v['version'] === true) {
    if (json) {
      writeJsonStdout(io, { name: '@nexaforge/cli', version: NEXAFORGE_CLI_VERSION });
    } else {
      io.stdout(`${NEXAFORGE_CLI_VERSION}\n`);
    }
    return CLI_EXIT_CODES.OK;
  }

  const command = positionals[0];
  if (!command) {
    io.stdout(ROOT_HELP_TEXT);
    return v['help'] === true ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.USAGE;
  }

  const helpForCmd = PER_COMMAND_HELP[command];
  if (v['help'] === true && helpForCmd !== undefined) {
    io.stdout(helpForCmd);
    return CLI_EXIT_CODES.OK;
  }

  switch (command) {
    case 'init': {
      if (positionals.length > 1) {
        writeCliError(
          io,
          createNexaError('E_VALIDATION', `Unexpected positional argument '${positionals[1] ?? ''}' for 'init'`),
          { json },
        );
        return CLI_EXIT_CODES.USAGE;
      }
      return runInitCommand(
        { ...(dir !== undefined ? { dir } : {}), force: v['force'] === true, json },
        io,
      );
    }

    case 'doctor': {
      if (positionals.length > 1) {
        writeCliError(
          io,
          createNexaError('E_VALIDATION', `Unexpected positional argument '${positionals[1] ?? ''}' for 'doctor'`),
          { json },
        );
        return CLI_EXIT_CODES.USAGE;
      }
      return runDoctorCommand({ ...(dir !== undefined ? { dir } : {}), json }, io);
    }

    case 'agents': {
      const sub = positionals[1];
      if (sub === 'list') {
        if (positionals.length > 2) {
          writeCliError(
            io,
            createNexaError('E_VALIDATION', `Unexpected argument '${positionals[2] ?? ''}' for 'agents list'`),
            { json },
          );
          return CLI_EXIT_CODES.USAGE;
        }
        return runAgentsListCommand({ includeMock: allowMock, json }, io);
      }
      if (sub === 'check') {
        if (positionals.length > 3) {
          writeCliError(
            io,
            createNexaError('E_VALIDATION', `Too many arguments for 'agents check'`),
            { json },
          );
          return CLI_EXIT_CODES.USAGE;
        }
        const agentId = positionals[2];
        const routeExplain =
          typeof v['route-explain'] === 'string' ? v['route-explain'] : undefined;
        return runAgentsCheckCommand(
          {
            ...(dir !== undefined ? { dir } : {}),
            ...(agentId !== undefined ? { agentId } : {}),
            ...(routeExplain !== undefined ? { routeExplainTaskId: routeExplain } : {}),
            includeMock: allowMock,
            json,
          },
          io,
        );
      }
      writeCliError(
        io,
        createNexaError(
          'E_VALIDATION',
          sub
            ? `Unknown subcommand 'agents ${sub}'. Expected 'agents list' or 'agents check'.`
            : `Missing subcommand for 'nexaforge agents'. Expected 'agents list' or 'agents check'.`,
        ),
        { json },
      );
      return CLI_EXIT_CODES.USAGE;
    }

    case 'plan': {
      const goal = positionals.slice(1).join(' ').trim() || undefined;
      const workflowId = typeof v['workflow'] === 'string' ? v['workflow'] : undefined;
      const params = Array.isArray(v['param'])
        ? v['param'].filter((x): x is string => typeof x === 'string')
        : [];
      const policy = typeof v['policy'] === 'string' ? v['policy'] : undefined;
      const mode = typeof v['mode'] === 'string' ? v['mode'] : undefined;
      const risk = typeof v['risk'] === 'string' ? v['risk'] : undefined;
      const outFile = typeof v['out'] === 'string' ? v['out'] : undefined;
      return runPlanCommand(
        {
          ...(dir !== undefined ? { dir } : {}),
          ...(goal !== undefined ? { goal } : {}),
          ...(workflowId !== undefined ? { workflowId } : {}),
          params,
          ...(policy !== undefined ? { policy } : {}),
          ...(mode !== undefined ? { mode } : {}),
          ...(risk !== undefined ? { risk } : {}),
          ...(outFile !== undefined ? { outFile } : {}),
          persistRun: v['persist'] === true,
          json,
        },
        io,
      );
    }

    case 'run': {
      const goal = positionals.slice(1).join(' ').trim() || undefined;
      const workflowId = typeof v['workflow'] === 'string' ? v['workflow'] : undefined;
      const planFile = typeof v['plan'] === 'string' ? v['plan'] : undefined;
      const params = Array.isArray(v['param'])
        ? v['param'].filter((x): x is string => typeof x === 'string')
        : [];
      const policy = typeof v['policy'] === 'string' ? v['policy'] : undefined;
      const mode = typeof v['mode'] === 'string' ? v['mode'] : undefined;
      const risk = typeof v['risk'] === 'string' ? v['risk'] : undefined;
      const maxParallel =
        typeof v['max-parallel'] === 'string' ? Number.parseInt(v['max-parallel'], 10) : undefined;
      const budgetUsd =
        typeof v['budget-usd'] === 'string' ? Number.parseFloat(v['budget-usd']) : undefined;
      return runExecuteCommand(
        {
          ...(dir !== undefined ? { dir } : {}),
          ...(goal !== undefined ? { goal } : {}),
          ...(workflowId !== undefined ? { workflowId } : {}),
          ...(planFile !== undefined ? { planFile } : {}),
          params,
          allowMock,
          allowDirty: v['allow-dirty'] === true,
          ...(policy !== undefined ? { policy } : {}),
          ...(mode !== undefined ? { mode } : {}),
          ...(risk !== undefined ? { risk } : {}),
          ...(maxParallel !== undefined ? { maxParallel } : {}),
          ...(budgetUsd !== undefined ? { budgetUsd } : {}),
          json,
        },
        io,
      );
    }

    case 'status': {
      const runId = typeof v['run'] === 'string' ? v['run'] : positionals[1];
      return runStatusCommand(
        {
          ...(dir !== undefined ? { dir } : {}),
          ...(runId !== undefined ? { runId } : {}),
          json,
        },
        io,
      );
    }

    case 'tasks': {
      const sub = positionals[1];
      if (sub === 'list') {
        const runId = typeof v['run'] === 'string' ? v['run'] : undefined;
        const state = typeof v['state'] === 'string' ? v['state'] : undefined;
        return runTasksListCommand(
          {
            ...(dir !== undefined ? { dir } : {}),
            ...(runId !== undefined ? { runId } : {}),
            ...(state !== undefined ? { state } : {}),
            json,
          },
          io,
        );
      }
      if (sub === 'inspect') {
        const taskId = positionals[2];
        if (!taskId) {
          writeCliError(
            io,
            createNexaError('E_VALIDATION', `Provide '<taskId>' for 'nexaforge tasks inspect'`),
            { json },
          );
          return CLI_EXIT_CODES.USAGE;
        }
        return runTasksInspectCommand(
          { ...(dir !== undefined ? { dir } : {}), taskId, json },
          io,
        );
      }
      if (sub === 'approve') {
        const targetId = positionals[2];
        if (!targetId) {
          writeCliError(
            io,
            createNexaError('E_VALIDATION', `Provide '<taskId>' for 'nexaforge tasks approve'`),
            { json },
          );
          return CLI_EXIT_CODES.USAGE;
        }
        return runApproveCommand(
          {
            ...(dir !== undefined ? { dir } : {}),
            targetId,
            decision: typeof v['decision'] === 'string' ? v['decision'] : 'approve',
            ...(typeof v['note'] === 'string' ? { note: v['note'] } : {}),
            allowMock,
            json,
          },
          io,
        );
      }
      writeCliError(
        io,
        createNexaError(
          'E_VALIDATION',
          `Unknown tasks subcommand '${sub ?? ''}'. Expected 'tasks list' or 'tasks inspect'.`,
        ),
        { json },
      );
      return CLI_EXIT_CODES.USAGE;
    }

    case 'logs': {
      const targetId = positionals[1];
      const runId = typeof v['run'] === 'string' ? v['run'] : undefined;
      const taskId = typeof v['task'] === 'string' ? v['task'] : undefined;
      const limit =
        typeof v['limit'] === 'string' ? Number.parseInt(v['limit'], 10) : 100;
      return runLogsCommand(
        {
          ...(dir !== undefined ? { dir } : {}),
          ...(targetId !== undefined ? { targetId } : {}),
          ...(runId !== undefined ? { runId } : {}),
          ...(taskId !== undefined ? { taskId } : {}),
          limit,
          json,
        },
        io,
      );
    }

    case 'verify': {
      const targetId = positionals[1];
      const auditPath = typeof v['audit'] === 'string' ? v['audit'] : undefined;
      return runVerifyCommand(
        {
          ...(dir !== undefined ? { dir } : {}),
          ...(targetId !== undefined ? { targetId } : {}),
          ...(auditPath !== undefined ? { auditPath } : {}),
          json,
        },
        io,
      );
    }

    case 'resume': {
      const runId = positionals[1] ?? (typeof v['run'] === 'string' ? v['run'] : undefined);
      const requeueTaskId = typeof v['requeue'] === 'string' ? v['requeue'] : undefined;
      return runResumeCommand(
        {
          ...(dir !== undefined ? { dir } : {}),
          ...(runId !== undefined ? { runId } : {}),
          ...(requeueTaskId !== undefined ? { requeueTaskId } : {}),
          allowMock,
          json,
        },
        io,
      );
    }

    case 'cancel': {
      const targetId = positionals[1];
      if (!targetId) {
        writeCliError(
          io,
          createNexaError('E_VALIDATION', `Provide '<runId|taskId>' for 'nexaforge cancel'`),
          { json },
        );
        return CLI_EXIT_CODES.USAGE;
      }
      return runCancelCommand(
        {
          ...(dir !== undefined ? { dir } : {}),
          targetId,
          cascade: v['no-cascade'] !== true,
          json,
        },
        io,
      );
    }

    case 'approve': {
      const targetId = positionals[1];
      if (!targetId) {
        writeCliError(
          io,
          createNexaError('E_VALIDATION', `Provide '<taskId>' for 'nexaforge approve'`),
          { json },
        );
        return CLI_EXIT_CODES.USAGE;
      }
      return runApproveCommand(
        {
          ...(dir !== undefined ? { dir } : {}),
          targetId,
          decision: typeof v['decision'] === 'string' ? v['decision'] : 'approve',
          ...(typeof v['note'] === 'string' ? { note: v['note'] } : {}),
          allowMock,
          json,
        },
        io,
      );
    }

    case 'export': {
      const runId = typeof v['run'] === 'string' ? v['run'] : positionals[1];
      const outPath = typeof v['out'] === 'string' ? v['out'] : undefined;
      return runExportCommand(
        {
          ...(dir !== undefined ? { dir } : {}),
          ...(runId !== undefined ? { runId } : {}),
          ...(outPath !== undefined ? { outPath } : {}),
          json,
        },
        io,
      );
    }

    case 'benchmark': {
      const subcommand = positionals[1] ?? 'list';
      const target = positionals[2];
      return runBenchmarkCommand(
        {
          ...(dir !== undefined ? { dir } : {}),
          subcommand,
          ...(target !== undefined ? { target } : {}),
          ...(typeof v['category'] === 'string' ? { category: v['category'] } : {}),
          ...(typeof v['agent'] === 'string' ? { agentId: v['agent'] } : {}),
          includeDemo: v['include-demo'] === true,
          json,
        },
        io,
      );
    }

    case 'memory': {
      const subcommand = positionals[1] ?? 'list';
      const target = positionals[2];
      const limit =
        typeof v['limit'] === 'string' ? Number.parseInt(v['limit'], 10) : 50;
      return runMemoryCommand(
        {
          ...(dir !== undefined ? { dir } : {}),
          subcommand,
          ...(target !== undefined ? { target } : {}),
          ...(typeof v['key'] === 'string' ? { key: v['key'] } : {}),
          ...(typeof v['title'] === 'string' ? { title: v['title'] } : {}),
          ...(typeof v['body'] === 'string' ? { body: v['body'] } : {}),
          ...(typeof v['category'] === 'string' ? { category: v['category'] } : {}),
          ...(typeof v['tags'] === 'string' ? { tags: v['tags'] } : {}),
          ...(typeof v['out'] === 'string' ? { outPath: v['out'] } : {}),
          ...(typeof v['task'] === 'string' ? { taskId: v['task'] } : {}),
          ...(typeof v['run'] === 'string' ? { runId: v['run'] } : {}),
          hard: v['hard'] === true,
          rejectSecrets: v['reject-secrets'] === true,
          limit,
          json,
        },
        io,
      );
    }

    case 'skills': {
      const subcommand = positionals[1] ?? 'list';
      const target = positionals[2];
      return runSkillsCommand(
        {
          ...(dir !== undefined ? { dir } : {}),
          subcommand,
          ...(target !== undefined ? { target } : {}),
          approveExternal: v['approve-external'] === true || v['approve'] === true,
          json,
        },
        io,
      );
    }

    case 'workflows': {
      const subcommand = positionals[1] ?? 'list';
      const target = positionals[2];
      return runWorkflowsCommand(
        {
          subcommand,
          ...(target !== undefined ? { target } : {}),
          json,
        },
        io,
      );
    }

    case 'dashboard':
    case 'studio': {
      const host = typeof v['host'] === 'string' ? v['host'] : '127.0.0.1';
      const port =
        typeof v['port'] === 'string' ? Number.parseInt(v['port'], 10) : 7420;
      const staticDir = typeof v['static-dir'] === 'string' ? v['static-dir'] : undefined;
      return runDashboardCommand(
        {
          ...(dir !== undefined ? { dir } : {}),
          host,
          port,
          ...(staticDir !== undefined ? { staticDir } : {}),
          printUrl: v['print-url'] === true,
          noOpen: v['no-open'] === true,
          onceOrHealthcheck: v['once'] === true || v['healthcheck'] === true,
          allowMock,
          json,
        },
        io,
      );
    }

    case 'budget': {
      const subcommand = positionals[1] ?? 'status';
      const maxUsd =
        typeof v['budget-usd'] === 'string' ? Number.parseFloat(v['budget-usd']) : undefined;
      const dailyUsd =
        typeof v['daily-usd'] === 'string' ? Number.parseFloat(v['daily-usd']) : undefined;
      const perTaskUsd =
        typeof v['per-task-usd'] === 'string' ? Number.parseFloat(v['per-task-usd']) : undefined;
      return runBudgetCommand(
        {
          ...(dir !== undefined ? { dir } : {}),
          subcommand,
          ...(typeof v['run'] === 'string' ? { runId: v['run'] } : {}),
          ...(typeof v['task'] === 'string' ? { taskId: v['task'] } : {}),
          ...(maxUsd !== undefined ? { maxUsd } : {}),
          ...(dailyUsd !== undefined ? { dailyUsd } : {}),
          ...(perTaskUsd !== undefined ? { perTaskUsd } : {}),
          json,
        },
        io,
      );
    }

    case 'workspace': {
      const subcommand = positionals[1] ?? 'list';
      const targetWorktreeId = positionals[2];
      return runWorkspaceCommand(
        {
          ...(dir !== undefined ? { dir } : {}),
          subcommand,
          ...(typeof v['run'] === 'string' ? { runId: v['run'] } : {}),
          ...(targetWorktreeId !== undefined ? { targetWorktreeId } : {}),
          json,
        },
        io,
      );
    }

    default: {
      writeCliError(
        io,
        createNexaError(
          'E_VALIDATION',
          `Unknown command '${command}'. Run 'nexaforge --help' to see available commands.`,
          { retriable: false, details: { command } },
        ),
        { json },
      );
      return CLI_EXIT_CODES.USAGE;
    }
  }
}
