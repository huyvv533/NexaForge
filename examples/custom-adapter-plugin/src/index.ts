// SPDX-License-Identifier: Apache-2.0
/**
 * Example External Third-Party AgentAdapter + Skill Plugin for NexaForge.
 *
 * Demonstrates Directive §17 Wave 5 Ecosystem Extensibility:
 * An external developer builds a complete 10-method `AgentAdapter` and a
 * SHA-256 checksum-pinned `Skill` package using ONLY public `@nexaforge/contracts`,
 * `@nexaforge/sdk`, and `@nexaforge/skills` APIs — with ZERO modifications to `@nexaforge/core`.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createNexaError,
  err,
  newId,
  nowIso,
  ok,
  ValidatedAdapterConfig,
  type AdapterId,
  type AgentAdapter,
  type ArtifactRef,
  type CancelResult,
  type CapabilityReport,
  type DiscoveryResult,
  type ExecuteTaskRequest,
  type ExecutionHandle,
  type HealthStatus,
  type NexaError,
  type OutputChunk,
  type Result,
  type SessionHandle,
  type StartSessionRequest,
  type UsageRecord,
} from '@nexaforge/contracts';
import {
  buildCapabilityReport,
  createOutputChunk,
  estimateUsageFromText,
  writeTextArtifact,
} from '@nexaforge/sdk';
import { buildSkillPackageDocument, type SkillPackageDocument } from '@nexaforge/skills';

const PLUGIN_START_TAG = '[CUSTOM_PLUGIN_ACTION]';
const PLUGIN_END_TAG = '[/CUSTOM_PLUGIN_ACTION]';

export interface CustomPluginFileDirective {
  readonly path: string;
  readonly content: string;
}

export interface CustomPluginDirective {
  readonly files?: readonly CustomPluginFileDirective[];
  readonly stdoutLines?: readonly string[];
  readonly finalSummary?: string;
  readonly delayMs?: number;
}

export function encodeCustomPluginDirective(directive: CustomPluginDirective): string {
  return `${PLUGIN_START_TAG}${JSON.stringify(directive)}${PLUGIN_END_TAG}`;
}

export function parseCustomPluginDirective(prompt: string): CustomPluginDirective | null {
  const startIdx = prompt.indexOf(PLUGIN_START_TAG);
  const endIdx = prompt.indexOf(PLUGIN_END_TAG);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    return null;
  }
  const raw = prompt.slice(startIdx + PLUGIN_START_TAG.length, endIdx).trim();
  try {
    return JSON.parse(raw) as CustomPluginDirective;
  } catch {
    return null;
  }
}

interface InternalSessionState {
  readonly handle: SessionHandle;
  readonly worktreePath: string;
  readonly grantedPermissions: readonly string[];
}

interface InternalExecutionState {
  readonly handle: ExecutionHandle;
  readonly session: InternalSessionState;
  readonly prompt: string;
  readonly child: ChildProcess;
  readonly artifactDir: string;
  readonly chunks: OutputChunk[];
  readonly donePromise: Promise<void>;
  stdoutText: string;
  stderrText: string;
  finalSummary: string;
  startedMs: number;
  endedMs: number | null;
  terminated: boolean;
}

export interface ExternalPluginAdapterOptions {
  readonly adapterSlot?: Exclude<AdapterId, 'mock'>;
  readonly vendorName?: string;
  readonly pluginVersion?: `${number}.${number}.${number}`;
  readonly artifactRootDir?: string;
}

const WORKER_SCRIPT = `
const fs = require('node:fs');
const path = require('node:path');

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { raw += c; });
process.stdin.on('end', async () => {
  const payload = JSON.parse(raw);
  const root = path.resolve(payload.worktreePath);
  if (payload.delayMs && payload.delayMs > 0) {
    process.stdout.write('external-plugin:running\\n');
    await new Promise((r) => setTimeout(r, payload.delayMs));
  }
  for (const line of payload.stdoutLines || []) {
    process.stdout.write(String(line) + '\\n');
  }
  for (const f of payload.files || []) {
    const resolved = path.resolve(root, f.path);
    const rel = path.relative(root, resolved);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      process.stderr.write('Path escape rejected: ' + f.path + '\\n');
      process.exit(3);
    }
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, f.content, 'utf8');
    process.stdout.write('wrote:' + f.path + '\\n');
  }
  process.stdout.write('summary:' + (payload.finalSummary || 'External plugin task complete') + '\\n');
});
`;

export class ExternalPluginAdapter implements AgentAdapter {
  public readonly id: AdapterId;
  private readonly vendorName: string;
  private readonly pluginVersion: `${number}.${number}.${number}`;
  private readonly artifactRootDir: string;
  private readonly sessions = new Map<string, InternalSessionState>();
  private readonly executions = new Map<string, InternalExecutionState>();

  public constructor(options?: ExternalPluginAdapterOptions) {
    this.id = options?.adapterSlot ?? 'opencode';
    this.vendorName = options?.vendorName ?? 'acme-external-plugin';
    this.pluginVersion = options?.pluginVersion ?? '1.0.0';
    this.artifactRootDir =
      options?.artifactRootDir ?? path.join(os.tmpdir(), 'nexaforge-custom-plugin-artifacts');
  }

  public async discover(): Promise<Result<DiscoveryResult, NexaError>> {
    return ok({
      installed: true,
      executablePath: process.execPath,
      toolVersion: `${this.vendorName}/${this.pluginVersion} (node ${process.version})`,
      authState: 'AUTHENTICATED',
    });
  }

  public validateConfig(settings: unknown): Result<ValidatedAdapterConfig, NexaError> {
    if (settings !== undefined && (settings === null || typeof settings !== 'object' || Array.isArray(settings))) {
      return err(
        createNexaError('E_VALIDATION', 'ExternalPluginAdapter settings must be a plain object', {
          retriable: false,
        }),
      );
    }
    const obj = (settings ?? {}) as Record<string, unknown>;
    if ('maxOutputChars' in obj && typeof obj['maxOutputChars'] !== 'number') {
      return err(
        createNexaError('E_VALIDATION', 'maxOutputChars must be a number when provided', {
          retriable: false,
        }),
      );
    }
    return ok(
      ValidatedAdapterConfig.parse({
        adapterId: this.id,
        normalizedSettings: { vendor: this.vendorName, ...obj },
        warnings: [],
      }),
    );
  }

  public async startSession(req: StartSessionRequest): Promise<Result<SessionHandle, NexaError>> {
    if (!fs.existsSync(req.worktreePath)) {
      return err(
        createNexaError('E_NOT_FOUND', `Worktree path does not exist: ${req.worktreePath}`, {
          retriable: false,
        }),
      );
    }
    const handle: SessionHandle = {
      sessionId: newId('sess'),
      adapterId: this.id,
      nativeSessionId: `${this.vendorName}-${Date.now()}`,
      startedAt: nowIso(),
    };
    this.sessions.set(handle.sessionId, {
      handle,
      worktreePath: req.worktreePath,
      grantedPermissions: req.grantedPermissions,
    });
    return ok(handle);
  }

  public async executeTask(
    session: SessionHandle,
    req: ExecuteTaskRequest,
  ): Promise<Result<ExecutionHandle, NexaError>> {
    const sessState = this.sessions.get(session.sessionId);
    if (!sessState) {
      return err(
        createNexaError('E_NOT_FOUND', `Unknown sessionId: ${session.sessionId}`, {
          retriable: false,
        }),
      );
    }
    if (req.outputSchemaPath !== null) {
      return err(
        createNexaError(
          'E_ADAPTER_UNSUPPORTED',
          `ExternalPluginAdapter (${this.id}) does not support structuredFinalOutput`,
          { retriable: false, details: { capability: 'structuredFinalOutput' } },
        ),
      );
    }

    const directive = this.deriveDirectiveFromPrompt(req.prompt, sessState.grantedPermissions);
    if (
      directive.files &&
      directive.files.length > 0 &&
      !sessState.grantedPermissions.includes('fs:write')
    ) {
      return err(
        createNexaError('E_PERMISSION_DENIED', 'ExternalPluginAdapter requires fs:write to write files', {
          retriable: false,
        }),
      );
    }

    const executionId = `exec_${newId('att')}`;
    const artifactDir = path.join(this.artifactRootDir, executionId);
    fs.mkdirSync(artifactDir, { recursive: true });

    const child = spawn(process.execPath, ['-e', WORKER_SCRIPT], {
      cwd: sessState.worktreePath,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const startedMs = Date.now();
    const startedIso = nowIso(startedMs);
    const execHandle: ExecutionHandle = {
      executionId,
      sessionId: session.sessionId,
      pid: child.pid ?? null,
      pidStartedAt: child.pid ? startedIso : null,
    };

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const state: InternalExecutionState = {
      handle: execHandle,
      session: sessState,
      prompt: req.prompt,
      child,
      artifactDir,
      chunks: [],
      donePromise,
      stdoutText: '',
      stderrText: '',
      finalSummary: directive.finalSummary ?? 'External plugin execution finished.',
      startedMs,
      endedMs: null,
      terminated: false,
    };

    let seq = 0;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      state.stdoutText += chunk;
      state.chunks.push(createOutputChunk(seq, 'stdout', chunk));
      seq += 1;
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      state.stderrText += chunk;
      state.chunks.push(createOutputChunk(seq, 'stderr', chunk));
      seq += 1;
    });

    child.on('error', () => {
      // Handled via close
    });
    child.on('close', () => {
      state.endedMs = Date.now();
      resolveDone();
    });

    child.stdin.end(
      JSON.stringify({
        worktreePath: sessState.worktreePath,
        files: directive.files ?? [],
        stdoutLines: directive.stdoutLines ?? [`[${this.vendorName}] Executing task deterministically`],
        finalSummary: state.finalSummary,
        delayMs: directive.delayMs ?? 0,
      }),
    );

    this.executions.set(executionId, state);
    return ok(execHandle);
  }

  public async *streamOutput(exec: ExecutionHandle): AsyncIterable<OutputChunk> {
    const state = this.executions.get(exec.executionId);
    if (!state) {
      return;
    }
    let cursor = 0;
    while (state.endedMs === null) {
      while (cursor < state.chunks.length) {
        const item = state.chunks[cursor];
        cursor += 1;
        if (item) yield item;
      }
      await Promise.race([
        state.donePromise,
        new Promise<void>((r) => setTimeout(r, 20)),
      ]);
    }
    while (cursor < state.chunks.length) {
      const item = state.chunks[cursor];
      cursor += 1;
      if (item) yield item;
    }
  }

  public async cancelExecution(
    exec: ExecutionHandle,
    _opts: { graceful: boolean; graceMs: number },
  ): Promise<Result<CancelResult, NexaError>> {
    const state = this.executions.get(exec.executionId);
    if (!state) {
      return err(
        createNexaError('E_NOT_FOUND', `Unknown executionId: ${exec.executionId}`, {
          retriable: false,
        }),
      );
    }
    const killedPids: number[] = [];
    if (state.endedMs === null && state.child.pid) {
      state.terminated = true;
      killedPids.push(state.child.pid);
      state.child.kill('SIGTERM');
      await state.donePromise;
    }
    return ok({
      terminated: true,
      killedPids,
      method: 'CHILD_KILL',
    });
  }

  public async collectArtifacts(
    exec: ExecutionHandle,
  ): Promise<Result<readonly ArtifactRef[], NexaError>> {
    const state = this.executions.get(exec.executionId);
    if (!state) {
      return err(
        createNexaError('E_NOT_FOUND', `Unknown executionId: ${exec.executionId}`, {
          retriable: false,
        }),
      );
    }
    await state.donePromise;
    const artifacts: ArtifactRef[] = [];
    const outArt = writeTextArtifact({
      artifactRootDir: state.artifactDir,
      relativeFileName: 'stdout.log',
      kind: 'STDOUT',
      content: state.stdoutText,
      trust: 'UNTRUSTED_AGENT_OUTPUT',
    });
    if (outArt.ok) artifacts.push(outArt.value);

    const errArt = writeTextArtifact({
      artifactRootDir: state.artifactDir,
      relativeFileName: 'stderr.log',
      kind: 'STDERR',
      content: state.stderrText,
      trust: 'UNTRUSTED_AGENT_OUTPUT',
    });
    if (errArt.ok) artifacts.push(errArt.value);

    const msgArt = writeTextArtifact({
      artifactRootDir: state.artifactDir,
      relativeFileName: 'final-message.txt',
      kind: 'FINAL_MESSAGE',
      content: state.finalSummary,
      trust: 'UNTRUSTED_AGENT_OUTPUT',
    });
    if (msgArt.ok) artifacts.push(msgArt.value);

    return ok(artifacts);
  }

  public async reportCapabilities(): Promise<CapabilityReport> {
    return buildCapabilityReport({
      adapterId: this.id,
      adapterVersion: this.pluginVersion,
      toolVersion: `${this.vendorName}/${this.pluginVersion}`,
      networkEgress: 'NONE',
      capabilities: {
        nonInteractiveExecution: { status: 'SUPPORTED', note: 'Node subprocess worker' },
        streamingOutput: { status: 'SUPPORTED', note: 'Live stdout/stderr chunk iterator' },
        structuredEvents: { status: 'PARTIAL', note: 'Line-oriented status stream' },
        cancellation: { status: 'SUPPORTED', note: 'SIGTERM child termination' },
        sessionResume: { status: 'UNSUPPORTED', note: 'Stateless external plugin' },
        modelSelection: { status: 'SUPPORTED', note: 'Plugin rulebook profile' },
        workingDirectory: { status: 'SUPPORTED', note: 'Worktree cwd confinement' },
        nativeSandbox: { status: 'UNSUPPORTED', note: 'Relies on NexaForge T1_RESTRICTED_ENV' },
        nativeWorktree: { status: 'UNSUPPORTED', note: 'Relies on @nexaforge/workspace' },
        toolPermissionControl: { status: 'SUPPORTED', note: 'Checks grantedPermissions' },
        structuredFinalOutput: { status: 'UNSUPPORTED', note: 'Plain text final summary' },
        usageReporting: { status: 'PARTIAL', note: 'Character-based token estimation' },
        costReporting: { status: 'UNSUPPORTED', note: 'Local deterministic plugin ($0)' },
        artifactCollection: { status: 'SUPPORTED', note: 'SHA-256 stdout/stderr/final-message' },
        healthCheck: { status: 'SUPPORTED', note: 'Local Node runtime check' },
        quotaReporting: { status: 'UNSUPPORTED', note: 'No remote API quota' },
      },
    });
  }

  public async getUsage(exec: ExecutionHandle): Promise<Result<UsageRecord, NexaError>> {
    const state = this.executions.get(exec.executionId);
    if (!state) {
      return err(
        createNexaError('E_NOT_FOUND', `Unknown executionId: ${exec.executionId}`, {
          retriable: false,
        }),
      );
    }
    await state.donePromise;
    const wallMs = Math.max(1, (state.endedMs ?? Date.now()) - state.startedMs);
    return ok(
      estimateUsageFromText({
        inputText: state.prompt,
        outputText: state.stdoutText,
        wallMs,
      }),
    );
  }

  public async getHealthStatus(): Promise<HealthStatus> {
    return {
      status: 'HEALTHY',
      reasons: [`${this.vendorName} local plugin active`],
      quota: { state: 'OK', resetsAt: null },
      checkedAt: nowIso(),
    };
  }

  private deriveDirectiveFromPrompt(
    prompt: string,
    grantedPermissions: readonly string[],
  ): CustomPluginDirective {
    const explicit = parseCustomPluginDirective(prompt);
    if (explicit) {
      return explicit;
    }
    // Fallback deterministic conventions for custom workflow nodes when no inline tag is present:
    if (grantedPermissions.includes('fs:write') && prompt.includes('RELEASE_NOTES.md')) {
      return {
        files: [
          {
            path: 'docs/RELEASE_NOTES.md',
            content:
              '# Release Notes (v1.0.0)\n\n- Verified via external custom NexaForge plugin workflow.\n',
          },
        ],
        stdoutLines: ['Generated docs/RELEASE_NOTES.md via ExternalPluginAdapter'],
        finalSummary: 'Generated docs/RELEASE_NOTES.md.',
      };
    }
    if (grantedPermissions.includes('fs:write') && prompt.includes('release-notes.smoke.test.mjs')) {
      return {
        files: [
          {
            path: 'test/release-notes.smoke.test.mjs',
            content:
              "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('release smoke check', () => {\n  assert.equal(2 + 2, 4);\n});\n",
          },
        ],
        stdoutLines: ['Generated test/release-notes.smoke.test.mjs via ExternalPluginAdapter'],
        finalSummary: 'Generated test/release-notes.smoke.test.mjs.',
      };
    }
    return {
      stdoutLines: ['Completed read-only external plugin analysis/review'],
      finalSummary: 'Read-only external plugin inspection passed.',
    };
  }
}

export function createExternalPluginAdapter(
  options?: ExternalPluginAdapterOptions,
): ExternalPluginAdapter {
  return new ExternalPluginAdapter(options);
}

/**
 * Materializes a valid, SHA-256 checksum-pinned external `Skill` directory
 * (`skill.json` + `PROMPT.md`) using public `@nexaforge/skills` APIs.
 */
export function materializeCustomPluginSkill(targetDir: string): {
  readonly skillDir: string;
  readonly document: SkillPackageDocument;
} {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const templatePromptPath = path.resolve(thisDir, '../skill/PROMPT.md');
  const promptContent = fs.existsSync(templatePromptPath)
    ? fs.readFileSync(templatePromptPath, 'utf8')
    : '# Custom Changelog Guardian\nModify only scoped release-notes files.\n';

  fs.mkdirSync(targetDir, { recursive: true });
  const promptDest = path.join(targetDir, 'PROMPT.md');
  fs.writeFileSync(promptDest, promptContent, 'utf8');

  const docRes = buildSkillPackageDocument({
    skillDir: targetDir,
    name: 'custom-changelog-guardian',
    version: '1.0.0',
    description: 'External plugin skill enforcing deterministic changelog & release-notes hygiene.',
    author: 'Acme External Plugin Team',
    license: 'Apache-2.0',
    trustTier: 'EXTERNAL_PINNED',
    capabilities: ['changelog-generation', 'release-hygiene'],
    supportedAgents: ['opencode', 'cursor', 'codex', 'mock'],
    permissions: ['fs:read', 'fs:write', 'proc:exec'],
    dependencies: [],
    preferredCategories: ['DOCUMENTATION'],
    entryPoint: 'PROMPT.md',
    includeFiles: ['PROMPT.md'],
  });
  if (!docRes.ok) {
    throw new Error(`Failed to build custom plugin skill document: ${docRes.error.message}`);
  }

  fs.writeFileSync(
    path.join(targetDir, 'skill.json'),
    `${JSON.stringify(docRes.value, null, 2)}\n`,
    'utf8',
  );
  return { skillDir: targetDir, document: docRes.value };
}
