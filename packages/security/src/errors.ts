import {
  createNexaError,
  err,
  ok,
  type ErrorCode,
  type NexaError,
  type Result,
} from '@nexaforge/contracts';

export function makeSecurityError(
  code: ErrorCode,
  message: string,
  details: Record<string, unknown> = {},
  retriable?: boolean,
): NexaError {
  return createNexaError(code, message, {
    details,
    ...(retriable !== undefined ? { retriable } : {}),
  });
}

export { err, ok, type ErrorCode, type NexaError, type Result };
