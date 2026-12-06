// SPDX-License-Identifier: Apache-2.0
import {
  GENESIS_EVENT_HASH,
  canonicalJson,
  computeEventHash,
  newId,
  type Actor,
  type EventEnvelopeWithoutHash,
  type EventRecord,
  type EventType,
  type TrustLabel,
} from '@nexaforge/contracts';
import { redactSecrets, stripControlSequences } from '@nexaforge/security';
import type { NexaDatabase } from './connection.js';

export const GENESIS_PREV_HASH: string = GENESIS_EVENT_HASH;

function redactStringValue(input: string): string {
  const stripped = stripControlSequences(input);
  return redactSecrets(stripped).text;
}

function sanitizeJsonValue(value: unknown): unknown {
  if (value === null || value === undefined) {
    return value ?? null;
  }
  if (typeof value === 'string') {
    return redactStringValue(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item));
  }
  if (typeof value === 'object') {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(src)) {
      if (v !== undefined) {
        out[k] = sanitizeJsonValue(v);
      }
    }
    return out;
  }
  return String(value);
}

export interface AppendEventInput {
  readonly id?: string;
  readonly type: EventType;
  readonly occurredAt?: string;
  readonly projectId: string;
  readonly workflowRunId?: string | null;
  readonly taskId?: string | null;
  readonly actor: Actor;
  readonly payload: Record<string, unknown>;
  readonly trust?: TrustLabel;
}

export interface ListEventsFilter {
  readonly projectId?: string;
  readonly workflowRunId?: string;
  readonly taskId?: string;
  readonly sinceSeq?: number;
  readonly limit?: number;
  readonly types?: readonly EventType[];
}

export interface EventChainVerificationResult {
  readonly valid: boolean;
  readonly totalEvents: number;
  readonly headSeq: number;
  readonly headHash: string;
  readonly brokenAtSeq: number | null;
  readonly breakIndex: number | null;
  readonly errorCode: 'E_HASH_CHAIN_BROKEN' | null;
  readonly reason: string | null;
}

interface RawEventRow {
  readonly seq: number;
  readonly id: string;
  readonly type: string;
  readonly schema_version: number;
  readonly occurred_at: number;
  readonly project_id: string;
  readonly workflow_run_id: string | null;
  readonly task_id: string | null;
  readonly actor_json: string;
  readonly payload_json: string;
  readonly trust: string;
  readonly prev_hash: string;
  readonly hash: string;
}

function computeEnvelopeHash(
  prevHash: string,
  envelope: EventEnvelopeWithoutHash,
): string {
  return computeEventHash(prevHash, envelope);
}

function rowToEventRecord(row: RawEventRow): EventRecord {
  const occurredIso = new Date(row.occurred_at).toISOString();
  return {
    seq: row.seq,
    id: row.id as EventRecord['id'],
    type: row.type as EventType,
    schemaVersion: 1,
    occurredAt: occurredIso,
    projectId: row.project_id as EventRecord['projectId'],
    workflowRunId: (row.workflow_run_id ?? null) as EventRecord['workflowRunId'],
    taskId: (row.task_id ?? null) as EventRecord['taskId'],
    actor: JSON.parse(row.actor_json) as Actor,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    trust: row.trust as TrustLabel,
    prevHash: row.prev_hash,
    hash: row.hash,
  };
}

export class EventStore {
  private readonly nexaDb: NexaDatabase;

  public constructor(nexaDb: NexaDatabase) {
    this.nexaDb = nexaDb;
  }

  public appendEvent(input: AppendEventInput): EventRecord {
    return this.nexaDb.withImmediateTransaction((db) => {
      const headRow = db
        .prepare('SELECT seq, hash FROM events ORDER BY seq DESC LIMIT 1')
        .get() as { seq: number; hash: string } | undefined;

      const nextSeq = (headRow?.seq ?? 0) + 1;
      const prevHash = headRow?.hash ?? GENESIS_PREV_HASH;
      const occurredIso = input.occurredAt ?? new Date().toISOString();
      const occurredMs = Date.parse(occurredIso);
      if (Number.isNaN(occurredMs)) {
        throw new Error(`Invalid occurredAt ISO timestamp: ${occurredIso}`);
      }
      // Normalize ISO timestamp to millisecond precision so row reconstruction matches 1:1.
      const canonicalOccurredIso = new Date(occurredMs).toISOString();

      const eventId = (input.id ?? newId('evt', occurredMs)) as EventRecord['id'];
      const trust: TrustLabel = input.trust ?? 'CONTROL_PLANE';
      const sanitizedPayload = sanitizeJsonValue(input.payload) as Record<string, unknown>;
      const sanitizedActor = sanitizeJsonValue(input.actor) as Actor;

      const envelopeWithoutHash: EventEnvelopeWithoutHash = {
        seq: nextSeq,
        id: eventId,
        type: input.type,
        schemaVersion: 1,
        occurredAt: canonicalOccurredIso,
        projectId: input.projectId as EventRecord['projectId'],
        workflowRunId: (input.workflowRunId ?? null) as EventRecord['workflowRunId'],
        taskId: (input.taskId ?? null) as EventRecord['taskId'],
        actor: sanitizedActor,
        payload: sanitizedPayload,
        trust,
        prevHash,
      };

      const hash = computeEnvelopeHash(prevHash, envelopeWithoutHash);

      db.prepare(
        `INSERT INTO events (
          seq, id, type, schema_version, occurred_at, project_id, workflow_run_id, task_id,
          actor_json, payload_json, trust, prev_hash, hash
        ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        nextSeq,
        eventId,
        input.type,
        occurredMs,
        input.projectId,
        input.workflowRunId ?? null,
        input.taskId ?? null,
        canonicalJson(sanitizedActor),
        canonicalJson(sanitizedPayload),
        trust,
        prevHash,
        hash,
      );

      return {
        seq: nextSeq,
        id: eventId as EventRecord['id'],
        type: input.type,
        schemaVersion: 1,
        occurredAt: canonicalOccurredIso,
        projectId: input.projectId as EventRecord['projectId'],
        workflowRunId: (input.workflowRunId ?? null) as EventRecord['workflowRunId'],
        taskId: (input.taskId ?? null) as EventRecord['taskId'],
        actor: sanitizedActor,
        payload: sanitizedPayload,
        trust,
        prevHash,
        hash,
      };
    });
  }

  public listEvents(filter: ListEventsFilter = {}): readonly EventRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter.projectId !== undefined) {
      clauses.push('project_id = ?');
      params.push(filter.projectId);
    }
    if (filter.workflowRunId !== undefined) {
      clauses.push('workflow_run_id = ?');
      params.push(filter.workflowRunId);
    }
    if (filter.taskId !== undefined) {
      clauses.push('task_id = ?');
      params.push(filter.taskId);
    }
    if (filter.sinceSeq !== undefined) {
      clauses.push('seq > ?');
      params.push(filter.sinceSeq);
    }
    if (filter.types !== undefined && filter.types.length > 0) {
      const placeholders = filter.types.map(() => '?').join(', ');
      clauses.push(`type IN (${placeholders})`);
      for (const t of filter.types) {
        params.push(t);
      }
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limitSql =
      filter.limit !== undefined ? `LIMIT ${Math.max(1, Math.floor(filter.limit))}` : '';

    const rows = this.nexaDb.db
      .prepare(
        `SELECT seq, id, type, schema_version, occurred_at, project_id, workflow_run_id, task_id,
                actor_json, payload_json, trust, prev_hash, hash
           FROM events
           ${whereSql}
          ORDER BY seq ASC
           ${limitSql}`,
      )
      .all(...params) as unknown as RawEventRow[];

    return rows.map((row) => rowToEventRecord(row));
  }

  public getHead(): { readonly seq: number; readonly hash: string } {
    const row = this.nexaDb.db
      .prepare('SELECT seq, hash FROM events ORDER BY seq DESC LIMIT 1')
      .get() as { seq: number; hash: string } | undefined;
    if (!row) {
      return { seq: 0, hash: GENESIS_PREV_HASH };
    }
    return { seq: row.seq, hash: row.hash };
  }

  public verifyEventChain(options?: {
    readonly fromSeq?: number;
    readonly expectedAnchorPrevHash?: string;
  }): EventChainVerificationResult {
    const startSeq = options?.fromSeq ?? 1;
    const rows = this.nexaDb.db
      .prepare(
        `SELECT seq, id, type, schema_version, occurred_at, project_id, workflow_run_id, task_id,
                actor_json, payload_json, trust, prev_hash, hash
           FROM events
          WHERE seq >= ?
          ORDER BY seq ASC`,
      )
      .all(startSeq) as unknown as RawEventRow[];

    if (rows.length === 0) {
      if (startSeq === 1) {
        return {
          valid: true,
          totalEvents: 0,
          headSeq: 0,
          headHash: GENESIS_PREV_HASH,
          brokenAtSeq: null,
          breakIndex: null,
          errorCode: null,
          reason: null,
        };
      }
      const head = this.getHead();
      return {
        valid: true,
        totalEvents: 0,
        headSeq: head.seq,
        headHash: head.hash,
        brokenAtSeq: null,
        breakIndex: null,
        errorCode: null,
        reason: null,
      };
    }

    let expectedPrevHash = options?.expectedAnchorPrevHash ?? GENESIS_PREV_HASH;
    if (startSeq > 1 && options?.expectedAnchorPrevHash === undefined) {
      const anchor = this.nexaDb.db
        .prepare('SELECT hash FROM events WHERE seq = ?')
        .get(startSeq - 1) as { hash: string } | undefined;
      if (!anchor) {
        const firstRow = rows[0];
        return {
          valid: false,
          totalEvents: rows.length,
          headSeq: rows[rows.length - 1]?.seq ?? 0,
          headHash: rows[rows.length - 1]?.hash ?? GENESIS_PREV_HASH,
          brokenAtSeq: firstRow?.seq ?? startSeq,
          breakIndex: 0,
          errorCode: 'E_HASH_CHAIN_BROKEN',
          reason: `Missing anchor event at seq ${startSeq - 1}`,
        };
      }
      expectedPrevHash = anchor.hash;
    }

    let expectedSeq = startSeq;

    for (let idx = 0; idx < rows.length; idx += 1) {
      const row = rows[idx];
      if (!row) {
        continue;
      }
      if (row.seq !== expectedSeq) {
        return {
          valid: false,
          totalEvents: rows.length,
          headSeq: rows[rows.length - 1]?.seq ?? row.seq,
          headHash: rows[rows.length - 1]?.hash ?? row.hash,
          brokenAtSeq: row.seq,
          breakIndex: idx,
          errorCode: 'E_HASH_CHAIN_BROKEN',
          reason: `Sequence gap detected: expected seq ${expectedSeq}, found ${row.seq}`,
        };
      }

      if (row.prev_hash !== expectedPrevHash) {
        return {
          valid: false,
          totalEvents: rows.length,
          headSeq: rows[rows.length - 1]?.seq ?? row.seq,
          headHash: rows[rows.length - 1]?.hash ?? row.hash,
          brokenAtSeq: row.seq,
          breakIndex: idx,
          errorCode: 'E_HASH_CHAIN_BROKEN',
          reason: `prev_hash mismatch at seq ${row.seq}`,
        };
      }

      let parsedActor: Actor;
      let parsedPayload: Record<string, unknown>;
      try {
        parsedActor = JSON.parse(row.actor_json) as Actor;
        parsedPayload = JSON.parse(row.payload_json) as Record<string, unknown>;
      } catch {
        return {
          valid: false,
          totalEvents: rows.length,
          headSeq: rows[rows.length - 1]?.seq ?? row.seq,
          headHash: rows[rows.length - 1]?.hash ?? row.hash,
          brokenAtSeq: row.seq,
          breakIndex: idx,
          errorCode: 'E_HASH_CHAIN_BROKEN',
          reason: `Corrupted JSON envelope at seq ${row.seq}`,
        };
      }

      const occurredIso = new Date(row.occurred_at).toISOString();
      const recomputedHash = computeEnvelopeHash(row.prev_hash, {
        seq: row.seq,
        id: row.id as EventRecord['id'],
        type: row.type as EventType,
        schemaVersion: 1,
        occurredAt: occurredIso,
        projectId: row.project_id as EventRecord['projectId'],
        workflowRunId: (row.workflow_run_id ?? null) as EventRecord['workflowRunId'],
        taskId: (row.task_id ?? null) as EventRecord['taskId'],
        actor: parsedActor,
        payload: parsedPayload,
        trust: row.trust as TrustLabel,
        prevHash: row.prev_hash,
      });

      if (recomputedHash !== row.hash) {
        return {
          valid: false,
          totalEvents: rows.length,
          headSeq: rows[rows.length - 1]?.seq ?? row.seq,
          headHash: rows[rows.length - 1]?.hash ?? row.hash,
          brokenAtSeq: row.seq,
          breakIndex: idx,
          errorCode: 'E_HASH_CHAIN_BROKEN',
          reason: `SHA-256 digest mismatch at seq ${row.seq}`,
        };
      }

      expectedPrevHash = row.hash;
      expectedSeq += 1;
    }

    const last = rows[rows.length - 1];
    return {
      valid: true,
      totalEvents: rows.length,
      headSeq: last?.seq ?? 0,
      headHash: last?.hash ?? GENESIS_PREV_HASH,
      brokenAtSeq: null,
      breakIndex: null,
      errorCode: null,
      reason: null,
    };
  }
}
