/**
 * TerminalPaneSection mobile helper-key tests (G5): the reference key set,
 * byte sequences, armed Ctrl/Alt + physical keyboard modifier combinations
 * (including combined CSI modifier 7), mousedown blur prevention/refocus,
 * honest Paste clipboard fallback, and non-interference with physical keys.
 * TerminalPane is a test-local stub exposing send/focus spies.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Terminal as TerminalModel } from '@workdeck/shared';
import TerminalPaneSection from './TerminalPaneSection';
import type { CardAnchorRect } from './TerminalCard';

(globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

const pane = vi.hoisted(() => ({
  send: vi.fn<(data: string) => void>(),
  focus: vi.fn<() => void>(),
  mounts: 0,
  unmounts: 0,
  props: [] as Array<{
    onRestartTerminal?: (() => void) | undefined;
    hostConnected?: boolean | undefined;
    reconnectEpoch?: number | undefined;
  }>,
}));

vi.mock('../../terminal/TerminalPane', async () => {
  const { createElement, useEffect } = await import('react');
  const Stub = (props: {
    projectId: string;
    terminal: { id: string; fontPx: number };
    inputHandle?: { current: { send: (data: string) => void; focus: () => void } | null };
    onRestartTerminal?: (() => void) | undefined;
    hostConnected?: boolean | undefined;
    reconnectEpoch?: number | undefined;
  }) => {
    pane.props.push({
      onRestartTerminal: props.onRestartTerminal,
      hostConnected: props.hostConnected,
      reconnectEpoch: props.reconnectEpoch,
    });
    useEffect(() => {
      pane.mounts += 1;
      if (props.inputHandle !== undefined) {
        props.inputHandle.current = { send: pane.send, focus: pane.focus };
      }
      return () => {
        pane.unmounts += 1;
        if (props.inputHandle !== undefined) {
          props.inputHandle.current = null;
        }
      };
    }, []);
    return createElement('div', {
      className: 'wd-term-pane',
      'data-wd-status': 'attached',
      'data-wd-terminal-id': props.terminal.id,
    });
  };
  return { default: Stub };
});

const terminalFixture = {
  id: 't1',
  projectId: 'p1',
  name: 'main',
  directoryMode: 'root',
  cwd: '/home/dev/project',
  branch: 'main',
  baseRef: null,
  runtime: 'shell',
  fontPx: 14,
  transport: 'connected',
  process: 'running',
  activity: 'idle',
  unreadCount: 0,
  createdAt: '2026-12-19T00:00:00.000Z',
  updatedAt: '2026-12-19T00:00:00.000Z',
} as const satisfies TerminalModel;

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let onExitMobileFocus: ReturnType<typeof vi.fn<() => void>>;
let onMenu: ReturnType<typeof vi.fn<(anchorRect: CardAnchorRect) => void>>;
let onFontMenu: ReturnType<typeof vi.fn<(anchorRect: CardAnchorRect) => void>>;

interface SectionExtraProps {
  reconnectEpoch?: number;
  onRestartTerminal?: () => void;
  hostConnected?: boolean;
}

function renderSection(extra: SectionExtraProps = {}): void {
  onExitMobileFocus = vi.fn<() => void>();
  onMenu = vi.fn<(anchorRect: CardAnchorRect) => void>();
  onFontMenu = vi.fn<(anchorRect: CardAnchorRect) => void>();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <TerminalPaneSection
        projectId="p1"
        terminal={terminalFixture}
        onExitMobileFocus={onExitMobileFocus}
        onMenu={onMenu}
        onFontMenu={onFontMenu}
        {...extra}
      />,
    );
  });
}

function helperButtons(): HTMLButtonElement[] {
  return [...(container?.querySelectorAll<HTMLButtonElement>('.kbd-bar button') ?? [])];
}

function helper(key: string): HTMLButtonElement {
  const button = helperButtons().find((candidate) => candidate.textContent === key);
  if (button === undefined) {
    throw new Error(`helper key ${key} not found`);
  }
  return button;
}

function clickKey(key: string, init: MouseEventInit = {}): MouseEvent {
  const button = helper(key);
  const event = new MouseEvent('click', { bubbles: true, cancelable: true, ...init });
  act(() => {
    button.dispatchEvent(event);
  });
  return event;
}

function toastText(): string {
  return document.getElementById('toast')?.textContent ?? '';
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  pane.send.mockReset();
  pane.focus.mockReset();
  pane.mounts = 0;
  pane.unmounts = 0;
  pane.props.length = 0;
  document.getElementById('toast')?.remove();
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      readText: async () => 'pasted-text',
      writeText: async () => undefined,
    },
  });
});

afterEach(async () => {
  if (root !== null) {
    const current = root;
    await act(async () => {
      current.unmount();
    });
  }
  container?.remove();
  container = null;
  root = null;
  document.getElementById('toast')?.remove();
  vi.restoreAllMocks();
});

describe('mobile helper keys', () => {
  it('renders the complete reference key order with accessible toggle state', () => {
    renderSection();
    expect(helperButtons().map((button) => button.textContent)).toEqual([
      'Esc',
      'Tab',
      'Ctrl',
      'Alt',
      '↑',
      '↓',
      '←',
      '→',
      'Paste',
    ]);
    const ctrl = helper('Ctrl');
    const alt = helper('Alt');
    expect(ctrl.getAttribute('aria-pressed')).toBe('false');
    expect(alt.getAttribute('aria-pressed')).toBe('false');
    expect(helper('↑').getAttribute('type')).toBe('button');
  });

  it('sends Esc/Tab/plain arrows and refocuses the terminal without stealing focus', () => {
    renderSection();
    for (const key of ['Esc', 'Tab', '↑', '↓', '←', '→']) {
      const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
      act(() => {
        helper(key).dispatchEvent(down);
      });
      expect(down.defaultPrevented).toBe(true);
      clickKey(key);
    }
    expect(pane.send.mock.calls.map((call) => call[0])).toEqual([
      '\x1b',
      '\t',
      '\x1b[A',
      '\x1b[B',
      '\x1b[D',
      '\x1b[C',
    ]);
    expect(pane.focus).toHaveBeenCalled();
  });

  it('combines armed Ctrl/Alt helper toggles for the next arrow and consumes them', () => {
    renderSection();
    clickKey('Ctrl');
    expect(helper('Ctrl').getAttribute('aria-pressed')).toBe('true');
    expect(toastText()).toBe('Ctrl set for next key');
    clickKey('↑');
    expect(pane.send.mock.calls.at(-1)?.[0]).toBe('\x1b[1;5A');
    expect(helper('Ctrl').getAttribute('aria-pressed')).toBe('false');
    expect(helper('Alt').getAttribute('aria-pressed')).toBe('false');

    clickKey('Alt');
    expect(helper('Alt').getAttribute('aria-pressed')).toBe('true');
    expect(toastText()).toBe('Alt set for next key');
    clickKey('↓');
    expect(pane.send.mock.calls.at(-1)?.[0]).toBe('\x1b[1;3B');
    expect(helper('Alt').getAttribute('aria-pressed')).toBe('false');

    clickKey('Ctrl');
    clickKey('Alt');
    expect(helper('Ctrl').getAttribute('aria-pressed')).toBe('true');
    expect(helper('Alt').getAttribute('aria-pressed')).toBe('true');
    clickKey('→');
    expect(pane.send.mock.calls.at(-1)?.[0]).toBe('\x1b[1;7C');
    expect(helper('Ctrl').getAttribute('aria-pressed')).toBe('false');
    expect(helper('Alt').getAttribute('aria-pressed')).toBe('false');
    clickKey('←');
    expect(pane.send.mock.calls.at(-1)?.[0]).toBe('\x1b[D');
  });

  it('combines physical Ctrl/Alt key state and click modifiers with helper arrows without preventing keys', () => {
    renderSection();

    const ctrlDown = new KeyboardEvent('keydown', {
      key: 'Control',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(ctrlDown);
    });
    expect(ctrlDown.defaultPrevented).toBe(false);
    clickKey('↑');
    expect(pane.send.mock.calls.at(-1)?.[0]).toBe('\x1b[1;5A');

    // Physical Ctrl+Alt together send CSI modifier 7.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Alt', ctrlKey: true, altKey: true, bubbles: true }),
      );
    });
    clickKey('→');
    expect(pane.send.mock.calls.at(-1)?.[0]).toBe('\x1b[1;7C');

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Control', ctrlKey: false, altKey: false }));
    });
    clickKey('↓');
    expect(pane.send.mock.calls.at(-1)?.[0]).toBe('\x1b[B');

    // Click-event modifiers (e.g. mouse + held key) apply even without keydown tracking.
    clickKey('←', { ctrlKey: true });
    expect(pane.send.mock.calls.at(-1)?.[0]).toBe('\x1b[1;5D');
    clickKey('↓', { altKey: true });
    expect(pane.send.mock.calls.at(-1)?.[0]).toBe('\x1b[1;3B');

    // Window blur clears stuck physical modifier state.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Control', ctrlKey: true, bubbles: true }),
      );
      window.dispatchEvent(new Event('blur'));
    });
    clickKey('↑');
    expect(pane.send.mock.calls.at(-1)?.[0]).toBe('\x1b[A');
  });

  it('does not intercept or send physical keyboard input (desktop xterm unaffected)', () => {
    renderSection();
    const event = new KeyboardEvent('keydown', {
      key: 'c',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(pane.send).not.toHaveBeenCalled();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Control', ctrlKey: false, bubbles: true }));
    });
    clickKey('↑');
    expect(pane.send.mock.calls.at(-1)?.[0]).toBe('\x1b[A');
  });

  it('pastes clipboard text through the terminal send path and focuses the input', async () => {
    renderSection();
    clickKey('Paste');
    await settle();
    expect(pane.send).toHaveBeenCalledWith('pasted-text');
    expect(pane.focus).toHaveBeenCalled();
  });

  it('falls back honestly when clipboard readText is denied or unavailable', async () => {
    renderSection();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText: async () => Promise.reject(new Error('denied')) },
    });
    clickKey('Paste');
    await settle();
    expect(pane.send).not.toHaveBeenCalled();
    expect(toastText()).toBe("Use your keyboard's paste action.");
    expect(pane.focus).toHaveBeenCalled();

    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    clickKey('Paste');
    await settle();
    expect(pane.send).not.toHaveBeenCalled();
    expect(toastText()).toBe("Use your keyboard's paste action.");
  });
});

describe('terminal restart affordance wiring', () => {
  it('forwards restart confirmation and host state and remounts TerminalPane for a new epoch', () => {
    const onRestart = vi.fn();
    renderSection({ reconnectEpoch: 0, onRestartTerminal: onRestart, hostConnected: true });
    expect(pane.props.at(-1)?.onRestartTerminal).toBe(onRestart);
    expect(pane.props.at(-1)?.hostConnected).toBe(true);
    expect(pane.props.at(-1)?.reconnectEpoch).toBe(0);
    expect(pane.mounts).toBe(1);

    act(() => {
      root?.render(
        <TerminalPaneSection
          projectId="p1"
          terminal={terminalFixture}
          onExitMobileFocus={onExitMobileFocus}
          onMenu={onMenu}
          onFontMenu={onFontMenu}
          reconnectEpoch={1}
          onRestartTerminal={onRestart}
          hostConnected
        />,
      );
    });
    expect(pane.unmounts).toBe(1);
    expect(pane.mounts).toBe(2);
    expect(pane.props.at(-1)?.reconnectEpoch).toBe(1);
    expect(pane.props.at(-1)?.onRestartTerminal).toBe(onRestart);
  });

  it('forwards disconnected host state without an SSH reconnect callback', () => {
    renderSection({ onRestartTerminal: vi.fn(), hostConnected: false });
    expect(pane.props.at(-1)?.hostConnected).toBe(false);
  });
});
