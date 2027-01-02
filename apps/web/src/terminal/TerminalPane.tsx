import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { WsServerFrameSchema, type Terminal as TerminalModel, type WsClientFrame } from '@workdeck/shared';
import { ApiError, requestAttachTicket } from '../api/client';
import { showToast } from '../components/toast';
import { MOBILE_VIEWPORT_QUERY } from '../mobileViewport';
import { encodeTerminalKey, type TerminalKeyModifiers } from './encodeTerminalKey';

declare global {
  interface Window {
    /**
     * Dev-only test hook for the G1 e2e spec: the live xterm instance of the
     * currently open pane (set in dev mode only, never in production builds).
     */
    __wdTerm?: Terminal;
  }
}

export interface TerminalPaneProps {
  projectId: string;
  terminal: TerminalModel;
  /** Incremented for explicit user selection; never implies mount autofocus. */
  focusRequest?: { terminalId: string; sequence: number } | null | undefined;
  /**
   * Optional imperative send-path (G2 mobile helper keys): while the pane is
   * attached, `inputHandle.current` is a `{send(data)}` object that writes
   * raw keystroke bytes to the terminal socket exactly like xterm's onData
   * (writers only; observer/revoked panes send nothing). The ref is nulled on
   * detach. Additive: omitted by the G1 harness and pane tests.
   */
  inputHandle?: RefObject<TerminalInputHandle | null>;
  /** Opens WorkspacePage's existing restart confirmation for stopped terminals. */
  onRestartTerminal?: (() => void) | undefined;
  /** False for SSH hosts whose connection state is anything but `connected`. */
  hostConnected?: boolean | undefined;
  /** False when Workdeck access is explicitly disabled for this SSH host. */
  workdeckAccessEnabled?: boolean | undefined;
  /** Changing this value re-runs attach with a fresh single-use ticket. */
  reconnectEpoch?: number | undefined;
}

/**
 * Handle exposed through `TerminalPaneProps.inputHandle` — see its doc
 * comment. `send` encodes UTF-8 and writes one BINARY frame of raw terminal
 * input bytes; it is a no-op until the socket is open and the pane is writer.
 * `focus` (G5, additive) focuses xterm's input textarea so mobile helper keys
 * can restore focus without touching the socket protocol.
 */
export interface TerminalInputHandle {
  send(data: string): void;
  focus(): void;
  blur(): void;
  sendKey(key: string, modifiers?: TerminalKeyModifiers): boolean;
  paste(text: string): boolean;
  setAccessoryModifiers(
    modifiers: { ctrl: boolean; alt: boolean; shift: boolean },
    onConsumed?: () => void,
  ): void;
}

function isMobileViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  try {
    return window.matchMedia(MOBILE_VIEWPORT_QUERY).matches;
  } catch {
    return false;
  }
}

type PaneStatus = 'connecting' | 'attached' | 'reconnecting' | 'error' | 'stopped';

const PING_INTERVAL_MS = 30_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 10_000;
const MOBILE_TUI_SWIPE_THRESHOLD_PX = 56;
const MOBILE_TUI_PAGE_STEP_PX = 160;
const MOBILE_TUI_MAX_PAGES_PER_SWIPE = 4;
const PAGE_UP_INPUT = '\x1b[5~';
const PAGE_DOWN_INPUT = '\x1b[6~';
const TERMINAL_FONT_FAMILY =
  '"Workdeck Noto Sans Mono", "Workdeck TUI Symbols", "Workdeck Nerd Font", monospace';
/** Term environment announced by the terminal (xterm-256color semantics). */
const XTERM_THEME = {
  // --terminal token from the approved baseline, with its text color.
  background: '#111111',
  foreground: '#d0d0d0',
  cursor: '#d0d0d0',
};

/**
 * Real terminal pane (docs/API-CONTRACTS.md "Terminal byte stream"):
 * POST attach-ticket (mode write) → WSS /terminal-stream → first TEXT
 * control frame {type:'attach'} → xterm on `ready`. Binary frames carry raw
 * terminal bytes both ways; JSON control frames carry resize/ping. Abnormal
 * closes reconnect with a fresh single-use ticket and exponential backoff.
 */
export default function TerminalPane({
  projectId,
  terminal,
  focusRequest = null,
  inputHandle,
  onRestartTerminal,
  hostConnected = true,
  workdeckAccessEnabled = true,
  reconnectEpoch,
}: TerminalPaneProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<PaneStatus>('connecting');
  const [revoked, setRevoked] = useState(false);
  const [observer, setObserver] = useState(false);
  const [takeoverPending, setTakeoverPending] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const attachReady = useRef(false);
  const terminalInstance = useRef<Terminal | null>(null);
  const takeoverRef = useRef<() => void>(() => {});
  const takeoverPendingRef = useRef(false);
  const pendingFocusRequest = useRef(focusRequest);

  const focusIfSelectionStillOwnsFocus = (term: Terminal): void => {
    const request = pendingFocusRequest.current;
    if (isMobileViewport() || request === null || request.terminalId !== terminal.id) {
      return;
    }
    const active = document.activeElement;
    const selectedCard = active instanceof HTMLElement && active.closest('.terminal-card') !== null;
    if (active === document.body || active === document.documentElement || selectedCard) {
      term.focus();
    }
    pendingFocusRequest.current = null;
  };

  useEffect(() => {
    if (focusRequest === null) {
      return;
    }
    pendingFocusRequest.current = focusRequest;
    if (focusRequest.terminalId === terminal.id && attachReady.current) {
      const term = terminalInstance.current;
      if (term !== null) {
        focusIfSelectionStillOwnsFocus(term);
      }
    }
  }, [focusRequest, terminal.id]);

  useEffect(() => {
    const host = hostRef.current;
    if (host === null) {
      return;
    }
    setStatus('connecting');
    attachReady.current = false;
    setRevoked(false);
    setObserver(false);
    setTakeoverPending(false);
    takeoverPendingRef.current = false;
    setErrorMessage(null);
    if (!hostConnected || !workdeckAccessEnabled) {
      setStatus('error');
      setErrorMessage(
        !workdeckAccessEnabled
          ? 'Workdeck access is disabled. The remote tmux session is still running; Connect the SSH host from the header to reattach.'
          : 'SSH host is not connected. Reconnect the SSH host from the header to reattach.',
      );
      return;
    }
    if (terminal.process === 'stopped') {
      setStatus('stopped');
      setErrorMessage('Terminal is stopped.');
      return;
    }
    const encoder = new TextEncoder();

    const term = new Terminal({
      fontSize: terminal.fontPx,
      fontFamily: TERMINAL_FONT_FAMILY,
      fontWeight: 400,
      fontWeightBold: 700,
      scrollback: 4000,
      cursorBlink: true,
      theme: XTERM_THEME,
    });
    const maxOsc52Bytes = 1024 * 1024;
    let osc52ErrorShown = false;
    const showOsc52Error = (): void => {
      if (!osc52ErrorShown) {
        osc52ErrorShown = true;
        showToast('OpenCode clipboard write blocked by browser.');
      }
    };
    const osc52Subscription = term.parser.registerOscHandler(52, (data) => {
      const separator = data.indexOf(';');
      if (separator < 0 || data.slice(0, separator) !== 'c') {
        return true;
      }
      const base64 = data.slice(separator + 1);
      const maxBase64Length = Math.ceil(maxOsc52Bytes / 3) * 4;
      if (
        base64.length > maxBase64Length ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64)
      ) {
        return true;
      }
      let text: string;
      try {
        const binary = atob(base64);
        if (binary.length > maxOsc52Bytes) {
          return true;
        }
        const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        return true;
      }
      try {
        const clipboard = navigator.clipboard;
        if (clipboard === undefined || clipboard === null || typeof clipboard.writeText !== 'function') {
          showOsc52Error();
          return true;
        }
        void clipboard.writeText(text).catch(showOsc52Error);
      } catch {
        showOsc52Error();
      }
      return true;
    });
    const copySelection = (): void => {
      if (!term.hasSelection()) {
        return;
      }
      const text = term.getSelection();
      const copyWithExecCommand = (): boolean => {
        const activeElement = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const inputSelection =
          activeElement instanceof HTMLInputElement || activeElement instanceof HTMLTextAreaElement
            ? {
                start: activeElement.selectionStart,
                end: activeElement.selectionEnd,
                direction: activeElement.selectionDirection,
              }
            : null;
        const documentSelection = document.getSelection();
        const savedRanges =
          documentSelection === null
            ? []
            : Array.from({ length: documentSelection.rangeCount }, (_, index) =>
                documentSelection.getRangeAt(index).cloneRange(),
              );
        const temporary = document.createElement('textarea');
        temporary.value = text;
        temporary.setAttribute('aria-hidden', 'true');
        temporary.tabIndex = -1;
        temporary.style.position = 'fixed';
        temporary.style.opacity = '0';
        temporary.style.pointerEvents = 'none';
        document.body.append(temporary);
        let copied = false;
        try {
          temporary.focus();
          temporary.select();
          temporary.setSelectionRange(0, temporary.value.length);
          copied = document.execCommand('copy');
        } catch {
          // Unsupported or denied synchronous copy.
        } finally {
          temporary.remove();
          try {
            if (activeElement?.isConnected) {
              activeElement.focus();
              if (
                inputSelection !== null &&
                (activeElement instanceof HTMLInputElement || activeElement instanceof HTMLTextAreaElement)
              ) {
                activeElement.setSelectionRange(
                  inputSelection.start,
                  inputSelection.end,
                  inputSelection.direction ?? undefined,
                );
              }
            }
            if (documentSelection !== null && savedRanges.length > 0) {
              documentSelection.removeAllRanges();
              for (const range of savedRanges) {
                documentSelection.addRange(range);
              }
            }
          } catch {
            // Focus or selection restoration is best-effort for browser controls.
          }
        }
        return copied;
      };

      let clipboardUnavailable = false;
      let writePromise: Promise<void> | null = null;
      try {
        const clipboard = navigator.clipboard;
        if (clipboard === undefined || clipboard === null || typeof clipboard.writeText !== 'function') {
          clipboardUnavailable = true;
        } else {
          writePromise = clipboard.writeText(text);
        }
      } catch {
        // The synchronous fallback below still runs in the user gesture.
      }
      const copiedSynchronously = copyWithExecCommand();
      if (writePromise !== null) {
        void writePromise.then(
          () => undefined,
          () => {
            if (!copiedSynchronously) {
              showToast('Clipboard access denied.');
            }
          },
        );
      } else if (!copiedSynchronously) {
        showToast(clipboardUnavailable ? 'Clipboard access unavailable.' : 'Clipboard access denied.');
      }
    };
    let selectionGesture = false;
    let touchStart: { x: number; y: number } | null = null;
    let touchDeltaY = 0;
    let touchScrollActive = false;
    const onSelectionStart = (): void => {
      selectionGesture = true;
    };
    const onSelectionRelease = (): void => {
      if (selectionGesture) {
        // Run at document bubble phase: xterm has finalized its selection, and
        // clipboard.writeText still runs inside the mouse/touch user gesture.
        copySelection();
      }
      selectionGesture = false;
    };
    const isMobileAlternateBuffer = (): boolean =>
      isMobileViewport() && term.buffer.active.type === 'alternate';
    const syncBufferAttribute = (): void => {
      host.closest<HTMLElement>('.wd-term-pane')?.setAttribute(
        'data-wd-buffer',
        term.buffer.active.type,
      );
    };
    syncBufferAttribute();
    const bufferSubscription = term.buffer.onBufferChange(syncBufferAttribute);
    const onTouchStart = (event: TouchEvent): void => {
      onSelectionStart();
      touchStart = null;
      touchDeltaY = 0;
      touchScrollActive = false;
      if (!isMobileAlternateBuffer() || event.touches.length !== 1) {
        return;
      }
      const touch = event.touches[0];
      if (touch !== undefined) {
        touchStart = { x: touch.clientX, y: touch.clientY };
      }
    };
    const onTouchMove = (event: TouchEvent): void => {
      if (!isMobileAlternateBuffer() || touchStart === null || event.touches.length !== 1) {
        return;
      }
      const touch = event.touches[0];
      if (touch === undefined) {
        return;
      }
      const deltaX = touch.clientX - touchStart.x;
      const deltaY = touch.clientY - touchStart.y;
      if (!touchScrollActive) {
        if (
          Math.abs(deltaY) < MOBILE_TUI_SWIPE_THRESHOLD_PX ||
          Math.abs(deltaY) <= Math.abs(deltaX)
        ) {
          return;
        }
        touchScrollActive = true;
      }
      touchDeltaY = deltaY;
      event.preventDefault();
    };
    const onTouchEnd = (event: TouchEvent): void => {
      if (touchScrollActive && touchStart !== null && isMobileAlternateBuffer()) {
        const touch = event.changedTouches[0];
        const deltaY = touch === undefined ? touchDeltaY : touch.clientY - touchStart.y;
        if (Math.abs(deltaY) >= MOBILE_TUI_SWIPE_THRESHOLD_PX) {
          const pages = Math.min(
            MOBILE_TUI_MAX_PAGES_PER_SWIPE,
            1 + Math.floor((Math.abs(deltaY) - MOBILE_TUI_SWIPE_THRESHOLD_PX) / MOBILE_TUI_PAGE_STEP_PX),
          );
          const pageInput = deltaY < 0 ? PAGE_DOWN_INPUT : PAGE_UP_INPUT;
          sendInput(pageInput.repeat(pages));
        }
        selectionGesture = false;
      } else {
        onSelectionRelease();
      }
      touchStart = null;
      touchDeltaY = 0;
      touchScrollActive = false;
    };
    const onTouchCancel = (): void => {
      touchStart = null;
      touchDeltaY = 0;
      touchScrollActive = false;
      selectionGesture = false;
    };
    const onContextMenu = (event: Event): void => {
      // Mobile browsers provide the native selection/edit menu (including
      // Paste) from this event. Keep suppressing the desktop terminal menu.
      if (!isMobileViewport()) {
        event.preventDefault();
      }
    };
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') {
        return true;
      }
      if (
        accessoryModifiers.ctrl || accessoryModifiers.alt || accessoryModifiers.shift
      ) {
        if (!event.isComposing && event.key !== 'Process') {
          const consumed = sendKey(event.key, {
            ctrl: accessoryModifiers.ctrl || event.ctrlKey,
            alt: accessoryModifiers.alt || event.altKey,
            shift: accessoryModifiers.shift || event.shiftKey,
            meta: event.metaKey,
          });
          if (consumed) {
            event.preventDefault();
            accessoryModifiers = { ctrl: false, alt: false, shift: false };
            const onConsumed = accessoryConsumed;
            accessoryConsumed = undefined;
            onConsumed?.();
            return false;
          }
        }
      }
      const key = event.key.toLowerCase();
      const paste = key === 'v' && (event.ctrlKey || event.metaKey);
      if (paste) {
        return false;
      }
      const copy = key === 'c' && (event.metaKey || (event.ctrlKey && event.shiftKey));
      const ctrlC = key === 'c' && event.ctrlKey && !event.metaKey;
      if (copy || (ctrlC && term.hasSelection())) {
        copySelection();
        return false;
      }
      return true;
    });
    terminalInstance.current = term;
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    let disposed = false;
    let initialFitComplete = false;
    let fontLoad: Promise<unknown>;
    try {
      fontLoad =
        typeof document.fonts?.load === 'function'
          ? Promise.all([
              document.fonts.load(`400 ${terminal.fontPx}px "Workdeck Noto Sans Mono"`),
              document.fonts.load(`700 ${terminal.fontPx}px "Workdeck Noto Sans Mono"`),
              document.fonts.load(`400 ${terminal.fontPx}px "Workdeck TUI Symbols"`, '★☆✓✗⏵⏸⏺'),
              document.fonts.load(`400 ${terminal.fontPx}px "Workdeck Nerd Font"`, '\u{e0a0}\u{e0b0}'),
            ]).catch(() => undefined)
          : Promise.resolve();
    } catch {
      fontLoad = Promise.resolve();
    }
    host.addEventListener('mousedown', onSelectionStart);
    host.addEventListener('touchstart', onTouchStart);
    host.addEventListener('touchmove', onTouchMove, { passive: false });
    document.addEventListener('mouseup', onSelectionRelease);
    document.addEventListener('touchend', onTouchEnd);
    document.addEventListener('touchcancel', onTouchCancel);
    host.addEventListener('contextmenu', onContextMenu, true);
    void fontLoad.then(() => {
      if (disposed) {
        return;
      }
      initialFitComplete = true;
      scheduleLayoutFit();
    });
    if (import.meta.env.DEV) {
      window.__wdTerm = term;
    }

    let socket: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let pingTimer: ReturnType<typeof setInterval> | undefined;
    let attempt = 0;
    let revokedWriter = false;
    let observeOnly = false;
    let observerFallback = false;
    let reattached = false;
    let terminalFailed = false;
    let lastCols = term.cols;
    let lastRows = term.rows;
    let wasVisible = false;
    let layoutFitFrame: number | undefined;
    let stableRect: { width: number; height: number } | undefined;
    let layoutFitAttempts = 0;
    let viewportStyleApplied = false;
    let previousViewportHeight = '';
    const rootStyle = document.documentElement.style;

    const focusTerminalInput = (): void => {
      if (disposed) {
        return;
      }
      try {
        term.focus();
      } catch {
        // jsdom/older shells may not implement xterm focus; never fatal.
      }
    };
    const blurTerminalInput = (): void => {
      if (!disposed) term.textarea?.blur();
    };

    const sendControl = (frame: WsClientFrame): void => {
      if (socket !== null && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(frame));
      }
    };
    const stopPing = (): void => {
      if (pingTimer !== undefined) {
        clearInterval(pingTimer);
        pingTimer = undefined;
      }
    };
    const sendResize = (): void => {
      if (
        !initialFitComplete ||
        !attachReady.current ||
        socket === null ||
        socket.readyState !== WebSocket.OPEN ||
        (term.cols === lastCols && term.rows === lastRows)
      ) {
        return;
      }
      lastCols = term.cols;
      lastRows = term.rows;
      sendControl({ type: 'resize', cols: term.cols, rows: term.rows });
    };
    const scheduleLayoutFit = (): void => {
      if (disposed || !initialFitComplete || layoutFitFrame !== undefined) return;
      stableRect = undefined;
      layoutFitAttempts = 0;
      const checkLayout = (): void => {
        layoutFitFrame = undefined;
        if (disposed || !initialFitComplete) return;
        const rect = host.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const current = { width: rect.width, height: rect.height };
        layoutFitAttempts += 1;
        if (stableRect?.width === current.width && stableRect.height === current.height) {
          try {
            fit.fit();
            const xterm = host.querySelector('.xterm');
            const viewport = xterm?.querySelector('.xterm-viewport');
            const cellWidth = (
              term as unknown as {
                _core?: { _renderService?: { dimensions?: { css?: { cell?: { width?: number } } } } };
              }
            )._core?._renderService?.dimensions?.css?.cell?.width;
            if (
              xterm instanceof HTMLElement &&
              viewport instanceof HTMLElement &&
              typeof cellWidth === 'number' &&
              cellWidth > 0
            ) {
              const xtermStyle = getComputedStyle(xterm);
              const xtermPadding =
                Number.parseFloat(xtermStyle.paddingLeft) + Number.parseFloat(xtermStyle.paddingRight);
              const scrollbarWidth = viewport.offsetWidth - viewport.clientWidth;
              const cols = Math.max(
                2,
                Math.floor((host.clientWidth - xtermPadding - scrollbarWidth) / cellWidth),
              );
              if (term.cols !== cols) term.resize(cols, term.rows);
            }
          } catch {
            // A later layout notification retries if xterm cannot fit yet.
          }
          sendResize();
          return;
        }
        stableRect = current;
        if (layoutFitAttempts < 8) layoutFitFrame = requestAnimationFrame(checkLayout);
      };
      layoutFitFrame = requestAnimationFrame(checkLayout);
    };

    /**
     * Raw keystroke bytes as one BINARY frame — shared by xterm's onData and
     * the imperative `inputHandle` (mobile helper keys). Observers never send
     * input; writer-revoked panes go quiet.
     */
    const sendInput = (data: string): void => {
      if (observeOnly || revokedWriter || socket === null || socket.readyState !== WebSocket.OPEN) {
        return;
      }
      socket.send(encoder.encode(data));
    };
    let accessoryModifiers = { ctrl: false, alt: false, shift: false };
    let accessoryConsumed: (() => void) | undefined;
    const resetAccessoryModifiers = (): void => {
      accessoryModifiers = { ctrl: false, alt: false, shift: false };
      accessoryConsumed = undefined;
    };
    const canInput = (): boolean =>
      !disposed && !observeOnly && !revokedWriter && socket !== null && socket.readyState === WebSocket.OPEN;
    const sendKey = (key: string, modifiers: TerminalKeyModifiers = {}): boolean => {
      if (!canInput()) return false;
      const sequence = encodeTerminalKey(
        key,
        modifiers,
        term.modes,
        '\x7f',
        '\r',
      );
      if (sequence === null) return false;
      term.input(sequence, true);
      return true;
    };
    const paste = (text: string): boolean => {
      if (!canInput()) return false;
      term.paste(text);
      return true;
    };
    if (inputHandle !== undefined) {
      inputHandle.current = {
        send: sendInput,
        focus: focusTerminalInput,
        blur: blurTerminalInput,
        sendKey,
        paste,
        setAccessoryModifiers: (modifiers, onConsumed) => {
          accessoryModifiers = { ...modifiers };
          accessoryConsumed = onConsumed;
        },
      };
    }

    const dataSubscription = term.onData((data) => {
      sendInput(data);
    });

    const scheduleReconnect = (): void => {
      if (disposed || reconnectTimer !== undefined) {
        return;
      }
      attempt += 1;
      // Exponential backoff 1s→10s with jitter; every retry needs a fresh
      // single-use ticket, requested inside attach().
      const base = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** (attempt - 1));
      const delay = base + Math.random() * RECONNECT_BASE_MS;
      setStatus('reconnecting');
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;
        void attach();
      }, delay);
    };

    const attach = async (takeover = false): Promise<void> => {
      if (disposed) {
        return;
      }
      try {
        // Tickets are single-use: a fresh one on every attempt.
        const ticket = await requestAttachTicket(projectId, terminal.id, {
          cols: term.cols > 0 ? term.cols : 80,
          rows: term.rows > 0 ? term.rows : 24,
          mode: takeover ? 'write' : observeOnly ? 'observe' : 'write',
          ...(takeover ? { takeover: true } : {}),
        });
        if (disposed) {
          return;
        }
        terminalFailed = false;
        if (takeover && socket !== null) {
          socket.close(1000);
          socket = null;
        }
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const ws = new WebSocket(`${protocol}//${window.location.host}/terminal-stream`);
        socket = ws;
        ws.binaryType = 'arraybuffer';
        ws.onopen = () => {
          sendControl({ type: 'attach', ticket: ticket.ticket });
        };
        ws.onmessage = (event: MessageEvent) => {
          if (typeof event.data === 'string') {
            // TEXT frames are JSON control; raw terminal bytes are BINARY.
            const parsed = WsServerFrameSchema.safeParse(JSON.parse(event.data));
            if (!parsed.success) {
              return; // unknown or malformed control frame: ignore safely
            }
            switch (parsed.data.type) {
              case 'ready': {
                attempt = 0;
                revokedWriter = !parsed.data.writer;
                observeOnly = !parsed.data.writer;
                setObserver(!parsed.data.writer);
                setTakeoverPending(false);
                takeoverPendingRef.current = false;
                setErrorMessage(null);
                setRevoked(revokedWriter);
                if (reattached) {
                  // Server resync "redraw": start from a clean screen.
                  term.clear();
                }
                reattached = true;
                setStatus('attached');
                attachReady.current = true;
                scheduleLayoutFit();
                if (isMobileViewport()) {
                  focusTerminalInput();
                } else {
                  focusIfSelectionStillOwnsFocus(term);
                }
                stopPing();
                pingTimer = setInterval(() => sendControl({ type: 'ping' }), PING_INTERVAL_MS);
                break;
              }
              case 'writer-revoked':
                resetAccessoryModifiers();
                revokedWriter = true;
                observeOnly = true;
                setObserver(true);
                setRevoked(true);
                break;
              case 'error':
                if (takeover) {
                  setTakeoverPending(false);
                  takeoverPendingRef.current = false;
                }
                if (parsed.data.code === 'WRITER_CONFLICT' && !observeOnly) {
                  // Keep this pane read-only; never displace the existing writer.
                  observeOnly = true;
                  observerFallback = true;
                  setObserver(true);
                  setRevoked(true);
                  setStatus('reconnecting');
                  terminalFailed = true;
                  ws.close(1000);
                  void attach();
                  break;
                }
                // Other policy failures are terminal for this connection.
                terminalFailed = true;
                setStatus(parsed.data.code === 'TERMINAL_STOPPED' ? 'stopped' : 'error');
                setErrorMessage(parsed.data.message);
                break;
              case 'state':
                break; // terminal state surface arrives with the G2 workspace UI
              case 'pong':
                break;
            }
          } else {
            term.write(new Uint8Array(event.data));
          }
        };
        ws.onclose = (event: CloseEvent) => {
          resetAccessoryModifiers();
          if (disposed) {
            return;
          }
          if (socket !== ws) {
            return;
          }
          socket = null;
          stopPing();
          if (observerFallback) {
            observerFallback = false;
            return;
          }
          if (terminalFailed) {
            return; // the server already explained this close: no blind retry
          }
          if (event.code === 1000 || event.code === 1001) {
            return; // intentional close; stop/restart is REST, never inferred
          }
          scheduleReconnect();
        };
      } catch (error) {
        if (disposed) {
          return;
        }
        if (error instanceof ApiError) {
          // Terminal/project not found, policy rejection, …: visible error,
          // no blind retry (401s already routed to /login via apiFetch).
          setStatus(error.code === 'TERMINAL_STOPPED' ? 'stopped' : 'error');
          setErrorMessage(error.message);
          if (takeover) {
            setTakeoverPending(false);
            takeoverPendingRef.current = false;
          }
          return;
        }
        if (takeover) {
          setTakeoverPending(false);
          takeoverPendingRef.current = false;
          setStatus('attached');
          setErrorMessage('Could not take over this terminal. You remain an observer; try again.');
          return;
        }
        scheduleReconnect(); // network-level failure: retry with backoff
      }
    };
    takeoverRef.current = () => {
      if (disposed || !observeOnly || takeoverPendingRef.current) {
        return;
      }
      setErrorMessage(null);
      setTakeoverPending(true);
      takeoverPendingRef.current = true;
      void attach(true);
    };

    const nudgeFocusedInputIntoView = (): void => {
      const viewport = window.visualViewport;
      if (viewport === undefined || viewport === null) {
        return;
      }
      const active = document.activeElement;
      if (!(active instanceof HTMLElement) || !host.contains(active)) {
        return;
      }
      if (typeof active.getBoundingClientRect !== 'function') {
        return;
      }
      const rect = active.getBoundingClientRect();
      const visibleTop = viewport.offsetTop;
      const visibleBottom = viewport.offsetTop + viewport.height;
      if (rect.bottom > visibleBottom || rect.top < visibleTop) {
        if (typeof active.scrollIntoView === 'function') {
          try {
            active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          } catch {
            // Best-effort keyboard keep-above-input adjustment.
          }
        }
      }
    };

    /**
     * Mobile virtual keyboard / viewport changes: publish the visible
     * visualViewport height for the ≤680px CSS override, refit xterm, send a
     * resize control frame when the grid changed, and keep the focused input
     * inside the visible viewport.
     */
    const applyViewport = (): void => {
      if (disposed) {
        return;
      }
      takeoverRef.current = () => {};
      const viewport = window.visualViewport ?? null;
      if (viewport !== null) {
        if (!viewportStyleApplied) {
          previousViewportHeight = rootStyle.getPropertyValue('--wd-viewport-height');
          viewportStyleApplied = true;
        }
        rootStyle.setProperty('--wd-viewport-height', `${Math.max(0, Math.round(viewport.height))}px`);
      }
      scheduleLayoutFit();
      nudgeFocusedInputIntoView();
    };

    const onViewportChange = (): void => {
      applyViewport();
    };
    const onViewportScroll = (): void => {
      if (!disposed) {
        nudgeFocusedInputIntoView();
      }
    };
    const visualViewport = window.visualViewport ?? null;
    visualViewport?.addEventListener('resize', onViewportChange);
    visualViewport?.addEventListener('scroll', onViewportScroll);
    window.addEventListener('resize', onViewportChange);
    if (visualViewport !== null) {
      applyViewport();
    }

    const observer = new ResizeObserver(() => {
      if (disposed) {
        return;
      }
      const rect = host.getBoundingClientRect();
      const visible = rect.width > 0 && rect.height > 0;
      const becameVisible = visible && !wasVisible;
      wasVisible = visible;
      if (visible) {
        if (layoutFitFrame !== undefined) cancelAnimationFrame(layoutFitFrame);
        layoutFitFrame = undefined;
        scheduleLayoutFit();
      }
      // On mobile the pane is hidden until the list → terminal transition;
      // focus the terminal input as soon as it actually becomes visible.
      if (becameVisible && isMobileViewport()) {
        focusTerminalInput();
      }
    });
    observer.observe(host);
    if (host.parentElement !== null) observer.observe(host.parentElement);

    void attach();

    return () => {
      disposed = true;
      resetAccessoryModifiers();
      if (layoutFitFrame !== undefined) {
        cancelAnimationFrame(layoutFitFrame);
      }
      attachReady.current = false;
      terminalInstance.current = null;
      stopPing();
      if (reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer);
      }
      if (inputHandle !== undefined && inputHandle.current?.send === sendInput) {
        inputHandle.current = null;
      }
      visualViewport?.removeEventListener('resize', onViewportChange);
      visualViewport?.removeEventListener('scroll', onViewportScroll);
      window.removeEventListener('resize', onViewportChange);
      document.removeEventListener('mouseup', onSelectionRelease);
      document.removeEventListener('touchend', onTouchEnd);
      document.removeEventListener('touchcancel', onTouchCancel);
      host.removeEventListener('mousedown', onSelectionStart);
      host.removeEventListener('touchstart', onTouchStart);
      host.removeEventListener('touchmove', onTouchMove);
      host.removeEventListener('contextmenu', onContextMenu, true);
      if (viewportStyleApplied) {
        if (previousViewportHeight === '') {
          rootStyle.removeProperty('--wd-viewport-height');
        } else {
          rootStyle.setProperty('--wd-viewport-height', previousViewportHeight);
        }
      }
      observer.disconnect();
      bufferSubscription.dispose();
      osc52Subscription.dispose();
      dataSubscription.dispose();
      try {
        // Detach cleanly: the tmux session survives, only this socket ends.
        if (socket !== null && socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: 'detach' } satisfies WsClientFrame));
        }
      } catch {
        // socket already closing
      }
      socket?.close(1000);
      if (import.meta.env.DEV && window.__wdTerm === term) {
        delete window.__wdTerm;
      }
      term.dispose();
    };
  }, [projectId, terminal.id, terminal.fontPx, terminal.process, terminal.runtime, reconnectEpoch, hostConnected, workdeckAccessEnabled]);

  return (
    <div
      className="terminal-pane wd-term-pane"
      data-wd-status={status}
      data-wd-terminal-id={terminal.id}
      data-wd-runtime={terminal.runtime ?? 'shell'}
      data-wd-buffer="normal"
    >
      {revoked ? (
        <div className="wd-term-readonly" role="status">
          <span>{observer ? 'Read-only — another writer is attached' : 'Read-only — another writer took over'}</span>
          {observer ? (
            <button
              type="button"
              className="ghost"
              onClick={() => takeoverRef.current()}
              disabled={takeoverPending}
            >
              {takeoverPending ? 'Taking over…' : 'Take over'}
            </button>
          ) : null}
        </div>
      ) : null}
      <div ref={hostRef} className="wd-term-host" />
      {status === 'connecting' || status === 'reconnecting' ? (
        <div className="wd-term-overlay" aria-live="polite">
          <span className="muted">{status === 'reconnecting' ? 'Reconnecting…' : 'Connecting…'}</span>
        </div>
      ) : null}
      {status === 'stopped' ? (
        <div className="wd-term-overlay" role="status">
          <div className="notice">
            <span>Terminal is stopped.</span>
            {hostConnected && workdeckAccessEnabled ? (
              onRestartTerminal !== undefined ? (
                <button type="button" className="ghost" onClick={onRestartTerminal}>
                  Restart terminal
                </button>
              ) : null
            ) : (
              <span>Reconnect the SSH host from the header before restarting this terminal.</span>
            )}
          </div>
        </div>
      ) : null}
      {errorMessage !== null && status !== 'stopped' ? (
        <div className="error wd-term-error" role="alert">
          <span>{errorMessage}</span>
        </div>
      ) : null}
    </div>
  );
}
