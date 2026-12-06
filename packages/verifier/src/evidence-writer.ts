// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import path from 'node:path';
import {
  ArtifactRef,
  newId,
  sha256Hex,
  type ArtifactKind,
  type TrustLabel,
} from '@nexaforge/contracts';
import { redactSecrets, stripControlSequences } from '@nexaforge/security';

/**
 * Writes a redacted evidence file into `evidenceDir` (when provided) and returns a
 * schema-valid `ArtifactRef` with exact UTF-8 byte count and SHA-256 digest.
 */
export function writeEvidenceArtifact(opts: {
  evidenceDir: string | null;
  fileName: string;
  kind: ArtifactKind;
  content: string;
  trust: TrustLabel;
}): ArtifactRef | null {
  if (!opts.evidenceDir) {
    return null;
  }
  fs.mkdirSync(opts.evidenceDir, { recursive: true });
  const sanitizedFileName = opts.fileName.replace(/[^A-Za-z0-9._-]/g, '_');
  const fullPath = path.join(opts.evidenceDir, sanitizedFileName);
  const redacted = redactSecrets(stripControlSequences(opts.content)).text;
  const buf = Buffer.from(redacted, 'utf8');
  fs.writeFileSync(fullPath, buf);
  return ArtifactRef.parse({
    id: newId('art'),
    kind: opts.kind,
    path: fullPath,
    sha256: sha256Hex(buf),
    bytes: buf.byteLength,
    trust: opts.trust,
  });
}

/**
 * Parses common test runner outputs (`node --test` TAP/spec, Vitest, Jest, Mocha)
 * to extract structured pass/fail counts when present.
 */
export function parseTestCountsFromOutput(output: string): {
  readonly passed: number | null;
  readonly failed: number | null;
} {
  // 1. Node built-in test runner (`ℹ pass 18` / `# pass 18` and `ℹ fail 0` / `# fail 0`)
  const nodePassMatch = /(?:^|\n)\s*[ℹ#]\s*pass\s+(\d+)\b/i.exec(output);
  const nodeFailMatch = /(?:^|\n)\s*[ℹ#]\s*fail\s+(\d+)\b/i.exec(output);
  if (nodePassMatch?.[1] !== undefined || nodeFailMatch?.[1] !== undefined) {
    return {
      passed: nodePassMatch?.[1] !== undefined ? Number(nodePassMatch[1]) : 0,
      failed: nodeFailMatch?.[1] !== undefined ? Number(nodeFailMatch[1]) : 0,
    };
  }

  // 2. Vitest / Jest (`Tests  12 passed (12)` or `Tests: 1 failed, 14 passed, 15 total`)
  const vitestLineMatch = /Tests:?\s+([^\r\n]+)/i.exec(output);
  if (vitestLineMatch?.[1] !== undefined) {
    const summaryLine = vitestLineMatch[1];
    const pMatch = /(\d+)\s+passed\b/i.exec(summaryLine);
    const fMatch = /(\d+)\s+failed\b/i.exec(summaryLine);
    if (pMatch?.[1] !== undefined || fMatch?.[1] !== undefined) {
      return {
        passed: pMatch?.[1] !== undefined ? Number(pMatch[1]) : 0,
        failed: fMatch?.[1] !== undefined ? Number(fMatch[1]) : 0,
      };
    }
  }

  // 3. Mocha (`10 passing`, `2 failing`)
  const mochaPass = /(\d+)\s+passing\b/i.exec(output);
  const mochaFail = /(\d+)\s+failing\b/i.exec(output);
  if (mochaPass?.[1] !== undefined || mochaFail?.[1] !== undefined) {
    return {
      passed: mochaPass?.[1] !== undefined ? Number(mochaPass[1]) : 0,
      failed: mochaFail?.[1] !== undefined ? Number(mochaFail[1]) : 0,
    };
  }

  return { passed: null, failed: null };
}
