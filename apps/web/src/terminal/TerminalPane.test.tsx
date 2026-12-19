/**
 * TerminalPane component tests, driven through a test-local fake WebSocket
 * server and fetch stub (test infrastructure, only in this file): attach
 * after ready, resize on fit, writer-revoked input stop, and reconnect with
 * a fresh single-use ticket after an abnormal close.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Terminal as TerminalModel } from '@workdeck/shared';
import TerminalPane from './TerminalPane';

(globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

// --- test doubles -----------------------------------------------------------

const { FakeTerminal: FakeTerminalClass, FakeFitAddon: FakeFitAddonClass, FakeResizeObserver: FakeResizeObserverClass, FakeWebSocket: FakeWebSocketClass } = vi.hoisted(() => {
  class FakeTerminal {
    static instances: FakeTerminal[] = [];
    cols = 80;
    rows = 24;
    written: Array<string | Uint8Array> = [];
    cleared = 0;
    disposed = false;
    options: Record<string, unknown>;
    addons: FakeFitAddon[] = [];
    private readonly dataHandlers = new Set<(data: string) => void>();

    constructor(options: Record<string, unknown>) {
      this.options = options;
      FakeTerminalClass.instances.push(this);
    }

    onData(handler: (data: string) => void) {
      this.dataHandlers.add(handler);
      return { dispose: () => this.dataHandlers.delete(handler) };
    }

    write(data: string | Uint8Array) {
      this.written.push(data);
    }

    clear() {
      this.cleared += 1;
    }

    open() {}

    loadAddon(addon: unknown) {
      const candidate = addon as Partial<FakeFitAddon> & { term?: FakeTerminal | null };
      if (typeof candidate.fit === 'function') {
        candidate.term = this;
        this.addons.push(candidate as FakeFitAddon);
      }
    }

    dispose() {
      this.disposed = true;
    }

    emitData(data: string) {
      for (const handler of this.dataHandlers) {
        handler(data);
      }
    }
  }

  class FakeFitAddon {
    term: FakeTerminal | null = null;
    fitCols = 0;
    fitRows = 0;

    fit() {
      if (this.term !== null && this.fitCols > 0) {
        this.term.cols = this.fitCols;
        this.term.rows = this.fitRows;
      }
    }

    proposeDimensions() {
      return { cols: this.fitCols, rows: this.fitRows };
    }
  }

  class FakeResizeObserver {
    static instances: FakeResizeObserver[] = [];
    private readonly callback: () => void;

    constructor(callback: () => void) {
      this.callback = callback;
      FakeResizeObserverClass.instances.push(this);
    }

    observe() {}
    unobserve() {}
    disconnect() {}

    trigger() {
      this.callback();
    }
  }

  class FakeWebSocket {
    static instances: FakeWebSocket[] = [];
    static readonly OPEN = 1;
    readonly url: string;
    binaryType = 'blob';
    readyState = 0;
    sent: Array<string | Uint8Array> = [];
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onclose: ((event: { code: number }) => void) | null = null;

    constructor(url: string) {
      this.url = url;
      FakeWebSocketClass.instances.push(this);
    }

    send(data: string | Uint8Array) {
      this.sent.push(data);
    }

    close(code = 1000) {
      this.readyState = 3;
      this.onclose?.({ code });
    }

    // test-driver helpers -----------------------------------------------------
    open() {
      this.readyState = 1;
      this.onopen?.();
    }

    message(data: unknown) {
      this.onmessage?.({ data });
    }

    abnormalClose() {
      this.readyState = 3;
      this.onclose?.({ code: 1006 });
    }

    get controlFrames(): Array<Record<string, unknown>> {
      return this.sent
        .filter((frame): frame is string => typeof frame === 'string')
        .map((frame) => JSON.parse(frame) as Record<string, unknown>);
    }

    get binaryFrames(): Uint8Array[] {
      return this.sent.filter((frame): frame is Uint8Array => typeof frame !== 'string');
    }
  }

  return { FakeTerminal, FakeFitAddon, FakeResizeObserver, FakeWebSocket };
});

type FakeTerminal = InstanceType<typeof FakeTerminalClass>;
type FakeWebSocket = InstanceType<typeof FakeWebSocketClass>;

vi.mock('@xterm/xterm', () => ({ Terminal: FakeTerminalClass }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: FakeFitAddonClass }));

// --- harness ----------------------------------------------------------------

const terminalFixture = {
  id: 't1',
  projectId: 'p1',
  name: 'main',
  directoryMode: 'root',
  cwd: '/tmp',
  branch: null,
  baseRef: null,
  runtime: 'shell',
  fontPx: 14,
  transport: 'unknown',
  process: 'unknown',
  activity: 'unknown',
  unreadCount: 0,
  createdAt: '2026-12-19T00:00:00.000Z',
  updatedAt: '2026-12-19T00:00:00.000Z',
} as const satisfies TerminalModel;

let container: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;
let ticketCounter = 0;

function currentTerm(): FakeTerminal {
  const term = FakeTerminalClass.instances.at(-1);
  if (term === undefined) {
    throw new Error('no fake terminal created');
  }
  return term;
}

async function renderPane(): Promise<void> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<TerminalPane projectId="p1" terminal={terminalFixture} />);
  });
}

async function driveReady(ws: FakeWebSocket, writer = true): Promise<void> {
  await act(async () => {
    ws.open();
    ws.message(JSON.stringify({ type: 'ready', terminalId: 't1', writer, resync: 'redraw' }));
  });
}

function paneStatus(): string | null {
  return container.querySelector('.wd-term-pane')?.getAttribute('data-wd-status') ?? null;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0);
  ticketCounter = 0;
  FakeTerminalClass.instances.length = 0;
  FakeWebSocketClass.instances.length = 0;
  FakeResizeObserverClass.instances.length = 0;
  fetchMock = vi.fn(async (url: string) => {
    if (url === '/api/v1/projects/p1/terminals/t1/attach-ticket') {
      ticketCounter += 1;
      return new Response(
        JSON.stringify({
          ticket: `ticket-${ticketCounter}`,
          expiresAt: '2026-12-19T00:01:00.000Z',
          wsUrl: 'wss://ignored/terminal-stream',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('{}', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('WebSocket', FakeWebSocketClass);
  vi.stubGlobal('ResizeObserver', FakeResizeObserverClass);
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  container?.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// --- tests ------------------------------------------------------------------

it('requests a write-mode ticket, sends the attach control frame and pipes bytes both ways after ready', async () => {
  await renderPane();

  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe('/api/v1/projects/p1/terminals/t1/attach-ticket');
  expect(init.method).toBe('POST');
  expect(JSON.parse(String(init.body))).toEqual({ cols: 80, rows: 24, mode: 'write' });

  const ws = FakeWebSocketClass.instances[0] as FakeWebSocket;
  expect(ws.url.endsWith('/terminal-stream')).toBe(true);

  await driveReady(ws);
  expect(paneStatus()).toBe('attached');
  // Ticket travels as the first TEXT control frame, never in the URL.
  expect(ws.controlFrames[0]).toEqual({ type: 'attach', ticket: 'ticket-1' });

  // Server BINARY frame → term.write raw bytes.
  await act(async () => {
    ws.message(new TextEncoder().encode('hello'));
  });
  const term = currentTerm();
  expect(Array.from(term.written.at(-1) as Uint8Array)).toEqual(Array.from(new TextEncoder().encode('hello')));

  // Client keystrokes → raw BINARY frame.
  await act(async () => {
    term.emitData('ls\r');
  });
  expect(ws.binaryFrames.map((frame) => Array.from(frame))).toEqual([Array.from(new TextEncoder().encode('ls\r'))]);

  // Heartbeat: a ping control frame every 30s.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });
  expect(ws.controlFrames.at(-1)).toEqual({ type: 'ping' });
});

it('sends a resize control frame when the FitAddon changes the grid', async () => {
  await renderPane();
  const ws = FakeWebSocketClass.instances[0] as FakeWebSocket;
  await driveReady(ws);

  const term = currentTerm();
  const fitAddon = term.addons[0];
  if (fitAddon === undefined) {
    throw new Error('FitAddon was not loaded');
  }
  const observer = FakeResizeObserverClass.instances.at(-1);
  if (observer === undefined) {
    throw new Error('no resize observer');
  }

  // FitAddon recomputes 120x40 (window resize), ResizeObserver reports it.
  fitAddon.fitCols = 120;
  fitAddon.fitRows = 40;

  await act(async () => {
    observer.trigger();
  });

  expect(ws.controlFrames.at(-1)).toEqual({ type: 'resize', cols: 120, rows: 40 });
});

it('stops sending input and dims the pane after writer-revoked', async () => {
  await renderPane();
  const ws = FakeWebSocketClass.instances[0] as FakeWebSocket;
  await driveReady(ws);

  const term = currentTerm();
  await act(async () => {
    term.emitData('before');
  });
  expect(ws.binaryFrames.length).toBe(1);

  await act(async () => {
    ws.message(JSON.stringify({ type: 'writer-revoked' }));
  });

  expect(container.textContent).toContain('Read-only — another writer took over');
  expect(container.querySelector('.wd-term-dim')).not.toBeNull();

  await act(async () => {
    term.emitData('after');
  });
  expect(ws.binaryFrames.length).toBe(1); // no new input was sent
});

it('reconnects with a fresh ticket after an abnormal close and clears on the resync redraw', async () => {
  await renderPane();
  const first = FakeWebSocketClass.instances[0] as FakeWebSocket;
  await driveReady(first);

  await act(async () => {
    first.abnormalClose();
  });
  expect(paneStatus()).toBe('reconnecting');
  expect(fetchMock).toHaveBeenCalledTimes(1); // no eager retry inside the backoff window

  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });

  // Backoff elapsed: a FRESH single-use ticket was requested for attempt 2.
  expect(fetchMock).toHaveBeenCalledTimes(2);
  const second = FakeWebSocketClass.instances[1] as FakeWebSocket;
  expect(second).not.toBe(first);

  await driveReady(second);
  expect(second.controlFrames[0]).toEqual({ type: 'attach', ticket: 'ticket-2' });

  // Server resync "redraw" after reconnect: screen cleared, input flows again.
  const term = currentTerm();
  expect(term.cleared).toBe(1);
  await act(async () => {
    term.emitData('again');
  });
  expect(second.binaryFrames.map((frame) => Array.from(frame))).toEqual([
    Array.from(new TextEncoder().encode('again')),
  ]);
});

it('surfaces server error control frames as a visible error', async () => {
  await renderPane();
  const ws = FakeWebSocketClass.instances[0] as FakeWebSocket;
  await driveReady(ws);

  await act(async () => {
    ws.message(JSON.stringify({ type: 'error', code: 'TRANSPORT_UNAVAILABLE', message: 'Transport gone.' }));
  });

  expect(paneStatus()).toBe('error');
  expect(container.textContent).toContain('Transport gone.');
});

it('does not blind-retry after a server error frame (policy failures are terminal)', async () => {
  await renderPane();
  const ws = FakeWebSocketClass.instances[0] as FakeWebSocket;
  await driveReady(ws);

  // A policy rejection (e.g. a live writer conflict) arrives as an error
  // control frame; the server then closes with an abnormal code. Blindly
  // reconnecting would death-loop ticket requests against the same
  // rejection (observed in the e2e: reconnect spam until the REST rate
  // limit 429'd the whole pane).
  await act(async () => {
    ws.message(JSON.stringify({ type: 'error', code: 'WRITER_CONFLICT', message: 'another writer is attached' }));
  });
  expect(paneStatus()).toBe('error');

  await act(async () => {
    ws.abnormalClose();
  });
  expect(paneStatus()).toBe('error'); // NOT 'reconnecting'

  // Well past every reconnect backoff: no fresh ticket, no new socket.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(FakeWebSocketClass.instances.length).toBe(1);
});

it('exposes the imperative send path through inputHandle and clears it on dispose', async () => {
  const handle: { current: { send: (data: string) => void } | null } = { current: null };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<TerminalPane projectId="p1" terminal={terminalFixture} inputHandle={handle} />);
  });

  const ws = FakeWebSocketClass.instances[0] as FakeWebSocket;
  await driveReady(ws);

  // Attached writer: handle.send writes the same raw BINARY frame as onData.
  expect(handle.current).not.toBeNull();
  await act(async () => {
    handle.current?.send('ls\r');
  });
  expect(ws.binaryFrames.map((frame) => Array.from(frame))).toEqual([
    Array.from(new TextEncoder().encode('ls\r')),
  ]);

  // Writer-revoked panes go quiet on the exposed path too.
  await act(async () => {
    ws.message(JSON.stringify({ type: 'writer-revoked' }));
  });
  await act(async () => {
    handle.current?.send('nope');
  });
  expect(ws.binaryFrames.length).toBe(1);

  await act(async () => {
    root.unmount();
  });
  expect(handle.current).toBeNull();
});
