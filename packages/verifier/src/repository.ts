// SPDX-License-Identifier: Apache-2.0
import {
  ArtifactRef,
  canonicalJson,
  VerificationReport,
  type ArtifactKind,
  type GateResult,
  type TrustLabel,
} from '@nexaforge/contracts';
import type { NexaDatabase } from '@nexaforge/database';

interface RawVerificationRow {
  readonly id: string;
  readonly task_id: string;
  readonly attempt_id: string;
  readonly gates_json: string;
  readonly final_decision: string;
  readonly verification_level: string;
  readonly required_level: string;
  readonly rework_instructions: string | null;
  readonly report_sha256: string;
  readonly decided_at: number;
}

interface RawArtifactRow {
  readonly id: string;
  readonly project_id: string;
  readonly task_id: string | null;
  readonly attempt_id: string | null;
  readonly kind: string;
  readonly rel_path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly trust: string;
  readonly created_at: number;
}

function rowToVerificationReport(row: RawVerificationRow): VerificationReport {
  return VerificationReport.parse({
    id: row.id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    gates: JSON.parse(row.gates_json) as GateResult[],
    finalDecision: row.final_decision,
    verificationLevel: row.verification_level,
    requiredLevel: row.required_level,
    reworkInstructions: row.rework_instructions,
    reportSha256: row.report_sha256,
    decidedAt: new Date(row.decided_at).toISOString(),
  });
}

function rowToArtifactRef(row: RawArtifactRow): ArtifactRef {
  return ArtifactRef.parse({
    id: row.id,
    kind: row.kind as ArtifactKind,
    path: row.rel_path,
    sha256: row.sha256,
    bytes: row.bytes,
    trust: row.trust as TrustLabel,
  });
}

/**
 * Typed SQLite repository for `verifications` and `artifacts` tables (`DATA_CONTRACTS.md` §17).
 */
export class VerificationRepository {
  private readonly nexaDb: NexaDatabase;

  public constructor(nexaDb: NexaDatabase) {
    this.nexaDb = nexaDb;
  }

  public saveArtifactRecord(opts: {
    projectId: string;
    taskId: string | null;
    attemptId: string | null;
    artifact: ArtifactRef;
    createdAtMs?: number;
  }): ArtifactRef {
    const createdAt = opts.createdAtMs ?? Date.now();
    return this.nexaDb.withImmediateTransaction((raw) => {
      const existing = raw
        .prepare(
          `SELECT id, project_id, task_id, attempt_id, kind, rel_path, sha256, bytes, trust, created_at
             FROM artifacts
            WHERE task_id IS ? AND attempt_id IS ? AND kind = ? AND sha256 = ?`,
        )
        .get(opts.taskId, opts.attemptId, opts.artifact.kind, opts.artifact.sha256) as
        | RawArtifactRow
        | undefined;

      if (existing) {
        return rowToArtifactRef(existing);
      }

      raw
        .prepare(
          `INSERT INTO artifacts (id, project_id, task_id, attempt_id, kind, rel_path, sha256, bytes, trust, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          opts.artifact.id,
          opts.projectId,
          opts.taskId,
          opts.attemptId,
          opts.artifact.kind,
          opts.artifact.path,
          opts.artifact.sha256,
          opts.artifact.bytes,
          opts.artifact.trust,
          createdAt,
        );

      return opts.artifact;
    });
  }

  public listArtifactsByAttempt(attemptId: string): readonly ArtifactRef[] {
    const rows = this.nexaDb.db
      .prepare(
        `SELECT id, project_id, task_id, attempt_id, kind, rel_path, sha256, bytes, trust, created_at
           FROM artifacts
          WHERE attempt_id = ?
          ORDER BY created_at ASC, id ASC`,
      )
      .all(attemptId) as unknown as RawArtifactRow[];
    return rows.map(rowToArtifactRef);
  }

  public saveVerificationReport(report: VerificationReport): VerificationReport {
    const validated = VerificationReport.parse(report);
    const decidedAtMs = Date.parse(validated.decidedAt);
    const gatesJson = canonicalJson(validated.gates);

    this.nexaDb.withImmediateTransaction((raw) => {
      raw
        .prepare(
          `INSERT INTO verifications (
             id, task_id, attempt_id, gates_json, final_decision,
             verification_level, required_level, rework_instructions, report_sha256, decided_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          validated.id,
          validated.taskId,
          validated.attemptId,
          gatesJson,
          validated.finalDecision,
          validated.verificationLevel,
          validated.requiredLevel,
          validated.reworkInstructions,
          validated.reportSha256,
          decidedAtMs,
        );
    });

    return validated;
  }

  public getVerificationById(verificationId: string): VerificationReport | null {
    const row = this.nexaDb.db
      .prepare(
        `SELECT id, task_id, attempt_id, gates_json, final_decision,
                verification_level, required_level, rework_instructions, report_sha256, decided_at
           FROM verifications
          WHERE id = ?`,
      )
      .get(verificationId) as RawVerificationRow | undefined;

    return row ? rowToVerificationReport(row) : null;
  }

  public getLatestVerificationByTask(taskId: string): VerificationReport | null {
    const row = this.nexaDb.db
      .prepare(
        `SELECT id, task_id, attempt_id, gates_json, final_decision,
                verification_level, required_level, rework_instructions, report_sha256, decided_at
           FROM verifications
          WHERE task_id = ?
          ORDER BY decided_at DESC, rowid DESC
          LIMIT 1`,
      )
      .get(taskId) as RawVerificationRow | undefined;

    return row ? rowToVerificationReport(row) : null;
  }

  public listVerificationsByTask(taskId: string): readonly VerificationReport[] {
    const rows = this.nexaDb.db
      .prepare(
        `SELECT id, task_id, attempt_id, gates_json, final_decision,
                verification_level, required_level, rework_instructions, report_sha256, decided_at
           FROM verifications
          WHERE task_id = ?
          ORDER BY decided_at ASC, rowid ASC`,
      )
      .all(taskId) as unknown as RawVerificationRow[];

    return rows.map(rowToVerificationReport);
  }
}
