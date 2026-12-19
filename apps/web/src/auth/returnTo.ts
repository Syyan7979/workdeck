/**
 * Auth-return helpers: protected routes preserve the exact path + query when
 * redirecting to /login, and the login view only returns to a safe
 * same-origin path (never another origin, scheme or protocol-relative URL).
 */

const SAFE_ORIGIN = 'https://workdeck.invalid';

/** `/login?next=<encoded current pathname+search>` for a protected route. */
export function buildLoginRedirect(currentPath: string): string {
  const path = currentPath.length > 0 ? currentPath : '/';
  return `/login?next=${encodeURIComponent(path)}`;
}

function isSafeSameOriginPath(candidate: string): boolean {
  if (!candidate.startsWith('/') || candidate.startsWith('//')) {
    return false;
  }
  if (candidate.includes('\\')) {
    return false;
  }
  // Reject control characters and a scheme in the leading segment.
  for (let index = 0; index < candidate.length; index += 1) {
    const code = candidate.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) {
    return false;
  }
  try {
    const url = new URL(candidate, SAFE_ORIGIN);
    if (url.origin !== SAFE_ORIGIN) {
      return false;
    }
    if (!url.pathname.startsWith('/') || url.pathname.startsWith('//')) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Return `raw` (already URL-decoded once by URLSearchParams) when it is a
 * safe same-origin path; otherwise `/`. A guarded secondary decode handles
 * callers that pass an encoded `next` value and rejects malformed escapes.
 */
export function safeNextPath(raw: string | null | undefined): string {
  if (raw === null || raw === undefined || raw.length === 0) {
    return '/';
  }
  let decoded = raw;
  let decodeFailed = false;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decodeFailed = true;
  }
  if (decodeFailed) {
    return isSafeSameOriginPath(raw) ? raw : '/';
  }
  if (!isSafeSameOriginPath(decoded)) {
    return '/';
  }
  if (raw.startsWith('/') && !isSafeSameOriginPath(raw)) {
    return '/';
  }
  // Prefer the router-provided (already decoded) path so legitimate query
  // percent-escapes are preserved; accept a single fully encoded value too.
  return raw.startsWith('/') ? raw : decoded;
}
