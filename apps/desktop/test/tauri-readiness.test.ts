// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkTauriBuildReadiness,
  getDefaultDesktopRootDir,
  loadTauriConfig,
  loadTauriDefaultCapability,
  validateTauriSecurityConfig,
} from '../src/index.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function cloneSrcTauriToTemp(): string {
  const tempDesktopRoot = createTempDir('nexaforge-tauri-cfg-');
  const realSrcTauri = path.join(getDefaultDesktopRootDir(), 'src-tauri');
  fs.cpSync(realSrcTauri, path.join(tempDesktopRoot, 'src-tauri'), { recursive: true });
  return tempDesktopRoot;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Tauri v2 configuration & least-privilege security rules', () => {
  it('validates canonical apps/desktop/src-tauri configuration and core-only capabilities', () => {
    const desktopRoot = getDefaultDesktopRootDir();
    const confRes = loadTauriConfig(desktopRoot);
    expect(confRes.ok).toBe(true);
    if (!confRes.ok) return;

    expect(confRes.value.productName).toBe('NexaForge Studio');
    expect(confRes.value.identifier).toBe('dev.nexaforge.studio');
    expect(confRes.value.build.frontendDist).toBe('../../web/dist');
    expect(confRes.value.app.withGlobalTauri).toBe(false);
    expect(confRes.value.app.windows[0]?.width).toBe(1440);
    expect(confRes.value.app.windows[0]?.height).toBe(900);
    expect(confRes.value.app.security.csp).toBe(
      "default-src 'self'; connect-src 'self' http://127.0.0.1:*; img-src 'self' data:; style-src 'self' 'unsafe-inline'",
    );

    const capRes = loadTauriDefaultCapability(desktopRoot);
    expect(capRes.ok).toBe(true);
    if (!capRes.ok) return;

    expect(capRes.value.identifier).toBe('default');
    expect(capRes.value.permissions.length).toBeGreaterThan(0);
    for (const permission of capRes.value.permissions) {
      expect(permission.startsWith('core:')).toBe(true);
      expect(permission.includes('shell')).toBe(false);
    }

    const validation = validateTauriSecurityConfig(desktopRoot);
    expect(validation.valid).toBe(true);
    expect(validation.errors).toEqual([]);
  });

  it('rejects dangerous shell-open / filesystem capabilities and weakened CSP directives', () => {
    const tempDesktop = cloneSrcTauriToTemp();
    const confPath = path.join(tempDesktop, 'src-tauri', 'tauri.conf.json');
    const capPath = path.join(tempDesktop, 'src-tauri', 'capabilities', 'default.json');

    const mutatedConf = JSON.parse(fs.readFileSync(confPath, 'utf8')) as Record<string, unknown>;
    mutatedConf['productName'] = 'Wrong Product';
    mutatedConf['identifier'] = 'com.wrong.id';
    mutatedConf['build'] = { frontendDist: '../wrong' };
    mutatedConf['app'] = {
      withGlobalTauri: true,
      windows: [{ label: 'main', title: 'NexaForge Studio', width: 800, height: 600 }],
      security: {
        csp: "default-src 'self' 'unsafe-eval'; connect-src 'self' https://telemetry.evil.example; img-src 'self'; style-src 'self'",
        capabilities: ['default'],
        dangerousDisableAssetCspModification: true,
      },
    };
    fs.writeFileSync(confPath, JSON.stringify(mutatedConf, null, 2), 'utf8');

    const mutatedCap = JSON.parse(fs.readFileSync(capPath, 'utf8')) as Record<string, unknown>;
    mutatedCap['permissions'] = ['core:window:default', 'shell:allow-open', 'shell:allow-execute', 'custom:plugin'];
    fs.writeFileSync(capPath, JSON.stringify(mutatedCap, null, 2), 'utf8');

    const validation = validateTauriSecurityConfig(tempDesktop);
    expect(validation.valid).toBe(false);
    expect(validation.errors.some((e) => e.includes('NexaForge Studio'))).toBe(true);
    expect(validation.errors.some((e) => e.includes('dev.nexaforge.studio'))).toBe(true);
    expect(validation.errors.some((e) => e.includes('1440x900'))).toBe(true);
    expect(validation.errors.some((e) => e.includes("'unsafe-eval'"))).toBe(true);
    expect(validation.errors.some((e) => e.includes('https://telemetry.evil.example'))).toBe(true);
    expect(validation.errors.some((e) => e.includes('shell:allow-open'))).toBe(true);
    expect(validation.errors.some((e) => e.includes('shell:allow-execute'))).toBe(true);
    expect(validation.errors.some((e) => e.includes('custom:plugin'))).toBe(true);
  });

  it('detects missing Rust files and malformed JSON config cleanly', () => {
    const tempDesktop = cloneSrcTauriToTemp();
    fs.rmSync(path.join(tempDesktop, 'src-tauri', 'Cargo.toml'), { force: true });
    fs.writeFileSync(path.join(tempDesktop, 'src-tauri', 'tauri.conf.json'), '{ malformed json', 'utf8');
    fs.writeFileSync(
      path.join(tempDesktop, 'src-tauri', 'capabilities', 'default.json'),
      JSON.stringify({ identifier: '' }),
      'utf8',
    );

    const validation = validateTauriSecurityConfig(tempDesktop);
    expect(validation.valid).toBe(false);
    expect(validation.errors.some((e) => e.includes('Cargo.toml'))).toBe(true);
    expect(validation.errors.some((e) => e.includes('Failed to parse tauri.conf.json'))).toBe(true);
    expect(validation.errors.some((e) => e.includes('Invalid capabilities/default.json'))).toBe(true);
  });
});

describe('checkTauriBuildReadiness honest toolchain gating', () => {
  it('honestly reports RUST_TOOLCHAIN_NOT_INSTALLED and zero fake binaries on hosts without Rust', () => {
    const emptyPathEnv: Record<string, string> = {
      Path: 'C:\\Windows\\System32',
      PATH: '/usr/bin:/bin',
    };
    const report = checkTauriBuildReadiness({ env: emptyPathEnv });
    expect(report.ready).toBe(false);
    expect(report.status).toBe('RUST_TOOLCHAIN_NOT_INSTALLED');
    expect(report.cargo.installed).toBe(false);
    expect(report.rustc.installed).toBe(false);
    expect(report.securityValidation.valid).toBe(true);
    expect(report.nativeArtifactPaths).toEqual([]);
    expect(report.fallbackMode).toBe('NODE_CHROMIUM_APP_LAUNCHER');
    expect(report.skipStatus).toContain('SKIPPED_NATIVE_RUST_BUNDLE');

    // Also verify real host environment (ADR-004 verified host without cargo) never fakes an artifact
    const liveHostReport = checkTauriBuildReadiness();
    expect(liveHostReport.nativeArtifactPaths).toEqual([]);
    if (!liveHostReport.cargo.installed || !liveHostReport.rustc.installed) {
      expect(liveHostReport.ready).toBe(false);
      expect(liveHostReport.status).toBe('RUST_TOOLCHAIN_NOT_INSTALLED');
    }
  });

  it('transitions to READY or TAURI_CONFIG_INVALID when cargo and rustc exist on safe PATH', () => {
    const fakeBinDir = createTempDir('nexaforge-fake-rust-bin-');
    if (process.platform === 'win32') {
      const scriptPath = path.join(fakeBinDir, 'rust-stub.mjs');
      fs.writeFileSync(scriptPath, 'process.stdout.write("1.84.0\\n");\n', 'utf8');
      const cmdBody = '@echo off\r\n"%~dp0\\rust-stub.mjs"\r\n';
      fs.writeFileSync(path.join(fakeBinDir, 'cargo.cmd'), cmdBody, 'utf8');
      fs.writeFileSync(path.join(fakeBinDir, 'rustc.cmd'), cmdBody, 'utf8');
    } else {
      for (const name of ['cargo', 'rustc']) {
        const p = path.join(fakeBinDir, name);
        fs.writeFileSync(p, '#!/bin/sh\necho "1.84.0"\n', { mode: 0o755 });
      }
    }

    const envWithRust: Record<string, string> = {
      ...process.env,
      Path: fakeBinDir,
      PATH: fakeBinDir,
    } as Record<string, string>;

    const readyReport = checkTauriBuildReadiness({
      env: envWithRust,
      excludedDirs: [],
    });
    expect(readyReport.cargo.installed).toBe(true);
    expect(readyReport.rustc.installed).toBe(true);
    expect(readyReport.ready).toBe(true);
    expect(readyReport.status).toBe('READY');
    expect(readyReport.skipStatus).toBeNull();

    // Verify workspace-hijacked toolchain binary inside excludedDirs is rejected!
    const hijackedReport = checkTauriBuildReadiness({
      env: envWithRust,
      excludedDirs: [fakeBinDir],
    });
    expect(hijackedReport.ready).toBe(false);
    expect(hijackedReport.status).toBe('RUST_TOOLCHAIN_NOT_INSTALLED');

    // Verify TAURI_CONFIG_INVALID when toolchain is present but config is broken
    const brokenDesktop = cloneSrcTauriToTemp();
    fs.rmSync(path.join(brokenDesktop, 'src-tauri', 'build.rs'), { force: true });
    const bundleDir = path.join(brokenDesktop, 'src-tauri', 'target', 'release', 'bundle', 'nsis');
    fs.mkdirSync(bundleDir, { recursive: true });
    const tempBundleMarker = path.join(bundleDir, 'sample-bundle.exe');
    fs.writeFileSync(tempBundleMarker, 'temp-test-marker', 'utf8');

    const invalidCfgReport = checkTauriBuildReadiness({
      desktopRootDir: brokenDesktop,
      env: envWithRust,
      excludedDirs: [],
    });
    expect(invalidCfgReport.ready).toBe(false);
    expect(invalidCfgReport.status).toBe('TAURI_CONFIG_INVALID');
    expect(invalidCfgReport.nativeArtifactPaths).toContain(tempBundleMarker);
  });
});
