/**
 * Graceful shutdown wiring for the standalone server entrypoint.
 *
 * systemd (`Restart=on-failure`) delivers SIGTERM on stop/restart; SIGINT is
 * the interactive Ctrl-C equivalent. Both request `app.close()`, which runs
 * the registered onClose hooks in registration order — SQLite close, tmux
 * manager disposal, connection-draft disposal — so PTYs, tmux sockets and
 * the database never tear down abruptly. A bounded timeout (default 10s,
 * WORKDECK_SHUTDOWN_TIMEOUT_MS) forces a truthful failure exit if a hook
 * hangs: a clean stop always exits 0 and only a real failure/timeout exits 1.
 */
import type { FastifyInstance } from 'fastify';

export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
const MAX_SHUTDOWN_TIMEOUT_MS = 60_000;

export interface GracefulShutdownOptions {
  /** Signals that request a graceful stop; defaults to SIGTERM and SIGINT. */
  signals?: readonly NodeJS.Signals[];
  /** Bound on app.close(); defaults to WORKDECK_SHUTDOWN_TIMEOUT_MS or 10s. */
  timeoutMs?: number;
  /** Exit hook; defaults to process.exit. Injectable for deterministic tests. */
  exit?: (code: number) => void;
}

export interface GracefulShutdownHandle {
  /** Resolves with the exit status the process would take. */
  done: Promise<0 | 1>;
  /** Removes the installed signal handlers (tests only). */
  dispose: () => void;
}

/** WORKDECK_SHUTDOWN_TIMEOUT_MS parsing: positive, capped at 60s, else default. */
export function resolveShutdownTimeoutMs(raw: string | undefined): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_SHUTDOWN_TIMEOUT_MS;
  return Math.min(value, MAX_SHUTDOWN_TIMEOUT_MS);
}

export function registerGracefulShutdown(
  app: FastifyInstance,
  options: GracefulShutdownOptions = {},
): GracefulShutdownHandle {
  const signals = options.signals ?? (['SIGTERM', 'SIGINT'] as const);
  const timeoutMs = options.timeoutMs ?? resolveShutdownTimeoutMs(process.env['WORKDECK_SHUTDOWN_TIMEOUT_MS']);
  const exit = options.exit ?? ((code: number): void => { process.exit(code); });

  let timer: NodeJS.Timeout | undefined;
  let settled = false;
  let resolveDone!: (code: 0 | 1) => void;
  const done = new Promise<0 | 1>((resolve) => {
    resolveDone = resolve;
  });

  /** Record the truthful exit status exactly once (close/timeout race). */
  const finish = (code: 0 | 1): void => {
    if (settled) return;
    settled = true;
    if (timer !== undefined) clearTimeout(timer);
    resolveDone(code);
    exit(code);
  };

  const stop = (signal: NodeJS.Signals): void => {
    app.log.info({ signal }, 'graceful shutdown requested');
    timer = setTimeout(() => {
      app.log.error({ signal, timeoutMs }, 'graceful shutdown timed out; exiting uncleanly');
      finish(1);
    }, timeoutMs);
    app.close().then(
      () => {
        app.log.info({ signal }, 'graceful shutdown complete');
        finish(0);
      },
      (error: unknown) => {
        app.log.error({ err: error, signal }, 'graceful shutdown failed');
        finish(1);
      },
    );
  };

  const handlers = new Map<NodeJS.Signals, () => void>();
  for (const signal of signals) {
    const handler = (): void => {
      stop(signal);
    };
    handlers.set(signal, handler);
    process.on(signal, handler);
  }

  return {
    done,
    dispose() {
      for (const [signal, handler] of handlers) process.removeListener(signal, handler);
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}
