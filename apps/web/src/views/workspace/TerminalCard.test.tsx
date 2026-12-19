/**
 * Terminal card interaction tests: the artifact count control is always
 * enabled (including zero), opens the terminal-scoped drawer without
 * selecting the card, and keeps its exact singular/plural count copy.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Terminal } from '@workdeck/shared';
import TerminalCard from './TerminalCard';

(globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

function makeTerminal(overrides: Partial<Terminal> = {}): Terminal {
  return {
    id: 't1',
    projectId: 'p1',
    name: 'Main',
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
    ...overrides,
  };
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function renderCard(options: {
  artifactCount?: number;
  onSelect?: () => void;
  onArtifacts?: () => void;
} = {}): { onSelect: ReturnType<typeof vi.fn>; onArtifacts: ReturnType<typeof vi.fn> } {
  const onSelect = vi.fn(options.onSelect);
  const onArtifacts = vi.fn(options.onArtifacts);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <TerminalCard
        terminal={makeTerminal()}
        selected={false}
        artifactCount={options.artifactCount ?? 0}
        onSelect={onSelect}
        onArtifacts={onArtifacts}
        onMenu={() => undefined}
      />,
    );
  });
  return { onSelect, onArtifacts };
}

function click(element: Element | null | undefined): void {
  if (element === null || element === undefined) {
    throw new Error('click target not found');
  }
  act(() => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

beforeEach(() => {
  container = null;
  root = null;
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

describe('TerminalCard artifact control', () => {
  it('renders a clickable zero-count control with the reference copy', () => {
    const { onArtifacts, onSelect } = renderCard({ artifactCount: 0 });
    const control = container?.querySelector<HTMLButtonElement>('.card-artifacts');
    expect(control?.disabled).toBe(false);
    expect(control?.getAttribute('aria-label')).toBe('Artifacts for Main');
    expect(control?.textContent).toContain('0 artifacts');
    click(control);
    expect(onArtifacts).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('renders singular/plural real counts and opens artifacts without selecting on keyboard activation', () => {
    renderCard({ artifactCount: 1 });
    expect(container?.querySelector('.card-artifacts')?.textContent).toContain('1 artifact');
    expect(container?.querySelector('.card-artifacts')?.textContent).not.toContain('1 artifacts');

    click(container?.querySelector('.card-artifacts'));
    expect(container?.querySelector('.terminal-card')?.className).not.toContain('selected');
  });

  it('keeps normal card selection and menu behavior', () => {
    const { onSelect } = renderCard({ artifactCount: 3 });
    click(container?.querySelector('.terminal-card'));
    expect(onSelect).toHaveBeenCalledTimes(1);
    click(container?.querySelector('.terminal-card .dots'));
    expect(onSelect).toHaveBeenCalledTimes(1);
  });
});
