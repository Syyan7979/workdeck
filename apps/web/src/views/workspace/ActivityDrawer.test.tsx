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
  const state: {
    activities: Activity[];
  } = { activities: [] };
  const mutation = (name: string) => ({
    mutate: (vars: unknown) => {
      calls.push({ name, vars });
    },
    isPending: false,
  });
  return { calls, state, mutation };
});

vi.mock('../../api/hooks', () => ({
  useActivity: (_projectId: string, unread: boolean) => ({
    data: {
      items: api.state.activities.filter((item) => !unread || item.readAt === null),
      unreadCount: api.state.activities.filter((item) => item.readAt === null).length,
      nextCursor: null,
    },
    isPending: false,
    isError: false,
  }),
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

function renderDrawer(): void {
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
        onClose={() => onClose()}
        onSelect={(activity) => onSelect(activity)}
      />,
    );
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
