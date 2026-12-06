// SPDX-License-Identifier: Apache-2.0
import path from 'node:path';
import { createNexaError, err, ok, type NexaError, type Result } from '@nexaforge/contracts';
import {
  assertSafeArg,
  resolveExecutable,
  type ResolvedExecutable,
} from '@nexaforge/security';

export type ChromiumBrowserKind = 'chrome' | 'edge' | 'chromium' | 'brave' | 'custom';

export const DESKTOP_ALLOWED_BROWSER_BINARIES = [
  'chrome',
  'msedge',
  'chromium',
  'chromium-browser',
  'brave',
  'brave-browser',
  'google-chrome',
  'google-chrome-stable',
  'microsoft-edge',
  'microsoft-edge-stable',
  'Google Chrome',
  'Microsoft Edge',
  'Chromium',
  'Brave Browser',
] as const;

export interface BrowserDiscoveryOptions {
  readonly preferredBrowser?: Exclude<ChromiumBrowserKind, 'custom'>;
  readonly explicitExecutablePath?: string;
  readonly excludedDirs?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
}

export interface DiscoveredChromiumBrowser {
  readonly kind: ChromiumBrowserKind;
  readonly displayName: string;
  readonly executablePath: string;
  readonly resolved: ResolvedExecutable;
}

interface CandidateSpec {
  readonly kind: Exclude<ChromiumBrowserKind, 'custom'>;
  readonly displayName: string;
  readonly target: string;
}

function uniqueTargets(specs: readonly CandidateSpec[]): readonly CandidateSpec[] {
  const seen = new Set<string>();
  const out: CandidateSpec[] = [];
  for (const spec of specs) {
    const key = `${spec.kind}::${spec.target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(spec);
  }
  return out;
}

export function buildBrowserCandidateSpecs(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
  preferredBrowser?: Exclude<ChromiumBrowserKind, 'custom'>,
): readonly CandidateSpec[] {
  const specs: CandidateSpec[] = [];

  if (platform === 'win32') {
    const programFiles = env['ProgramFiles'] ?? 'C:\\Program Files';
    const programFilesX86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    const localAppData = env['LOCALAPPDATA'];

    specs.push(
      {
        kind: 'chrome',
        displayName: 'Google Chrome',
        target: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      },
      {
        kind: 'chrome',
        displayName: 'Google Chrome',
        target: path.win32.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      },
      {
        kind: 'chrome',
        displayName: 'Google Chrome',
        target: path.win32.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      },
    );
    if (localAppData) {
      specs.push({
        kind: 'chrome',
        displayName: 'Google Chrome',
        target: path.win32.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      });
    }

    specs.push(
      {
        kind: 'edge',
        displayName: 'Microsoft Edge',
        target: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      },
      {
        kind: 'edge',
        displayName: 'Microsoft Edge',
        target: 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      },
      {
        kind: 'edge',
        displayName: 'Microsoft Edge',
        target: path.win32.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      },
      {
        kind: 'edge',
        displayName: 'Microsoft Edge',
        target: path.win32.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      },
    );
    if (localAppData) {
      specs.push({
        kind: 'edge',
        displayName: 'Microsoft Edge',
        target: path.win32.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      });
    }

    specs.push({
      kind: 'chromium',
      displayName: 'Chromium',
      target: path.win32.join(programFiles, 'Chromium', 'Application', 'chrome.exe'),
    });
    if (localAppData) {
      specs.push({
        kind: 'chromium',
        displayName: 'Chromium',
        target: path.win32.join(localAppData, 'Chromium', 'Application', 'chrome.exe'),
      });
    }

    specs.push({
      kind: 'brave',
      displayName: 'Brave Browser',
      target: path.win32.join(
        programFiles,
        'BraveSoftware',
        'Brave-Browser',
        'Application',
        'brave.exe',
      ),
    });
    if (localAppData) {
      specs.push({
        kind: 'brave',
        displayName: 'Brave Browser',
        target: path.win32.join(
          localAppData,
          'BraveSoftware',
          'Brave-Browser',
          'Application',
          'brave.exe',
        ),
      });
    }

    specs.push(
      { kind: 'chrome', displayName: 'Google Chrome', target: 'chrome' },
      { kind: 'edge', displayName: 'Microsoft Edge', target: 'msedge' },
      { kind: 'chromium', displayName: 'Chromium', target: 'chromium' },
      { kind: 'brave', displayName: 'Brave Browser', target: 'brave' },
    );
  } else if (platform === 'darwin') {
    specs.push(
      {
        kind: 'chrome',
        displayName: 'Google Chrome',
        target: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      },
      {
        kind: 'edge',
        displayName: 'Microsoft Edge',
        target: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      },
      {
        kind: 'chromium',
        displayName: 'Chromium',
        target: '/Applications/Chromium.app/Contents/MacOS/Chromium',
      },
      {
        kind: 'brave',
        displayName: 'Brave Browser',
        target: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      },
      { kind: 'chrome', displayName: 'Google Chrome', target: 'google-chrome' },
      { kind: 'edge', displayName: 'Microsoft Edge', target: 'microsoft-edge' },
      { kind: 'chromium', displayName: 'Chromium', target: 'chromium' },
      { kind: 'brave', displayName: 'Brave Browser', target: 'brave-browser' },
    );
  } else if (platform === 'linux') {
    specs.push(
      { kind: 'chrome', displayName: 'Google Chrome', target: '/usr/bin/google-chrome' },
      { kind: 'chrome', displayName: 'Google Chrome', target: '/usr/bin/google-chrome-stable' },
      { kind: 'chromium', displayName: 'Chromium', target: '/usr/bin/chromium' },
      { kind: 'chromium', displayName: 'Chromium', target: '/usr/bin/chromium-browser' },
      { kind: 'chromium', displayName: 'Chromium', target: '/snap/bin/chromium' },
      { kind: 'edge', displayName: 'Microsoft Edge', target: '/usr/bin/microsoft-edge' },
      { kind: 'edge', displayName: 'Microsoft Edge', target: '/usr/bin/microsoft-edge-stable' },
      { kind: 'brave', displayName: 'Brave Browser', target: '/usr/bin/brave-browser' },
      { kind: 'chrome', displayName: 'Google Chrome', target: 'google-chrome' },
      { kind: 'chrome', displayName: 'Google Chrome', target: 'google-chrome-stable' },
      { kind: 'chromium', displayName: 'Chromium', target: 'chromium' },
      { kind: 'chromium', displayName: 'Chromium', target: 'chromium-browser' },
      { kind: 'edge', displayName: 'Microsoft Edge', target: 'microsoft-edge' },
      { kind: 'brave', displayName: 'Brave Browser', target: 'brave-browser' },
    );
  } else {
    specs.push(
      { kind: 'chrome', displayName: 'Google Chrome', target: 'google-chrome' },
      { kind: 'chrome', displayName: 'Google Chrome', target: 'google-chrome-stable' },
      { kind: 'chromium', displayName: 'Chromium', target: 'chromium' },
      { kind: 'chromium', displayName: 'Chromium', target: 'chromium-browser' },
      { kind: 'edge', displayName: 'Microsoft Edge', target: 'microsoft-edge' },
      { kind: 'brave', displayName: 'Brave Browser', target: 'brave-browser' },
    );
  }

  const deduped = uniqueTargets(specs);
  if (!preferredBrowser) {
    return deduped;
  }

  const preferred = deduped.filter((s) => s.kind === preferredBrowser);
  const others = deduped.filter((s) => s.kind !== preferredBrowser);
  return [...preferred, ...others];
}

export function findInstalledChromiumBrowser(
  options: BrowserDiscoveryOptions = {},
): Result<DiscoveredChromiumBrowser, NexaError> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const excludedDirs = options.excludedDirs ?? [];

  if (options.explicitExecutablePath !== undefined) {
    const resolved = resolveExecutable(options.explicitExecutablePath, {
      allowUnlisted: true,
      excludedDirs,
      env,
      platform,
    });
    if (!resolved.ok) {
      return resolved;
    }
    return ok({
      kind: 'custom',
      displayName: path.basename(resolved.value.executablePath),
      executablePath: resolved.value.executablePath,
      resolved: resolved.value,
    });
  }

  const candidates = buildBrowserCandidateSpecs(platform, env, options.preferredBrowser);
  for (const candidate of candidates) {
    const resolved = resolveExecutable(candidate.target, {
      allowedBinaries: DESKTOP_ALLOWED_BROWSER_BINARIES,
      excludedDirs,
      env,
      platform,
    });
    if (resolved.ok) {
      return ok({
        kind: candidate.kind,
        displayName: candidate.displayName,
        executablePath: resolved.value.executablePath,
        resolved: resolved.value,
      });
    }
  }

  return err(
    createNexaError(
      'E_ADAPTER_UNAVAILABLE',
      `No supported Chromium-based desktop browser (Chrome, Edge, Chromium, or Brave) was found on ${platform}`,
      {
        retriable: false,
        details: {
          platform,
          checkedCandidates: candidates.map((c) => c.target),
        },
      },
    ),
  );
}

export interface BuildChromiumAppArgsOptions {
  readonly authenticatedUrl: string;
  readonly profileDir: string;
  readonly width?: number;
  readonly height?: number;
  readonly headless?: boolean;
}

export function buildChromiumAppModeArgs(
  options: BuildChromiumAppArgsOptions,
): Result<readonly string[], NexaError> {
  const width = options.width ?? 1440;
  const height = options.height ?? 900;

  const args: string[] = [];
  if (options.headless === true) {
    args.push(
      '--headless=new',
      '--disable-gpu',
      `--user-data-dir=${options.profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=TranslateUI',
      `--window-size=${String(width)},${String(height)}`,
      '--dump-dom',
      options.authenticatedUrl,
    );
  } else {
    args.push(
      `--app=${options.authenticatedUrl}`,
      `--user-data-dir=${options.profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=TranslateUI',
      `--window-size=${String(width)},${String(height)}`,
    );
  }

  for (const arg of args) {
    const checked = assertSafeArg(arg);
    if (!checked.ok) {
      return checked;
    }
  }

  return ok(args);
}
