import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  isContainedPath,
  isProtectedRepoPath,
  openContainedFile,
  resolveInside,
  safeReadFileInside,
  safeWriteFileInside,
  stripWindowsExtendedPrefix,
  validateRepoRelativePath,
  validateWindowsPathSegment,
  validateWorkspaceRoot,
} from '../src/index.js';

describe('@nexaforge/security path-guard (SC-PATH & SC-LINK)', () => {
  let tempBase = '';
  let workspaceDir = '';
  let outsideDir = '';

  beforeEach(() => {
    tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-sec-path-'));
    workspaceDir = path.join(tempBase, 'workspace');
    outsideDir = path.join(tempBase, 'outside');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'outside-secret', 'utf8');
  });

  afterEach(() => {
    if (tempBase && fs.existsSync(tempBase)) {
      fs.rmSync(tempBase, { recursive: true, force: true });
    }
  });

  it('SEC-PATH-01: resolves valid existing and non-existing relative paths inside workspace', () => {
    const written = safeWriteFileInside(workspaceDir, 'src/module/hello.ts', 'export const x = 1;\n');
    expect(written.ok).toBe(true);

    const existing = resolveInside(workspaceDir, 'src/module/hello.ts', { mustExist: true });
    expect(existing.ok).toBe(true);

    const future = resolveInside(workspaceDir, 'src/module/new-file.ts', { mustExist: false });
    expect(future.ok).toBe(true);

    const rootOk = resolveInside(workspaceDir, '.', { allowRoot: true });
    expect(rootOk.ok).toBe(true);

    const rootBlocked = resolveInside(workspaceDir, '.', { allowRoot: false });
    expect(rootBlocked.ok).toBe(false);
    if (!rootBlocked.ok) {
      expect(rootBlocked.error.code).toBe('E_PATH_ESCAPE');
    }
  });

  it('SEC-PATH-01: rejects traversal, NUL bytes, drive-relative paths, and outside absolute paths', () => {
    const attacks = [
      '../outside/secret.txt',
      '..\\outside\\secret.txt',
      'src/../../outside/secret.txt',
      'src/hello.ts\0.md',
      'C:relative-on-drive.txt',
      'C:',
      outsideDir,
      path.join(outsideDir, 'secret.txt'),
    ];

    for (const candidate of attacks) {
      const res = resolveInside(workspaceDir, candidate);
      expect(res.ok, `expected '${candidate}' to fail`).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe('E_PATH_ESCAPE');
      }
    }
  });

  it('SEC-PATH-02: rejects Windows UNC, extended namespaces, reserved devices, ADS, trailing dots/spaces, 8.3 names, and .git aliases', () => {
    const winHostilePaths = [
      '\\\\evil-server\\share\\payload.dll',
      '//evil-server/share/payload.dll',
      '\\\\?\\C:\\Windows\\System32\\cmd.exe',
      '\\\\.\\PhysicalDrive0',
      '\\??\\C:\\Windows\\win.ini',
      'NUL',
      'con.txt',
      'docs/COM1.json',
      'docs/LPT9.log',
      'docs/COM\u00b9.txt',
      'CONIN$',
      'CLOCK$',
      'src/file.txt:hidden_stream',
      'src/file.txt::$DATA',
      'src/trailing-dot.',
      'src/trailing-space ',
      'PROGRA~1/app.js',
      'GIT~1/hooks/pre-commit',
      '.git/config',
      '.GIT/hooks/post-checkout',
      '.g\u200Bit/config',
    ];

    for (const bad of winHostilePaths) {
      const res = resolveInside(workspaceDir, bad);
      expect(res.ok, `expected Windows-hostile path '${bad}' to be rejected`).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe('E_PATH_ESCAPE');
      }
    }

    // Hardened git runner can explicitly opt in to .git inspection when needed
    fs.mkdirSync(path.join(workspaceDir, '.git'), { recursive: true });
    const gitAllowed = resolveInside(workspaceDir, '.git', { allowDotGit: true, mustExist: true });
    expect(gitAllowed.ok).toBe(true);
  });

  it('SEC-PATH-03: prevents sibling-prefix bypass and handles Win32 case-insensitivity', () => {
    expect(isContainedPath('C:\\work\\repo', 'C:\\work\\repo-evil\\a.ts', 'win32')).toBe(false);
    expect(isContainedPath('C:\\work\\repo', 'c:\\WORK\\Repo\\src\\a.ts', 'win32')).toBe(true);
    expect(isContainedPath('/work/repo', '/work/repo-evil/a.ts', 'linux')).toBe(false);
    expect(isContainedPath('/work/repo', '/work/Repo/a.ts', 'linux')).toBe(false);
    expect(stripWindowsExtendedPrefix('\\\\?\\D:\\work\\repo')).toBe('D:\\work\\repo');
    expect(stripWindowsExtendedPrefix('\\\\?\\UNC\\srv\\share')).toBe('\\\\srv\\share');
  });

  it('SEC-LINK-01: blocks NTFS junctions and symlinks escaping workspace', () => {
    const linkPath = path.join(workspaceDir, 'escaped-docs');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(outsideDir, linkPath, linkType);

    // Default disallow: rejected even before reaching target
    const escapeAttempt = resolveInside(workspaceDir, 'escaped-docs/secret.txt');
    expect(escapeAttempt.ok).toBe(false);
    if (!escapeAttempt.ok) {
      expect(escapeAttempt.error.code).toBe('E_PATH_ESCAPE');
    }

    // Even when allowContainedSymlinkRead=true, an outside junction target is rejected
    const readEscapeAttempt = resolveInside(workspaceDir, 'escaped-docs/secret.txt', {
      allowContainedSymlinkRead: true,
    });
    expect(readEscapeAttempt.ok).toBe(false);
    if (!readEscapeAttempt.ok) {
      expect(readEscapeAttempt.error.code).toBe('E_PATH_ESCAPE');
    }

    // Contained directory junction is rejected by default for writes, allowed only for contained read
    const internalTarget = path.join(workspaceDir, 'real-docs');
    fs.mkdirSync(internalTarget, { recursive: true });
    fs.writeFileSync(path.join(internalTarget, 'readme.md'), '# hello\n', 'utf8');
    const internalLink = path.join(workspaceDir, 'linked-docs');
    fs.symlinkSync(internalTarget, internalLink, linkType);

    expect(resolveInside(workspaceDir, 'linked-docs/readme.md').ok).toBe(false);
    expect(
      resolveInside(workspaceDir, 'linked-docs/readme.md', {
        allowContainedSymlinkRead: true,
        mustExist: true,
      }).ok,
    ).toBe(true);
  });

  it('SEC-LINK-02: safeWriteFileInside and safeReadFileInside enforce exclusive create and size caps', () => {
    const firstWrite = safeWriteFileInside(workspaceDir, 'nested/data.txt', 'alpha');
    expect(firstWrite.ok).toBe(true);

    // Exclusive wx create fails when file already exists unless overwrite: true
    const duplicateWrite = safeWriteFileInside(workspaceDir, 'nested/data.txt', 'beta');
    expect(duplicateWrite.ok).toBe(false);

    const overwriteWrite = safeWriteFileInside(workspaceDir, 'nested/data.txt', 'beta', { overwrite: true });
    expect(overwriteWrite.ok).toBe(true);

    const readOk = safeReadFileInside(workspaceDir, 'nested/data.txt');
    expect(readOk.ok).toBe(true);
    if (readOk.ok) {
      expect(readOk.value.toString('utf8')).toBe('beta');
    }

    const readTooLarge = safeReadFileInside(workspaceDir, 'nested/data.txt', { maxBytes: 2 });
    expect(readTooLarge.ok).toBe(false);
    if (!readTooLarge.ok) {
      expect(readTooLarge.error.code).toBe('E_VALIDATION');
    }

    const openMissing = openContainedFile(workspaceDir, 'nested/does-not-exist.txt', 'r');
    expect(openMissing.ok).toBe(false);
  });

  it('validates repo-relative paths, protected paths, and workspace root rules', () => {
    expect(validateRepoRelativePath('src\\utils\\math.ts')).toEqual({
      ok: true,
      value: 'src/utils/math.ts',
    });
    expect(validateRepoRelativePath('/abs/path.ts').ok).toBe(false);
    expect(validateRepoRelativePath('src/../escape.ts').ok).toBe(false);
    expect(validateWindowsPathSegment('').ok).toBe(false);

    expect(isProtectedRepoPath('.github/workflows/ci.yml')).toBe(true);
    expect(isProtectedRepoPath('.nexaforge/PROJECT_STATE.json')).toBe(true);
    expect(isProtectedRepoPath('.gitattributes')).toBe(true);
    expect(isProtectedRepoPath('src/index.ts')).toBe(false);

    expect(validateWorkspaceRoot(workspaceDir).ok).toBe(true);
    expect(validateWorkspaceRoot(os.homedir()).ok).toBe(false);
    expect(validateWorkspaceRoot(path.join(workspaceDir, 'missing-root')).ok).toBe(false);
    const fsRoot = path.parse(workspaceDir).root;
    expect(validateWorkspaceRoot(fsRoot).ok).toBe(false);
  });

  it('covers contained absolute paths, requireRelative, POSIX branches, and directory read rejection', () => {
    const fileRes = safeWriteFileInside(workspaceDir, 'sub/inside.txt', 'ok');
    expect(fileRes.ok).toBe(true);
    if (!fileRes.ok) return;

    // Absolute path already inside workspace resolves cleanly unless requireRelative=true
    const absOk = resolveInside(workspaceDir, fileRes.value);
    expect(absOk.ok).toBe(true);
    const absRoot = resolveInside(workspaceDir, workspaceDir, { allowRoot: true });
    expect(absRoot.ok).toBe(true);
    const absRootBlocked = resolveInside(workspaceDir, workspaceDir, { allowRoot: false });
    expect(absRootBlocked.ok).toBe(false);

    const relRequired = resolveInside(workspaceDir, fileRes.value, { requireRelative: true });
    expect(relRequired.ok).toBe(false);

    // Invalid root or missing mustExist path
    expect(resolveInside('', 'a.txt').ok).toBe(false);
    expect(resolveInside(path.join(workspaceDir, 'no-such-root'), 'a.txt').ok).toBe(false);
    expect(resolveInside(fileRes.value, 'a.txt').ok).toBe(false);
    expect(resolveInside(workspaceDir, 'sub/missing.txt', { mustExist: true }).ok).toBe(false);
    expect(resolveInside(workspaceDir, '/rooted-without-drive', { platform: 'win32' }).ok).toBe(false);
    expect(resolveInside(workspaceDir, 'C:\\win-drive-on-posix', { platform: 'linux' }).ok).toBe(false);

    // Numeric open flags and reading a directory
    const openedNum = openContainedFile(workspaceDir, 'sub/inside.txt', fs.constants.O_RDONLY);
    expect(openedNum.ok).toBe(true);
    if (openedNum.ok) fs.closeSync(openedNum.value.fd);

    const dirRead = safeReadFileInside(workspaceDir, 'sub');
    expect(dirRead.ok).toBe(false);
  });
});
