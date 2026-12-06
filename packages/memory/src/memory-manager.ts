// SPDX-License-Identifier: Apache-2.0
import {
  MemoryEntry,
  canonicalJson,
  createNexaError,
  err,
  newId,
  ok,
  type Actor,
  type ArtifactId,
  type EventRecord,
  type MemoryCategory,
  type MemoryId,
  type NexaError,
  type ProjectId,
  type Result,
  type TaskId,
  type TrustLabel,
  type WorkflowRunId,
} from '@nexaforge/contracts';
import { EventStore, canonicalJsonStringify, type NexaDatabase } from '@nexaforge/database';
import type { EventBus } from '@nexaforge/event-bus';
import {
  enforceSecretFreeExport,
  getDefaultSecretRegistry,
  redactSecrets,
  scanForSecrets,
  stripControlSequences,
  type KnownSecretRegistry,
} from '@nexaforge/security';
import {
  MemoryExportBundleSchema,
  type CompressMemoryContextInput,
  type CompressedMemoryContext,
  type CompressedMemoryItem,
  type DeleteMemoryOptions,
  type DeleteMemoryResult,
  type ExportMemoryOptions,
  type ForgeMemoryManagerOptions,
  type ImportMemoryOptions,
  type ImportMemoryResult,
  type MemoryExportBundle,
  type MemoryExportResult,
  type MemorySearchHit,
  type MemoryWriteResult,
  type QueryMemoryFilter,
  type SearchMemoryInput,
  type SecretHandlingPolicy,
  type UpsertMemoryInput,
} from './types.js';
import {
  buildDeterministicSummary,
  computeBundleSha256,
  computeMemoryContentSha256,
  estimateTokens,
  resolveMemoryCategory,
  sanitizeFts5Query,
} from './utils.js';

interface RawMemoryRow {
  readonly row_id: number;
  readonly id: string;
  readonly project_id: string;
  readonly category: string;
  readonly scope: 'PROJECT' | 'WORKFLOW_RUN' | 'TASK';
  readonly workflow_run_id: string | null;
  readonly task_id: string | null;
  readonly key: string;
  readonly version: number;
  readonly supersedes_version: number | null;
  readonly title: string;
  readonly body: string;
  readonly summary_compressed: string | null;
  readonly tags_text: string;
  readonly source_refs_json: string;
  readonly trust: string;
  readonly token_estimate: number;
  readonly content_sha256: string;
  readonly created_by_json: string;
  readonly created_at: number;
  readonly deleted_at: number | null;
}

const DEFAULT_SYSTEM_ACTOR: Actor = {
  kind: 'SYSTEM',
  component: 'cli',
};

const CATEGORY_PRIORITY: Readonly<Record<MemoryCategory, number>> = {
  USER_PREFERENCE: 100,
  ARCHITECTURE_DECISION: 90,
  VERIFICATION_LESSON: 85,
  BUG_ROOT_CAUSE: 80,
  CODEBASE_FACT: 70,
  WORKFLOW_NOTE: 60,
};

function parseTagsText(tagsText: string): string[] {
  const trimmed = tagsText.trim();
  if (trimmed.length === 0) {
    return [];
  }
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is string => typeof item === 'string');
      }
    } catch {
      // Fallback to whitespace split for externally inserted FTS rows.
    }
  }
  return trimmed.split(/\s+/).filter((t) => t.length > 0);
}

function hydrateMemoryRow(row: RawMemoryRow): MemoryEntry {
  return MemoryEntry.parse({
    id: row.id,
    projectId: row.project_id,
    category: row.category as MemoryCategory,
    scope: row.scope,
    workflowRunId: row.workflow_run_id,
    taskId: row.task_id,
    key: row.key,
    version: row.version,
    supersedesVersion: row.supersedes_version,
    title: row.title,
    body: row.body,
    summaryCompressed: row.summary_compressed,
    tags: parseTagsText(row.tags_text).slice(0, 20),
    sourceRefs: JSON.parse(row.source_refs_json) as ArtifactId[],
    trust: row.trust as TrustLabel,
    tokenEstimate: row.token_estimate,
    contentSha256: row.content_sha256,
    createdBy: JSON.parse(row.created_by_json) as Actor,
    createdAt: new Date(row.created_at).toISOString(),
    deletedAt: row.deleted_at !== null ? new Date(row.deleted_at).toISOString() : null,
  });
}

function normalizeTrustForActor(requested: TrustLabel | undefined, actor: Actor): TrustLabel {
  if (actor.kind === 'AGENT') {
    if (!requested || requested === 'CONTROL_PLANE') {
      return 'UNTRUSTED_AGENT_OUTPUT';
    }
    return requested;
  }
  return requested ?? 'CONTROL_PLANE';
}

export class ForgeMemoryManager {
  private readonly nexaDb: NexaDatabase;
  private readonly eventStore: EventStore;
  private readonly eventBus: EventBus | undefined;
  private readonly secretPolicy: SecretHandlingPolicy;
  private readonly secretRegistry: KnownSecretRegistry;
  private readonly emitEvents: boolean;
  private readonly nowFn: () => number;

  public constructor(options: ForgeMemoryManagerOptions) {
    this.nexaDb = options.db;
    this.eventStore = options.eventStore ?? new EventStore(options.db);
    this.eventBus = options.eventBus;
    this.secretPolicy = options.secretPolicy ?? 'REDACT';
    this.secretRegistry = options.secretRegistry ?? getDefaultSecretRegistry();
    this.emitEvents = options.emitEvents ?? true;
    this.nowFn = options.now ?? (() => Date.now());
  }

  private publishOutbox(events: readonly EventRecord[]): void {
    if (!this.eventBus || events.length === 0) {
      return;
    }
    for (const evt of events) {
      void this.eventBus.publish(evt);
    }
  }

  public upsertMemory(input: UpsertMemoryInput): Result<MemoryWriteResult, NexaError> {
    const scope: MemoryEntry['scope'] = input.scope ?? 'PROJECT';
    if (scope === 'WORKFLOW_RUN' && !input.workflowRunId) {
      return err(
        createNexaError('E_VALIDATION', 'WORKFLOW_RUN memory scope requires workflowRunId', {
          details: { scope },
        }),
      );
    }
    if (scope === 'TASK' && !input.taskId) {
      return err(
        createNexaError('E_VALIDATION', 'TASK memory scope requires taskId', {
          details: { scope },
        }),
      );
    }

    const trimmedKey = stripControlSequences(input.key).trim();
    const rawTitle = stripControlSequences(input.title).trim();
    const rawBody = stripControlSequences(input.body).trim();
    if (trimmedKey.length === 0 || trimmedKey.length > 160) {
      return err(
        createNexaError('E_VALIDATION', 'Memory key must be between 1 and 160 characters', {
          details: { keyLength: trimmedKey.length },
        }),
      );
    }
    if (rawTitle.length === 0 || rawTitle.length > 200) {
      return err(
        createNexaError('E_VALIDATION', 'Memory title must be between 1 and 200 characters', {
          details: { titleLength: rawTitle.length },
        }),
      );
    }
    if (rawBody.length === 0 || rawBody.length > 32_000) {
      return err(
        createNexaError('E_VALIDATION', 'Memory body must be between 1 and 32000 characters', {
          details: { bodyLength: rawBody.length },
        }),
      );
    }

    const resolvedCat = resolveMemoryCategory(input.category, input.subtopic);
    const rawTags = [...(input.tags ?? [])];
    if (resolvedCat.subtopicTag && !rawTags.includes(resolvedCat.subtopicTag)) {
      rawTags.push(resolvedCat.subtopicTag);
    }

    const rejectMode = this.secretPolicy === 'REJECT' || input.rejectOnSecret === true;
    const rawCombinedForScan = [
      trimmedKey,
      rawTitle,
      rawBody,
      input.summaryCompressed ?? '',
      ...rawTags,
    ].join('\n');

    if (rejectMode) {
      const detected = scanForSecrets(rawCombinedForScan, {
        includePlaceholders: false,
        includeMediumConfidence: true,
        registry: this.secretRegistry,
      });
      if (detected.length > 0) {
        return err(
          createNexaError(
            'E_SECRET_DETECTED',
            `Memory write rejected: detected ${detected.length} secret finding(s)`,
            {
              retriable: false,
              details: {
                findings: detected.map((f) => ({
                  ruleId: f.ruleId,
                  type: f.type,
                  confidence: f.confidence,
                  fingerprint: f.fingerprint,
                })),
              },
            },
          ),
        );
      }
    }

    let redactionCount = 0;
    const titleRedacted = redactSecrets(rawTitle, {
      includeMediumConfidence: true,
      registry: this.secretRegistry,
    });
    redactionCount += titleRedacted.redactionCount;

    const bodyRedacted = redactSecrets(rawBody, {
      includeMediumConfidence: true,
      registry: this.secretRegistry,
    });
    redactionCount += bodyRedacted.redactionCount;

    const keyRedacted = redactSecrets(trimmedKey, {
      includeMediumConfidence: true,
      registry: this.secretRegistry,
    });
    redactionCount += keyRedacted.redactionCount;

    const cleanTags: string[] = [];
    for (const tag of rawTags) {
      const strippedTag = stripControlSequences(tag).trim();
      if (strippedTag.length === 0) {
        continue;
      }
      const tr = redactSecrets(strippedTag, {
        includeMediumConfidence: true,
        registry: this.secretRegistry,
      });
      redactionCount += tr.redactionCount;
      const sliced = tr.text.slice(0, 48);
      if (!cleanTags.includes(sliced) && cleanTags.length < 20) {
        cleanTags.push(sliced);
      }
    }

    const cleanTitle = (titleRedacted.text.trim() || '[REDACTED]').slice(0, 200);
    const cleanBody = (bodyRedacted.text.trim() || '[REDACTED]').slice(0, 32_000);
    const cleanKey = (keyRedacted.text.trim() || 'redacted-key').slice(0, 160);

    let cleanSummary: string | null;
    if (input.summaryCompressed === null) {
      cleanSummary = null;
    } else if (typeof input.summaryCompressed === 'string') {
      const sumRedacted = redactSecrets(stripControlSequences(input.summaryCompressed).trim(), {
        includeMediumConfidence: true,
        registry: this.secretRegistry,
      });
      redactionCount += sumRedacted.redactionCount;
      cleanSummary = sumRedacted.text.slice(0, 1200);
    } else {
      cleanSummary = buildDeterministicSummary({
        title: cleanTitle,
        body: cleanBody,
        tags: cleanTags,
        maxChars: 1200,
      });
    }

    // Final hard secret-free gate prior to SQLite write
    const postScrubGate = enforceSecretFreeExport(
      JSON.stringify({
        key: cleanKey,
        title: cleanTitle,
        body: cleanBody,
        summaryCompressed: cleanSummary,
        tags: cleanTags,
      }),
      { registry: this.secretRegistry },
    );
    if (!postScrubGate.ok) {
      return err(postScrubGate.error);
    }

    const actor = input.createdBy ?? DEFAULT_SYSTEM_ACTOR;
    const trust = normalizeTrustForActor(input.trust, actor);
    const nowMs = input.createdAt ? Date.parse(input.createdAt) : this.nowFn();
    if (Number.isNaN(nowMs)) {
      return err(
        createNexaError('E_VALIDATION', `Invalid createdAt timestamp: ${String(input.createdAt)}`),
      );
    }
    const createdIso = new Date(nowMs).toISOString();
    const memoryId: MemoryId = input.id ?? newId('mem', nowMs);
    const sourceRefs: readonly ArtifactId[] = input.sourceRefs ?? [];
    const tokenEstimate = estimateTokens(`${cleanTitle}\n${cleanBody}`);
    const tagsText = canonicalJsonStringify(cleanTags);
    const sourceRefsJson = canonicalJsonStringify(sourceRefs);
    const createdByJson = canonicalJsonStringify(actor);
    const workflowRunId: WorkflowRunId | null = input.workflowRunId ?? null;
    const taskId: TaskId | null = input.taskId ?? null;

    const outboxEvents: EventRecord[] = [];

    try {
      const persisted = this.nexaDb.withImmediateTransaction((db) => {
        const latest = db
          .prepare(
            `SELECT version
               FROM memory_entries
              WHERE project_id = ? AND scope = ? AND key = ?
              ORDER BY version DESC
              LIMIT 1`,
          )
          .get(input.projectId, scope, cleanKey) as { version: number } | undefined;

        const nextVersion = (latest?.version ?? 0) + 1;
        const supersedesVersion = latest ? latest.version : null;

        const contentSha256 = computeMemoryContentSha256({
          projectId: input.projectId,
          category: resolvedCat.category,
          scope,
          workflowRunId,
          taskId,
          key: cleanKey,
          version: nextVersion,
          title: cleanTitle,
          body: cleanBody,
          summaryCompressed: cleanSummary,
          tags: cleanTags,
          sourceRefs,
        });

        const candidate: MemoryEntry = MemoryEntry.parse({
          id: memoryId,
          projectId: input.projectId,
          category: resolvedCat.category,
          scope,
          workflowRunId,
          taskId,
          key: cleanKey,
          version: nextVersion,
          supersedesVersion,
          title: cleanTitle,
          body: cleanBody,
          summaryCompressed: cleanSummary,
          tags: cleanTags,
          sourceRefs: [...sourceRefs],
          trust,
          tokenEstimate,
          contentSha256,
          createdBy: actor,
          createdAt: createdIso,
          deletedAt: null,
        });

        const insertInfo = db
          .prepare(
            `INSERT INTO memory_entries (
              id, project_id, category, scope, workflow_run_id, task_id, key, version,
              supersedes_version, title, body, summary_compressed, tags_text, source_refs_json,
              trust, token_estimate, content_sha256, created_by_json, created_at, deleted_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          )
          .run(
            candidate.id,
            candidate.projectId,
            candidate.category,
            candidate.scope,
            candidate.workflowRunId,
            candidate.taskId,
            candidate.key,
            candidate.version,
            candidate.supersedesVersion,
            candidate.title,
            candidate.body,
            candidate.summaryCompressed,
            tagsText,
            sourceRefsJson,
            candidate.trust,
            candidate.tokenEstimate,
            candidate.contentSha256,
            createdByJson,
            nowMs,
          );

        db.prepare(
          `INSERT INTO memory_fts(rowid, title, body, summary_compressed, tags_text)
           VALUES (?, ?, ?, ?, ?)`,
        ).run(
          Number(insertInfo.lastInsertRowid),
          candidate.title,
          candidate.body,
          candidate.summaryCompressed,
          tagsText,
        );

        if (this.emitEvents) {
          if (redactionCount > 0) {
            outboxEvents.push(
              this.eventStore.appendEvent({
                type: 'SECRET_REDACTED',
                occurredAt: createdIso,
                projectId: candidate.projectId,
                workflowRunId: candidate.workflowRunId,
                taskId: candidate.taskId,
                actor,
                trust: 'CONTROL_PLANE',
                payload: {
                  subsystem: 'memory',
                  memoryId: candidate.id,
                  redactionCount,
                },
              }),
            );
          }

          outboxEvents.push(
            this.eventStore.appendEvent({
              type: 'MEMORY_WRITTEN',
              occurredAt: createdIso,
              projectId: candidate.projectId,
              workflowRunId: candidate.workflowRunId,
              taskId: candidate.taskId,
              actor,
              trust: candidate.trust,
              payload: {
                memoryId: candidate.id,
                category: candidate.category,
                scope: candidate.scope,
                key: candidate.key,
                version: candidate.version,
                supersedesVersion: candidate.supersedesVersion,
                contentSha256: candidate.contentSha256,
                tokenEstimate: candidate.tokenEstimate,
              },
            }),
          );
        }

        return candidate;
      });

      this.publishOutbox(outboxEvents);
      return ok({
        entry: persisted,
        redactionCount,
        secretScanPassed: true,
      });
    } catch (error: unknown) {
      return err(
        createNexaError(
          'E_INTERNAL',
          error instanceof Error ? error.message : 'Failed to persist memory entry',
        ),
      );
    }
  }

  public getMemoryById(
    memoryId: string,
    opts?: { readonly includeDeleted?: boolean },
  ): MemoryEntry | null {
    const row = this.nexaDb.db
      .prepare('SELECT * FROM memory_entries WHERE id = ?')
      .get(memoryId) as unknown as RawMemoryRow | undefined;

    if (!row) {
      return null;
    }
    if (row.deleted_at !== null && !(opts?.includeDeleted ?? false)) {
      return null;
    }
    return hydrateMemoryRow(row);
  }

  public getLatestMemoryByKey(
    projectId: string,
    scope: MemoryEntry['scope'],
    key: string,
  ): MemoryEntry | null {
    const row = this.nexaDb.db
      .prepare(
        `SELECT * FROM memory_entries
          WHERE project_id = ? AND scope = ? AND key = ? AND deleted_at IS NULL
          ORDER BY version DESC
          LIMIT 1`,
      )
      .get(projectId, scope, key) as unknown as RawMemoryRow | undefined;
    return row ? hydrateMemoryRow(row) : null;
  }

  public getMemoryHistory(
    projectId: string,
    scope: MemoryEntry['scope'],
    key: string,
    opts?: { readonly includeDeleted?: boolean },
  ): readonly MemoryEntry[] {
    const includeDeleted = opts?.includeDeleted ?? false;
    const rows = (
      includeDeleted
        ? this.nexaDb.db
            .prepare(
              `SELECT * FROM memory_entries
                WHERE project_id = ? AND scope = ? AND key = ?
                ORDER BY version ASC`,
            )
            .all(projectId, scope, key)
        : this.nexaDb.db
            .prepare(
              `SELECT * FROM memory_entries
                WHERE project_id = ? AND scope = ? AND key = ? AND deleted_at IS NULL
                ORDER BY version ASC`,
            )
            .all(projectId, scope, key)
    ) as unknown as RawMemoryRow[];

    return rows.map((r) => hydrateMemoryRow(r));
  }

  public queryMemory(filter: QueryMemoryFilter = {}): readonly MemoryEntry[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    const includeDeleted = filter.includeDeleted ?? false;
    const latestOnly = filter.latestOnly ?? true;

    if (!includeDeleted) {
      clauses.push('m.deleted_at IS NULL');
    }
    if (filter.projectId !== undefined) {
      clauses.push('m.project_id = ?');
      params.push(filter.projectId);
    }
    if (filter.scope !== undefined) {
      clauses.push('m.scope = ?');
      params.push(filter.scope);
    }
    if (filter.workflowRunId !== undefined) {
      clauses.push('m.workflow_run_id = ?');
      params.push(filter.workflowRunId);
    }
    if (filter.taskId !== undefined) {
      clauses.push('m.task_id = ?');
      params.push(filter.taskId);
    }
    if (filter.trust !== undefined) {
      clauses.push('m.trust = ?');
      params.push(filter.trust);
    }
    if (filter.keyPrefix !== undefined && filter.keyPrefix.length > 0) {
      clauses.push('m.key LIKE ?');
      params.push(`${filter.keyPrefix}%`);
    }

    const requiredTags = new Set<string>(filter.tags ?? []);
    if (filter.subtopic !== undefined) {
      requiredTags.add(`topic:${filter.subtopic}`);
    }

    if (filter.categories !== undefined && filter.categories.length > 0) {
      const canonicalCats = new Set<MemoryCategory>();
      for (const item of filter.categories) {
        const resolved = resolveMemoryCategory(item);
        canonicalCats.add(resolved.category);
        if (resolved.subtopicTag && filter.categories.length === 1) {
          requiredTags.add(resolved.subtopicTag);
        }
      }
      const catList = [...canonicalCats];
      clauses.push(`m.category IN (${catList.map(() => '?').join(', ')})`);
      for (const c of catList) {
        params.push(c);
      }
    }

    if (latestOnly) {
      const deletedGuard = includeDeleted ? '' : 'AND m2.deleted_at IS NULL';
      clauses.push(
        `m.version = (
          SELECT MAX(m2.version)
            FROM memory_entries m2
           WHERE m2.project_id = m.project_id
             AND m2.scope = m.scope
             AND m2.key = m.key
             ${deletedGuard}
        )`,
      );
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.nexaDb.db
      .prepare(
        `SELECT m.*
           FROM memory_entries m
           ${whereSql}
          ORDER BY m.created_at DESC, m.version DESC, m.id ASC`,
      )
      .all(...params) as unknown as RawMemoryRow[];

    let entries = rows.map((r) => hydrateMemoryRow(r));
    if (requiredTags.size > 0) {
      entries = entries.filter((entry) => {
        for (const reqTag of requiredTags) {
          if (!entry.tags.includes(reqTag)) {
            return false;
          }
        }
        return true;
      });
    }

    const offset = Math.max(0, Math.floor(filter.offset ?? 0));
    const sliced = offset > 0 ? entries.slice(offset) : entries;
    if (filter.limit !== undefined) {
      return sliced.slice(0, Math.max(1, Math.floor(filter.limit)));
    }
    return sliced;
  }

  public searchMemory(input: SearchMemoryInput): Result<readonly MemorySearchHit[], NexaError> {
    const matchExpr = sanitizeFts5Query(input.query, input.matchMode ?? 'ANY');
    if (matchExpr.length === 0) {
      return ok([]);
    }

    const clauses: string[] = ['memory_fts MATCH ?', 'm.deleted_at IS NULL'];
    const params: Array<string | number> = [matchExpr];

    if (input.projectId !== undefined) {
      clauses.push('m.project_id = ?');
      params.push(input.projectId);
    }
    if (input.scope !== undefined) {
      clauses.push('m.scope = ?');
      params.push(input.scope);
    }
    if (input.workflowRunId !== undefined) {
      clauses.push('m.workflow_run_id = ?');
      params.push(input.workflowRunId);
    }
    if (input.taskId !== undefined) {
      clauses.push('m.task_id = ?');
      params.push(input.taskId);
    }

    const requiredTags = new Set<string>(input.tags ?? []);
    if (input.categories !== undefined && input.categories.length > 0) {
      const canonicalCats = new Set<MemoryCategory>();
      for (const c of input.categories) {
        const resolved = resolveMemoryCategory(c);
        canonicalCats.add(resolved.category);
        if (resolved.subtopicTag && input.categories.length === 1) {
          requiredTags.add(resolved.subtopicTag);
        }
      }
      const list = [...canonicalCats];
      clauses.push(`m.category IN (${list.map(() => '?').join(', ')})`);
      for (const item of list) {
        params.push(item);
      }
    }

    if (input.latestOnly ?? true) {
      clauses.push(
        `m.version = (
          SELECT MAX(m2.version)
            FROM memory_entries m2
           WHERE m2.project_id = m.project_id
             AND m2.scope = m.scope
             AND m2.key = m.key
             AND m2.deleted_at IS NULL
        )`,
      );
    }

    const maxRows = Math.max(1, Math.min(200, Math.floor(input.limit ?? 20)));

    try {
      const rows = this.nexaDb.db
        .prepare(
          `SELECT m.*, bm25(memory_fts, 5.0, 1.0, 2.0, 3.0) AS raw_bm25
             FROM memory_fts
             JOIN memory_entries m ON m.row_id = memory_fts.rowid
            WHERE ${clauses.join(' AND ')}
            ORDER BY raw_bm25 ASC, m.created_at DESC, m.version DESC
            LIMIT ?`,
        )
        .all(...params, maxRows * 2) as unknown as Array<RawMemoryRow & { readonly raw_bm25: number }>;

      const hits: MemorySearchHit[] = [];
      for (const row of rows) {
        const entry = hydrateMemoryRow(row);
        if (requiredTags.size > 0) {
          let allMatched = true;
          for (const tag of requiredTags) {
            if (!entry.tags.includes(tag)) {
              allMatched = false;
              break;
            }
          }
          if (!allMatched) {
            continue;
          }
        }
        const score = Number(Math.max(0, -row.raw_bm25).toFixed(6));
        const snippet =
          entry.summaryCompressed ??
          buildDeterministicSummary({
            title: entry.title,
            body: entry.body,
            tags: entry.tags,
            maxChars: 400,
          });
        hits.push({ entry, score, snippet });
        if (hits.length >= maxRows) {
          break;
        }
      }

      return ok(hits);
    } catch (error: unknown) {
      return err(
        createNexaError(
          'E_INTERNAL',
          error instanceof Error ? error.message : 'FTS5 search failed',
        ),
      );
    }
  }

  public deleteMemory(
    memoryId: string,
    opts?: DeleteMemoryOptions,
  ): Result<DeleteMemoryResult, NexaError> {
    const hard = opts?.hard ?? true;
    const purgeRow = opts?.purgeRow ?? false;
    const actor = opts?.actor ?? DEFAULT_SYSTEM_ACTOR;
    const nowMs = this.nowFn();
    const deletedIso = new Date(nowMs).toISOString();
    const outboxEvents: EventRecord[] = [];

    const existing = this.nexaDb.db
      .prepare('SELECT * FROM memory_entries WHERE id = ?')
      .get(memoryId) as unknown as RawMemoryRow | undefined;

    if (!existing || (existing.deleted_at !== null && !purgeRow)) {
      return err(
        createNexaError('E_NOT_FOUND', `Memory entry ${memoryId} not found`, {
          details: { memoryId },
        }),
      );
    }

    try {
      this.nexaDb.withImmediateTransaction((db) => {
        // Purge FTS5 tokens immediately using exact stored field values before mutating row
        if (existing.deleted_at === null) {
          db.prepare(
            `INSERT INTO memory_fts(memory_fts, rowid, title, body, summary_compressed, tags_text)
             VALUES ('delete', ?, ?, ?, ?, ?)`,
          ).run(
            existing.row_id,
            existing.title,
            existing.body,
            existing.summary_compressed,
            existing.tags_text,
          );
        }

        if (purgeRow) {
          db.prepare('DELETE FROM memory_entries WHERE id = ?').run(memoryId);
        } else if (hard) {
          db.prepare(
            `UPDATE memory_entries
                SET title = '[DELETED]',
                    body = '[DELETED]',
                    summary_compressed = NULL,
                    tags_text = '[]',
                    token_estimate = 0,
                    deleted_at = ?
              WHERE id = ?`,
          ).run(nowMs, memoryId);
        } else {
          db.prepare('UPDATE memory_entries SET deleted_at = ? WHERE id = ?').run(nowMs, memoryId);
        }

        if (this.emitEvents) {
          outboxEvents.push(
            this.eventStore.appendEvent({
              type: 'MEMORY_DELETED',
              occurredAt: deletedIso,
              projectId: existing.project_id,
              workflowRunId: existing.workflow_run_id,
              taskId: existing.task_id,
              actor,
              trust: 'CONTROL_PLANE',
              payload: {
                memoryId: existing.id,
                contentSha256: existing.content_sha256,
                hard,
                purgedRow: purgeRow,
              },
            }),
          );
        }
      });

      this.publishOutbox(outboxEvents);
      return ok({
        deletedId: existing.id as MemoryId,
        hard,
        purgedRow: purgeRow,
        contentSha256: existing.content_sha256,
        deletedAt: deletedIso,
      });
    } catch (error: unknown) {
      return err(
        createNexaError(
          'E_INTERNAL',
          error instanceof Error ? error.message : `Failed to delete memory ${memoryId}`,
        ),
      );
    }
  }

  public compressMemoryContext(input: CompressMemoryContextInput): CompressedMemoryContext {
    const maxTokens = Math.max(32, Math.floor(input.maxTokens ?? 4000));

    let candidates: readonly MemoryEntry[];
    if (input.entries !== undefined) {
      candidates = input.entries;
    } else if (input.query && input.query.trim().length > 0) {
      const searchRes = this.searchMemory({
        query: input.query,
        projectId: input.projectId,
        workflowRunId: input.workflowRunId,
        taskId: input.taskId,
        categories: input.categories,
        limit: 50,
      });
      candidates = searchRes.ok ? searchRes.value.map((h) => h.entry) : [];
    } else {
      candidates = this.queryMemory({
        projectId: input.projectId,
        workflowRunId: input.workflowRunId,
        taskId: input.taskId,
        categories: input.categories,
        latestOnly: true,
      });
    }

    // Deterministic sort when entries were not pre-ranked by search query
    const ordered =
      input.query && input.query.trim().length > 0 && input.entries === undefined
        ? [...candidates]
        : [...candidates].sort((a, b) => {
            const priDiff =
              (CATEGORY_PRIORITY[b.category] ?? 50) - (CATEGORY_PRIORITY[a.category] ?? 50);
            if (priDiff !== 0) {
              return priDiff;
            }
            const timeDiff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
            if (timeDiff !== 0) {
              return timeDiff;
            }
            return a.id.localeCompare(b.id);
          });

    const included: CompressedMemoryItem[] = [];
    const formattedBlocks: string[] = [];
    let usedTokens = 0;
    let compressedCount = 0;
    let omittedCount = 0;

    for (const entry of ordered) {
      const header = `[${entry.id}@v${entry.version} | ${entry.category} | trust=${entry.trust}] ${entry.title}`;
      const fullBlock = `${header}\n${entry.body}`;
      const fullTokens = estimateTokens(fullBlock);

      // Prefer full entry when plenty of token headroom remains
      if (usedTokens + fullTokens <= maxTokens && (ordered.length <= 3 || fullTokens <= maxTokens * 0.45)) {
        included.push({
          memoryId: entry.id,
          version: entry.version,
          category: entry.category,
          title: entry.title,
          content: entry.body,
          compressed: false,
          tokens: fullTokens,
          trust: entry.trust,
        });
        formattedBlocks.push(fullBlock);
        usedTokens += fullTokens;
        continue;
      }

      // Fall back to deterministic compressed summary
      const summary =
        entry.summaryCompressed ??
        buildDeterministicSummary({
          title: entry.title,
          body: entry.body,
          tags: entry.tags,
          maxChars: 600,
        });
      const compressedBlock = `${header}\n${summary}`;
      const compTokens = estimateTokens(compressedBlock);

      if (usedTokens + compTokens <= maxTokens) {
        const wasCompressed = summary !== entry.body;
        included.push({
          memoryId: entry.id,
          version: entry.version,
          category: entry.category,
          title: entry.title,
          content: summary,
          compressed: wasCompressed,
          tokens: compTokens,
          trust: entry.trust,
        });
        formattedBlocks.push(compressedBlock);
        usedTokens += compTokens;
        if (wasCompressed) {
          compressedCount += 1;
        }
        continue;
      }

      // Tight budget fallback: fit minimal single-line provenance + truncated summary if >= 24 tokens remain
      const remainingTokens = maxTokens - usedTokens;
      if (remainingTokens >= 24) {
        const maxChars = Math.max(48, remainingTokens * 3);
        const tightSummary = summary.slice(0, Math.max(24, maxChars - header.length - 4));
        const tightBlock = `${header}\n${tightSummary}...`;
        const tightTokens = estimateTokens(tightBlock);
        if (usedTokens + tightTokens <= maxTokens) {
          included.push({
            memoryId: entry.id,
            version: entry.version,
            category: entry.category,
            title: entry.title,
            content: `${tightSummary}...`,
            compressed: true,
            tokens: tightTokens,
            trust: entry.trust,
          });
          formattedBlocks.push(tightBlock);
          usedTokens += tightTokens;
          compressedCount += 1;
          continue;
        }
      }

      omittedCount += 1;
    }

    return {
      formattedContext: formattedBlocks.join('\n\n'),
      includedEntries: included,
      compressedCount,
      omittedCount,
      totalTokens: usedTokens,
      maxTokens,
    };
  }

  public exportMemory(options: ExportMemoryOptions): Result<MemoryExportResult, NexaError> {
    const entries = this.queryMemory({
      projectId: options.projectId,
      scope: options.scope,
      workflowRunId: options.workflowRunId,
      categories: options.categories,
      latestOnly: options.latestOnly ?? true,
      includeDeleted: false,
    });

    const sortedEntries = [...entries].sort((a, b) => {
      const keyCmp = a.key.localeCompare(b.key);
      if (keyCmp !== 0) return keyCmp;
      return a.version - b.version;
    });

    const exportedAt = new Date(this.nowFn()).toISOString();
    const bundleSha256 = computeBundleSha256(sortedEntries, options.projectId);

    const bundle: MemoryExportBundle = MemoryExportBundleSchema.parse({
      schemaVersion: 1,
      exportedAt,
      projectId: options.projectId,
      entryCount: sortedEntries.length,
      entries: sortedEntries,
      bundleSha256,
      secretScanPassed: true,
    });

    const json = JSON.stringify(bundle, null, 2);
    const gate = enforceSecretFreeExport(json, { registry: this.secretRegistry });
    if (!gate.ok) {
      return err(gate.error);
    }

    return ok({
      bundle,
      json,
      secretScanPassed: true,
    });
  }

  public importMemory(
    bundleInput: string | MemoryExportBundle,
    options: ImportMemoryOptions = {},
  ): Result<ImportMemoryResult, NexaError> {
    let rawParsed: unknown = bundleInput;
    if (typeof bundleInput === 'string') {
      try {
        rawParsed = JSON.parse(bundleInput) as unknown;
      } catch (error: unknown) {
        return err(
          createNexaError(
            'E_VALIDATION',
            error instanceof Error ? `Invalid JSON memory bundle: ${error.message}` : 'Invalid JSON memory bundle',
          ),
        );
      }
    }

    // Secret scan raw serialized payload first when in reject mode
    const rawTextForScan = typeof bundleInput === 'string' ? bundleInput : canonicalJson(bundleInput);
    if (this.secretPolicy === 'REJECT' || options.rejectOnSecret === true) {
      const findings = scanForSecrets(rawTextForScan, {
        includePlaceholders: false,
        includeMediumConfidence: true,
        registry: this.secretRegistry,
      });
      if (findings.length > 0) {
        return err(
          createNexaError(
            'E_SECRET_DETECTED',
            `Memory import rejected: detected ${findings.length} secret finding(s)`,
            {
              retriable: false,
              details: { count: findings.length },
            },
          ),
        );
      }
    }

    const validated = MemoryExportBundleSchema.safeParse(rawParsed);
    if (!validated.success) {
      return err(
        createNexaError('E_VALIDATION', `Invalid MemoryExportBundle: ${validated.error.message}`, {
          details: { issues: validated.error.issues },
        }),
      );
    }

    const bundle = validated.data;
    const expectedBundleSha = computeBundleSha256(bundle.entries, bundle.projectId);
    if (expectedBundleSha !== bundle.bundleSha256) {
      return err(
        createNexaError(
          'E_CHECKSUM_MISMATCH',
          'Memory bundle SHA-256 digest mismatch',
          {
            retriable: false,
            details: {
              expected: expectedBundleSha,
              actual: bundle.bundleSha256,
            },
          },
        ),
      );
    }

    for (const entry of bundle.entries) {
      const expectedEntrySha = computeMemoryContentSha256({
        projectId: entry.projectId,
        category: entry.category,
        scope: entry.scope,
        workflowRunId: entry.workflowRunId,
        taskId: entry.taskId,
        key: entry.key,
        version: entry.version,
        title: entry.title,
        body: entry.body,
        summaryCompressed: entry.summaryCompressed,
        tags: entry.tags,
        sourceRefs: entry.sourceRefs,
      });
      if (expectedEntrySha !== entry.contentSha256) {
        return err(
          createNexaError(
            'E_CHECKSUM_MISMATCH',
            `Memory entry ${entry.id} contentSha256 mismatch`,
            {
              retriable: false,
              details: {
                memoryId: entry.id,
                expected: expectedEntrySha,
                actual: entry.contentSha256,
              },
            },
          ),
        );
      }
    }

    const targetProjectId: ProjectId = options.targetProjectId ?? bundle.projectId;
    const preserveTrust =
      options.preserveLocalTrust === true && targetProjectId === bundle.projectId;

    let importedCount = 0;
    let skippedDuplicates = 0;
    let totalRedactions = 0;
    const importedEntries: MemoryEntry[] = [];

    for (const src of bundle.entries) {
      const effectiveScope: MemoryEntry['scope'] =
        src.scope === 'PROJECT'
          ? 'PROJECT'
          : targetProjectId === bundle.projectId
            ? src.scope
            : 'PROJECT';
      const effectiveRunId = targetProjectId === bundle.projectId ? src.workflowRunId : null;
      const effectiveTaskId = targetProjectId === bundle.projectId ? src.taskId : null;

      const existingLatest = this.getLatestMemoryByKey(targetProjectId, effectiveScope, src.key);
      if (existingLatest) {
        const expectedTargetSha = computeMemoryContentSha256({
          projectId: targetProjectId,
          category: src.category,
          scope: effectiveScope,
          workflowRunId: effectiveRunId,
          taskId: effectiveTaskId,
          key: src.key,
          version: existingLatest.version,
          title: src.title,
          body: src.body,
          summaryCompressed: src.summaryCompressed,
          tags: src.tags,
          sourceRefs: src.sourceRefs,
        });
        if (existingLatest.contentSha256 === expectedTargetSha) {
          skippedDuplicates += 1;
          continue;
        }
      }

      const trust: TrustLabel = preserveTrust ? src.trust : 'UNTRUSTED_EXTERNAL';
      const writeRes = this.upsertMemory({
        projectId: targetProjectId,
        category: src.category,
        scope: effectiveScope,
        workflowRunId: effectiveRunId,
        taskId: effectiveTaskId,
        key: src.key,
        title: src.title,
        body: src.body,
        summaryCompressed: src.summaryCompressed,
        tags: src.tags,
        sourceRefs: src.sourceRefs,
        trust,
        createdBy: options.actor ?? src.createdBy,
        rejectOnSecret: options.rejectOnSecret,
      });

      if (!writeRes.ok) {
        return err(writeRes.error);
      }

      importedCount += 1;
      totalRedactions += writeRes.value.redactionCount;
      importedEntries.push(writeRes.value.entry);
    }

    return ok({
      importedCount,
      skippedDuplicates,
      redactionCount: totalRedactions,
      entries: importedEntries,
    });
  }
}

export function createMemoryManager(options: ForgeMemoryManagerOptions): ForgeMemoryManager {
  return new ForgeMemoryManager(options);
}

export function upsertMemory(
  db: NexaDatabase,
  input: UpsertMemoryInput,
  opts?: Omit<ForgeMemoryManagerOptions, 'db'>,
): Result<MemoryWriteResult, NexaError> {
  return new ForgeMemoryManager({ db, ...opts }).upsertMemory(input);
}

export function getMemoryById(
  db: NexaDatabase,
  memoryId: string,
  opts?: { readonly includeDeleted?: boolean },
): MemoryEntry | null {
  return new ForgeMemoryManager({ db }).getMemoryById(memoryId, opts);
}

export function getMemoryHistory(
  db: NexaDatabase,
  projectId: string,
  scope: MemoryEntry['scope'],
  key: string,
  opts?: { readonly includeDeleted?: boolean },
): readonly MemoryEntry[] {
  return new ForgeMemoryManager({ db }).getMemoryHistory(projectId, scope, key, opts);
}

export function queryMemory(
  db: NexaDatabase,
  filter?: QueryMemoryFilter,
): readonly MemoryEntry[] {
  return new ForgeMemoryManager({ db }).queryMemory(filter);
}

export function searchMemory(
  db: NexaDatabase,
  input: SearchMemoryInput,
): Result<readonly MemorySearchHit[], NexaError> {
  return new ForgeMemoryManager({ db }).searchMemory(input);
}

export function deleteMemory(
  db: NexaDatabase,
  memoryId: string,
  opts?: DeleteMemoryOptions,
): Result<DeleteMemoryResult, NexaError> {
  return new ForgeMemoryManager({ db }).deleteMemory(memoryId, opts);
}

export function compressMemoryContext(
  db: NexaDatabase,
  input: CompressMemoryContextInput,
): CompressedMemoryContext {
  return new ForgeMemoryManager({ db }).compressMemoryContext(input);
}

export function exportMemory(
  db: NexaDatabase,
  options: ExportMemoryOptions,
  mgrOpts?: Omit<ForgeMemoryManagerOptions, 'db'>,
): Result<MemoryExportResult, NexaError> {
  return new ForgeMemoryManager({ db, ...mgrOpts }).exportMemory(options);
}

export function importMemory(
  db: NexaDatabase,
  bundleInput: string | MemoryExportBundle,
  options?: ImportMemoryOptions,
  mgrOpts?: Omit<ForgeMemoryManagerOptions, 'db'>,
): Result<ImportMemoryResult, NexaError> {
  return new ForgeMemoryManager({ db, ...mgrOpts }).importMemory(bundleInput, options);
}
