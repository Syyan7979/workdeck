/**
 * Stateless session-cookie verification for the terminal stream.
 *
 * Coordination note (G1, parallel auth task): the canonical verifier lives in
 * the auth plugin (src/plugins/auth.js). The wire contract is stateless and
 * tiny — cookie `wd_session`, value `<userId>.<expEpoch>.<hmacSha256Hex>`,
 * where the HMAC key is WORKDECK_SESSION_SECRET and the signed message is
 * `<userId>.<expEpoch>` (epoch seconds, lowercase hex digest) — so this module
 * duplicates those ~15 lines of comparison rather than importing auth plugin
 * internals that are not part of the exported contract. `verifySession` here
 * and the auth plugin's check must stay byte-compatible.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';

/** Session cookie name (same as the auth plugin's). */
export const SESSION_COOKIE_NAME = 'wd_session';

function hmacHex(secret: string, message: string): string {
  return createHmac('sha256', secret).update(message, 'utf8').digest('hex');
}

/**
 * Mint a cookie value in the exact format `verifySession` accepts. Exported
 * so tests and the auth plugin's format stay in lockstep; the auth plugin
 * owns the production Set-Cookie path.
 */
export function buildSessionCookieValue(
  userId: string,
  ttlSeconds: number,
  secret: string,
): string {
  const expEpoch = Math.floor(Date.now() / 1000) + ttlSeconds;
  return `${userId}.${expEpoch}.${hmacHex(secret, `${userId}.${expEpoch}`)}`;
}

function readSessionCookie(request: FastifyRequest): string | undefined {
  const header = request.headers.cookie;
  if (typeof header !== 'string' || header === '') return undefined;
  const prefix = `${SESSION_COOKIE_NAME}=`;
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      try {
        return decodeURIComponent(trimmed.slice(prefix.length));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/**
 * Verify the `wd_session` cookie: exact format, non-expired epoch,
 * timing-safe HMAC comparison. Returns the authenticated user id, or null
 * when the cookie is missing, malformed, expired or wrongly signed.
 */
export function verifySession(request: FastifyRequest): { userId: string } | null {
  const secret = process.env['WORKDECK_SESSION_SECRET'];
  if (secret === undefined || secret === '') return null;

  const value = readSessionCookie(request);
  if (value === undefined) return null;

  const parts = value.split('.');
  if (parts.length !== 3) return null;
  const userId = parts[0];
  const expStr = parts[1];
  const hmac = parts[2];
  if (userId === undefined || expStr === undefined || hmac === undefined) return null;
  if (userId === '' || !/^\d+$/.test(expStr) || !/^[0-9a-f]{64}$/.test(hmac)) return null;

  const expEpoch = Number(expStr);
  if (!Number.isSafeInteger(expEpoch) || expEpoch <= Math.floor(Date.now() / 1000)) return null;

  const expected = hmacHex(secret, `${userId}.${expStr}`);
  // Same length (64 hex chars on both sides) is guaranteed above, which is
  // what timingSafeEqual requires; compare the full digests.
  if (!timingSafeEqual(Buffer.from(hmac, 'utf8'), Buffer.from(expected, 'utf8'))) return null;

  return { userId };
}
