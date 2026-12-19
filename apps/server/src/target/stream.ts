/**
 * Binary-safe process helpers for artifact transport.
 *
 * `runTarget` (./runner.ts) buffers UTF-8 output and is right for small
 * probes. Artifact downloads, previews and archive source streams need raw
 * bytes with backpressure, explicit timeout/cancellation and bounded stderr
 * capture, so this module spawns the same strict OpenSSH/local argv directly
 * and exposes stdout as a stream. Every remote invocation uses
 * `sshTargetArgs` (managed known_hosts + StrictHostKeyChecking=yes + quoted
 * remote argv) — never a shell string built from user input.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { PassThrough, type Readable } from 'node:stream';
import { sshTargetArgs, type TargetHost } from './runner.js';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_STDERR = 64 * 1024;
const KILL_GRACE_MS = 500;

export interface TargetProcessOptions {
  /** Workdeck data dir (managed known_hosts + control sockets). */
  dataDir: string;
  /** Local working directory; ignored for ssh targets. */
  cwd?: string;
  /** Extra environment for local children; ignored for ssh targets. */
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Ride the managed ControlMaster socket (default true). */
  control?: boolean;
  maxStderrBytes?: number;
  signal?: AbortSignal;
}

export interface TargetProcessResult {
  code: number;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  spawnError?: Error;
}

export interface TargetProcessHandle {
  readonly stdout: Readable | null;
  readonly result: Promise<TargetProcessResult>;
  kill(): void;
  abort(): void;
}

function appendBounded(chunks: Buffer[], chunk: Buffer, state: { bytes: number }, max: number): void {
  if (state.bytes >= max) return;
  const room = max - state.bytes;
  const piece = chunk.length > room ? chunk.subarray(0, room) : chunk;
  chunks.push(piece);
  state.bytes += piece.length;
}

function killChild(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  } catch {
    // Process already exited.
  }
}

/**
 * Spawn an explicit argv on a local or ssh target. Never rejects: spawn
 * failures (for example a missing binary) resolve with code 127 and
 * `spawnError`, so streaming callers can abort instead of hanging.
 */
export function spawnTargetProcess(
  host: TargetHost,
  argv: string[],
  options: TargetProcessOptions,
): TargetProcessHandle {
  if (argv.length === 0 || typeof argv[0] !== 'string' || argv[0] === '') {
    throw new Error('argv must be a non-empty explicit vector.');
  }
  const binary = host.kind === 'ssh' ? 'ssh' : argv[0];
  const args =
    host.kind === 'ssh'
      ? sshTargetArgs(host, argv, {
          dataDir: options.dataDir,
          control: options.control !== false,
          batch: true,
        }).slice(1)
      : argv.slice(1);
  const child = spawn(binary, args, {
    ...(host.kind === 'local'
      ? {
          ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
          ...(options.env !== undefined ? { env: options.env } : {}),
        }
      : {}),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const maxStderr = options.maxStderrBytes ?? DEFAULT_MAX_STDERR;
  const stderrChunks: Buffer[] = [];
  const stderrState = { bytes: 0 };
  child.stderr?.on('data', (chunk: Buffer) => appendBounded(stderrChunks, chunk, stderrState, maxStderr));
  child.stderr?.on('error', () => undefined);

  let timedOut = false;
  let aborted = false;
  let settled = false;
  let killTimer: NodeJS.Timeout | undefined;

  const kill = (): void => {
    killChild(child, 'SIGTERM');
    killTimer = setTimeout(() => killChild(child, 'SIGKILL'), KILL_GRACE_MS);
    killTimer.unref();
  };

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timeout = setTimeout(() => {
    timedOut = true;
    kill();
  }, timeoutMs);
  timeout.unref();

  const onAbort = (): void => {
    aborted = true;
    kill();
  };
  if (options.signal !== undefined) {
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener('abort', onAbort, { once: true });
  }

  const result = new Promise<TargetProcessResult>((resolve) => {
    const finish = (code: number, spawnError?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (killTimer !== undefined) clearTimeout(killTimer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve({
        code: timedOut ? 124 : code,
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        aborted,
        ...(spawnError !== undefined ? { spawnError } : {}),
      });
    };
    child.once('error', (error: Error) => {
      // Destroy stdout with the same error so a reader cannot observe a
      // silent successful end for a command that never started.
      if (child.stdout !== null && !child.stdout.destroyed) child.stdout.destroy(error);
      finish(127, error);
    });
    child.once('close', (code) => {
      finish(code ?? 1);
    });
  });

  return {
    stdout: child.stdout,
    result,
    kill,
    abort: () => {
      aborted = true;
      kill();
    },
  };
}

export interface CaptureTargetOptions extends TargetProcessOptions {
  /** Hard cap on captured stdout; exceeding it kills the command. */
  maxBytes: number;
}

export interface CaptureTargetResult {
  code: number;
  stdout: Buffer;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  overflow: boolean;
  spawnError?: Error;
}

/** Run an argv and capture bounded raw stdout bytes (for stat/scan/range). */
export async function captureTargetOutput(
  host: TargetHost,
  argv: string[],
  options: CaptureTargetOptions,
): Promise<CaptureTargetResult> {
  const handle = spawnTargetProcess(host, argv, options);
  const stdout = handle.stdout;
  const chunks: Buffer[] = [];
  let bytes = 0;
  let overflow = false;
  if (stdout !== null) {
    stdout.on('data', (chunk: Buffer) => {
      if (bytes + chunk.length > options.maxBytes) {
        const room = Math.max(0, options.maxBytes - bytes);
        if (room > 0) chunks.push(chunk.subarray(0, room));
        bytes = options.maxBytes + 1;
        overflow = true;
        handle.kill();
        return;
      }
      chunks.push(chunk);
      bytes += chunk.length;
    });
    stdout.on('error', () => undefined);
  }
  const result = await handle.result;
  return {
    code: result.code,
    stdout: Buffer.concat(chunks),
    stderr: result.stderr,
    timedOut: result.timedOut,
    aborted: result.aborted,
    overflow,
    ...(result.spawnError !== undefined ? { spawnError: result.spawnError } : {}),
  };
}

/**
 * Wrap a spawned process stdout so the readable does not end until the
 * process exits successfully. A non-zero/timeout/spawn failure destroys the
 * readable with an error instead of silently returning truncated bytes.
 */
export function readableFromProcess(
  handle: TargetProcessHandle,
  describeError: (result: TargetProcessResult) => Error,
): Readable {
  const out = new PassThrough();
  const stdout = handle.stdout;
  if (stdout === null) {
    out.destroy(new Error('Target process has no stdout.'));
    return out;
  }
  let finished = false;
  let ended = false;
  let result: TargetProcessResult | null = null;
  const failIfBad = (): boolean => {
    if (finished) return true;
    if (result === null) return false;
    if (result.spawnError !== undefined || result.code !== 0 || result.timedOut || result.aborted) {
      finished = true;
      out.destroy(describeError(result));
      return true;
    }
    return false;
  };
  const finishIfReady = (): void => {
    if (finished || !ended || result === null) return;
    if (failIfBad()) return;
    finished = true;
    out.end();
  };
  stdout.on('data', (chunk: Buffer) => {
    if (finished) return;
    if (!out.write(chunk)) stdout.pause();
  });
  out.on('drain', () => {
    if (!finished) stdout.resume();
  });
  stdout.on('error', (error: Error) => {
    if (finished) return;
    finished = true;
    out.destroy(error);
  });
  stdout.on('end', () => {
    ended = true;
    finishIfReady();
  });
  void handle.result.then((completed) => {
    result = completed;
    if (failIfBad()) return;
    if (!ended) stdout.resume();
    finishIfReady();
  });
  out.on('close', () => {
    if (!finished) {
      finished = true;
      handle.kill();
    }
  });
  return out;
}
