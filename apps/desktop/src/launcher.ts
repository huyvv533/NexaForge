// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import path from 'node:path';
import { createAntigravityAdapter } from '@nexaforge/adapter-antigravity';
import { createClaudeCodeAdapter } from '@nexaforge/adapter-claude-code';
import { createCodexAdapter } from '@nexaforge/adapter-codex';
import { createCursorAdapter } from '@nexaforge/adapter-cursor';
import { createGeminiAdapter } from '@nexaforge/adapter-gemini';
import { createMockAdapter } from '@nexaforge/adapter-mock';
import { createOllamaAdapter } from '@nexaforge/adapter-ollama';
import { createOpenCodeAdapter } from '@nexaforge/adapter-opencode';
import {
  createNexaError,
  err,
  newId,
  nowIso,
  ok,
  type IsolationTier,
  type NexaError,
  type Result,
} from '@nexaforge/contracts';
import {
  createOrchestrator,
  createStudioServer,
  type StudioServer,
  type StudioServerInfo,
} from '@nexaforge/core';
import { closeDatabase, createRepositories, EventStore, openDatabase, type NexaDatabase } from '@nexaforge/database';
import { createAgentProfileRegistry } from '@nexaforge/registry';
import { createForgeRouter } from '@nexaforge/router';
import { AdapterRegistry, isMockExecutionPermitted } from '@nexaforge/sdk';
import { resolveInside, safeSpawn, type SafeSpawnHandle } from '@nexaforge/security';
import { detectWorkspace } from '@nexaforge/workspace';
import {
  buildChromiumAppModeArgs,
  findInstalledChromiumBrowser,
  type ChromiumBrowserKind,
  type DiscoveredChromiumBrowser,
} from './browser-discovery.js';
import {
  acquireSingleInstanceLock,
  type SingleInstanceLockHandle,
} from './single-instance-lock.js';
import {
  checkTauriBuildReadiness,
  getDefaultDesktopRootDir,
  type TauriBuildReadinessReport,
} from './tauri-readiness.js';

const POSIX_DISPLAY_ENV_KEYS = [
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XAUTHORITY',
  'DBUS_SESSION_BUS_ADDRESS',
  'XDG_RUNTIME_DIR',
] as const;

export type DesktopLaunchMode = 'APP_WINDOW' | 'DRY_RUN' | 'HEADLESS_CHECK';

export interface DesktopLauncherOptions {
  readonly dir?: string;
  readonly repoRoot?: string;
  readonly nexaforgeDir?: string;
  readonly host?: '127.0.0.1' | 'localhost' | '::1';
  readonly port?: number;
  readonly staticDistDir?: string | null;
  readonly preferredBrowser?: Exclude<ChromiumBrowserKind, 'custom'>;
  readonly browserExecutablePath?: string;
  readonly allowMock?: boolean;
  readonly dryRun?: boolean;
  readonly headlessCheck?: boolean;
  readonly spawnHeadlessBrowser?: boolean;
  readonly headlessTimeoutMs?: number;
  readonly windowWidth?: number;
  readonly windowHeight?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly isPidAlive?: (pid: number) => boolean;
}

export interface LoopbackVerificationSummary {
  readonly healthStatus: number;
  readonly overviewStatus: number;
  readonly bootstrapRedirectStatus: number;
  readonly sessionCookieIssued: boolean;
  readonly rootHtmlStatus: number;
  readonly servesBuiltWebDist: boolean;
}

export interface DesktopLaunchResult {
  readonly mode: DesktopLaunchMode;
  readonly status: 'RUNNING_APP_WINDOW' | 'DRY_RUN_VERIFIED' | 'HEADLESS_CHECK_PASSED';
  readonly serverInfo: StudioServerInfo;
  readonly lockPath: string;
  readonly profileDir: string;
  readonly staticDistDir: string | null;
  readonly isolationTier: IsolationTier;
  readonly browser: DiscoveredChromiumBrowser | null;
  readonly browserArgs: readonly string[];
  readonly browserSpawned: boolean;
  readonly headlessDomSample: string | null;
  readonly loopbackVerification: LoopbackVerificationSummary | null;
  readonly tauriReadiness: TauriBuildReadinessReport;
  readonly startedAt: string;
}

function buildDesktopAdapterRegistry(
  env: Readonly<Record<string, string | undefined>>,
  allowMock: boolean,
): AdapterRegistry {
  const registry = new AdapterRegistry();
  registry.register(createCodexAdapter({ env }));
  registry.register(createAntigravityAdapter({ env }));
  registry.register(createClaudeCodeAdapter({ env }));
  registry.register(createGeminiAdapter({ env }));
  registry.register(createOpenCodeAdapter({ env }));
  registry.register(createCursorAdapter({ env }));
  registry.register(createOllamaAdapter());
  registry.register(createMockAdapter({ allowMock, env }));
  return registry;
}

export function resolveDefaultWebDistDir(repoRoot: string): string | null {
  const desktopRoot = getDefaultDesktopRootDir();
  const candidates = [
    path.resolve(desktopRoot, '..', 'web', 'dist'),
    path.resolve(repoRoot, 'apps', 'web', 'dist'),
  ];
  for (const candidate of candidates) {
    const indexHtml = path.join(candidate, 'index.html');
    if (fs.existsSync(indexHtml) && fs.statSync(indexHtml).isFile()) {
      return candidate;
    }
  }
  return null;
}

async function verifyLoopbackStudioEndpoints(
  info: StudioServerInfo,
  servesBuiltWebDist: boolean,
): Promise<Result<LoopbackVerificationSummary, NexaError>> {
  try {
    const [healthRes, overviewRes, bootstrapRes, rootRes] = await Promise.all([
      fetch(`${info.baseUrl}/api/v1/health`, {
        headers: { Authorization: `Bearer ${info.sessionToken}` },
      }),
      fetch(`${info.baseUrl}/api/v1/overview`, {
        headers: { Authorization: `Bearer ${info.sessionToken}` },
      }),
      fetch(info.authenticatedUrl, { redirect: 'manual' }),
      fetch(`${info.baseUrl}/`),
    ]);

    const setCookieHeader = bootstrapRes.headers.get('set-cookie') ?? '';
    const sessionCookieIssued =
      setCookieHeader.includes('nexaforge_studio_session=') &&
      setCookieHeader.includes('HttpOnly') &&
      setCookieHeader.includes('SameSite=Strict');

    if (!healthRes.ok || !overviewRes.ok || bootstrapRes.status !== 302 || !sessionCookieIssued || !rootRes.ok) {
      return err(
        createNexaError(
          'E_INTERNAL',
          `Loopback StudioServer self-check failed (health=${String(healthRes.status)}, overview=${String(overviewRes.status)}, bootstrap=${String(bootstrapRes.status)}, root=${String(rootRes.status)})`,
          {
            details: {
              healthStatus: healthRes.status,
              overviewStatus: overviewRes.status,
              bootstrapRedirectStatus: bootstrapRes.status,
              sessionCookieIssued,
              rootHtmlStatus: rootRes.status,
            },
          },
        ),
      );
    }

    return ok({
      healthStatus: healthRes.status,
      overviewStatus: overviewRes.status,
      bootstrapRedirectStatus: bootstrapRes.status,
      sessionCookieIssued,
      rootHtmlStatus: rootRes.status,
      servesBuiltWebDist,
    });
  } catch (cause: unknown) {
    return err(
      createNexaError(
        'E_INTERNAL',
        `Loopback HTTP probe failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      ),
    );
  }
}

async function runHeadlessBrowserDomProbe(params: {
  readonly browser: DiscoveredChromiumBrowser;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly excludedDirs: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs: number;
}): Promise<Result<{ readonly domSample: string; readonly exitCode: number | null }, NexaError>> {
  const spawned = safeSpawn({
    binary: params.browser.executablePath,
    resolvedExecutable: params.browser.resolved,
    args: params.args,
    cwd: params.cwd,
    excludedPathDirs: params.excludedDirs,
    baseEnv: params.env,
    additionalAllowedEnvKeys: POSIX_DISPLAY_ENV_KEYS,
  });
  if (!spawned.ok) {
    return spawned;
  }

  const handle = spawned.value;
  const stdoutChunks: Buffer[] = [];
  let stdoutBytes = 0;

  handle.child.stdout.on('data', (chunk: Buffer) => {
    if (stdoutBytes < 65_536) {
      stdoutChunks.push(chunk);
      stdoutBytes += chunk.byteLength;
    }
  });
  handle.child.stderr.resume();

  let timedOut = false;
  const exitCode = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => {
      timedOut = true;
      void handle.terminate({ graceful: false }).finally(() => {
        resolve(null);
      });
    }, params.timeoutMs);

    handle.child.once('close', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });

  await handle.terminate({ graceful: false });

  const domText = Buffer.concat(stdoutChunks).toString('utf8').trim();
  if (timedOut && domText.length === 0) {
    return err(
      createNexaError(
        'E_TIMEOUT',
        `Headless Chromium check timed out after ${String(params.timeoutMs)}ms without rendering DOM`,
      ),
    );
  }

  return ok({
    domSample: domText.slice(0, 512),
    exitCode,
  });
}

export class DesktopAppLauncher {
  private readonly options: DesktopLauncherOptions;
  private lockHandle: SingleInstanceLockHandle | null = null;
  private db: NexaDatabase | null = null;
  private studioServer: StudioServer | null = null;
  private browserProcess: SafeSpawnHandle | null = null;
  private exitPromise: Promise<number | null> | null = null;
  private stopping: Promise<void> | null = null;
  private stopped = false;

  public constructor(options: DesktopLauncherOptions = {}) {
    this.options = options;
  }

  public isRunning(): boolean {
    return !this.stopped && this.studioServer !== null && this.studioServer.getInfo() !== null;
  }

  public getServerInfo(): StudioServerInfo | null {
    return this.studioServer?.getInfo() ?? null;
  }

  public async start(): Promise<Result<DesktopLaunchResult, NexaError>> {
    const env = this.options.env ?? process.env;
    const platform = this.options.platform ?? process.platform;
    const host = this.options.host ?? '127.0.0.1';
    const port = this.options.port ?? 7420;

    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
      return err(
        createNexaError(
          'E_PERMISSION_DENIED',
          `Desktop StudioServer binds strictly to loopback ('127.0.0.1', 'localhost', or '::1'); refused '${String(host)}'`,
          { retriable: false },
        ),
      );
    }

    const targetDir = path.resolve(this.options.repoRoot ?? this.options.dir ?? process.cwd());
    const wsRes = await detectWorkspace(targetDir, { isolationTier: 'T1_RESTRICTED_ENV' });
    if (!wsRes.ok) {
      return wsRes;
    }

    const ws = wsRes.value;
    const rootRealpath = ws.rootRealpath;
    const nexaforgeDir = this.options.nexaforgeDir
      ? path.resolve(this.options.nexaforgeDir)
      : path.join(rootRealpath, '.nexaforge');

    const lockRes = acquireSingleInstanceLock(nexaforgeDir, {
      host,
      requestedPort: port,
      repoRoot: rootRealpath,
      ...(this.options.isPidAlive !== undefined ? { isPidAlive: this.options.isPidAlive } : {}),
    });
    if (!lockRes.ok) {
      return lockRes;
    }
    this.lockHandle = lockRes.value;

    try {
      const stateDir = resolveInside(nexaforgeDir, 'state');
      const runtimeDir = resolveInside(nexaforgeDir, 'runtime');
      const worktreesDir = resolveInside(nexaforgeDir, 'worktrees');
      if (!stateDir.ok) return await this.failAndCleanup(stateDir.error);
      if (!runtimeDir.ok) return await this.failAndCleanup(runtimeDir.error);
      if (!worktreesDir.ok) return await this.failAndCleanup(worktreesDir.error);

      fs.mkdirSync(stateDir.value, { recursive: true, mode: 0o700 });
      fs.mkdirSync(runtimeDir.value, { recursive: true, mode: 0o700 });
      fs.mkdirSync(worktreesDir.value, { recursive: true, mode: 0o700 });

      const profileDirRes = resolveInside(runtimeDir.value, 'desktop-profile');
      if (!profileDirRes.ok) {
        return await this.failAndCleanup(profileDirRes.error);
      }
      const profileDir = profileDirRes.value;
      fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });

      const staticDistDir =
        this.options.staticDistDir !== undefined
          ? this.options.staticDistDir
          : resolveDefaultWebDistDir(rootRealpath);

      const dbPath = path.join(stateDir.value, 'nexaforge.db');
      const db = openDatabase({ dbPath, autoMigrate: true });
      this.db = db;

      const repos = createRepositories(db);
      const eventStore = new EventStore(db);
      let project = repos.projects.getProjectByRoot(rootRealpath) ?? undefined;
      if (!project) {
        project = repos.projects.upsertProject({
          id: newId('proj'),
          name: path.basename(rootRealpath) || 'nexaforge-project',
          rootRealpath,
          defaultBranch: ws.currentBranch ?? 'main',
          isolationTier: 'T1_RESTRICTED_ENV',
          nowIso: nowIso(),
        });
      }

      const allowMock =
        this.options.allowMock === true || isMockExecutionPermitted({ env });
      const adapterRegistry = buildDesktopAdapterRegistry(env, allowMock);
      const profileRegistry = createAgentProfileRegistry({ db });
      if (profileRegistry.listProfiles({ includeMock: true }).length === 0) {
        profileRegistry.seedDefaultProfiles({ includeMock: true });
      }
      if (allowMock) {
        const mockEntry = profileRegistry.listProfiles({ adapterId: 'mock', includeMock: true })[0];
        if (mockEntry) {
          profileRegistry.upsertProfile({
            ...mockEntry.profile,
            enabled: true,
            settings: { ...mockEntry.profile.settings, allowMock: true },
          });
        }
      }

      const router = createForgeRouter({
        db,
        registry: profileRegistry,
        eventStore,
        allowMock,
      });

      const orchestrator = createOrchestrator({
        db,
        repoRoot: rootRealpath,
        adapterRegistry,
        profileRegistry,
        router,
        allowMock,
        isolationTier: project.isolationTier,
        retryBackoffOverrideMs: 50,
        pollIntervalMs: 25,
      });

      const studioServer = createStudioServer({
        db,
        repoRoot: rootRealpath,
        nexaforgeDir,
        host,
        port,
        staticDistDir,
        orchestrator,
        adapterRegistry,
        allowMock,
      });
      this.studioServer = studioServer;

      const started = await studioServer.start();
      if (!started.ok) {
        return await this.failAndCleanup(started.error);
      }
      const serverInfo = started.value;

      const excludedDirs = [rootRealpath, nexaforgeDir];
      const tauriReadiness = checkTauriBuildReadiness({
        excludedDirs,
        env,
        platform,
      });

      const browserDiscovery = findInstalledChromiumBrowser({
        ...(this.options.preferredBrowser !== undefined
          ? { preferredBrowser: this.options.preferredBrowser }
          : {}),
        ...(this.options.browserExecutablePath !== undefined
          ? { explicitExecutablePath: this.options.browserExecutablePath }
          : {}),
        excludedDirs,
        env,
        platform,
      });
      const discoveredBrowser = browserDiscovery.ok ? browserDiscovery.value : null;

      const mode: DesktopLaunchMode = this.options.headlessCheck
        ? 'HEADLESS_CHECK'
        : this.options.dryRun
          ? 'DRY_RUN'
          : 'APP_WINDOW';

      const appArgsRes = buildChromiumAppModeArgs({
        authenticatedUrl: serverInfo.authenticatedUrl,
        profileDir,
        ...(this.options.windowWidth !== undefined ? { width: this.options.windowWidth } : {}),
        ...(this.options.windowHeight !== undefined ? { height: this.options.windowHeight } : {}),
        headless: mode === 'HEADLESS_CHECK',
      });
      if (!appArgsRes.ok) {
        return await this.failAndCleanup(appArgsRes.error);
      }
      const browserArgs = appArgsRes.value;

      const servesBuiltWebDist =
        staticDistDir !== null && fs.existsSync(path.join(staticDistDir, 'index.html'));

      if (mode === 'DRY_RUN') {
        const loopbackCheck = await verifyLoopbackStudioEndpoints(serverInfo, servesBuiltWebDist);
        if (!loopbackCheck.ok) {
          return await this.failAndCleanup(loopbackCheck.error);
        }
        await this.stop();
        return ok({
          mode: 'DRY_RUN',
          status: 'DRY_RUN_VERIFIED',
          serverInfo,
          lockPath: lockRes.value.lockPath,
          profileDir,
          staticDistDir,
          isolationTier: project.isolationTier,
          browser: discoveredBrowser,
          browserArgs,
          browserSpawned: false,
          headlessDomSample: null,
          loopbackVerification: loopbackCheck.value,
          tauriReadiness,
          startedAt: serverInfo.startedAt,
        });
      }

      if (mode === 'HEADLESS_CHECK') {
        const loopbackCheck = await verifyLoopbackStudioEndpoints(serverInfo, servesBuiltWebDist);
        if (!loopbackCheck.ok) {
          return await this.failAndCleanup(loopbackCheck.error);
        }

        let browserSpawned = false;
        let headlessDomSample: string | null = null;
        const shouldSpawnBrowser = this.options.spawnHeadlessBrowser ?? true;

        if (shouldSpawnBrowser && discoveredBrowser !== null) {
          const domProbe = await runHeadlessBrowserDomProbe({
            browser: discoveredBrowser,
            args: browserArgs,
            cwd: runtimeDir.value,
            excludedDirs,
            env,
            timeoutMs: this.options.headlessTimeoutMs ?? 15_000,
          });
          if (!domProbe.ok) {
            return await this.failAndCleanup(domProbe.error);
          }
          browserSpawned = true;
          headlessDomSample = domProbe.value.domSample;
        }

        await this.stop();
        return ok({
          mode: 'HEADLESS_CHECK',
          status: 'HEADLESS_CHECK_PASSED',
          serverInfo,
          lockPath: lockRes.value.lockPath,
          profileDir,
          staticDistDir,
          isolationTier: project.isolationTier,
          browser: discoveredBrowser,
          browserArgs,
          browserSpawned,
          headlessDomSample,
          loopbackVerification: loopbackCheck.value,
          tauriReadiness,
          startedAt: serverInfo.startedAt,
        });
      }

      // Interactive desktop app-mode window (`--app=<authenticatedUrl>`)
      if (!browserDiscovery.ok) {
        return await this.failAndCleanup(browserDiscovery.error);
      }

      const spawned = safeSpawn({
        binary: browserDiscovery.value.executablePath,
        resolvedExecutable: browserDiscovery.value.resolved,
        args: browserArgs,
        cwd: runtimeDir.value,
        excludedPathDirs: excludedDirs,
        baseEnv: env,
        additionalAllowedEnvKeys: POSIX_DISPLAY_ENV_KEYS,
      });
      if (!spawned.ok) {
        return await this.failAndCleanup(spawned.error);
      }

      const handle = spawned.value;
      this.browserProcess = handle;
      handle.child.stdout.resume();
      handle.child.stderr.resume();

      this.exitPromise = new Promise<number | null>((resolve) => {
        handle.child.once('close', (code) => {
          void this.stop().finally(() => {
            resolve(code);
          });
        });
      });

      return ok({
        mode: 'APP_WINDOW',
        status: 'RUNNING_APP_WINDOW',
        serverInfo,
        lockPath: lockRes.value.lockPath,
        profileDir,
        staticDistDir,
        isolationTier: project.isolationTier,
        browser: browserDiscovery.value,
        browserArgs,
        browserSpawned: true,
        headlessDomSample: null,
        loopbackVerification: null,
        tauriReadiness,
        startedAt: serverInfo.startedAt,
      });
    } catch (cause: unknown) {
      return await this.failAndCleanup(
        createNexaError(
          'E_INTERNAL',
          `Unexpected DesktopAppLauncher failure: ${cause instanceof Error ? cause.message : String(cause)}`,
        ),
      );
    }
  }

  public async waitUntilExit(): Promise<number | null> {
    if (this.exitPromise === null) {
      return 0;
    }
    return this.exitPromise;
  }

  public async stop(): Promise<void> {
    if (this.stopping !== null) {
      return this.stopping;
    }
    this.stopping = this.performStop();
    return this.stopping;
  }

  private async performStop(): Promise<void> {
    this.stopped = true;

    const proc = this.browserProcess;
    this.browserProcess = null;
    if (proc !== null) {
      await proc.terminate({ graceful: true, graceMs: 1_000 });
    }

    const srv = this.studioServer;
    this.studioServer = null;
    if (srv !== null) {
      await srv.stop();
    }

    const db = this.db;
    this.db = null;
    if (db !== null) {
      closeDatabase(db);
    }

    const lock = this.lockHandle;
    this.lockHandle = null;
    if (lock !== null) {
      lock.release();
    }
  }

  private async failAndCleanup(error: NexaError): Promise<Result<never, NexaError>> {
    await this.stop();
    return err(error);
  }
}

export async function launchDesktopStudio(
  options: DesktopLauncherOptions = {},
): Promise<Result<{ readonly launcher: DesktopAppLauncher; readonly result: DesktopLaunchResult }, NexaError>> {
  const launcher = new DesktopAppLauncher(options);
  const started = await launcher.start();
  if (!started.ok) {
    return started;
  }
  return ok({ launcher, result: started.value });
}
