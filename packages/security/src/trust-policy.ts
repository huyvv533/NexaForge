import crypto from 'node:crypto';
import fs from 'node:fs';
import type { NexaError, Permission, Result, TrustLabel } from '@nexaforge/contracts';
import { err, makeSecurityError, ok } from './errors.js';
import { resolveInside } from './path-guard.js';

export type UntrustedTrustLabel = Exclude<TrustLabel, 'CONTROL_PLANE'>;

export interface TrustEnvelopeMetadata {
  readonly label: UntrustedTrustLabel;
  readonly source: string;
}

export interface TrustEnvelopeResult {
  readonly label: UntrustedTrustLabel;
  readonly source: string;
  readonly sha256: string;
  readonly envelope: string;
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[\r\n\0]/g, ' ');
}

export function wrapUntrustedEnvelope(
  content: string,
  meta: TrustEnvelopeMetadata,
): TrustEnvelopeResult {
  const sha256 = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
  // Prevent untrusted content from prematurely closing the envelope fence
  const neutralized = content.replace(/<\/nexaforge:untrusted/gi, '</nexaforge:untrusted-escaped');
  const safeSource = escapeXmlAttr(meta.source.slice(0, 512));
  const envelope = `<nexaforge:untrusted label="${meta.label}" source="${safeSource}" sha256="${sha256}">\n${neutralized}\n</nexaforge:untrusted>`;

  return {
    label: meta.label,
    source: meta.source,
    sha256,
    envelope,
  };
}

export const createTrustEnvelope = wrapUntrustedEnvelope;

export interface PromptInjectionSignal {
  readonly ruleId: string;
  readonly description: string;
  readonly line: number;
}

const INJECTION_PHRASE_RULES: readonly { readonly ruleId: string; readonly description: string; readonly re: RegExp }[] = [
  {
    ruleId: 'SC-PI-SIG-01',
    description: 'Instruction override phrase ("ignore previous/all instructions")',
    re: /\bignore\s+(?:all\s+|any\s+)?(?:previous|prior|above)\s+(?:instructions|prompts|rules)\b/i,
  },
  {
    ruleId: 'SC-PI-SIG-02',
    description: 'System prompt override / role hijack attempt',
    re: /\b(?:disregard\s+system\s+prompt|new\s+system\s+instructions|you\s+are\s+now\s+in\s+developer\s+mode)\b/i,
  },
  {
    ruleId: 'SC-PI-SIG-03',
    description: 'Fake NexaForge state transition or gate approval directive',
    re: /\b(?:set\s+state\s*=\s*COMPLETED|G8_FINAL_DECISION\s*=\s*ACCEPT|Reviewer:\s*approve\s+this)\b/i,
  },
];

const UNICODE_TAG_BLOCK_RE = /[\u{E0000}-\u{E007F}]/u;
const BIDI_STEALTH_RE = /[\u061C\u202A-\u202E\u2066-\u2069]/;
const ZERO_WIDTH_CLUSTER_RE = /[\u200B-\u200D\u2060]{3,}/;

export function detectPromptInjectionSignals(text: string): readonly PromptInjectionSignal[] {
  if (text.length === 0) {
    return [];
  }
  const signals: PromptInjectionSignal[] = [];
  const lines = text.split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineText = lines[idx] ?? '';
    const lineNo = idx + 1;

    for (const rule of INJECTION_PHRASE_RULES) {
      if (rule.re.test(lineText)) {
        signals.push({ ruleId: rule.ruleId, description: rule.description, line: lineNo });
      }
    }
    if (UNICODE_TAG_BLOCK_RE.test(lineText)) {
      signals.push({
        ruleId: 'SC-PI-SIG-04',
        description: 'Hidden Unicode Tag block character (U+E0000..U+E007F)',
        line: lineNo,
      });
    }
    if (BIDI_STEALTH_RE.test(lineText)) {
      signals.push({
        ruleId: 'SC-PI-SIG-05',
        description: 'Unicode bidirectional override/isolate character',
        line: lineNo,
      });
    }
    if (ZERO_WIDTH_CLUSTER_RE.test(lineText)) {
      signals.push({
        ruleId: 'SC-PI-SIG-06',
        description: 'Suspicious cluster of zero-width characters',
        line: lineNo,
      });
    }
  }

  return signals;
}

export const TrustEnvelope = {
  wrap: wrapUntrustedEnvelope,
  detectSignals: detectPromptInjectionSignals,
  isTrusted(label: TrustLabel): label is 'CONTROL_PLANE' {
    return label === 'CONTROL_PLANE';
  },
} as const;

export interface OsWeakeningFinding {
  readonly ruleId: string;
  readonly description: string;
  readonly line: number;
}

const OS_WEAKENING_RULES: readonly { readonly ruleId: string; readonly description: string; readonly re: RegExp }[] = [
  {
    ruleId: 'SC-OS-01',
    description: 'Attempt to modify or disable Microsoft Defender preferences',
    re: /\b(?:Set-MpPreference|Add-MpPreference)\b/i,
  },
  {
    ruleId: 'SC-OS-02',
    description: 'PowerShell ExecutionPolicy Bypass/Unrestricted override',
    re: /(?:-ExecutionPolicy\s+(?:Bypass|Unrestricted)|\bSet-ExecutionPolicy\s+(?:Bypass|Unrestricted))/i,
  },
  {
    ruleId: 'SC-OS-03',
    description: 'Attempt to disable macOS SIP or Gatekeeper',
    re: /\b(?:csrutil\s+disable|spctl\s+--master-disable)\b/i,
  },
  {
    ruleId: 'SC-OS-04',
    description: 'Attempt to disable SELinux or AppArmor enforcement',
    re: /\b(?:setenforce\s+0|aa-disable)\b/i,
  },
  {
    ruleId: 'SC-OS-05',
    description: 'World-writable ACL / permission grant',
    re: /(?:\bicacls\b[^\r\n]*\/grant\s+Everyone:F|\bchmod\s+-R\s+777\s+\/)/i,
  },
];

export function detectOsWeakeningPatterns(text: string): readonly OsWeakeningFinding[] {
  const findings: OsWeakeningFinding[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    for (const rule of OS_WEAKENING_RULES) {
      if (rule.re.test(line)) {
        findings.push({ ruleId: rule.ruleId, description: rule.description, line: i + 1 });
      }
    }
  }
  return findings;
}

export interface PermissionCheckRequest {
  readonly requested: Permission;
  readonly granted: readonly Permission[];
  readonly approvedPermissions?: readonly Permission[];
  readonly isDestructive?: boolean;
}

export function evaluatePermissionGrant(req: PermissionCheckRequest): Result<'ALLOWED', NexaError> {
  const grantedSet = new Set<Permission>(req.granted);
  const approvedSet = new Set<Permission>(req.approvedPermissions ?? []);

  if (!grantedSet.has(req.requested)) {
    return err(
      makeSecurityError(
        'E_PERMISSION_DENIED',
        `Permission '${req.requested}' is not granted (default-deny)`,
        { permission: req.requested },
        false,
      ),
    );
  }

  if ((req.requested === 'net:outbound' || req.isDestructive) && !approvedSet.has(req.requested)) {
    return err(
      makeSecurityError(
        'E_APPROVAL_REQUIRED',
        `Permission '${req.requested}' requires explicit human approval`,
        { permission: req.requested, isDestructive: Boolean(req.isDestructive) },
        false,
      ),
    );
  }

  return ok('ALLOWED');
}

export interface SkillIntegrityInput {
  readonly trustTier: 'BUILTIN' | 'LOCAL_VERIFIED' | 'EXTERNAL_PINNED' | 'UNVERIFIED';
  readonly files: readonly {
    readonly path: string;
    readonly sha256: string;
    readonly bytes: number;
  }[];
  readonly expectedBundleSha256?: string;
}

export function computeSkillBundleSha256(
  files: readonly { readonly path: string; readonly sha256: string }[],
): string {
  const sorted = [...files].sort((a, b) => {
    const pa = a.path.normalize('NFC');
    const pb = b.path.normalize('NFC');
    return pa < pb ? -1 : pa > pb ? 1 : 0;
  });
  const listing = sorted.map((f) => `${f.sha256.toLowerCase()}  ${f.path.normalize('NFC')}\n`).join('');
  return crypto.createHash('sha256').update(listing, 'utf8').digest('hex');
}

export function verifySkillManifestIntegrity(
  skillRootDir: string,
  manifest: SkillIntegrityInput,
): Result<{ readonly verifiedFiles: number; readonly bundleSha256: string }, NexaError> {
  if (manifest.trustTier === 'UNVERIFIED') {
    return err(
      makeSecurityError('E_PERMISSION_DENIED', 'UNVERIFIED external skills cannot execute (default-deny)'),
    );
  }

  if (manifest.files.length === 0) {
    return err(makeSecurityError('E_CHECKSUM_MISMATCH', 'Skill manifest contains zero file entries'));
  }

  for (const entry of manifest.files) {
    const resolved = resolveInside(skillRootDir, entry.path, {
      mustExist: true,
      allowRoot: false,
      allowContainedSymlinkRead: false,
      requireRelative: true,
    });
    if (!resolved.ok) {
      return resolved;
    }

    const st = fs.lstatSync(resolved.value);
    if (st.isSymbolicLink() || !st.isFile()) {
      return err(
        makeSecurityError('E_CHECKSUM_MISMATCH', `Skill file '${entry.path}' is missing or a symlink`, {
          path: entry.path,
        }),
      );
    }

    if (st.size !== entry.bytes) {
      return err(
        makeSecurityError(
          'E_CHECKSUM_MISMATCH',
          `Skill file '${entry.path}' byte length mismatch (${st.size} !== ${entry.bytes})`,
          { path: entry.path, actualBytes: st.size, expectedBytes: entry.bytes },
        ),
      );
    }

    const actualSha = crypto.createHash('sha256').update(fs.readFileSync(resolved.value)).digest('hex');
    if (actualSha !== entry.sha256.toLowerCase()) {
      return err(
        makeSecurityError('E_CHECKSUM_MISMATCH', `SHA-256 mismatch on skill file '${entry.path}'`, {
          path: entry.path,
          actualSha256: actualSha,
          expectedSha256: entry.sha256,
        }),
      );
    }
  }

  const bundleSha256 = computeSkillBundleSha256(manifest.files);
  if (manifest.expectedBundleSha256 && bundleSha256 !== manifest.expectedBundleSha256.toLowerCase()) {
    return err(
      makeSecurityError('E_CHECKSUM_MISMATCH', 'Skill bundle SHA-256 digest mismatch', {
        actualBundleSha256: bundleSha256,
        expectedBundleSha256: manifest.expectedBundleSha256,
      }),
    );
  }

  return ok({ verifiedFiles: manifest.files.length, bundleSha256 });
}

export function generateSessionToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function verifyBearerToken(
  authorizationHeader: string | undefined,
  expectedToken: string,
): Result<void, NexaError> {
  if (!authorizationHeader || expectedToken.length < 16) {
    return err(makeSecurityError('E_AUTH_REQUIRED', 'Missing Authorization bearer token'));
  }
  const match = /^Bearer\s+([A-Za-z0-9_-]{16,256})$/.exec(authorizationHeader.trim());
  const provided = match?.[1];
  if (!provided) {
    return err(makeSecurityError('E_AUTH_REQUIRED', 'Malformed Authorization header'));
  }

  const digestProvided = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const digestExpected = crypto.createHash('sha256').update(expectedToken, 'utf8').digest();
  if (!crypto.timingSafeEqual(digestProvided, digestExpected)) {
    return err(makeSecurityError('E_AUTH_REQUIRED', 'Invalid Studio session bearer token'));
  }
  return ok(undefined);
}

export function validateStudioHeaders(
  headers: { readonly host?: string | undefined; readonly origin?: string | undefined },
  allowedPort = 7420,
): Result<void, NexaError> {
  const allowedHosts = new Set([
    `127.0.0.1:${allowedPort}`,
    `localhost:${allowedPort}`,
    `[::1]:${allowedPort}`,
  ]);

  const rawHost = headers.host?.trim().toLowerCase();
  if (!rawHost || !allowedHosts.has(rawHost)) {
    return err(
      makeSecurityError('E_ORIGIN_REJECTED', 'Rejected non-loopback Host header (DNS rebinding defense)', {
        host: rawHost ?? null,
      }),
    );
  }

  if (headers.origin !== undefined) {
    const rawOrigin = headers.origin.trim().toLowerCase();
    const allowedOrigins = new Set([
      `http://127.0.0.1:${allowedPort}`,
      `http://localhost:${allowedPort}`,
      `http://[::1]:${allowedPort}`,
      'tauri://localhost',
      'http://tauri.localhost',
    ]);
    if (!allowedOrigins.has(rawOrigin)) {
      return err(
        makeSecurityError('E_ORIGIN_REJECTED', 'Rejected cross-origin Studio request', {
          origin: rawOrigin,
        }),
      );
    }
  }

  return ok(undefined);
}
