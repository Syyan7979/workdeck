import { describe, expect, it } from 'vitest';
import { sshTargetArgs } from './runner.js';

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
});
