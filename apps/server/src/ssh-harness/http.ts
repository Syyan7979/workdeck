/**
 * Shared test plumbing for the ssh-harness suites: a minimal cookie jar,
 * login/session bootstrap and CSRF header helper over `app.inject`, plus
 * an app builder that points WORKDECK_DATA_DIR at a temp dir.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { LightMyRequestResponse } from 'fastify';
import { expect } from 'vitest';
import { createApp } from '../app.js';

export const SESSION_SECRET = 'ssh-harness-session-secret-0123456789abcdef';
export const INITIAL_PASSWORD = 'correct horse battery staple';

export interface TestApp {
  app: FastifyInstance;
  dir: string;
  dbPath: string;
  dataDir: string;
}

export function makeTempDir(prefix: string): string {
  fs.mkdirSync('/tmp/opencode', { recursive: true });
  return fs.mkdtempSync(path.join('/tmp/opencode', prefix));
}

export function cleanupTestDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

export async function buildApp(
  options: { dataDir?: string; draftTtlMs?: number; statusTtlMs?: number } = {},
): Promise<TestApp> {
  const dir = makeTempDir('workdeck-ssh-test-');
  const dataDir = options.dataDir ?? path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dir, 'workdeck.sqlite');
  const app = await createApp({
    logger: false,
    dbPath,
    dataDir,
    sessionSecret: SESSION_SECRET,
    initialPassword: INITIAL_PASSWORD,
    rateLimitMax: 10_000,
    ...(options.draftTtlMs !== undefined ? { draftTtlMs: options.draftTtlMs } : {}),
    ...(options.statusTtlMs !== undefined ? { statusTtlMs: options.statusTtlMs } : {}),
  });
  return { app, dir, dbPath, dataDir };
}

/** Minimal cookie jar over light-my-request responses. */
export class CookieJar {
  private readonly cookies = new Map<string, string>();

  absorb(response: LightMyRequestResponse): void {
    for (const cookie of response.cookies) {
      this.cookies.set(cookie.name, cookie.value);
    }
  }

  header(): string {
    return [...this.cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
  }
}

export interface AuthedSession {
  jar: CookieJar;
  userId: string;
  csrfToken: string;
}

/** Login + GET /auth/session → cookie jar with session and CSRF token. */
export async function openSession(app: FastifyInstance): Promise<AuthedSession> {
  const loginResponse = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { password: INITIAL_PASSWORD },
  });
  expect(loginResponse.statusCode).toBe(200);
  const jar = new CookieJar();
  jar.absorb(loginResponse);
  const sessionResponse = await app.inject({
    method: 'GET',
    url: '/api/v1/auth/session',
    headers: { cookie: jar.header() },
  });
  expect(sessionResponse.statusCode).toBe(200);
  jar.absorb(sessionResponse);
  const body = sessionResponse.json() as { userId: string; csrfToken: string };
  return { jar, userId: body.userId, csrfToken: body.csrfToken };
}

export function authHeaders(
  session: AuthedSession,
  options: { csrf?: boolean } = {},
): Record<string, string> {
  return {
    cookie: session.jar.header(),
    ...(options.csrf === false ? {} : { 'x-csrf-token': session.csrfToken }),
  };
}

export function expectErrorBody(
  response: LightMyRequestResponse,
  status: number,
  code: string,
): { error: { code: string; message: string; details?: unknown } } {
  expect(response.statusCode).toBe(status);
  const body = response.json() as { error: { code: string; message: string; details?: unknown } };
  expect(body.error.code).toBe(code);
  expect(body.error.message).toBeTypeOf('string');
  expect(body.error.message.length).toBeGreaterThan(0);
  return body;
}
