/**
 * G6 proxy/security hardening tests.
 *
 * Covered, against real Fastify instances (app.inject and a real HTTP
 * listener for the hijacked SSE route):
 * - WORKDECK_TRUST_PROXY / WORKDECK_COOKIE_SECURE resolution (local-safe
 *   defaults; spoofable forwarded headers ignored unless trusted).
 * - `Secure` on the session cookie, the CSRF cookie and the logout
 *   clear-cookie: on when enabled, off by default, expiry/HttpOnly/SameSite
 *   unchanged.
 * - Per-client rate-limit identity through a trusted proxy (forwarded IPs
 *   honored only when trusted; ignored otherwise, including a CIDR trust
 *   list that does not cover the direct peer).
 * - Same-origin SSE check through the tailnet https reverse proxy:
 *   matching forwarded proto/host accepted, spoofed origins and forwarded
 *   headers without trust rejected exactly as with direct serving.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import {
  createApp,
  resolveCookieSecureFromEnv,
  resolveTrustProxyFromEnv,
  type TrustProxyOption,
} from './app.js';

const TEMP_ROOT = '/tmp/opencode';
fs.mkdirSync(TEMP_ROOT, { recursive: true });

const SESSION_SECRET = 'proxy-security-test-secret-0123456789';
const INITIAL_PASSWORD = 'proxy security test password';

const dirs: string[] = [];
const apps: FastifyInstance[] = [];

interface BuildOptions {
  rateLimitMax?: number;
  trustProxy?: TrustProxyOption;
  cookieSecure?: boolean;
}

async function buildApp(options: BuildOptions = {}): Promise<FastifyInstance> {
  const dir = fs.mkdtempSync(path.join(TEMP_ROOT, 'workdeck-proxy-'));
  dirs.push(dir);
  const app = await createApp({
    logger: false,
    dbPath: path.join(dir, 'workdeck.sqlite'),
    sessionSecret: SESSION_SECRET,
    initialPassword: INITIAL_PASSWORD,
    ...options,
  });
  apps.push(app);
  return app;
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** All set-cookie strings of a response, as a flat array. */
function setCookies(response: LightMyRequestResponse): string[] {
  const raw = response.headers['set-cookie'];
  return raw === undefined ? [] : typeof raw === 'string' ? [raw] : raw;
}

async function login(app: FastifyInstance): Promise<LightMyRequestResponse> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { password: INITIAL_PASSWORD },
  });
  expect(response.statusCode, response.body).toBe(200);
  return response;
}

/** `wd_session=<value>` header from a login response, or a thrown error. */
function sessionCookieHeader(loginResponse: LightMyRequestResponse): string {
  const entry = loginResponse.cookies.find((cookie) => cookie.name === 'wd_session');
  if (entry === undefined) throw new Error('expected the login response to set wd_session');
  return `${entry.name}=${entry.value}`;
}

// ---------------------------------------------------------------------------
// Env resolution
// ---------------------------------------------------------------------------

describe('reverse-proxy env resolution', () => {
  it('WORKDECK_TRUST_PROXY keeps the local-safe default and only accepts real values', () => {
    expect(resolveTrustProxyFromEnv(undefined)).toBe(false);
    expect(resolveTrustProxyFromEnv('')).toBe(false);
    expect(resolveTrustProxyFromEnv('   ')).toBe(false);
    expect(resolveTrustProxyFromEnv('false')).toBe(false);
    expect(resolveTrustProxyFromEnv('FALSE')).toBe(false);
    expect(resolveTrustProxyFromEnv('0')).toBe(false);
    expect(resolveTrustProxyFromEnv('true')).toBe(true);
    expect(resolveTrustProxyFromEnv('TRUE')).toBe(true);
    expect(resolveTrustProxyFromEnv('1')).toBe(true);
    expect(resolveTrustProxyFromEnv('100.64.0.0/10, fd7a:115c:a1e9::/48')).toBe(
      '100.64.0.0/10, fd7a:115c:a1e9::/48',
    );
  });

  it('WORKDECK_COOKIE_SECURE enables Secure only for explicit truthy values or https origins', () => {
    expect(resolveCookieSecureFromEnv(undefined)).toBe(false);
    expect(resolveCookieSecureFromEnv('')).toBe(false);
    expect(resolveCookieSecureFromEnv('false')).toBe(false);
    expect(resolveCookieSecureFromEnv('0')).toBe(false);
    expect(resolveCookieSecureFromEnv('true')).toBe(true);
    expect(resolveCookieSecureFromEnv('1')).toBe(true);
    expect(resolveCookieSecureFromEnv('https://workdeck.tail.ts.net')).toBe(true);
    expect(resolveCookieSecureFromEnv('http://workdeck.local')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Secure cookie flag
// ---------------------------------------------------------------------------

describe('Secure cookie flag', () => {
  it('defaults to local-safe cookies without Secure (session, CSRF, logout)', async () => {
    const app = await buildApp();

    const loginResponse = await login(app);
    const sessionCookie = setCookies(loginResponse).find((cookie) => cookie.startsWith('wd_session='));
    expect(sessionCookie).toBeDefined();
    expect(sessionCookie).toContain('HttpOnly');
    expect(sessionCookie).toContain('SameSite=Lax');
    expect(sessionCookie).toContain('Max-Age=2592000');
    expect(sessionCookie).not.toContain('Secure');

    const sessionResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/session',
      headers: { cookie: sessionCookieHeader(loginResponse) },
    });
    const csrfCookie = setCookies(sessionResponse).find((cookie) => cookie.startsWith('_csrf='));
    expect(csrfCookie).toBeDefined();
    expect(csrfCookie).toContain('HttpOnly');
    expect(csrfCookie).toContain('SameSite=Lax');
    expect(csrfCookie).not.toContain('Secure');

    const logoutResponse = await app.inject({ method: 'POST', url: '/api/v1/auth/logout' });
    const clearCookie = setCookies(logoutResponse).find((cookie) => cookie.startsWith('wd_session='));
    expect(clearCookie).toBeDefined();
    expect(clearCookie).toContain('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
    expect(clearCookie).not.toContain('Secure');
  });

  it('cookieSecure sets Secure on the session cookie, CSRF cookie and logout clear-cookie only', async () => {
    const app = await buildApp({ cookieSecure: true });

    const loginResponse = await login(app);
    const sessionCookie = setCookies(loginResponse).find((cookie) => cookie.startsWith('wd_session='));
    expect(sessionCookie).toBeDefined();
    expect(sessionCookie).toContain('Secure');
    expect(sessionCookie).toContain('HttpOnly');
    expect(sessionCookie).toContain('SameSite=Lax');
    expect(sessionCookie).toContain('Max-Age=2592000');

    const sessionResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/session',
      headers: { cookie: sessionCookieHeader(loginResponse) },
    });
    const csrfCookie = setCookies(sessionResponse).find((cookie) => cookie.startsWith('_csrf='));
    expect(csrfCookie).toBeDefined();
    expect(csrfCookie).toContain('Secure');
    expect(csrfCookie).toContain('HttpOnly');
    expect(csrfCookie).toContain('SameSite=Lax');

    const logoutResponse = await app.inject({ method: 'POST', url: '/api/v1/auth/logout' });
    const clearCookie = setCookies(logoutResponse).find((cookie) => cookie.startsWith('wd_session='));
    expect(clearCookie).toBeDefined();
    expect(clearCookie).toContain('Secure');
    expect(clearCookie).toContain('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  });

  it('WORKDECK_COOKIE_SECURE=true env enables the Secure flag through createApp', async () => {
    const previous = process.env['WORKDECK_COOKIE_SECURE'];
    process.env['WORKDECK_COOKIE_SECURE'] = 'true';
    try {
      const app = await buildApp();
      const loginResponse = await login(app);
      const sessionCookie = setCookies(loginResponse).find((cookie) => cookie.startsWith('wd_session='));
      expect(sessionCookie).toContain('Secure');
    } finally {
      if (previous === undefined) delete process.env['WORKDECK_COOKIE_SECURE'];
      else process.env['WORKDECK_COOKIE_SECURE'] = previous;
    }
  });
});

// ---------------------------------------------------------------------------
// Forwarded rate-limit identity
// ---------------------------------------------------------------------------

async function health(app: FastifyInstance, headers: Record<string, string>): Promise<number> {
  const response = await app.inject({ method: 'GET', url: '/api/v1/health', headers });
  return response.statusCode;
}

describe('proxy-aware rate-limit identity', () => {
  it('keeps route budgets separate for the same client while enforcing each route limit', async () => {
    const app = await buildApp({ rateLimitMax: 3 });

    expect(await health(app, {})).toBe(200);
    expect(await health(app, {})).toBe(200);
    expect(await health(app, {})).toBe(200);

    // The session endpoint has an independent route bucket, so exhausting
    // health does not prevent its usual unauthenticated response.
    const sessionResponse = await app.inject({ method: 'GET', url: '/api/v1/auth/session' });
    expect(sessionResponse.statusCode).toBe(401);
    expect(await health(app, {})).toBe(429);
  });

  it('ignores X-Forwarded-For by default: all clients share the socket IP bucket', async () => {
    const app = await buildApp({ rateLimitMax: 3 });
    const spoof = (ip: string): Record<string, string> => ({ 'x-forwarded-for': ip });
    expect(await health(app, spoof('198.51.100.1'))).toBe(200);
    expect(await health(app, spoof('198.51.100.2'))).toBe(200);
    expect(await health(app, spoof('198.51.100.3'))).toBe(200);
    // A fourth request with yet another spoofed forwarded IP still hits the
    // one real bucket: without trust the header never becomes an identity.
    expect(await health(app, spoof('198.51.100.4'))).toBe(429);
  });

  it('honors forwarded client IPs only from the trusted CIDR: one bucket per real client', async () => {
    // light-my-request's default peer is 127.0.0.1, inside the trusted CIDR.
    const app = await buildApp({ rateLimitMax: 3, trustProxy: '127.0.0.1/8' });
    expect(await health(app, { 'x-forwarded-for': '198.51.100.7' })).toBe(200);
    expect(await health(app, { 'x-forwarded-for': '198.51.100.7' })).toBe(200);
    expect(await health(app, { 'x-forwarded-for': '198.51.100.7' })).toBe(200);
    // Same forwarded client exhausts its own bucket...
    expect(await health(app, { 'x-forwarded-for': '198.51.100.7' })).toBe(429);
    // ...while a different client behind the same proxy is unaffected.
    expect(await health(app, { 'x-forwarded-for': '198.51.100.8' })).toBe(200);
  });

  it('still ignores forwarded IPs when the direct peer is not in the trust list', async () => {
    // The trust list covers the tailnet proxy range only; the loopback peer
    // of these requests is not part of it, so spoofed headers stay ignored.
    const app = await buildApp({ rateLimitMax: 3, trustProxy: '100.64.0.0/10' });
    expect(await health(app, { 'x-forwarded-for': '198.51.100.1' })).toBe(200);
    expect(await health(app, { 'x-forwarded-for': '198.51.100.2' })).toBe(200);
    expect(await health(app, { 'x-forwarded-for': '198.51.100.3' })).toBe(200);
    expect(await health(app, { 'x-forwarded-for': '198.51.100.4' })).toBe(429);
  });

  it('WORKDECK_TRUST_PROXY=true env gives each forwarded IP its own bucket', async () => {
    const previous = process.env['WORKDECK_TRUST_PROXY'];
    process.env['WORKDECK_TRUST_PROXY'] = 'true';
    try {
      const app = await buildApp({ rateLimitMax: 3 });
      expect(await health(app, { 'x-forwarded-for': '198.51.100.11' })).toBe(200);
      expect(await health(app, { 'x-forwarded-for': '198.51.100.12' })).toBe(200);
      expect(await health(app, { 'x-forwarded-for': '198.51.100.13' })).toBe(200);
      expect(await health(app, { 'x-forwarded-for': '198.51.100.14' })).toBe(200);
    } finally {
      if (previous === undefined) delete process.env['WORKDECK_TRUST_PROXY'];
      else process.env['WORKDECK_TRUST_PROXY'] = previous;
    }
  });
});

// ---------------------------------------------------------------------------
// SSE same-origin through the reverse proxy
// ---------------------------------------------------------------------------

/** Real-socket SSE request with fully controlled headers (Host is spoofable here by design). */
function requestEvents(
  port: number,
  headers: Record<string, string>,
): Promise<{ status: number | undefined; destroy: () => void }> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port, path: '/api/v1/events', method: 'GET', headers },
      (response) => {
        resolve({
          status: response.statusCode,
          destroy: () => {
            response.destroy();
          },
        });
      },
    );
    request.on('error', reject);
    request.end();
  });
}

async function loginSessionCookie(app: FastifyInstance): Promise<string> {
  return sessionCookieHeader(await login(app));
}

describe('SSE same-origin through a trusted proxy', () => {
  it('accepts the https browser origin when forwarded proto and host match', async () => {
    const app = await buildApp({ trustProxy: '127.0.0.1/8' });
    const cookie = await loginSessionCookie(app);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const port = (app.server.address() as { port: number }).port;

    const { status, destroy } = await requestEvents(port, {
      cookie,
      origin: 'https://workdeck.tail.ts.net',
      host: 'workdeck.tail.ts.net',
      'x-forwarded-proto': 'https',
    });
    expect(status).toBe(200);
    destroy();
  });

  it('accepts the https origin when the public host arrives via X-Forwarded-Host', async () => {
    const app = await buildApp({ trustProxy: '127.0.0.1/8' });
    const cookie = await loginSessionCookie(app);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const port = (app.server.address() as { port: number }).port;

    const { status, destroy } = await requestEvents(port, {
      cookie,
      origin: 'https://workdeck.tail.ts.net',
      host: `127.0.0.1:${port}`,
      'x-forwarded-host': 'workdeck.tail.ts.net',
      'x-forwarded-proto': 'https',
    });
    expect(status).toBe(200);
    destroy();
  });

  it('rejects a spoofed origin even when forwarded headers are trusted', async () => {
    const app = await buildApp({ trustProxy: '127.0.0.1/8' });
    const cookie = await loginSessionCookie(app);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const port = (app.server.address() as { port: number }).port;

    const { status, destroy } = await requestEvents(port, {
      cookie,
      origin: 'https://evil.example',
      host: 'workdeck.tail.ts.net',
      'x-forwarded-proto': 'https',
    });
    expect(status).toBe(403);
    destroy();
  });

  it('ignores forwarded proto/host without trust: the https spoof cannot pass', async () => {
    const app = await buildApp();
    const cookie = await loginSessionCookie(app);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const port = (app.server.address() as { port: number }).port;

    const { status, destroy } = await requestEvents(port, {
      cookie,
      origin: 'https://workdeck.tail.ts.net',
      host: 'workdeck.tail.ts.net',
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'workdeck.tail.ts.net',
    });
    // Untrusted: protocol stays http and the forwarded host never becomes
    // the request host, so the origin can never match — exactly as today.
    expect(status).toBe(403);
    destroy();
  });

  it('keeps accepting sessions without an Origin header, exactly as before', async () => {
    const app = await buildApp({ trustProxy: '127.0.0.1/8' });
    const cookie = await loginSessionCookie(app);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const port = (app.server.address() as { port: number }).port;

    const { status, destroy } = await requestEvents(port, { cookie });
    expect(status).toBe(200);
    destroy();
  });
});
