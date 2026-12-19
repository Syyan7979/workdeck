import { describe, expect, it } from 'vitest';
import { buildLoginRedirect, safeNextPath } from './returnTo';

describe('auth return routes', () => {
  it('builds an encoded /login?next= route preserving path and query', () => {
    expect(buildLoginRedirect('/projects/p1?terminal=t2&event=e1')).toBe(
      '/login?next=%2Fprojects%2Fp1%3Fterminal%3Dt2%26event%3De1',
    );
    expect(buildLoginRedirect('')).toBe('/login?next=%2F');
  });

  it('accepts same-origin absolute paths with query strings', () => {
    expect(safeNextPath('/projects/p1?terminal=t2&event=e1')).toBe(
      '/projects/p1?terminal=t2&event=e1',
    );
    expect(safeNextPath('/')).toBe('/');
    expect(safeNextPath('%2Fprojects%2Fp1%3Fartifact%3Dall')).toBe(
      '/projects/p1?artifact=all',
    );
    // Legitimate percent-escapes in the query survive.
    expect(safeNextPath('/projects/p1?q=%20hello')).toBe('/projects/p1?q=%20hello');
  });

  it('falls back to / for malicious or malformed next values', () => {
    for (const unsafe of [
      null,
      undefined,
      '',
      '//evil.example/path',
      'https://evil.example/path',
      'http://evil.example',
      'javascript:alert(1)',
      'data:text/html,hi',
      '/\\evil.example',
      '/%2F%2Fevil.example',
      '%2F%2Fevil.example',
      '/projects\n/evil',
    ]) {
      expect(safeNextPath(unsafe)).toBe('/');
    }
    expect(safeNextPath('%E0%A4%A')).toBe('/');
  });
});
