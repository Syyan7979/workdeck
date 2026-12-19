/**
 * Display transforms for the landing views. `shortPath` and `basename` are
 * copied from the sanctioned reference (design/reference/v1.1/frontend/
 * app.js `short`/`basename`); `hostLine` and `openedAtLine` render the real
 * Project DTO fields instead of the prototype's canned strings.
 */
import type { Host } from '@workdeck/shared';

/** `/home/<user>/…` → `~/…` (reference `short()`). */
export function shortPath(path: string): string {
  return path.replace(/^\/home\/[^/]+/, '~');
}

/** Final path segment; `Project` for a bare root (reference `basename()`). */
export function basename(path: string): string {
  return path.replace(/\/+$/, '').split('/').pop() || 'Project';
}

/** Card host line: `Local · label` / `SSH · hostname` (reference shape). */
export function hostLine(host: Host): string {
  return host.kind === 'ssh' ? `SSH · ${host.hostname ?? host.label}` : `Local · ${host.label}`;
}

/**
 * "Opened …" line from the real lastOpenedAt. Never-opened sessions show
 * the reference's "New session" wording; times are relative, never fake.
 */
export function openedAtLine(lastOpenedAt: string | null, now: number = Date.now()): string {
  if (lastOpenedAt === null) {
    return 'New session';
  }
  const opened = Date.parse(lastOpenedAt);
  if (Number.isNaN(opened)) {
    return 'New session';
  }
  const minutes = Math.max(0, Math.round((now - opened) / 60_000));
  if (minutes < 1) {
    return 'Opened just now';
  }
  if (minutes < 60) {
    return `Opened ${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  }
  const hours = Math.round(minutes / 60);
  if (hours < 24) {
    return `Opened ${hours} hour${hours === 1 ? '' : 's'} ago`;
  }
  const days = Math.round(hours / 24);
  if (days <= 14) {
    return `Opened ${days} day${days === 1 ? '' : 's'} ago`;
  }
  return `Opened on ${new Date(opened).toISOString().slice(0, 10)}`;
}
