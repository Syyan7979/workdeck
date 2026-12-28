import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import type { LightMyRequestResponse } from 'fastify';
import WebSocket from 'ws';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { openSqlite, type WorkdeckSqlite } from '@workdeck/database';
import { createApp } from '../app.js';
import { issueAttachTicket } from './attachments.js';
import { HostAttachmentRegistry } from './host-attachment-registry.js';
import { TmuxManager, tmuxSessionName } from './manager.js';

/**
 * End-to-end /terminal-stream tests over the real wiring: REST ticket +
 * real HTTP listener + real `ws` clients + real node-pty attachments +
 * real tmux sessions. No mocks of tmux/pty/network/auth: since the auth
 * plugin landed, the suite logs in through POST /auth/login and GET
 * /auth/session and carries the real session cookie + CSRF token.
 *
 * The app logs into an in-memory capture so the G6 secrets-in-logs audit
 * can assert terminal bytes never reach the log stream.
 */
const SECRET = 'wd-test-session-secret';
const INITIAL_PASSWORD = 'wd-stream-test-password';

/** Synchronous in-memory pino destination. */
class LogCapture extends Writable {
  private readonly chunks: string[] = [];

  override _write(chunk: Buffer, _encoding: string, callback: (error?: Error | null) => void): void {
    this.chunks.push(chunk.toString('utf8'));
    callback();
  }

  text(): string {
    return this.chunks.join('');
  }
}

const logCapture = new LogCapture();

interface TrackedSocket {
  socket: WebSocket;
  frames: Array<{ type: string } & Record<string, unknown>>;
  output(): string;
  closeCode(): Promise<number>;
}

interface AuthedSession {
  cookieHeader: string;
  userId: string;
  csrfToken: string;
}

function absorbCookies(response: LightMyRequestResponse, jar: Map<string, string>): void {
  for (const cookie of response.cookies) {
    jar.set(cookie.name, cookie.value);
  }
}

function cookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
}

/** Real login flow: session cookie + CSRF double-submit token. */
async function login(app: FastifyInstance): Promise<AuthedSession> {
  const loginResponse = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { password: INITIAL_PASSWORD },
  });
  expect(loginResponse.statusCode).toBe(200);
  const jar = new Map<string, string>();
  absorbCookies(loginResponse, jar);
  const sessionResponse = await app.inject({
    method: 'GET',
    url: '/api/v1/auth/session',
    headers: { cookie: cookieHeader(jar) },
  });
  expect(sessionResponse.statusCode).toBe(200);
  absorbCookies(sessionResponse, jar);
  const body = sessionResponse.json() as { userId: string; csrfToken: string };
  return { cookieHeader: cookieHeader(jar), userId: body.userId, csrfToken: body.csrfToken };
}

const sockets: WebSocket[] = [];
let baseUrl: string;
let sqlite: WorkdeckSqlite;
let session: AuthedSession;
let projectId: string;
let localHostId: string;
let cwd: string;
let confPath: string;
let tempDir: string;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error('timed out waiting for terminal state');
    await sleep(25);
  }
}

/** Authenticated request headers for the ticket REST route. */
function authed(): Record<string, string> {
  return { cookie: session.cookieHeader, 'x-csrf-token': session.csrfToken };
}

function insertTerminal(terminalId: string): string {
  const now = new Date().toISOString();
  sqlite
    .prepare(
      `INSERT INTO terminals (id, project_id, name, directory_mode, cwd, runtime,
        tmux_session_name, desired_state, lifecycle, created_at, updated_at)
        VALUES (?, ?, 'fixture terminal', 'root', ?, 'shell', ?, 'running', 'active', ?, ?)`,
    )
    .run(terminalId, projectId, cwd, tmuxSessionName(terminalId), now, now);
  return terminalId;
}

interface TicketOptions {
  mode?: 'write' | 'observe';
  takeover?: boolean;
  cols?: number;
  rows?: number;
}

async function issueTicket(terminalId: string, options: TicketOptions = {}): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: `/api/v1/projects/${projectId}/terminals/${terminalId}/attach-ticket`,
    headers: authed(),
    payload: {
      cols: options.cols ?? 80,
      rows: options.rows ?? 24,
      mode: options.mode ?? 'write',
      takeover: options.takeover,
    },
  });
  expect(response.statusCode).toBe(200);
  return (response.json() as { ticket: string }).ticket;
}

let app: Awaited<ReturnType<typeof createApp>>;

function track(socket: WebSocket): TrackedSocket {
  const frames: TrackedSocket['frames'] = [];
  let output = '';
  let closeResolve!: (code: number) => void;
  const closePromise = new Promise<number>((resolve) => {
    closeResolve = resolve;
  });
  socket.on('message', (data: Buffer, isBinary: boolean) => {
    if (isBinary) {
      output += data.toString('utf8');
    } else {
      try {
        frames.push(JSON.parse(data.toString('utf8')) as TrackedSocket['frames'][number]);
      } catch {
        // malformed control frame; ignore
      }
    }
  });
  socket.on('close', (code: number) => {
    closeResolve(code);
  });
  return { socket, frames, output: () => output, closeCode: () => closePromise };
}

interface ConnectOptions {
  cookie?: string;
  origin?: string | null;
}

/** Open a real WS connection against the real listener. */
async function openWs(options: ConnectOptions = {}): Promise<TrackedSocket> {
  const socket = new WebSocket(baseUrl, {
    headers: options.cookie === undefined ? {} : { cookie: options.cookie },
    origin: options.origin === undefined
      ? baseUrl.replace(/^ws/, 'http').replace(/\/terminal-stream$/, '')
      : options.origin ?? undefined,
  });
  sockets.push(socket);
  const tracked = track(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', (error: Error) => reject(error));
  });
  return tracked;
}

async function attachWith(ticket: string, options: ConnectOptions = {}): Promise<TrackedSocket> {
  const tracked = await openWs({ cookie: session.cookieHeader, ...options });
  tracked.socket.send(JSON.stringify({ type: 'attach', ticket }));
  return tracked;
}

function sendBinary(tracked: TrackedSocket, data: string): void {
  tracked.socket.send(Buffer.from(data, 'utf8'), { binary: true });
}

async function readyWriter(tracked: TrackedSocket): Promise<void> {
  await waitUntil(() =>
    tracked.frames.some((frame) => frame.type === 'ready' && frame['writer'] === true),
  );
}

/** Direct tmux invocation, independent of the manager under test. */
function tmux(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      'tmux',
      ['-L', `wd-${projectId}`, '-f', confPath, ...args],
      { encoding: 'utf8' },
      (error, stdout, stderr) => {
        resolve({
          code: error === null ? 0 : ((error as { code?: number }).code ?? 1),
          stdout,
          stderr,
        });
      },
    );
  });
}

function hasSessionDirect(terminalId: string): Promise<boolean> {
  return tmux(['has-session', '-t', tmuxSessionName(terminalId)]).then((r) => r.code === 0);
}

function listSessionsDirect(): Promise<string[]> {
  return tmux(['list-sessions', '-F', '#{session_name}']).then((r) =>
    r.code === 0 ? r.stdout.split('\n').filter((l) => l !== '') : [],
  );
}

function sessionGrid(terminalId: string): Promise<string> {
  return tmux([
    'display-message',
    '-p',
    '-t',
    tmuxSessionName(terminalId),
    '#{window_width}x#{window_height}',
  ]).then((r) => r.stdout.trim());
}

beforeAll(async () => {
  fs.mkdirSync('/tmp/opencode', { recursive: true });
  tempDir = fs.mkdtempSync(path.join('/tmp/opencode', 'wd-stream-'));
  const tmuxTmpDir = fs.mkdtempSync(path.join(tempDir, 'tmux-'));
  cwd = fs.mkdtempSync(path.join(tempDir, 'cwd-'));

  process.env['WORKDECK_SESSION_SECRET'] = SECRET;
  process.env['WORKDECK_DATA_DIR'] = tempDir;
  const dbPath = path.join(tempDir, 'workdeck.sqlite');
  process.env['WORKDECK_DB_PATH'] = dbPath;
  // Isolate every tmux socket these tests create.
  process.env['TMUX_TMPDIR'] = tmuxTmpDir;
  confPath = path.join(tempDir, 'tmux.conf');

  // The merged createApp applies the migrations and ensures the local host
  // row at boot; fixture rows are inserted on a second sqlite handle
  // after. This suite drives real pty/tmux traffic, so the per-IP rate
  // limit is raised well above production's 30/min to keep the many
  // ticket + WS requests in one window honest but unhindered.
  app = await createApp({
    logger: { level: 'debug', stream: logCapture },
    dbPath,
    sessionSecret: SECRET,
    initialPassword: INITIAL_PASSWORD,
    rateLimitMax: 1000,
  });
  await app.ready();

  sqlite = openSqlite(dbPath);
  const host = sqlite.prepare('SELECT id FROM hosts').get() as { id: string } | undefined;
  if (host === undefined) {
    throw new Error('expected createApp to ensure the local host row');
  }
  localHostId = host.id;
  const now = new Date().toISOString();
  projectId = `proj-${randomUUID()}`;
  sqlite
    .prepare(
      `INSERT INTO projects (id, host_id, name, root_path, tmux_namespace, created_at, updated_at)
       VALUES (?, ?, 'stream fixture', ?, ?, ?, ?)`,
    )
    .run(projectId, host.id, cwd, `wd-${projectId}`, now, now);

  session = await login(app);

  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address() as AddressInfo;
  baseUrl = `ws://127.0.0.1:${address.port}/terminal-stream`;
});

afterEach(async () => {
  for (const socket of sockets) {
    if (socket.readyState === WebSocket.OPEN) socket.close(1000, 'test teardown');
  }
  sockets.length = 0;
  // Let the pty detach handlers run before killing the throwaway server.
  await sleep(150);
  await tmux(['kill-server']);
});

afterAll(async () => {
  sqlite.close();
  await app.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('/terminal-stream', () => {
  it('host registry closure kills only the local SSH attachment, not remote tmux', () => {
    const registry = new HostAttachmentRegistry();
    const closeSocket = vi.fn();
    const killLocalPty = vi.fn();
    const stopRemoteTmux = vi.fn();
    const unregister = registry.register('host-ssh-live', () => {
      closeSocket();
      killLocalPty();
    });

    expect(registry.closeByHost('host-ssh-live')).toBe(1);
    expect(closeSocket).toHaveBeenCalledOnce();
    expect(killLocalPty).toHaveBeenCalledOnce();
    expect(stopRemoteTmux).not.toHaveBeenCalled();
    unregister();
  });

  it('rejects a stale ticket after Stop without recreating the session', async () => {
    const terminalId = insertTerminal(`term-${randomUUID()}`);
    const ticket = await issueTicket(terminalId);
    sqlite.prepare("UPDATE terminals SET desired_state = 'stopped' WHERE id = ?").run(terminalId);
    const ensureSession = vi.spyOn(TmuxManager.prototype, 'ensureSession');
    const tracked = await attachWith(ticket);
    try {
      expect(await tracked.closeCode()).toBe(1008);
      expect(tracked.frames).toContainEqual({
        type: 'error',
        code: 'TERMINAL_STOPPED',
        message: 'Terminal is stopped.',
      });
      expect(ensureSession).not.toHaveBeenCalled();
    } finally {
      ensureSession.mockRestore();
    }
  });

  it('logs sanitized remote session failures and sends a terminal error frame', async () => {
    const terminalId = `term-${randomUUID()}`;
    insertTerminal(terminalId);
    const rawSecret = 'private-host-output-wd-secret';
    const rawName = 'credential-name-wd-secret';
    const rawCode = 'credential-code-wd-secret';
    const ensureRemoteSession = vi
      .spyOn(TmuxManager.prototype, 'ensureRemoteSession')
      .mockRejectedValue(Object.assign(new Error(rawSecret), { name: rawName, code: rawCode }));
    const ticket = issueAttachTicket({
      userId: session.userId,
      projectId,
      terminalId,
      cwd,
      host: { kind: 'ssh', hostname: 'host.example', port: 22, username: 'tester' },
      hostId: localHostId,
      workdeckAccessGeneration: 0,
      mode: 'write',
      takeover: false,
      cols: 80,
      rows: 24,
    }).ticket;
    const beforeLog = logCapture.text().length;
    const tracked = await attachWith(ticket);
    try {
      expect(await tracked.closeCode()).toBe(1011);
      expect(tracked.frames).toContainEqual({
        type: 'error',
        code: 'INTERNAL_ERROR',
        message: 'Terminal session could not be started.',
      });
      expect(tracked.frames.some((frame) => frame.type === 'ready')).toBe(false);
      const newLogs = logCapture.text().slice(beforeLog);
      expect(newLogs).toContain('terminal session setup failed');
      expect(newLogs).toContain(projectId);
      expect(newLogs).toContain(terminalId);
      expect(newLogs).toContain('ensure-remote-session');
      expect(newLogs).toContain('"failureKind":"other"');
      expect(newLogs).not.toContain(rawSecret);
      expect(newLogs).not.toContain(rawName);
      expect(newLogs).not.toContain(rawCode);
      expect(newLogs).not.toContain('host.example');
      expect(ensureRemoteSession).toHaveBeenCalledOnce();
    } finally {
      ensureRemoteSession.mockRestore();
    }
  });

  it.each([
    ['ENOENT', 'missing_executable'],
    ['EACCES', 'permission_denied'],
    ['EPERM', 'permission_denied'],
    ['ETIMEDOUT', 'timeout'],
    ['ECONNREFUSED', 'connection_refused'],
    ['EHOSTUNREACH', 'host_unreachable'],
    ['ENETUNREACH', 'network_unreachable'],
    ['ECONNRESET', 'connection_reset'],
    ['EPIPE', 'broken_pipe'],
  ])('maps known remote setup code %s to %s', async (code, failureKind) => {
    const terminalId = `term-${randomUUID()}`;
    insertTerminal(terminalId);
    const ensureRemoteSession = vi
      .spyOn(TmuxManager.prototype, 'ensureRemoteSession')
      .mockRejectedValue(Object.assign(new Error('not logged'), { code }));
    const ticket = issueAttachTicket({
      userId: session.userId,
      projectId,
      terminalId,
      cwd,
      host: { kind: 'ssh', hostname: 'host.example', port: 22, username: 'tester' },
      hostId: localHostId,
      workdeckAccessGeneration: 0,
      mode: 'write',
      takeover: false,
      cols: 80,
      rows: 24,
    }).ticket;
    const beforeLog = logCapture.text().length;
    const tracked = await attachWith(ticket);
    try {
      expect(await tracked.closeCode()).toBe(1011);
      expect(tracked.frames).toContainEqual({
        type: 'error',
        code: 'INTERNAL_ERROR',
        message: 'Terminal session could not be started.',
      });
      expect(logCapture.text().slice(beforeLog)).toContain(`"failureKind":"${failureKind}"`);
    } finally {
      ensureRemoteSession.mockRestore();
    }
  });

  it('attaches with a valid ticket and relays raw bytes', async () => {
    const terminalId = insertTerminal(`term-${randomUUID()}`);
    const ticket = await issueTicket(terminalId);
    const tracked = await attachWith(ticket);

    await readyWriter(tracked);
    const ready = tracked.frames.find((frame) => frame.type === 'ready');
    expect(ready).toMatchObject({ terminalId, writer: true, resync: 'redraw' });

    sendBinary(tracked, 'echo wd-g1-tmux-ok\n');
    await waitUntil(() => tracked.output().includes('wd-g1-tmux-ok'));

    tracked.socket.send(JSON.stringify({ type: 'ping' }));
    await waitUntil(() => tracked.frames.some((frame) => frame.type === 'pong'));
    tracked.socket.close(1000);
    await tracked.closeCode();
  }, 30_000);

  it('publishes terminal.updated when attach observes the process running', async () => {
    const terminalId = insertTerminal(`term-${randomUUID()}`);
    const publishEvent = vi.spyOn(app.activityPublisher, 'publishEvent');
    const tracked = await attachWith(await issueTicket(terminalId));

    try {
      await readyWriter(tracked);
      expect(publishEvent).toHaveBeenCalledWith('terminal.updated', projectId, {
        id: terminalId,
        projectId,
        process: 'running',
      });
    } finally {
      publishEvent.mockRestore();
    }
  }, 30_000);

  it('never logs terminal input/output bytes (G6 secrets-in-logs audit)', async () => {
    const terminalId = insertTerminal(`term-${randomUUID()}`);
    const ticket = await issueTicket(terminalId);
    const tracked = await attachWith(ticket);
    await readyWriter(tracked);

    // The marker travels through the WS as input, through the pty into tmux
    // and back as rendered output; the log capture proves none of the relay
    // paths ever write it to the log stream.
    const marker = 'wd-logsecret-marker-9f2b';
    sendBinary(tracked, `echo ${marker}\n`);
    await waitUntil(() => tracked.output().includes(marker));
    tracked.socket.close(1000);
    await tracked.closeCode();
    await sleep(200);
    expect(logCapture.text()).not.toContain(marker);
  }, 30_000);

  it('allows a same-origin connection when the Origin header is present', async () => {
    const terminalId = insertTerminal(`term-${randomUUID()}`);
    // Same origin as the listener's own host:port.
    const origin = baseUrl.replace(/^ws/, 'http').replace(/\/terminal-stream$/, '');
    const tracked = await attachWith(await issueTicket(terminalId), { origin });
    await readyWriter(tracked);
  }, 30_000);

  it('closes unauthenticated connections with 1008', async () => {
    const tracked = await openWs({});
    expect(await tracked.closeCode()).toBe(1008);
  }, 30_000);

  it('closes cross-origin connections with 1008', async () => {
    const terminalId = insertTerminal(`term-${randomUUID()}`);
    const ticket = await issueTicket(terminalId);
    const tracked = await attachWith(ticket, { origin: 'http://evil.example' });
    expect(await tracked.closeCode()).toBe(1008);
  }, 30_000);

  it('rejects a missing Origin before consuming the ticket or creating a session', async () => {
    const terminalId = insertTerminal(`term-${randomUUID()}`);
    const ticket = await issueTicket(terminalId);
    const tracked = await attachWith(ticket, { origin: null });
    expect(await tracked.closeCode()).toBe(1008);
    expect(await hasSessionDirect(terminalId)).toBe(false);

    const retry = await attachWith(ticket);
    await readyWriter(retry);
    expect(await hasSessionDirect(terminalId)).toBe(true);
  }, 30_000);

  it('rejects a non-attach first frame with 1008', async () => {
    const tracked = await openWs({ cookie: session.cookieHeader });
    tracked.socket.send(Buffer.from('not-json', 'utf8'), { binary: true });
    expect(await tracked.closeCode()).toBe(1008);
  }, 30_000);

  it('honors tickets exactly once (single-use)', async () => {
    const terminalId = insertTerminal(`term-${randomUUID()}`);
    const ticket = await issueTicket(terminalId);

    const first = await attachWith(ticket);
    await readyWriter(first);

    const second = await attachWith(ticket);
    await waitUntil(() =>
      second.frames.some((frame) => frame.type === 'error' && frame['code'] === 'AUTH_REQUIRED'),
    );
    expect(await second.closeCode()).toBe(1008);
  }, 30_000);

  it('rejects an expired ticket', async () => {
    const terminalId = `term-${randomUUID()}`;
    // Minted through the real store with a tiny TTL, no fake clock.
    const { ticket } = issueAttachTicket(
      {
        userId: session.userId,
        projectId,
        terminalId,
        cwd,
        mode: 'write',
        takeover: false,
        cols: 80,
        rows: 24,
      },
      25,
    );
    await sleep(60);

    const tracked = await attachWith(ticket);
    await waitUntil(() =>
      tracked.frames.some((frame) => frame.type === 'error' && frame['code'] === 'AUTH_REQUIRED'),
    );
    expect(await tracked.closeCode()).toBe(1008);
  }, 30_000);

  it('drops input from observers', async () => {
    const terminalId = insertTerminal(`term-${randomUUID()}`);
    const writer = await attachWith(await issueTicket(terminalId, { mode: 'write' }));
    await readyWriter(writer);

    const observer = await attachWith(await issueTicket(terminalId, { mode: 'observe' }));
    await waitUntil(() =>
      observer.frames.some((frame) => frame.type === 'ready' && frame['writer'] === false),
    );

    // If this wrongly reached the session, its echo would appear in the
    // output every attached client sees.
    sendBinary(observer, 'echo WD-OBSERVER-LEAK\n');
    await waitUntil(() =>
      observer.frames.some((frame) => frame.type === 'error' && frame['code'] === 'FORBIDDEN'),
    );

    sendBinary(writer, 'echo wd-writer-marker\n');
    await waitUntil(() => writer.output().includes('wd-writer-marker'));

    expect(writer.output().includes('WD-OBSERVER-LEAK')).toBe(false);
    expect(observer.output().includes('WD-OBSERVER-LEAK')).toBe(false);
  }, 30_000);

  it('refuses a second writer without takeover (WRITER_CONFLICT, 1008)', async () => {
    const terminalId = insertTerminal(`term-${randomUUID()}`);
    const first = await attachWith(await issueTicket(terminalId));
    await readyWriter(first);

    const second = await attachWith(await issueTicket(terminalId));
    await waitUntil(() =>
      second.frames.some((frame) => frame.type === 'error' && frame['code'] === 'WRITER_CONFLICT'),
    );
    expect(await second.closeCode()).toBe(1008);
  }, 30_000);

  it('takeover revokes the prior writer and ignores its input afterwards', async () => {
    const terminalId = insertTerminal(`term-${randomUUID()}`);
    const prior = await attachWith(await issueTicket(terminalId));
    await readyWriter(prior);
    sendBinary(prior, 'echo wd-pre-takeover\n');
    await waitUntil(() => prior.output().includes('wd-pre-takeover'));

    const taker = await attachWith(await issueTicket(terminalId, { takeover: true }));
    await readyWriter(taker);
    await waitUntil(() => prior.frames.some((frame) => frame.type === 'writer-revoked'));

    // The revoked writer's keys must never reach the session again.
    sendBinary(prior, 'echo WD-REVOKED-IGNORED\n');
    sendBinary(taker, 'echo wd-after-takeover\n');
    await waitUntil(() => taker.output().includes('wd-after-takeover'));

    expect(prior.output().includes('WD-REVOKED-IGNORED')).toBe(false);
    expect(taker.output().includes('WD-REVOKED-IGNORED')).toBe(false);
  }, 30_000);

  it('applies resize control frames to the session grid', async () => {
    const terminalId = insertTerminal(`term-${randomUUID()}`);
    const tracked = await attachWith(await issueTicket(terminalId));
    await readyWriter(tracked);

    tracked.socket.send(JSON.stringify({ type: 'resize', cols: 101, rows: 33 }));
    await waitUntil(async () => (await sessionGrid(terminalId)) === '101x33', 10_000);
  }, 30_000);

  it('keeps the tmux session alive after the WS closes', async () => {
    const terminalId = insertTerminal(`term-${randomUUID()}`);
    const tracked = await attachWith(await issueTicket(terminalId));
    await readyWriter(tracked);
    sendBinary(tracked, 'echo wd-still-alive\n');
    await waitUntil(() => tracked.output().includes('wd-still-alive'));

    tracked.socket.close(1000);
    await tracked.closeCode();
    // The pty attachment process is gone; the tmux session is not.
    expect(await hasSessionDirect(terminalId)).toBe(true);
    expect(await listSessionsDirect()).toEqual([tmuxSessionName(terminalId)]);
  }, 30_000);

  it('reattaches to the same session with no duplicate shell', async () => {
    const terminalId = insertTerminal(`term-${randomUUID()}`);

    const first = await attachWith(await issueTicket(terminalId));
    await readyWriter(first);
    sendBinary(first, 'echo wd-first-session\n');
    await waitUntil(() => first.output().includes('wd-first-session'));
    first.socket.close(1000);
    await first.closeCode();

    // "Backend restart": a brand-new attachment must reattach to the very
    // same tmux session, not spawn a second shell.
    const second = await attachWith(await issueTicket(terminalId));
    await readyWriter(second);
    sendBinary(second, 'echo wd-second-session\n');
    await waitUntil(() => second.output().includes('wd-second-session'));

    expect(await listSessionsDirect()).toEqual([tmuxSessionName(terminalId)]);
  }, 30_000);

  it('reaps a writer that vanishes mid-setup (no zombie WRITER_CONFLICT)', async () => {
    const terminalId = insertTerminal(`term-${randomUUID()}`);

    // The browser-reload case: abrupt teardown with NO graceful close
    // frame, landing while the server is still inside its async attach
    // setup (ensureSession spawning the project's tmux server). The close
    // listener must already be watching, or this connection registers a
    // zombie writer that rejects every later attach with 1008.
    const vanished = await attachWith(await issueTicket(terminalId));
    vanished.socket.terminate();

    // The abandoned setup still finishes creating the session — the exact
    // moment a late-registered zombie would enter the writer map.
    await waitUntil(async () => (await hasSessionDirect(terminalId)) === true, 10_000);

    // A brand-new writer must NOT be answered with WRITER_CONFLICT.
    const next = await attachWith(await issueTicket(terminalId));
    await readyWriter(next);
    sendBinary(next, 'echo wd-after-abrupt\n');
    await waitUntil(() => next.output().includes('wd-after-abrupt'));
  }, 30_000);
});
