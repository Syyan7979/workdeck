/**
 * The managed known_hosts file (`<WORKDECK_DATA_DIR>/known_hosts`) — the
 * ONLY ssh trust store Workdeck ever consults (`UserKnownHostsFile` is
 * pinned in every ssh invocation). Entries enter exclusively through the
 * explicit fingerprint challenge flow; nothing is ever auto-added.
 */
import fs from 'node:fs';
import path from 'node:path';
import { knownHostsPath } from './runner.js';

/** The known_hosts host pattern ssh uses for a (hostname, port) pair. */
export function hostPatternFor(hostname: string, port: number | null): string {
  return port === null || port === 22 ? hostname : `[${hostname}]:${port}`;
}

function readLines(dataDir: string): string[] {
  const file = knownHostsPath(dataDir);
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '');
  } catch {
    return [];
  }
}

function writeLines(dataDir: string, lines: string[]): void {
  const file = knownHostsPath(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.length === 0 ? '' : `${lines.join('\n')}\n`, 'utf8');
}

/** Host patterns of a known_hosts line (first field, comma-separated). */
function linePatterns(line: string): string[] {
  const firstField = line.trim().split(/\s+/)[0];
  return firstField === undefined ? [] : firstField.split(',');
}

/** Whether any known_hosts entry matches (hostname, port). */
export function hasKnownHostEntry(dataDir: string, hostname: string, port: number | null): boolean {
  const pattern = hostPatternFor(hostname, port);
  return readLines(dataDir).some(
    (line) => line.startsWith('#') === false && linePatterns(line).includes(pattern),
  );
}

/**
 * Append scanned key lines. Exact-duplicate lines are skipped; existing
 * entries for other hosts — and stale entries for THIS host — are left
 * untouched (a conflicting entry surfaces later as SSH_HOST_KEY_CHANGED,
 * which the user must resolve through the explicit challenge flow).
 */
export function appendKnownHosts(dataDir: string, lines: string[]): void {
  const existing = new Set(readLines(dataDir));
  const additions = lines.filter((line) => line.trim() !== '' && !existing.has(line));
  if (additions.length === 0) return;
  writeLines(dataDir, [...readLines(dataDir), ...additions]);
}

/**
 * Remove every entry for (hostname, port) — used ONLY when the user has
 * explicitly accepted a host_key_changed challenge, to replace the trusted
 * key (never automatically).
 */
export function removeKnownHostsFor(dataDir: string, hostname: string, port: number | null): void {
  const pattern = hostPatternFor(hostname, port);
  const kept = readLines(dataDir).filter(
    (line) => line.startsWith('#') === true || linePatterns(line).includes(pattern) === false,
  );
  writeLines(dataDir, kept);
}
