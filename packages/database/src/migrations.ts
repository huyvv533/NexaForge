// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { sha256Hex } from './canonical.js';
import type { NexaDatabase } from './connection.js';

export interface MigrationDefinition {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

export interface MigrationRecord {
  readonly version: number;
  readonly name: string;
  readonly checksumHex: string;
  readonly appliedAt: number;
}

function loadInitialMigrationSql(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(currentDir, 'migrations', '0001_initial.sql'),
    path.resolve(currentDir, '..', 'src', 'migrations', '0001_initial.sql'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return fs.readFileSync(candidate, 'utf8').replace(/\r\n/g, '\n');
    }
  }
  throw new Error('Migration file 0001_initial.sql not found');
}

export const INITIAL_MIGRATION_SQL: string = loadInitialMigrationSql();

export const BUILTIN_MIGRATIONS: readonly MigrationDefinition[] = [
  {
    version: 1,
    name: '0001_initial',
    sql: INITIAL_MIGRATION_SQL,
  },
];

function isNexaDatabase(target: NexaDatabase | DatabaseSync): target is NexaDatabase {
  return 'withImmediateTransaction' in target && 'db' in target;
}

export function runMigrations(
  target: NexaDatabase | DatabaseSync,
  migrations: readonly MigrationDefinition[] = BUILTIN_MIGRATIONS,
): readonly MigrationRecord[] {
  const executeInImmediateTx = <T>(fn: (db: DatabaseSync) => T): T => {
    if (isNexaDatabase(target)) {
      return target.withImmediateTransaction(fn);
    }
    target.exec('BEGIN IMMEDIATE');
    try {
      const out = fn(target);
      target.exec('COMMIT');
      return out;
    } catch (err: unknown) {
      try {
        target.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure.
      }
      throw err;
    }
  };

  return executeInImmediateTx((db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version       INTEGER PRIMARY KEY,
        name          TEXT    NOT NULL,
        checksum_hex  TEXT    NOT NULL,
        applied_at    INTEGER NOT NULL
      ) STRICT;
    `);

    const appliedRows = db
      .prepare(
        'SELECT version, name, checksum_hex, applied_at FROM schema_migrations ORDER BY version ASC',
      )
      .all() as Array<{
      version: number;
      name: string;
      checksum_hex: string;
      applied_at: number;
    }>;

    const appliedMap = new Map<number, MigrationRecord>();
    for (const row of appliedRows) {
      appliedMap.set(row.version, {
        version: row.version,
        name: row.name,
        checksumHex: row.checksum_hex,
        appliedAt: row.applied_at,
      });
    }

    const sorted = [...migrations].sort((a, b) => a.version - b.version);
    const insertStmt = db.prepare(
      'INSERT INTO schema_migrations (version, name, checksum_hex, applied_at) VALUES (?, ?, ?, ?)',
    );

    for (const migration of sorted) {
      const normalizedSql = migration.sql.replace(/\r\n/g, '\n');
      const checksumHex = sha256Hex(normalizedSql);
      const existing = appliedMap.get(migration.version);
      if (existing) {
        if (existing.checksumHex !== checksumHex) {
          throw new Error(
            `E_CHECKSUM_MISMATCH: migration v${migration.version} (${migration.name}) checksum changed from ${existing.checksumHex} to ${checksumHex}`,
          );
        }
        continue;
      }

      db.exec(normalizedSql);
      const now = Date.now();
      insertStmt.run(migration.version, migration.name, checksumHex, now);
      appliedMap.set(migration.version, {
        version: migration.version,
        name: migration.name,
        checksumHex,
        appliedAt: now,
      });
    }

    return [...appliedMap.values()].sort((a, b) => a.version - b.version);
  });
}
