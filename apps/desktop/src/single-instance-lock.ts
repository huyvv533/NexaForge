// SPDX-License-Identifier: Apache-2.0
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  createNexaError,
  err,
  nowIso,
  ok,
  type NexaError,
  type Result,
} from '@nexaforge/contracts';
import { resolveInside } from '@nexaforge/security';
import { z } from 'zod';

const SingleInstanceLockMetadataSchema = z.object({
  lockId: z.string().min(1),
  pid: z.number().int().positive(),
  startedAt: z.string().min(1),
  host: z.string().min(1),
  requestedPort: z.number().int().nonnegative(),
  repoRoot: z.string().min(1),
});

export type SingleInstanceLockMetadata = z.infer<typeof SingleInstanceLockMetadataSchema>;

export interface AcquireSingleInstanceLockOptions {
  readonly pid?: number;
  readonly host?: string;
  readonly requestedPort?: number;
  readonly repoRoot?: string;
  readonly recoverStale?: boolean;
  readonly isPidAlive?: (pid: number) => boolean;
}

export interface SingleInstanceLockHandle {
  readonly lockPath: string;
  readonly metadata: SingleInstanceLockMetadata;
  release(): Result<boolean, NexaError>;
}

export function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause: unknown) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'EPERM') {
      return true;
    }
    return false;
  }
}

function resolveDesktopLockPath(nexaforgeDir: string): Result<string, NexaError> {
  const absNexaDir = path.resolve(nexaforgeDir);
  fs.mkdirSync(absNexaDir, { recursive: true, mode: 0o700 });
  const runtimeRes = resolveInside(absNexaDir, 'runtime');
  if (!runtimeRes.ok) {
    return runtimeRes;
  }
  fs.mkdirSync(runtimeRes.value, { recursive: true, mode: 0o700 });
  return resolveInside(runtimeRes.value, 'desktop.lock');
}

function readExistingLockMetadata(lockPath: string): SingleInstanceLockMetadata | null {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    if (raw.length === 0) {
      return null;
    }
    const parsedJson: unknown = JSON.parse(raw);
    const validated = SingleInstanceLockMetadataSchema.safeParse(parsedJson);
    return validated.success ? validated.data : null;
  } catch {
    return null;
  }
}

function tryAtomicWriteLock(
  lockPath: string,
  metadata: SingleInstanceLockMetadata,
): 'CREATED' | 'EXISTS' | NexaError {
  try {
    const fd = fs.openSync(lockPath, 'wx', 0o600);
    try {
      const payload = `${JSON.stringify(metadata, null, 2)}\n`;
      fs.writeFileSync(fd, payload, { encoding: 'utf8' });
    } finally {
      fs.closeSync(fd);
    }
    return 'CREATED';
  } catch (cause: unknown) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'EEXIST') {
      return 'EXISTS';
    }
    return createNexaError(
      'E_INTERNAL',
      `Failed to create desktop lockfile '${lockPath}': ${cause instanceof Error ? cause.message : String(cause)}`,
      { details: { lockPath } },
    );
  }
}

export function releaseSingleInstanceLock(
  lockOrNexaforgeDir: SingleInstanceLockHandle | string,
  expectedLockId?: string,
): Result<boolean, NexaError> {
  let lockPath: string;
  let requiredLockId: string | undefined = expectedLockId;

  if (typeof lockOrNexaforgeDir === 'object' && lockOrNexaforgeDir !== null) {
    lockPath = lockOrNexaforgeDir.lockPath;
    requiredLockId = expectedLockId ?? lockOrNexaforgeDir.metadata.lockId;
  } else {
    const candidate = path.resolve(lockOrNexaforgeDir);
    if (path.basename(candidate) === 'desktop.lock') {
      lockPath = candidate;
    } else {
      const resolved = resolveDesktopLockPath(candidate);
      if (!resolved.ok) {
        return resolved;
      }
      lockPath = resolved.value;
    }
  }

  if (!fs.existsSync(lockPath)) {
    return ok(false);
  }

  if (requiredLockId !== undefined) {
    const existing = readExistingLockMetadata(lockPath);
    if (existing !== null && existing.lockId !== requiredLockId) {
      return err(
        createNexaError(
          'E_LEASE_CONFLICT',
          `Refusing to release desktop.lock owned by another instance (holder lockId=${existing.lockId}, pid=${String(existing.pid)})`,
          {
            retriable: false,
            details: {
              lockPath,
              expectedLockId: requiredLockId,
              holderLockId: existing.lockId,
              holderPid: existing.pid,
            },
          },
        ),
      );
    }
  }

  try {
    fs.unlinkSync(lockPath);
    return ok(true);
  } catch (cause: unknown) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      return ok(false);
    }
    return err(
      createNexaError(
        'E_INTERNAL',
        `Failed to remove desktop lockfile '${lockPath}': ${cause instanceof Error ? cause.message : String(cause)}`,
        { details: { lockPath } },
      ),
    );
  }
}

export function acquireSingleInstanceLock(
  nexaforgeDir: string,
  options: AcquireSingleInstanceLockOptions = {},
): Result<SingleInstanceLockHandle, NexaError> {
  const lockPathRes = resolveDesktopLockPath(nexaforgeDir);
  if (!lockPathRes.ok) {
    return lockPathRes;
  }
  const lockPath = lockPathRes.value;
  const pid = options.pid ?? process.pid;
  const isAlive = options.isPidAlive ?? defaultIsProcessAlive;
  const recoverStale = options.recoverStale ?? true;

  const metadata: SingleInstanceLockMetadata = {
    lockId: `dsklock_${crypto.randomBytes(12).toString('hex')}`,
    pid,
    startedAt: nowIso(),
    host: options.host ?? '127.0.0.1',
    requestedPort: options.requestedPort ?? 7420,
    repoRoot: path.resolve(options.repoRoot ?? path.dirname(path.resolve(nexaforgeDir))),
  };

  let released = false;
  const buildHandle = (): SingleInstanceLockHandle => ({
    lockPath,
    metadata,
    release() {
      if (released) {
        return ok(false);
      }
      const rel = releaseSingleInstanceLock(lockPath, metadata.lockId);
      if (rel.ok) {
        released = true;
      }
      return rel;
    },
  });

  const firstAttempt = tryAtomicWriteLock(lockPath, metadata);
  if (firstAttempt === 'CREATED') {
    return ok(buildHandle());
  }
  if (firstAttempt !== 'EXISTS') {
    return err(firstAttempt);
  }

  const existing = readExistingLockMetadata(lockPath);
  const holderAlive = existing !== null ? isAlive(existing.pid) : false;

  if (holderAlive && existing !== null) {
    return err(
      createNexaError(
        'E_LEASE_CONFLICT',
        `Another NexaForge Studio desktop instance is already running (PID ${String(existing.pid)}, started at ${existing.startedAt})`,
        {
          retriable: false,
          details: {
            lockPath,
            holderPid: existing.pid,
            holderLockId: existing.lockId,
            holderStartedAt: existing.startedAt,
            holderPort: existing.requestedPort,
          },
        },
      ),
    );
  }

  if (!recoverStale) {
    return err(
      createNexaError(
        'E_LEASE_CONFLICT',
        `Desktop lockfile already exists at '${lockPath}' and stale recovery is disabled`,
        {
          retriable: false,
          details: {
            lockPath,
            holderPid: existing?.pid ?? null,
          },
        },
      ),
    );
  }

  try {
    fs.unlinkSync(lockPath);
  } catch (cause: unknown) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') {
      return err(
        createNexaError(
          'E_LEASE_CONFLICT',
          `Failed to clean up stale desktop lockfile '${lockPath}': ${cause instanceof Error ? cause.message : String(cause)}`,
          { details: { lockPath } },
        ),
      );
    }
  }

  const secondAttempt = tryAtomicWriteLock(lockPath, metadata);
  if (secondAttempt === 'CREATED') {
    return ok(buildHandle());
  }
  if (secondAttempt === 'EXISTS') {
    const contender = readExistingLockMetadata(lockPath);
    return err(
      createNexaError(
        'E_LEASE_CONFLICT',
        `Concurrent desktop instance won lock acquisition at '${lockPath}'`,
        {
          retriable: false,
          details: {
            lockPath,
            holderPid: contender?.pid ?? null,
          },
        },
      ),
    );
  }
  return err(secondAttempt);
}
