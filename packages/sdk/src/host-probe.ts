/**
 * Apache-2.0 — NexaForge Unified Adapter SDK (@nexaforge/sdk)
 * Real, shell-free host AI CLI discovery & health prober for Wave 1 `doctor`, `agents list`, and `agents check`.
 */
import os from 'node:os';
import {
  DiscoveryResult,
  HealthStatus,
  nowIso,
  ok,
  type AdapterId,
  type AgentAdapter,
  type CapabilityReport,
  type ExecuteTaskRequest,
  type ExecutionHandle,
  type NexaError,
  type OutputChunk,
  type Result,
  type SessionHandle,
  type StartSessionRequest,
  type UsageRecord,
  type ValidatedAdapterConfig,
  ValidatedAdapterConfig as ValidatedAdapterConfigSchema,
  createNexaError,
  err,
} from '@nexaforge/contracts';
import { resolveExecutable, safeSpawn, stripControlSequences } from '@nexaforge/security';
import { buildCapabilityReport, Unsupported } from './helpers.js';
import type { HostCliDescriptor, HostCliProbeResult } from './types.js';

export const HOST_CLI_DESCRIPTORS: readonly HostCliDescriptor[] = [
  {
    adapterId: 'codex',
    displayName: 'OpenAI Codex CLI',
    provider: 'openai',
    tier: 'CLOUD_CLI',
    win32Candidates: ['codex.exe', 'codex.cmd', 'codex'],
    posixCandidates: ['codex'],
    versionArgs: ['--version'],
    networkEgress: 'PROVIDER_API',
  },
  {
    adapterId: 'antigravity',
    displayName: 'Google Antigravity CLI (agy)',
    provider: 'google',
    tier: 'CLOUD_CLI',
    win32Candidates: ['agy.exe', 'agy.cmd', 'agy'],
    posixCandidates: ['agy'],
    versionArgs: ['--version'],
    networkEgress: 'PROVIDER_API',
  },
  {
    adapterId: 'claude-code',
    displayName: 'Anthropic Claude Code CLI',
    provider: 'anthropic',
    tier: 'CLOUD_CLI',
    win32Candidates: ['claude.exe', 'claude.cmd', 'claude'],
    posixCandidates: ['claude'],
    versionArgs: ['--version'],
    networkEgress: 'PROVIDER_API',
  },
  {
    adapterId: 'gemini',
    displayName: 'Google Gemini CLI',
    provider: 'google',
    tier: 'CLOUD_CLI',
    win32Candidates: ['gemini.exe', 'gemini.cmd', 'gemini'],
    posixCandidates: ['gemini'],
    versionArgs: ['--version'],
    networkEgress: 'PROVIDER_API',
  },
  {
    adapterId: 'opencode',
    displayName: 'OpenCode CLI',
    provider: 'opencode',
    tier: 'CLOUD_CLI',
    win32Candidates: ['opencode.exe', 'opencode.cmd', 'opencode'],
    posixCandidates: ['opencode'],
    versionArgs: ['--version'],
    networkEgress: 'PROVIDER_API',
  },
  {
    adapterId: 'cursor',
    displayName: 'Cursor Agent CLI',
    provider: 'cursor',
    tier: 'CLOUD_CLI',
    win32Candidates: ['cursor-agent.exe', 'cursor-agent.cmd', 'cursor.exe', 'cursor.cmd'],
    posixCandidates: ['cursor-agent', 'cursor'],
    versionArgs: ['--version'],
    networkEgress: 'PROVIDER_API',
  },
  {
    adapterId: 'ollama',
    displayName: 'Ollama Local Runtime',
    provider: 'ollama',
    tier: 'LOCAL_RUNTIME',
    win32Candidates: ['ollama.exe', 'ollama'],
    posixCandidates: ['ollama'],
    versionArgs: ['--version'],
    networkEgress: 'NONE',
  },
] as const;

export function getHostCliDescriptor(
  adapterId: Exclude<AdapterId, 'mock'>,
): HostCliDescriptor | undefined {
  return HOST_CLI_DESCRIPTORS.find((d) => d.adapterId === adapterId);
}

function extractCleanVersionLine(rawOutput: string): string | null {
  const cleaned = stripControlSequences(rawOutput).trim();
  if (!cleaned) return null;
  const firstLine = cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return firstLine ? firstLine.slice(0, 120) : null;
}

export interface ProbeCliOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly timeoutMs?: number;
  readonly probeDir?: string;
}

export async function runVersionProbe(
  binaryCandidates: readonly string[],
  versionArgs: readonly string[],
  opts: ProbeCliOptions = {},
): Promise<{
  readonly found: boolean;
  readonly executablePath: string | null;
  readonly version: string | null;
  readonly detail: string;
}> {
  const platform = opts.platform ?? process.platform;
  const timeoutMs = opts.timeoutMs ?? 4_000;
  const probeDir = opts.probeDir ?? os.tmpdir();

  for (const candidate of binaryCandidates) {
    if (candidate.toLowerCase().endsWith('.ps1')) {
      continue;
    }
    const baseName = candidate.replace(/\.(exe|cmd|bat)$/i, '');
    const resolved = resolveExecutable(candidate, {
      allowedBinaries: [baseName, candidate],
      allowCmdFallback: true,
      ...(opts.env ? { env: opts.env } : {}),
      platform,
    });
    if (!resolved.ok) {
      continue;
    }

    const spawned = safeSpawn({
      binary: baseName,
      resolvedExecutable: resolved.value,
      args: versionArgs,
      cwd: probeDir,
      allowedBinaries: [baseName, candidate],
      allowCmdFallback: true,
      ...(opts.env ? { baseEnv: opts.env } : {}),
    });
    if (!spawned.ok) {
      return {
        found: true,
        executablePath: resolved.value.originalResolvedPath,
        version: null,
        detail: `Resolved at ${resolved.value.originalResolvedPath} (${spawned.error.message})`,
      };
    }

    const versionOutcome = await new Promise<{
      readonly exitCode: number | null;
      readonly combined: string;
      readonly timedOut: boolean;
    }>((resolve) => {
      const chunks: string[] = [];
      let finished = false;
      const timer = setTimeout(() => {
        if (!finished) {
          finished = true;
          void spawned.value.terminate({ graceful: false, graceMs: 250 });
          resolve({ exitCode: null, combined: chunks.join(''), timedOut: true });
        }
      }, timeoutMs);

      spawned.value.child.stdout.on('data', (buf: Buffer) => {
        if (chunks.length < 16) chunks.push(buf.toString('utf8'));
      });
      spawned.value.child.stderr.on('data', (buf: Buffer) => {
        if (chunks.length < 16) chunks.push(buf.toString('utf8'));
      });
      spawned.value.child.on('error', () => {
        if (!finished) {
          finished = true;
          clearTimeout(timer);
          resolve({ exitCode: 1, combined: chunks.join(''), timedOut: false });
        }
      });
      spawned.value.child.on('close', (code) => {
        if (!finished) {
          finished = true;
          clearTimeout(timer);
          resolve({ exitCode: code, combined: chunks.join(''), timedOut: false });
        }
      });
    });

    const versionStr = extractCleanVersionLine(versionOutcome.combined);
    return {
      found: true,
      executablePath: resolved.value.originalResolvedPath,
      version: versionStr,
      detail: versionOutcome.timedOut
        ? `Found at ${resolved.value.originalResolvedPath} (version probe timed out)`
        : versionStr
          ? `${versionStr} (${resolved.value.originalResolvedPath})`
          : `Found at ${resolved.value.originalResolvedPath}`,
    };
  }

  return {
    found: false,
    executablePath: null,
    version: null,
    detail: 'NOT_FOUND',
  };
}

export async function probeHostAgentCli(
  descriptor: HostCliDescriptor,
  opts: ProbeCliOptions = {},
): Promise<HostCliProbeResult> {
  const platform = opts.platform ?? process.platform;
  const candidates =
    platform === 'win32' ? descriptor.win32Candidates : descriptor.posixCandidates;
  const res = await runVersionProbe(candidates, descriptor.versionArgs, opts);
  return {
    adapterId: descriptor.adapterId,
    displayName: descriptor.displayName,
    provider: descriptor.provider,
    tier: descriptor.tier,
    installed: res.found,
    executablePath: res.executablePath,
    version: res.version,
    detail: res.detail,
  };
}

export async function probeAllHostAgentClis(
  opts: ProbeCliOptions = {},
): Promise<readonly HostCliProbeResult[]> {
  return Promise.all(HOST_CLI_DESCRIPTORS.map((desc) => probeHostAgentCli(desc, opts)));
}

/**
 * Wave 1 discovery-capable host adapter wrapper for external CLIs.
 * Performs 100% real `discover()`, `validateConfig()`, `reportCapabilities()`, and `getHealthStatus()`,
 * while returning explicit `E_ADAPTER_UNSUPPORTED` on Wave 3 execution methods rather than faking execution.
 */
export class ExternalCliDiscoveryAdapter implements AgentAdapter {
  public readonly id: Exclude<AdapterId, 'mock'>;
  private readonly descriptor: HostCliDescriptor;
  private readonly probeOptions: ProbeCliOptions;

  public constructor(descriptor: HostCliDescriptor, probeOptions: ProbeCliOptions = {}) {
    this.id = descriptor.adapterId;
    this.descriptor = descriptor;
    this.probeOptions = probeOptions;
  }

  public async discover(): Promise<Result<DiscoveryResult, NexaError>> {
    const probed = await probeHostAgentCli(this.descriptor, this.probeOptions);
    return ok(
      DiscoveryResult.parse({
        installed: probed.installed,
        executablePath: probed.executablePath,
        toolVersion: probed.version,
        authState: 'UNKNOWN',
      }),
    );
  }

  public validateConfig(settings: unknown): Result<ValidatedAdapterConfig, NexaError> {
    if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) {
      return err(
        createNexaError(
          'E_VALIDATION',
          `Settings for adapter '${this.id}' must be a plain JSON object`,
          { retriable: false, details: { adapterId: this.id } },
        ),
      );
    }
    return ok(
      ValidatedAdapterConfigSchema.parse({
        adapterId: this.id,
        normalizedSettings: { ...(settings as Record<string, unknown>) },
        warnings: [],
      }),
    );
  }

  public async startSession(_req: StartSessionRequest): Promise<Result<SessionHandle, NexaError>> {
    return Unsupported('nonInteractiveExecution', this.id);
  }

  public async executeTask(
    _session: SessionHandle,
    _req: ExecuteTaskRequest,
  ): Promise<Result<ExecutionHandle, NexaError>> {
    return Unsupported('nonInteractiveExecution', this.id);
  }

  public async *streamOutput(_exec: ExecutionHandle): AsyncIterable<OutputChunk> {
    // Empty async generator when execution is unsupported in Wave 1 discovery wrapper
  }

  public async cancelExecution(
    _exec: ExecutionHandle,
    _opts: { graceful: boolean; graceMs: number },
  ): Promise<Result<{ terminated: boolean; killedPids: number[]; method: string }, NexaError>> {
    return Unsupported('cancellation', this.id);
  }

  public async collectArtifacts(
    _exec: ExecutionHandle,
  ): Promise<Result<readonly never[], NexaError>> {
    return Unsupported('artifactCollection', this.id);
  }

  public async reportCapabilities(): Promise<CapabilityReport> {
    const probed = await probeHostAgentCli(this.descriptor, this.probeOptions);
    return buildCapabilityReport({
      adapterId: this.id,
      adapterVersion: '0.1.0',
      toolVersion: probed.version,
      networkEgress: this.descriptor.networkEgress,
      defaultStatus: 'UNVERIFIED',
      defaultNote: 'Wave 1 discovery wrapper; full execution adapter scheduled for Wave 3.',
      capabilities: {
        healthCheck: {
          status: 'SUPPORTED',
          note: 'Real binary discovery and --version health probe supported.',
        },
      },
    });
  }

  public async getUsage(_exec: ExecutionHandle): Promise<Result<UsageRecord, NexaError>> {
    return Unsupported('usageReporting', this.id);
  }

  public async getHealthStatus(): Promise<HealthStatus> {
    const probed = await probeHostAgentCli(this.descriptor, this.probeOptions);
    if (!probed.installed) {
      return HealthStatus.parse({
        status: 'UNAVAILABLE',
        reasons: [`Executable for '${this.descriptor.displayName}' not found on PATH`],
        quota: { state: 'UNKNOWN', resetsAt: null },
        checkedAt: nowIso(),
      });
    }
    return HealthStatus.parse({
      status: 'HEALTHY',
      reasons: probed.version ? [`Detected ${probed.version}`] : ['Executable located on PATH'],
      quota: { state: 'UNKNOWN', resetsAt: null },
      checkedAt: nowIso(),
    });
  }
}

export function createHostDiscoveryAdapters(
  opts: ProbeCliOptions = {},
): readonly ExternalCliDiscoveryAdapter[] {
  return HOST_CLI_DESCRIPTORS.map((desc) => new ExternalCliDiscoveryAdapter(desc, opts));
}
