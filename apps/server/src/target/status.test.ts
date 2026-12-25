import os from 'node:os';
import { describe, expect, it } from 'vitest';
import type { Host as HostRow } from '@workdeck/database';
import { HostStatusCache, toSshHostDTO } from './status.js';

const now = new Date().toISOString();

function hostRow(overrides: Partial<HostRow> = {}): HostRow {
  return {
    id: 'host-1',
    kind: 'ssh',
    label: 'user@example.test',
    hostname: 'example.test',
    port: 22,
    username: 'user',
    authKind: 'key',
    credentialRef: null,
    trustedHostKeyRef: null,
    workdeckAccessEnabled: true,
    workdeckAccessGeneration: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('HostStatusCache invalidation', () => {
  it('reports disabled SSH hosts disconnected without probing status or home', async () => {
    const cache = new HostStatusCache();
    const disabled = hostRow({ workdeckAccessEnabled: false });
    await expect(cache.statusOf(disabled, '/missing')).resolves.toBe('disconnected');
    await expect(cache.homeOf(disabled, '/missing')).rejects.toMatchObject({
      code: 'HOST_ACCESS_DISABLED',
      status: 409,
    });
  });

  it('clears both cached status and cached home and bumps the generation', async () => {
    const cache = new HostStatusCache({ ttlMs: 60_000 });
    const localRow = hostRow({
      id: 'local-1',
      kind: 'local',
      label: 'Local machine',
      hostname: 'localhost',
      port: null,
      username: null,
      authKind: null,
    });
    expect(await cache.homeOf(localRow, '/tmp/opencode')).toBe(os.homedir());

    const internals = cache as unknown as {
      status: Map<string, { value: string; expiresAt: number }>;
      homes: Map<string, { value: string; expiresAt: number }>;
      generations: Map<string, number>;
    };
    expect(internals.homes.has('local-1')).toBe(true);
    internals.status.set('local-1', { value: 'connected', expiresAt: Date.now() + 60_000 });

    cache.invalidate('local-1');
    expect(internals.homes.has('local-1')).toBe(false);
    expect(internals.status.has('local-1')).toBe(false);
    expect(internals.generations.get('local-1')).toBe(1);
    cache.invalidate('local-1');
    expect(internals.generations.get('local-1')).toBe(2);
  });
});

describe('toSshHostDTO authKind', () => {
  it('exposes the stored non-secret authKind', () => {
    for (const authKind of ['config', 'key', 'agent', 'password'] as const) {
      const dto = toSshHostDTO(hostRow({ authKind }), 'unknown');
      expect(dto.authKind).toBe(authKind);
      expect(dto.connection).toBe('unknown');
      expect(dto.workdeckAccessEnabled).toBe(true);
      expect(dto).not.toHaveProperty('credentialRef');
    }
  });

  it('omits missing or invalid authKind values', () => {
    expect(toSshHostDTO(hostRow({ authKind: null }), 'unknown').authKind).toBeUndefined();
    expect(toSshHostDTO(hostRow({ authKind: 'not-a-kind' }), 'unknown').authKind).toBeUndefined();
  });

  it('serializes disabled access independently of observed connection state', () => {
    const dto = toSshHostDTO(hostRow({ workdeckAccessEnabled: false }), 'connected');
    expect(dto.connection).toBe('connected');
    expect(dto.workdeckAccessEnabled).toBe(false);
    expect(dto).not.toHaveProperty('workdeckAccessGeneration');
  });
});
