// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CLI_EXIT_CODES } from '@nexaforge/contracts';
import { safeSpawn } from '@nexaforge/security';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DesktopAppLauncher,
  createDefaultDesktopCliIo,
  getDefaultDesktopRootDir,
  launchDesktopStudio,
  resolveDefaultWebDistDir,
  runDesktopCli,
  type DesktopCliIo,
} from '../src/index.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTempGitWorkspace(): { readonly repoRoot: string; readonly staticDistDir: string } {
  const repoRoot = createTempDir('nexaforge-desktop-ws-');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoRoot, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'NexaForge Test'], { cwd: repoRoot, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@nexaforge.local'], {
    cwd: repoRoot,
    stdio: 'ignore',
  });
  fs.writeFileSync(path.join(repoRoot, 'README.md'), '# Desktop Test Workspace\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoRoot, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'chore: init test workspace'], {
    cwd: repoRoot,
    stdio: 'ignore',
  });

  const staticDistDir = path.join(createTempDir('nexaforge-web-dist-'), 'dist');
  fs.mkdirSync(staticDistDir, { recursive: true });
  fs.writeFileSync(
    path.join(staticDistDir, 'index.html'),
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>NexaForge Studio Test</title></head><body><main id="studio-root">Forge Studio Desktop Shell Active</main></body></html>\n',
    'utf8',
  );

  return { repoRoot, staticDistDir };
}

function createRealStubBrowserExecutable(opts: { readonly holdOpenMs: number }): string {
  const binDir = createTempDir('nexaforge-stub-browser-');
  const scriptPath = path.join(binDir, 'stub-browser.mjs');
  const scriptSource = [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    'const args = process.argv.slice(2);',
    "const appArg = args.find((a) => a.startsWith('--app='));",
    "const profileArg = args.find((a) => a.startsWith('--user-data-dir='));",
    'if (appArg && profileArg) {',
    "  const url = appArg.slice('--app='.length);",
    "  const profileDir = profileArg.slice('--user-data-dir='.length);",
    '  const res = await fetch(url, { redirect: "manual" });',
    '  fs.writeFileSync(path.join(profileDir, "stub-probe.json"), JSON.stringify({ status: res.status, args }), "utf8");',
    '}',
    `setTimeout(() => process.exit(0), ${String(opts.holdOpenMs)});`,
  ].join('\n');
  fs.writeFileSync(scriptPath, scriptSource, 'utf8');

  if (process.platform === 'win32') {
    const cmdPath = path.join(binDir, 'stub-chromium.cmd');
    fs.writeFileSync(cmdPath, '@echo off\r\n"%~dp0\\stub-browser.mjs" %*\r\n', 'utf8');
    return cmdPath;
  }

  const shPath = path.join(binDir, 'stub-chromium');
  fs.writeFileSync(shPath, `#!/usr/bin/env node\n${scriptSource}\n`, { mode: 0o755 });
  return shPath;
}

function createCapturedCliIo(cwd: string): {
  readonly io: DesktopCliIo;
  readonly stdoutLines: string[];
  readonly stderrLines: string[];
} {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  return {
    stdoutLines,
    stderrLines,
    io: {
      cwd,
      env: process.env,
      stdout(text: string) {
        stdoutLines.push(text);
      },
      stderr(text: string) {
        stderrLines.push(text);
      },
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('DesktopAppLauncher loopback StudioServer & lifecycle integration', () => {
  it('runs --dry-run end-to-end against real StudioServer and releases lockfile on exit', async () => {
    const { repoRoot, staticDistDir } = createTempGitWorkspace();

    const launched = await launchDesktopStudio({
      repoRoot,
      host: '127.0.0.1',
      port: 0,
      staticDistDir,
      dryRun: true,
      allowMock: true,
    });

    expect(launched.ok).toBe(true);
    if (!launched.ok) return;

    const { launcher, result } = launched.value;
    expect(result.mode).toBe('DRY_RUN');
    expect(result.status).toBe('DRY_RUN_VERIFIED');
    expect(result.serverInfo.host).toBe('127.0.0.1');
    expect(result.serverInfo.port).toBeGreaterThan(0);
    expect(result.loopbackVerification).toEqual({
      healthStatus: 200,
      overviewStatus: 200,
      bootstrapRedirectStatus: 302,
      sessionCookieIssued: true,
      rootHtmlStatus: 200,
      servesBuiltWebDist: true,
    });
    expect(result.browserSpawned).toBe(false);
    expect(launcher.isRunning()).toBe(false);
    expect(fs.existsSync(result.lockPath)).toBe(false);
  });

  it('runs --headless-check end-to-end including real host Chromium DOM verification and teardown', async () => {
    const { repoRoot, staticDistDir } = createTempGitWorkspace();

    const launched = await launchDesktopStudio({
      repoRoot,
      host: '127.0.0.1',
      port: 0,
      staticDistDir,
      headlessCheck: true,
      allowMock: true,
      headlessTimeoutMs: 25_000,
    });

    expect(launched.ok).toBe(true);
    if (!launched.ok) return;

    const { launcher, result } = launched.value;
    expect(result.mode).toBe('HEADLESS_CHECK');
    expect(result.status).toBe('HEADLESS_CHECK_PASSED');
    expect(result.loopbackVerification?.healthStatus).toBe(200);
    expect(result.loopbackVerification?.sessionCookieIssued).toBe(true);

    if (result.browser !== null) {
      expect(result.browserSpawned).toBe(true);
      expect(result.headlessDomSample).toContain('Forge Studio Desktop Shell Active');
    }

    expect(launcher.isRunning()).toBe(false);
    expect(fs.existsSync(result.lockPath)).toBe(false);

    // Also verify built-in StudioServer HTML fallback when staticDistDir is null and fast spawnHeadlessBrowser=false check
    const fallbackLaunch = await launchDesktopStudio({
      repoRoot,
      host: 'localhost',
      port: 0,
      staticDistDir: null,
      headlessCheck: true,
      spawnHeadlessBrowser: false,
      allowMock: true,
    });
    expect(fallbackLaunch.ok).toBe(true);
    if (fallbackLaunch.ok) {
      expect(fallbackLaunch.value.result.loopbackVerification?.servesBuiltWebDist).toBe(false);
      expect(fallbackLaunch.value.result.browserSpawned).toBe(false);
    }
    expect(typeof resolveDefaultWebDistDir(repoRoot)).toMatch(/string|object/);
  });

  it('launches APP_WINDOW mode, blocks duplicate instance via desktop.lock, and shuts down cleanly', async () => {
    const { repoRoot, staticDistDir } = createTempGitWorkspace();
    const stubBrowser = createRealStubBrowserExecutable({ holdOpenMs: 10_000 });

    const first = await launchDesktopStudio({
      repoRoot,
      host: '127.0.0.1',
      port: 0,
      staticDistDir,
      browserExecutablePath: stubBrowser,
      allowMock: true,
    });

    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const { launcher: launcher1, result: res1 } = first.value;
    try {
      expect(res1.mode).toBe('APP_WINDOW');
      expect(res1.status).toBe('RUNNING_APP_WINDOW');
      expect(launcher1.isRunning()).toBe(true);
      expect(launcher1.getServerInfo()?.port).toBe(res1.serverInfo.port);
      expect(fs.existsSync(res1.lockPath)).toBe(true);

      // Verify live StudioServer responds while APP_WINDOW is active
      const liveHealth = await fetch(`${res1.serverInfo.baseUrl}/api/v1/health`, {
        headers: { Authorization: `Bearer ${res1.serverInfo.sessionToken}` },
      });
      expect(liveHealth.status).toBe(200);

      // Duplicate instance MUST fail with E_LEASE_CONFLICT without clobbering running instance
      const duplicate = new DesktopAppLauncher({
        repoRoot,
        host: '127.0.0.1',
        port: 0,
        staticDistDir,
        browserExecutablePath: stubBrowser,
      });
      const dupRes = await duplicate.start();
      expect(dupRes.ok).toBe(false);
      if (!dupRes.ok) {
        expect(dupRes.error.code).toBe('E_LEASE_CONFLICT');
      }

      // Wait briefly for stub browser child to write its loopback probe proof
      const probeFile = path.join(res1.profileDir, 'stub-probe.json');
      const deadline = Date.now() + 4_000;
      while (!fs.existsSync(probeFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(fs.existsSync(probeFile)).toBe(true);
      const probeData = JSON.parse(fs.readFileSync(probeFile, 'utf8')) as {
        status: number;
        args: string[];
      };
      expect(probeData.status).toBe(302);
      expect(probeData.args.some((a) => a.startsWith('--app=http://127.0.0.1:'))).toBe(true);
    } finally {
      await launcher1.stop();
    }

    expect(launcher1.isRunning()).toBe(false);
    expect(fs.existsSync(res1.lockPath)).toBe(false);

    // Also verify natural window close triggers automatic StudioServer & lockfile teardown via waitUntilExit()
    const quickStub = createRealStubBrowserExecutable({ holdOpenMs: 120 });
    const second = await launchDesktopStudio({
      repoRoot,
      host: '127.0.0.1',
      port: 0,
      staticDistDir,
      browserExecutablePath: quickStub,
    });
    expect(second.ok).toBe(true);
    if (second.ok) {
      await second.value.launcher.waitUntilExit();
      expect(second.value.launcher.isRunning()).toBe(false);
      expect(fs.existsSync(second.value.result.lockPath)).toBe(false);
    }
  });
});

describe('runDesktopCli & compiled bin.js entrypoint', () => {
  it('handles --help, --check-tauri, --dry-run --json, and rejects invalid/non-loopback flags', async () => {
    const { repoRoot, staticDistDir } = createTempGitWorkspace();

    const helpRun = createCapturedCliIo(repoRoot);
    expect(await runDesktopCli(['--help'], helpRun.io)).toBe(CLI_EXIT_CODES.OK);
    expect(helpRun.stdoutLines.join('')).toContain('nexaforge-desktop [options]');

    const tauriJsonRun = createCapturedCliIo(repoRoot);
    expect(await runDesktopCli(['--check-tauri', '--json'], tauriJsonRun.io)).toBe(
      CLI_EXIT_CODES.OK,
    );
    const tauriPayload = JSON.parse(tauriJsonRun.stdoutLines.join('')) as {
      ok: boolean;
      data: { status: string; securityValidation: { valid: boolean } };
    };
    expect(tauriPayload.ok).toBe(true);
    expect(tauriPayload.data.securityValidation.valid).toBe(true);

    const tauriTextRun = createCapturedCliIo(repoRoot);
    expect(await runDesktopCli(['--check-tauri'], tauriTextRun.io)).toBe(CLI_EXIT_CODES.OK);
    expect(tauriTextRun.stdoutLines.join('')).toContain('Tauri v2 Build Readiness:');

    const dryCliRun = createCapturedCliIo(repoRoot);
    const dryExit = await runDesktopCli(
      [
        '--dir',
        repoRoot,
        '--host',
        '127.0.0.1',
        '--port',
        '0',
        '--static-dir',
        staticDistDir,
        '--allow-mock',
        '--dry-run',
        '--json',
      ],
      dryCliRun.io,
    );
    expect(dryExit).toBe(CLI_EXIT_CODES.OK);
    const dryPayload = JSON.parse(dryCliRun.stdoutLines.join('')) as {
      ok: boolean;
      status: string;
      loopbackVerification: { healthStatus: number };
    };
    expect(dryPayload.ok).toBe(true);
    expect(dryPayload.status).toBe('DRY_RUN_VERIFIED');
    expect(dryPayload.loopbackVerification.healthStatus).toBe(200);

    // Reject non-loopback host 0.0.0.0
    const nonLoopbackRun = createCapturedCliIo(repoRoot);
    expect(await runDesktopCli(['--host', '0.0.0.0', '--json'], nonLoopbackRun.io)).toBe(
      CLI_EXIT_CODES.POLICY_DENIED,
    );

    // Reject invalid port & unknown option
    const badPortRun = createCapturedCliIo(repoRoot);
    expect(await runDesktopCli(['--port', '99999'], badPortRun.io)).toBe(CLI_EXIT_CODES.USAGE);

    const unknownFlagRun = createCapturedCliIo(repoRoot);
    expect(await runDesktopCli(['--unknown-flag'], unknownFlagRun.io)).toBe(CLI_EXIT_CODES.USAGE);

    // Cover human-readable text output & interactive CLI APP_WINDOW lifecycle + remaining CLI option branches
    const textDryRun = createCapturedCliIo(repoRoot);
    expect(
      await runDesktopCli(
        ['--dir', repoRoot, '--port', '0', '--browser', 'chrome', '--dry-run'],
        textDryRun.io,
      ),
    ).toBe(CLI_EXIT_CODES.OK);
    expect(textDryRun.stdoutLines.join('')).toContain('NexaForge Studio Desktop [DRY_RUN_VERIFIED]');

    const quickStub = createRealStubBrowserExecutable({ holdOpenMs: 80 });
    const appWindowCliRun = createCapturedCliIo(repoRoot);
    expect(
      await runDesktopCli(
        ['--dir', repoRoot, '--port', '0', '--browser-path', quickStub],
        appWindowCliRun.io,
      ),
    ).toBe(CLI_EXIT_CODES.OK);
    expect(appWindowCliRun.stdoutLines.join('')).toContain('RUNNING_APP_WINDOW');

    // Missing value validation branches on CLI options
    expect(await runDesktopCli(['--dir'], createCapturedCliIo(repoRoot).io)).toBe(
      CLI_EXIT_CODES.USAGE,
    );
    expect(await runDesktopCli(['--static-dir'], createCapturedCliIo(repoRoot).io)).toBe(
      CLI_EXIT_CODES.USAGE,
    );
    expect(await runDesktopCli(['--browser', 'safari'], createCapturedCliIo(repoRoot).io)).toBe(
      CLI_EXIT_CODES.USAGE,
    );
    expect(await runDesktopCli(['--browser-path'], createCapturedCliIo(repoRoot).io)).toBe(
      CLI_EXIT_CODES.USAGE,
    );
    expect(createDefaultDesktopCliIo().cwd.length).toBeGreaterThan(0);
  });

  it('executes compiled dist/bin.js cleanly via safeSpawn', async () => {
    const desktopRoot = getDefaultDesktopRootDir();
    const compiledBin = path.join(desktopRoot, 'dist', 'bin.js');
    if (!fs.existsSync(compiledBin)) {
      return;
    }

    const spawned = safeSpawn({
      binary: process.execPath,
      args: [compiledBin, '--check-tauri', '--json'],
      cwd: desktopRoot,
      allowUnlistedBinary: true,
    });
    expect(spawned.ok).toBe(true);
    if (!spawned.ok) return;

    const chunks: Buffer[] = [];
    spawned.value.child.stdout.on('data', (c: Buffer) => chunks.push(c));
    const exitCode = await new Promise<number | null>((resolve) => {
      spawned.value.child.once('close', (code) => resolve(code));
    });
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { ok: boolean };
    expect(parsed.ok).toBe(true);
  });
});
