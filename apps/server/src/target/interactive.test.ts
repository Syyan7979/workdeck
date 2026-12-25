import type { IPty } from 'node-pty';
import { describe, expect, it } from 'vitest';
import { watchInteractiveSsh } from './interactive.js';

function fakePty(): {
  pty: IPty;
  data: (chunk: string) => void;
  exit: (exitCode: number) => void;
  writes: string[];
} {
  let onData: ((chunk: string) => void) | undefined;
  let onExit: ((event: { exitCode: number; signal: number }) => void) | undefined;
  const writes: string[] = [];
  const pty = {
    onData(callback: (chunk: string) => void) {
      onData = callback;
      return { dispose: () => undefined };
    },
    onExit(callback: (event: { exitCode: number; signal: number }) => void) {
      onExit = callback;
      return { dispose: () => undefined };
    },
    write(value: string) {
      writes.push(value);
    },
    kill() {},
  } as unknown as IPty;
  return {
    pty,
    data: (chunk) => onData?.(chunk),
    exit: (exitCode) => onExit?.({ exitCode, signal: 0 }),
    writes,
  };
}

describe('interactive SSH password prompts', () => {
  it('surfaces a password challenge signal, writes the ephemeral answer, and reports success', async () => {
    const fake = fakePty();
    const handle = watchInteractiveSsh(fake.pty);
    const pending = handle.next(1_000);
    fake.data("ian@devbox's password: ");

    const challenge = await pending;
    expect(challenge).toEqual({
      type: 'prompt',
      kind: 'password',
      prompt: "ian@devbox's password:",
    });

    const authenticated = handle.next(1_000);
    const password = 'fixture-password-not-for-storage';
    handle.answer(password);
    expect(fake.writes).toEqual([`${password}\r`]);
    fake.exit(0);
    expect(await authenticated).toEqual({ type: 'success', reason: 'unknown' });
    expect(JSON.stringify(challenge)).not.toContain(password);
  });

  it('keeps a rejected password distinct from connection success', async () => {
    const fake = fakePty();
    const handle = watchInteractiveSsh(fake.pty);
    const pending = handle.next(1_000);
    fake.data("ian@devbox's password: ");
    await pending;

    const result = handle.next(1_000);
    handle.answer('wrong-fixture-password');
    fake.data('Permission denied, please try again.\r\n');
    fake.exit(255);
    expect(await result).toEqual({ type: 'failure', reason: 'auth' });
  });
});
