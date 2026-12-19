/**
 * Graceful-shutdown tests for the standalone entrypoint wiring
 * (apps/server/src/index.ts + shutdown.ts).
 *
 * Real Fastify instances, real signal delivery (SIGUSR2 keeps the vitest
 * process's own SIGTERM/SIGINT handling untouched) and an injected exit hook
 * that records the status the process would take. Covers: clean stop → 0,
 * close-hook failure → 1, hung hook → bounded timeout → 1, and the
 * WORKDECK_SHUTDOWN_TIMEOUT_MS resolution.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createApp } from './app.js';
import {
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  registerGracefulShutdown,
  resolveShutdownTimeoutMs,
  type GracefulShutdownHandle,
} from './shutdown.js';

const TEMP_ROOT = '/tmp/opencode';
fs.mkdirSync(TEMP_ROOT, { recursive: true });

const dirs: string[] = [];
const apps: FastifyInstance[] = [];
const handles: GracefulShutdownHandle[] = [];

/** SIGUSR2 keeps the test runner's own SIGTERM/SIGINT handlers untouched. */
const TEST_SIGNAL: NodeJS.Signals = 'SIGUSR2';

async function buildApp(): Promise<FastifyInstance> {
  const dir = fs.mkdtempSync(path.join(TEMP_ROOT, 'workdeck-shutdown-'));
  dirs.push(dir);
  const app = await createApp({
    logger: false,
    dbPath: path.join(dir, 'workdeck.sqlite'),
    sessionSecret: 'shutdown-test-secret',
  });
  apps.push(app);
  return app;
}

afterEach(async () => {
  for (const handle of handles.splice(0)) handle.dispose();
  for (const app of apps.splice(0)) {
    // One clean close; already-closed instances resolve immediately.
    try {
      await app.close();
    } catch {
      // A close already ran via the signal path; nothing to assert here.
    }
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('resolveShutdownTimeoutMs', () => {
  it('defaults to 10s and only accepts positive bounded values', () => {
    expect(resolveShutdownTimeoutMs(undefined)).toBe(DEFAULT_SHUTDOWN_TIMEOUT_MS);
    expect(resolveShutdownTimeoutMs('')).toBe(DEFAULT_SHUTDOWN_TIMEOUT_MS);
    expect(resolveShutdownTimeoutMs('not-a-number')).toBe(DEFAULT_SHUTDOWN_TIMEOUT_MS);
    expect(resolveShutdownTimeoutMs('0')).toBe(DEFAULT_SHUTDOWN_TIMEOUT_MS);
    expect(resolveShutdownTimeoutMs('-5')).toBe(DEFAULT_SHUTDOWN_TIMEOUT_MS);
    expect(resolveShutdownTimeoutMs('250')).toBe(250);
    expect(resolveShutdownTimeoutMs('999999999')).toBe(60_000);
  });
});

describe('graceful shutdown', () => {
  it('SIGTERM-style signal closes the app through onClose hooks and exits 0', async () => {
    const app = await buildApp();
    let hookRan = false;
    app.addHook('onClose', async () => {
      hookRan = true;
    });
    const exitCodes: number[] = [];
    const handle = registerGracefulShutdown(app, {
      signals: [TEST_SIGNAL],
      timeoutMs: 5_000,
      exit: (code) => {
        exitCodes.push(code);
      },
    });
    handles.push(handle);

    process.kill(process.pid, TEST_SIGNAL);
    expect(await handle.done).toBe(0);
    expect(exitCodes).toEqual([0]);
    expect(hookRan).toBe(true);
  });

  it('reports a truthful exit status 1 when an onClose hook fails', async () => {
    const app = await buildApp();
    app.addHook('onClose', async () => {
      throw new Error('simulated teardown failure');
    });
    const exitCodes: number[] = [];
    const handle = registerGracefulShutdown(app, {
      signals: [TEST_SIGNAL],
      timeoutMs: 5_000,
      exit: (code) => {
        exitCodes.push(code);
      },
    });
    handles.push(handle);

    process.kill(process.pid, TEST_SIGNAL);
    expect(await handle.done).toBe(1);
    expect(exitCodes).toEqual([1]);
  });

  it('forces exit 1 when app.close() hangs past the bounded timeout', async () => {
    const app = await buildApp();
    let hookStarted = false;
    app.addHook('onClose', async () => {
      hookStarted = true;
      // Hangs past the 50ms bound, then resolves so teardown can finish.
      await new Promise((resolve) => {
        setTimeout(resolve, 400);
      });
    });
    const exitCodes: number[] = [];
    const handle = registerGracefulShutdown(app, {
      signals: [TEST_SIGNAL],
      timeoutMs: 50,
      exit: (code) => {
        exitCodes.push(code);
      },
    });
    handles.push(handle);

    process.kill(process.pid, TEST_SIGNAL);
    expect(await handle.done).toBe(1);
    expect(exitCodes).toEqual([1]);
    // The late close() completion must not flip the recorded status.
    expect(await handle.done).toBe(1);
    expect(hookStarted).toBe(true);
    // Let the hung hook finish before afterEach closes the app again.
    await new Promise((resolve) => {
      setTimeout(resolve, 450);
    });
  });

  it('resolves WORKDECK_SHUTDOWN_TIMEOUT_MS when no explicit bound is given', async () => {
    const previous = process.env['WORKDECK_SHUTDOWN_TIMEOUT_MS'];
    process.env['WORKDECK_SHUTDOWN_TIMEOUT_MS'] = '150';
    try {
      const app = await buildApp();
      app.addHook('onClose', async () => {
        await new Promise((resolve) => {
          setTimeout(resolve, 500);
        });
      });
      const exitCodes: number[] = [];
      const handle = registerGracefulShutdown(app, {
        signals: [TEST_SIGNAL],
        exit: (code) => {
          exitCodes.push(code);
        },
      });
      handles.push(handle);

      process.kill(process.pid, TEST_SIGNAL);
      expect(await handle.done).toBe(1);
      expect(exitCodes).toEqual([1]);
      await new Promise((resolve) => {
        setTimeout(resolve, 550);
      });
    } finally {
      if (previous === undefined) delete process.env['WORKDECK_SHUTDOWN_TIMEOUT_MS'];
      else process.env['WORKDECK_SHUTDOWN_TIMEOUT_MS'] = previous;
    }
  });
});
