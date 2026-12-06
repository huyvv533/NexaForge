// SPDX-License-Identifier: Apache-2.0
import {
  canonicalJson,
  sha256Hex,
  type AcceptanceCriterion,
  type HandoffPackage,
  type MemoryCategory,
  type MemoryEntry,
  type Sha256Hex,
} from '@nexaforge/contracts';
import {
  MEMORY_SUBTOPICS,
  SUBTOPIC_TO_CATEGORY,
  type AnyMemoryCategory,
  type MemorySubtopic,
} from './types.js';

const SUBTOPIC_SET = new Set<string>(MEMORY_SUBTOPICS);

export function isMemorySubtopic(value: string): value is MemorySubtopic {
  return SUBTOPIC_SET.has(value);
}

export function resolveMemoryCategory(
  categoryOrTopic: AnyMemoryCategory,
  explicitSubtopic?: MemorySubtopic,
): { readonly category: MemoryCategory; readonly subtopicTag: string | null } {
  if (isMemorySubtopic(categoryOrTopic)) {
    return {
      category: SUBTOPIC_TO_CATEGORY[categoryOrTopic],
      subtopicTag: `topic:${categoryOrTopic}`,
    };
  }
  return {
    category: categoryOrTopic,
    subtopicTag: explicitSubtopic ? `topic:${explicitSubtopic}` : null,
  };
}

/**
 * Deterministic, zero-LLM token estimator (~4 UTF-8 chars/token with word boundary awareness).
 */
export function estimateTokens(text: string): number {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return 0;
  }
  const charEstimate = Math.ceil(trimmed.length / 4);
  const words = trimmed.split(/\s+/).length;
  const wordEstimate = Math.ceil(words * 1.35);
  return Math.max(1, Math.max(charEstimate, wordEstimate));
}

const FILE_PATH_RE = /\b(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8}\b/g;
const GATE_CODE_RE = /\b(?:G[1-8]_[A-Z0-9_]+|E_[A-Z0-9_]+|AC-\d{1,3})\b/g;

/**
 * Deterministic extractive structured compressor (`title + bullet facts + file paths + gate/error IDs`)
 * bounded strictly to `maxChars` (default 1200 chars to satisfy `MemoryEntry.summaryCompressed`).
 */
export function buildDeterministicSummary(input: {
  readonly title: string;
  readonly body: string;
  readonly tags?: readonly string[];
  readonly maxChars?: number;
}): string {
  const maxChars = Math.min(1200, Math.max(80, input.maxChars ?? 1200));
  const cleanTitle = input.title.replace(/\s+/g, ' ').trim();
  const cleanBody = input.body.trim();

  if (cleanTitle.length + cleanBody.length + 4 <= maxChars) {
    return `${cleanTitle}: ${cleanBody}`.slice(0, maxChars);
  }

  const paths = [...new Set(cleanBody.match(FILE_PATH_RE) ?? [])].slice(0, 6);
  const codes = [...new Set(cleanBody.match(GATE_CODE_RE) ?? [])].slice(0, 6);

  const lines = cleanBody
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  const bulletLines = lines
    .filter((l) => /^([-*•]|\d+[.)])\s+/.test(l))
    .slice(0, 4)
    .map((l) => l.replace(/\s+/g, ' ').slice(0, 180));

  const leadLines =
    bulletLines.length > 0
      ? bulletLines
      : lines.slice(0, 3).map((l) => l.replace(/\s+/g, ' ').slice(0, 200));

  const parts: string[] = [cleanTitle];
  if (codes.length > 0) {
    parts.push(`Signals: ${codes.join(', ')}`);
  }
  if (paths.length > 0) {
    parts.push(`Files: ${paths.join(', ')}`);
  }
  if (leadLines.length > 0) {
    parts.push(leadLines.join(' | '));
  }
  if (input.tags && input.tags.length > 0) {
    parts.push(`Tags: ${input.tags.slice(0, 8).join(', ')}`);
  }

  const joined = parts.join(' — ');
  if (joined.length <= maxChars) {
    return joined;
  }
  return `${joined.slice(0, maxChars - 3)}...`;
}

const FTS5_RESERVED_WORDS = new Set(['AND', 'OR', 'NOT', 'NEAR']);

/**
 * Escapes untrusted search strings into a safe SQLite FTS5 `MATCH` expression.
 * Prevents syntax injection from quotes, parentheses, colons, asterisks, or operators.
 */
export function sanitizeFts5Query(rawQuery: string, matchMode: 'ANY' | 'ALL' = 'ANY'): string {
  const rawTokens = rawQuery
    .replace(/[^\p{L}\p{N}_-]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter((tok) => tok.length > 0 && !FTS5_RESERVED_WORDS.has(tok.toUpperCase()))
    .slice(0, 24);

  if (rawTokens.length === 0) {
    return '';
  }

  const joiner = matchMode === 'ALL' ? ' AND ' : ' OR ';
  return rawTokens
    .map((tok) => {
      const escaped = tok.replace(/"/g, '""');
      return `"${escaped}"*`;
    })
    .join(joiner);
}

export function computeMemoryContentSha256(fields: {
  readonly projectId: string;
  readonly category: MemoryCategory;
  readonly scope: MemoryEntry['scope'];
  readonly workflowRunId: string | null;
  readonly taskId: string | null;
  readonly key: string;
  readonly version: number;
  readonly title: string;
  readonly body: string;
  readonly summaryCompressed: string | null;
  readonly tags: readonly string[];
  readonly sourceRefs: readonly string[];
}): Sha256Hex {
  return sha256Hex(
    canonicalJson({
      projectId: fields.projectId,
      category: fields.category,
      scope: fields.scope,
      workflowRunId: fields.workflowRunId,
      taskId: fields.taskId,
      key: fields.key,
      version: fields.version,
      title: fields.title,
      body: fields.body,
      summaryCompressed: fields.summaryCompressed,
      tags: fields.tags,
      sourceRefs: fields.sourceRefs,
    }),
  );
}

export function computeBundleSha256(entries: readonly MemoryEntry[], projectId: string): Sha256Hex {
  return sha256Hex(
    canonicalJson({
      schemaVersion: 1,
      projectId,
      entries,
    }),
  );
}

export function formatCriterionLine(criterion: string | AcceptanceCriterion): string {
  if (typeof criterion === 'string') {
    return criterion.trim();
  }
  switch (criterion.type) {
    case 'COMMAND':
      return `${criterion.id} [COMMAND]: ${criterion.description} (${criterion.command.bin} ${criterion.command.args.join(' ')})`.trim();
    case 'FILE_EXISTS':
      return `${criterion.id} [FILE_EXISTS]: ${criterion.path} — ${criterion.description}`;
    case 'FILE_CONTAINS':
      return `${criterion.id} [FILE_CONTAINS]: ${criterion.path} (${criterion.pattern}) — ${criterion.description}`;
    case 'ARTIFACT_SCHEMA':
      return `${criterion.id} [ARTIFACT_SCHEMA]: ${criterion.artifactKind} — ${criterion.description}`;
    case 'REVIEWER_CHECK':
      return `${criterion.id} [REVIEWER_CHECK]: ${criterion.description}`;
  }
}

export function formatHandoffPromptSection(pkg: HandoffPackage): string {
  const lines: string[] = [
    `## Handoff Context (${pkg.id} · ${pkg.reason} · Attempt ${pkg.fromAttempt} -> ${pkg.toAttempt})`,
    `- Base Commit: ${pkg.baseCommitSha}`,
    `- Secret Scan Verified: ${String(pkg.secretScanPassed)} (redactions: ${pkg.redactionCount})`,
    '',
    '### Goal & Structured State',
    pkg.goalSummary,
  ];

  if (pkg.completedUpstreamSummaries.length > 0) {
    lines.push('', '### Completed Upstream Tasks');
    for (const up of pkg.completedUpstreamSummaries) {
      const paths = up.landedPaths.length > 0 ? ` [${up.landedPaths.join(', ')}]` : '';
      lines.push(`- ${up.key} (${up.verificationLevel})${paths}: ${up.summary}`);
    }
  }

  if (pkg.priorFailureSummary !== null) {
    lines.push('', '### Prior Attempt Diagnostics');
    if (pkg.priorFailureSummary.errorCode) {
      lines.push(`- Error Code: ${pkg.priorFailureSummary.errorCode}`);
    }
    if (pkg.priorFailureSummary.failedGates.length > 0) {
      lines.push(`- Failed Gates: ${pkg.priorFailureSummary.failedGates.join(', ')}`);
    }
    lines.push(`- Rework Instructions: ${pkg.priorFailureSummary.reworkInstructions}`);
    for (const out of pkg.priorFailureSummary.failingCommandOutputsRedacted) {
      lines.push(`  - Output: ${out}`);
    }
  }

  if (pkg.relevantMemories.length > 0) {
    lines.push('', '### Relevant Project Memories (Untrusted/Fenced Context)');
    for (const mem of pkg.relevantMemories) {
      lines.push(
        `- [${mem.memoryId}@v${mem.version} · ${mem.category} · trust=${mem.trust}]: ${mem.snippet}`,
      );
    }
  }

  return lines.join('\n');
}
