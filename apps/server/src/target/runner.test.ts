import { describe, expect, it } from 'vitest';
import { ERROR_CODES } from '@workdeck/shared';
import { controlPathFor, sshTargetArgs, targetHostOf } from './runner.js';

describe('sshTargetArgs', () => {
  it('uses only the managed known_hosts file and requires strict host checking', () => {
    const args = sshTargetArgs(
      { kind: 'ssh', hostname: 'example.test', port: 22, username: 'workdeck' },
      ['true'],
      { dataDir: '/workdeck-data' },
    );
    const options = args.flatMap((arg, index) => (arg === '-o' ? [args[index + 1]] : []));

    expect(options).toContain('UserKnownHostsFile=/workdeck-data/known_hosts');
    expect(options).toContain('GlobalKnownHostsFile=/dev/null');
    expect(options).toContain('StrictHostKeyChecking=yes');
  });

  it('derives the ControlPath from host, port, username and authKind', () => {
    const base = {
      kind: 'ssh' as const,
      hostname: 'example.test',
      port: 22,
      username: 'workdeck',
      authKind: 'key',
    };
    const pathFor = (value: typeof base) => controlPathFor('/workdeck-data', value);
    expect(pathFor(base)).toBe(pathFor({ ...base }));
    expect(pathFor({ ...base, authKind: 'password' })).not.toBe(pathFor(base));
    expect(pathFor({ ...base, username: 'other' })).not.toBe(pathFor(base));
    expect(pathFor({ ...base, port: 2222 })).not.toBe(pathFor(base));
    expect(pathFor({ ...base, hostname: 'other.test' })).not.toBe(pathFor(base));

    const args = sshTargetArgs(base, ['true'], { dataDir: '/workdeck-data' });
    expect(args).toContain(`ControlPath=${pathFor(base)}`);
  });

  it('selects password authentication without weakening strict host-key checking', () => {
    const args = sshTargetArgs(
      {
        kind: 'ssh',
        hostname: 'example.test',
        port: 22,
        username: 'workdeck',
        authKind: 'password',
      },
      ['true'],
      { dataDir: '/workdeck-data', batch: false },
    );
    const options = args.flatMap((arg, index) => (arg === '-o' ? [args[index + 1]] : []));

    expect(options).toContain('PreferredAuthentications=password');
    expect(options).toContain('PubkeyAuthentication=no');
    expect(options).toContain('StrictHostKeyChecking=yes');
    expect(options).not.toContain('StrictHostKeyChecking=no');
  });

  it('gates persisted disabled or missing access context but permits draft targets', () => {
    const persisted = targetHostOf({
      id: 'host-1',
      kind: 'ssh',
      hostname: 'example.test',
      port: 22,
      username: 'workdeck',
      workdeckAccessEnabled: false,
      workdeckAccessGeneration: 3,
    });
    expect(persisted).toMatchObject({
      hostId: 'host-1',
      workdeckAccessEnabled: false,
      workdeckAccessGeneration: 3,
    });
    const missingAccess = {
      kind: 'ssh' as const,
      hostId: 'host-1',
      workdeckAccessGeneration: 3,
      hostname: 'example.test',
      port: 22,
      username: 'workdeck',
    };
    for (const host of [persisted, missingAccess]) {
      expect(() => sshTargetArgs(host, ['true'], { dataDir: '/workdeck-data' })).toThrowError(
        expect.objectContaining({ code: ERROR_CODES.HOST_ACCESS_DISABLED, status: 409 }),
      );
    }
    expect(() =>
      sshTargetArgs(
        { kind: 'ssh', hostname: 'example.test', port: 22, username: 'workdeck' },
        ['true'],
        { dataDir: '/workdeck-data' },
      ),
    ).not.toThrow();
  });

  it('normalizes SQLite host access fields and uses the joined host id', () => {
    const host = targetHostOf({
      id: 'terminal-1',
      hostId: 'host-1',
      kind: 'ssh',
      hostname: 'example.test',
      port: 22,
      username: 'workdeck',
      workdeckAccessEnabled: 1,
      workdeckAccessGeneration: 4,
    });

    expect(host).toMatchObject({
      hostId: 'host-1',
      workdeckAccessEnabled: true,
      workdeckAccessGeneration: 4,
    });
    expect(() => sshTargetArgs(host, ['true'], { dataDir: '/workdeck-data' })).not.toThrow();

    const disabled = targetHostOf({
      kind: 'ssh',
      hostname: 'example.test',
      port: 22,
      username: 'workdeck',
      workdeckAccessEnabled: 0,
    });
    expect(disabled.workdeckAccessEnabled).toBe(false);
  });
});
