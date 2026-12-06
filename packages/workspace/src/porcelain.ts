// SPDX-License-Identifier: Apache-2.0

/**
 * One entry of `git status --porcelain=v1 -z` output.
 * `origPath` is set only for rename/copy records (`R`/`C`), which carry a second NUL-terminated field.
 */
export interface PorcelainEntry {
  readonly xy: string;
  readonly path: string;
  readonly origPath: string | null;
}

function normalizeGitPath(raw: string): string {
  // Git emits `/` separators; untracked directories (and NTFS junctions) carry a trailing `/`.
  return raw.replace(/\\/g, '/').replace(/\/+$/, '');
}

/**
 * Parses `git status --porcelain=v1 -z` (`XY SP path NUL [origPath NUL]`) without ever trusting
 * quoting or newline framing (`SC-PATH-05`). Malformed / truncated records are skipped, never guessed.
 */
export function parsePorcelainV1Z(output: Buffer | string): PorcelainEntry[] {
  const text = typeof output === 'string' ? output : output.toString('utf8');
  const records = text.split('\0')[Symbol.iterator]();
  const entries: PorcelainEntry[] = [];

  for (let rec = records.next(); !rec.done; rec = records.next()) {
    const record = rec.value;
    if (record.length < 4) {
      continue;
    }
    const xy = record.slice(0, 2);
    const filePath = normalizeGitPath(record.slice(3));
    let origPath: string | null = null;
    if (xy.includes('R') || xy.includes('C')) {
      const orig = records.next();
      origPath = orig.done === true ? null : normalizeGitPath(orig.value);
    }
    entries.push({ xy, path: filePath, origPath });
  }
  return entries;
}

/** Files NexaForge's control plane writes inside a task worktree; never part of agent evidence. */
export function isWorktreeControlFile(repoRelPosixPath: string): boolean {
  return (
    repoRelPosixPath === '.nexaforge-lock' ||
    repoRelPosixPath === '.nexaforge-run' ||
    repoRelPosixPath.startsWith('.nexaforge-run/')
  );
}

/** Runtime state NexaForge keeps in the main repository checkout (gitignored once `nexaforge init` ran). */
export function isRepoRuntimeStatePath(repoRelPosixPath: string): boolean {
  return (
    isWorktreeControlFile(repoRelPosixPath) ||
    repoRelPosixPath.startsWith('.nexaforge/state/') ||
    repoRelPosixPath.startsWith('.nexaforge/runtime/') ||
    repoRelPosixPath.startsWith('.nexaforge/worktrees/')
  );
}
