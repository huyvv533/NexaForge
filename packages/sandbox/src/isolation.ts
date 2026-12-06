// SPDX-License-Identifier: Apache-2.0
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { IsolationMetadata, IsolationTier } from '@nexaforge/contracts';

export interface ContainerRuntimeProbe {
  readonly available: boolean;
  readonly engine: 'docker' | 'podman' | null;
  readonly executablePath: string | null;
  readonly version: string | null;
  readonly daemonResponsive: boolean;
  readonly reason: string | null;
}

export interface ProbeContainerOptions {
  readonly findExecutableOverride?: (engine: 'docker' | 'podman') => string | null;
  readonly platformOverride?: NodeJS.Platform;
  readonly probeCommandOverride?: (
    engine: 'docker' | 'podman',
    args: readonly string[],
  ) => Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;
}

type ProbeResult = { readonly exitCode: number; readonly stdout: string; readonly stderr: string };

function findExecutableInSystemPath(baseName: 'docker' | 'podman'): string | null {
  // Node's `process.env` is case-insensitive on Windows, so `PATH` also covers `Path`.
  const rawPath = process.env['PATH'] ?? '';
  const suffixes = process.platform === 'win32' ? ['.exe'] : [''];
  for (const entry of rawPath.split(path.delimiter).map((e) => e.trim())) {
    if (!path.isAbsolute(entry)) {
      continue;
    }
    for (const suffix of suffixes) {
      const candidate = path.join(entry, `${baseName}${suffix}`);
      if (fs.existsSync(candidate)) {
        return fs.realpathSync.native(candidate);
      }
    }
  }
  return null;
}

function execProbe(executablePath: string, args: readonly string[]): Promise<ProbeResult> {
  return new Promise((resolve) => {
    execFile(
      executablePath,
      [...args],
      { shell: false, windowsHide: true, timeout: 3_000, maxBuffer: 262_144 },
      (error, stdout, stderr) => {
        resolve({
          // A spawn failure (`ENOENT`, string code) or timeout counts as a failed probe (exit 1).
          exitCode: error === null ? 0 : typeof error.code === 'number' ? error.code : 1,
          stdout: String(stdout).trim(),
          stderr: String(stderr).trim(),
        });
      },
    );
  });
}

/**
 * Honestly probes whether an OCI container runtime (`docker` or `podman`) is installed
 * and responsive on the host (`SC-SBX-01`, `SC-SBX-03`). Never fakes availability.
 */
export async function probeContainerRuntime(
  opts?: ProbeContainerOptions,
): Promise<ContainerRuntimeProbe> {
  const platform = opts?.platformOverride ?? process.platform;
  const locate = opts?.findExecutableOverride ?? findExecutableInSystemPath;
  const override = opts?.probeCommandOverride;

  for (const engine of ['docker', 'podman'] as const) {
    let executablePath: string = engine;
    let run: (args: readonly string[]) => Promise<ProbeResult>;
    if (override !== undefined) {
      run = (args) => override(engine, args);
    } else {
      const exe = locate(engine);
      // Docker/Podman Desktop ship native `.exe` binaries; `.cmd` shims cannot be spawned without a
      // shell since CVE-2024-27980, and NexaForge never uses one (`SC-CMD-01`).
      if (exe === null || (platform === 'win32' && !exe.toLowerCase().endsWith('.exe'))) {
        continue;
      }
      executablePath = exe;
      run = (args) => execProbe(exe, args);
    }

    const verRes = await run(['--version']);
    if (verRes.exitCode !== 0) {
      continue;
    }
    const infoRes = await run(['info', '--format', '{{.ServerVersion}}']);
    const daemonResponsive = infoRes.exitCode === 0;
    return {
      available: daemonResponsive,
      engine,
      executablePath,
      version: verRes.stdout.length > 0 ? verRes.stdout : null,
      daemonResponsive,
      reason: daemonResponsive
        ? null
        : `${engine} CLI found at ${executablePath}, but the daemon/runtime did not respond (exit ${String(infoRes.exitCode)}).`,
    };
  }

  return {
    available: false,
    engine: null,
    executablePath: null,
    version: null,
    daemonResponsive: false,
    reason: 'Neither docker nor podman executable was found in system PATH.',
  };
}

/**
 * Returns truthful `IsolationMetadata` (`SC-SBX-01..03`).
 * CRITICAL ARCHITECTURAL INVARIANT: `T0_WORKTREE` and `T1_RESTRICTED_ENV` ALWAYS report
 * `isSecuritySandbox: false`, `preventiveFilesystemIsolation: false`, and `preventiveNetworkIsolation: false`.
 */
export function getIsolationMetadata(
  tier: IsolationTier = 'T1_RESTRICTED_ENV',
  containerProbe?: ContainerRuntimeProbe,
): IsolationMetadata {
  switch (tier) {
    case 'T0_WORKTREE':
      return {
        tier: 'T0_WORKTREE',
        isSecuritySandbox: false,
        preventiveFilesystemIsolation: false,
        preventiveNetworkIsolation: false,
        warning:
          'Git worktree provides working-copy separation ONLY, NOT a security sandbox. Out-of-scope repository edits are detected post-run (Gate 2) and refused before landing.',
      };
    case 'T1_RESTRICTED_ENV':
      return {
        tier: 'T1_RESTRICTED_ENV',
        isSecuritySandbox: false,
        preventiveFilesystemIsolation: false,
        preventiveNetworkIsolation: false,
        warning:
          'Restricted-env worktree mode enforces env/binary allowlists and process-tree cleanup, NOT OS filesystem or network sandboxing. Out-of-scope repo edits are blocked at Gate 2.',
      };
    case 'T2_CONTAINER':
      // Wave 1 ships the runtime PROBE only; the container execution runner lands in a later wave.
      // Until then T2 never claims a boundary, and ProcessSupervisor refuses T2 instead of silently
      // running on the host (`SC-SBX-03`: no silent downgrade).
      return {
        tier: 'T2_CONTAINER',
        isSecuritySandbox: false,
        preventiveFilesystemIsolation: false,
        preventiveNetworkIsolation: false,
        warning: `T2_CONTAINER execution is not implemented in Wave 1 (container runtime: ${
          containerProbe === undefined
            ? 'unprobed'
            : containerProbe.available
              ? `${String(containerProbe.engine)} available`
              : 'unavailable'
        }). Tasks requesting T2 are refused, never downgraded.`,
      };
    case 'T3_OS_SANDBOX':
      return {
        tier: 'T3_OS_SANDBOX',
        isSecuritySandbox: false,
        preventiveFilesystemIsolation: false,
        preventiveNetworkIsolation: false,
        warning:
          'T3_OS_SANDBOX native OS profile helper is experimental and not enabled in Wave 1; select T2_CONTAINER for preventive containment.',
      };
  }
}
