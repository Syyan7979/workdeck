import { describe, expect, it } from 'vitest';
import { controlPathFor, sshTargetArgs } from './runner.js';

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
});
