/**
 * ModalShell tests: reference dialog semantics (role/aria-modal/aria-label),
 * Escape and backdrop-close behavior, slot rendering and the `.wide` variant.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest';
import ModalShell from './ModalShell';

(globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let onClose: Mock;

function renderModal(props: { wide?: boolean; foot?: React.ReactNode } = {}): void {
  onClose = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <ModalShell title="New session" onClose={onClose} {...props}>
        <p data-testid="wd-modal-body">Body content</p>
      </ModalShell>,
    );
  });
}

beforeEach(() => {
  renderModal();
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

it('renders the reference dialog semantics and slots', () => {
  const dialog = container?.querySelector('.dialog');
  expect(dialog).not.toBeNull();
  expect(dialog?.getAttribute('role')).toBe('dialog');
  expect(dialog?.getAttribute('aria-modal')).toBe('true');
  expect(dialog?.getAttribute('aria-label')).toBe('New session');
  expect(container?.querySelector('.dialog-head h2')?.textContent).toBe('New session');
  expect(container?.querySelector('[data-testid="wd-modal-body"]')).not.toBeNull();
  // No foot slot: the footer is omitted entirely.
  expect(container?.querySelector('.dialog-foot')).toBeNull();
});

it('closes on Escape', () => {
  act(() => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  });
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('closes on a click on the backdrop itself, not on dialog content', () => {
  const backdrop = container?.querySelector('.dialog-backdrop');
  expect(backdrop).not.toBeNull();

  act(() => {
    backdrop?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  expect(onClose).toHaveBeenCalledTimes(1);

  onClose.mockClear();
  act(() => {
    container?.querySelector('[data-testid="wd-modal-body"]')?.dispatchEvent(
      new MouseEvent('click', { bubbles: true }),
    );
  });
  expect(onClose).not.toHaveBeenCalled();
});

it('applies the .wide variant and renders the foot slot', () => {
  renderModal({ wide: true, foot: <button className="primary">Continue</button> });
  expect(container?.querySelector('.dialog.wide')).not.toBeNull();
  expect(container?.querySelector('.dialog-foot .primary')?.textContent).toBe('Continue');
});

it('stops listening after unmount', async () => {
  await act(async () => {
    root?.unmount();
  });
  act(() => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  });
  expect(onClose).not.toHaveBeenCalled();
});

it('keeps the document keydown listener attached across parent re-renders', () => {
  const addSpy = vi.spyOn(document, 'addEventListener');
  const removeSpy = vi.spyOn(document, 'removeEventListener');
  try {
    const nextClose = vi.fn();
    act(() => {
      root?.render(
        <ModalShell title="New session" onClose={nextClose}>
          <p data-testid="wd-modal-body">Body content</p>
        </ModalShell>,
      );
    });
    // Neither the initial attach nor the re-render churns the keydown listener.
    expect(addSpy.mock.calls.filter(([type]) => type === 'keydown')).toHaveLength(0);
    expect(removeSpy.mock.calls.filter(([type]) => type === 'keydown')).toHaveLength(0);
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(nextClose).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  } finally {
    addSpy.mockRestore();
    removeSpy.mockRestore();
  }
});
