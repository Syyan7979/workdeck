import type { FastifyRequest } from 'fastify';
import { describe, expect, it } from 'vitest';
import { buildSessionCookieValue, verifySession } from './session-check.js';

const SECRET = 'wd-test-session-secret';

function requestWithCookie(cookie: string | undefined): FastifyRequest {
  return { headers: cookie === undefined ? {} : { cookie } } as unknown as FastifyRequest;
}

describe('verifySession', () => {
  it('accepts a freshly minted cookie', () => {
    process.env['WORKDECK_SESSION_SECRET'] = SECRET;
    const value = buildSessionCookieValue('user-1', 3600, SECRET);
    const session = verifySession(requestWithCookie(`wd_session=${value}`));
    expect(session).toEqual({ userId: 'user-1' });
  });

  it('rejects an expired cookie', () => {
    process.env['WORKDECK_SESSION_SECRET'] = SECRET;
    const value = buildSessionCookieValue('user-1', -10, SECRET);
    expect(verifySession(requestWithCookie(`wd_session=${value}`))).toBeNull();
  });

  it('rejects a cookie signed with a different secret', () => {
    process.env['WORKDECK_SESSION_SECRET'] = SECRET;
    const value = buildSessionCookieValue('user-1', 3600, 'other-secret');
    expect(verifySession(requestWithCookie(`wd_session=${value}`))).toBeNull();
  });

  it('rejects a tampered value (timing-safe compare never passes)', () => {
    process.env['WORKDECK_SESSION_SECRET'] = SECRET;
    const value = buildSessionCookieValue('user-1', 3600, SECRET);
    const last = value[value.length - 1];
    const tampered = `${value.slice(0, -1)}${last === '0' ? '1' : '0'}`;
    expect(verifySession(requestWithCookie(`wd_session=${tampered}`))).toBeNull();
  });

  it('rejects missing, malformed and non-hex values', () => {
    process.env['WORKDECK_SESSION_SECRET'] = SECRET;
    expect(verifySession(requestWithCookie(undefined))).toBeNull();
    expect(verifySession(requestWithCookie('other=x; wd_session=garbage'))).toBeNull();
    expect(verifySession(requestWithCookie(`wd_session=user-1.9999999999.zzz`))).toBeNull();
  });

  it('fails closed without a configured secret', () => {
    delete process.env['WORKDECK_SESSION_SECRET'];
    const value = buildSessionCookieValue('user-1', 3600, SECRET);
    expect(verifySession(requestWithCookie(`wd_session=${value}`))).toBeNull();
    process.env['WORKDECK_SESSION_SECRET'] = SECRET;
  });
});
