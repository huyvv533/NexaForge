// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertNotElevated,
  BoundedOutputCollector,
  checkElevationStatus,
  getIsolationMetadata,
  getProcessStartTime,
  isProcessAlive,
  isValidTargetPid,
  parseProcessStartTime,
  parseTaskkillTerminatedPids,
  parseWindowsWhoamiGroups,
  probeContainerRuntime,
  ProcessSupervisor,
  terminateProcessTree,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-sandbox-test-'));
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

describe('@nexaforge/sandbox — elevation & isolation metadata', () => {
  it('parses Windows whoami /groups mandatory integrity labels accurately (SC-PROC-03)', () => {
    expect(parseWindowsWhoamiGroups('Mandatory Label\\System Mandatory Level S-1-16-16384')).toEqual({
      elevated: true,
      mandatoryLabel: 'S-1-16-16384',
    });
    expect(parseWindowsWhoamiGroups('Mandatory Label\\High Mandatory Level S-1-16-12288')).toEqual({
      elevated: true,
      mandatoryLabel: 'S-1-16-12288',
    });
    expect(parseWindowsWhoamiGroups('Mandatory Label\\Medium Plus S-1-16-8448')).toEqual({
      elevated: false,
      mandatoryLabel: 'S-1-16-8448',
    });
    expect(parseWindowsWhoamiGroups('Mandatory Label\\Medium Mandatory Level S-1-16-8192')).toEqual({
      elevated: false,
      mandatoryLabel: 'S-1-16-8192',
    });
    expect(parseWindowsWhoamiGroups('Mandatory Label\\Low Mandatory Level S-1-16-4096')).toEqual({
      elevated: false,
      mandatoryLabel: 'S-1-16-4096',
    });
    expect(parseWindowsWhoamiGroups('no sid output')).toEqual({
      elevated: false,
      mandatoryLabel: null,
    });
  });

  it('checks real host elevation and blocks simulated elevated execution with E_PERMISSION_DENIED', async () => {
    const live = await checkElevationStatus();
    expect(typeof live.elevated).toBe('boolean');
    expect(live.platform).toBe(process.platform);

    const deniedWin = await assertNotElevated({
      platformOverride: 'win32',
      execWhoamiGroupsOverride: async () => 'High Mandatory Level S-1-16-12288',
    });
    expect(deniedWin.ok).toBe(false);
    if (!deniedWin.ok) {
      expect(deniedWin.error.code).toBe('E_PERMISSION_DENIED');
    }

    const allowedPosix = await assertNotElevated({
      platformOverride: 'linux',
      getUidOverride: () => 1000,
      getEuidOverride: () => 1000,
    });
    expect(allowedPosix.ok).toBe(true);

    const deniedRoot = await assertNotElevated({
      platformOverride: 'linux',
      getUidOverride: () => 0,
      getEuidOverride: () => 0,
    });
    expect(deniedRoot.ok).toBe(false);

    const fallbackWin = await checkElevationStatus({
      platformOverride: 'win32',
      execWhoamiGroupsOverride: async () => {
        throw new Error('whoami unavailable');
      },
    });
    expect(fallbackWin.method).toBe('fallback');
    expect(fallbackWin.elevated).toBe(false);
  });

  it('reports honest non-sandbox IsolationMetadata for T0/T1 and probes T2 containers truthfully (SC-SBX)', async () => {
    const t0 = getIsolationMetadata('T0_WORKTREE');
    expect(t0.isSecuritySandbox).toBe(false);
    expect(t0.preventiveFilesystemIsolation).toBe(false);
    expect(t0.preventiveNetworkIsolation).toBe(false);
    expect(t0.warning).toContain('NOT a security sandbox');

    const t1 = getIsolationMetadata('T1_RESTRICTED_ENV');
    expect(t1.isSecuritySandbox).toBe(false);
    expect(t1.preventiveFilesystemIsolation).toBe(false);

    const t2Missing = getIsolationMetadata('T2_CONTAINER', {
      available: false,
      engine: null,
      executablePath: null,
      version: null,
      daemonResponsive: false,
      reason: 'docker not installed',
    });
    expect(t2Missing.isSecuritySandbox).toBe(false);
    expect(t2Missing.warning).toContain('unavailable');

    // Wave 1 has no container execution runner: even with a live runtime, T2 never claims a boundary.
    const t2Ready = getIsolationMetadata('T2_CONTAINER', {
      available: true,
      engine: 'docker',
      executablePath: 'docker',
      version: 'Docker 27.0.0',
      daemonResponsive: true,
      reason: null,
    });
    expect(t2Ready.isSecuritySandbox).toBe(false);
    expect(t2Ready.preventiveFilesystemIsolation).toBe(false);
    expect(t2Ready.preventiveNetworkIsolation).toBe(false);
    expect(t2Ready.warning).toContain('docker available');
    expect(getIsolationMetadata('T2_CONTAINER').warning).toContain('unprobed');

    const t3 = getIsolationMetadata('T3_OS_SANDBOX');
    expect(t3.isSecuritySandbox).toBe(false);

    const mockedAvailable = await probeContainerRuntime({
      probeCommandOverride: async (_engine, args) => ({
        exitCode: 0,
        stdout: args[0] === '--version' ? 'Docker version 27.1.0' : '27.1.0',
        stderr: '',
      }),
    });
    expect(mockedAvailable.available).toBe(true);
    expect(mockedAvailable.engine).toBe('docker');

    const mockedDaemonDown = await probeContainerRuntime({
      probeCommandOverride: async (_engine, args) =>
        args[0] === '--version'
          ? { exitCode: 0, stdout: 'Docker version 27.1.0', stderr: '' }
          : { exitCode: 1, stdout: '', stderr: 'Cannot connect to daemon' },
    });
    expect(mockedDaemonDown.available).toBe(false);
    expect(mockedDaemonDown.daemonResponsive).toBe(false);

    // Neither engine answers `--version` -> honest "none found".
    const noneAnswer = await probeContainerRuntime({
      probeCommandOverride: async () => ({ exitCode: 1, stdout: '', stderr: 'not found' }),
    });
    expect(noneAnswer.engine).toBeNull();
    // Empty version string is reported as `null`, never invented.
    const emptyVersion = await probeContainerRuntime({
      probeCommandOverride: async (engine) => ({ exitCode: engine === 'podman' ? 0 : 1, stdout: '', stderr: '' }),
    });
    expect(emptyVersion.engine).toBe('podman');
    expect(emptyVersion.version).toBeNull();

    // Real spawn of a missing binary path -> failed probe, not an exception.
    const missingBinary = await probeContainerRuntime({
      platformOverride: 'linux',
      findExecutableOverride: () => path.join(os.tmpdir(), 'nf-no-such-docker-binary'),
    });
    expect(missingBinary.available).toBe(false);

    const liveProbe = await probeContainerRuntime();
    expect(typeof liveProbe.available).toBe('boolean');

    // Exercise real `execProbe` path using `process.execPath` (`node --version` succeeds, `node info ...` fails cleanly)
    const realExeProbe = await probeContainerRuntime({
      platformOverride: process.platform,
      findExecutableOverride: (engine) => (engine === 'docker' ? process.execPath : null),
    });
    expect(realExeProbe.available).toBe(false);
    expect(realExeProbe.version).toContain('v');
    expect(realExeProbe.daemonResponsive).toBe(false);

    // Non-.exe on win32 skipped cleanly
    const cmdSkipped = await probeContainerRuntime({
      platformOverride: 'win32',
      findExecutableOverride: () => 'C:\\fake\\docker.cmd',
    });
    expect(cmdSkipped.available).toBe(false);

    const fallbackUnknownPlatform = await checkElevationStatus({
      platformOverride: 'aix',
      getUidOverride: () => undefined,
      getEuidOverride: () => undefined,
    });
    expect(fallbackUnknownPlatform.method).toBe('fallback');
  });
});

describe('@nexaforge/sandbox — BoundedOutputCollector & process-tree helpers', () => {
  it('redacts secrets split across chunk boundaries and enforces byte caps in cap & ring modes', () => {
    const collector = new BoundedOutputCollector({ maxBytes: 512, mode: 'cap' });
    const fakeToken = `ghp_${'A1b2C3d4E5f6'.repeat(4)}`; // 52-char GitHub PAT pattern
    const part1 = `prefix line\nTOKEN=${fakeToken.slice(0, 12)}`;
    const part2 = `${fakeToken.slice(12)}\nsuffix ${'X'.repeat(800)}\n`;

    collector.push(Buffer.from(part1, 'utf8'));
    collector.push(Buffer.from(part2, 'utf8'));
    const out = collector.finalize();

    expect(out.text).not.toContain(fakeToken);
    expect(out.redactionCount).toBeGreaterThanOrEqual(1);
    expect(out.truncated).toBe(true);
    expect(out.text).toContain('[NEXAFORGE_OUTPUT_TRUNCATED]');
    expect(out.sha256).toMatch(/^[a-f0-9]{64}$/);
    // Idempotent second finalize call
    expect(collector.finalize()).toEqual(out);

    const ring = new BoundedOutputCollector({ maxBytes: 300, mode: 'ring' });
    ring.push('A'.repeat(500));
    ring.push('TAIL_MARKER_END');
    const ringOut = ring.finalize();
    expect(ringOut.truncated).toBe(true);
    expect(ringOut.text).toContain('TAIL_MARKER_END');
    expect(() => ring.push('after-finalize')).toThrow();

    // Multi-chunk incremental ring eviction (partial + full head buffer eviction)
    const ringIncremental = new BoundedOutputCollector({ maxBytes: 700, mode: 'ring' });
    ringIncremental.push('B'.repeat(600) + '\n');
    ringIncremental.push('C'.repeat(350) + '\n');
    ringIncremental.push('D'.repeat(250) + 'FINAL_RING_MARKER\n');
    const ringIncOut = ringIncremental.finalize();
    expect(ringIncOut.truncated).toBe(true);
    expect(ringIncOut.text).toContain('FINAL_RING_MARKER');
  });

  it('validates target PIDs, parses taskkill output, inspects start time, and tests POSIX & PID-reuse guards', async () => {
    expect(isValidTargetPid(0, 'win32')).toBe(false);
    expect(isValidTargetPid(4, 'win32')).toBe(false);
    expect(isValidTargetPid(1.5, 'win32')).toBe(false);
    expect(isValidTargetPid(100, 'win32')).toBe(true);
    expect(isValidTargetPid(1, 'linux')).toBe(false);
    expect(isProcessAlive(process.pid)).toBe(true);
    expect(isProcessAlive(999_999_991)).toBe(false);
    expect(isProcessAlive(-5)).toBe(false);

    const pids = parseTaskkillTerminatedPids(
      'SUCCESS: The process with PID 23456 (child of PID 12345) has been terminated.\r\nSUCCESS: The process with PID 12345 has been terminated.',
      12345,
    );
    expect(pids).toEqual([23456, 12345]);
    expect(parseTaskkillTerminatedPids('no pid matches', 54321)).toEqual([54321]);

    const invalidKill = await terminateProcessTree(0);
    expect(invalidKill.method).toBe('INVALID_PID');
    expect(invalidKill.terminated).toBe(false);

    // Dead PID returns ALREADY_EXITED immediately
    const deadKill = await terminateProcessTree(999_999_992);
    expect(deadKill.method).toBe('ALREADY_EXITED');
    expect(deadKill.terminated).toBe(true);

    const myStart = await getProcessStartTime(process.pid);
    if (myStart !== null) {
      expect(myStart).toBeLessThanOrEqual(Date.now() + 5_000);
      // PID-reuse start-time drift protection (`SC-PROC-01`)
      const drifted = await terminateProcessTree(process.pid, {
        expectedStartTimeMs: 1_000,
      });
      expect(drifted.terminated).toBe(false);
      expect(drifted.method).toBe('ALREADY_EXITED');
      expect(drifted.warning).toContain('drifted');
    }

    expect(await getProcessStartTime(0)).toBeNull();
    expect(parseProcessStartTime('1733300000000', 'win32')).toBe(1_733_300_000_000);
    expect(parseProcessStartTime('not-a-number', 'win32')).toBeNull();
    expect(parseProcessStartTime(null, 'linux')).toBeNull();

    // A ChildProcess that already exited is never signalled (PID-reuse guard, SC-PROC-01).
    const { spawn } = await import('node:child_process');
    const quick = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
    await new Promise<void>((resolve) => quick.once('exit', () => resolve()));
    const exitedKill = await terminateProcessTree(quick);
    expect(exitedKill.method).toBe('ALREADY_EXITED');
    const psParsed = await getProcessStartTime(200, {
      platformOverride: 'linux',
      execPsOverride: async () => 'Fri Dec  4 10:31:13 2026',
    });
    expect(psParsed).not.toBeNull();
    expect(
      await getProcessStartTime(200, {
        platformOverride: 'linux',
        execPsOverride: async () => '',
      }),
    ).toBeNull();

    // POSIX graceful SIGTERM_PGID success path
    const signalsSent: Array<{ target: number; sig: NodeJS.Signals }> = [];
    let alive = true;
    const posixGraceful = await terminateProcessTree(4242, {
      platformOverride: 'linux',
      graceful: true,
      graceMs: 80,
      isAliveOverride: () => alive,
      signalOverride: (target, sig) => {
        signalsSent.push({ target, sig });
        if (sig === 'SIGTERM') {
          alive = false;
        }
      },
    });
    expect(posixGraceful.method).toBe('SIGTERM_PGID');
    expect(posixGraceful.terminated).toBe(true);
    expect(signalsSent[0]).toEqual({ target: -4242, sig: 'SIGTERM' });

    // POSIX stubborn process -> escalates to SIGKILL_PGID + fallback to direct pid on EPERM
    let stubbornAlive = true;
    const posixEscalated = await terminateProcessTree(5252, {
      platformOverride: 'linux',
      graceful: true,
      graceMs: 30,
      isAliveOverride: () => stubbornAlive,
      signalOverride: (target, sig) => {
        if (target < 0) {
          const e = new Error('group denied') as NodeJS.ErrnoException;
          e.code = 'EPERM';
          throw e;
        }
        if (sig === 'SIGKILL') {
          stubbornAlive = false;
        }
      },
    });
    expect(posixEscalated.method).toBe('SIGKILL_PGID');
    expect(posixEscalated.terminated).toBe(true);
  });
});

describe('@nexaforge/sandbox — ProcessSupervisor real subprocess & CE-4 tree termination', () => {
  it('executes allowlisted node subprocess, streams stdin prompt, redacts secrets, and confines cwd', async () => {
    const ws = makeTempWorkspace();
    const scriptPath = path.join(ws, 'echo-worker.mjs');
    const leakedKey = `sk-proj-${'Z9y8X7w6V5u4T3s2R1q0'.repeat(2)}`;
    fs.writeFileSync(
      scriptPath,
      [
        "import fs from 'node:fs';",
        "const input = fs.readFileSync(0, 'utf8');",
        'console.log(`PROMPT_LEN=${input.length}`);',
        'console.log(`NODE_OPTIONS_SEEN=${process.env.NODE_OPTIONS ?? "NONE"}`);',
        `console.error('SECRET_LEAK=${leakedKey}');`,
      ].join('\n'),
      'utf8',
    );

    const chunks: string[] = [];
    const supervisor = new ProcessSupervisor();
    const res = await supervisor.run({
      binary: 'node',
      args: [scriptPath],
      workspaceRoot: ws,
      stdinPrompt: 'Solve bug #42 safely',
      baseEnv: { ...process.env, NODE_OPTIONS: '--require ./evil.js' },
      timeoutMs: 10_000,
      allowElevated: true,
      onChunk: (c) => chunks.push(c.data),
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.outcome).toBe('EXITED');
    expect(res.value.exitCode).toBe(0);
    expect(res.value.stdout).toContain('PROMPT_LEN=20');
    expect(res.value.stdout).toContain('NODE_OPTIONS_SEEN=NONE');
    expect(res.value.stderr).not.toContain(leakedKey);
    expect(res.value.redactionCount).toBeGreaterThanOrEqual(1);
    expect(chunks.length).toBeGreaterThan(0);

    // Rejects cwd escape outside workspaceRoot (`SC-PATH-01`)
    const escaped = await supervisor.run({
      binary: 'node',
      args: ['-e', 'process.exit(0)'],
      workspaceRoot: ws,
      cwd: '..',
      timeoutMs: 5_000,
      allowElevated: true,
    });
    expect(escaped.ok).toBe(false);
    if (!escaped.ok) {
      expect(escaped.error.code).toBe('E_PATH_ESCAPE');
    }

    // Classifies non-zero exit as CRASHED (`E_PROCESS_CRASHED`)
    const crashed = await supervisor.run({
      binary: 'node',
      args: ['-e', 'process.exit(17)'],
      workspaceRoot: ws,
      timeoutMs: 5_000,
      allowElevated: true,
    });
    expect(crashed.ok).toBe(true);
    if (crashed.ok) {
      expect(crashed.value.outcome).toBe('CRASHED');
      expect(crashed.value.exitCode).toBe(17);
      expect(crashed.value.error?.code).toBe('E_PROCESS_CRASHED');
    }

    // Supervisor pre-flight guards: invalid timeout, T3 unsupported, elevated denied, pre-aborted signal, disallowed binary
    const badTimeout = await supervisor.run({
      binary: 'node',
      args: ['--version'],
      workspaceRoot: ws,
      timeoutMs: 0,
      allowElevated: true,
    });
    expect(badTimeout.ok).toBe(false);
    if (!badTimeout.ok) expect(badTimeout.error.code).toBe('E_VALIDATION');

    const t3Unsupported = await supervisor.run({
      binary: 'node',
      args: ['--version'],
      workspaceRoot: ws,
      timeoutMs: 5_000,
      isolationTier: 'T3_OS_SANDBOX',
      allowElevated: true,
    });
    expect(t3Unsupported.ok).toBe(false);
    if (!t3Unsupported.ok) expect(t3Unsupported.error.code).toBe('E_ADAPTER_UNSUPPORTED');

    // T2 is refused (never silently run on the host) regardless of whether a container runtime exists.
    const t2Refused = await supervisor.run({
      binary: 'node',
      args: ['--version'],
      workspaceRoot: ws,
      timeoutMs: 5_000,
      isolationTier: 'T2_CONTAINER',
      allowElevated: true,
    });
    expect(t2Refused.ok).toBe(false);
    if (!t2Refused.ok) {
      expect(t2Refused.error.code).toBe('E_ADAPTER_UNSUPPORTED');
      expect(t2Refused.error.message).toContain('SC-SBX-03');
    }

    // Default elevation policy (allowElevated omitted) follows the real host state.
    const hostElevation = await checkElevationStatus();
    const defaultPolicy = await supervisor.run({
      binary: 'node',
      args: ['-e', 'process.exit(0)'],
      workspaceRoot: ws,
      timeoutMs: 10_000,
    });
    expect(defaultPolicy.ok).toBe(!hostElevation.elevated);

    const elevatedBlocked = await supervisor.run({
      binary: 'node',
      args: ['--version'],
      workspaceRoot: ws,
      timeoutMs: 5_000,
      allowElevated: false,
      elevationCheckOpts: {
        platformOverride: 'win32',
        execWhoamiGroupsOverride: async () => 'High Mandatory Level S-1-16-12288',
      },
    });
    expect(elevatedBlocked.ok).toBe(false);
    if (!elevatedBlocked.ok) expect(elevatedBlocked.error.code).toBe('E_PERMISSION_DENIED');

    const preAborted = new AbortController();
    preAborted.abort();
    const preCancelRes = await supervisor.run({
      binary: 'node',
      args: ['--version'],
      workspaceRoot: ws,
      timeoutMs: 5_000,
      allowElevated: true,
      signal: preAborted.signal,
    });
    expect(preCancelRes.ok).toBe(false);
    if (!preCancelRes.ok) expect(preCancelRes.error.code).toBe('E_CANCELLED');

    const unlistedBin = await supervisor.run({
      binary: 'totally-unlisted-binary',
      workspaceRoot: ws,
      timeoutMs: 5_000,
      allowElevated: true,
    });
    expect(unlistedBin.ok).toBe(false);
    if (!unlistedBin.ok) expect(unlistedBin.error.code).toBe('E_PERMISSION_DENIED');
  });

  it('CE-4: terminates entire multi-level child + grandchild process tree on timeout and releases handles', async () => {
    const ws = makeTempWorkspace();
    const pidsFile = path.join(ws, 'tree-pids.json');
    const grandchildScript = path.join(ws, 'grandchild.mjs');
    const childScript = path.join(ws, 'child.mjs');
    const parentScript = path.join(ws, 'parent.mjs');

    fs.writeFileSync(
      grandchildScript,
      [
        "process.on('SIGTERM', () => {});", // stubborn grandchild ignoring SIGTERM
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );

    fs.writeFileSync(
      childScript,
      [
        "import { spawn } from 'node:child_process';",
        `const gc = spawn(process.execPath, [${JSON.stringify(grandchildScript)}], { stdio: 'ignore' });`,
        'console.log(String(gc.pid));',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );

    fs.writeFileSync(
      parentScript,
      [
        "import { spawn } from 'node:child_process';",
        "import fs from 'node:fs';",
        `const ch = spawn(process.execPath, [${JSON.stringify(childScript)}], { stdio: ['ignore', 'pipe', 'ignore'] });`,
        "ch.stdout.once('data', (d) => {",
        '  const gcPid = Number(String(d).trim());',
        `  fs.writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify({ parentPid: process.pid, childPid: ch.pid, grandchildPid: gcPid }));`,
        '});',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );

    const supervisor = new ProcessSupervisor();
    const runRes = await supervisor.run({
      binary: 'node',
      args: [parentScript],
      workspaceRoot: ws,
      timeoutMs: 900,
      killGraceMs: 150,
      allowElevated: true,
    });

    expect(runRes.ok).toBe(true);
    if (!runRes.ok) return;

    expect(runRes.value.outcome).toBe('TIMED_OUT');
    expect(runRes.value.error?.code).toBe('E_TIMEOUT');
    expect(runRes.value.killResult?.terminated).toBe(true);

    expect(fs.existsSync(pidsFile)).toBe(true);
    const recorded = JSON.parse(fs.readFileSync(pidsFile, 'utf8')) as {
      parentPid: number;
      childPid: number;
      grandchildPid: number;
    };

    expect(isProcessAlive(recorded.parentPid)).toBe(false);
    expect(isProcessAlive(recorded.childPid)).toBe(false);
    expect(isProcessAlive(recorded.grandchildPid)).toBe(false);

    // Proves zero leaked Windows file handles: workspace directory deletes cleanly right away!
    fs.rmSync(ws, { recursive: true, force: true });
    expect(fs.existsSync(ws)).toBe(false);
  });

  it('CE-6: cancels actively running task cleanly via AbortSignal and via shutdownAll()', async () => {
    const ws = makeTempWorkspace();
    const sleepScript = path.join(ws, 'sleep.mjs');
    fs.writeFileSync(sleepScript, 'setInterval(() => {}, 1000);\n', 'utf8');

    const supervisor = new ProcessSupervisor();
    const controller = new AbortController();

    const started = await supervisor.start({
      binary: 'node',
      args: [sleepScript],
      workspaceRoot: ws,
      timeoutMs: 30_000,
      killGraceMs: 100,
      allowElevated: true,
      signal: controller.signal,
    });

    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const spawnedPid = started.value.pid ?? -1;
    expect(supervisor.activeCount).toBe(1);

    setTimeout(() => controller.abort(), 200);
    const completed = await started.value.completion;

    expect(completed.outcome).toBe('CANCELLED');
    expect(completed.error?.code).toBe('E_CANCELLED');
    expect(isProcessAlive(spawnedPid)).toBe(false);
    expect(supervisor.activeCount).toBe(0);

    // Test shutdownAll() batch termination
    const s2 = await supervisor.start({
      binary: 'node',
      args: [sleepScript],
      workspaceRoot: ws,
      timeoutMs: 30_000,
      allowElevated: true,
    });
    expect(s2.ok).toBe(true);
    if (s2.ok) {
      const killResults = await supervisor.shutdownAll(50);
      expect(killResults.length).toBe(1);
      const res2 = await s2.value.completion;
      expect(res2.outcome).toBe('CANCELLED');
    }
  });
});
