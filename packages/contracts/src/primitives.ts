import crypto from 'node:crypto';
import { z } from 'zod';

const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ULID_BODY_PATTERN = '[0-9A-HJKMNP-TV-Z]{26}';
const ULID_REGEX = /^[0-9A-HJKMNP-TV-Z]{26}$/;

let lastUlidTimeMs = 0;
let lastRandomBytes = new Uint8Array(10);

function encodeTime48(timeMs: number): string {
  let rem = Math.floor(timeMs);
  const chars = new Array<string>(10);
  for (let i = 9; i >= 0; i -= 1) {
    const mod = rem % 32;
    chars[i] = CROCKFORD_ALPHABET[mod] ?? '0';
    rem = (rem - mod) / 32;
  }
  return chars.join('');
}

function encodeRandom80(bytes: Uint8Array): string {
  // 10 bytes = 80 bits = 16 Crockford base32 chars (5 bits each)
  const chars = new Array<string>(16);
  let buffer = 0;
  let bitsInBuffer = 0;
  let charIdx = 0;
  for (let i = 0; i < 10; i += 1) {
    buffer = (buffer << 8) | (bytes[i] ?? 0);
    bitsInBuffer += 8;
    while (bitsInBuffer >= 5) {
      bitsInBuffer -= 5;
      const index = (buffer >>> bitsInBuffer) & 0x1f;
      chars[charIdx] = CROCKFORD_ALPHABET[index] ?? '0';
      charIdx += 1;
    }
  }
  return chars.join('');
}

function incrementBytes80(bytes: Uint8Array): void {
  for (let i = 9; i >= 0; i -= 1) {
    const current = bytes[i] ?? 0;
    if (current < 255) {
      bytes[i] = current + 1;
      return;
    }
    bytes[i] = 0;
  }
}

/**
 * Generates a monotonic 26-char Crockford Base32 ULID using CSPRNG randomness.
 */
export function newUlid(nowMs: number = Date.now()): string {
  const clampedMs = Math.max(0, Math.floor(nowMs));
  if (clampedMs === lastUlidTimeMs) {
    incrementBytes80(lastRandomBytes);
  } else {
    lastUlidTimeMs = clampedMs;
    lastRandomBytes = new Uint8Array(10);
    crypto.getRandomValues(lastRandomBytes);
  }
  return `${encodeTime48(clampedMs)}${encodeRandom80(lastRandomBytes)}`;
}

export type IdPrefix =
  | 'proj'
  | 'wfr'
  | 'task'
  | 'att'
  | 'lease'
  | 'evt'
  | 'agent'
  | 'wrk'
  | 'sess'
  | 'art'
  | 'ver'
  | 'mem'
  | 'hof'
  | 'wt'
  | 'ckpt'
  | 'appr'
  | 'bud';

export type PrefixedIdString<P extends string> = `${P}_${string}`;

export function newId<P extends IdPrefix>(prefix: P, nowMs?: number): PrefixedIdString<P> {
  return `${prefix}_${newUlid(nowMs)}`;
}

export function isValidUlid(value: string): boolean {
  return ULID_REGEX.test(value);
}

export function isValidPrefixedId<P extends string>(
  prefix: P,
  value: string,
): value is PrefixedIdString<P> {
  if (!value.startsWith(`${prefix}_`)) return false;
  return ULID_REGEX.test(value.slice(prefix.length + 1));
}

export function prefixedId<P extends string>(prefix: P): z.ZodType<PrefixedIdString<P>> {
  const pattern = new RegExp(`^${prefix}_${ULID_BODY_PATTERN}$`);
  return z
    .string()
    .regex(pattern, `Expected ${prefix}_<26-char ULID>`) as unknown as z.ZodType<PrefixedIdString<P>>;
}

export const ProjectId = prefixedId('proj');
export type ProjectId = z.infer<typeof ProjectId>;

export const WorkflowRunId = prefixedId('wfr');
export type WorkflowRunId = z.infer<typeof WorkflowRunId>;

export const TaskId = prefixedId('task');
export type TaskId = z.infer<typeof TaskId>;

export const AttemptId = prefixedId('att');
export type AttemptId = z.infer<typeof AttemptId>;

export const LeaseId = prefixedId('lease');
export type LeaseId = z.infer<typeof LeaseId>;

export const EventId = prefixedId('evt');
export type EventId = z.infer<typeof EventId>;

export const AgentId = prefixedId('agent');
export type AgentId = z.infer<typeof AgentId>;

export const WorkerId = prefixedId('wrk');
export type WorkerId = z.infer<typeof WorkerId>;

export const SessionId = prefixedId('sess');
export type SessionId = z.infer<typeof SessionId>;

export const ArtifactId = prefixedId('art');
export type ArtifactId = z.infer<typeof ArtifactId>;

export const VerificationId = prefixedId('ver');
export type VerificationId = z.infer<typeof VerificationId>;

export const MemoryId = prefixedId('mem');
export type MemoryId = z.infer<typeof MemoryId>;

export const HandoffId = prefixedId('hof');
export type HandoffId = z.infer<typeof HandoffId>;

export const WorktreeId = prefixedId('wt');
export type WorktreeId = z.infer<typeof WorktreeId>;

export const CheckpointId = prefixedId('ckpt');
export type CheckpointId = z.infer<typeof CheckpointId>;

export const ApprovalId = prefixedId('appr');
export type ApprovalId = z.infer<typeof ApprovalId>;

export const BudgetId = prefixedId('bud');
export type BudgetId = z.infer<typeof BudgetId>;

export const SkillId = z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}(@\d+\.\d+\.\d+)?$/);
export type SkillId = z.infer<typeof SkillId>;

export const WorkflowTemplateId = z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/);
export type WorkflowTemplateId = z.infer<typeof WorkflowTemplateId>;

export const IsoTimestamp = z.string().datetime({ offset: true }).or(
  z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/, 'Expected UTC ISO-8601 timestamp'),
);
export type IsoTimestamp = string;

export function nowIso(epochMs: number = Date.now()): string {
  return new Date(epochMs).toISOString();
}

export const Sha256Hex = z.string().regex(/^[a-f0-9]{64}$/, 'Expected lowercase 64-hex SHA-256');
export type Sha256Hex = z.infer<typeof Sha256Hex>;

export const GitCommitSha = z.string().regex(/^[a-f0-9]{40}$/, 'Expected 40-hex Git SHA-1');
export type GitCommitSha = z.infer<typeof GitCommitSha>;

export const SemVer = z.string().regex(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/);
export type SemVer = z.infer<typeof SemVer>;

const WINDOWS_RESERVED_DEVICE_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9]|conin\$|conout\$)(\..*)?$/i;

/**
 * Repo-relative POSIX path validator (syntactic boundary check; runtime realpath/junction
 * confinement is enforced by `@nexaforge/security#resolveInside`).
 */
export const RepoRelativePath = z
  .string()
  .min(1)
  .max(1024)
  .refine((p) => !p.includes('\0'), 'Path must not contain NUL byte')
  .refine((p) => !/^([a-zA-Z]:|[\\/]{1,2})/.test(p), 'Path must not be absolute, drive-prefixed, or UNC')
  .refine((p) => !p.split(/[\\/]/).includes('..'), 'Path must not contain parent traversal (..)')
  .refine(
    (p) => p.split(/[\\/]/).every((seg) => !WINDOWS_RESERVED_DEVICE_RE.test(seg)),
    'Path must not contain Windows reserved device names',
  )
  .transform((p) => p.replace(/\\/g, '/'));
export type RepoRelativePath = z.infer<typeof RepoRelativePath>;

export const RepoGlob = z
  .string()
  .min(1)
  .max(512)
  .refine((p) => !p.includes('\0'), 'Glob must not contain NUL byte')
  .refine((p) => !/^([a-zA-Z]:|[\\/]{1,2})/.test(p), 'Glob must be repo-relative')
  .refine((p) => !p.split(/[\\/]/).includes('..'), 'Glob must not contain parent traversal (..)')
  .transform((p) => p.replace(/\\/g, '/'));
export type RepoGlob = z.infer<typeof RepoGlob>;

export const SystemComponent = z.enum([
  'scheduler',
  'verifier',
  'router',
  'recovery',
  'budget',
  'workspace',
  'security',
  'cli',
  'studio',
]);
export type SystemComponent = z.infer<typeof SystemComponent>;

export const Actor = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('SYSTEM'), component: SystemComponent }).strict(),
  z.object({ kind: z.literal('WORKER'), workerId: WorkerId }).strict(),
  z.object({ kind: z.literal('AGENT'), agentId: AgentId, sessionId: SessionId.optional() }).strict(),
  z
    .object({
      kind: z.literal('HUMAN'),
      userLabel: z.string().min(1).max(128),
      channel: z.enum(['cli', 'studio', 'desktop']),
    })
    .strict(),
]);
export type Actor = z.infer<typeof Actor>;

export const Provenance = z.enum(['MEASURED', 'ESTIMATED', 'USER_CONFIGURED', 'UNKNOWN']);
export type Provenance = z.infer<typeof Provenance>;

/**
 * Deterministic RFC 8785-inspired canonical JSON serializer (sorted object keys, no extra whitespace).
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError(`Cannot canonicalize non-finite number: ${String(value)}`);
    }
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items = value.map((el) => canonicalJson(el === undefined ? null : el));
    return `[${items.join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort();
    const pairs = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`);
    return `{${pairs.join(',')}}`;
  }
  throw new TypeError(`Unsupported value type in canonicalJson: ${typeof value}`);
}

export function sha256Hex(input: string | Uint8Array): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function computeIdempotencyKey(taskId: string, attempt: number, inputHash: string): string {
  return sha256Hex(`${taskId}|${String(attempt)}|${inputHash}`);
}
