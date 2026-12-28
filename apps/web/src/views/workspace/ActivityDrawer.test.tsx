/**
 * Activity drawer tests: artifact activity rows keep the snapshot target and
 * mark read while ordinary runtime activity keeps its existing unavailable
 * behavior. Query hooks are local test doubles.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import type { Activity, Terminal } from '@workdeck/shared';
import ActivityDrawer from './ActivityDrawer';

(globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

const api = vi.hoisted(() => {
  const calls: Array<{ name: string; vars: unknown }> = [];
  const queryFilters: boolean[] = [];
  const state: {
    activities: Activity[];
  } = { activities: [] };
  const mutation = (name: string) => ({
    mutate: (vars: unknown) => {
      calls.push({ name, vars });
    },
    isPending: false,
  });
  return { calls, queryFilters, state, mutation };
});

vi.mock('../../api/hooks', () => ({
  useActivity: (_projectId: string, unread: boolean) => {
    api.queryFilters.push(unread);
    return {
      data: {
        items: api.state.activities.filter((item) => !unread || item.readAt === null),
        unreadCount: api.state.activities.filter((item) => item.readAt === null).length,
        nextCursor: null,
      },
      isPending: false,
      isError: false,
    };
  },
  useMarkActivityRead: () => api.mutation('markActivityRead'),
  useMarkAllActivityRead: () => api.mutation('markAllActivityRead'),
}));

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

const artifactActivity: Activity = {
  id: 'evt-artifact',
  projectId: 'p1',
  terminalId: 't2',
  terminalName: 'Props snapshot',
  branch: null,
  kind: 'artifacts_available',
  title: 'Artifacts available',
  detail: '2 files registered.',
  observedAt: '2026-12-19T07:10:00.000Z',
  readAt: null,
};

const runtimeActivity: Activity = {
  id: 'evt-runtime',
  projectId: 'p1',
  terminalId: 'gone',
  terminalName: 'Deleted',
  branch: null,
  kind: 'error',
  title: 'Runtime error',
  observedAt: '2026-12-19T07:00:00.000Z',
  readAt: null,
};

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let onSelect: Mock;
let onClose: Mock;

function renderDrawer(mode: 'drawer' | 'popover' = 'drawer'): void {
  onSelect = vi.fn();
  onClose = vi.fn();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <ActivityDrawer
        projectId="p1"
        terminals={[makeTerminal(), makeTerminal({ id: 't2', name: 'Props' })]}
        mode={mode}
        onClose={() => onClose()}
        onSelect={(activity) => onSelect(activity)}
      />,
    );
  });
}

function pointerDown(target: EventTarget): void {
  act(() => {
    target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  });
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
  api.calls.length = 0;
  api.queryFilters.length = 0;
  api.state.activities = [];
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

describe('ActivityDrawer artifact routing', () => {
  it.each(['popover', 'drawer'] as const)('dismisses the %s only on outside pointer down', (mode) => {
    renderDrawer(mode);
    pointerDown(container!.querySelector('.activity-panel')!);
    expect(onClose).not.toHaveBeenCalled();
    pointerDown(document.body);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('switches between all and unread query filters', () => {
    api.state.activities = [artifactActivity, { ...runtimeActivity, readAt: '2026-12-19T07:01:00.000Z' }];
    renderDrawer();
    expect(container?.querySelectorAll('.activity-event')).toHaveLength(2);
    click(container?.querySelectorAll('[role="tab"]')[1]);
    expect(api.queryFilters.at(-1)).toBe(true);
    expect(container?.querySelectorAll('.activity-event')).toHaveLength(1);
    click(container?.querySelectorAll('[role="tab"]')[0]);
    expect(api.queryFilters.at(-1)).toBe(false);
    expect(container?.querySelectorAll('.activity-event')).toHaveLength(2);
  });

  it('keeps long artifact details intact and marks them for wrapping inside the card', () => {
    const detail = `Artifact: ${'very-long-filename-without-spaces-'.repeat(12)}.json`;
    api.state.activities = [{ ...artifactActivity, title: detail, detail }];
    renderDrawer();
    const event = container?.querySelector<HTMLButtonElement>('.activity-event');
    expect(event?.textContent).toContain(detail);
    expect(event?.getAttribute('aria-label')).toContain(detail);
    expect(event?.querySelector('h3')?.classList.contains('activity-event-text')).toBe(true);
    expect(event?.querySelector('p')?.classList.contains('activity-event-text')).toBe(true);
  });

  it('marks artifact activity read and delivers the event without treating it as a shell target', () => {
    api.state.activities = [artifactActivity];
    renderDrawer();
    const event = container?.querySelector<HTMLButtonElement>('.activity-event');
    expect(event?.getAttribute('aria-label')).toContain('Artifacts available');
    expect(event?.getAttribute('aria-label')).toContain('Props snapshot');
    expect(event?.textContent).not.toContain('Unavailable');
    click(event);
    expect(api.calls).toContainEqual({
      name: 'markActivityRead',
      vars: { projectId: 'p1', eventId: 'evt-artifact' },
    });
    expect(onSelect).toHaveBeenCalledWith(artifactActivity);
  });

  it('keeps runtime activity unavailable labeling and read marking unchanged', () => {
    api.state.activities = [runtimeActivity];
    renderDrawer();
    const event = container?.querySelector<HTMLButtonElement>('.activity-event');
    expect(event?.textContent).toContain('Unavailable');
    expect(event?.getAttribute('aria-label')).toContain('terminal unavailable');
    click(event);
    expect(api.calls).toContainEqual({
      name: 'markActivityRead',
      vars: { projectId: 'p1', eventId: 'evt-runtime' },
    });
    expect(onSelect).toHaveBeenCalledWith(runtimeActivity);
  });

  it('projects unattributed artifact activity without an unavailable marker', () => {
    api.state.activities = [
      {
        ...artifactActivity,
        id: 'evt-project',
        terminalId: null,
        terminalName: null,
        detail: 'Project file registered.',
      },
    ];
    renderDrawer();
    const event = container?.querySelector<HTMLButtonElement>('.activity-event');
    expect(event?.textContent).toContain('Project');
    expect(event?.textContent).not.toContain('Unavailable');
    expect(event?.getAttribute('aria-label')).toContain('Project artifacts');
  });
});
