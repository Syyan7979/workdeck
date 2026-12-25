/**
 * Real connection status for persisted hosts (never a fake green):
 * probed on demand through the TargetRunner with a short timeout and
 * cached briefly. `connected` only after a real `runTarget(host, ['true'])`
 * succeeds; auth failures report `disconnected`; timeouts/unreachable
 * targets report `unknown`. The local host is the machine running this
 * service, so it is genuinely `connected`.
 *
 * Also caches each ssh host's `$HOME` (probed once per host, refreshed
 * every few minutes) for `~` expansion on browse/probe endpoints.
 */
import { HOST_AUTH_KINDS, type ConnectionState, type Host, type HostAuthKind } from '@workdeck/shared';
import type { Host as HostRow } from '@workdeck/database';
import { classifySshFailure, runTarget, targetHostOf } from './runner.js';
import { resolveTargetHome } from './fsops.js';

interface StatusCacheEntry {
  value: ConnectionState;
  expiresAt: number;
}

interface HomeCacheEntry {
  value: string;
  expiresAt: number;
}

const STATUS_TTL_MS = 10_000;
const HOME_TTL_MS = 5 * 60_000;
const STATUS_PROBE_TIMEOUT_MS = 6_000;

export class HostStatusCache {
  private readonly statusTtlMs: number;
  private readonly status = new Map<string, StatusCacheEntry>();
  private readonly homes = new Map<string, HomeCacheEntry>();
  private readonly inflight = new Map<string, Promise<ConnectionState>>();
  /** Bumped on invalidate so pre-invalidation probes never repopulate. */
  private readonly generations = new Map<string, number>();

  constructor(options: { ttlMs?: number } = {}) {
    this.statusTtlMs = options.ttlMs ?? STATUS_TTL_MS;
  }

  /**
   * Drop cached status + home + inflight probe for a host. Any host target
   * edit or reconnect lifecycle change invalidates both caches and bumps the
   * generation so an in-flight probe for the old target cannot repopulate the
   * cache with stale connected/disconnected/home values.
   */
  invalidate(hostId: string): void {
    this.status.delete(hostId);
    this.homes.delete(hostId);
    this.inflight.delete(hostId);
    this.generations.set(hostId, (this.generations.get(hostId) ?? 0) + 1);
  }

  /** Live status of a persisted host row (probed, briefly cached). */
  async statusOf(host: HostRow, dataDir: string): Promise<ConnectionState> {
    if (host.kind === 'local') return 'connected';
    if (!host.workdeckAccessEnabled) {
      this.invalidate(host.id);
      return 'disconnected';
    }
    const cached = this.status.get(host.id);
    if (cached !== undefined && cached.expiresAt > Date.now()) return cached.value;
    const pending = this.inflight.get(host.id);
    if (pending !== undefined) return pending;

    const generation = this.generations.get(host.id) ?? 0;
    const probe = (async (): Promise<ConnectionState> => {
      try {
        const result = await runTarget(targetHostOf(host), ['true'], {
          dataDir,
          timeoutMs: STATUS_PROBE_TIMEOUT_MS,
          control: true,
        });
        const value: ConnectionState =
          result.code === 0 ? 'connected' : statusForFailure(classifySshFailure(result));
        if ((this.generations.get(host.id) ?? 0) === generation) {
          this.status.set(host.id, { value, expiresAt: Date.now() + this.statusTtlMs });
        }
        return value;
      } catch {
        const value: ConnectionState = 'unknown';
        if ((this.generations.get(host.id) ?? 0) === generation) {
          this.status.set(host.id, { value, expiresAt: Date.now() + this.statusTtlMs });
        }
        return value;
      } finally {
        if ((this.generations.get(host.id) ?? 0) === generation) {
          this.inflight.delete(host.id);
        }
      }
    })();
    this.inflight.set(host.id, probe);
    return probe;
  }

  /** The target's home directory (local: backend home; ssh: `$HOME` probe). */
  async homeOf(host: HostRow, dataDir: string): Promise<string> {
    if (host.kind === 'ssh' && !host.workdeckAccessEnabled) {
      return resolveTargetHome(targetHostOf(host), dataDir);
    }
    const cached = this.homes.get(host.id);
    if (cached !== undefined && cached.expiresAt > Date.now()) return cached.value;
    const generation = this.generations.get(host.id) ?? 0;
    const value = await resolveTargetHome(targetHostOf(host), dataDir);
    if ((this.generations.get(host.id) ?? 0) === generation) {
      this.homes.set(host.id, { value, expiresAt: Date.now() + HOME_TTL_MS });
    }
    return value;
  }
}

function statusForFailure(kind: string): ConnectionState {
  if (kind === 'auth' || kind === 'host_key_changed' || kind === 'host_key_untrusted') {
    return 'disconnected';
  }
  return 'unknown';
}

/**
 * Host DTO for an ssh row: the STORED identity (never a live observation
 * beyond the probed connection state the caller supplies).
 */
export function toSshHostDTO(row: HostRow, connection: ConnectionState): Host {
  const dto: Host = {
    id: row.id,
    kind: 'ssh',
    label: row.label,
    connection,
    workdeckAccessEnabled: row.kind === 'local' || row.workdeckAccessEnabled,
  };
  if (row.hostname !== null) dto.hostname = row.hostname;
  if (row.port !== null) dto.port = row.port;
  if (row.username !== null) dto.username = row.username;
  if (row.authKind !== null && HOST_AUTH_KINDS.includes(row.authKind as HostAuthKind)) {
    dto.authKind = row.authKind as HostAuthKind;
  }
  return dto;
}
