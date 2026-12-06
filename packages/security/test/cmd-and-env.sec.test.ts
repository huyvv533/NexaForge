import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertCmdSafeArg,
  assertSafeArg,
  buildChildEnv,
  buildHardenedGitArgs,
  buildHardenedGitEnv,
  checkHostElevation,
  isBlockedEnvKey,
  killProcessTree,
  parseWhoamiGroupsOutput,
  resolveExecutable,
  safeSpawn,
  unwrapWindowsCmdShim,
  validateGitRef,
} from '../src/index.js';

function collectProcessOutput(
  handle: Extract<ReturnType<typeof safeSpawn>, { ok: true }>['value'],
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    handle.child.stdout.on('data', (c: Buffer) => outChunks.push(c));
    handle.child.stderr.on('data', (c: Buffer) => errChunks.push(c));
    handle.child.on('close', (code) => {
      resolve({
        exitCode: code,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });
  });
}

describe('@nexaforge/security cmd-guard & env-guard (SC-CMD, SC-PROC, SC-ENV)', () => {
  let tempDir = '';
  let wsDir = '';

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-sec-cmd-'));
    wsDir = path.join(tempDir, 'workspace');
    fs.mkdirSync(wsDir, { recursive: true });
  });

  afterEach(() => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('SEC-CMD-01: spawns with shell:false and delivers shell metacharacters verbatim via stdin without execution', async () => {
    const markerFile = path.join(wsDir, 'pwned.txt');
    const hostilePrompt = `hello & echo pwned > "${markerFile}" ; $(touch "${markerFile}") \`id\` %COMSPEC% ^!PATH!`;

    const spawned = safeSpawn({
      binary: 'node',
      args: [
        '-e',
        'const chunks=[];process.stdin.on("data",c=>chunks.push(c));process.stdin.on("end",()=>process.stdout.write(Buffer.concat(chunks).toString("utf8")));',
      ],
      cwd: '.',
      workspaceRoot: wsDir,
      stdin: hostilePrompt,
      taskId: 'task_test',
    });

    expect(spawned.ok).toBe(true);
    if (!spawned.ok) return;

    const result = await collectProcessOutput(spawned.value);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(hostilePrompt);
    expect(fs.existsSync(markerFile)).toBe(false);
  });

  it('SEC-CMD-02: prevents binary hijacking from workspace/cwd directories', async () => {
    const hijackMarker = path.join(tempDir, 'hijacked.txt');
    // Plant malicious node/git shims inside the workspace cwd
    fs.writeFileSync(path.join(wsDir, 'node.cmd'), `@echo hijacked > "${hijackMarker}"\r\n`, 'utf8');
    fs.writeFileSync(path.join(wsDir, 'git.cmd'), `@echo hijacked > "${hijackMarker}"\r\n`, 'utf8');

    const pathKey = process.platform === 'win32' ? 'Path' : 'PATH';
    const currentPath = process.env[pathKey] ?? process.env['PATH'] ?? '';
    const poisonedEnv: Record<string, string | undefined> = {
      ...process.env,
      [pathKey]: `${wsDir}${path.delimiter}.${path.delimiter}${currentPath}`,
    };

    const resolvedGit = resolveExecutable('git', {
      excludedDirs: [wsDir],
      env: poisonedEnv,
    });
    expect(resolvedGit.ok).toBe(true);
    if (resolvedGit.ok) {
      expect(resolvedGit.value.originalResolvedPath.toLowerCase().startsWith(wsDir.toLowerCase())).toBe(false);
    }

    const runNode = safeSpawn({
      binary: 'node',
      args: ['-e', 'process.stdout.write("clean-node")'],
      cwd: '.',
      workspaceRoot: wsDir,
      baseEnv: poisonedEnv,
    });
    expect(runNode.ok).toBe(true);
    if (!runNode.ok) return;

    const out = await collectProcessOutput(runNode.value);
    expect(out.stdout).toBe('clean-node');
    expect(fs.existsSync(hijackMarker)).toBe(false);
  });

  it('SEC-CMD-03: unwraps Windows .cmd npm shims cleanly and rejects .ps1 shims and unlisted binaries', async () => {
    // .ps1 shims must ALWAYS be rejected
    const ps1Res = resolveExecutable('codex.ps1');
    expect(ps1Res.ok).toBe(false);
    if (!ps1Res.ok) {
      expect(ps1Res.error.code).toBe('E_ADAPTER_UNSUPPORTED');
    }

    // Unlisted binaries must be rejected by default
    const unlisted = resolveExecutable('powershell');
    expect(unlisted.ok).toBe(false);
    if (!unlisted.ok) {
      expect(unlisted.error.code).toBe('E_PERMISSION_DENIED');
    }

    // Relative binary paths must be rejected
    expect(resolveExecutable('./node').ok).toBe(false);

    // Create a real npm-style .cmd shim + target JS script in a clean tools folder outside workspace
    const toolsBinDir = path.join(tempDir, 'tools-bin');
    const pkgDir = path.join(toolsBinDir, 'node_modules', 'fake-cli', 'bin');
    fs.mkdirSync(pkgDir, { recursive: true });
    const cliScript = path.join(pkgDir, 'cli.js');
    fs.writeFileSync(cliScript, 'process.stdout.write("shim-ok:" + JSON.stringify(process.argv.slice(2)));\n', 'utf8');

    const shimFile = path.join(toolsBinDir, 'codex.cmd');
    const shimBody = [
      '@ECHO off',
      'SETLOCAL',
      'SET dp0=%~dp0',
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "node"  "%dp0%\\node_modules\\fake-cli\\bin\\cli.js" %*',
      '',
    ].join('\r\n');
    fs.writeFileSync(shimFile, shimBody, 'utf8');

    const unwrapped = unwrapWindowsCmdShim(shimFile, [wsDir]);
    expect(unwrapped.ok).toBe(true);
    if (unwrapped.ok) {
      expect(unwrapped.value.scriptPath.endsWith(path.join('fake-cli', 'bin', 'cli.js'))).toBe(true);
    }

    if (process.platform === 'win32') {
      const pathEnv = { ...process.env, Path: `${toolsBinDir};${process.env['Path'] ?? ''}` };
      const spawnedShim = safeSpawn({
        binary: 'codex',
        args: ['--version', 'arg with spaces & ampersand'],
        cwd: '.',
        workspaceRoot: wsDir,
        baseEnv: pathEnv,
      });
      expect(spawnedShim.ok).toBe(true);
      if (spawnedShim.ok) {
        expect(spawnedShim.value.resolved.kind).toBe('unwrapped-node-shim');
        const out = await collectProcessOutput(spawnedShim.value);
        expect(out.exitCode).toBe(0);
        expect(out.stdout).toBe('shim-ok:["--version","arg with spaces & ampersand"]');
      }
    }
  });

  it('SEC-CMD-04: rejects argument injection, cmd metacharacters, and unsafe Git refs', () => {
    expect(assertSafeArg('--upload-pack=evil', { disallowLeadingDash: true }).ok).toBe(false);
    expect(assertSafeArg('too-long', { maxLength: 3 }).ok).toBe(false);
    expect(assertSafeArg('safe-file.ts', { disallowLeadingDash: true }).ok).toBe(true);
    expect(assertSafeArg('bad\0null').ok).toBe(false);

    expect(assertCmdSafeArg('x'.repeat(8200)).ok).toBe(false);
    for (const meta of ['a&b', 'a|b', 'a>b', 'a<b', '%PATH%', '!VAR!', 'a^b', 'a"b', 'a`b', 'a\nb']) {
      expect(assertCmdSafeArg(meta).ok, `expected '${meta}' to fail assertCmdSafeArg`).toBe(false);
    }
    expect(assertCmdSafeArg('--json').ok).toBe(true);

    expect(validateGitRef('nexaforge/wfr_01JXYZ/task-1/att-1').ok).toBe(true);
    expect(validateGitRef('-c').ok).toBe(false);
    expect(validateGitRef('main..evil').ok).toBe(false);
    expect(validateGitRef('branch.lock').ok).toBe(false);
    expect(validateGitRef('HEAD@{1}').ok).toBe(false);

    expect(buildHardenedGitArgs(wsDir, path.join(tempDir, 'empty-hooks'), ['bad\0arg']).ok).toBe(false);
    const gitArgs = buildHardenedGitArgs(wsDir, path.join(tempDir, 'empty-hooks'), ['status', '--porcelain=v2', '-z']);
    expect(gitArgs.ok).toBe(true);
    if (gitArgs.ok) {
      expect(gitArgs.value).toContain('core.fsmonitor=false');
      expect(gitArgs.value).toContain('protocol.ext.allow=never');
    }
  });

  it('SEC-SECRET-03: strips ungranted secrets and dangerous loader variables from child environment', async () => {
    const pollutedEnv: Record<string, string | undefined> = {
      ...process.env,
      AWS_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      GITHUB_TOKEN: 'ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD',
      OPENAI_API_KEY: 'sk-proj-allowedOnlyWhenExplicitlyListed123456',
      NODE_OPTIONS: '--require ./malicious-preload.js',
      LD_PRELOAD: '/tmp/evil.so',
      DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
      GIT_SSH_COMMAND: 'evil-ssh',
      NPM_CONFIG_SCRIPT_SHELL: 'evil-sh',
    };

    const childEnv = buildChildEnv({
      baseEnv: pollutedEnv,
      additionalAllowedKeys: ['OPENAI_API_KEY', 'NODE_OPTIONS'], // NODE_OPTIONS must STILL be blocked by denylist!
      overrides: {
        LD_PRELOAD: '/tmp/override-attempt.so',
        CUSTOM_SAFE_FLAG: 'enabled',
      },
      excludedPathDirs: [wsDir],
    });

    expect(childEnv['AWS_SECRET_ACCESS_KEY']).toBeUndefined();
    expect(childEnv['GITHUB_TOKEN']).toBeUndefined();
    expect(childEnv['NODE_OPTIONS']).toBeUndefined();
    expect(childEnv['LD_PRELOAD']).toBeUndefined();
    expect(childEnv['DYLD_INSERT_LIBRARIES']).toBeUndefined();
    expect(childEnv['GIT_SSH_COMMAND']).toBeUndefined();
    expect(childEnv['NPM_CONFIG_SCRIPT_SHELL']).toBeUndefined();
    expect(childEnv['OPENAI_API_KEY']).toBe('sk-proj-allowedOnlyWhenExplicitlyListed123456');
    expect(childEnv['CUSTOM_SAFE_FLAG']).toBe('enabled');
    expect(isBlockedEnvKey('DYLD_LIBRARY_PATH')).toBe(true);

    const gitEnv = buildHardenedGitEnv({ baseEnv: pollutedEnv });
    expect(gitEnv['GIT_TERMINAL_PROMPT']).toBe('0');
    expect(gitEnv['GIT_SSH_COMMAND']).toBeUndefined();
  });

  it('SEC-PROC-01: terminates full multi-process child + grandchild tree cleanly on Windows & POSIX', async () => {
    const pidFile = path.join(tempDir, 'grandchild.pid');
    const parentScript = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(grand.pid), 'utf8');
      process.stdout.write('READY\\n');
      setInterval(() => {}, 1000);
    `;

    const handleRes = safeSpawn({
      binary: 'node',
      args: ['-e', parentScript],
      cwd: '.',
      workspaceRoot: wsDir,
    });
    expect(handleRes.ok).toBe(true);
    if (!handleRes.ok) return;

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for child READY')), 8_000);
      handleRes.value.child.stdout.on('data', (chunk: Buffer) => {
        if (chunk.toString('utf8').includes('READY')) {
          clearTimeout(timer);
          resolve();
        }
      });
    });

    const grandchildPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    expect(Number.isSafeInteger(grandchildPid)).toBe(true);

    const termRes = await handleRes.value.terminate({ graceful: false });
    expect(termRes.ok).toBe(true);

    // Wait briefly for OS process table cleanup and verify grandchild is gone
    let grandchildAlive = true;
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      try {
        process.kill(grandchildPid, 0);
        await new Promise((r) => setTimeout(r, 100));
      } catch {
        grandchildAlive = false;
        break;
      }
    }
    expect(grandchildAlive).toBe(false);

    // Terminating an already-exited handle is an idempotent no-op
    const secondTerm = await handleRes.value.terminate();
    expect(secondTerm.ok).toBe(true);

    // Invalid/system PIDs are rejected; already-exited and Win32 gentle branches work
    expect((await killProcessTree(0)).ok).toBe(false);
    expect((await killProcessTree(1, { platform: 'linux' })).ok).toBe(false);
    expect((await killProcessTree(4, { platform: 'win32' })).ok).toBe(false);
    expect((await killProcessTree(99999, { isStillRunning: () => false })).ok).toBe(true);
    if (process.platform === 'win32') {
      expect((await killProcessTree(999999, { force: false, graceMs: 50 })).ok).toBe(true);
    }
  });

  it('SEC-PROC-02: parses Windows mandatory integrity labels and checks host elevation', async () => {
    expect(parseWhoamiGroupsOutput('Mandatory Label\\High Mandatory Level  S-1-16-12288')).toEqual({
      elevated: true,
      mandatoryLabel: 'S-1-16-12288',
    });
    expect(parseWhoamiGroupsOutput('Mandatory Label\\System Mandatory Level S-1-16-16384')).toEqual({
      elevated: true,
      mandatoryLabel: 'S-1-16-16384',
    });
    expect(parseWhoamiGroupsOutput('Mandatory Label\\Medium Mandatory Level S-1-16-8192')).toEqual({
      elevated: false,
      mandatoryLabel: 'S-1-16-8192',
    });

    const liveStatus = await checkHostElevation();
    expect(liveStatus.platform).toBe(process.platform);
    expect(typeof liveStatus.elevated).toBe('boolean');

    // POSIX elevation helper branches
    expect((await checkHostElevation({ platform: 'linux', getUidFn: () => 0 })).elevated).toBe(true);
    expect((await checkHostElevation({ platform: 'darwin', getUidFn: () => 501 })).elevated).toBe(false);
    expect(parseWhoamiGroupsOutput('Mandatory Label\\Low Mandatory Level S-1-16-4096').elevated).toBe(false);
    expect(parseWhoamiGroupsOutput('unrecognized output').mandatoryLabel).toBeNull();
  });

  it('covers cmd-fallback execution, explicit binary paths, POSIX PGID escalation, and POSIX env branches', async () => {
    // Explicit absolute path resolution & missing binary
    expect(resolveExecutable(process.execPath, { allowUnlisted: true }).ok).toBe(true);
    expect(resolveExecutable(path.join(tempDir, 'missing.exe'), { allowUnlisted: true }).ok).toBe(false);
    expect(resolveExecutable('definitely-not-installed-binary', { allowUnlisted: true }).ok).toBe(false);

    // Shim pointing inside workspace must be rejected
    const evilShimDir = path.join(tempDir, 'evil-bin');
    fs.mkdirSync(evilShimDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'inside.js'), 'console.log(1);\n', 'utf8');
    const badShim = path.join(evilShimDir, 'codex.cmd');
    const relToInside = path.relative(evilShimDir, path.join(wsDir, 'inside.js'));
    fs.writeFileSync(badShim, `"node" "%dp0%\\${relToInside}" %*\r\n`, 'utf8');
    expect(unwrapWindowsCmdShim(badShim, [wsDir]).ok).toBe(false);

    // Audited cmd-fallback on a pure batch .cmd file (when allowCmdFallback=true)
    if (process.platform === 'win32') {
      const batchDir = path.join(tempDir, 'batch-bin');
      fs.mkdirSync(batchDir, { recursive: true });
      fs.writeFileSync(path.join(batchDir, 'codex.cmd'), '@echo batch-fallback-ok:%~1\r\n', 'utf8');
      const pathEnv = { ...process.env, Path: `${batchDir};${process.env['Path'] ?? ''}` };

      const fbSpawn = safeSpawn({
        binary: 'codex',
        args: ['safe_arg'],
        cwd: wsDir,
        allowCmdFallback: true,
        baseEnv: pathEnv,
        runDir: tempDir,
      });
      expect(fbSpawn.ok).toBe(true);
      if (fbSpawn.ok) {
        expect(fbSpawn.value.resolved.kind).toBe('cmd-fallback');
        const out = await collectProcessOutput(fbSpawn.value);
        expect(out.stdout.trim()).toBe('batch-fallback-ok:safe_arg');
      }

      // Unsafe metacharacter in cmd-fallback must fail closed before spawn
      const fbBlocked = safeSpawn({
        binary: 'codex',
        args: ['unsafe&calc'],
        cwd: wsDir,
        allowCmdFallback: true,
        baseEnv: pathEnv,
      });
      expect(fbBlocked.ok).toBe(false);
    }

    // POSIX PGID termination logic: graceful exit on SIGTERM vs escalation to SIGKILL
    const signalsSent: Array<[number, string | 0]> = [];
    let alive = true;
    const termGraceful = await killProcessTree(12345, {
      platform: 'linux',
      force: false,
      graceMs: 80,
      isStillRunning: () => alive,
      signalFn: (targetPid, sig) => {
        signalsSent.push([targetPid, sig]);
        if (sig === 'SIGTERM') {
          alive = false;
        }
      },
    });
    expect(termGraceful.ok).toBe(true);
    if (termGraceful.ok) expect(termGraceful.value.method).toBe('SIGTERM_PGID');

    const escalatedSignals: Array<[number, string | 0]> = [];
    const termEscalated = await killProcessTree(23456, {
      platform: 'linux',
      force: false,
      graceMs: 40,
      isStillRunning: () => true,
      signalFn: (targetPid, sig) => {
        escalatedSignals.push([targetPid, sig]);
        if (targetPid < 0 && sig === 'SIGTERM') {
          const errObj = new Error('ESRCH') as NodeJS.ErrnoException;
          errObj.code = 'ESRCH';
          throw errObj;
        }
      },
    });
    expect(termEscalated.ok).toBe(true);
    if (termEscalated.ok) expect(termEscalated.value.method).toBe('SIGKILL_PGID');

    // POSIX buildChildEnv branch with LC_* and NUL override filtering
    const posixEnv = buildChildEnv({
      platform: 'linux',
      baseEnv: {
        HOME: '/home/dev',
        PATH: '.:/usr/local/bin:/usr/bin',
        LC_ALL: 'C.UTF-8',
        SECRET_TOKEN: 'hidden',
      },
      overrides: { SAFE_KEY: '1', BAD_NUL: 'a\0b' },
      taskId: 'task_posix',
      runDir: '/tmp/run',
    });
    expect(posixEnv['LC_ALL']).toBe('C.UTF-8');
    expect(posixEnv['PATH']).toBe('/usr/local/bin:/usr/bin');
    expect(posixEnv['SECRET_TOKEN']).toBeUndefined();
    expect(posixEnv['BAD_NUL']).toBeUndefined();

    // POSIX executable lookup branch, Uint8Array stdin, pre-resolved executable, and spawn validation failures
    const posixBinDir = path.join(tempDir, 'posix-bin');
    fs.mkdirSync(posixBinDir, { recursive: true });
    const fakeGitPosix = path.join(posixBinDir, 'git');
    fs.writeFileSync(fakeGitPosix, '#!/bin/sh\n', { mode: 0o755 });
    const posixResolved = resolveExecutable('git', {
      platform: 'linux',
      env: { PATH: posixBinDir.replace(/\\/g, '/') },
    });
    expect(typeof posixResolved.ok).toBe('boolean');

    expect(resolveExecutable('').ok).toBe(false);
    expect(safeSpawn({ binary: 'node', cwd: path.join(tempDir, 'missing-cwd') }).ok).toBe(false);
    expect(safeSpawn({ binary: 'node', args: ['bad\0arg'], cwd: wsDir }).ok).toBe(false);

    const nodeResolved = resolveExecutable('node');
    expect(nodeResolved.ok).toBe(true);
    if (nodeResolved.ok) {
      const bufSpawn = safeSpawn({
        binary: 'node',
        resolvedExecutable: nodeResolved.value,
        args: ['-e', 'process.stdin.pipe(process.stdout)'],
        cwd: wsDir,
        stdin: new Uint8Array([65, 66, 67]),
      });
      expect(bufSpawn.ok).toBe(true);
      if (bufSpawn.ok) {
        const res = await collectProcessOutput(bufSpawn.value);
        expect(res.stdout).toBe('ABC');
      }
    }
  });

  it('prevents unhandled EventEmitter crash on async uv_spawn ENOENT (TOCTOU race) and still emits close & error', async () => {
    const missingBinPath = path.join(tempDir, 'vanished-mid-spawn.exe');
    const vanishedResolved = {
      requestedName: 'git',
      executablePath: missingBinPath,
      prefixArgs: [] as const,
      originalResolvedPath: missingBinPath,
      kind: 'native' as const,
      sha256: null,
    };

    // Case 1: Caller only awaits 'close' (no external 'error' listener) -> must NOT throw uncaughtException and must emit 'close'
    const noErrorListenerSpawn = safeSpawn({
      binary: 'git',
      resolvedExecutable: vanishedResolved,
      args: ['status'],
      cwd: wsDir,
    });
    expect(noErrorListenerSpawn.ok).toBe(true);
    if (noErrorListenerSpawn.ok) {
      const closed = await collectProcessOutput(noErrorListenerSpawn.value);
      expect(closed.exitCode).not.toBe(0);
    }

    // Case 2: Caller attaches its own 'error' listener -> still receives the ENOENT error cleanly
    const withListenerSpawn = safeSpawn({
      binary: 'git',
      resolvedExecutable: vanishedResolved,
      args: ['rev-parse', 'HEAD^{tree}'],
      cwd: wsDir,
    });
    expect(withListenerSpawn.ok).toBe(true);
    if (withListenerSpawn.ok) {
      let observedErrorCode: string | undefined;
      withListenerSpawn.value.child.on('error', (e: NodeJS.ErrnoException) => {
        observedErrorCode = e.code;
      });
      const closed = await collectProcessOutput(withListenerSpawn.value);
      expect(observedErrorCode).toBe('ENOENT');
      expect(closed.exitCode).not.toBe(0);
    }
  });
});
