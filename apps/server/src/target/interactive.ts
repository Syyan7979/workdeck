/**
 * Interactive ssh authentication over a real node-pty — the machinery behind
 * the ephemeral `key_passphrase` / `password` challenges.
 *
 * The ssh client is spawned WITHOUT BatchMode (so it really prompts) and
 * without SSH_ASKPASS — the passphrase/password prompt is genuinely watched
 * on the PTY stream and answered by writing to the PTY. The typed value
 * lives only in the draft's memory, never in a log, file or the database.
 *
 * The session runs a fixed remote command (`true`) so auth success is the
 * process exiting 0; the ControlMaster socket established by this session
 * (ControlPersist) then carries later BatchMode traffic for the draft.
 */
import { spawn, type IPty } from 'node-pty';
import { sshTargetArgs, type TargetHost } from './runner.js';

export type InteractivePromptKind = 'key_passphrase' | 'password';

export type InteractiveEvent =
  | { type: 'prompt'; kind: InteractivePromptKind; prompt: string }
  | { type: 'success' }
  | { type: 'failure'; reason: 'auth' | 'host_key_changed' | 'timeout' | 'unknown' };

const PROMPT_PASSPHRASE = /Enter passphrase for key [^:\r\n]*:\s*$/;
const PROMPT_PASSWORD = /password:\s*$/i;

/** Detect an auth prompt at the current end of the PTY stream. */
function detectPrompt(buffer: string): { kind: InteractivePromptKind; prompt: string } | null {
  const tail = buffer.slice(buffer.lastIndexOf('\n') + 1).trim();
  if (tail === '') return null;
  if (PROMPT_PASSPHRASE.test(tail)) {
    return { kind: 'key_passphrase', prompt: tail };
  }
  if (PROMPT_PASSWORD.test(tail) && !/passphrase/i.test(tail)) {
    return { kind: 'password', prompt: tail };
  }
  return null;
}

/**
 * One watched ssh session. `next()` resolves once per prompt/outcome; the
 * caller writes answers with `answer()`. `cancel()` kills the PTY.
 */
export interface InteractiveSshHandle {
  next(timeoutMs: number): Promise<InteractiveEvent>;
  answer(value: string): void;
  cancel(): void;
}

export function beginInteractiveSsh(
  host: TargetHost,
  dataDir: string,
  remoteArgv: string[],
): InteractiveSshHandle {
  // sshTargetArgs includes the binary name; node-pty wants the args only.
  const args = sshTargetArgs(host, remoteArgv, { dataDir, batch: false, control: true }).slice(1);
  const pty: IPty = spawn('ssh', args, {
    name: 'xterm-256color',
    cols: 80,
    rows: 24,
    cwd: process.cwd(),
    env: { ...process.env, TERM: 'xterm-256color' },
  });

  return watchInteractiveSsh(pty);
}

/** Watch one PTY transport; exported for focused tests with a fake PTY. */
export function watchInteractiveSsh(pty: IPty): InteractiveSshHandle {
  let buffer = '';
  let allOutput = '';
  let ended: InteractiveEvent | null = null;
  let waiter: ((event: InteractiveEvent) => void) | null = null;
  let timer: NodeJS.Timeout | null = null;

  const deliver = (event: InteractiveEvent): void => {
    ended = event.type === 'success' || event.type === 'failure' ? event : ended;
    const resolve = waiter;
    waiter = null;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    resolve?.(event);
  };

  pty.onData((chunk: string) => {
    if (ended !== null) return;
    buffer += chunk;
    allOutput += chunk;
    const prompt = detectPrompt(buffer);
    if (prompt !== null) {
      buffer = '';
      deliver({ type: 'prompt', kind: prompt.kind, prompt: prompt.prompt });
    }
  });

  pty.onExit(({ exitCode }: { exitCode: number }) => {
    if (ended !== null) return;
    let reason: 'auth' | 'host_key_changed' | 'unknown' = 'unknown';
    if (/REMOTE HOST IDENTIFICATION HAS CHANGED/.test(allOutput)) reason = 'host_key_changed';
    else if (/Permission denied/.test(allOutput)) reason = 'auth';
    buffer = '';
    deliver({ type: exitCode === 0 ? 'success' : 'failure', reason });
  });

  return {
    next(timeoutMs: number): Promise<InteractiveEvent> {
      if (ended !== null) return Promise.resolve(ended);
      const prompt = detectPrompt(buffer);
      if (prompt !== null) {
        buffer = '';
        return Promise.resolve({ type: 'prompt', kind: prompt.kind, prompt: prompt.prompt });
      }
      return new Promise((resolve) => {
        waiter = resolve;
        timer = setTimeout(() => {
          timer = null;
          const hadWaiter = waiter !== null;
          waiter = null;
          ended = { type: 'failure', reason: 'timeout' };
          try {
            pty.kill();
          } catch {
            // already gone
          }
          if (hadWaiter) resolve({ type: 'failure', reason: 'timeout' });
        }, timeoutMs);
      });
    },
    answer(value: string): void {
      buffer = '';
      pty.write(`${value}\r`);
    },
    cancel(): void {
      if (ended !== null) return;
      ended = { type: 'failure', reason: 'unknown' };
      if (timer !== null) clearTimeout(timer);
      timer = null;
      try {
        pty.kill();
      } catch {
        // already gone
      }
    },
  };
}
