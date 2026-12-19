/**
 * Menu tests: the reference's exact viewport-clamping math (extracted into
 * menuPosition) plus outside-click/Escape closing behavior.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import Menu, { menuPosition } from './Menu';

(globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

const viewport = { width: 800, height: 600 };
const menuSize = { width: 174, height: 40 };

describe('menuPosition (the reference showMenu math)', () => {
  it('right-aligns to the anchor and opens 4px below it', () => {
    const anchor = { left: 700, top: 100, right: 740, bottom: 120 };
    expect(menuPosition(anchor, menuSize.width, menuSize.height, viewport)).toEqual({ left: 566, top: 124 });
  });

  it('clamps inside the viewport when the anchor is near the edges', () => {
    const anchor = { left: 790, top: 580, right: 830, bottom: 596 };
    expect(menuPosition(anchor, menuSize.width, menuSize.height, viewport)).toEqual({ left: 618, top: 552 });
  });

  it('never crosses the 8px margin, even for degenerate anchors', () => {
    const anchor = { left: 0, top: 0, right: 6, bottom: 2 };
    expect(menuPosition(anchor, menuSize.width, menuSize.height, viewport)).toEqual({ left: 8, top: 8 });
  });
});

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let onClose: Mock;

function renderMenu(anchorRect: { left: number; top: number; right: number; bottom: number }): void {
  onClose = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <Menu anchorRect={anchorRect} onClose={onClose} aria-label="Terminal options">
        <button type="button" className="danger">
          Delete terminal
        </button>
      </Menu>,
    );
  });
}

beforeEach(() => {
  // Anchor far beyond the jsdom viewport (1024×768) to exercise clamping.
  renderMenu({ left: 1000, top: 700, right: 1040, bottom: 720 });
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
});

it('renders fixed-positioned and clamped into the viewport', () => {
  const menu = container?.querySelector<HTMLDivElement>('.menu');
  expect(menu).not.toBeNull();
  expect(menu?.getAttribute('aria-label')).toBe('Terminal options');
  expect(menu?.style.left).toBe('1016px');
  expect(menu?.style.top).toBe('724px');
  expect(menu?.style.visibility).toBe('');
});

it('closes on Escape and on an outside click', () => {
  act(() => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  });
  expect(onClose).toHaveBeenCalledTimes(1);

  onClose.mockClear();
  act(() => {
    document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('does not close when a menu item is clicked', () => {
  act(() => {
    container?.querySelector('.danger')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  expect(onClose).not.toHaveBeenCalled();
});

it('does not close on the click that opened it (same-event listener race)', async () => {
  // Regression (browser-observed in the e2e run): React 19 flushes the
  // discrete open update and this component's document-listener attach
  // before the opening click finishes propagating to document, so the
  // opening click itself reaches the outside-close listener and would
  // instantly close the menu it just opened. The guard ignores clicks
  // whose timeStamp predates the attach.
  //
  // jsdom diverges from the spec here: it stamps events with epoch
  // Date.now() at construction instead of a DOMHighResTimeStamp on
  // performance.now()'s clock. Model the browser value explicitly: the
  // stamp below is taken BEFORE the fresh mount, so it predates the
  // listener attach exactly like the real opening click.
  const openingClick = new MouseEvent('click', { bubbles: true });
  Object.defineProperty(openingClick, 'timeStamp', { value: performance.now() });
  await act(async () => {
    root?.unmount();
  });
  container?.remove();
  renderMenu({ left: 1000, top: 700, right: 1040, bottom: 720 });
  act(() => {
    document.dispatchEvent(openingClick);
  });
  expect(onClose).not.toHaveBeenCalled();

  // A later, genuinely outside click still closes.
  act(() => {
    document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  expect(onClose).toHaveBeenCalledTimes(1);
});
