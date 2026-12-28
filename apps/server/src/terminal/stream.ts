/**
 * /terminal-stream — the WSS byte relay (docs/API-CONTRACTS.md "Terminal byte
 * stream"). One WS connection = one node-pty attachment process running
 * `tmux -L wd-<projectId> -f <conf> attach -t wd-t-<terminalId>`; the tmux
 * session itself lives in the project's tmux server and survives both WS
 * disconnects and backend restarts.
 *
 * Wire protocol: TEXT frames carry JSON control frames (@workdeck/shared ws
 * schemas), BINARY frames carry raw VT bytes in both directions — no
 * transformation. Close codes per the reference contract: 1008 policy/auth,
 * 1011 server failure, 1013 overload.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type {} from '@fastify/websocket';
import websocket from '@fastify/websocket';
import { spawn, type IPty } from 'node-pty';
import { ERROR_CODES, WsClientFrameSchema, type WsClientFrame } from '@workdeck/shared';
import { assertHostAccessCurrent, assertTerminalAttachable, consumeAttachTicket } from './attachments.js';
import { isAppError } from './errors.js';
import { TmuxManager, resolveDataDir } from './manager.js';
import { noteProcessState } from './observe.js';
import { verifySession } from './session-check.js';
import { sshTargetArgs } from '../target/runner.js';
import { tmuxSocketName, tmuxSessionName } from './manager.js';
import { withTerminalLifecycleLock } from './lifecycle-lock.js';
import type { ServerDatabase } from '../db.js';
import { HostAttachmentRegistry } from './host-attachment-registry.js';

/** Bounded wait for the first control frame after connect. */
const ATTACH_WINDOW_MS = 10_000;
/** Per-connection pending output cap; overflow closes 1013 (overload). */
const MAX_PENDING_OUTPUT_BYTES = 2 * 1024 * 1024;
/** Input frame bound; larger binary frames are policy failures (1008). */
const MAX_INPUT_FRAME_BYTES = 64 * 1024;
/** ws readyState "open". */
const WS_OPEN = 1;

/**
 * Structural slice of the ws socket this module uses (avoids importing ws
 * types directly; @fastify/websocket provides the concrete instance).
 */
interface WsSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: Buffer | string, cb?: (error?: Error) => void): void;
  send(data: Buffer | string, options: { binary?: boolean }, cb?: (error?: Error) => void): void;
  close(code?: number, reason?: string): void;
  on(event: 'message', listener: (data: unknown, isBinary: boolean) => void): void;
  on(event: 'close', listener: (code: number, reason: Buffer) => void): void;
  on(event: 'error', listener: (error: Error) => void): void;
  off(event: 'message', listener: (data: unknown, isBinary: boolean) => void): void;
  off(event: 'close', listener: (code: number, reason: Buffer) => void): void;
}

/** At most one writer per terminal, tracked per backend process. */
interface TerminalConnection {
  readonly socket: WsSocket;
  readonly projectId: string;
  readonly terminalId: string;
  /** Current writer flag — revoked writers become observers in place. */
  isWriter: boolean;
  closed: boolean;
  observerWarned: boolean;
}

const writers = new Map<string, TerminalConnection>();

function writerKey(projectId: string, terminalId: string): string {
  return `${projectId}:${terminalId}`;
}

function sendText(socket: WsSocket, frame: Record<string, unknown>): void {
  if (socket.readyState === WS_OPEN) socket.send(JSON.stringify(frame));
}

function sendErrorFrame(socket: WsSocket, code: string, message: string): void {
  sendText(socket, { type: 'error', code, message });
}

/** ws RawData (nodebuffer default) normalized to a Buffer. */
function normalizeBinary(data: unknown): Buffer | null {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (Array.isArray(data) && data.every((chunk) => Buffer.isBuffer(chunk))) {
    return Buffer.concat(data);
  }
  return null;
}

interface AttachAttempt {
  ok: boolean;
  ticket?: string;
}

/** Wait (bounded) for the FIRST TEXT frame: {"type":"attach","ticket":...}. */
function waitForFirstAttach(socket: WsSocket, timeoutMs: number): Promise<AttachAttempt> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (attempt: AttachAttempt): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('message', onMessage);
      socket.off('close', onClose);
      resolve(attempt);
    };
    const timer = setTimeout(() => finish({ ok: false }), timeoutMs);
    const onClose = (): void => finish({ ok: false });
    const onMessage = (data: unknown, isBinary: boolean): void => {
      if (isBinary) {
        finish({ ok: false });
        return;
      }
      try {
        const parsed = WsClientFrameSchema.safeParse(JSON.parse(String(data)));
        if (parsed.success && parsed.data.type === 'attach') {
          finish({ ok: true, ticket: parsed.data.ticket });
        } else {
          finish({ ok: false });
        }
      } catch {
        finish({ ok: false });
      }
    };
    socket.on('message', onMessage);
    socket.on('close', onClose);
  });
}

/** UTF-8 capable environment for the tmux attachment client. */
function attachEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, TERM: 'xterm-256color' };
  if (!env['LC_ALL'] && !env['LANG']) env['LC_ALL'] = 'C.UTF-8';
  return env;
}

async function handleConnection(
  socket: WsSocket,
  request: FastifyRequest,
  manager: TmuxManager,
  database: ServerDatabase,
  hostAttachments: HostAttachmentRegistry,
): Promise<void> {
  // Strict Origin check: the browser must send a same-origin Origin.
  const origin = request.headers.origin;
  if (typeof origin !== 'string' || origin === '') {
    socket.close(1008, 'origin not allowed');
    return;
  }
  let originHost: string | null;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    originHost = null;
  }
  const requestHost = (request.headers.host ?? '').toLowerCase();
  if (originHost === null || requestHost === '' || originHost !== requestHost) {
    socket.close(1008, 'origin not allowed');
    return;
  }

  // Same stateless session cookie the REST API authenticates with.
  const session = verifySession(request);
  if (session === null) {
    socket.close(1008, 'authentication required');
    return;
  }

  const attempt = await waitForFirstAttach(socket, ATTACH_WINDOW_MS);
  if (!attempt.ok || attempt.ticket === undefined) {
    socket.close(1008, 'attach frame required');
    return;
  }

  // Tickets are single-use and bound to the issuing user; any mismatch,
  // reuse or expiry is an auth failure.
  const record = consumeAttachTicket(attempt.ticket, session.userId);
  if (record === null) {
    sendErrorFrame(socket, ERROR_CODES.AUTH_REQUIRED, 'invalid or expired attach ticket');
    socket.close(1008, 'invalid attach ticket');
    return;
  }

  const key = writerKey(record.projectId, record.terminalId);
  const host = record.host ?? { kind: 'local' as const, hostname: null, port: null, username: null };
  try {
    assertHostAccessCurrent(database, record);
  } catch (error) {
    if (isAppError(error)) sendErrorFrame(socket, error.code, error.message);
    socket.close(1008, 'host access disabled');
    return;
  }
  const wantsWriter = record.mode === 'write';
  if (wantsWriter) {
    const prior = writers.get(key);
    if (prior !== undefined && !prior.closed && record.takeover !== true) {
      sendErrorFrame(socket, ERROR_CODES.WRITER_CONFLICT, 'another writer is attached');
      socket.close(1008, 'writer conflict');
      return;
    }
    if (prior !== undefined && !prior.closed) {
      // Explicit takeover: revoke the prior writer, demote it to observer.
      prior.isWriter = false;
      sendText(prior.socket, { type: 'writer-revoked' });
    }
  }

  // Watch the socket from the very start of the (async) setup below: a
  // client that vanishes mid-setup — a browser reload landing inside
  // ensureSession/pty spawn — must still reap this connection. The close
  // listener used to be attached only after setup completed, so such a
  // disconnect was missed entirely and left a zombie writer registered in
  // the map forever, rejecting every later attach with WRITER_CONFLICT.
  const conn: TerminalConnection = {
    socket,
    projectId: record.projectId,
    terminalId: record.terminalId,
    isWriter: wantsWriter,
    closed: false,
    observerWarned: false,
  };
  let pty: IPty | null = null;
  const unregister = host.kind === 'ssh' && record.hostId !== undefined
    ? hostAttachments.register(record.hostId, () => {
        conn.closed = true;
        if (writers.get(key) === conn) writers.delete(key);
        socket.close(1008, 'host access disabled');
        try { pty?.kill(); } catch { /* already gone */ }
      })
    : () => {};
  socket.on('close', () => {
    conn.closed = true;
    if (writers.get(key) === conn) {
      writers.delete(key);
    }
    // Disconnect detaches only — the pty attachment process is killed, the
    // tmux session keeps running for the next attach.
    try {
      pty?.kill();
    } catch {
      // already gone
    }
    unregister();
  });
  socket.on('error', () => {
    // ws emits 'error' then 'close'; cleanup happens in the close handler.
  });

  // Lazy session creation is the agreed seam with the terminal CRUD task:
  // attaching is what guarantees the tmux session exists (idempotently).
  try {
    await withTerminalLifecycleLock(record.projectId, record.terminalId, async () => {
      assertTerminalAttachable(database, record.projectId, record.terminalId);
      assertHostAccessCurrent(database, record);
      if (host.kind === 'ssh') {
        await manager.ensureRemoteSession(
          host,
          record.projectId,
          {
            id: record.terminalId,
            cwd: record.cwd,
            runtime: record.runtime ?? 'shell',
            startupCommand: record.startupCommand ?? null,
          },
          record.cols,
          record.rows,
        );
      } else {
        await manager.ensureSession(
          { id: record.projectId },
          {
            id: record.terminalId,
            cwd: record.cwd,
            runtime: record.runtime ?? 'shell',
            startupCommand: record.startupCommand ?? null,
          },
          record.cols,
          record.rows,
        );
      }
      // Keep observation ordering within the same stop/attach critical section.
      if (noteProcessState(record.terminalId, 'running')) {
        request.server.activityPublisher.publishEvent('terminal.updated', record.projectId, {
          id: record.terminalId,
          projectId: record.projectId,
          process: 'running',
        });
      }
    });
  } catch (error) {
    if (isAppError(error)) {
      sendErrorFrame(socket, error.code, error.message);
      socket.close(error.code === ERROR_CODES.TMUX_UNAVAILABLE ? 1011 : 1008, 'attach failed');
    } else {
      request.log.error(
        {
          operation: 'terminal.attach',
          stage: 'ensure-remote-session',
          projectId: record.projectId,
          terminalId: record.terminalId,
          hostId: null,
          failureKind: terminalFailureKind(error),
        },
        'terminal session setup failed',
      );
      sendErrorFrame(socket, ERROR_CODES.INTERNAL_ERROR, 'Terminal session could not be started.');
      socket.close(1011, 'attach failed');
    }
    return;
  }
  // The socket may have died while ensureSession was running.
  if (conn.closed) {
    return;
  }

  // The attachment process only; the tmux session lives in the project's
  // tmux server and outlives this connection.
  try {
    const remote = host.kind === 'ssh';
    if (remote) {
      assertTerminalAttachable(database, record.projectId, record.terminalId);
      assertHostAccessCurrent(database, record);
    }
    const args = remote
      ? sshTargetArgs(host, ['tmux', '-L', tmuxSocketName(record.projectId), '-f', '/dev/null', 'attach', '-t', tmuxSessionName(record.terminalId)], { dataDir: manager.dataDir, batch: true }).slice(1)
      : manager.attachArgs(record.projectId, record.terminalId);
    if (remote) args.unshift('-tt');
    pty = spawn(remote ? 'ssh' : 'tmux', args, {
      name: 'xterm-256color',
      cols: record.cols,
      rows: record.rows,
      ...(remote ? {} : { cwd: record.cwd }),
      env: attachEnv(),
    });
  } catch {
    unregister();
    socket.close(1011, 'failed to attach to tmux session');
    return;
  }
  if (conn.closed) {
    // Died mid-spawn: the close handler ran before `pty` existed, so the
    // just-spawned attachment process needs the explicit kill here.
    try {
      pty.kill();
    } catch {
      // already gone
    }
    unregister();
    return;
  }
  if (wantsWriter) {
    writers.set(key, conn);
  }

  // Raw VT output → binary WS frames, with a per-connection pending-output
  // cap: a stalled consumer never exhausts backend memory.
  const attached: IPty = pty;
  attached.onData((chunk: string) => {
    if (conn.closed || socket.readyState !== WS_OPEN) return;
    if (socket.bufferedAmount >= MAX_PENDING_OUTPUT_BYTES) {
      conn.closed = true;
      if (writers.get(key) === conn) {
        writers.delete(key);
      }
      try {
        attached.kill();
      } catch {
        // already gone
      }
      socket.close(1013, 'output backlog overflow');
      return;
    }
    socket.send(Buffer.from(chunk, 'utf8'), { binary: true });
  });

  attached.onExit(() => {
    if (conn.closed) return;
    conn.closed = true;
    if (writers.get(key) === conn) {
      writers.delete(key);
    }
    unregister();
    if (socket.readyState === WS_OPEN) socket.close(1011, 'tmux attachment ended');
  });

  socket.on('message', (data: unknown, isBinary: boolean) => {
    if (conn.closed) return;
    if (isBinary) {
      const input = normalizeBinary(data);
      if (input === null) return;
      if (input.byteLength > MAX_INPUT_FRAME_BYTES) {
        sendErrorFrame(socket, ERROR_CODES.VALIDATION_ERROR, 'input frame too large');
        socket.close(1008, 'input frame too large');
        return;
      }
      if (!conn.isWriter) {
        // Observers never reach the session; one notice per connection.
        if (!conn.observerWarned) {
          conn.observerWarned = true;
          sendErrorFrame(socket, ERROR_CODES.FORBIDDEN, 'observers cannot send terminal input');
        }
        return;
      }
      attached.write(input);
      return;
    }

    let frame: WsClientFrame | null = null;
    try {
      const parsed = WsClientFrameSchema.safeParse(JSON.parse(String(data)));
      if (parsed.success) frame = parsed.data;
    } catch {
      frame = null;
    }
    if (frame === null) {
      sendErrorFrame(socket, ERROR_CODES.VALIDATION_ERROR, 'invalid control frame');
      socket.close(1008, 'invalid control frame');
      return;
    }
    switch (frame.type) {
      case 'attach':
        // Already attached; a repeat attach is ignored.
        return;
      case 'resize':
        attached.resize(frame.cols, frame.rows);
        return;
      case 'ping':
        sendText(socket, { type: 'pong' });
        return;
      case 'detach':
        socket.close(1000, 'detach');
        return;
    }
  });

  sendText(socket, {
    type: 'ready',
    terminalId: record.terminalId,
    writer: wantsWriter,
    resync: 'redraw',
  });
}

function terminalFailureKind(error: unknown): string {
  if (!(error instanceof Error)) return 'non_error_throwable';
  try {
    switch ((error as NodeJS.ErrnoException).code) {
      case 'ENOENT':
        return 'missing_executable';
      case 'EACCES':
      case 'EPERM':
        return 'permission_denied';
      case 'ETIMEDOUT':
        return 'timeout';
      case 'ECONNREFUSED':
        return 'connection_refused';
      case 'EHOSTUNREACH':
        return 'host_unreachable';
      case 'ENETUNREACH':
        return 'network_unreachable';
      case 'ECONNRESET':
        return 'connection_reset';
      case 'EPIPE':
        return 'broken_pipe';
      default:
        return 'other';
    }
  } catch {
    return 'other';
  }
}

export interface TerminalStreamOptions {
  /** Data dir holding Workdeck's tmux.conf (default: WORKDECK_DATA_DIR). */
  dataDir?: string;
  /** Shared manager (with runtime/artifact seams wired); falls back to a local one. */
  manager?: TmuxManager;
  database: ServerDatabase;
  hostAttachments?: HostAttachmentRegistry;
}

export async function registerTerminalStream(
  app: FastifyInstance,
  options: TerminalStreamOptions,
): Promise<void> {
  const manager = options.manager ?? new TmuxManager(options.dataDir ?? resolveDataDir());
  const database = options.database;
  const hostAttachments = options.hostAttachments ?? new HostAttachmentRegistry();
  await app.register(websocket);
  app.get('/terminal-stream', { websocket: true }, (socket, request) => {
    void handleConnection(socket, request, manager, database, hostAttachments);
  });
}
