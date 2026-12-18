/**
 * Server-side error mapping for the Workdeck API contract
 * (docs/API-CONTRACTS.md § Error mapping).
 *
 * `AppError` carries a contract `code`, the HTTP status the contract assigns
 * to it and an optional `field`/`details`. The global Fastify error handler
 * turns every failure into the camelCase `ErrorBody` shape with a random
 * `requestId`. Messages must stay safe: never command stderr, secrets,
 * stack traces or internal paths beyond what the contract exposes.
 */
import { randomUUID } from 'node:crypto';
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { ERROR_CODES, httpStatusFor, type ErrorBody, type ErrorCode } from '@workdeck/shared';

export interface AppErrorOptions {
  /** Body field the error refers to (e.g. `rootPath`). */
  field?: string | undefined;
  /** Structured, safe extra context (never secrets or stderr). */
  details?: unknown;
  /**
   * Override the contract status for this code. Defaults to
   * `httpStatusFor(code)`; only used where the gate contract pins an
   * explicit non-default status (G1 terminal create rejections use
   * `VALIDATION_ERROR` at 422 to mark an honest capability absence).
   */
  status?: number;
}

/** A contract-shaped API error thrown by route handlers and hooks. */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly field: string | undefined;
  readonly details: unknown | undefined;

  constructor(code: ErrorCode, message: string, options: AppErrorOptions = {}) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = options.status ?? httpStatusFor(code);
    this.field = options.field;
    this.details = options.details;
  }
}

/** Whether a client should retry after receiving this status. */
function retryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function toErrorBody(error: AppError, requestId: string): ErrorBody {
  const body: ErrorBody = {
    error: {
      code: error.code,
      message: error.message,
      retryable: retryableStatus(error.status),
      requestId,
    },
  };
  if (error.field !== undefined) body.error.field = error.field;
  if (error.details !== undefined) body.error.details = error.details;
  return body;
}

/** Safe re-mapping of framework errors onto contract codes. */
function appErrorForFrameworkError(error: FastifyError): AppError {
  switch (error.code) {
    case 'FST_CSRF_MISSING_SECRET':
    case 'FST_CSRF_INVALID_TOKEN':
      return new AppError(ERROR_CODES.FORBIDDEN, 'CSRF token missing or invalid.');
    case 'FST_ERR_CTP_INVALID_JSON':
    case 'FST_ERR_CTP_EMPTY_JSON_BODY':
      return new AppError(ERROR_CODES.VALIDATION_ERROR, 'Request body must be valid JSON.');
    case 'FST_ERR_CTP_INVALID_MEDIA_TYPE':
      return new AppError(ERROR_CODES.VALIDATION_ERROR, 'Unsupported request media type.');
    default:
      if (error.validation !== undefined) {
        return new AppError(ERROR_CODES.VALIDATION_ERROR, 'Request validation failed.', {
          details: error.validation,
        });
      }
      return new AppError(
        ERROR_CODES.INTERNAL_ERROR,
        'Internal server error.',
      );
  }
}

/**
 * Global Fastify error handler: every failure leaves the service as a
 * contract `ErrorBody` with a random `requestId`. Unexpected errors are
 * logged with full detail server-side but answered with a generic message —
 * no stderr, secrets or stack traces leak to the client.
 */
export const globalErrorHandler = (
  error: FastifyError,
  request: FastifyRequest,
  reply: FastifyReply,
): void => {
  const requestId = randomUUID();
  const appError =
    error instanceof AppError
      ? error
      : appErrorForFrameworkError(error as FastifyError);

  if (appError.code === ERROR_CODES.INTERNAL_ERROR) {
    request.log.error({ err: error, requestId }, 'unhandled request error');
  } else {
    request.log.debug({ err: error, requestId }, 'request error');
  }

  reply.code(appError.status).send(toErrorBody(appError, requestId));
};
