// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import path from 'node:path';
import {
  GENESIS_EVENT_HASH,
  canonicalJson,
  computeEventHash,
  createNexaError,
  err,
  nowIso,
  ok,
  sha256Hex,
  type Attempt,
  type DagEdge,
  type EventEnvelopeWithoutHash,
  type EventRecord,
  type IsolationMetadata,
  type NexaError,
  type Result,
  type Task,
  type VerificationReport,
} from '@nexaforge/contracts';
import {
  EventStore,
  createRepositories,
  type NexaDatabase,
  type ProjectRecord,
  type WorkflowRunRecord,
} from '@nexaforge/database';
import { getIsolationMetadata } from '@nexaforge/sandbox';
import {
  enforceSecretFreeExport,
  redactObject,
  redactSecrets,
  resolveInside,
} from '@nexaforge/security';

export interface ExportedEvidenceEntry {
  readonly artifactId: string;
  readonly taskId: string | null;
  readonly attemptId: string | null;
  readonly kind: string;
  readonly bundleRelativePath: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface AuditBundleManifest {
  readonly schemaVersion: 1;
  readonly exportedAt: string;
  readonly project: ProjectRecord;
  readonly run: WorkflowRunRecord;
  readonly isolation: IsolationMetadata;
  readonly tasks: readonly Task[];
  readonly dagEdges: readonly DagEdge[];
  readonly attempts: readonly Attempt[];
  readonly routingDecisions: readonly Record<string, unknown>[];
  readonly verifications: readonly VerificationReport[];
  readonly evidenceFiles: readonly ExportedEvidenceEntry[];
  readonly events: readonly EventRecord[];
  readonly eventChainHead: {
    readonly seq: number;
    readonly hash: string;
  };
  readonly secretScanPassed: true;
  readonly bundleDigestSha256: string;
}

export interface ExportAuditBundleResult {
  readonly outDir: string;
  readonly jsonReportPath: string;
  readonly markdownReportPath: string;
  readonly evidenceCount: number;
  readonly eventCount: number;
  readonly bundleDigestSha256: string;
}

export interface VerifyAuditBundleResult {
  readonly valid: boolean;
  readonly bundleDigestValid: boolean;
  readonly eventChainValid: boolean;
  readonly evidenceFilesValid: boolean;
  readonly checkedEvents: number;
  readonly checkedEvidenceFiles: number;
  readonly brokenAtSeq: number | null;
  readonly brokenEvidencePath: string | null;
}

function buildMarkdownSummary(manifest: Omit<AuditBundleManifest, 'bundleDigestSha256'>, digest: string): string {
  const lines: string[] = [
    `# NexaForge Tamper-Evident Audit Report`,
    ``,
    `- **Workflow Run ID:** \`${manifest.run.id}\``,
    `- **Status:** \`${manifest.run.status}\``,
    `- **Goal:** ${manifest.run.goal}`,
    `- **Isolation Tier:** \`${manifest.isolation.tier}\` (Security Sandbox: \`${String(manifest.isolation.isSecuritySandbox)}\`)`,
    `- **Isolation Disclosure:** ${manifest.isolation.warning}`,
    `- **Base Commit:** \`${manifest.run.baseCommitSha}\``,
    `- **Landed Commit:** \`${manifest.run.landedCommitSha ?? 'NONE'}\``,
    `- **Event Chain Head:** \`seq=${String(manifest.eventChainHead.seq)}\` · \`${manifest.eventChainHead.hash}\``,
    `- **Bundle SHA-256 Digest:** \`${digest}\``,
    ``,
    `## Task Verification Matrix`,
    ``,
    `| Key | Task ID | State | Attempts | Verification Level |`,
    `|---|---|---|---|---|`,
  ];

  for (const t of manifest.tasks) {
    lines.push(
      `| \`${t.key}\` | \`${t.id}\` | \`${t.state}\` | ${String(t.attempt)} | \`${t.verificationLevel ?? 'NONE'}\` |`,
    );
  }

  lines.push(``, `## Verification Reports (${String(manifest.verifications.length)})`, ``);
  for (const v of manifest.verifications) {
    const gateSummary = v.gates.map((g) => `${g.gate}=${g.outcome}`).join(', ');
    lines.push(
      `- **\`${v.id}\`** (Task \`${v.taskId}\`, Attempt \`${v.attemptId}\`): Decision=\`${v.finalDecision}\`, Level=\`${v.verificationLevel}\` — ${gateSummary}`,
    );
  }

  return `${lines.join('\n')}\n`;
}

export function exportAuditBundle(options: {
  readonly db: NexaDatabase;
  readonly workflowRunId: string;
  readonly outDir: string;
}): Result<ExportAuditBundleResult, NexaError> {
  const repos = createRepositories(options.db);
  const eventStore = new EventStore(options.db);

  const run = repos.runs.getRunById(options.workflowRunId);
  if (!run) {
    return err(
      createNexaError('E_NOT_FOUND', `Workflow run '${options.workflowRunId}' not found`),
    );
  }

  const project = repos.projects.getProjectById(run.projectId);
  if (!project) {
    return err(createNexaError('E_NOT_FOUND', `Project '${run.projectId}' not found`));
  }

  const chainVerify = eventStore.verifyEventChain();
  if (!chainVerify.valid) {
    return err(
      createNexaError(
        'E_HASH_CHAIN_BROKEN',
        `Cannot export audit bundle: live event chain broken at seq ${String(chainVerify.brokenAtSeq)} (${chainVerify.reason ?? 'unknown'})`,
        {
          retriable: false,
          details: { brokenAtSeq: chainVerify.brokenAtSeq },
        },
      ),
    );
  }

  const tasks = repos.tasks.listTasksByRun(run.id);
  const dagEdges = repos.dagEdges.listEdgesByRun(run.id);
  const attempts: Attempt[] = [];
  for (const t of tasks) {
    attempts.push(...repos.attempts.listAttemptsByTask(t.id));
  }

  const routingRows = options.db.db
    .prepare(
      `SELECT rd.decision_json
         FROM routing_decisions rd
         JOIN tasks t ON t.id = rd.task_id
        WHERE t.workflow_run_id = ?
        ORDER BY rd.decided_at ASC`,
    )
    .all(run.id) as Array<{ decision_json: string }>;
  const routingDecisions = routingRows.map(
    (r) => redactObject(JSON.parse(r.decision_json) as Record<string, unknown>).value,
  );

  const verRows = options.db.db
    .prepare(
      `SELECT v.*
         FROM verifications v
         JOIN tasks t ON t.id = v.task_id
        WHERE t.workflow_run_id = ?
        ORDER BY v.decided_at ASC`,
    )
    .all(run.id) as Array<{
    id: string;
    task_id: string;
    attempt_id: string;
    gates_json: string;
    final_decision: VerificationReport['finalDecision'];
    verification_level: VerificationReport['verificationLevel'];
    required_level: VerificationReport['requiredLevel'];
    rework_instructions: string | null;
    report_sha256: string;
    decided_at: number;
  }>;

  const verifications: VerificationReport[] = verRows.map((v) => ({
    id: v.id as VerificationReport['id'],
    taskId: v.task_id as VerificationReport['taskId'],
    attemptId: v.attempt_id as VerificationReport['attemptId'],
    gates: JSON.parse(v.gates_json) as VerificationReport['gates'],
    finalDecision: v.final_decision,
    verificationLevel: v.verification_level,
    requiredLevel: v.required_level,
    reworkInstructions:
      v.rework_instructions !== null ? redactSecrets(v.rework_instructions).text : null,
    reportSha256: v.report_sha256,
    decidedAt: new Date(v.decided_at).toISOString(),
  }));

  const outDirAbs = path.resolve(options.outDir);
  const evidenceDir = path.join(outDirAbs, 'evidence');
  fs.mkdirSync(evidenceDir, { recursive: true });

  const artifactRows = options.db.db
    .prepare(
      `SELECT a.id, a.task_id, a.attempt_id, a.kind, a.rel_path, a.sha256, a.bytes
         FROM artifacts a
         LEFT JOIN tasks t ON t.id = a.task_id
        WHERE a.project_id = ? AND (t.workflow_run_id = ? OR a.task_id IS NULL)
        ORDER BY a.created_at ASC, a.id ASC`,
    )
    .all(project.id, run.id) as Array<{
    id: string;
    task_id: string | null;
    attempt_id: string | null;
    kind: string;
    rel_path: string;
    sha256: string;
    bytes: number;
  }>;

  const evidenceFiles: ExportedEvidenceEntry[] = [];
  for (const art of artifactRows) {
    const safeFileName = `${art.id}.txt`;
    const destRel = `evidence/${safeFileName}`;
    const destFull = path.join(outDirAbs, destRel);

    let contentBytes: Buffer;
    if (fs.existsSync(art.rel_path) && fs.statSync(art.rel_path).isFile()) {
      const rawText = fs.readFileSync(art.rel_path, 'utf8');
      const redacted = redactSecrets(rawText).text;
      contentBytes = Buffer.from(redacted, 'utf8');
    } else {
      contentBytes = Buffer.from(
        `artifact_id=${art.id}\nrecorded_sha256=${art.sha256}\nrecorded_bytes=${String(art.bytes)}\n`,
        'utf8',
      );
    }

    const secretCheck = enforceSecretFreeExport(contentBytes.toString('utf8'));
    if (!secretCheck.ok) {
      return secretCheck;
    }

    fs.writeFileSync(destFull, contentBytes);
    evidenceFiles.push({
      artifactId: art.id,
      taskId: art.task_id,
      attemptId: art.attempt_id,
      kind: art.kind,
      bundleRelativePath: destRel,
      sha256: sha256Hex(contentBytes),
      bytes: contentBytes.byteLength,
    });
  }

  // Export ALL DB events up to head so gapless seq=1..N hash-chain verification is self-contained!
  const allEvents = eventStore.listEvents();
  const head = eventStore.getHead();
  const isolation = getIsolationMetadata(run.isolationTier);

  const manifestWithoutDigest: Omit<AuditBundleManifest, 'bundleDigestSha256'> = {
    schemaVersion: 1,
    exportedAt: nowIso(),
    project,
    run,
    isolation,
    tasks: redactObject(tasks).value,
    dagEdges,
    attempts: redactObject(attempts).value,
    routingDecisions,
    verifications,
    evidenceFiles,
    events: allEvents,
    eventChainHead: head,
    secretScanPassed: true,
  };

  const preSerialized = canonicalJson(manifestWithoutDigest);
  const exportGate = enforceSecretFreeExport(preSerialized);
  if (!exportGate.ok) {
    return exportGate;
  }

  const bundleDigestSha256 = sha256Hex(preSerialized);
  const fullManifest: AuditBundleManifest = {
    ...manifestWithoutDigest,
    bundleDigestSha256,
  };

  const jsonReportPath = path.join(outDirAbs, 'audit-report.json');
  const markdownReportPath = path.join(outDirAbs, 'audit-report.md');

  const mdContent = buildMarkdownSummary(manifestWithoutDigest, bundleDigestSha256);
  const mdGate = enforceSecretFreeExport(mdContent);
  if (!mdGate.ok) {
    return mdGate;
  }

  fs.writeFileSync(jsonReportPath, `${JSON.stringify(fullManifest, null, 2)}\n`, 'utf8');
  fs.writeFileSync(markdownReportPath, mdContent, 'utf8');

  return ok({
    outDir: outDirAbs,
    jsonReportPath,
    markdownReportPath,
    evidenceCount: evidenceFiles.length,
    eventCount: allEvents.length,
    bundleDigestSha256,
  });
}

export function verifyAuditBundle(
  bundleDir: string,
): Result<VerifyAuditBundleResult, NexaError> {
  const rootAbs = path.resolve(bundleDir);
  const reportInside = resolveInside(rootAbs, 'audit-report.json');
  if (!reportInside.ok) {
    return reportInside;
  }
  if (!fs.existsSync(reportInside.value)) {
    return err(
      createNexaError('E_NOT_FOUND', `Missing audit-report.json in '${rootAbs}'`),
    );
  }

  let parsed: AuditBundleManifest;
  try {
    parsed = JSON.parse(fs.readFileSync(reportInside.value, 'utf8')) as AuditBundleManifest;
  } catch (e: unknown) {
    return err(
      createNexaError(
        'E_HASH_CHAIN_BROKEN',
        `Corrupted audit-report.json: ${e instanceof Error ? e.message : String(e)}`,
        { retriable: false },
      ),
    );
  }

  // 1. Recompute event log SHA-256 hash chain first so tampered events pinpoint exact seq!
  let expectedPrevHash = GENESIS_EVENT_HASH;
  let expectedSeq = 1;
  for (const evt of parsed.events) {
    if (evt.seq !== expectedSeq || evt.prevHash !== expectedPrevHash) {
      return err(
        createNexaError(
          'E_HASH_CHAIN_BROKEN',
          `Audit bundle event chain broken at seq ${String(evt.seq)} (expected seq ${String(expectedSeq)})`,
          { retriable: false, details: { brokenAtSeq: evt.seq } },
        ),
      );
    }
    const envelopeWithoutHash: EventEnvelopeWithoutHash = {
      seq: evt.seq,
      id: evt.id,
      type: evt.type,
      schemaVersion: evt.schemaVersion,
      occurredAt: evt.occurredAt,
      projectId: evt.projectId,
      workflowRunId: evt.workflowRunId,
      taskId: evt.taskId,
      actor: evt.actor,
      payload: evt.payload,
      trust: evt.trust,
      prevHash: evt.prevHash,
    };
    const recomputed = computeEventHash(evt.prevHash, envelopeWithoutHash);
    if (recomputed !== evt.hash) {
      return err(
        createNexaError(
          'E_HASH_CHAIN_BROKEN',
          `Audit bundle event hash mismatch at seq ${String(evt.seq)}`,
          { retriable: false, details: { brokenAtSeq: evt.seq } },
        ),
      );
    }
    expectedPrevHash = evt.hash;
    expectedSeq += 1;
  }

  if (
    parsed.eventChainHead.seq !== parsed.events.length ||
    parsed.eventChainHead.hash !== expectedPrevHash
  ) {
    return err(
      createNexaError('E_HASH_CHAIN_BROKEN', 'Audit bundle eventChainHead mismatch', {
        retriable: false,
      }),
    );
  }

  // 2. Verify every evidence file inside bundle
  for (const ev of parsed.evidenceFiles) {
    const evPathRes = resolveInside(rootAbs, ev.bundleRelativePath);
    if (!evPathRes.ok) {
      return evPathRes;
    }
    if (!fs.existsSync(evPathRes.value)) {
      return err(
        createNexaError(
          'E_CHECKSUM_MISMATCH',
          `Missing evidence file '${ev.bundleRelativePath}'`,
          { retriable: false, details: { path: ev.bundleRelativePath } },
        ),
      );
    }
    const actualBytes = fs.readFileSync(evPathRes.value);
    const actualSha = sha256Hex(actualBytes);
    if (actualSha !== ev.sha256 || actualBytes.byteLength !== ev.bytes) {
      return err(
        createNexaError(
          'E_CHECKSUM_MISMATCH',
          `Evidence file checksum mismatch on '${ev.bundleRelativePath}'`,
          {
            retriable: false,
            details: {
              path: ev.bundleRelativePath,
              expectedSha256: ev.sha256,
              actualSha256: actualSha,
            },
          },
        ),
      );
    }
  }

  // 3. Verify top-level bundle digest (catches edits to task states, verification reports, etc.)
  const { bundleDigestSha256, ...rest } = parsed;
  const expectedBundleDigest = sha256Hex(canonicalJson(rest));
  if (expectedBundleDigest !== bundleDigestSha256) {
    return err(
      createNexaError(
        'E_HASH_CHAIN_BROKEN',
        'Audit bundle top-level digest mismatch (audit-report.json was modified after export)',
        {
          retriable: false,
          details: { expectedBundleDigest, actualBundleDigest: bundleDigestSha256 },
        },
      ),
    );
  }

  return ok({
    valid: true,
    bundleDigestValid: true,
    eventChainValid: true,
    evidenceFilesValid: true,
    checkedEvents: parsed.events.length,
    checkedEvidenceFiles: parsed.evidenceFiles.length,
    brokenAtSeq: null,
    brokenEvidencePath: null,
  });
}
