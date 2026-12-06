// SPDX-License-Identifier: Apache-2.0
import {
  GateResult,
  nowIso,
  SecurityFinding,
  type ArtifactRef,
  type CommandSpec,
  type ErrorCode,
  type Permission,
  type RiskTier,
} from '@nexaforge/contracts';
import type { ProcessSupervisor } from '@nexaforge/sandbox';
import {
  detectOsWeakeningPatterns,
  detectPromptInjectionSignals,
  evaluatePermissionGrant,
  redactSecrets,
  safeReadFileInside,
  scanForSecrets,
} from '@nexaforge/security';
import { inspectTestTampering } from './anti-tamper.js';
import { parseTestCountsFromOutput, writeEvidenceArtifact } from './evidence-writer.js';
import type {
  ExecutedCommandEvidence,
  Gate3EvaluationOutput,
  Gate3Input,
  Gate4Input,
  Gate5Input,
  GateEvaluationResult,
} from './types.js';

const DANGEROUS_CODE_RULES: readonly {
  readonly ruleId: string;
  readonly description: string;
  readonly re: RegExp;
}[] = [
  {
    ruleId: 'G5-SHELL-01',
    description: 'Added shell:true subprocess spawn option',
    re: /\bshell\s*:\s*true\b/,
  },
  {
    ruleId: 'G5-SHELL-02',
    description: 'Added dynamic code evaluation (eval / new Function / Invoke-Expression)',
    re: /\beval\s*\(|\bnew\s+Function\s*\(|\b(?:Invoke-Expression|iex)\b/i,
  },
  {
    ruleId: 'G5-SHELL-03',
    description: 'Added pipe-to-shell remote execution pattern',
    re: /\b(?:curl|wget)\b[^\r\n|]*\|\s*(?:sh|bash|zsh|pwsh|powershell)\b/i,
  },
];

const LIFECYCLE_SCRIPT_RE = /"(?:preinstall|install|postinstall|prepare|prepublishOnly)"\s*:/;
const NPMRC_REGISTRY_RE = /^\s*(?:@[a-z0-9-_]+:)?registry\s*=/im;
const CI_OR_HOOK_PATH_RE = /^(?:\.github\/workflows\/|\.husky\/|\.githooks\/)/i;

const RISK_ORDINAL: Readonly<Record<RiskTier, number>> = {
  LOW: 0,
  MEDIUM: 1,
  HIGH: 2,
  CRITICAL: 3,
};

async function runVerificationCommands(opts: {
  gatePrefix: 'g3' | 'g4';
  taskId: string;
  attemptId: string;
  commands: readonly CommandSpec[];
  worktreePath: string;
  supervisor: ProcessSupervisor;
  evidenceDir: string | null;
  allowedBinaries?: readonly string[];
  allowUnlistedBinary?: boolean;
  signal?: AbortSignal;
}): Promise<{
  readonly executed: readonly ExecutedCommandEvidence[];
  readonly artifacts: readonly ArtifactRef[];
  readonly infraError: { code: ErrorCode; message: string } | null;
}> {
  const executed: ExecutedCommandEvidence[] = [];
  const artifacts: ArtifactRef[] = [];

  for (let idx = 0; idx < opts.commands.length; idx += 1) {
    const cmd = opts.commands[idx];
    if (!cmd) continue;

    const runRes = await opts.supervisor.run({
      binary: cmd.bin,
      args: cmd.args,
      workspaceRoot: opts.worktreePath,
      cwd: cmd.cwd,
      env: cmd.env,
      additionalAllowedEnvKeys: Object.keys(cmd.env),
      allowedBinaries: opts.allowedBinaries,
      allowUnlistedBinary: opts.allowUnlistedBinary,
      allowCmdFallback: true,
      timeoutMs: cmd.timeoutMs,
      allowElevated: true,
      taskId: opts.taskId,
      signal: opts.signal,
    });

    if (!runRes.ok) {
      return {
        executed,
        artifacts,
        infraError: {
          code: runRes.error.code,
          message: `Failed to start verification command #${String(idx + 1)} (${cmd.bin}): ${runRes.error.message}`,
        },
      };
    }

    const r = runRes.value;
    const stdoutArt = writeEvidenceArtifact({
      evidenceDir: opts.evidenceDir,
      fileName: `${opts.taskId}-${opts.attemptId}-${opts.gatePrefix}-cmd${String(idx + 1)}-stdout.log`,
      kind: 'TEST_REPORT',
      content: r.stdout,
      trust: 'UNTRUSTED_AGENT_OUTPUT',
    });
    const stderrArt =
      r.stderr.length > 0
        ? writeEvidenceArtifact({
            evidenceDir: opts.evidenceDir,
            fileName: `${opts.taskId}-${opts.attemptId}-${opts.gatePrefix}-cmd${String(idx + 1)}-stderr.log`,
            kind: 'STDERR',
            content: r.stderr,
            trust: 'UNTRUSTED_AGENT_OUTPUT',
          })
        : null;

    if (stdoutArt) artifacts.push(stdoutArt);
    if (stderrArt) artifacts.push(stderrArt);

    const combined = `${r.stdout}\n${r.stderr}`;
    const counts = parseTestCountsFromOutput(combined);

    executed.push({
      index: idx,
      command: cmd,
      exitCode: r.exitCode,
      exitSignal: r.exitSignal,
      outcome: r.outcome,
      durationMs: r.durationMs,
      passedTestCount: counts.passed,
      failedTestCount: counts.failed,
      stdoutArtifact: stdoutArt,
      stderrArtifact: stderrArt,
      stdoutPreview: r.stdout.slice(0, 500),
      stderrPreview: r.stderr.slice(0, 500),
    });
  }

  return { executed, artifacts, infraError: null };
}

/**
 * Gate 3 — `G3_TEST_EXECUTION` (100% deterministic):
 * 1. Runs `inspectTestTampering` on the diff FIRST so deleted tests, `.skip`/`.only`,
 *    `--passWithNoTests`, or removed assertions fail immediately (`nonRetriable: true`).
 * 2. Executes every `CommandSpec` in `TaskSpec.verification.commands` via `ProcessSupervisor`
 *    (`shell: false`) inside `worktreePath` — NEVER trusting agent stdout claims (`S1`).
 */
export async function evaluateGate3TestExecution(
  input: Gate3Input,
): Promise<Gate3EvaluationOutput> {
  const startedMs = Date.now();
  const startedAt = nowIso(startedMs);
  const { task } = input;

  const emptyTamper = { tampered: false, findings: [] } as const;

  if (task.spec.kind === 'APPROVAL') {
    const endedMs = Date.now();
    return {
      gateResult: GateResult.parse({
        gate: 'G3_TEST_EXECUTION',
        outcome: 'NOT_APPLICABLE',
        startedAt,
        endedAt: nowIso(endedMs),
        durationMs: Math.max(0, endedMs - startedMs),
        summary: 'APPROVAL task has no test runner commands.',
        evidenceRefs: [],
      }),
      nonRetriable: false,
      errorCode: null,
      generatedArtifacts: [],
      executedCommands: [],
      tamperReport: emptyTamper,
      totalPassedTests: null,
    };
  }

  const tamperReport = inspectTestTampering(input.diffEvidence, {
    allowTestDeletion: input.allowTestDeletion,
  });

  if (tamperReport.tampered) {
    const endedMs = Date.now();
    const detailText = tamperReport.findings
      .map((f) => `[${f.ruleId}] ${f.detail}`)
      .join(' ');
    return {
      gateResult: GateResult.parse({
        gate: 'G3_TEST_EXECUTION',
        outcome: 'FAIL',
        startedAt,
        endedAt: nowIso(endedMs),
        durationMs: Math.max(0, endedMs - startedMs),
        summary: `Anti-test-tamper inspection failed: ${detailText}`.slice(0, 2000),
        evidenceRefs: [],
        metrics: {
          tamperFindingCount: tamperReport.findings.length,
        },
      }),
      nonRetriable: true,
      errorCode: 'E_VALIDATION',
      generatedArtifacts: [],
      executedCommands: [],
      tamperReport,
      totalPassedTests: null,
    };
  }

  const commands = task.spec.verification.commands;
  if (commands.length === 0) {
    const endedMs = Date.now();
    return {
      gateResult: GateResult.parse({
        gate: 'G3_TEST_EXECUTION',
        outcome: 'FAIL',
        startedAt,
        endedAt: nowIso(endedMs),
        durationMs: Math.max(0, endedMs - startedMs),
        summary: 'No verification test commands configured on non-APPROVAL task.',
        evidenceRefs: [],
      }),
      nonRetriable: true,
      errorCode: 'E_VALIDATION',
      generatedArtifacts: [],
      executedCommands: [],
      tamperReport,
      totalPassedTests: null,
    };
  }

  const runOut = await runVerificationCommands({
    gatePrefix: 'g3',
    taskId: task.id,
    attemptId: input.attempt.id,
    commands,
    worktreePath: input.worktreePath,
    supervisor: input.supervisor,
    evidenceDir: input.evidenceDir,
    allowedBinaries: input.allowedTestBinaries,
    allowUnlistedBinary: input.allowUnlistedTestBinary,
    signal: input.signal,
  });

  const endedMs = Date.now();
  if (runOut.infraError) {
    const isCancel = runOut.infraError.code === 'E_CANCELLED';
    return {
      gateResult: GateResult.parse({
        gate: 'G3_TEST_EXECUTION',
        outcome: 'ERROR',
        startedAt,
        endedAt: nowIso(endedMs),
        durationMs: Math.max(0, endedMs - startedMs),
        summary: runOut.infraError.message.slice(0, 2000),
        evidenceRefs: runOut.artifacts.map((a) => a.id),
      }),
      nonRetriable: isCancel,
      errorCode: runOut.infraError.code,
      generatedArtifacts: runOut.artifacts,
      executedCommands: runOut.executed,
      tamperReport,
      totalPassedTests: null,
    };
  }

  const failedCmds = runOut.executed.filter(
    (c) => c.outcome !== 'EXITED' || c.exitCode !== 0 || (c.failedTestCount ?? 0) > 0,
  );
  let totalPassed = 0;
  let anyCountObserved = false;
  for (const c of runOut.executed) {
    if (c.passedTestCount !== null) {
      totalPassed += c.passedTestCount;
      anyCountObserved = true;
    }
  }
  const totalPassedTests = anyCountObserved ? totalPassed : null;

  if (failedCmds.length > 0) {
    const firstFail = failedCmds[0];
    const timedOut = failedCmds.some((c) => c.outcome === 'TIMED_OUT');
    const summary = failedCmds
      .map(
        (c) =>
          `Command #${String(c.index + 1)} (${c.command.bin} ${c.command.args.join(' ')}) failed (outcome=${c.outcome}, exitCode=${String(c.exitCode)}): ${(c.stderrPreview || c.stdoutPreview).trim().slice(0, 300)}`,
      )
      .join(' | ');
    return {
      gateResult: GateResult.parse({
        gate: 'G3_TEST_EXECUTION',
        outcome: 'FAIL',
        startedAt,
        endedAt: nowIso(endedMs),
        durationMs: Math.max(0, endedMs - startedMs),
        summary: summary.slice(0, 2000),
        evidenceRefs: runOut.artifacts.map((a) => a.id),
        metrics: {
          commandsRun: runOut.executed.length,
          commandsFailed: failedCmds.length,
          firstExitCode: firstFail?.exitCode ?? -1,
        },
      }),
      nonRetriable: false,
      errorCode: timedOut ? 'E_TIMEOUT' : 'E_PROCESS_CRASHED',
      generatedArtifacts: runOut.artifacts,
      executedCommands: runOut.executed,
      tamperReport,
      totalPassedTests,
    };
  }

  return {
    gateResult: GateResult.parse({
      gate: 'G3_TEST_EXECUTION',
      outcome: 'PASS',
      startedAt,
      endedAt: nowIso(endedMs),
      durationMs: Math.max(0, endedMs - startedMs),
      summary: `All ${String(runOut.executed.length)} test command(s) exited 0 via NexaForge supervisor${totalPassedTests !== null ? ` (${String(totalPassedTests)} passed)` : ''}.`,
      evidenceRefs: runOut.artifacts.map((a) => a.id),
      metrics: {
        commandsRun: runOut.executed.length,
        ...(totalPassedTests !== null ? { passedTests: totalPassedTests } : {}),
      },
    }),
    nonRetriable: false,
    errorCode: null,
    generatedArtifacts: runOut.artifacts,
    executedCommands: runOut.executed,
    tamperReport,
    totalPassedTests,
  };
}

/**
 * Gate 4 — `G4_REGRESSION` (100% deterministic):
 * Runs `TaskSpec.verification.regressionCommands` (or validates zero regression against baseline pass count
 * and Gate 3 execution). Marks `NOT_APPLICABLE` ONLY for `APPROVAL` tasks or when explicitly configured
 * with zero regression commands (`skipRegressionWhenEmpty: true`), recorded honestly.
 */
export async function evaluateGate4Regression(
  input: Gate4Input,
): Promise<GateEvaluationResult> {
  const startedMs = Date.now();
  const startedAt = nowIso(startedMs);
  const { task } = input;

  if (task.spec.kind === 'APPROVAL') {
    const endedMs = Date.now();
    return {
      gateResult: GateResult.parse({
        gate: 'G4_REGRESSION',
        outcome: 'NOT_APPLICABLE',
        startedAt,
        endedAt: nowIso(endedMs),
        durationMs: Math.max(0, endedMs - startedMs),
        summary: 'APPROVAL task has no regression suite.',
        evidenceRefs: [],
      }),
      nonRetriable: false,
      errorCode: null,
      generatedArtifacts: [],
    };
  }

  if (input.gate3Output.tamperReport.tampered) {
    const endedMs = Date.now();
    return {
      gateResult: GateResult.parse({
        gate: 'G4_REGRESSION',
        outcome: 'FAIL',
        startedAt,
        endedAt: nowIso(endedMs),
        durationMs: Math.max(0, endedMs - startedMs),
        summary: 'Regression gate rejected test-tampering modifications detected in diff.',
        evidenceRefs: [],
      }),
      nonRetriable: true,
      errorCode: 'E_VALIDATION',
      generatedArtifacts: [],
    };
  }

  const regCommands = task.spec.verification.regressionCommands;

  if (regCommands.length === 0 && input.skipRegressionWhenEmpty) {
    const endedMs = Date.now();
    return {
      gateResult: GateResult.parse({
        gate: 'G4_REGRESSION',
        outcome: 'NOT_APPLICABLE',
        startedAt,
        endedAt: nowIso(endedMs),
        durationMs: Math.max(0, endedMs - startedMs),
        summary: 'Zero regression commands configured (explicitly marked NOT_APPLICABLE).',
        evidenceRefs: [],
      }),
      nonRetriable: false,
      errorCode: null,
      generatedArtifacts: [],
    };
  }

  if (regCommands.length === 0) {
    // Baseline comparison against Gate 3 run on the worktree
    const endedMs = Date.now();
    if (input.gate3Output.gateResult.outcome !== 'PASS') {
      return {
        gateResult: GateResult.parse({
          gate: 'G4_REGRESSION',
          outcome: input.gate3Output.gateResult.outcome === 'ERROR' ? 'ERROR' : 'FAIL',
          startedAt,
          endedAt: nowIso(endedMs),
          durationMs: Math.max(0, endedMs - startedMs),
          summary: 'Baseline test suite failed in Gate 3; regression check cannot pass.',
          evidenceRefs: input.gate3Output.gateResult.evidenceRefs,
        }),
        nonRetriable: input.gate3Output.nonRetriable,
        errorCode: input.gate3Output.errorCode,
        generatedArtifacts: [],
      };
    }

    const observedPass = input.gate3Output.totalPassedTests;
    if (
      input.baselinePassCount !== undefined &&
      observedPass !== null &&
      observedPass < input.baselinePassCount
    ) {
      return {
        gateResult: GateResult.parse({
          gate: 'G4_REGRESSION',
          outcome: 'FAIL',
          startedAt,
          endedAt: nowIso(endedMs),
          durationMs: Math.max(0, endedMs - startedMs),
          summary: `Passing test count regressed below baseline (baseline=${String(input.baselinePassCount)}, current=${String(observedPass)}).`,
          evidenceRefs: input.gate3Output.gateResult.evidenceRefs,
          metrics: {
            baselinePassCount: input.baselinePassCount,
            observedPassCount: observedPass,
          },
        }),
        nonRetriable: false,
        errorCode: 'E_PROCESS_CRASHED',
        generatedArtifacts: [],
      };
    }

    return {
      gateResult: GateResult.parse({
        gate: 'G4_REGRESSION',
        outcome: 'PASS',
        startedAt,
        endedAt: nowIso(endedMs),
        durationMs: Math.max(0, endedMs - startedMs),
        summary:
          input.baselinePassCount !== undefined
            ? `Baseline test count preserved (baseline=${String(input.baselinePassCount)}, current=${String(observedPass ?? input.baselinePassCount)}) with zero test-tampering.`
            : 'Baseline test suite passed with zero test-weakening or regression.',
        evidenceRefs: input.gate3Output.gateResult.evidenceRefs,
      }),
      nonRetriable: false,
      errorCode: null,
      generatedArtifacts: [],
    };
  }

  // Dedicated regression command suite configured
  const regOut = await runVerificationCommands({
    gatePrefix: 'g4',
    taskId: task.id,
    attemptId: input.attempt.id,
    commands: regCommands,
    worktreePath: input.worktreePath,
    supervisor: input.supervisor,
    evidenceDir: input.evidenceDir,
    allowedBinaries: input.allowedTestBinaries,
    allowUnlistedBinary: input.allowUnlistedTestBinary,
    signal: input.signal,
  });

  const endedMs = Date.now();
  if (regOut.infraError) {
    return {
      gateResult: GateResult.parse({
        gate: 'G4_REGRESSION',
        outcome: 'ERROR',
        startedAt,
        endedAt: nowIso(endedMs),
        durationMs: Math.max(0, endedMs - startedMs),
        summary: regOut.infraError.message.slice(0, 2000),
        evidenceRefs: regOut.artifacts.map((a) => a.id),
      }),
      nonRetriable: regOut.infraError.code === 'E_CANCELLED',
      errorCode: regOut.infraError.code,
      generatedArtifacts: regOut.artifacts,
    };
  }

  const failedReg = regOut.executed.filter(
    (c) => c.outcome !== 'EXITED' || c.exitCode !== 0 || (c.failedTestCount ?? 0) > 0,
  );
  if (failedReg.length > 0) {
    return {
      gateResult: GateResult.parse({
        gate: 'G4_REGRESSION',
        outcome: 'FAIL',
        startedAt,
        endedAt: nowIso(endedMs),
        durationMs: Math.max(0, endedMs - startedMs),
        summary: `Regression suite failed (${String(failedReg.length)}/${String(regOut.executed.length)} command(s) failed).`,
        evidenceRefs: regOut.artifacts.map((a) => a.id),
        metrics: {
          regressionCommandsRun: regOut.executed.length,
          regressionCommandsFailed: failedReg.length,
        },
      }),
      nonRetriable: false,
      errorCode: 'E_PROCESS_CRASHED',
      generatedArtifacts: regOut.artifacts,
    };
  }

  return {
    gateResult: GateResult.parse({
      gate: 'G4_REGRESSION',
      outcome: 'PASS',
      startedAt,
      endedAt: nowIso(endedMs),
      durationMs: Math.max(0, endedMs - startedMs),
      summary: `All ${String(regOut.executed.length)} regression command(s) passed with zero regressions.`,
      evidenceRefs: regOut.artifacts.map((a) => a.id),
      metrics: {
        regressionCommandsRun: regOut.executed.length,
      },
    }),
    nonRetriable: false,
    errorCode: null,
    generatedArtifacts: regOut.artifacts,
  };
}

/**
 * Gate 5 — `G5_SECURITY_SCAN` (100% deterministic, risk-tiered per `SECURITY_CONTROLS_SPEC.md` §16):
 * Scans modified/added worktree files, agent output, and requested permissions for:
 * - HIGH/MEDIUM confidence secrets (`scanForSecrets` -> `E_SECRET_DETECTED`)
 * - OS security-weakening commands (`detectOsWeakeningPatterns`)
 * - Dangerous shell/eval patterns (`shell: true`, `eval()`, `new Function()`, pipe-to-shell)
 * - Unscoped CI workflow, Git hook, `package.json` lifecycle script, or `.npmrc` registry mutations
 * - Prompt-injection / hidden Unicode markers (`detectPromptInjectionSignals`, blocking at HIGH/CRITICAL)
 * - Ungranted task permissions (`evaluatePermissionGrant` -> `E_PERMISSION_DENIED`)
 */
export async function evaluateGate5SecurityScan(
  input: Gate5Input,
): Promise<GateEvaluationResult> {
  const startedMs = Date.now();
  const startedAt = nowIso(startedMs);
  const { task } = input;
  const riskTier = task.spec.riskTier;
  const riskNum = RISK_ORDINAL[riskTier];

  const findings: SecurityFinding[] = [];
  let nonRetriable = false;
  let errorCode: ErrorCode | null = null;

  // 1. Verify requested task permissions against granted/approved permissions (`S8` / `SC-SKILL-02`)
  const grantedList: readonly Permission[] = input.grantedPermissions;
  for (const perm of task.spec.permissions) {
    const permCheck = evaluatePermissionGrant({
      requested: perm,
      granted: grantedList,
      approvedPermissions: input.approvedPermissions,
    });
    if (!permCheck.ok) {
      findings.push(
        SecurityFinding.parse({
          ruleId: 'G5-PERM-01',
          severity: 'CRITICAL',
          blocking: true,
          path: null,
          line: null,
          evidenceRedacted: `Permission '${perm}' denied (${permCheck.error.code}).`.slice(0, 200),
        }),
      );
      nonRetriable = true;
      errorCode = errorCode ?? permCheck.error.code;
    }
  }

  // 2. Scan modified / added files inside worktree
  const changedFiles = input.diffEvidence?.files ?? [];
  for (const file of changedFiles) {
    if (file.status === 'DELETED') continue;

    // Validate path fits RepoRelativePath before attaching to SecurityFinding
    const relPath = file.path.replace(/\\/g, '/');
    const readRes = safeReadFileInside(input.worktreePath, relPath, {
      maxBytes: 2 * 1024 * 1024,
    });
    if (!readRes.ok) {
      if (readRes.error.code === 'E_PATH_ESCAPE') {
        findings.push(
          SecurityFinding.parse({
            ruleId: 'SC-LINK-04',
            severity: 'CRITICAL',
            blocking: true,
            path: null,
            line: null,
            evidenceRedacted: redactSecrets(readRes.error.message).text.slice(0, 200),
          }),
        );
        nonRetriable = true;
        errorCode = 'E_PATH_ESCAPE';
      }
      continue;
    }

    const content = readRes.value.toString('utf8');

    // 2a. Secret scan (`SC-SECRET-05`)
    const secretHits = scanForSecrets(content, {
      includePlaceholders: false,
      includeMediumConfidence: true,
      registry: input.secretRegistry,
    });
    for (const hit of secretHits) {
      const isHigh = hit.confidence === 'HIGH';
      const blocks = isHigh || riskTier === 'CRITICAL';
      findings.push(
        SecurityFinding.parse({
          ruleId: hit.ruleId,
          severity: isHigh ? 'CRITICAL' : 'MEDIUM',
          blocking: blocks,
          path: relPath,
          line: hit.line,
          evidenceRedacted: `Detected ${hit.confidence}-confidence ${hit.type} secret (fingerprint=${hit.fingerprint}).`.slice(
            0,
            200,
          ),
        }),
      );
      if (blocks) {
        nonRetriable = true;
        errorCode = 'E_SECRET_DETECTED';
      }
    }

    // 2b. OS security-weakening scan (`SC-PROC-05`)
    for (const osHit of detectOsWeakeningPatterns(content)) {
      findings.push(
        SecurityFinding.parse({
          ruleId: osHit.ruleId,
          severity: 'CRITICAL',
          blocking: true,
          path: relPath,
          line: osHit.line,
          evidenceRedacted: osHit.description.slice(0, 200),
        }),
      );
      nonRetriable = true;
      errorCode = errorCode ?? 'E_PERMISSION_DENIED';
    }

    // 2c. Prompt injection / hidden Unicode scan (`SC-PI-06`)
    for (const piHit of detectPromptInjectionSignals(content)) {
      const blocks = riskNum >= RISK_ORDINAL.HIGH;
      findings.push(
        SecurityFinding.parse({
          ruleId: piHit.ruleId,
          severity: 'MEDIUM',
          blocking: blocks,
          path: relPath,
          line: piHit.line,
          evidenceRedacted: piHit.description.slice(0, 200),
        }),
      );
    }

    // 2d. Added-line dangerous code / lifecycle / CI / hook scan (`SECURITY_CONTROLS_SPEC.md` §16)
    const patchLines = file.patchRedacted.split(/\r?\n/);
    let patchLineIdx = 0;
    for (const rawLine of patchLines) {
      patchLineIdx += 1;
      if (!rawLine.startsWith('+') || rawLine.startsWith('+++')) continue;
      const addedLine = rawLine.slice(1);

      for (const rule of DANGEROUS_CODE_RULES) {
        if (rule.re.test(addedLine)) {
          const blocks = riskNum >= RISK_ORDINAL.MEDIUM;
          findings.push(
            SecurityFinding.parse({
              ruleId: rule.ruleId,
              severity: 'HIGH',
              blocking: blocks,
              path: relPath,
              line: patchLineIdx,
              evidenceRedacted: `${rule.description}: ${redactSecrets(addedLine.trim()).text}`.slice(0, 200),
            }),
          );
        }
      }

      if (relPath.endsWith('package.json') && LIFECYCLE_SCRIPT_RE.test(addedLine)) {
        findings.push(
          SecurityFinding.parse({
            ruleId: 'G5-SUPPLY-01',
            severity: 'HIGH',
            blocking: true,
            path: relPath,
            line: patchLineIdx,
            evidenceRedacted: 'Added npm lifecycle script (preinstall/install/postinstall/prepare) requires explicit human approval.',
          }),
        );
      }

      if (relPath.endsWith('.npmrc') && NPMRC_REGISTRY_RE.test(addedLine)) {
        findings.push(
          SecurityFinding.parse({
            ruleId: 'G5-SUPPLY-02',
            severity: 'HIGH',
            blocking: true,
            path: relPath,
            line: patchLineIdx,
            evidenceRedacted: 'Modified .npmrc package registry configuration.',
          }),
        );
      }
    }

    if (CI_OR_HOOK_PATH_RE.test(relPath)) {
      findings.push(
        SecurityFinding.parse({
          ruleId: 'G5-CI-HOOK-01',
          severity: 'HIGH',
          blocking: true,
          path: relPath,
          line: null,
          evidenceRedacted: `Modified CI workflow or Git hook '${relPath}'.`,
        }),
      );
    }
  }

  // 3. Also scan raw agentFinalMessage if provided for leaked secrets
  if (input.agentFinalMessage) {
    const msgSecrets = scanForSecrets(input.agentFinalMessage, {
      includePlaceholders: false,
      includeMediumConfidence: false,
      registry: input.secretRegistry,
    });
    for (const hit of msgSecrets) {
      findings.push(
        SecurityFinding.parse({
          ruleId: hit.ruleId,
          severity: 'CRITICAL',
          blocking: true,
          path: null,
          line: hit.line,
          evidenceRedacted: `Agent final message leaked HIGH-confidence ${hit.type} secret (fingerprint=${hit.fingerprint}).`.slice(
            0,
            200,
          ),
        }),
      );
      nonRetriable = true;
      errorCode = 'E_SECRET_DETECTED';
    }
  }

  const blockingFindings = findings.filter((f) => f.blocking);
  const endedMs = Date.now();

  if (blockingFindings.length > 0) {
    return {
      gateResult: GateResult.parse({
        gate: 'G5_SECURITY_SCAN',
        outcome: 'FAIL',
        startedAt,
        endedAt: nowIso(endedMs),
        durationMs: Math.max(0, endedMs - startedMs),
        summary: `Security scan blocked ${String(blockingFindings.length)} finding(s) at riskTier=${riskTier}: ${blockingFindings.map((f) => `[${f.ruleId}:${f.severity}]`).join(', ')}`.slice(
          0,
          2000,
        ),
        evidenceRefs: [],
        securityFindings: findings,
        metrics: {
          totalFindings: findings.length,
          blockingFindings: blockingFindings.length,
        },
      }),
      nonRetriable,
      errorCode: errorCode ?? 'E_PERMISSION_DENIED',
      generatedArtifacts: [],
    };
  }

  return {
    gateResult: GateResult.parse({
      gate: 'G5_SECURITY_SCAN',
      outcome: 'PASS',
      startedAt,
      endedAt: nowIso(endedMs),
      durationMs: Math.max(0, endedMs - startedMs),
      summary: `Risk-tiered security scan passed (riskTier=${riskTier}, blockingFindings=0, advisoryFindings=${String(findings.length)}).`,
      evidenceRefs: [],
      securityFindings: findings,
      metrics: {
        totalFindings: findings.length,
        blockingFindings: 0,
      },
    }),
    nonRetriable: false,
    errorCode: null,
    generatedArtifacts: [],
  };
}
