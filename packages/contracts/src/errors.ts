import { z } from 'zod';

export const ErrorCode = z.enum([
  'E_VALIDATION',
  'E_NOT_FOUND',
  'E_ILLEGAL_TRANSITION',
  'E_VERSION_CONFLICT',
  'E_LEASE_CONFLICT',
  'E_LEASE_EXPIRED',
  'E_DAG_CYCLE',
  'E_DAG_INVALID',
  'E_SCOPE_VIOLATION',
  'E_PATH_ESCAPE',
  'E_PERMISSION_DENIED',
  'E_APPROVAL_REQUIRED',
  'E_CHECKSUM_MISMATCH',
  'E_BUDGET_EXCEEDED',
  'E_TIMEOUT',
  'E_CANCELLED',
  'E_QUOTA_EXHAUSTED',
  'E_ADAPTER_UNSUPPORTED',
  'E_ADAPTER_UNAVAILABLE',
  'E_ADAPTER_PROTOCOL',
  'E_PROCESS_CRASHED',
  'E_MERGE_CONFLICT',
  'E_WORKSPACE_DIRTY',
  'E_SECRET_DETECTED',
  'E_AUTH_REQUIRED',
  'E_ORIGIN_REJECTED',
  'E_DEADLOCK',
  'E_HASH_CHAIN_BROKEN',
  'E_INTERNAL',
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

export const DEFAULT_RETRIABLE_BY_CODE: Readonly<Record<ErrorCode, boolean>> = {
  E_VALIDATION: false,
  E_NOT_FOUND: false,
  E_ILLEGAL_TRANSITION: false,
  E_VERSION_CONFLICT: true,
  E_LEASE_CONFLICT: true,
  E_LEASE_EXPIRED: true,
  E_DAG_CYCLE: false,
  E_DAG_INVALID: false,
  E_SCOPE_VIOLATION: false,
  E_PATH_ESCAPE: false,
  E_PERMISSION_DENIED: false,
  E_APPROVAL_REQUIRED: false,
  E_CHECKSUM_MISMATCH: false,
  E_BUDGET_EXCEEDED: false,
  E_TIMEOUT: true,
  E_CANCELLED: false,
  E_QUOTA_EXHAUSTED: true,
  E_ADAPTER_UNSUPPORTED: false,
  E_ADAPTER_UNAVAILABLE: true,
  E_ADAPTER_PROTOCOL: true,
  E_PROCESS_CRASHED: true,
  E_MERGE_CONFLICT: false,
  E_WORKSPACE_DIRTY: false,
  E_SECRET_DETECTED: false,
  E_AUTH_REQUIRED: false,
  E_ORIGIN_REJECTED: false,
  E_DEADLOCK: false,
  E_HASH_CHAIN_BROKEN: false,
  E_INTERNAL: false,
} as const;

export function isDefaultRetriable(code: ErrorCode): boolean {
  return DEFAULT_RETRIABLE_BY_CODE[code];
}

export interface NexaErrorShape {
  code: ErrorCode;
  message: string;
  retriable: boolean;
  details: Record<string, unknown>;
  cause?: NexaErrorShape;
}

export const NexaError: z.ZodType<NexaErrorShape> = z.lazy(() =>
  z
    .object({
      code: ErrorCode,
      message: z.string().min(1).max(2000),
      retriable: z.boolean(),
      details: z.record(z.unknown()).default({}),
      cause: NexaError.optional(),
    })
    .strict(),
) as unknown as z.ZodType<NexaErrorShape>;
export type NexaError = NexaErrorShape;

export function createNexaError(
  code: ErrorCode,
  message: string,
  opts?: {
    retriable?: boolean;
    details?: Record<string, unknown>;
    cause?: NexaErrorShape;
  },
): NexaError {
  const base: NexaError = {
    code,
    message: message.slice(0, 2000),
    retriable: opts?.retriable ?? DEFAULT_RETRIABLE_BY_CODE[code],
    details: opts?.details ? { ...opts.details } : {},
  };
  if (opts?.cause) {
    base.cause = opts.cause;
  }
  return base;
}

/**
 * Throwable Error subclass carrying a full typed `NexaError` payload.
 * Useful at synchronous boundaries and helper assertions while serializing cleanly via `.toNexaError()`.
 */
export class NexaForgeError extends Error implements NexaErrorShape {
  public readonly code: ErrorCode;
  public readonly retriable: boolean;
  public readonly details: Record<string, unknown>;
  public override readonly cause?: NexaErrorShape;

  public constructor(
    code: ErrorCode,
    message: string,
    opts?: {
      retriable?: boolean;
      details?: Record<string, unknown>;
      cause?: NexaErrorShape;
    },
  ) {
    super(message);
    this.name = 'NexaForgeError';
    this.code = code;
    this.retriable = opts?.retriable ?? DEFAULT_RETRIABLE_BY_CODE[code];
    this.details = opts?.details ? { ...opts.details } : {};
    if (opts?.cause) {
      this.cause = opts.cause;
    }
  }

  public toNexaError(): NexaError {
    return createNexaError(this.code, this.message, {
      retriable: this.retriable,
      details: this.details,
      cause: this.cause,
    });
  }

  public toJSON(): NexaError {
    return this.toNexaError();
  }
}

export function isNexaError(value: unknown): value is NexaErrorShape {
  if (value instanceof NexaForgeError) return true;
  return NexaError.safeParse(value).success;
}

export type Result<T, E = NexaError> = { ok: true; value: T } | { ok: false; error: E };

export function ok<T>(value: T): Result<T, never> {
  return { ok: true, value };
}

export function err<E = NexaError>(error: E): Result<never, E> {
  return { ok: false, error };
}
