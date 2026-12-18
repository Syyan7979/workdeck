/**
 * Application error carrying a contract error code (@workdeck/shared errors).
 *
 * The HTTP status is always derived from the shared code→status mapping so
 * this module never invents its own statuses; messages are produced at call
 * sites and must stay safe (no command stderr, no secrets).
 */
import { httpStatusFor, type ErrorCode } from '@workdeck/shared';
import { randomUUID } from 'node:crypto';

export class AppError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'AppError';
    this.code = code;
  }

  /** Contract-prescribed HTTP status for this error code. */
  get httpStatus(): number {
    return httpStatusFor(this.code);
  }
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}

/** Render a code+message as the contract's `{error:{...}}` body. */
export function appErrorResponseBody(
  code: ErrorCode,
  message: string,
): { error: { code: ErrorCode; message: string; retryable: boolean; requestId: string } } {
  return { error: { code, message, retryable: false, requestId: randomUUID() } };
}
