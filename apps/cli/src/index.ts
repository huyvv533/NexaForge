/**
 * Apache-2.0 — @nexaforge/cli public API exports (all 18 canonical commands + extensions)
 */
export { NEXAFORGE_CLI_VERSION, runCli } from './cli.js';
export {
  buildAllAdaptersRegistry,
  mapErrorCodeToCliExit,
  openCliProjectContext,
  type CliProjectContext,
  type OpenCliContextOptions,
} from './context.js';
export {
  createDefaultCliIo,
  renderAsciiTable,
  sanitizeCell,
  writeCliError,
  writeJsonStdout,
  type CliIo,
} from './format.js';
export { runInitCommand, type RunInitCommandOptions } from './commands/init.js';
export { runDoctorCommand, type RunDoctorCommandOptions } from './commands/doctor.js';
export {
  runAgentsCheckCommand,
  runAgentsListCommand,
  type RunAgentsCheckOptions,
  type RunAgentsListOptions,
} from './commands/agents.js';
export { runPlanCommand, type RunPlanCommandOptions } from './commands/plan.js';
export { runExecuteCommand, type RunExecuteCommandOptions } from './commands/run.js';
export { runStatusCommand, type RunStatusCommandOptions } from './commands/status.js';
export {
  runTasksInspectCommand,
  runTasksListCommand,
  type RunTasksInspectOptions,
  type RunTasksListOptions,
} from './commands/tasks.js';
export { runLogsCommand, type RunLogsCommandOptions } from './commands/logs.js';
export { runVerifyCommand, type RunVerifyCommandOptions } from './commands/verify.js';
export {
  runApproveCommand,
  runCancelCommand,
  runExportCommand,
  runResumeCommand,
  type RunApproveCommandOptions,
  type RunCancelCommandOptions,
  type RunExportCommandOptions,
  type RunResumeCommandOptions,
} from './commands/lifecycle.js';
export { runBenchmarkCommand, type RunBenchmarkCommandOptions } from './commands/benchmark.js';
export { runMemoryCommand, type RunMemoryCommandOptions } from './commands/memory.js';
export { runSkillsCommand, type RunSkillsCommandOptions } from './commands/skills.js';
export { runWorkflowsCommand, type RunWorkflowsCommandOptions } from './commands/workflows.js';
export {
  resolveDefaultStudioStaticDir,
  runDashboardCommand,
  type RunDashboardCommandOptions,
} from './commands/dashboard.js';
export {
  runBudgetCommand,
  runWorkspaceCommand,
  type RunBudgetCommandOptions,
  type RunWorkspaceCommandOptions,
} from './commands/ops.js';
