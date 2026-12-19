/**
 * Host key scanning (the pre-trust step of the draft-connection flow):
 * `ssh-keyscan -p <port> -T <timeout> <host>` BEFORE any ssh connect, then
 * SHA-256 fingerprints computed exactly like `ssh-keygen -lf` —
 * base64(sha256(key blob)) without padding. Scanning never adds trust; the
 * scanned lines only enter known_hosts through an explicit challenge
 * acceptance (connection-drafts.ts).
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { ERROR_CODES } from '@workdeck/shared';
import { AppError } from '../errors.js';

const execFileAsync = promisify(execFile);

export interface ScannedHostKey {
  /** The complete known_hosts line (host pattern + type + blob). */
  line: string;
  keyType: string;
  /** `SHA256:…` fingerprint, identical to `ssh-keygen -lf` output. */
  fingerprint: string;
}

/** Key types ssh prefers, in order (the challenge shows the primary one). */
const KEY_TYPE_PREFERENCE: Array<(keyType: string) => boolean> = [
  (t) => t === 'ssh-ed25519',
  (t) => t.startsWith('ecdsa-'),
  (t) => t === 'ssh-rsa',
];

function fingerprintOf(keyType: string, blob: string): string {
  const digest = createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64');
  void keyType;
  return `SHA256:${digest.replace(/=+$/, '')}`;
}

/**
 * Scan a host's current keys. Nothing is trusted or persisted here; a scan
 * failure is an honest HOST_UNREACHABLE (never a fabricated key).
 */
export async function scanHostKeys(
  hostname: string,
  port: number | null,
  timeoutMs = 10_000,
): Promise<ScannedHostKey[]> {
  let stdout: string;
  try {
    const result = await execFileAsync(
      'ssh-keyscan',
      ['-p', String(port ?? 22), '-T', '5', hostname],
      { timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true, encoding: 'utf8' },
    );
    stdout = result.stdout;
  } catch {
    throw new AppError(
      ERROR_CODES.HOST_UNREACHABLE,
      'Could not scan the host key of the target; it is unreachable or refuses ssh.',
      { field: 'hostname' },
    );
  }

  const keys: ScannedHostKey[] = [];
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const fields = line.split(/\s+/);
    if (fields.length < 3) continue;
    const [, keyType, blob] = fields as [string, string, string];
    keys.push({ line, keyType, fingerprint: fingerprintOf(keyType, blob) });
  }
  if (keys.length === 0) {
    throw new AppError(
      ERROR_CODES.HOST_UNREACHABLE,
      'Could not scan the host key of the target; it is unreachable or refuses ssh.',
      { field: 'hostname' },
    );
  }

  // Primary first: ed25519, then ecdsa, then rsa, then anything else.
  keys.sort((a, b) => {
    const rank = (key: ScannedHostKey): number => {
      const index = KEY_TYPE_PREFERENCE.findIndex((matches) => matches(key.keyType));
      return index === -1 ? KEY_TYPE_PREFERENCE.length : index;
    };
    return rank(a) - rank(b);
  });
  return keys;
}
