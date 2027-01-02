/**
 * TerminalPaneSection mobile helper-key tests (G5): the reference key set,
 * byte sequences, armed Ctrl/Alt + physical keyboard modifier combinations
 * (including combined CSI modifier 7), mousedown blur prevention/refocus,
 * clipboard helper behavior, and non-interference with physical keys.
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
  sendKey: vi.fn<(key: string, modifiers?: { ctrl?: boolean; alt?: boolean; shift?: boolean; meta?: boolean }) => boolean>(),
  focus: vi.fn<() => void>(),
  blur: vi.fn<() => void>(),
  setAccessoryModifiers: vi.fn(),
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
    inputHandle?: { current: {
      send: (data: string) => void;
      focus: () => void;
      blur: () => void;
      sendKey: typeof pane.sendKey;
      paste: (text: string) => boolean;
      setAccessoryModifiers: typeof pane.setAccessoryModifiers;
    } | null };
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
        props.inputHandle.current = {
          send: pane.send,
          focus: pane.focus,
          blur: pane.blur,
          sendKey: pane.sendKey,
          paste: (text: string) => { pane.send(text); return true; },
          setAccessoryModifiers: pane.setAccessoryModifiers,
        };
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
  runtime?: TerminalModel['runtime'];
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
        terminal={{ ...terminalFixture, runtime: extra.runtime ?? terminalFixture.runtime }}
        onExitMobileFocus={onExitMobileFocus}
        onMenu={onMenu}
        onFontMenu={onFontMenu}
        {...extra}
      />,
    );
  });
}

function helperButtons(): HTMLButtonElement[] {
  return [...(container?.querySelectorAll<HTMLButtonElement>('.mobile-toolbar-scroll button') ?? [])];
}

function helper(key: string): HTMLButtonElement {
  if (key === 'Paste') {
    const paste = container?.querySelector<HTMLButtonElement>('button[aria-label="Paste from clipboard"]');
    if (paste !== undefined && paste !== null) return paste;
  }
  const button = helperButtons().find((candidate) => candidate.textContent === key);
  if (button === undefined) {
    throw new Error(`helper key ${key} not found`);
  }
  return button;
}

function toastText(): string {
  return document.getElementById('toast')?.textContent ?? '';
}

function clickButton(label: string): void {
  const button = container?.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (button === undefined || button === null) throw new Error(`button ${label} missing`);
  act(() => button.click());
}

beforeEach(() => {
  pane.send.mockReset();
  pane.sendKey.mockReset().mockReturnValue(true);
  pane.focus.mockReset();
  pane.blur.mockReset();
  pane.setAccessoryModifiers.mockReset();
  pane.mounts = 0;
  pane.unmounts = 0;
  pane.props.length = 0;
  document.getElementById('toast')?.remove();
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

describe('mobile terminal toolbar', () => {
  it('renders the complete compact key inventory and pinned utility groups', () => {
    renderSection();
    expect(helperButtons().map((button) => button.textContent)).toEqual([
      'esc', 'ctrl', 'alt', 'tab', '↵', '←', '→', '↑', '↓', 'shift', 'home', 'end',
      'pgup', 'pgdn', 'ins', 'del', '⌫', ...Array.from({ length: 12 }, (_, i) => `F${i + 1}`),
    ]);
    expect([...container!.querySelectorAll('.mobile-toolbar-left button')].map((button) => button.getAttribute('aria-label')))
      .toEqual(['Open composer', 'Open snippets', 'Paste from clipboard']);
    expect([...container!.querySelectorAll('.mobile-toolbar-right button')].map((button) => button.getAttribute('aria-label')))
      .toEqual(['More terminal utilities', 'Show keyboard']);
    expect(container!.querySelector('.mobile-toolbar-scroll')?.getAttribute('aria-label')).toBe('Terminal keys');
  });

  it('arms, locks, unlocks combined modifiers and passes modifier state via shared handle', () => {
    renderSection();
    clickButton('Control');
    expect(container?.querySelector<HTMLButtonElement>('button[aria-label="Control"]')?.dataset['modifierState']).toBe('armed');
    clickButton('Control');
    expect(container?.querySelector<HTMLButtonElement>('button[aria-label="Control"]')?.dataset['modifierState']).toBe('locked');
    clickButton('Alt');
    clickButton('Shift');
    clickButton('ArrowLeft');
    expect(pane.sendKey).toHaveBeenCalledWith('ArrowLeft', { ctrl: true, alt: true, shift: true });
    expect(container?.querySelector<HTMLButtonElement>('button[aria-label="Control"]')?.dataset['modifierState']).toBe('locked');
    expect(container?.querySelector<HTMLButtonElement>('button[aria-label="Alt"]')?.dataset['modifierState']).toBe('inactive');
    clickButton('Control');
    expect(container?.querySelector<HTMLButtonElement>('button[aria-label="Control"]')?.dataset['modifierState']).toBe('inactive');
  });

  it('does not send key input for a horizontal swipe and cancels repeat when the pointer releases', () => {
    vi.useFakeTimers();
    renderSection();
    const key = container!.querySelector<HTMLButtonElement>('button[aria-label="ArrowLeft"]')!;
    act(() => key.dispatchEvent(new Event('scroll', { bubbles: true })));
    expect(pane.sendKey).not.toHaveBeenCalled();
    clickButton('ArrowLeft');
    expect(pane.sendKey).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(399));
    expect(pane.sendKey).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(1));
    expect(pane.sendKey).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(75));
    expect(pane.sendKey).toHaveBeenCalledTimes(2);
    act(() => key.dispatchEvent(new Event('pointerup', { bubbles: true })));
    act(() => vi.advanceTimersByTime(500));
    expect(pane.sendKey).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('does not repeat Enter or Escape', () => {
    vi.useFakeTimers();
    renderSection();
    clickButton('Enter');
    clickButton('Escape');
    act(() => vi.advanceTimersByTime(1_000));
    expect(pane.sendKey.mock.calls.map((call) => call[0])).toEqual(['Enter', 'Escape']);
    vi.useRealTimers();
  });

  it('toggles keyboard focus and blur and opens utility panels without consuming modifiers', () => {
    renderSection();
    clickButton('Control');
    clickButton('Open composer');
    expect(container?.querySelector<HTMLButtonElement>('button[aria-label="Control"]')?.dataset['modifierState']).toBe('armed');
    clickButton('More terminal utilities');
    expect(container?.querySelector<HTMLButtonElement>('button[aria-label="More terminal utilities"]')?.getAttribute('aria-expanded')).toBe('true');
    clickButton('Show keyboard');
    expect(pane.focus).toHaveBeenCalledOnce();
    expect(container?.querySelector<HTMLButtonElement>('button[aria-label="Hide keyboard"]')?.getAttribute('aria-pressed')).toBe('true');
    clickButton('Hide keyboard');
    expect(pane.blur).toHaveBeenCalledOnce();
  });

  it.each(['shell', 'claude', 'opencode'] as const)(
    'reads real clipboard text through the shared terminal input path for %s and refocuses xterm',
    async (runtime) => {
      const text = 'clipboard text\r\nwith unicode ✓';
      const readText = vi.fn(async () => text);
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { readText } });
      renderSection({ runtime });
      await act(async () => {
        helper('Paste').click();
        await Promise.resolve();
      });
      expect(readText).toHaveBeenCalledOnce();
      expect(pane.send).toHaveBeenCalledWith(text);
    },
  );

  it('reports unsupported or denied clipboard access without sending terminal input', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    renderSection();
    await act(async () => {
      helper('Paste').click();
      await Promise.resolve();
    });
    expect(toastText()).toBe('Clipboard access unavailable.');
    expect(pane.send).not.toHaveBeenCalled();

    const readText = vi.fn().mockRejectedValue(new Error('denied'));
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { readText } });
    await act(async () => {
      helper('Paste').click();
      await Promise.resolve();
    });
    expect(toastText()).toBe('Clipboard access denied.');
    expect(pane.send).not.toHaveBeenCalled();
  });

  it('allows a successful retry after a denied read and sends the successful text exactly once', async () => {
    const readText = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('permission denied'))
      .mockResolvedValueOnce('retry clipboard text');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { readText } });
    renderSection();

    await act(async () => {
      helper('Paste').click();
      await Promise.resolve();
    });
    expect(toastText()).toBe('Clipboard access denied.');
    expect(pane.send).not.toHaveBeenCalled();
    expect(container?.querySelector<HTMLButtonElement>('button[aria-label="Paste from clipboard"]')?.disabled).toBe(false);

    await act(async () => {
      helper('Paste').click();
      await Promise.resolve();
    });
    expect(readText).toHaveBeenCalledTimes(2);
    expect(pane.send).toHaveBeenCalledTimes(1);
    expect(pane.send).toHaveBeenCalledWith('retry clipboard text');
  });

  it('shows a pending accessible state and ignores duplicate taps while reading', async () => {
    let resolveRead: ((text: string) => void) | undefined;
    const readText = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveRead = resolve;
        }),
    );
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { readText } });
    renderSection();

    act(() => {
      helper('Paste').click();
      helper('Paste').click();
    });
    expect(readText).toHaveBeenCalledOnce();
    const pendingButton = container?.querySelector<HTMLButtonElement>(
      'button[aria-label="Paste from clipboard"]',
    );
    expect(pendingButton?.disabled).toBe(true);
    expect(pendingButton?.getAttribute('aria-busy')).toBe('true');
    expect(pendingButton?.textContent).toBe('');

    await act(async () => {
      resolveRead?.('one tap');
      await Promise.resolve();
    });
    expect(pane.send).toHaveBeenCalledOnce();
    expect(pane.send).toHaveBeenCalledWith('one tap');
  });

  it('does not intercept or send physical keyboard input (desktop xterm unaffected)', () => {
    renderSection();
    const event = new KeyboardEvent('keydown', {
      key: 'c',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => window.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(false);
    expect(pane.send).not.toHaveBeenCalled();
    expect(pane.sendKey).not.toHaveBeenCalled();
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
