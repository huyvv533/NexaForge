import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { NexaError, Result } from '@nexaforge/contracts';
import { err, makeSecurityError, ok } from './errors.js';

export interface ResolveInsideOptions {
  readonly mustExist?: boolean;
  readonly allowRoot?: boolean;
  readonly allowContainedSymlinkRead?: boolean;
  readonly allowDotGit?: boolean;
  readonly requireRelative?: boolean;
  readonly platform?: NodeJS.Platform;
}

const RESERVED_WINDOWS_DEVICES = new Set<string>([
  'con',
  'prn',
  'aux',
  'nul',
  'conin$',
  'conout$',
  'clock$',
  'com0',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'com\u00b9',
  'com\u00b2',
  'com\u00b3',
  'lpt0',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9',
  'lpt\u00b9',
  'lpt\u00b2',
  'lpt\u00b3',
]);

const SHORT_NAME_8_3_RE = /^[^~]{1,6}~\d+(\.[^.]{0,3})?$/;
const IGNORABLE_UNICODE_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
const WINDOWS_ILLEGAL_CHARS_RE = /[<>:"|?*\x00-\x1F]/;
const CONTROL_CHARS_RE = /[\x00-\x1F]/;

export function stripWindowsExtendedPrefix(rawPath: string): string {
  if (rawPath.startsWith('\\\\?\\UNC\\') || rawPath.startsWith('\\\\?\\unc\\')) {
    return '\\\\' + rawPath.slice(8);
  }
  if (rawPath.startsWith('\\\\?\\')) {
    return rawPath.slice(4);
  }
  return rawPath;
}

function stripTrailingSeparators(p: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    if (/^[A-Za-z]:[\\/]+$/.test(p)) {
      return `${p.slice(0, 2)}\\`;
    }
    return p.replace(/[\\/]+$/, '');
  }
  if (p === '/') {
    return '/';
  }
  return p.replace(/\/+$/, '');
}

export function isContainedPath(
  rootRealPath: string,
  targetRealPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const cleanRoot = stripTrailingSeparators(stripWindowsExtendedPrefix(rootRealPath), platform).normalize('NFC');
  const cleanTarget = stripTrailingSeparators(stripWindowsExtendedPrefix(targetRealPath), platform).normalize('NFC');

  const caseInsensitive = platform === 'win32' || platform === 'darwin';
  const normSep = platform === 'win32' ? '\\' : '/';
  const normalizeForCompare = (input: string): string => {
    const unified = platform === 'win32' ? input.replace(/\//g, '\\') : input;
    return caseInsensitive ? unified.toLowerCase() : unified;
  };

  const r = normalizeForCompare(cleanRoot);
  const t = normalizeForCompare(cleanTarget);

  if (t === r) {
    return true;
  }
  const prefix = r.endsWith(normSep) ? r : `${r}${normSep}`;
  return t.startsWith(prefix);
}

export function validateWindowsPathSegment(
  segment: string,
  opts: { readonly allowDotGit?: boolean } = {},
): Result<void, NexaError> {
  if (segment.length === 0 || segment.length > 255) {
    return err(
      makeSecurityError('E_PATH_ESCAPE', `Invalid path segment length (${segment.length})`, { segment }),
    );
  }
  if (segment === '.' || segment === '..') {
    return err(makeSecurityError('E_PATH_ESCAPE', `Dot traversal segment '${segment}' is not allowed`, { segment }));
  }
  if (segment.endsWith('.') || segment.endsWith(' ')) {
    return err(
      makeSecurityError('E_PATH_ESCAPE', `Segment '${segment}' has trailing dot or space`, { segment }),
    );
  }
  if (WINDOWS_ILLEGAL_CHARS_RE.test(segment)) {
    return err(
      makeSecurityError(
        'E_PATH_ESCAPE',
        `Segment '${segment}' contains illegal Windows characters or NTFS ADS colon`,
        { segment },
      ),
    );
  }
  if (SHORT_NAME_8_3_RE.test(segment)) {
    return err(
      makeSecurityError('E_PATH_ESCAPE', `8.3 short filename alias '${segment}' is forbidden`, { segment }),
    );
  }

  const trimmed = segment.replace(/[. ]+$/, '');
  const dotIdx = trimmed.indexOf('.');
  const stem = (dotIdx === -1 ? trimmed : trimmed.slice(0, dotIdx)).trim().toLowerCase();
  if (RESERVED_WINDOWS_DEVICES.has(stem) || RESERVED_WINDOWS_DEVICES.has(trimmed.toLowerCase())) {
    return err(
      makeSecurityError('E_PATH_ESCAPE', `Reserved Windows device name '${segment}' is forbidden`, { segment }),
    );
  }

  if (!opts.allowDotGit) {
    const strippedUnicode = segment.replace(IGNORABLE_UNICODE_RE, '').toLowerCase();
    if (strippedUnicode === '.git' || strippedUnicode !== segment.toLowerCase() && strippedUnicode.includes('.git')) {
      return err(
        makeSecurityError('E_PATH_ESCAPE', `Protected '.git' path segment '${segment}' is forbidden`, { segment }),
      );
    }
  }

  return ok(undefined);
}

export function validateRepoRelativePath(
  candidatePath: string,
  opts: { readonly allowDotGit?: boolean } = {},
): Result<string, NexaError> {
  if (candidatePath.length === 0 || candidatePath.length > 4096) {
    return err(makeSecurityError('E_PATH_ESCAPE', 'Invalid repo-relative path length'));
  }
  if (CONTROL_CHARS_RE.test(candidatePath)) {
    return err(makeSecurityError('E_PATH_ESCAPE', 'Control character or NUL byte in path'));
  }
  if (/^(\\\\|\/\/|\\\?\?\\)/.test(candidatePath)) {
    return err(makeSecurityError('E_PATH_ESCAPE', 'UNC or Windows device prefix is forbidden'));
  }
  if (/^[A-Za-z]:/.test(candidatePath) || candidatePath.startsWith('/') || candidatePath.startsWith('\\')) {
    return err(makeSecurityError('E_PATH_ESCAPE', 'Path must be relative to repository root'));
  }

  const rawSegments = candidatePath.split(/[\\/]/);
  for (const seg of rawSegments) {
    if (seg.length === 0) {
      return err(makeSecurityError('E_PATH_ESCAPE', 'Empty path segment in repo-relative path'));
    }
    const segCheck = validateWindowsPathSegment(seg, opts);
    if (!segCheck.ok) {
      return segCheck;
    }
  }
  return ok(rawSegments.join('/'));
}

export function isProtectedRepoPath(repoRelPosixPath: string): boolean {
  const normalized = repoRelPosixPath.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  if (
    normalized === '.git' ||
    normalized.startsWith('.git/') ||
    normalized === '.nexaforge' ||
    normalized.startsWith('.nexaforge/') ||
    normalized === '.gitattributes' ||
    normalized.endsWith('/.gitattributes') ||
    normalized === '.gitmodules' ||
    normalized.endsWith('/.gitmodules') ||
    normalized === '.github' ||
    normalized.startsWith('.github/') ||
    normalized === '.husky' ||
    normalized.startsWith('.husky/')
  ) {
    return true;
  }
  return false;
}

function resolveDeepestExistingRealpath(absPath: string): Result<{ existingReal: string; tailSegments: string[] }, NexaError> {
  const pendingTail: string[] = [];
  let current = absPath;

  for (let depth = 0; depth < 256; depth += 1) {
    try {
      const real = stripWindowsExtendedPrefix(fs.realpathSync.native(current));
      if (/^\\\\/.test(real)) {
        return err(makeSecurityError('E_PATH_ESCAPE', 'Resolved path points to a UNC share'));
      }
      return ok({ existingReal: real, tailSegments: pendingTail });
    } catch (e: unknown) {
      const code = (e as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return err(
          makeSecurityError('E_PATH_ESCAPE', `Cannot resolve realpath: ${code ?? 'IO_ERROR'}`, { code }),
        );
      }
      const parent = path.dirname(current);
      const base = path.basename(current);
      if (parent === current || base.length === 0) {
        return err(makeSecurityError('E_PATH_ESCAPE', 'No existing ancestor directory found'));
      }
      pendingTail.unshift(base);
      current = parent;
    }
  }
  return err(makeSecurityError('E_PATH_ESCAPE', 'Path nesting depth exceeded limit'));
}

export function resolveInside(
  rootDir: string,
  candidatePath: string,
  opts: ResolveInsideOptions = {},
): Result<string, NexaError> {
  const mustExist = opts.mustExist ?? false;
  const allowRoot = opts.allowRoot ?? true;
  const allowContainedSymlinkRead = opts.allowContainedSymlinkRead ?? false;
  const allowDotGit = opts.allowDotGit ?? false;
  const requireRelative = opts.requireRelative ?? false;
  const platform = opts.platform ?? process.platform;

  if (rootDir.length === 0 || CONTROL_CHARS_RE.test(rootDir)) {
    return err(makeSecurityError('E_PATH_ESCAPE', 'Invalid workspace root directory'));
  }

  let rootReal: string;
  try {
    rootReal = stripWindowsExtendedPrefix(fs.realpathSync.native(rootDir));
    const rootStat = fs.statSync(rootReal);
    if (!rootStat.isDirectory()) {
      return err(makeSecurityError('E_PATH_ESCAPE', 'Workspace root is not a directory'));
    }
  } catch {
    return err(makeSecurityError('E_PATH_ESCAPE', 'Workspace root directory does not exist or cannot be resolved'));
  }

  if (/^\\\\/.test(rootReal)) {
    return err(makeSecurityError('E_PATH_ESCAPE', 'UNC workspace roots are not supported'));
  }

  if (candidatePath.length > 4096 || CONTROL_CHARS_RE.test(candidatePath)) {
    return err(makeSecurityError('E_PATH_ESCAPE', 'Candidate path is malformed or contains control characters'));
  }

  if (candidatePath === '' || candidatePath === '.') {
    if (!allowRoot) {
      return err(makeSecurityError('E_PATH_ESCAPE', 'Resolving workspace root directly is disallowed'));
    }
    return ok(rootReal);
  }

  // Reject UNC, \\?\, \\.\, \??\ prefixes on all platforms
  if (/^(\\\\|\/\/|\\\?\?\\)/.test(candidatePath)) {
    return err(makeSecurityError('E_PATH_ESCAPE', 'UNC or device namespace path is forbidden'));
  }

  // Reject Windows drive-relative paths like "C:foo" or bare "C:"
  if (/^[A-Za-z]:($|[^\\/])/.test(candidatePath)) {
    return err(makeSecurityError('E_PATH_ESCAPE', 'Windows drive-relative path is forbidden'));
  }

  const isWinAbs = /^[A-Za-z]:[\\/]/.test(candidatePath);
  const isPosixAbs = candidatePath.startsWith('/');
  const isCandidateAbsolute = isWinAbs || (platform !== 'win32' && isPosixAbs) || (platform === 'win32' && isPosixAbs);

  if (requireRelative && isCandidateAbsolute) {
    return err(makeSecurityError('E_PATH_ESCAPE', 'Expected relative path inside workspace'));
  }

  if (platform !== 'win32' && isWinAbs) {
    return err(makeSecurityError('E_PATH_ESCAPE', 'Windows drive path is forbidden on POSIX'));
  }
  if (platform === 'win32' && isPosixAbs) {
    return err(makeSecurityError('E_PATH_ESCAPE', 'Rooted drive-less path is forbidden on Windows'));
  }

  // Reject explicit '..' traversal segments anywhere in raw input
  const rawParts = candidatePath.split(/[\\/]/);
  for (const part of rawParts) {
    if (part === '..') {
      return err(makeSecurityError('E_PATH_ESCAPE', 'Parent directory traversal ("..") is forbidden'));
    }
  }

  let relativeSegments: string[];
  if (!isCandidateAbsolute) {
    relativeSegments = rawParts.filter((s) => s.length > 0 && s !== '.');
  } else {
    // Candidate is an absolute path (e.g., path.join(worktreeDir, 'src/index.ts')).
    // Resolve deepest existing ancestor via realpath so junctions ABOVE rootDir (e.g., D:\tu-kiem-tien -> D:\tu kiem tien)
    // normalize cleanly to rootReal before containment comparison.
    const deepest = resolveDeepestExistingRealpath(candidatePath);
    if (!deepest.ok) {
      return deepest;
    }
    const candidateProjected = path.join(deepest.value.existingReal, ...deepest.value.tailSegments);
    if (!isContainedPath(rootReal, candidateProjected, platform)) {
      return err(makeSecurityError('E_PATH_ESCAPE', 'Absolute path escapes workspace root'));
    }
    const relFromRoot = path.relative(rootReal, candidateProjected);
    if (relFromRoot === '') {
      if (!allowRoot) {
        return err(makeSecurityError('E_PATH_ESCAPE', 'Resolving workspace root directly is disallowed'));
      }
      return ok(rootReal);
    }
    const relParts = relFromRoot.split(/[\\/]/);
    if (relParts.includes('..')) {
      return err(makeSecurityError('E_PATH_ESCAPE', 'Resolved path escapes workspace root'));
    }
    relativeSegments = relParts.filter((s) => s.length > 0 && s !== '.');
  }

  if (relativeSegments.length === 0) {
    if (!allowRoot) {
      return err(makeSecurityError('E_PATH_ESCAPE', 'Resolving workspace root directly is disallowed'));
    }
    return ok(rootReal);
  }

  // Validate every segment below rootReal and walk existing segments with lstat + realpath
  let currentPath = rootReal;
  let stillExistingOnDisk = true;

  for (const seg of relativeSegments) {
    const segValid = validateWindowsPathSegment(seg, { allowDotGit });
    if (!segValid.ok) {
      return segValid;
    }
    currentPath = path.join(currentPath, seg);

    if (stillExistingOnDisk) {
      try {
        const lstat = fs.lstatSync(currentPath);
        if (lstat.isSymbolicLink()) {
          if (!allowContainedSymlinkRead) {
            return err(
              makeSecurityError(
                'E_PATH_ESCAPE',
                `Path segment '${seg}' is a symlink or NTFS junction`,
                { segment: seg },
              ),
            );
          }
          const linkReal = stripWindowsExtendedPrefix(fs.realpathSync.native(currentPath));
          if (!isContainedPath(rootReal, linkReal, platform)) {
            return err(
              makeSecurityError(
                'E_PATH_ESCAPE',
                `Symlink or NTFS junction '${seg}' resolves outside workspace root`,
                { segment: seg },
              ),
            );
          }
          currentPath = linkReal;
        } else {
          // Also verify native realpath for non-symlink reparse points (mount points, etc.)
          const segReal = stripWindowsExtendedPrefix(fs.realpathSync.native(currentPath));
          if (!isContainedPath(rootReal, segReal, platform)) {
            return err(
              makeSecurityError(
                'E_PATH_ESCAPE',
                `Reparse point or mount at '${seg}' resolves outside workspace root`,
                { segment: seg },
              ),
            );
          }
          currentPath = segReal;
        }
      } catch (e: unknown) {
        const code = (e as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ENOENT') {
          if (mustExist) {
            return err(
              makeSecurityError('E_PATH_ESCAPE', `Required path does not exist: '${seg}'`, { segment: seg }),
            );
          }
          stillExistingOnDisk = false;
        } else {
          return err(
            makeSecurityError('E_PATH_ESCAPE', `Filesystem inspection failed on '${seg}': ${code ?? 'ERROR'}`),
          );
        }
      }
    }
  }

  if (!isContainedPath(rootReal, currentPath, platform)) {
    return err(makeSecurityError('E_PATH_ESCAPE', 'Target path escapes workspace root'));
  }

  if (currentPath === rootReal && !allowRoot) {
    return err(makeSecurityError('E_PATH_ESCAPE', 'Resolving workspace root directly is disallowed'));
  }

  return ok(currentPath);
}

export function validateWorkspaceRoot(candidateRoot: string): Result<string, NexaError> {
  let rootReal: string;
  try {
    rootReal = stripWindowsExtendedPrefix(fs.realpathSync.native(candidateRoot));
    if (!fs.statSync(rootReal).isDirectory()) {
      return err(makeSecurityError('E_PATH_ESCAPE', 'Workspace root is not a directory'));
    }
  } catch {
    return err(makeSecurityError('E_PATH_ESCAPE', 'Workspace root does not exist'));
  }

  // Reject filesystem root (e.g. C:\ or /)
  if (path.dirname(rootReal) === rootReal) {
    return err(makeSecurityError('E_PATH_ESCAPE', 'Filesystem root cannot be used as a workspace'));
  }

  const forbiddenExact = [
    os.homedir(),
    process.env['SystemRoot'],
    process.env['ProgramFiles'],
    process.env['ProgramFiles(x86)'],
    '/etc',
    '/usr',
    '/System',
  ].filter((v): v is string => typeof v === 'string' && v.length > 0);

  for (const fb of forbiddenExact) {
    try {
      const fbReal = stripWindowsExtendedPrefix(fs.realpathSync.native(fb));
      if (
        (process.platform === 'win32' ? rootReal.toLowerCase() === fbReal.toLowerCase() : rootReal === fbReal)
      ) {
        return err(makeSecurityError('E_PATH_ESCAPE', `Forbidden workspace root directory: ${fb}`));
      }
    } catch {
      // ignore missing OS directories on other platforms
    }
  }

  return ok(rootReal);
}

export function openContainedFile(
  rootDir: string,
  candidatePath: string,
  flags: number | string,
  mode = 0o600,
): Result<{ readonly fd: number; readonly realPath: string }, NexaError> {
  const isRead = flags === 'r' || flags === fs.constants.O_RDONLY;
  const resolved = resolveInside(rootDir, candidatePath, {
    mustExist: isRead,
    allowRoot: false,
    allowContainedSymlinkRead: false,
  });
  if (!resolved.ok) {
    return resolved;
  }

  const targetPath = resolved.value;
  let numericFlags: number;
  if (typeof flags === 'number') {
    numericFlags = flags;
  } else if (flags === 'wx') {
    numericFlags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY;
  } else if (flags === 'w') {
    numericFlags = fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_WRONLY;
  } else {
    numericFlags = fs.constants.O_RDONLY;
  }

  if ('O_NOFOLLOW' in fs.constants && typeof fs.constants.O_NOFOLLOW === 'number') {
    numericFlags |= fs.constants.O_NOFOLLOW;
  }

  let fd: number;
  try {
    fd = fs.openSync(targetPath, numericFlags, mode);
  } catch (e: unknown) {
    const code = (e as NodeJS.ErrnoException | undefined)?.code ?? 'OPEN_FAILED';
    return err(makeSecurityError('E_PATH_ESCAPE', `Failed to safely open file (${code})`, { code }));
  }

  try {
    const fdStat = fs.fstatSync(fd, { bigint: true });
    const postReal = stripWindowsExtendedPrefix(fs.realpathSync.native(targetPath));
    const pathStat = fs.statSync(postReal, { bigint: true });
    const rootReal = stripWindowsExtendedPrefix(fs.realpathSync.native(rootDir));

    if (fdStat.ino !== pathStat.ino || fdStat.dev !== pathStat.dev || !isContainedPath(rootReal, postReal)) {
      fs.closeSync(fd);
      return err(makeSecurityError('E_PATH_ESCAPE', 'TOCTOU file swap or link escape detected during open'));
    }
    return ok({ fd, realPath: postReal });
  } catch {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error
    }
    return err(makeSecurityError('E_PATH_ESCAPE', 'Post-open file identity verification failed'));
  }
}

export function safeWriteFileInside(
  rootDir: string,
  candidatePath: string,
  data: string | Uint8Array,
  opts: { readonly overwrite?: boolean; readonly mode?: number } = {},
): Result<string, NexaError> {
  const resolved = resolveInside(rootDir, candidatePath, {
    mustExist: false,
    allowRoot: false,
    allowContainedSymlinkRead: false,
  });
  if (!resolved.ok) {
    return resolved;
  }

  const rootReal = stripWindowsExtendedPrefix(fs.realpathSync.native(rootDir));
  const rel = path.relative(rootReal, resolved.value);
  const parts = rel.split(/[\\/]/).filter((s) => s.length > 0);
  const dirParts = parts.slice(0, -1);

  let cur = rootReal;
  for (const seg of dirParts) {
    cur = path.join(cur, seg);
    if (!fs.existsSync(cur)) {
      fs.mkdirSync(cur, { mode: 0o700 });
    }
    const st = fs.lstatSync(cur);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return err(makeSecurityError('E_PATH_ESCAPE', `Directory segment '${seg}' is a link or non-directory`));
    }
  }

  const opened = openContainedFile(rootDir, candidatePath, opts.overwrite ? 'w' : 'wx', opts.mode ?? 0o600);
  if (!opened.ok) {
    return opened;
  }
  try {
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    fs.writeFileSync(opened.value.fd, buf);
    return ok(opened.value.realPath);
  } finally {
    fs.closeSync(opened.value.fd);
  }
}

export function safeReadFileInside(
  rootDir: string,
  candidatePath: string,
  opts: { readonly maxBytes?: number } = {},
): Result<Buffer, NexaError> {
  const maxBytes = opts.maxBytes ?? 10 * 1024 * 1024;
  const opened = openContainedFile(rootDir, candidatePath, 'r');
  if (!opened.ok) {
    return opened;
  }
  try {
    const st = fs.fstatSync(opened.value.fd);
    if (!st.isFile()) {
      return err(makeSecurityError('E_PATH_ESCAPE', 'Target is not a regular file'));
    }
    if (st.size > maxBytes) {
      return err(
        makeSecurityError('E_VALIDATION', `File exceeds maximum read size (${st.size} > ${maxBytes})`, {
          bytes: st.size,
          maxBytes,
        }),
      );
    }
    return ok(fs.readFileSync(opened.value.fd));
  } finally {
    fs.closeSync(opened.value.fd);
  }
}
