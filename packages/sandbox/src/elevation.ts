// SPDX-License-Identifier: Apache-2.0
import { execFile } from 'node:child_process';
import { createNexaError, err, ok, type NexaError, type Result } from '@nexaforge/contracts';
import { resolveSystem32Exe } from './win-paths.js';

export interface ElevationStatus {
  readonly elevated: boolean;
  readonly platform: NodeJS.Platform;
  readonly method: 'win32-whoami-groups' | 'posix-uid' | 'fallback';
  readonly mandatoryLabel: string | null;
  readonly warning: string | null;
}

export interface CheckElevationOptions {
  readonly platformOverride?: NodeJS.Platform;
  readonly execWhoamiGroupsOverride?: () => Promise<string>;
  readonly getUidOverride?: () => number | undefined;
  readonly getEuidOverride?: () => number | undefined;
}

const WIN_SYSTEM_MANDATORY_SID = 'S-1-16-16384';
const WIN_HIGH_MANDATORY_SID = 'S-1-16-12288';
const WIN_MEDIUM_PLUS_MANDATORY_SID = 'S-1-16-8448';
const WIN_MEDIUM_MANDATORY_SID = 'S-1-16-8192';
const WIN_LOW_MANDATORY_SID = 'S-1-16-4096';

/**
 * Pure parser for `whoami.exe /groups` output (`SC-PROC-03`).
 * Detects High (`S-1-16-12288`) or System (`S-1-16-16384`) integrity labels.
 */
export function parseWindowsWhoamiGroups(output: string): {
  readonly elevated: boolean;
  readonly mandatoryLabel: string | null;
} {
  if (output.includes(WIN_SYSTEM_MANDATORY_SID)) {
    return { elevated: true, mandatoryLabel: WIN_SYSTEM_MANDATORY_SID };
  }
  if (output.includes(WIN_HIGH_MANDATORY_SID)) {
    return { elevated: true, mandatoryLabel: WIN_HIGH_MANDATORY_SID };
  }
  if (output.includes(WIN_MEDIUM_PLUS_MANDATORY_SID)) {
    return { elevated: false, mandatoryLabel: WIN_MEDIUM_PLUS_MANDATORY_SID };
  }
  if (output.includes(WIN_MEDIUM_MANDATORY_SID)) {
    return { elevated: false, mandatoryLabel: WIN_MEDIUM_MANDATORY_SID };
  }
  if (output.includes(WIN_LOW_MANDATORY_SID)) {
    return { elevated: false, mandatoryLabel: WIN_LOW_MANDATORY_SID };
  }
  return { elevated: false, mandatoryLabel: null };
}

function runWindowsWhoamiGroups(): Promise<string> {
  const whoamiExe = resolveSystem32Exe('whoami.exe');
  return new Promise<string>((resolve, reject) => {
    execFile(
      whoamiExe,
      ['/groups'],
      {
        shell: false,
        windowsHide: true,
        timeout: 5_000,
        maxBuffer: 1_048_576,
      },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(String(stdout));
      },
    );
  });
}

/**
 * Checks whether the current process runs with Administrator / root privileges (`SC-PROC-03`).
 * NexaForge NEVER requests elevation and warns/blocks elevated agent execution.
 */
export async function checkElevationStatus(
  opts?: CheckElevationOptions,
): Promise<ElevationStatus> {
  const platform = opts?.platformOverride ?? process.platform;

  if (platform === 'win32') {
    try {
      const raw = opts?.execWhoamiGroupsOverride
        ? await opts.execWhoamiGroupsOverride()
        : await runWindowsWhoamiGroups();
      const parsed = parseWindowsWhoamiGroups(raw);
      return {
        elevated: parsed.elevated,
        platform,
        method: 'win32-whoami-groups',
        mandatoryLabel: parsed.mandatoryLabel,
        warning: parsed.elevated
          ? 'Process is running with elevated Administrator/System integrity; run NexaForge as a standard non-elevated user.'
          : null,
      };
    } catch {
      return {
        elevated: false,
        platform,
        method: 'fallback',
        mandatoryLabel: null,
        warning: 'Could not verify Windows mandatory integrity label via whoami.exe.',
      };
    }
  }

  const uid = opts?.getUidOverride ? opts.getUidOverride() : process.getuid?.();
  const euid = opts?.getEuidOverride ? opts.getEuidOverride() : process.geteuid?.();
  if (uid !== undefined || euid !== undefined) {
    const elevated = uid === 0 || euid === 0;
    return {
      elevated,
      platform,
      method: 'posix-uid',
      mandatoryLabel: elevated ? 'uid=0' : `uid=${String(euid ?? uid)}`,
      warning: elevated
        ? 'Process is running as root (uid 0); run NexaForge as a standard non-root user.'
        : null,
    };
  }

  return {
    elevated: false,
    platform,
    method: 'fallback',
    mandatoryLabel: null,
    warning: null,
  };
}

/**
 * Enforces `SC-PROC-03`: refuses agent task execution when the host process is elevated.
 */
export async function assertNotElevated(
  opts?: CheckElevationOptions,
): Promise<Result<ElevationStatus, NexaError>> {
  const status = await checkElevationStatus(opts);
  if (status.elevated) {
    return err(
      createNexaError(
        'E_PERMISSION_DENIED',
        'Run NexaForge as a normal non-elevated user; elevated agent execution is prohibited (SC-PROC-03).',
        {
          retriable: false,
          details: {
            platform: status.platform,
            method: status.method,
            mandatoryLabel: status.mandatoryLabel,
          },
        },
      ),
    );
  }
  return ok(status);
}
