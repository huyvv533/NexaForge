// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acquireSingleInstanceLock,
  buildBrowserCandidateSpecs,
  buildChromiumAppModeArgs,
  defaultIsProcessAlive,
  findInstalledChromiumBrowser,
  releaseSingleInstanceLock,
} from '../src/index.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Single-instance lockfile (<nexaforgeDir>/runtime/desktop.lock)', () => {
  it('acquires exclusive lock, blocks live contenders, protects foreign lockIds, and releases idempotently', () => {
    const nexaDir = path.join(createTempDir('nexaforge-lock-'), '.nexaforge');
    const first = acquireSingleInstanceLock(nexaDir, {
      pid: process.pid,
      host: '127.0.0.1',
      requestedPort: 7420,
      repoRoot: path.dirname(nexaDir),
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    expect(fs.existsSync(first.value.lockPath)).toBe(true);
    expect(first.value.metadata.pid).toBe(process.pid);
    expect(defaultIsProcessAlive(process.pid)).toBe(true);
    expect(defaultIsProcessAlive(-5)).toBe(false);

    // Second live instance must be blocked with E_LEASE_CONFLICT
    const contender = acquireSingleInstanceLock(nexaDir, {
      pid: process.pid,
      requestedPort: 7420,
    });
    expect(contender.ok).toBe(false);
    if (!contender.ok) {
      expect(contender.error.code).toBe('E_LEASE_CONFLICT');
      expect(contender.error.message).toContain(String(process.pid));
    }

    // Wrong expectedLockId must refuse to delete active lock
    const wrongRelease = releaseSingleInstanceLock(nexaDir, 'dsklock_wrong_owner');
    expect(wrongRelease.ok).toBe(false);
    if (!wrongRelease.ok) {
      expect(wrongRelease.error.code).toBe('E_LEASE_CONFLICT');
    }
    expect(fs.existsSync(first.value.lockPath)).toBe(true);

    // Legitimate owner release removes lockfile and is idempotent
    const rel1 = first.value.release();
    expect(rel1.ok).toBe(true);
    if (rel1.ok) expect(rel1.value).toBe(true);
    expect(fs.existsSync(first.value.lockPath)).toBe(false);

    const rel2 = first.value.release();
    expect(rel2.ok).toBe(true);
    if (rel2.ok) expect(rel2.value).toBe(false);

    const rel3 = releaseSingleInstanceLock(nexaDir);
    expect(rel3.ok).toBe(true);
    if (rel3.ok) expect(rel3.value).toBe(false);
  });

  it('recovers stale locks from dead PIDs unless recoverStale is false', () => {
    const nexaDir = path.join(createTempDir('nexaforge-stale-lock-'), '.nexaforge');
    const runtimeDir = path.join(nexaDir, 'runtime');
    fs.mkdirSync(runtimeDir, { recursive: true });
    const lockPath = path.join(runtimeDir, 'desktop.lock');

    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        lockId: 'dsklock_dead_instance',
        pid: 999_999_991,
        startedAt: '2026-12-01T00:00:00.000Z',
        host: '127.0.0.1',
        requestedPort: 7420,
        repoRoot: path.dirname(nexaDir),
      }),
      'utf8',
    );

    const blockedNoRecovery = acquireSingleInstanceLock(nexaDir, {
      recoverStale: false,
      isPidAlive: () => false,
    });
    expect(blockedNoRecovery.ok).toBe(false);
    if (!blockedNoRecovery.ok) {
      expect(blockedNoRecovery.error.code).toBe('E_LEASE_CONFLICT');
    }

    const recovered = acquireSingleInstanceLock(nexaDir, {
      recoverStale: true,
      isPidAlive: () => false,
    });
    expect(recovered.ok).toBe(true);
    if (recovered.ok) {
      expect(recovered.value.metadata.lockId).not.toBe('dsklock_dead_instance');
      // Release by explicit lockPath string
      const relByPath = releaseSingleInstanceLock(
        recovered.value.lockPath,
        recovered.value.metadata.lockId,
      );
      expect(relByPath.ok).toBe(true);
    }

    // Corrupt/empty lockfile recovery
    fs.writeFileSync(lockPath, '', 'utf8');
    const fromEmpty = acquireSingleInstanceLock(nexaDir, { recoverStale: true });
    expect(fromEmpty.ok).toBe(true);
    if (fromEmpty.ok) {
      fromEmpty.value.release();
    }
  });
});

describe('Cross-platform Chromium browser discovery & app-mode argv builder', () => {
  it('discovers installed Chromium browser on the current host and honors preferredBrowser', () => {
    const discovered = findInstalledChromiumBrowser();
    if (process.platform === 'win32') {
      expect(discovered.ok).toBe(true);
      if (discovered.ok) {
        expect(['chrome', 'edge', 'chromium', 'brave']).toContain(discovered.value.kind);
        expect(fs.existsSync(discovered.value.executablePath)).toBe(true);
      }

      const edgePath = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
      if (fs.existsSync(edgePath)) {
        const edgePref = findInstalledChromiumBrowser({ preferredBrowser: 'edge' });
        expect(edgePref.ok).toBe(true);
        if (edgePref.ok) {
          expect(edgePref.value.kind).toBe('edge');
          expect(edgePref.value.executablePath.toLowerCase()).toContain('msedge.exe');
        }
      }
    }
  });

  it('builds candidate lists for win32, darwin, and linux and handles missing/hijacked browsers safely', () => {
    const winSpecs = buildBrowserCandidateSpecs(
      'win32',
      { LOCALAPPDATA: 'C:\\Users\\Test\\AppData\\Local' },
      'edge',
    );
    expect(winSpecs[0]?.kind).toBe('edge');
    expect(winSpecs.some((s) => s.kind === 'chrome')).toBe(true);

    const macSpecs = buildBrowserCandidateSpecs('darwin', {}, 'chrome');
    expect(macSpecs[0]?.target).toContain('/Applications/Google Chrome.app');

    const linuxSpecs = buildBrowserCandidateSpecs('linux', {}, 'chromium');
    expect(linuxSpecs[0]?.kind).toBe('chromium');
    expect(linuxSpecs.some((s) => s.target === '/usr/bin/google-chrome')).toBe(true);

    // Isolated empty PATH on synthetic linux platform returns E_ADAPTER_UNAVAILABLE
    const noneFound = findInstalledChromiumBrowser({
      platform: 'freebsd',
      env: { PATH: '/nonexistent-dir' },
    });
    expect(noneFound.ok).toBe(false);
    if (!noneFound.ok) {
      expect(noneFound.error.code).toBe('E_ADAPTER_UNAVAILABLE');
    }

    // Rejects workspace-contained explicitExecutablePath (binary hijacking defense)
    const wsDir = createTempDir('nexaforge-ws-hijack-');
    const fakeBrowser = path.join(wsDir, process.platform === 'win32' ? 'chrome.exe' : 'chrome');
    fs.writeFileSync(fakeBrowser, 'stub', { mode: 0o755 });
    const hijacked = findInstalledChromiumBrowser({
      explicitExecutablePath: fakeBrowser,
      excludedDirs: [wsDir],
    });
    expect(hijacked.ok).toBe(false);
    if (!hijacked.ok) {
      expect(hijacked.error.code).toBe('E_PERMISSION_DENIED');
    }
  });

  it('constructs strict chromeless --app and headless argv arrays and rejects control characters', () => {
    const appArgs = buildChromiumAppModeArgs({
      authenticatedUrl: 'http://127.0.0.1:7420/?token=abc1234567890123456',
      profileDir: 'C:\\temp\\desktop-profile',
      width: 1440,
      height: 900,
    });
    expect(appArgs.ok).toBe(true);
    if (appArgs.ok) {
      expect(appArgs.value).toContain('--app=http://127.0.0.1:7420/?token=abc1234567890123456');
      expect(appArgs.value).toContain('--user-data-dir=C:\\temp\\desktop-profile');
      expect(appArgs.value).toContain('--no-first-run');
      expect(appArgs.value).toContain('--window-size=1440,900');
    }

    const headlessArgs = buildChromiumAppModeArgs({
      authenticatedUrl: 'http://127.0.0.1:7420/?token=abc1234567890123456',
      profileDir: '/tmp/desktop-profile',
      headless: true,
    });
    expect(headlessArgs.ok).toBe(true);
    if (headlessArgs.ok) {
      expect(headlessArgs.value).toContain('--headless=new');
      expect(headlessArgs.value).toContain('--dump-dom');
    }

    const unsafeArgs = buildChromiumAppModeArgs({
      authenticatedUrl: 'http://127.0.0.1:7420/?token=bad\x00token',
      profileDir: '/tmp/desktop-profile',
    });
    expect(unsafeArgs.ok).toBe(false);
  });
});
