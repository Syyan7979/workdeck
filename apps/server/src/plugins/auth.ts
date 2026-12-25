/**
 * G1 single-user authentication (docs/DECISIONS.md D1).
 *
 * - Stateless session cookie `wd_session` = `<userId>.<expEpoch>.<hmac>` where
 *   hmac = HMAC-SHA256(WORKDECK_SESSION_SECRET, `${userId}.${expEpoch}`);
 *   verified with a timing-safe comparison. HttpOnly, SameSite=Lax, 30 days.
 *   The `Secure` flag is set only when the deployment serves HTTPS through
 *   the G6 tailnet reverse proxy (`cookieSecure`); loopback dev keeps working
 *   without it.
 * - Password bootstrap: while no `user.password_hash` app_config row exists,
 *   the first login that matches WORKDECK_INITIAL_PASSWORD stores its argon2
 *   hash; afterwards login only verifies against the stored hash. Wrong
 *   password → 401 AUTH_REQUIRED with a generic message, always.
 * - CSRF: @fastify/csrf-protection double-submit tokens bound to the session
 *   user (hmacKey derived from the session secret). A root-scope onRequest
 *   hook enforces the token on every state-changing /api/v1 request that
 *   carries a session — so every other plugin's POST routes (including the
 *   terminal stream plugin) inherit the check without registering anything.
 * - Rate limiting: 30/min globally, 10/min on the login route.
 *
 * Exported seam for other plugins: `requireAuth(request, reply)` — a
 * preHandler that raises 401 AUTH_REQUIRED unless a valid session cookie is
 * present.
 */
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type {} from '@fastify/cookie';
import type {} from '@fastify/csrf-protection';
import type { errorResponseBuilderContext } from '@fastify/rate-limit';
import cookiePlugin from '@fastify/cookie';
import csrfProtection from '@fastify/csrf-protection';
import rateLimit from '@fastify/rate-limit';
import fp from 'fastify-plugin';
import { argon2id, hash as argon2Hash, verify as argon2Verify } from 'argon2';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { appConfig } from '@workdeck/database';
import { ERROR_CODES, WORKDECK_API_VERSION } from '@workdeck/shared';
import { AppError } from '../errors.js';
import type { ServerDatabase } from '../db.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Session user id, set by requireAuth or the CSRF onRequest hook. */
    user: string | null;
  }
}

export const SESSION_COOKIE = 'wd_session';
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
const SESSION_TTL_MS = SESSION_TTL_SECONDS * 1000;
const CSRF_COOKIE_KEY = '_csrf';
const CSRF_TOKEN_HEADER = 'x-csrf-token';
const PASSWORD_HASH_KEY = 'user.password_hash';
const USER_ID_KEY = 'user.id';

export interface AuthPluginOptions extends ServerDatabase {
  /** HMAC secret for session cookies (WORKDECK_SESSION_SECRET). */
  sessionSecret: string;
  /** First-run-only bootstrap password (WORKDECK_INITIAL_PASSWORD). */
  initialPassword?: string | undefined;
  /** Global per-IP requests/minute; defaults to 30. Tests raise it. */
  rateLimitMax?: number | undefined;
  /**
   * Set `Secure` on the session cookie, the CSRF cookie and the logout
   * clear-cookie (G6 HTTPS reverse-proxy deployments). Default off: local
   * plain-HTTP logins must keep working.
   */
  cookieSecure?: boolean | undefined;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Module-scoped runtime state so the standalone requireAuth can reach it. */
let authRuntime: {
  secret: string;
  initialPassword?: string | undefined;
  db: BetterSQLite3Database<Record<string, never>>;
} | null = null;

// ---------------------------------------------------------------------------
// Session token: <userId>.<expEpoch>.<hmacSha256Hex>
// ---------------------------------------------------------------------------

function sessionMac(secret: string, userId: string, expEpoch: string): string {
  return createHmac('sha256', secret).update(`${userId}.${expEpoch}`).digest('hex');
}

export function createSessionValue(secret: string, userId: string, expEpoch: number): string {
  return `${userId}.${expEpoch}.${sessionMac(secret, userId, String(expEpoch))}`;
}

export interface SessionPayload {
  userId: string;
  exp: number;
}

/** Validate a session cookie value; timing-safe on the MAC, null on any flaw. */
export function parseSessionValue(secret: string, value: string): SessionPayload | null {
  const parts = value.split('.');
  if (parts.length !== 3) return null;
  const [userId, expRaw, mac] = parts as [string, string, string];
  if (!/^\d+$/.test(expRaw) || !/^[0-9a-f]{64}$/.test(mac) || mac.length !== 64) return null;
  const exp = Number(expRaw);
  if (!Number.isSafeInteger(exp) || exp <= Math.floor(Date.now() / 1000)) return null;
  const expected = Buffer.from(sessionMac(secret, userId, expRaw), 'hex');
  const given = Buffer.from(mac, 'hex');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  return { userId, exp };
}

/** Timing-safe string comparison for the bootstrap password check. */
function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

// ---------------------------------------------------------------------------
// app_config helpers
// ---------------------------------------------------------------------------

function getConfigValue(db: BetterSQLite3Database<Record<string, never>>, key: string): string | undefined {
  const row = db.select().from(appConfig).where(eq(appConfig.key, key)).get();
  return row?.value;
}

function setConfigValue(
  db: BetterSQLite3Database<Record<string, never>>,
  key: string,
  value: string,
): void {
  const now = new Date().toISOString();
  db.insert(appConfig)
    .values({ key, value, updatedAt: now })
    .onConflictDoUpdate({ target: appConfig.key, set: { value, updatedAt: now } })
    .run();
}

/** Read-or-create the stable single-user id (app_config `user.id`). */
function ensureUserId(db: BetterSQLite3Database<Record<string, never>>): string {
  const existing = getConfigValue(db, USER_ID_KEY);
  if (existing !== undefined) return existing;
  setConfigValue(db, USER_ID_KEY, randomUUID());
  return getConfigValue(db, USER_ID_KEY) ?? randomUUID();
}

// ---------------------------------------------------------------------------
// requireAuth — exported preHandler seam used by every protected route
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- the reply parameter is part of the published requireAuth(request, reply) seam
export async function requireAuth(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
  if (authRuntime === null) {
    throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Authentication is not initialized.');
  }
  const cookie = request.cookies[SESSION_COOKIE];
  const session = cookie !== undefined ? parseSessionValue(authRuntime.secret, cookie) : null;
  if (session === null) {
    throw new AppError(ERROR_CODES.AUTH_REQUIRED, 'Authentication required.');
  }
  request.user = session.userId;
}

// ---------------------------------------------------------------------------
// Login body: { password: string }
// ---------------------------------------------------------------------------

function readPasswordBody(request: FastifyRequest): string {
  const body = request.body;
  if (
    typeof body !== 'object' ||
    body === null ||
    typeof (body as { password?: unknown }).password !== 'string' ||
    (body as { password: string }).password.length === 0
  ) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'A non-empty password is required.', {
      field: 'password',
    });
  }
  return (body as { password: string }).password;
}

async function loginWithPassword(db: BetterSQLite3Database<Record<string, never>>, password: string): Promise<string> {
  const storedHash = getConfigValue(db, PASSWORD_HASH_KEY);

  if (storedHash === undefined) {
    // Bootstrap: no stored password yet. Only WORKDECK_INITIAL_PASSWORD is
    // accepted; its argon2 hash is stored once, the plaintext never is.
    const initialPassword = authRuntime?.initialPassword;
    if (initialPassword === undefined || initialPassword.length === 0) {
      throw new AppError(
        ERROR_CODES.INTERNAL_ERROR,
        'First-run initial password is not configured (WORKDECK_INITIAL_PASSWORD).',
      );
    }
    if (!safeEqualStrings(password, initialPassword)) {
      throw new AppError(ERROR_CODES.AUTH_REQUIRED, 'Invalid credentials.');
    }
    const digest = await argon2Hash(password, { type: argon2id });
    setConfigValue(db, PASSWORD_HASH_KEY, digest);
    return ensureUserId(db);
  }

  const valid = await argon2Verify(storedHash, password);
  if (!valid) {
    throw new AppError(ERROR_CODES.AUTH_REQUIRED, 'Invalid credentials.');
  }
  return ensureUserId(db);
}

// ---------------------------------------------------------------------------
// Plugin registration
// ---------------------------------------------------------------------------

const authPluginBody: FastifyPluginAsync<AuthPluginOptions> = async (fastify, options) => {
  const db = options.db;
  authRuntime = { secret: options.sessionSecret, initialPassword: options.initialPassword, db };

  fastify.decorateRequest('user', null);

  if (!fastify.hasPlugin('@fastify/cookie')) {
    await fastify.register(cookiePlugin);
  }

  // Double-submit CSRF tokens bound to the session user. The hmac key is
  // derived from the session secret so a leaked CSRF secret alone cannot
  // forge tokens for a differently-signed deployment.
  const cookieSecure = options.cookieSecure === true;
  await fastify.register(csrfProtection, {
    sessionPlugin: '@fastify/cookie',
    cookieKey: CSRF_COOKIE_KEY,
    cookieOpts: { path: '/', sameSite: 'lax', httpOnly: true, ...(cookieSecure ? { secure: true } : {}) },
    csrfOpts: { hmacKey: options.sessionSecret || randomUUID() },
    getToken: (request: FastifyRequest): string | undefined => {
      const value = request.headers[CSRF_TOKEN_HEADER];
      return Array.isArray(value) ? value[0] : value;
    },
    // Called only for authenticated state-changing requests (the central
    // onRequest hook gates unauthenticated ones), so `user` is always set.
    getUserInfo: (request: FastifyRequest): string => request.user ?? '',
  });

  await fastify.register(rateLimit, {
    global: true,
    max: options.rateLimitMax ?? 30,
    timeWindow: 60_000,
    // Keep the client identity shared across requests, but give each stable
    // route template and method its own budget. Never key on the raw URL:
    // dynamic IDs and query strings must not create unbounded buckets.
    keyGenerator: (request: FastifyRequest) =>
      `${request.ip}:${request.method}:${request.routeOptions.url ?? '<unmatched-route>'}`,
    errorResponseBuilder: (_request: FastifyRequest, context: errorResponseBuilderContext) =>
      new AppError(ERROR_CODES.RATE_LIMITED, `Rate limit exceeded; retry after ${context.after}.`),
  });

  // Central CSRF enforcement: every state-changing request that carries a
  // valid session must present the matching double-submit token. Requests
  // without a session (first login) are exempt; they cannot carry any
  // authenticated state to abuse. Registered at root scope (fp) so every
  // plugin's POST/PUT/PATCH/DELETE routes inherit it.
  fastify.addHook('onRequest', (request, reply, done) => {
    if (SAFE_METHODS.has(request.method)) {
      done();
      return;
    }
    const cookie = request.cookies[SESSION_COOKIE];
    const session = cookie !== undefined ? parseSessionValue(options.sessionSecret, cookie) : null;
    request.user = session !== null ? session.userId : null;
    if (session === null) {
      done();
      return;
    }
    fastify.csrfProtection(request, reply, done);
  });

  const apiPrefix = `/api/${WORKDECK_API_VERSION}`;

  fastify.get(`${apiPrefix}/auth/session`, { preHandler: requireAuth }, async (request, reply) => {
    const userInfo = request.user;
    if (userInfo === null) {
      throw new AppError(ERROR_CODES.AUTH_REQUIRED, 'Authentication required.');
    }
    const csrfToken: string = reply.generateCsrf({ userInfo });
    return { userId: userInfo, csrfToken };
  });

  fastify.post(
    `${apiPrefix}/auth/login`,
    { config: { rateLimit: { max: 10, timeWindow: 60_000 } } },
    async (request, reply) => {
      if (options.sessionSecret.length === 0) {
        throw new AppError(
          ERROR_CODES.INTERNAL_ERROR,
          'Session secret is not configured (WORKDECK_SESSION_SECRET).',
        );
      }
      const password = readPasswordBody(request);
      const userId = await loginWithPassword(db, password);
      const expEpoch = Math.floor((Date.now() + SESSION_TTL_MS) / 1000);
      reply.setCookie(SESSION_COOKIE, createSessionValue(options.sessionSecret, userId, expEpoch), {
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
        maxAge: SESSION_TTL_SECONDS,
        ...(cookieSecure ? { secure: true } : {}),
      });
      return { userId };
    },
  );

  fastify.post(`${apiPrefix}/auth/logout`, async (_request, reply) => {
    reply.clearCookie(SESSION_COOKIE, { path: '/', ...(cookieSecure ? { secure: true } : {}) });
    reply.code(204).send();
  });
};

/**
 * Registered at root scope (fastify-plugin) so the session/CSRF/rate-limit
 * hooks and the cookie/CSRF decorations apply to every later plugin,
 * including the terminal stream routes built by the parallel task.
 */
export const authPlugin: FastifyPluginAsync<AuthPluginOptions> = fp(authPluginBody, {
  name: 'workdeck-auth',
  fastify: '5.x',
});
