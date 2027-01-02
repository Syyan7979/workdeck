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
import TerminalPane, { type TerminalInputHandle } from './TerminalPane';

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
    focused = 0;
    selection = '';
    pasted: string[] = [];
    keyHandler: ((event: KeyboardEvent) => boolean) | null = null;
    textarea: HTMLTextAreaElement | null = null;
    oscHandlers = new Map<number, (data: string) => boolean>();
    parser = {
      registerOscHandler: (identifier: number, handler: (data: string) => boolean) => {
        this.oscHandlers.set(identifier, handler);
        return { dispose: () => this.oscHandlers.delete(identifier) };
      },
    };
    options: Record<string, unknown>;
    addons: FakeFitAddon[] = [];
    bufferType: 'normal' | 'alternate' = 'normal';
    modes = { applicationCursorKeysMode: false, applicationKeypadMode: false };
    bufferHandlers = new Set<() => void>();
    buffer = {
      active: { type: 'normal' as 'normal' | 'alternate' },
      onBufferChange: this.onBufferChange.bind(this),
    };
    private readonly dataHandlers = new Set<(data: string) => void>();

    constructor(options: Record<string, unknown>) {
      this.options = options;
      FakeTerminalClass.instances.push(this);
    }

    onBufferChange(handler: () => void) {
      this.bufferHandlers.add(handler);
      return { dispose: () => this.bufferHandlers.delete(handler) };
    }

    onData(handler: (data: string) => void) {
      this.dataHandlers.add(handler);
      return { dispose: () => this.dataHandlers.delete(handler) };
    }

    attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean) {
      this.keyHandler = handler;
    }

    hasSelection() {
      return this.selection.length > 0;
    }

    getSelection() {
      return this.selection;
    }

    paste(text: string) {
      this.pasted.push(text);
      this.emitData(text);
    }

    input(data: string) {
      this.emitData(data);
    }

    write(data: string | Uint8Array) {
      this.written.push(data);
    }

    clear() {
      this.cleared += 1;
    }

    open(host: HTMLElement) {
      this.textarea = document.createElement('textarea');
      this.textarea.className = 'xterm-helper-textarea';
      this.textarea.addEventListener('keydown', (event) => {
        this.keyHandler?.(event as KeyboardEvent);
      });
      this.textarea.addEventListener('paste', (event) => {
        const text = (event as ClipboardEvent).clipboardData?.getData('text/plain') ?? '';
        if (text.length > 0) {
          this.paste(text);
        }
      });
      host.append(this.textarea);
    }

    focus() {
      this.focused += 1;
    }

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

    setBufferType(type: 'normal' | 'alternate') {
      this.bufferType = type;
      this.buffer.active.type = type;
      for (const handler of this.bufferHandlers) handler();
    }

  }

  class FakeFitAddon {
    term: FakeTerminal | null = null;
    fitCols = 0;
    fitRows = 0;
    fitCalls = 0;

    fit() {
      this.fitCalls += 1;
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
let root: Root | null = null;
let fetchMock: ReturnType<typeof vi.fn>;
let ticketCounter = 0;

const originalVisualViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport');
const originalMatchMedia = Object.getOwnPropertyDescriptor(window, 'matchMedia');
const originalDocumentFonts = Object.getOwnPropertyDescriptor(document, 'fonts');

interface FakeVisualViewport {
  height: number;
  width: number;
  offsetTop: number;
  offsetLeft: number;
  scale: number;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
  dispatch(type: string): void;
  listenerCount(): number;
}

function makeVisualViewport(
  overrides: Partial<Pick<FakeVisualViewport, 'height' | 'width' | 'offsetTop' | 'offsetLeft' | 'scale'>> = {},
): FakeVisualViewport {
  const listeners = new Map<string, Set<() => void>>();
  return {
    height: 844,
    width: 390,
    offsetTop: 0,
    offsetLeft: 0,
    scale: 1,
    ...overrides,
    addEventListener(type, listener) {
      let set = listeners.get(type);
      if (set === undefined) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    dispatch(type) {
      for (const listener of [...(listeners.get(type) ?? [])]) {
        listener();
      }
    },
    listenerCount() {
      let total = 0;
      for (const set of listeners.values()) {
        total += set.size;
      }
      return total;
    },
  };
}

function installVisualViewport(viewport: FakeVisualViewport): void {
  Object.defineProperty(window, 'visualViewport', {
    configurable: true,
    writable: true,
    value: viewport,
  });
}

function setMobileMatchMedia(mobile: boolean): void {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: mobile && query === '(max-width: 680px), (pointer: coarse) and (max-width: 1200px)',
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

function currentTerm(): FakeTerminal {
  const term = FakeTerminalClass.instances.at(-1);
  if (term === undefined) {
    throw new Error('no fake terminal created');
  }
  return term;
}

function dispatchTerminalKey(
  term: FakeTerminal,
  key: string,
  modifiers: Partial<Pick<KeyboardEvent, 'ctrlKey' | 'shiftKey' | 'metaKey'>> = {},
): KeyboardEvent {
  if (term.textarea === null) {
    throw new Error('xterm textarea was not mounted');
  }
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...modifiers });
  term.textarea.dispatchEvent(event);
  return event;
}

function dispatchTouch(
  target: EventTarget,
  type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel',
  x: number,
  y: number,
): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const touch = { clientX: x, clientY: y };
  Object.defineProperty(event, 'touches', {
    value: type === 'touchend' || type === 'touchcancel' ? [] : [touch],
  });
  Object.defineProperty(event, 'changedTouches', { value: [touch] });
  target.dispatchEvent(event);
  return event;
}

async function renderPane(
  extra: { onRestartTerminal?: () => void; hostConnected?: boolean; workdeckAccessEnabled?: boolean; reconnectEpoch?: number; process?: TerminalModel['process']; runtime?: TerminalModel['runtime']; focusRequest?: { terminalId: string; sequence: number } | null; terminalId?: string; inputHandle?: { current: TerminalInputHandle | null } } = {},
): Promise<void> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    const {
      process = terminalFixture.process,
      runtime = terminalFixture.runtime,
      terminalId = terminalFixture.id,
      ...props
    } = extra;
    root?.render(
      <TerminalPane
        projectId="p1"
        terminal={{ ...terminalFixture, id: terminalId, process, runtime }}
        {...props}
      />,
    );
  });
  const host = container.querySelector('.wd-term-host');
  if (host !== null) {
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue({
      width: 800, height: 600, top: 0, left: 0, right: 800, bottom: 600, x: 0, y: 0, toJSON: () => ({}),
    });
  }
}

it('does not request an attach ticket when Workdeck host access is disabled', async () => {
  await renderPane({ workdeckAccessEnabled: false });
  expect(fetchMock).not.toHaveBeenCalled();
  expect(FakeWebSocketClass.instances).toHaveLength(0);
  expect(container.textContent).toContain('remote tmux session is still running');
  expect(container.textContent).toContain('SSH host from the header');
});

it('does not attach or offer inline restart while the SSH host is disconnected', async () => {
  const onRestartTerminal = vi.fn();
  await renderPane({ hostConnected: false, process: 'stopped', onRestartTerminal });
  expect(fetchMock).not.toHaveBeenCalled();
  expect(FakeWebSocketClass.instances).toHaveLength(0);
  expect(container.querySelector('button')).toBeNull();
  expect(container.textContent).toContain('SSH host from the header');
});

it('does not offer inline restart when Workdeck access is disabled', async () => {
  const onRestartTerminal = vi.fn();
  await renderPane({ workdeckAccessEnabled: false, process: 'stopped', onRestartTerminal });
  expect(container.querySelector('button')).toBeNull();
  expect(container.textContent).toContain('SSH host from the header');
});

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
    if (/^\/api\/v1\/projects\/p1\/terminals\/t[12]\/attach-ticket$/.test(url)) {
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
  root = null;
  container?.remove();
  if (originalVisualViewport === undefined) {
    delete (window as unknown as Record<string, unknown>)['visualViewport'];
  } else {
    Object.defineProperty(window, 'visualViewport', originalVisualViewport);
  }
  if (originalMatchMedia === undefined) {
    delete (window as unknown as Record<string, unknown>)['matchMedia'];
  } else {
    Object.defineProperty(window, 'matchMedia', originalMatchMedia);
  }
  if (originalDocumentFonts === undefined) {
    delete (document as unknown as Record<string, unknown>)['fonts'];
  } else {
    Object.defineProperty(document, 'fonts', originalDocumentFonts);
  }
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
  expect(currentTerm().options).toMatchObject({
    fontFamily: '"Workdeck Noto Sans Mono", "Workdeck TUI Symbols", "Workdeck Nerd Font", monospace',
    fontWeight: 400,
    fontWeightBold: 700,
  });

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

it('waits for both bundled font weights before the first fit and resize', async () => {
  let resolveFonts: (() => void) | undefined;
  const fontsLoaded = new Promise<void>((resolve) => {
    resolveFonts = resolve;
  });
  Object.defineProperty(document, 'fonts', {
    configurable: true,
    value: { load: vi.fn(() => fontsLoaded) },
  });

  await renderPane();
  const term = currentTerm();
  const fitAddon = term.addons[0];
  if (fitAddon === undefined) {
    throw new Error('FitAddon was not loaded');
  }
  expect(document.fonts.load).toHaveBeenCalledTimes(4);
  expect(fitAddon.fitCalls).toBe(0);

  const ws = FakeWebSocketClass.instances[0] as FakeWebSocket;
  await driveReady(ws);
  expect(ws.controlFrames.some((frame) => frame.type === 'resize')).toBe(false);

  await act(async () => {
    resolveFonts?.();
    await fontsLoaded;
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(40);
  });
  expect(fitAddon.fitCalls).toBeGreaterThan(0);
});

it('sends the fitted grid after socket ready when fonts finish loading first', async () => {
  let resolveFonts: (() => void) | undefined;
  const fontsLoaded = new Promise<void>((resolve) => {
    resolveFonts = resolve;
  });
  Object.defineProperty(document, 'fonts', {
    configurable: true,
    value: { load: vi.fn(() => fontsLoaded) },
  });

  await renderPane();
  const term = currentTerm();
  const fitAddon = term.addons[0];
  const ws = FakeWebSocketClass.instances[0] as FakeWebSocket;
  if (fitAddon === undefined) throw new Error('FitAddon was not loaded');
  fitAddon.fitCols = 132;
  fitAddon.fitRows = 42;

  await act(async () => {
    resolveFonts?.();
    await fontsLoaded;
    await Promise.resolve();
  });
  expect(ws.controlFrames.some((frame) => frame.type === 'resize')).toBe(false);

  await driveReady(ws);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(40);
  });
  expect(ws.controlFrames.at(-1)).toEqual({ type: 'resize', cols: 132, rows: 42 });
});

it('does not run a delayed initial fit after the pane unmounts', async () => {
  let resolveFonts: (() => void) | undefined;
  const fontsLoaded = new Promise<void>((resolve) => {
    resolveFonts = resolve;
  });
  Object.defineProperty(document, 'fonts', {
    configurable: true,
    value: { load: vi.fn(() => fontsLoaded) },
  });

  await renderPane();
  const fitAddon = currentTerm().addons[0];
  if (fitAddon === undefined) {
    throw new Error('FitAddon was not loaded');
  }
  await act(async () => {
    root?.unmount();
  });
  root = null;
  await act(async () => {
    resolveFonts?.();
    await fontsLoaded;
    await Promise.resolve();
  });
  expect(fitAddon.fitCalls).toBe(0);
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
  const host = container.querySelector('.wd-term-host');
  if (host === null) throw new Error('no terminal host');
  vi.spyOn(host, 'getBoundingClientRect').mockReturnValue({
    width: 900, height: 600, top: 0, left: 0, right: 900, bottom: 600, x: 0, y: 0, toJSON: () => ({}),
  });
  let frame: FrameRequestCallback | undefined;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frame = callback;
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', () => {});

  await act(async () => {
    observer.trigger();
    frame?.(0);
    frame?.(16);
  });

  expect(ws.controlFrames.at(-1)).toEqual({ type: 'resize', cols: 120, rows: 40 });
});

it('stops sending input without obscuring the terminal after writer-revoked', async () => {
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

  expect(container.textContent).toContain('Read-only — another writer is attached');
  expect(container.querySelector('.wd-term-dim')).toBeNull();
  expect(container.querySelector('.wd-term-readonly')).not.toBeNull();
  expect(container.querySelector('.wd-term-readonly')?.nextElementSibling).toBe(container.querySelector('.wd-term-host'));

  await act(async () => {
    term.emitData('after');
  });
  expect(ws.binaryFrames.length).toBe(1); // no new input was sent
});

it('refits on the next frame when a hidden host becomes visible after socket and font readiness', async () => {
  let rect = { width: 0, height: 0 };
  let pendingFrame: FrameRequestCallback | undefined;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    pendingFrame = callback;
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', () => {});
  await renderPane();
  const ws = FakeWebSocketClass.instances[0] as FakeWebSocket;
  const term = currentTerm();
  const fitAddon = term.addons[0];
  const host = container.querySelector('.wd-term-host');
  const observer = FakeResizeObserverClass.instances.at(-1);
  if (fitAddon === undefined || host === null || observer === undefined) throw new Error('terminal setup incomplete');
  vi.spyOn(host, 'getBoundingClientRect').mockImplementation(() => ({
    ...rect, top: 0, left: 0, right: rect.width, bottom: rect.height, x: 0, y: 0, toJSON: () => ({}),
  }));
  fitAddon.fitCols = 0;
  await driveReady(ws);
  expect(ws.controlFrames.some((frame) => frame.type === 'resize')).toBe(false);

  rect = { width: 1000, height: 700 };
  fitAddon.fitCols = 140;
  fitAddon.fitRows = 44;
  await act(async () => {
    observer.trigger();
    expect(pendingFrame).toBeDefined();
    pendingFrame?.(0);
    pendingFrame?.(16);
  });
  expect(ws.controlFrames.at(-1)).toEqual({ type: 'resize', cols: 140, rows: 44 });
});

it('waits through interim visible geometry and resizes to the settled first-render grid', async () => {
  let rect = { width: 0, height: 0 };
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  });
  vi.stubGlobal('cancelAnimationFrame', () => {});
  await renderPane();
  const ws = FakeWebSocketClass.instances[0] as FakeWebSocket;
  const term = currentTerm();
  const fitAddon = term.addons[0];
  const host = container.querySelector('.wd-term-host');
  const observer = FakeResizeObserverClass.instances.at(-1);
  if (fitAddon === undefined || host === null || observer === undefined) throw new Error('terminal setup incomplete');
  vi.spyOn(host, 'getBoundingClientRect').mockImplementation(() => ({
    ...rect, top: 0, left: 0, right: rect.width, bottom: rect.height, x: 0, y: 0, toJSON: () => ({}),
  }));
  fitAddon.fitCols = 0;
  await driveReady(ws);
  expect(ws.controlFrames.some((frame) => frame.type === 'resize')).toBe(false);

  rect = { width: 700, height: 400 };
  await act(async () => {
    observer.trigger();
    frames.shift()?.(0);
  });
  expect(ws.controlFrames.some((frame) => frame.type === 'resize')).toBe(false);

  rect = { width: 1100, height: 720 };
  fitAddon.fitCols = 150;
  fitAddon.fitRows = 48;
  await act(async () => {
    frames.shift()?.(16);
    frames.shift()?.(32);
  });
  expect(fitAddon.fitCalls).toBeGreaterThan(0);
  expect(ws.controlFrames.at(-1)).toEqual({ type: 'resize', cols: 150, rows: 48 });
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

it('falls back to read-only observer after writer conflict and blocks all input while retaining output', async () => {
  const handle: { current: TerminalInputHandle | null } = { current: null };
  await renderPane({ inputHandle: handle });
  const writerSocket = FakeWebSocketClass.instances[0] as FakeWebSocket;
  await driveReady(writerSocket);

  await act(async () => {
    writerSocket.message(JSON.stringify({ type: 'error', code: 'WRITER_CONFLICT', message: 'another writer is attached' }));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body))).toEqual({
    cols: 80,
    rows: 24,
    mode: 'observe',
  });
  const observerSocket = FakeWebSocketClass.instances[1] as FakeWebSocket;
  await driveReady(observerSocket, false);
  expect(container.textContent).toContain('Read-only — another writer is attached');

  const term = currentTerm();
  await act(async () => {
    term.emitData('typing');
    term.paste('paste');
    handle.current?.send('helper');
    observerSocket.message(new TextEncoder().encode('remote output'));
  });
  expect(observerSocket.binaryFrames).toHaveLength(0);
  expect(term.written.at(-1)).toBeInstanceOf(Uint8Array);
  expect(Array.from(term.written.at(-1) as Uint8Array)).toEqual(Array.from(new TextEncoder().encode('remote output')));

  await act(async () => {
    observerSocket.abnormalClose();
    await vi.advanceTimersByTimeAsync(1_000);
  });
  expect(fetchMock).toHaveBeenCalledTimes(3);
  expect(JSON.parse(String((fetchMock.mock.calls[2] as unknown as [string, RequestInit])[1].body))).toMatchObject({
    mode: 'observe',
  });
});

it('lets an observer explicitly take over with a fresh ticket and upgrades only after ready', async () => {
  await renderPane();
  const writerSocket = FakeWebSocketClass.instances[0] as FakeWebSocket;
  await driveReady(writerSocket);
  await act(async () => {
    writerSocket.message(JSON.stringify({ type: 'error', code: 'WRITER_CONFLICT', message: 'another writer is attached' }));
    await Promise.resolve();
    await Promise.resolve();
  });
  const observerSocket = FakeWebSocketClass.instances[1] as FakeWebSocket;
  await driveReady(observerSocket, false);

  const takeOver = container.querySelector<HTMLButtonElement>('button');
  expect(takeOver?.textContent).toBe('Take over');
  expect(takeOver?.getAttribute('aria-label')).toBeNull(); // visible button text is its accessible name

  await act(async () => {
    takeOver?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(JSON.parse(String((fetchMock.mock.calls[2] as unknown as [string, RequestInit])[1].body))).toMatchObject({
    cols: 80,
    rows: 24,
    mode: 'write',
    takeover: true,
  });
  expect(observerSocket.binaryFrames).toHaveLength(0);
  const takeoverSocket = FakeWebSocketClass.instances[2] as FakeWebSocket;
  await driveReady(takeoverSocket, true);
  const term = currentTerm();
  await act(async () => {
    term.emitData('writer input');
  });
  expect(takeoverSocket.binaryFrames).toHaveLength(1);
  expect(container.querySelector('button')).toBeNull();
});

it('remains an observer and reports a failed takeover request', async () => {
  await renderPane();
  const writerSocket = FakeWebSocketClass.instances[0] as FakeWebSocket;
  await driveReady(writerSocket);
  await act(async () => {
    writerSocket.message(JSON.stringify({ type: 'error', code: 'WRITER_CONFLICT', message: 'another writer is attached' }));
    await Promise.resolve();
    await Promise.resolve();
  });
  await driveReady(FakeWebSocketClass.instances[1] as FakeWebSocket, false);
  fetchMock.mockImplementationOnce(async () =>
    new Response(JSON.stringify({
      error: { code: 'TAKEOVER_DENIED', message: 'Takeover denied.', retryable: false, requestId: 'request-1' },
    }), {
      status: 409,
      headers: { 'content-type': 'application/json' },
    }),
  );

  await act(async () => {
    container.querySelector<HTMLButtonElement>('button')?.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(paneStatus()).toBe('error');
  expect(container.textContent).toContain('Read-only — another writer is attached');
  expect(container.textContent).toContain('Takeover denied.');
  expect(container.querySelector('button')?.textContent).toBe('Take over');
  const term = currentTerm();
  await act(async () => {
    term.emitData('still read only');
  });
  expect((FakeWebSocketClass.instances[1] as FakeWebSocket).binaryFrames).toHaveLength(0);
});

it('surfaces a failed observer attach instead of silently retrying', async () => {
  await renderPane();
  const ws = FakeWebSocketClass.instances[0] as FakeWebSocket;
  await driveReady(ws);
  await act(async () => {
    ws.message(JSON.stringify({ type: 'error', code: 'WRITER_CONFLICT', message: 'another writer is attached' }));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
  const observer = FakeWebSocketClass.instances[1] as FakeWebSocket;
  await driveReady(observer);
  await act(async () => {
    observer.message(JSON.stringify({ type: 'error', code: 'TRANSPORT_UNAVAILABLE', message: 'Observer unavailable.' }));
  });
  expect(paneStatus()).toBe('error');
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(container.textContent).toContain('Observer unavailable.');
});

it('shows stopped state without requesting an attach ticket', async () => {
  await renderPane({ process: 'stopped', onRestartTerminal: vi.fn() });
  expect(paneStatus()).toBe('stopped');
  expect(container.textContent).toContain('Terminal is stopped.');
  expect(container.querySelector('button')?.textContent).toBe('Restart terminal');
  expect(fetchMock).not.toHaveBeenCalled();
});

it('shows SSH reconnect guidance without an inline action when host is not connected', async () => {
  await renderPane({ process: 'stopped', hostConnected: false });
  expect(container.textContent).toContain('Reconnect the SSH host from the header');
  expect(container.querySelector('button')).toBeNull();
});

it('invokes the supplied restart confirmation action for a stopped terminal', async () => {
  const onRestartTerminal = vi.fn();
  await renderPane({ process: 'stopped', onRestartTerminal });
  const button = [...container.querySelectorAll('button')].find((item) => item.textContent === 'Restart terminal');
  act(() => button?.click());
  expect(onRestartTerminal).toHaveBeenCalledOnce();
});

it('does not retry a stopped server error frame', async () => {
  await renderPane();
  const ws = FakeWebSocketClass.instances[0]!;
  await driveReady(ws);
  await act(async () => {
    ws.message(JSON.stringify({ type: 'error', code: 'TERMINAL_STOPPED', message: 'Terminal is stopped.' }));
  });
  expect(paneStatus()).toBe('stopped');
  await act(async () => {
    ws.close(1008);
    vi.advanceTimersByTime(30_000);
  });
  expect(ticketCounter).toBe(1);
});

it('exposes the imperative send path through inputHandle and clears it on dispose', async () => {
  const handle: { current: TerminalInputHandle | null } = { current: null };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<TerminalPane projectId="p1" terminal={terminalFixture} inputHandle={handle} />);
  });

  const ws = FakeWebSocketClass.instances[0] as FakeWebSocket;
  await driveReady(ws);

  // Attached writer: handle.send writes the same raw BINARY frame as onData.
  expect(handle.current).not.toBeNull();
  expect(typeof handle.current?.focus).toBe('function');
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
    root?.unmount();
  });
  root = null;
  expect(handle.current).toBeNull();
});

it('encodes accessory keys according to xterm modes and preserves the binary input pipeline', async () => {
  const handle: { current: TerminalInputHandle | null } = { current: null };
  await renderPane({ inputHandle: handle });
  const ws = FakeWebSocketClass.instances[0] as FakeWebSocket;
  await driveReady(ws);
  const term = FakeTerminalClass.instances[0] as FakeTerminal;
  const sendKey = (key: string, modifiers?: Parameters<TerminalInputHandle['sendKey']>[1]) =>
    handle.current?.sendKey(key, modifiers);

  expect(sendKey('ArrowUp')).toBe(true);
  expect(sendKey('ArrowUp', { ctrl: true, shift: true })).toBe(true);
  expect(sendKey('Tab', { shift: true })).toBe(true);
  for (const key of ['Escape', 'Delete', 'Insert', 'Home', 'End', 'PageUp', 'PageDown',
    'ArrowDown', 'ArrowLeft', 'ArrowRight']) expect(sendKey(key)).toBe(true);
  for (let i = 1; i <= 12; i += 1) expect(sendKey(`F${i}`)).toBe(true);
  expect(sendKey('Enter')).toBe(true);
  expect(sendKey('Backspace')).toBe(true);
  expect(sendKey('q', { ctrl: true })).toBe(true);
  expect(sendKey('x', { alt: true, meta: true })).toBe(true);
  term.modes.applicationCursorKeysMode = true;
  expect(sendKey('ArrowUp')).toBe(true);
  term.modes.applicationKeypadMode = true;
  expect(sendKey('Numpad1')).toBe(true);
  const values = ws.binaryFrames.map((frame) => new TextDecoder().decode(frame));
  expect(values).toEqual([
    '\x1b[A', '\x1b[1;6A', '\x1b[Z',
    '\x1b', '\x1b[3~', '\x1b[2~', '\x1b[H', '\x1b[F', '\x1b[5~', '\x1b[6~',
    '\x1b[B', '\x1b[D', '\x1b[C',
    '\x1bOP', '\x1bOQ', '\x1bOR', '\x1bOS',
    '\x1b[15~', '\x1b[17~', '\x1b[18~', '\x1b[19~', '\x1b[20~',
    '\x1b[21~', '\x1b[23~', '\x1b[24~', '\r', '\x7f', '\x11', '\x1bx', '\x1bOA', '\x1bOq',
  ]);
});

it('routes paste through xterm and ignores composition and unavailable input contexts', async () => {
  const handle: { current: TerminalInputHandle | null } = { current: null };
  await renderPane({ inputHandle: handle });
  const ws = FakeWebSocketClass.instances[0] as FakeWebSocket;
  await driveReady(ws);
  const term = FakeTerminalClass.instances[0] as FakeTerminal;
  expect(handle.current?.paste('composed clipboard')).toBe(true);
  expect(term.pasted).toEqual(['composed clipboard']);
  const consumed = vi.fn();
  handle.current?.setAccessoryModifiers({ ctrl: true, alt: false, shift: false }, consumed);
  const compose = new KeyboardEvent('keydown', { key: 'Process', bubbles: true });
  expect(term.keyHandler?.(compose)).toBe(true);
  expect(consumed).not.toHaveBeenCalled();
  const shortcut = new KeyboardEvent('keydown', { key: 'a', bubbles: true });
  expect(term.keyHandler?.(shortcut)).toBe(false);
  expect(consumed).toHaveBeenCalledOnce();
  expect(ws.binaryFrames.map((frame) => new TextDecoder().decode(frame))).toEqual(['composed clipboard', '\x01']);
  await act(async () => {
    ws.message(JSON.stringify({ type: 'writer-revoked' }));
  });
  expect(handle.current?.sendKey('Enter')).toBe(false);
  expect(handle.current?.paste('blocked')).toBe(false);
});

it('refits on viewport resize but only keeps focused input visible on viewport scroll, then cleans up', async () => {
  const viewport = makeVisualViewport({ height: 844, width: 390 });
  installVisualViewport(viewport);
  await renderPane();
  const ws = FakeWebSocketClass.instances[0] as FakeWebSocket;
  await driveReady(ws);

  const term = currentTerm();
  const fitAddon = term.addons[0];
  if (fitAddon === undefined) {
    throw new Error('FitAddon was not loaded');
  }
  expect(document.documentElement.style.getPropertyValue('--wd-viewport-height')).toBe('844px');

  // Virtual keyboard opens: visualViewport shrinks, FitAddon recomputes.
  fitAddon.fitCols = 52;
  fitAddon.fitRows = 20;
  viewport.height = 420;
  await act(async () => {
    viewport.dispatch('resize');
    await vi.advanceTimersByTimeAsync(40);
  });
  expect(ws.controlFrames.at(-1)).toEqual({ type: 'resize', cols: 52, rows: 20 });
  expect(document.documentElement.style.getPropertyValue('--wd-viewport-height')).toBe('420px');

  // Scrolling the visual viewport must not trigger costly terminal refits or
  // resize frames, but it must still keep a focused input visible.
  fitAddon.fitCols = 60;
  fitAddon.fitRows = 18;
  viewport.offsetTop = 100;
  const textarea = term.textarea;
  if (textarea === null) {
    throw new Error('xterm textarea was not mounted');
  }
  textarea.focus();
  textarea.getBoundingClientRect = () =>
    ({ top: 50, bottom: 70, left: 0, right: 100, width: 100, height: 20, x: 0, y: 50, toJSON: () => ({}) }) as DOMRect;
  const scrollIntoView = vi.fn();
  textarea.scrollIntoView = scrollIntoView;
  const fitCallsBeforeScroll = fitAddon.fitCalls;
  const framesBeforeScroll = ws.controlFrames.length;
  await act(async () => {
    viewport.dispatch('scroll');
  });
  expect(fitAddon.fitCalls).toBe(fitCallsBeforeScroll);
  expect(ws.controlFrames).toHaveLength(framesBeforeScroll);
  expect(scrollIntoView).toHaveBeenCalledOnce();
  expect(viewport.listenerCount()).toBeGreaterThan(0);

  await act(async () => {
    root?.unmount();
  });
  root = null;
  expect(viewport.listenerCount()).toBe(0);
  expect(document.documentElement.style.getPropertyValue('--wd-viewport-height')).toBe('');
});

it('auto-focuses the terminal input on mobile ready/visibility and exposes focus without sending input', async () => {
  setMobileMatchMedia(true);
  const handle: { current: TerminalInputHandle | null } = { current: null };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<TerminalPane projectId="p1" terminal={terminalFixture} inputHandle={handle} />);
  });
  const ws = FakeWebSocketClass.instances[0] as FakeWebSocket;
  await driveReady(ws);

  const term = currentTerm();
  expect(term.focused).toBeGreaterThanOrEqual(1);
  const focusedAfterReady = term.focused;

  // The pane starts display:none on mobile; becoming visible refocuses once.
  const host = container.querySelector('.wd-term-host') as HTMLElement;
  host.getBoundingClientRect = () =>
    ({ width: 390, height: 600, top: 0, left: 0, right: 390, bottom: 600, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  const observer = FakeResizeObserverClass.instances.at(-1);
  if (observer === undefined) {
    throw new Error('no resize observer');
  }
  await act(async () => {
    observer.trigger();
  });
  expect(term.focused).toBe(focusedAfterReady + 1);
  await act(async () => {
    observer.trigger();
  });
  expect(term.focused).toBe(focusedAfterReady + 1);

  // Imperative focus restores the textarea without emitting terminal bytes.
  const framesBefore = ws.binaryFrames.length;
  await act(async () => {
    handle.current?.focus();
  });
  expect(term.focused).toBe(focusedAfterReady + 2);
  expect(ws.binaryFrames.length).toBe(framesBefore);
});

it('does not auto-focus or intercept desktop ready', async () => {
  setMobileMatchMedia(false);
  await renderPane();
  const ws = FakeWebSocketClass.instances[0] as FakeWebSocket;
  await driveReady(ws);
  expect(currentTerm().focused).toBe(0);
});

it('maps vertical mobile alternate-buffer swipes for every runtime to bounded page input', async () => {
  for (const runtime of ['shell', 'claude', 'opencode'] as const) {
    setMobileMatchMedia(true);
    await renderPane({ runtime });
    const ws = FakeWebSocketClass.instances.at(-1) as FakeWebSocket;
    await driveReady(ws);
    const term = currentTerm();
    term.setBufferType('alternate');
    const host = container.querySelector('.wd-term-host');
    if (host === null) {
      throw new Error('terminal host was not mounted');
    }

    await act(async () => {
      dispatchTouch(host, 'touchstart', 120, 280);
      const move = dispatchTouch(host, 'touchmove', 120, 160);
      expect(move.defaultPrevented).toBe(true);
      dispatchTouch(document, 'touchend', 120, 160);
    });
    expect(ws.binaryFrames.at(-1)).toEqual(new TextEncoder().encode('\x1b[6~'));

    await act(async () => {
      dispatchTouch(host, 'touchstart', 120, 160);
      dispatchTouch(host, 'touchmove', 120, 280);
      dispatchTouch(document, 'touchend', 120, 280);
    });
    expect(ws.binaryFrames.at(-1)).toEqual(new TextEncoder().encode('\x1b[5~'));
    expect(container.querySelector('.wd-term-pane')?.getAttribute('data-wd-buffer')).toBe('alternate');
    await act(async () => {
      dispatchTouch(host, 'touchstart', 120, 800);
      dispatchTouch(host, 'touchmove', 120, 0);
      dispatchTouch(document, 'touchend', 120, 0);
    });
    expect(ws.binaryFrames.at(-1)).toEqual(new TextEncoder().encode('\x1b[6~'.repeat(4)));
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
});

it('preserves native normal-buffer scrolling and desktop touch behavior', async () => {
  setMobileMatchMedia(true);
  await renderPane({ runtime: 'shell' });
  const ws = FakeWebSocketClass.instances[0] as FakeWebSocket;
  await driveReady(ws);
  const host = container.querySelector('.wd-term-host');
  if (host === null) {
    throw new Error('terminal host was not mounted');
  }
  await act(async () => {
    dispatchTouch(host, 'touchstart', 120, 280);
    const move = dispatchTouch(host, 'touchmove', 120, 160);
    expect(move.defaultPrevented).toBe(false);
    dispatchTouch(document, 'touchend', 120, 160);
  });
  expect(ws.binaryFrames).toHaveLength(0);
  expect(container.querySelector('.wd-term-pane')?.getAttribute('data-wd-buffer')).toBe('normal');

  await act(async () => {
    root?.unmount();
  });
  root = null;
  setMobileMatchMedia(false);
  await renderPane({ runtime: 'opencode' });
  const desktopWs = FakeWebSocketClass.instances.at(-1) as FakeWebSocket;
  await driveReady(desktopWs);
  const desktopHost = container.querySelector('.wd-term-host');
  if (desktopHost === null) {
    throw new Error('desktop terminal host was not mounted');
  }
  await act(async () => {
    dispatchTouch(desktopHost, 'touchstart', 120, 280);
    dispatchTouch(desktopHost, 'touchmove', 120, 160);
    dispatchTouch(document, 'touchend', 120, 160);
  });
  expect(desktopWs.binaryFrames).toHaveLength(0);
});

it('copies the exact selection and lets native paste events deliver clipboard text through xterm', async () => {
  let systemClipboard = '';
  const writeText = vi.fn(async (text: string) => {
    systemClipboard = text;
  });
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  await renderPane();
  const ws = FakeWebSocketClass.instances[0] as FakeWebSocket;
  await driveReady(ws);
  const term = currentTerm();
  term.selection = '  exact selected terminal\r\ntext  ';
  await act(async () => {
    expect(dispatchTerminalKey(term, 'c', { ctrlKey: true }).defaultPrevented).toBe(false);
    await Promise.resolve();
  });
  expect(writeText).toHaveBeenCalledWith('  exact selected terminal\r\ntext  ');
  const ctrlPaste = dispatchTerminalKey(term, 'v', { ctrlKey: true });
  expect(term.keyHandler?.(ctrlPaste)).toBe(false);
  expect(ctrlPaste.defaultPrevented).toBe(false);
  const nativePaste = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(nativePaste, 'clipboardData', {
    value: { getData: (type: string) => (type === 'text/plain' ? systemClipboard : '') },
  });
  term.textarea?.dispatchEvent(nativePaste);
  expect(term.pasted).toEqual(['  exact selected terminal\r\ntext  ']);
  expect(ws.binaryFrames.at(-1)).toEqual(new TextEncoder().encode('  exact selected terminal\r\ntext  '));

  expect(dispatchTerminalKey(term, 'c', { ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(false);
  expect(dispatchTerminalKey(term, 'c', { metaKey: true }).defaultPrevented).toBe(false);
  for (const modifiers of [{ ctrlKey: true, shiftKey: true }, { metaKey: true }]) {
    const pasteKey = dispatchTerminalKey(term, 'v', modifiers);
    expect(term.keyHandler?.(pasteKey)).toBe(false);
    expect(pasteKey.defaultPrevented).toBe(false);
  }
  term.selection = '';
  expect(dispatchTerminalKey(term, 'c', { ctrlKey: true }).defaultPrevented).toBe(false);
  term.emitData('\x03');
  expect(ws.binaryFrames.at(-1)).toEqual(new TextEncoder().encode('\x03'));
});

it('copies selected xterm text automatically when a drag selection is released', async () => {
  let systemClipboard = '';
  const writeText = vi.fn(async (text: string) => {
    systemClipboard = text;
  });
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  await renderPane();
  const ws = FakeWebSocketClass.instances[0] as FakeWebSocket;
  await driveReady(ws);
  const term = currentTerm();
  await act(async () => {
    term.textarea?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    const release = new MouseEvent('mouseup', { bubbles: true });
    term.textarea?.addEventListener(
      'mouseup',
      () => {
        term.selection = 'drag-selected text';
      },
      { once: true },
    );
    term.textarea?.dispatchEvent(release);
    await Promise.resolve();
  });
  expect(writeText).toHaveBeenCalledWith('drag-selected text');
  const nativePaste = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(nativePaste, 'clipboardData', {
    value: { getData: (type: string) => (type === 'text/plain' ? systemClipboard : '') },
  });
  term.textarea?.dispatchEvent(nativePaste);
  expect(term.pasted).toEqual(['drag-selected text']);
  expect(ws.binaryFrames.at(-1)).toEqual(new TextEncoder().encode('drag-selected text'));
});

it('falls back to synchronous browser copy when Clipboard API rejects', async () => {
  let systemClipboard = '';
  const writeText = vi.fn().mockRejectedValue(new Error('denied'));
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  Object.defineProperty(document, 'execCommand', {
    configurable: true,
    value: vi.fn((command: string) => {
      if (command !== 'copy' || !(document.activeElement instanceof HTMLTextAreaElement)) {
        return false;
      }
      const temporary = document.activeElement;
      systemClipboard = temporary.value.slice(temporary.selectionStart, temporary.selectionEnd);
      return true;
    }),
  });
  await renderPane();
  const ws = FakeWebSocketClass.instances[0] as FakeWebSocket;
  await driveReady(ws);
  const term = currentTerm();
  await act(async () => {
    term.textarea?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    term.textarea?.addEventListener(
      'mouseup',
      () => {
        term.selection = 'fallback-selected text';
      },
      { once: true },
    );
    term.textarea?.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(writeText).toHaveBeenCalledWith('fallback-selected text');
  expect(systemClipboard).toBe('fallback-selected text');
  expect(document.getElementById('toast')).toBeNull();

  const nativePaste = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(nativePaste, 'clipboardData', {
    value: { getData: (type: string) => (type === 'text/plain' ? systemClipboard : '') },
  });
  term.textarea?.dispatchEvent(nativePaste);
  expect(ws.binaryFrames.at(-1)).toEqual(new TextEncoder().encode('fallback-selected text'));
});

it('handles only valid OSC 52 clipboard writes and consumes unsupported payloads', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  await renderPane();
  const term = currentTerm();
  const handleOsc52 = term.oscHandlers.get(52);
  expect(handleOsc52).toBeDefined();
  if (handleOsc52 === undefined) {
    throw new Error('OSC 52 handler was not registered');
  }
  const text = 'OpenCode clipboard ✓';
  const bytes = new TextEncoder().encode(text);
  const base64 = btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''));
  expect(handleOsc52(`c;${base64}`)).toBe(true);
  expect(writeText).toHaveBeenCalledOnce();
  expect(writeText).toHaveBeenCalledWith(text);

  writeText.mockClear();
  const invalidPayloads = [
    '?',
    'c;?',
    'p;SGVsbG8=',
    'c;%%%not-base64%%%',
    `c;${'A'.repeat(1_400_004)}`,
  ];
  for (const payload of invalidPayloads) {
    expect(handleOsc52(payload)).toBe(true);
  }
  expect(writeText).not.toHaveBeenCalled();
  await act(async () => {
    root?.unmount();
  });
  root = null;
  expect(term.oscHandlers.has(52)).toBe(false);
});

it('rejects OSC 52 payloads containing invalid UTF-8', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  await renderPane();
  const handleOsc52 = currentTerm().oscHandlers.get(52);
  if (handleOsc52 === undefined) {
    throw new Error('OSC 52 handler was not registered');
  }
  expect(handleOsc52(`c;${btoa(String.fromCharCode(0xff))}`)).toBe(true);
  expect(writeText).not.toHaveBeenCalled();
});

it('dispatches real xterm OSC 52 sequences with the handler payload shape', async () => {
  const { Terminal: ActualTerminal } = await vi.importActual<typeof import('@xterm/xterm')>('@xterm/xterm');
  const term = new ActualTerminal({ rows: 2, cols: 10 });
  try {
    const payloads: string[] = [];
    const subscription = term.parser.registerOscHandler(52, (payload) => {
      payloads.push(payload);
      return true;
    });
    const encoded = btoa('local test');
    const parsed = new Promise<void>((resolve) => {
      term.write(`\u001b]52;c;${encoded}\u0007`, resolve);
    });
    await vi.runOnlyPendingTimersAsync();
    await parsed;
    expect(payloads).toEqual([`c;${encoded}`]);
    subscription.dispose();
  } finally {
    term.dispose();
  }
});

it('shows one non-spammy error when an OSC 52 clipboard write is rejected', async () => {
  const writeText = vi.fn().mockRejectedValue(new Error('denied'));
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  await renderPane();
  const handleOsc52 = currentTerm().oscHandlers.get(52);
  if (handleOsc52 === undefined) {
    throw new Error('OSC 52 handler was not registered');
  }
  const encoded = btoa('remote text');
  expect(handleOsc52(`c;${encoded}`)).toBe(true);
  expect(handleOsc52(`c;${encoded}`)).toBe(true);
  await Promise.resolve();
  await Promise.resolve();
  expect(writeText).toHaveBeenCalledTimes(2);
  expect(document.getElementById('toast')?.textContent).toBe('OpenCode clipboard write blocked by browser.');
});

it('keeps the desktop terminal context menu suppressed and reports clipboard write rejection', async () => {
  setMobileMatchMedia(false);
  const writeText = vi.fn().mockRejectedValue(new Error('denied'));
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  Object.defineProperty(document, 'execCommand', { configurable: true, value: vi.fn(() => false) });
  await renderPane();
  const term = currentTerm();
  const contextMenu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
  term.textarea?.dispatchEvent(contextMenu);
  expect(contextMenu.defaultPrevented).toBe(true);

  term.selection = 'selected';
  await act(async () => {
    expect(dispatchTerminalKey(term, 'c', { ctrlKey: true }).defaultPrevented).toBe(false);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(document.getElementById('toast')?.textContent).toBe('Clipboard access denied.');
});

it('allows the native mobile context menu for long-press paste', async () => {
  setMobileMatchMedia(true);
  await renderPane();
  const host = container.querySelector('.wd-term-host');
  if (host === null) {
    throw new Error('terminal host was not mounted');
  }
  const contextMenu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
  host.dispatchEvent(contextMenu);
  expect(contextMenu.defaultPrevented).toBe(false);
  const term = currentTerm();
  const nativePaste = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(nativePaste, 'clipboardData', {
    value: { getData: (type: string) => (type === 'text/plain' ? 'mobile pasted text' : '') },
  });
  term.textarea?.dispatchEvent(nativePaste);
  expect(nativePaste.defaultPrevented).toBe(false);
  expect(term.pasted).toEqual(['mobile pasted text']);
});

it('focuses desktop xterm after ready only for an explicit selection request', async () => {
  setMobileMatchMedia(false);
  await renderPane({ focusRequest: { terminalId: 't1', sequence: 1 } });
  const ws = FakeWebSocketClass.instances[0] as FakeWebSocket;
  expect(currentTerm().focused).toBe(0);
  await driveReady(ws);
  expect(currentTerm().focused).toBe(1);
});

it('does not steal focus from a dialog/control opened while desktop attach is pending', async () => {
  setMobileMatchMedia(false);
  await renderPane({ focusRequest: { terminalId: 't1', sequence: 1 } });
  const control = document.createElement('button');
  document.body.append(control);
  control.focus();
  const ws = FakeWebSocketClass.instances[0] as FakeWebSocket;
  await driveReady(ws);
  expect(document.activeElement).toBe(control);
  expect(currentTerm().focused).toBe(0);
  control.remove();
});

it('keeps a first selection focus request for the newly selected terminal instead of the previously attached one', async () => {
  setMobileMatchMedia(false);
  await renderPane();
  const initialSocket = FakeWebSocketClass.instances[0] as FakeWebSocket;
  await driveReady(initialSocket);
  const previouslySelectedTerm = currentTerm();

  await act(async () => {
    root?.render(
      <TerminalPane
        projectId="p1"
        terminal={{ ...terminalFixture, id: 't2' }}
        focusRequest={{ terminalId: 't2', sequence: 1 }}
      />,
    );
  });
  await act(async () => {
    await Promise.resolve();
  });
  expect(previouslySelectedTerm.focused).toBe(0);
  const newlySelectedSocket = FakeWebSocketClass.instances[1] as FakeWebSocket;
  await driveReady(newlySelectedSocket);
  expect(currentTerm().focused).toBe(1);
});

it('does not offer a reconnect CTA for non-stopped terminal errors', async () => {
  await renderPane({ hostConnected: true });
  const ws = FakeWebSocketClass.instances[0] as FakeWebSocket;
  await driveReady(ws);

  await act(async () => {
    ws.message(
      JSON.stringify({
        type: 'error',
        code: 'SSH_AUTH_FAILED',
        message: 'SSH authentication failed.',
      }),
    );
  });
  expect(paneStatus()).toBe('error');
  const alert = container.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain('SSH authentication failed.');
  expect(alert?.querySelector('button')).toBeNull();
  expect(alert?.textContent).not.toContain('stopped');

  // The server error remains terminal for this socket: no blind retry.
  await act(async () => {
    ws.abnormalClose();
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });
  expect(paneStatus()).toBe('error');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(FakeWebSocketClass.instances.length).toBe(1);
});

it('shows terminal attach errors without an inline reconnect action', async () => {
  await renderPane();
  const ws = FakeWebSocketClass.instances[0] as FakeWebSocket;
  await driveReady(ws);
  await act(async () => {
    ws.message(
      JSON.stringify({
        type: 'error',
        code: 'SSH_AUTH_FAILED',
        message: 'SSH authentication failed.',
      }),
    );
  });
  const alert = container.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain('SSH authentication failed.');
  expect(alert?.querySelector('button')).toBeNull();
});

it('re-attaches with a fresh ticket and clears the error when reconnectEpoch changes', async () => {
  await renderPane({ reconnectEpoch: 0 });
  const first = FakeWebSocketClass.instances[0] as FakeWebSocket;
  await driveReady(first);
  await act(async () => {
    first.message(
      JSON.stringify({
        type: 'error',
        code: 'SSH_AUTH_FAILED',
        message: 'SSH authentication failed.',
      }),
    );
  });
  expect(paneStatus()).toBe('error');
  expect(fetchMock).toHaveBeenCalledTimes(1);

  await act(async () => {
    root?.render(
      <TerminalPane
        projectId="p1"
        terminal={terminalFixture}
        reconnectEpoch={1}
      />,
    );
  });

  expect(fetchMock).toHaveBeenCalledTimes(2);
  const second = FakeWebSocketClass.instances[1] as FakeWebSocket;
  expect(second).not.toBe(first);
  expect(paneStatus()).toBe('connecting');
  expect(container.querySelector('[role="alert"]')).toBeNull();
  await driveReady(second);
  expect(paneStatus()).toBe('attached');
  expect(second.controlFrames[0]).toEqual({ type: 'attach', ticket: 'ticket-2' });
});
