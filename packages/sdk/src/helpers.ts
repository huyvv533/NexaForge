/**
 * Apache-2.0 — NexaForge Unified Adapter SDK (@nexaforge/sdk)
 * Base lifecycle helpers, capability builders, artifact hashing, and error mappers.
 */
import path from 'node:path';
import {
  ArtifactRef,
  CapabilityName,
  CapabilityReport,
  createNexaError,
  err,
  NexaForgeError,
  newId,
  nowIso,
  ok,
  OutputChunk,
  sha256Hex,
  Unsupported as contractUnsupported,
  UsageRecord,
  type AdapterId,
  type ArtifactKind,
  type CapabilityStatus,
  type NexaError,
  type Result,
  type TrustLabel,
} from '@nexaforge/contracts';
import {
  redactString,
  resolveInside,
  safeReadFileInside,
  safeWriteFileInside,
  stripControlSequences,
} from '@nexaforge/security';

export const ALL_CAPABILITY_NAMES: readonly CapabilityName[] = CapabilityName.options;

/**
 * Throws a typed `NexaForgeError` with `code === 'E_ADAPTER_UNSUPPORTED'` (`retriable: false`).
 * Satisfies Wave 1 contract for `unsupportedCapability(feature)`.
 */
export function unsupportedCapability(feature: CapabilityName | string, adapterId?: string): never {
  throw new NexaForgeError(
    'E_ADAPTER_UNSUPPORTED',
    adapterId
      ? `Adapter '${adapterId}' does not support capability '${feature}'`
      : `Capability '${feature}' is UNSUPPORTED`,
    {
      retriable: false,
      details: adapterId ? { capability: feature, adapterId } : { capability: feature },
    },
  );
}

/**
 * Result-returning variant (`{ ok: false, error: { code: 'E_ADAPTER_UNSUPPORTED', ... } }`).
 */
export function Unsupported(
  capability: CapabilityName,
  adapterId?: string,
): Result<never, NexaError> {
  if (!adapterId) {
    return contractUnsupported(capability);
  }
  return err(
    createNexaError(
      'E_ADAPTER_UNSUPPORTED',
      `Adapter '${adapterId}' does not support capability '${capability}'`,
      {
        retriable: false,
        details: { capability, adapterId },
      },
    ),
  );
}

export interface BuildCapabilityReportParams {
  readonly adapterId: AdapterId;
  readonly adapterVersion: string;
  readonly toolVersion: string | null;
  readonly networkEgress: 'NONE' | 'PROVIDER_API' | 'UNKNOWN';
  readonly capabilities: Partial<
    Readonly<Record<CapabilityName, { readonly status: CapabilityStatus; readonly note: string }>>
  >;
  readonly defaultStatus?: CapabilityStatus;
  readonly defaultNote?: string;
  readonly checkedAt?: string;
}

export function buildCapabilityReport(params: BuildCapabilityReportParams): CapabilityReport {
  const defaultStatus = params.defaultStatus ?? 'UNSUPPORTED';
  const defaultNote = params.defaultNote ?? 'Not supported by this adapter.';
  const capabilitiesRecord = {} as Record<
    CapabilityName,
    { status: CapabilityStatus; note: string }
  >;

  for (const cap of ALL_CAPABILITY_NAMES) {
    const entry = params.capabilities[cap];
    capabilitiesRecord[cap] = entry
      ? { status: entry.status, note: entry.note.slice(0, 300) }
      : { status: defaultStatus, note: defaultNote.slice(0, 300) };
  }

  return CapabilityReport.parse({
    adapterId: params.adapterId,
    adapterVersion: params.adapterVersion,
    toolVersion: params.toolVersion,
    capabilities: capabilitiesRecord,
    networkEgress: params.networkEgress,
    checkedAt: params.checkedAt ?? nowIso(),
  });
}

export function sanitizeAdapterOutput(rawData: string): string {
  return redactString(stripControlSequences(rawData));
}

export function createOutputChunk(
  seq: number,
  stream: 'stdout' | 'stderr' | 'event',
  rawData: string,
  at: string = nowIso(),
): OutputChunk {
  return OutputChunk.parse({
    seq,
    stream,
    at,
    data: sanitizeAdapterOutput(rawData),
    trust: 'UNTRUSTED_AGENT_OUTPUT',
  });
}

export interface CollectFileArtifactParams {
  readonly workspaceRoot: string;
  readonly candidatePath: string;
  readonly kind: ArtifactKind;
  readonly trust?: TrustLabel;
  readonly maxBytes?: number;
}

export function collectFileArtifact(
  params: CollectFileArtifactParams,
): Result<ArtifactRef, NexaError> {
  const resolved = resolveInside(params.workspaceRoot, params.candidatePath, {
    mustExist: true,
    allowRoot: false,
    allowContainedSymlinkRead: false,
  });
  if (!resolved.ok) {
    return resolved;
  }
  const bytesRes = safeReadFileInside(
    params.workspaceRoot,
    params.candidatePath,
    params.maxBytes !== undefined ? { maxBytes: params.maxBytes } : {},
  );
  if (!bytesRes.ok) {
    return bytesRes;
  }
  const buf = bytesRes.value;
  return ok(
    ArtifactRef.parse({
      id: newId('art'),
      kind: params.kind,
      path: resolved.value,
      sha256: sha256Hex(buf),
      bytes: buf.byteLength,
      trust: params.trust ?? 'UNTRUSTED_AGENT_OUTPUT',
    }),
  );
}

export interface WriteTextArtifactParams {
  readonly artifactRootDir: string;
  readonly relativeFileName: string;
  readonly content: string;
  readonly kind: ArtifactKind;
  readonly trust?: TrustLabel;
  readonly sanitize?: boolean;
}

export function writeTextArtifact(params: WriteTextArtifactParams): Result<ArtifactRef, NexaError> {
  const payload = params.sanitize !== false ? sanitizeAdapterOutput(params.content) : params.content;
  const relClean = path.posix.normalize(params.relativeFileName.replace(/\\/g, '/'));
  const written = safeWriteFileInside(params.artifactRootDir, relClean, payload, {
    overwrite: true,
  });
  if (!written.ok) {
    return written;
  }
  const bytes = Buffer.from(payload, 'utf8');
  return ok(
    ArtifactRef.parse({
      id: newId('art'),
      kind: params.kind,
      path: written.value,
      sha256: sha256Hex(bytes),
      bytes: bytes.byteLength,
      trust: params.trust ?? 'UNTRUSTED_AGENT_OUTPUT',
    }),
  );
}

export function estimateUsageFromText(params: {
  readonly inputText: string;
  readonly outputText: string;
  readonly wallMs: number;
  readonly costUsd?: number | null;
}): UsageRecord {
  const inputTokens = Math.max(0, Math.ceil(params.inputText.length / 4));
  const outputTokens = Math.max(0, Math.ceil(params.outputText.length / 4));
  return UsageRecord.parse({
    inputTokens,
    outputTokens,
    costUsd: params.costUsd ?? null,
    wallMs: Math.max(0, Math.floor(params.wallMs)),
    provenance: 'ESTIMATED',
    source: 'ESTIMATED_FROM_CHARS',
  });
}

export function unknownUsage(wallMs: number): UsageRecord {
  return UsageRecord.parse({
    inputTokens: null,
    outputTokens: null,
    costUsd: null,
    wallMs: Math.max(0, Math.floor(wallMs)),
    provenance: 'UNKNOWN',
    source: 'NONE',
  });
}

export type MappedAttemptOutcome =
  | 'EXITED'
  | 'CRASHED'
  | 'TIMED_OUT'
  | 'CANCELLED'
  | 'LEASE_LOST';

export function mapExitToAttemptOutcome(params: {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut?: boolean;
  readonly cancelled?: boolean;
  readonly leaseLost?: boolean;
}): MappedAttemptOutcome {
  if (params.leaseLost === true) return 'LEASE_LOST';
  if (params.cancelled === true) return 'CANCELLED';
  if (params.timedOut === true) return 'TIMED_OUT';
  if (params.exitCode === 0 && (params.signal === null || params.signal === '')) {
    return 'EXITED';
  }
  return 'CRASHED';
}

export function mapAdapterProcessError(
  cause: unknown,
  adapterId: AdapterId,
  binaryName?: string,
): NexaError {
  if (cause instanceof NexaForgeError) {
    return cause.toNexaError();
  }
  const maybeErr = cause as { readonly code?: unknown; readonly message?: unknown } | null;
  const sysCode = typeof maybeErr?.code === 'string' ? maybeErr.code : '';
  const msg =
    typeof maybeErr?.message === 'string'
      ? sanitizeAdapterOutput(maybeErr.message)
      : 'Adapter process execution failed';

  if (sysCode === 'ENOENT') {
    return createNexaError(
      'E_ADAPTER_UNAVAILABLE',
      binaryName
        ? `Executable '${binaryName}' for adapter '${adapterId}' was not found on PATH`
        : `Executable for adapter '${adapterId}' was not found`,
      {
        retriable: true,
        details: binaryName ? { adapterId, binaryName, sysCode } : { adapterId, sysCode },
      },
    );
  }
  if (sysCode === 'EACCES' || sysCode === 'EPERM') {
    return createNexaError(
      'E_PERMISSION_DENIED',
      `Permission denied invoking adapter '${adapterId}': ${msg}`,
      {
        retriable: false,
        details: { adapterId, sysCode },
      },
    );
  }
  return createNexaError('E_ADAPTER_PROTOCOL', msg, {
    retriable: true,
    details: { adapterId },
  });
}
