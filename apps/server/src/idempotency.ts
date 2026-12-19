/**
 * Idempotency-Key plumbing shared by the 202 Operation endpoints
 * (docs/API-CONTRACTS.md: use Idempotency-Key on create and restart, and —
 * by the same semantics — on stop and delete).
 *
 * A request fingerprint is the sha256 of a canonical JSON rendering
 * (recursively key-sorted, `undefined` dropped) of the operation's scope
 * and validated request. Same key + same fingerprint replays the recorded
 * operation; same key + different fingerprint is 409 IDEMPOTENCY_CONFLICT.
 * The operations.idempotency_key UNIQUE constraint backs the replay under
 * concurrency.
 */
import { createHash, randomUUID } from 'node:crypto';

export const IDEMPOTENCY_KEY_HEADER = 'idempotency-key';

/** Deterministic JSON serialization: recursively sorted object keys. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([keyA], [keyB]) => (keyA < keyB ? -1 : keyA > keyB ? 1 : 0))
    .map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`);
  return `{${entries.join(',')}}`;
}

/** sha256 of the canonicalized value — an operation's request fingerprint. */
export function fingerprintOf(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

/** Idempotency-Key header value, or a fresh UUID when absent. */
export function readIdempotencyKey(headerValue: string | string[] | undefined): string {
  const key = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  return typeof key === 'string' && key.length > 0 ? key : randomUUID();
}
