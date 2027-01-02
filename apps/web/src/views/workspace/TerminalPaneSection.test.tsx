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
}));
vi.mock('../../terminal/TerminalPane', async () => {
  const { createElement, useEffect } = await import('react');
  return { default: (props: { inputHandle?: { current: unknown } }) => {
    useEffect(() => {
      if (props.inputHandle !== undefined) props.inputHandle.current = {
        send: pane.send, focus: pane.focus, blur: pane.blur, sendKey: pane.sendKey,
        paste: (text: string) => { pane.send(text); return true; },
        setAccessoryModifiers: pane.setAccessoryModifiers,
      };
      return () => { if (props.inputHandle !== undefined) props.inputHandle.current = null; };
    }, []);
    return createElement('div', { className: 'wd-term-pane' });
  } };
});
const terminal = {
  id: 't1', projectId: 'p1', name: 'main', directoryMode: 'root', cwd: '/home/dev/project',
  branch: 'main', baseRef: null, runtime: 'shell', fontPx: 14, transport: 'connected',
  process: 'running', activity: 'idle', unreadCount: 0,
  createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T00:00:00.000Z',
} as const satisfies TerminalModel;
let container: HTMLDivElement | null = null;
let root: Root | null = null;
let onExitMobileFocus: ReturnType<typeof vi.fn<() => void>>;
let onMenu: ReturnType<typeof vi.fn<(rect: CardAnchorRect) => void>>;
let onFontMenu: ReturnType<typeof vi.fn<(rect: CardAnchorRect) => void>>;
function renderSection(): void {
  onExitMobileFocus = vi.fn(); onMenu = vi.fn(); onFontMenu = vi.fn();
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  act(() => root?.render(<TerminalPaneSection projectId="p1" terminal={terminal} onExitMobileFocus={onExitMobileFocus} onMenu={onMenu} onFontMenu={onFontMenu} />));
}
function button(label: string): HTMLButtonElement {
  const found = container?.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (found === undefined || found === null) throw new Error(`button ${label} missing`);
  return found;
}
function click(label: string): void { act(() => button(label).click()); }
beforeEach(() => {
  pane.send.mockReset(); pane.sendKey.mockReset().mockReturnValue(true); pane.focus.mockReset();
  pane.blur.mockReset(); pane.setAccessoryModifiers.mockReset();
});
afterEach(async () => {
  if (root !== null) await act(async () => root?.unmount());
  container?.remove(); container = null; root = null; vi.restoreAllMocks();
});

describe('mobile terminal toolbar', () => {
  it('renders the complete compact key inventory and pinned utility groups', () => {
    renderSection();
    expect([...container!.querySelectorAll('.mobile-toolbar-scroll button')].map((node) => node.textContent)).toEqual([
      'esc', 'ctrl', 'alt', 'tab', '↵', '←', '→', '↑', '↓', 'shift', 'home', 'end', 'pgup', 'pgdn', 'ins', 'del', '⌫',
      ...Array.from({ length: 12 }, (_, i) => `F${i + 1}`),
    ]);
    expect([...container!.querySelectorAll('.mobile-toolbar-left button')].map((node) => node.getAttribute('aria-label'))).toEqual([
      'Open composer', 'Open snippets', 'Paste from clipboard',
    ]);
    expect([...container!.querySelectorAll('.mobile-toolbar-right button')].map((node) => node.getAttribute('aria-label'))).toEqual([
      'More terminal utilities', 'Show keyboard',
    ]);
    expect(container!.querySelector('.mobile-toolbar-scroll')?.getAttribute('aria-label')).toBe('Terminal keys');
  });

  it('arms, locks, unlocks combined modifiers and passes modifier state via shared handle', () => {
    renderSection();
    click('Control'); expect(button('Control').dataset['modifierState']).toBe('armed');
    click('Control'); expect(button('Control').dataset['modifierState']).toBe('locked');
    click('Alt'); click('Shift'); click('ArrowLeft');
    expect(pane.sendKey).toHaveBeenCalledWith('ArrowLeft', { ctrl: true, alt: true, shift: true });
    expect(button('Control').dataset['modifierState']).toBe('locked');
    expect(button('Alt').dataset['modifierState']).toBe('inactive');
    click('Control'); expect(button('Control').dataset['modifierState']).toBe('inactive');
  });

  it('does not send key input for a horizontal swipe and cancels repeat when the pointer releases', () => {
    vi.useFakeTimers(); renderSection();
    const key = button('ArrowLeft');
    act(() => key.dispatchEvent(new Event('scroll', { bubbles: true })));
    expect(pane.sendKey).not.toHaveBeenCalled();
    click('ArrowLeft'); expect(pane.sendKey).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(399)); expect(pane.sendKey).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(1)); expect(pane.sendKey).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(75)); expect(pane.sendKey).toHaveBeenCalledTimes(2);
    act(() => button('ArrowLeft').dispatchEvent(new Event('pointerup', { bubbles: true })));
    act(() => vi.advanceTimersByTime(500)); expect(pane.sendKey).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('does not repeat Enter or Escape', () => {
    vi.useFakeTimers(); renderSection();
    click('Enter'); click('Escape');
    act(() => vi.advanceTimersByTime(1_000));
    expect(pane.sendKey.mock.calls.map((call) => call[0])).toEqual(['Enter', 'Escape']);
    vi.useRealTimers();
  });

  it('toggles keyboard focus and blur and offers utility-panel callbacks without consuming modifiers', () => {
    renderSection(); click('Control'); click('Open composer');
    expect(button('Control').dataset['modifierState']).toBe('armed');
    click('More terminal utilities'); expect(button('More terminal utilities').getAttribute('aria-expanded')).toBe('true');
    click('Show keyboard'); expect(pane.focus).toHaveBeenCalledOnce();
    expect(button('Hide keyboard').getAttribute('aria-pressed')).toBe('true');
    click('Hide keyboard'); expect(pane.blur).toHaveBeenCalledOnce();
  });

  it('pastes clipboard text through the same input handle', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { readText: vi.fn(async () => 'paste') } });
    renderSection();
    await act(async () => { click('Paste from clipboard'); await Promise.resolve(); });
    expect(pane.send).toHaveBeenCalledWith('paste');
  });
});
