// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from './migrations.js';

export interface OpenDatabaseOptions {
  readonly dbPath: string;
  readonly autoMigrate?: boolean;
  readonly readonly?: boolean;
  readonly busyTimeoutMs?: number;
}

export interface IntegrityCheckResult {
  readonly ok: boolean;
  readonly messages: readonly string[];
}

export interface NexaDatabase {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly closed: boolean;
  isOpen(): boolean;
  close(): void;
  withImmediateTransaction<T>(fn: (rawDb: DatabaseSync) => T): T;
  checkpointWal(mode?: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE'): void;
  integrityCheck(): IntegrityCheckResult;
}

class NexaDatabaseHandle implements NexaDatabase {
  public readonly db: DatabaseSync;
  public readonly dbPath: string;
  private readonly isReadOnly: boolean;
  private isClosedFlag = false;
  private txDepth = 0;
  private savepointSeq = 0;

  public constructor(db: DatabaseSync, dbPath: string, isReadOnly: boolean = false) {
    this.db = db;
    this.dbPath = dbPath;
    this.isReadOnly = isReadOnly;
  }

  public get closed(): boolean {
    return this.isClosedFlag;
  }

  public isOpen(): boolean {
    return !this.isClosedFlag;
  }

  public close(): void {
    if (this.isClosedFlag) {
      return;
    }
    try {
      if (this.dbPath !== ':memory:' && !this.isReadOnly) {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      }
    } catch {
      // Read-only or already-closed WAL handles safely ignore checkpoint errors on close.
    }
    this.db.close();
    this.isClosedFlag = true;
  }

  public withImmediateTransaction<T>(fn: (rawDb: DatabaseSync) => T): T {
    if (this.isClosedFlag) {
      throw new Error('Database handle is closed');
    }

    if (this.txDepth > 0) {
      const spName = `nf_sp_${++this.savepointSeq}`;
      this.db.exec(`SAVEPOINT ${spName}`);
      this.txDepth += 1;
      try {
        const result = fn(this.db);
        this.db.exec(`RELEASE SAVEPOINT ${spName}`);
        return result;
      } catch (err: unknown) {
        try {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
          this.db.exec(`RELEASE SAVEPOINT ${spName}`);
        } catch {
          // Preserve original error.
        }
        throw err;
      } finally {
        this.txDepth -= 1;
      }
    }

    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth = 1;
    try {
      const result = fn(this.db);
      this.db.exec('COMMIT');
      return result;
    } catch (err: unknown) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback error if SQLite already aborted transaction.
      }
      throw err;
    } finally {
      this.txDepth = 0;
    }
  }

  public checkpointWal(
    mode: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE' = 'PASSIVE',
  ): void {
    if (this.isClosedFlag || this.dbPath === ':memory:' || this.isReadOnly) {
      return;
    }
    this.db.exec(`PRAGMA wal_checkpoint(${mode});`);
  }

  public integrityCheck(): IntegrityCheckResult {
    const rows = this.db
      .prepare('PRAGMA integrity_check;')
      .all() as Array<{ integrity_check?: string }>;
    const messages = rows.map((r) => r.integrity_check ?? '');
    const ok = messages.length === 1 && messages[0] === 'ok';
    return { ok, messages };
  }
}

export function openDatabase(optionsOrPath: OpenDatabaseOptions | string): NexaDatabase {
  const opts: OpenDatabaseOptions =
    typeof optionsOrPath === 'string' ? { dbPath: optionsOrPath } : optionsOrPath;
  const resolvedPath =
    opts.dbPath === ':memory:' ? ':memory:' : path.resolve(opts.dbPath);

  if (resolvedPath !== ':memory:' && !opts.readonly) {
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  }

  const rawDb = new DatabaseSync(resolvedPath, {
    readOnly: opts.readonly ?? false,
  });

  const busyTimeout = opts.busyTimeoutMs ?? 5000;
  rawDb.exec(`PRAGMA busy_timeout = ${busyTimeout};`);
  rawDb.exec('PRAGMA foreign_keys = ON;');
  rawDb.exec('PRAGMA temp_store = MEMORY;');
  rawDb.exec('PRAGMA trusted_schema = OFF;');
  rawDb.exec('PRAGMA cell_size_check = ON;');

  if (!opts.readonly) {
    rawDb.exec('PRAGMA journal_mode = WAL;');
    rawDb.exec('PRAGMA synchronous = NORMAL;');
  }

  const handle = new NexaDatabaseHandle(rawDb, resolvedPath, opts.readonly ?? false);

  if ((opts.autoMigrate ?? true) && !opts.readonly) {
    runMigrations(handle);
  }

  return handle;
}

export function closeDatabase(handle: NexaDatabase): void {
  handle.close();
}

export function withImmediateTransaction<T>(
  handle: NexaDatabase,
  fn: (rawDb: DatabaseSync) => T,
): T {
  return handle.withImmediateTransaction(fn);
}
