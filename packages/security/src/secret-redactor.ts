import crypto from 'node:crypto';
import { Transform, type TransformCallback } from 'node:stream';
import type { NexaError, Result } from '@nexaforge/contracts';
import { err, makeSecurityError, ok } from './errors.js';

export type SecretConfidence = 'HIGH' | 'MEDIUM';

export interface SecretFindingInfo {
  readonly ruleId: string;
  readonly type: string;
  readonly confidence: SecretConfidence;
  readonly fingerprint: string;
  readonly line: number;
  readonly isPlaceholder: boolean;
}

export interface RedactionResult {
  readonly text: string;
  readonly redactionCount: number;
  readonly findings: readonly SecretFindingInfo[];
}

export interface ScanSecretsOptions {
  readonly includePlaceholders?: boolean;
  readonly includeMediumConfidence?: boolean;
  readonly registry?: KnownSecretRegistry;
}

export interface RedactSecretsOptions {
  readonly includeMediumConfidence?: boolean;
  readonly registry?: KnownSecretRegistry;
}

const SESSION_SALT = crypto.randomBytes(32);

export function computeSecretFingerprint(secretValue: string, salt: Buffer = SESSION_SALT): string {
  return crypto.createHmac('sha256', salt).update(secretValue, 'utf8').digest('hex').slice(0, 8);
}

export class KnownSecretRegistry {
  private readonly secrets = new Map<string, string>();

  public register(secretValue: string, typeLabel = 'known'): void {
    const trimmed = secretValue.trim();
    if (trimmed.length < 8) {
      return;
    }
    this.secrets.set(trimmed, typeLabel);
  }

  public clear(): void {
    this.secrets.clear();
  }

  public entries(): readonly [string, string][] {
    // Sort longest first so longer secrets redact before shorter substrings
    return [...this.secrets.entries()].sort((a, b) => b[0].length - a[0].length);
  }
}

const defaultKnownRegistry = new KnownSecretRegistry();

export function registerKnownSecret(secretValue: string, typeLabel = 'known'): void {
  defaultKnownRegistry.register(secretValue, typeLabel);
}

export function clearKnownSecrets(): void {
  defaultKnownRegistry.clear();
}

export function getDefaultSecretRegistry(): KnownSecretRegistry {
  return defaultKnownRegistry;
}

interface SecretRuleDef {
  readonly ruleId: string;
  readonly type: string;
  readonly confidence: SecretConfidence;
  readonly pattern: RegExp;
  /** Which capture group holds the sensitive secret value (0 = full match). */
  readonly secretGroup: number;
}

// All 17 secret detector rules from SECURITY_CONTROLS_SPEC.md SC-SECRET-02
const SECRET_RULES: readonly SecretRuleDef[] = [
  {
    ruleId: 'SC-SEC-01',
    type: 'pem_private_key',
    confidence: 'HIGH',
    pattern:
      /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----[\s\S]{16,16384}?-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/g,
    secretGroup: 0,
  },
  {
    ruleId: 'SC-SEC-02',
    type: 'aws_access_key_id',
    confidence: 'HIGH',
    pattern: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g,
    secretGroup: 0,
  },
  {
    ruleId: 'SC-SEC-03',
    type: 'aws_secret',
    confidence: 'HIGH',
    pattern: /(?:aws[A-Za-z0-9_.-]{0,20}?(?:secret|sk)[A-Za-z0-9_.-]{0,20}?\s*[:=]\s*['"]?)([A-Za-z0-9/+=]{40})\b/gi,
    secretGroup: 1,
  },
  {
    ruleId: 'SC-SEC-04',
    type: 'github_token',
    confidence: 'HIGH',
    pattern: /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})\b/g,
    secretGroup: 0,
  },
  {
    ruleId: 'SC-SEC-05',
    type: 'openai_key',
    confidence: 'HIGH',
    pattern: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,200}\b/g,
    secretGroup: 0,
  },
  {
    ruleId: 'SC-SEC-06',
    type: 'anthropic_key',
    confidence: 'HIGH',
    pattern: /\bsk-ant-(?:api|admin)\d{2}-[A-Za-z0-9_-]{20,200}\b/g,
    secretGroup: 0,
  },
  {
    ruleId: 'SC-SEC-07',
    type: 'google_api_key',
    confidence: 'HIGH',
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    secretGroup: 0,
  },
  {
    ruleId: 'SC-SEC-08',
    type: 'google_oauth',
    confidence: 'HIGH',
    pattern: /\b(?:ya29\.[0-9A-Za-z_-]{20,512}|1\/\/[0-9A-Za-z_-]{30,512})\b/g,
    secretGroup: 0,
  },
  {
    ruleId: 'SC-SEC-09',
    type: 'slack_token',
    confidence: 'HIGH',
    pattern: /\bxox[abposr]-[0-9A-Za-z-]{10,250}\b/g,
    secretGroup: 0,
  },
  {
    ruleId: 'SC-SEC-10',
    type: 'stripe_key',
    confidence: 'HIGH',
    pattern: /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,120}\b/g,
    secretGroup: 0,
  },
  {
    ruleId: 'SC-SEC-11',
    type: 'npm_token',
    confidence: 'HIGH',
    pattern: /\bnpm_[A-Za-z0-9]{36}\b/g,
    secretGroup: 0,
  },
  {
    ruleId: 'SC-SEC-12',
    type: 'jwt',
    confidence: 'HIGH',
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    secretGroup: 0,
  },
  {
    ruleId: 'SC-SEC-13',
    type: 'bearer_header',
    confidence: 'HIGH',
    pattern: /(\bauthorization\s*[:=]\s*(?:bearer|basic|token)\s+)([A-Za-z0-9._~+/=-]{12,512})/gi,
    secretGroup: 2,
  },
  {
    ruleId: 'SC-SEC-14',
    type: 'url_credentials',
    confidence: 'HIGH',
    pattern: /(\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]{1,64}:)([^/\s@'"]{3,128})(?=@)/gi,
    secretGroup: 2,
  },
  {
    ruleId: 'SC-SEC-15',
    type: 'dotenv_assignment',
    confidence: 'HIGH',
    pattern:
      /(^[ \t]*(?:export[ \t]+)?[A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|PWD|API_?KEY|PRIVATE_?KEY|CREDENTIAL|ACCESS_?KEY|AUTH_?TOKEN)[A-Z0-9_]*[ \t]*=[ \t]*['"]?)([^'"\s#\r\n]{6,512})/gm,
    secretGroup: 2,
  },
  {
    ruleId: 'SC-SEC-16',
    type: 'connection_string',
    confidence: 'HIGH',
    pattern:
      /((?:Server|Host|Data Source)\s*=[^;\r\n]{1,200}?;\s*(?:[^;\r\n]*?;\s*)*(?:Password|Pwd)\s*=\s*)([^;'"\s\r\n]{4,128})/gi,
    secretGroup: 2,
  },
];

const HIGH_ENTROPY_KEYWORD_RE =
  /(\b[A-Za-z0-9_-]{0,24}?(?:api[_-]?key|secret|token|password|credential|client[_-]?secret)[A-Za-z0-9_-]{0,16}?\s*[:=]\s*['"]?)([A-Za-z0-9+/=_-]{32,256})\b/gi;

export function shannonEntropy(input: string): number {
  if (input.length === 0) {
    return 0;
  }
  const counts = new Map<string, number>();
  for (const ch of input) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  const len = input.length;
  for (const c of counts.values()) {
    const p = c / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function isKnownPlaceholder(secretValue: string): boolean {
  const lower = secretValue.toLowerCase();
  if (
    secretValue.endsWith('EXAMPLE') ||
    lower.includes('your_key') ||
    lower.includes('your-key') ||
    lower.includes('your_token') ||
    lower === 'changeme' ||
    lower === 'placeholder' ||
    lower === 'example' ||
    lower.startsWith('<your') ||
    /^x{6,}$/i.test(secretValue) ||
    /^\*{6,}$/.test(secretValue) ||
    /^([a-z0-9])\1{7,}$/i.test(secretValue)
  ) {
    return true;
  }
  return false;
}

function lineNumberAtOffset(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
    }
  }
  return line;
}

function formatRedactionMarker(type: string, secretValue: string): string {
  const fp = computeSecretFingerprint(secretValue);
  return `[REDACTED:${type}:${fp}]`;
}

export function redactSecrets(text: string, opts: RedactSecretsOptions = {}): RedactionResult {
  if (text.length === 0) {
    return { text: '', redactionCount: 0, findings: [] };
  }

  const includeMedium = opts.includeMediumConfidence ?? true;
  const registry = opts.registry ?? defaultKnownRegistry;
  const findings: SecretFindingInfo[] = [];
  let working = text;
  let redactionCount = 0;

  // Rule 0: Exact known secrets from registry
  for (const [secretValue, typeLabel] of registry.entries()) {
    let searchFrom = 0;
    let idx = working.indexOf(secretValue, searchFrom);
    while (idx !== -1) {
      const marker = formatRedactionMarker(typeLabel, secretValue);
      findings.push({
        ruleId: 'SC-SEC-00',
        type: typeLabel,
        confidence: 'HIGH',
        fingerprint: computeSecretFingerprint(secretValue),
        line: lineNumberAtOffset(working, idx),
        isPlaceholder: false,
      });
      working = working.slice(0, idx) + marker + working.slice(idx + secretValue.length);
      redactionCount += 1;
      searchFrom = idx + marker.length;
      idx = working.indexOf(secretValue, searchFrom);
    }
  }

  // Rules 1–16: High-precision structured rules
  for (const rule of SECRET_RULES) {
    const regex = new RegExp(rule.pattern.source, rule.pattern.flags);
    working = working.replace(regex, (...args: unknown[]) => {
      const fullMatch = args[0] as string;
      const offset = args[args.length - 2] as number;
      if (fullMatch.includes('[REDACTED:')) {
        return fullMatch;
      }

      const secretValue =
        rule.secretGroup === 0 ? fullMatch : ((args[rule.secretGroup] as string | undefined) ?? fullMatch);
      if (secretValue.includes('[REDACTED:')) {
        return fullMatch;
      }

      const placeholder = isKnownPlaceholder(secretValue);
      const marker = formatRedactionMarker(rule.type, secretValue);
      findings.push({
        ruleId: rule.ruleId,
        type: rule.type,
        confidence: rule.confidence,
        fingerprint: computeSecretFingerprint(secretValue),
        line: lineNumberAtOffset(working, offset),
        isPlaceholder: placeholder,
      });
      redactionCount += 1;

      if (rule.secretGroup === 0) {
        return marker;
      }
      const prefix = args[1] as string;
      return `${prefix}${marker}`;
    });
  }

  // Rule 17: High-entropy value adjacent to secret keyword (MEDIUM confidence)
  if (includeMedium) {
    const entropyRegex = new RegExp(HIGH_ENTROPY_KEYWORD_RE.source, HIGH_ENTROPY_KEYWORD_RE.flags);
    working = working.replace(entropyRegex, (fullMatch: string, prefix: string, candidate: string, offset: number) => {
      if (fullMatch.includes('[REDACTED:')) {
        return fullMatch;
      }
      const isHexOnly = /^[0-9a-fA-F]+$/.test(candidate);
      const threshold = isHexOnly ? 3.0 : 4.0;
      if (shannonEntropy(candidate) < threshold) {
        return fullMatch;
      }
      const placeholder = isKnownPlaceholder(candidate);
      const marker = formatRedactionMarker('high_entropy_secret', candidate);
      findings.push({
        ruleId: 'SC-SEC-17',
        type: 'high_entropy_secret',
        confidence: 'MEDIUM',
        fingerprint: computeSecretFingerprint(candidate),
        line: lineNumberAtOffset(working, offset),
        isPlaceholder: placeholder,
      });
      redactionCount += 1;
      return `${prefix}${marker}`;
    });
  }

  return {
    text: working,
    redactionCount,
    findings,
  };
}

export function redactString(text: string, opts: RedactSecretsOptions = {}): string {
  return redactSecrets(text, opts).text;
}

export function scanForSecrets(text: string, opts: ScanSecretsOptions = {}): readonly SecretFindingInfo[] {
  const includePlaceholders = opts.includePlaceholders ?? false;
  const includeMedium = opts.includeMediumConfidence ?? false;
  const result = redactSecrets(text, {
    includeMediumConfidence: includeMedium,
    registry: opts.registry,
  });
  return result.findings.filter((f) => includePlaceholders || !f.isPlaceholder);
}

const SENSITIVE_OBJECT_KEY_RE =
  /^(?:password|passwd|pwd|secret|api[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|session[_-]?token|authorization|cookie)$/i;

export function redactObject<T>(
  value: T,
  opts: RedactSecretsOptions = {},
): {
  readonly value: T;
  readonly redactionCount: number;
  readonly findings: readonly SecretFindingInfo[];
} {
  const allFindings: SecretFindingInfo[] = [];
  let totalCount = 0;
  const ancestors = new WeakSet<object>();

  const walk = (node: unknown, parentKey?: string): unknown => {
    if (typeof node === 'string') {
      if (parentKey && SENSITIVE_OBJECT_KEY_RE.test(parentKey) && node.length > 0 && !node.startsWith('[REDACTED:')) {
        const fp = computeSecretFingerprint(node);
        totalCount += 1;
        allFindings.push({
          ruleId: 'SC-SEC-KEY',
          type: parentKey.toLowerCase(),
          confidence: 'HIGH',
          fingerprint: fp,
          line: 1,
          isPlaceholder: isKnownPlaceholder(node),
        });
        return `[REDACTED:${parentKey.toLowerCase()}:${fp}]`;
      }
      const r = redactSecrets(node, opts);
      totalCount += r.redactionCount;
      for (const f of r.findings) {
        allFindings.push(f);
      }
      return r.text;
    }

    if (node === null || typeof node !== 'object') {
      return node;
    }

    if (node instanceof Date) {
      return new Date(node.getTime());
    }

    if (ancestors.has(node)) {
      return '[Circular]';
    }
    ancestors.add(node);
    try {
      if (Array.isArray(node)) {
        return node.map((item) => walk(item));
      }

      if (node instanceof Error) {
        const msgRedacted = redactSecrets(node.message, opts);
        totalCount += msgRedacted.redactionCount;
        for (const f of msgRedacted.findings) {
          allFindings.push(f);
        }
        const stackRedacted = node.stack ? redactSecrets(node.stack, opts) : undefined;
        if (stackRedacted) {
          totalCount += stackRedacted.redactionCount;
          for (const f of stackRedacted.findings) {
            allFindings.push(f);
          }
        }
        return {
          name: node.name,
          message: msgRedacted.text,
          ...(stackRedacted ? { stack: stackRedacted.text } : {}),
        };
      }

      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        out[k] = walk(v, k);
      }
      return out;
    } finally {
      ancestors.delete(node);
    }
  };

  const transformed = walk(value) as T;
  return {
    value: transformed,
    redactionCount: totalCount,
    findings: allFindings,
  };
}

export function enforceSecretFreeExport(
  serializedText: string,
  opts: ScanSecretsOptions = {},
): Result<{ readonly secretScanPassed: true }, NexaError> {
  const highFindings = scanForSecrets(serializedText, {
    includePlaceholders: false,
    includeMediumConfidence: false,
    registry: opts.registry,
  });

  if (highFindings.length > 0) {
    return err(
      makeSecurityError(
        'E_SECRET_DETECTED',
        `Export blocked: detected ${highFindings.length} unredacted HIGH-confidence secret(s)`,
        {
          count: highFindings.length,
          findings: highFindings.map((f) => ({
            ruleId: f.ruleId,
            type: f.type,
            fingerprint: f.fingerprint,
            line: f.line,
          })),
        },
        false,
      ),
    );
  }

  return ok({ secretScanPassed: true });
}

export function createRedactingTransform(opts: RedactSecretsOptions = {}): Transform {
  const carryWindowBytes = 512;
  const maxPemHoldBytes = 65_536;
  let buffer = '';

  return new Transform({
    decodeStrings: true,
    transform(chunk: Buffer | string, _encoding: BufferEncoding, callback: TransformCallback) {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');

      // Hold multi-line PEM block until END marker arrives or cap exceeded
      const pemStart = buffer.lastIndexOf('-----BEGIN ');
      if (pemStart !== -1 && !buffer.slice(pemStart).includes('-----END ') && buffer.length - pemStart < maxPemHoldBytes) {
        if (pemStart > 0) {
          const prefix = buffer.slice(0, pemStart);
          buffer = buffer.slice(pemStart);
          callback(null, redactSecrets(prefix, opts).text);
          return;
        }
        callback();
        return;
      }

      if (buffer.length <= carryWindowBytes) {
        callback();
        return;
      }

      // Flush up to a safe newline or whitespace boundary before the carry window
      const targetSplit = buffer.length - carryWindowBytes;
      const newlineIdx = buffer.lastIndexOf('\n', targetSplit);
      const splitIdx = newlineIdx !== -1 ? newlineIdx + 1 : targetSplit;

      const toFlush = buffer.slice(0, splitIdx);
      buffer = buffer.slice(splitIdx);
      callback(null, redactSecrets(toFlush, opts).text);
    },
    flush(callback: TransformCallback) {
      if (buffer.length > 0) {
        const flushed = redactSecrets(buffer, opts).text;
        buffer = '';
        callback(null, flushed);
        return;
      }
      callback();
    },
  });
}

const SAFE_ENV_TEMPLATE_NAMES = new Set(['.env.example', '.env.sample', '.env.template', '.env.defaults']);

export function isSecretExcludedPath(repoRelPosixPath: string): boolean {
  const normalized = repoRelPosixPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const lower = normalized.toLowerCase();
  const base = lower.slice(lower.lastIndexOf('/') + 1);

  if (SAFE_ENV_TEMPLATE_NAMES.has(base)) {
    return false;
  }
  if (base === '.env' || base.startsWith('.env.')) {
    return true;
  }
  if (
    base.endsWith('.pem') ||
    base.endsWith('.key') ||
    base.endsWith('.pfx') ||
    base.endsWith('.p12') ||
    base.endsWith('.kdbx') ||
    base.startsWith('id_rsa') ||
    base.startsWith('id_ed25519') ||
    base.startsWith('id_ecdsa') ||
    base === '.npmrc' ||
    base === '.pypirc' ||
    base === '.netrc' ||
    base === '.git-credentials' ||
    base === 'credentials.json'
  ) {
    return true;
  }
  if (
    lower.startsWith('.aws/') ||
    lower.includes('/.aws/') ||
    lower.startsWith('.ssh/') ||
    lower.includes('/.ssh/') ||
    lower === '.docker/config.json' ||
    lower.endsWith('/.docker/config.json')
  ) {
    return true;
  }
  return false;
}
