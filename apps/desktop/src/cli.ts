// SPDX-License-Identifier: Apache-2.0
import { CLI_EXIT_CODES, createNexaError, type CliExitCode, type NexaError } from '@nexaforge/contracts';
import type { ChromiumBrowserKind } from './browser-discovery.js';
import { launchDesktopStudio } from './launcher.js';
import { checkTauriBuildReadiness } from './tauri-readiness.js';

export interface DesktopCliIo {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  stdout(text: string): void;
  stderr(text: string): void;
}

export function createDefaultDesktopCliIo(): DesktopCliIo {
  return {
    cwd: process.cwd(),
    env: process.env,
    stdout(text: string) {
      process.stdout.write(text);
    },
    stderr(text: string) {
      process.stderr.write(text);
    },
  };
}

interface ParsedDesktopCliFlags {
  readonly help: boolean;
  readonly json: boolean;
  readonly dryRun: boolean;
  readonly headlessCheck: boolean;
  readonly checkTauri: boolean;
  readonly allowMock: boolean;
  readonly dir?: string;
  readonly host: '127.0.0.1' | 'localhost' | '::1';
  readonly port: number;
  readonly staticDistDir?: string;
  readonly preferredBrowser?: Exclude<ChromiumBrowserKind, 'custom'>;
  readonly browserExecutablePath?: string;
}

function mapDesktopErrorExit(error: NexaError): CliExitCode {
  switch (error.code) {
    case 'E_VALIDATION':
      return CLI_EXIT_CODES.USAGE;
    case 'E_PERMISSION_DENIED':
    case 'E_PATH_ESCAPE':
    case 'E_ORIGIN_REJECTED':
    case 'E_AUTH_REQUIRED':
      return CLI_EXIT_CODES.POLICY_DENIED;
    case 'E_LEASE_CONFLICT':
      return CLI_EXIT_CODES.CONFLICT_BLOCKED;
    default:
      return CLI_EXIT_CODES.FAILURE;
  }
}

function writeError(io: DesktopCliIo, error: NexaError, json: boolean): void {
  if (json) {
    io.stdout(`${JSON.stringify({ ok: false, error })}\n`);
  } else {
    io.stderr(`Error [${error.code}]: ${error.message}\n`);
  }
}

function renderHelpText(): string {
  return [
    'NexaForge Studio Desktop Launcher (Apache-2.0)',
    '',
    'Usage:',
    '  nexaforge-desktop [options]',
    '',
    'Options:',
    '  --dir <path>           Target Git workspace directory (default: cwd)',
    '  --host <loopback>      Loopback bind address: 127.0.0.1 | localhost | ::1 (default: 127.0.0.1)',
    '  --port <port>          Loopback TCP port (0..65535, default: 7420)',
    '  --static-dir <path>    Override Forge Studio static dist directory (apps/web/dist)',
    '  --browser <kind>       Preferred Chromium browser: chrome | edge | chromium | brave',
    '  --browser-path <path>  Explicit Chromium browser executable path',
    '  --dry-run              Verify lockfile, StudioServer, browser & Tauri readiness without GUI',
    '  --headless-check       Run end-to-end loopback StudioServer + headless Chromium check and exit',
    '  --check-tauri          Report honest Tauri v2 Rust toolchain & security config readiness',
    '  --allow-mock           Enable DEMO/TEST mock adapter in StudioServer',
    '  --json                 Emit structured JSON output',
    '  -h, --help             Show this help message',
    '',
  ].join('\n');
}

function parseDesktopCliArgs(argv: readonly string[]): ParsedDesktopCliFlags | NexaError {
  let help = false;
  let json = false;
  let dryRun = false;
  let headlessCheck = false;
  let checkTauri = false;
  let allowMock = false;
  let dir: string | undefined;
  let host: '127.0.0.1' | 'localhost' | '::1' = '127.0.0.1';
  let port = 7420;
  let staticDistDir: string | undefined;
  let preferredBrowser: Exclude<ChromiumBrowserKind, 'custom'> | undefined;
  let browserExecutablePath: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;

    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--headless-check') {
      headlessCheck = true;
    } else if (arg === '--check-tauri') {
      checkTauri = true;
    } else if (arg === '--allow-mock') {
      allowMock = true;
    } else if (arg === '--dir') {
      const val = argv[i + 1];
      if (!val || val.startsWith('-')) {
        return createNexaError('E_VALIDATION', 'Missing directory argument after --dir');
      }
      dir = val;
      i += 1;
    } else if (arg === '--host') {
      const val = argv[i + 1];
      if (val !== '127.0.0.1' && val !== 'localhost' && val !== '::1') {
        return createNexaError(
          'E_PERMISSION_DENIED',
          `Desktop StudioServer binds strictly to loopback ('127.0.0.1', 'localhost', or '::1'); refused '${val ?? ''}'`,
        );
      }
      host = val;
      i += 1;
    } else if (arg === '--port') {
      const val = argv[i + 1];
      const parsed = val !== undefined ? Number.parseInt(val, 10) : Number.NaN;
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65_535) {
        return createNexaError('E_VALIDATION', '--port must be an integer between 0 and 65535');
      }
      port = parsed;
      i += 1;
    } else if (arg === '--static-dir') {
      const val = argv[i + 1];
      if (!val || val.startsWith('-')) {
        return createNexaError('E_VALIDATION', 'Missing path argument after --static-dir');
      }
      staticDistDir = val;
      i += 1;
    } else if (arg === '--browser') {
      const val = argv[i + 1];
      if (val !== 'chrome' && val !== 'edge' && val !== 'chromium' && val !== 'brave') {
        return createNexaError(
          'E_VALIDATION',
          "--browser must be one of 'chrome', 'edge', 'chromium', or 'brave'",
        );
      }
      preferredBrowser = val;
      i += 1;
    } else if (arg === '--browser-path') {
      const val = argv[i + 1];
      if (!val || val.startsWith('-')) {
        return createNexaError('E_VALIDATION', 'Missing executable path after --browser-path');
      }
      browserExecutablePath = val;
      i += 1;
    } else {
      return createNexaError('E_VALIDATION', `Unknown CLI option '${arg}'`);
    }
  }

  return {
    help,
    json,
    dryRun,
    headlessCheck,
    checkTauri,
    allowMock,
    ...(dir !== undefined ? { dir } : {}),
    host,
    port,
    ...(staticDistDir !== undefined ? { staticDistDir } : {}),
    ...(preferredBrowser !== undefined ? { preferredBrowser } : {}),
    ...(browserExecutablePath !== undefined ? { browserExecutablePath } : {}),
  };
}

export async function runDesktopCli(
  argv: readonly string[],
  io: DesktopCliIo = createDefaultDesktopCliIo(),
): Promise<CliExitCode> {
  const parsed = parseDesktopCliArgs(argv);
  if ('code' in parsed) {
    const useJson = argv.includes('--json');
    writeError(io, parsed, useJson);
    return mapDesktopErrorExit(parsed);
  }

  if (parsed.help) {
    io.stdout(renderHelpText());
    return CLI_EXIT_CODES.OK;
  }

  if (parsed.checkTauri) {
    const report = checkTauriBuildReadiness({ env: io.env });
    if (parsed.json) {
      io.stdout(`${JSON.stringify({ ok: true, data: report })}\n`);
    } else {
      io.stdout(`Tauri v2 Build Readiness: ${report.status} (ready=${String(report.ready)})\n`);
      if (report.skipStatus) {
        io.stdout(`${report.skipStatus}\n`);
      }
      io.stdout(`${report.message}\n`);
    }
    return report.securityValidation.valid ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.FAILURE;
  }

  const launched = await launchDesktopStudio({
    dir: parsed.dir ?? io.cwd,
    host: parsed.host,
    port: parsed.port,
    ...(parsed.staticDistDir !== undefined ? { staticDistDir: parsed.staticDistDir } : {}),
    ...(parsed.preferredBrowser !== undefined ? { preferredBrowser: parsed.preferredBrowser } : {}),
    ...(parsed.browserExecutablePath !== undefined
      ? { browserExecutablePath: parsed.browserExecutablePath }
      : {}),
    allowMock: parsed.allowMock,
    dryRun: parsed.dryRun,
    headlessCheck: parsed.headlessCheck,
    env: io.env,
  });

  if (!launched.ok) {
    writeError(io, launched.error, parsed.json);
    return mapDesktopErrorExit(launched.error);
  }

  const { launcher, result } = launched.value;

  if (parsed.json) {
    io.stdout(
      `${JSON.stringify({
        ok: true,
        mode: result.mode,
        status: result.status,
        baseUrl: result.serverInfo.baseUrl,
        authenticatedUrl: result.serverInfo.authenticatedUrl,
        port: result.serverInfo.port,
        lockPath: result.lockPath,
        profileDir: result.profileDir,
        staticDistDir: result.staticDistDir,
        browser: result.browser
          ? {
              kind: result.browser.kind,
              displayName: result.browser.displayName,
              executablePath: result.browser.executablePath,
            }
          : null,
        browserSpawned: result.browserSpawned,
        loopbackVerification: result.loopbackVerification,
        tauriReadiness: {
          ready: result.tauriReadiness.ready,
          status: result.tauriReadiness.status,
          skipStatus: result.tauriReadiness.skipStatus,
        },
      })}\n`,
    );
  } else {
    io.stdout(
      [
        `NexaForge Studio Desktop [${result.status}] (${result.isolationTier})`,
        `  Loopback URL  : ${result.serverInfo.authenticatedUrl}`,
        `  Browser Host  : ${result.browser ? `${result.browser.displayName} (${result.browser.executablePath})` : 'NONE_DETECTED'}`,
        `  Tauri Rust    : ${result.tauriReadiness.status}${result.tauriReadiness.skipStatus ? ` — ${result.tauriReadiness.skipStatus}` : ''}`,
        '',
      ].join('\n'),
    );
  }

  if (result.mode === 'DRY_RUN' || result.mode === 'HEADLESS_CHECK') {
    return CLI_EXIT_CODES.OK;
  }

  const onSignal = (): void => {
    void launcher.stop();
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    await launcher.waitUntilExit();
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await launcher.stop();
  }

  return CLI_EXIT_CODES.OK;
}
