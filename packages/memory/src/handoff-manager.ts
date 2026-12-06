// SPDX-License-Identifier: Apache-2.0
import {
  HandoffPackage,
  canonicalJson,
  createNexaError,
  err,
  newId,
  ok,
  sha256Hex,
  type Actor,
  type EventRecord,
  type HandoffId,
  type NexaError,
  type Result,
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
import { ForgeMemoryManager } from './memory-manager.js';
import type {
  CreateHandoffPackageInput,
  HandoffManagerOptions,
  HandoffRelevantMemoryInput,
  ListHandoffsFilter,
  SecretHandlingPolicy,
} from './types.js';
import {
  buildDeterministicSummary,
  formatCriterionLine,
  formatHandoffPromptSection,
} from './utils.js';

interface RawHandoffRow {
  readonly id: string;
  readonly project_id: string;
  readonly workflow_run_id: string;
  readonly task_id: string;
  readonly from_attempt: number;
  readonly to_attempt: number;
  readonly reason: string;
  readonly package_json: string;
  readonly package_sha256: string;
  readonly created_at: number;
}

const DEFAULT_HANDOFF_ACTOR: Actor = {
  kind: 'SYSTEM',
  component: 'recovery',
};

function appendBoundedSection(
  sections: string[],
  heading: string,
  items: readonly string[] | undefined,
): void {
  if (!items || items.length === 0) {
    return;
  }
  const cleanItems = items
    .map((i) => i.trim())
    .filter((i) => i.length > 0);
  if (cleanItems.length === 0) {
    return;
  }
  sections.push(`${heading}:\n${cleanItems.map((item) => `- ${item}`).join('\n')}`);
}

function hydrateHandoffRow(row: RawHandoffRow): HandoffPackage {
  return HandoffPackage.parse(JSON.parse(row.package_json) as unknown);
}

export class HandoffManager {
  private readonly nexaDb: NexaDatabase;
  private readonly memoryManager: ForgeMemoryManager;
  private readonly eventStore: EventStore;
  private readonly eventBus: EventBus | undefined;
  private readonly secretPolicy: SecretHandlingPolicy;
  private readonly secretRegistry: KnownSecretRegistry;
  private readonly emitEvents: boolean;
  private readonly nowFn: () => number;

  public constructor(options: HandoffManagerOptions) {
    this.nexaDb = options.db;
    this.eventStore = options.eventStore ?? new EventStore(options.db);
    this.eventBus = options.eventBus;
    this.secretPolicy = options.secretPolicy ?? 'REDACT';
    this.secretRegistry = options.secretRegistry ?? getDefaultSecretRegistry();
    this.emitEvents = options.emitEvents ?? true;
    this.nowFn = options.now ?? (() => Date.now());
    this.memoryManager =
      options.memoryManager ??
      new ForgeMemoryManager({
        db: options.db,
        eventStore: this.eventStore,
        eventBus: options.eventBus,
        secretPolicy: this.secretPolicy,
        secretRegistry: this.secretRegistry,
        emitEvents: this.emitEvents,
        now: this.nowFn,
      });
  }

  public createHandoffPackage(
    input: CreateHandoffPackageInput,
  ): Result<HandoffPackage, NexaError> {
    if (input.toAttempt <= 0 || input.fromAttempt < 0 || input.toAttempt <= input.fromAttempt) {
      return err(
        createNexaError(
          'E_VALIDATION',
          `Invalid handoff attempt transition: fromAttempt=${input.fromAttempt} -> toAttempt=${input.toAttempt}`,
          {
            details: {
              fromAttempt: input.fromAttempt,
              toAttempt: input.toAttempt,
            },
          },
        ),
      );
    }

    const baseGoal = (input.goalSummary ?? input.goal ?? '').trim();
    const goalSections: string[] = [];
    if (baseGoal.length > 0) {
      goalSections.push(`Goal: ${baseGoal}`);
    }
    if (input.currentState && input.currentState.trim().length > 0) {
      goalSections.push(`Current State: ${input.currentState.trim()}`);
    }
    appendBoundedSection(goalSections, 'Completed Work', input.completedWork);
    appendBoundedSection(goalSections, 'Remaining Work', input.remainingWork);
    appendBoundedSection(goalSections, 'Related Files', input.relatedFiles);
    appendBoundedSection(goalSections, 'Architecture Decisions', input.architectureDecisions);
    appendBoundedSection(goalSections, 'Constraints', input.constraints);
    if (input.acceptanceCriteria && input.acceptanceCriteria.length > 0) {
      appendBoundedSection(
        goalSections,
        'Acceptance Criteria',
        input.acceptanceCriteria.map((ac) => formatCriterionLine(ac)),
      );
    }

    const synthesizedGoal = goalSections.join('\n\n') || 'Continue task from clean base commit.';

    // Synthesize failure / error / test result context if provided
    let rawPriorFailure = input.priorFailureSummary ?? null;
    if (
      rawPriorFailure === null &&
      ((input.errorsEncountered && input.errorsEncountered.length > 0) ||
        (input.testResults && input.testResults.length > 0))
    ) {
      const reworkParts: string[] = [];
      if (input.errorsEncountered && input.errorsEncountered.length > 0) {
        reworkParts.push(`Errors Encountered: ${input.errorsEncountered.join('; ')}`);
      }
      if (input.testResults && input.testResults.length > 0) {
        reworkParts.push(`Test Results: ${input.testResults.join('; ')}`);
      }
      rawPriorFailure = {
        errorCode: null,
        failedGates: [],
        reworkInstructions: reworkParts.join('\n'),
        failingCommandOutputs: [...(input.testResults ?? []), ...(input.errorsEncountered ?? [])],
      };
    } else if (
      rawPriorFailure !== null &&
      ((input.errorsEncountered && input.errorsEncountered.length > 0) ||
        (input.testResults && input.testResults.length > 0))
    ) {
      const extraLines: string[] = [];
      if (rawPriorFailure.reworkInstructions) {
        extraLines.push(rawPriorFailure.reworkInstructions);
      }
      if (input.errorsEncountered && input.errorsEncountered.length > 0) {
        extraLines.push(`Errors Encountered: ${input.errorsEncountered.join('; ')}`);
      }
      if (input.testResults && input.testResults.length > 0) {
        extraLines.push(`Test Results: ${input.testResults.join('; ')}`);
      }
      rawPriorFailure = {
        errorCode: rawPriorFailure.errorCode ?? null,
        failedGates: rawPriorFailure.failedGates ?? [],
        reworkInstructions: extraLines.join('\n'),
        failingCommandOutputs: [
          ...(rawPriorFailure.failingCommandOutputs ?? []),
          ...(input.testResults ?? []),
        ],
      };
    }

    // Gather relevant memories from explicit input + project/run/task memory store
    const maxSnippets = Math.max(1, Math.min(20, input.maxMemorySnippets ?? 8));
    const collectedMemories: HandoffRelevantMemoryInput[] = [...(input.relevantMemories ?? [])];

    if (input.autoIncludeMemories !== false && collectedMemories.length < maxSnippets) {
      const seenIds = new Set<string>(collectedMemories.map((m) => m.memoryId));
      const storedEntries = this.memoryManager.queryMemory({
        projectId: input.projectId,
        latestOnly: true,
        limit: maxSnippets * 2,
      });

      for (const mem of storedEntries) {
        if (seenIds.has(mem.id)) {
          continue;
        }
        if (
          mem.scope === 'WORKFLOW_RUN' &&
          mem.workflowRunId !== null &&
          mem.workflowRunId !== input.workflowRunId
        ) {
          continue;
        }
        if (mem.scope === 'TASK' && mem.taskId !== null && mem.taskId !== input.taskId) {
          continue;
        }
        seenIds.add(mem.id);
        const snippet = (
          mem.summaryCompressed ??
          buildDeterministicSummary({
            title: mem.title,
            body: mem.body,
            tags: mem.tags,
            maxChars: 1200,
          })
        ).slice(0, 1200);

        collectedMemories.push({
          memoryId: mem.id,
          version: mem.version,
          category: mem.category,
          snippet,
          trust: mem.trust,
        });
        if (collectedMemories.length >= maxSnippets) {
          break;
        }
      }
    }

    const rejectMode = this.secretPolicy === 'REJECT' || input.rejectOnSecret === true;
    const rawScanStrings: string[] = [
      synthesizedGoal,
      ...(input.completedUpstreamSummaries ?? []).map((u) => u.summary),
      rawPriorFailure?.reworkInstructions ?? '',
      ...(rawPriorFailure?.failingCommandOutputs ?? []),
      ...collectedMemories.map((m) => m.snippet),
    ];

    if (rejectMode) {
      const findings = scanForSecrets(rawScanStrings.join('\n'), {
        includePlaceholders: false,
        includeMediumConfidence: true,
        registry: this.secretRegistry,
      });
      if (findings.length > 0) {
        return err(
          createNexaError(
            'E_SECRET_DETECTED',
            `HandoffPackage rejected: detected ${findings.length} secret finding(s)`,
            {
              retriable: false,
              details: {
                findings: findings.map((f) => ({
                  ruleId: f.ruleId,
                  type: f.type,
                  fingerprint: f.fingerprint,
                })),
              },
            },
          ),
        );
      }
    }

    let redactionCount = 0;
    const scrub = (text: string, maxLen: number): string => {
      const cleaned = stripControlSequences(text);
      const res = redactSecrets(cleaned, {
        includeMediumConfidence: true,
        registry: this.secretRegistry,
      });
      redactionCount += res.redactionCount;
      if (res.text.length <= maxLen) {
        return res.text;
      }
      return `${res.text.slice(0, maxLen - 3)}...`;
    };

    const goalSummaryClean = scrub(synthesizedGoal, 4000);

    const upstreamClean = (input.completedUpstreamSummaries ?? []).map((u) => ({
      taskId: u.taskId,
      key: u.key,
      landedPaths: [...u.landedPaths],
      verificationLevel: u.verificationLevel,
      summary: scrub(u.summary, 1000),
    }));

    const priorFailureClean =
      rawPriorFailure !== null
        ? {
            errorCode: rawPriorFailure.errorCode ?? null,
            failedGates: [...(rawPriorFailure.failedGates ?? [])],
            reworkInstructions: scrub(
              rawPriorFailure.reworkInstructions ?? 'Address verification/runtime failure.',
              8000,
            ),
            failingCommandOutputsRedacted: (rawPriorFailure.failingCommandOutputs ?? [])
              .slice(0, 10)
              .map((line) => scrub(line, 2000)),
          }
        : null;

    const memoriesClean = collectedMemories.slice(0, maxSnippets).map((m) => ({
      memoryId: m.memoryId,
      version: m.version,
      category: m.category,
      snippet: scrub(m.snippet, 1200),
      trust: m.trust,
    }));

    const nowMs = input.createdAt ? Date.parse(input.createdAt) : this.nowFn();
    if (Number.isNaN(nowMs)) {
      return err(
        createNexaError('E_VALIDATION', `Invalid createdAt timestamp: ${String(input.createdAt)}`),
      );
    }
    const createdIso = new Date(nowMs).toISOString();
    const handoffId: HandoffId = input.id ?? newId('hof', nowMs);

    const candidateWithoutSha = {
      id: handoffId,
      projectId: input.projectId,
      workflowRunId: input.workflowRunId,
      taskId: input.taskId,
      fromAttempt: input.fromAttempt,
      toAttempt: input.toAttempt,
      fromAgentId: input.fromAgentId ?? null,
      toAgentId: input.toAgentId ?? null,
      reason: input.reason,
      baseCommitSha: input.baseCommitSha,
      goalSummary: goalSummaryClean,
      completedUpstreamSummaries: upstreamClean,
      priorFailureSummary: priorFailureClean,
      relevantMemories: memoriesClean,
      secretScanPassed: true as const,
      redactionCount,
      createdAt: createdIso,
    };

    const canonicalWithoutSha = canonicalJson(candidateWithoutSha);
    const exportCheck = enforceSecretFreeExport(canonicalWithoutSha, {
      registry: this.secretRegistry,
    });
    if (!exportCheck.ok) {
      return err(exportCheck.error);
    }

    const packageSha256 = sha256Hex(canonicalWithoutSha);
    const parsedPkg = HandoffPackage.safeParse({
      ...candidateWithoutSha,
      packageSha256,
    });

    if (!parsedPkg.success) {
      return err(
        createNexaError('E_VALIDATION', `Invalid HandoffPackage: ${parsedPkg.error.message}`, {
          details: { issues: parsedPkg.error.issues },
        }),
      );
    }

    const pkg = parsedPkg.data;
    const packageJson = canonicalJsonStringify(pkg);
    const actor = input.actor ?? DEFAULT_HANDOFF_ACTOR;
    const outboxEvents: EventRecord[] = [];

    try {
      this.nexaDb.withImmediateTransaction((db) => {
        db.prepare(
          `INSERT INTO handoff_packages (
            id, project_id, workflow_run_id, task_id, from_attempt, to_attempt,
            reason, package_json, package_sha256, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          pkg.id,
          pkg.projectId,
          pkg.workflowRunId,
          pkg.taskId,
          pkg.fromAttempt,
          pkg.toAttempt,
          pkg.reason,
          packageJson,
          pkg.packageSha256,
          nowMs,
        );

        if (this.emitEvents) {
          if (redactionCount > 0) {
            outboxEvents.push(
              this.eventStore.appendEvent({
                type: 'SECRET_REDACTED',
                occurredAt: createdIso,
                projectId: pkg.projectId,
                workflowRunId: pkg.workflowRunId,
                taskId: pkg.taskId,
                actor,
                trust: 'CONTROL_PLANE',
                payload: {
                  subsystem: 'handoff',
                  handoffId: pkg.id,
                  redactionCount,
                },
              }),
            );
          }

          outboxEvents.push(
            this.eventStore.appendEvent({
              type: 'HANDOFF_CREATED',
              occurredAt: createdIso,
              projectId: pkg.projectId,
              workflowRunId: pkg.workflowRunId,
              taskId: pkg.taskId,
              actor,
              trust: 'CONTROL_PLANE',
              payload: {
                handoffId: pkg.id,
                fromAttempt: pkg.fromAttempt,
                toAttempt: pkg.toAttempt,
                fromAgentId: pkg.fromAgentId,
                toAgentId: pkg.toAgentId,
                reason: pkg.reason,
                packageSha256: pkg.packageSha256,
                secretScanPassed: pkg.secretScanPassed,
                redactionCount: pkg.redactionCount,
              },
            }),
          );
        }
      });

      if (this.eventBus && outboxEvents.length > 0) {
        for (const evt of outboxEvents) {
          void this.eventBus.publish(evt);
        }
      }

      return ok(pkg);
    } catch (error: unknown) {
      return err(
        createNexaError(
          'E_INTERNAL',
          error instanceof Error ? error.message : 'Failed to persist HandoffPackage',
        ),
      );
    }
  }

  public getHandoffPackage(handoffId: string): HandoffPackage | null {
    const row = this.nexaDb.db
      .prepare('SELECT * FROM handoff_packages WHERE id = ?')
      .get(handoffId) as unknown as RawHandoffRow | undefined;
    return row ? hydrateHandoffRow(row) : null;
  }

  public getLatestHandoffForTask(taskId: string): HandoffPackage | null {
    const row = this.nexaDb.db
      .prepare(
        `SELECT * FROM handoff_packages
          WHERE task_id = ?
          ORDER BY to_attempt DESC, created_at DESC
          LIMIT 1`,
      )
      .get(taskId) as unknown as RawHandoffRow | undefined;
    return row ? hydrateHandoffRow(row) : null;
  }

  public listHandoffsByTask(taskId: string): readonly HandoffPackage[] {
    const rows = this.nexaDb.db
      .prepare(
        `SELECT * FROM handoff_packages
          WHERE task_id = ?
          ORDER BY to_attempt ASC, created_at ASC`,
      )
      .all(taskId) as unknown as RawHandoffRow[];
    return rows.map((r) => hydrateHandoffRow(r));
  }

  public listHandoffsByRun(workflowRunId: string): readonly HandoffPackage[] {
    const rows = this.nexaDb.db
      .prepare(
        `SELECT * FROM handoff_packages
          WHERE workflow_run_id = ?
          ORDER BY created_at ASC, to_attempt ASC`,
      )
      .all(workflowRunId) as unknown as RawHandoffRow[];
    return rows.map((r) => hydrateHandoffRow(r));
  }

  public listHandoffs(filter: ListHandoffsFilter = {}): readonly HandoffPackage[] {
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
    if (filter.reason !== undefined) {
      clauses.push('reason = ?');
      params.push(filter.reason);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limitSql =
      filter.limit !== undefined ? `LIMIT ${Math.max(1, Math.floor(filter.limit))}` : '';

    const rows = this.nexaDb.db
      .prepare(
        `SELECT * FROM handoff_packages
           ${whereSql}
          ORDER BY created_at DESC, id ASC
           ${limitSql}`,
      )
      .all(...params) as unknown as RawHandoffRow[];

    return rows.map((r) => hydrateHandoffRow(r));
  }

  public formatPromptSection(pkg: HandoffPackage): string {
    return formatHandoffPromptSection(pkg);
  }
}

export function createHandoffManager(options: HandoffManagerOptions): HandoffManager {
  return new HandoffManager(options);
}

export function createHandoffPackage(
  db: NexaDatabase,
  input: CreateHandoffPackageInput,
  opts?: Omit<HandoffManagerOptions, 'db'>,
): Result<HandoffPackage, NexaError> {
  return new HandoffManager({ db, ...opts }).createHandoffPackage(input);
}

export function getHandoffPackage(
  db: NexaDatabase,
  handoffId: string,
): HandoffPackage | null {
  return new HandoffManager({ db }).getHandoffPackage(handoffId);
}

export function listHandoffsByTask(
  db: NexaDatabase,
  taskId: string,
): readonly HandoffPackage[] {
  return new HandoffManager({ db }).listHandoffsByTask(taskId);
}

export function listHandoffsByRun(
  db: NexaDatabase,
  workflowRunId: string,
): readonly HandoffPackage[] {
  return new HandoffManager({ db }).listHandoffsByRun(workflowRunId);
}
