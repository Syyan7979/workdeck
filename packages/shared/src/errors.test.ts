import { describe, expect, it } from 'vitest';
import { ERROR_CODES, httpStatusFor, type ErrorCode } from './errors.js';

/** The complete contract mapping: every declared code and its HTTP status. */
const EXPECTED_STATUS: Record<ErrorCode, number> = {
  VALIDATION_ERROR: 400,
  INVALID_BRANCH: 400,
  INVALID_PATH: 400,
  AUTH_REQUIRED: 401,
  FORBIDDEN: 403,
  PATH_POLICY: 403,
  HOST_KEY_REJECTED: 403,
  ARTIFACT_PATH_DENIED: 403,
  PROJECT_NOT_FOUND: 404,
  TERMINAL_NOT_FOUND: 404,
  TERMINAL_STOPPED: 409,
  DIRECTORY_NOT_FOUND: 404,
  ARTIFACT_NOT_FOUND: 404,
  OPERATION_NOT_FOUND: 404,
  ACTIVITY_NOT_FOUND: 404,
  PUSH_SUBSCRIPTION_NOT_FOUND: 404,
  WORKTREE_PATH_CONFLICT: 409,
  PLAN_STALE: 409,
  IDEMPOTENCY_CONFLICT: 409,
  TERMINAL_ACTIVE: 409,
  WRITER_CONFLICT: 409,
  VERSION_CONFLICT: 409,
  ARTIFACT_CHANGED: 409,
  PUSH_SUBSCRIPTION_REQUIRED: 409,
  HOST_ACCESS_DISABLED: 409,
  ARTIFACT_TOO_LARGE: 413,
  ARTIFACT_BATCH_LIMIT: 413,
  GIT_UNAVAILABLE: 422,
  NOT_GIT_REPO: 422,
  UNBORN_HEAD: 422,
  RUNTIME_NOT_FOUND: 422,
  TMUX_UNAVAILABLE: 422,
  ARTIFACT_PREVIEW_UNSUPPORTED: 422,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
  SSH_AUTH_FAILED: 502,
  SSH_HOST_KEY_CHANGED: 502,
  HOST_UNREACHABLE: 503,
  TRANSPORT_UNAVAILABLE: 503,
  ARTIFACT_UNAVAILABLE: 503,
  PUSH_NOT_CONFIGURED: 503,
};

describe('error codes and HTTP status mapping', () => {
  it('declares exactly the contract code set, no duplicates', () => {
    const values = Object.values(ERROR_CODES);
    expect(values).toHaveLength(Object.keys(EXPECTED_STATUS).length);
    expect(new Set(values)).toEqual(new Set(Object.keys(EXPECTED_STATUS)));
    expect(new Set(values).size).toBe(values.length);
  });

  it('maps every code to its contract status', () => {
    for (const [code, status] of Object.entries(EXPECTED_STATUS) as [ErrorCode, number][]) {
      expect(httpStatusFor(code)).toBe(status);
    }
  });

  it('covers representative statuses explicitly', () => {
    expect(httpStatusFor('VALIDATION_ERROR')).toBe(400);
    expect(httpStatusFor('AUTH_REQUIRED')).toBe(401);
    expect(httpStatusFor('ARTIFACT_PATH_DENIED')).toBe(403);
    expect(httpStatusFor('ARTIFACT_NOT_FOUND')).toBe(404);
    expect(httpStatusFor('ARTIFACT_CHANGED')).toBe(409);
    expect(httpStatusFor('TERMINAL_STOPPED')).toBe(409);
    expect(httpStatusFor('PUSH_SUBSCRIPTION_REQUIRED')).toBe(409);
    expect(httpStatusFor('HOST_ACCESS_DISABLED')).toBe(409);
    expect(httpStatusFor('PUSH_SUBSCRIPTION_NOT_FOUND')).toBe(404);
    expect(httpStatusFor('ARTIFACT_BATCH_LIMIT')).toBe(413);
    expect(httpStatusFor('UNBORN_HEAD')).toBe(422);
    expect(httpStatusFor('RATE_LIMITED')).toBe(429);
    expect(httpStatusFor('INTERNAL_ERROR')).toBe(500);
    expect(httpStatusFor('SSH_HOST_KEY_CHANGED')).toBe(502);
    expect(httpStatusFor('TRANSPORT_UNAVAILABLE')).toBe(503);
    expect(httpStatusFor('PUSH_NOT_CONFIGURED')).toBe(503);
  });
});
