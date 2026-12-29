/**
 * Query-hook tests against a stubbed fetch: CRUD shapes, the 202 Operation
 * polling path, invalidation wiring and the enabled gating of directory
 * queries. The fetch stub and the probe component are test infrastructure
 * and exist only in this file.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { setUnauthorizedHandler } from './client';
import * as hooks from './hooks';

(globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

const soundMock = vi.hoisted(() => ({
  play: vi.fn(async () => true),
  unlock: vi.fn(),
}));

vi.mock('../notifications/sound', () => ({
  playNotificationSound: soundMock.play,
  installNotificationSoundUnlock: soundMock.unlock,
}));

// --- fixtures: full valid shapes for the shared Zod schemas -------------

const hostFixture = {
  id: 'h1',
  kind: 'local',
  label: 'Workdeck host',
  connection: 'connected',
  workdeckAccessEnabled: true,
};

const projectFixture = {
  id: 'p1',
  name: 'The Life Archives',
  host: hostFixture,
  rootPath: '/home/dev/project',
  git: { available: true, isRepo: true, currentBranch: 'main', head: 'abc123', worktreeEnabled: true },
  selectedTerminalId: null,
  terminalCount: 0,
  unreadCount: 0,
  workingCount: 0,
  attentionCount: 0,
  lastOpenedAt: null,
};

const terminalFixture = {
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
};

const directoryListingFixture = {
  canonicalPath: '/home',
  parentPath: '/',
  homePath: '/home',
  entries: [{ name: 'dev', path: '/home/dev', isDirectory: true, accessible: true }],
};

const directoryProbeFixture = {
  canonicalPath: '/home/dev',
  accessible: true,
  git: { available: true, isRepo: true, currentBranch: 'main', head: 'abc123' },
};

// --- harness -------------------------------------------------------------

interface Harness<T> {
  read(): T | undefined;
  client: QueryClient;
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let fetchMock: Mock;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** Renders a probe component that captures one hook chain into a box. */
async function renderHook<T>(useHook: () => T): Promise<Harness<T>> {
  const box: { current?: T } = {};
  function Probe(): null {
    box.current = useHook();
    return null;
  }
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const probe = <Probe />;
  await act(async () => {
    root?.render(<QueryClientProvider client={queryClient}>{probe}</QueryClientProvider>);
  });
  return {
    read: () => box.current,
    client: queryClient,
  };
}

/** Lets pending fetches and query updates flush inside act. */
async function settle(ms = 20): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

/** Retries an assertion until it holds or the deadline passes. */
async function until(assertion: () => void, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      assertion();
      return;
    } catch (error) {
      if (Date.now() >= deadline) {
        throw error;
      }
      await settle();
    }
  }
}

function callsTo(path: string): Array<[string, RequestInit | undefined]> {
  return fetchMock.mock.calls.filter(
    (call: unknown[]) => (call[0] as string) === `/api/v1${path}`,
  ) as Array<[string, RequestInit | undefined]>;
}

beforeEach(() => {
  fetchMock = vi.fn(async () => jsonResponse(404, {}));
  vi.stubGlobal('fetch', fetchMock);
  soundMock.play.mockClear();
  soundMock.unlock.mockClear();
  // A stray 401 must never navigate while under test.
  setUnauthorizedHandler(() => {});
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
  vi.unstubAllGlobals();
});

// --- tests ---------------------------------------------------------------

describe('queries', () => {
  it('updates later activity pages for read mutations and SSE while preserving pageParams', async () => {
    const older = {
      id: 'older', projectId: 'p1', terminalId: 't1', terminalName: 'Main', branch: 'main',
      kind: 'attention', title: 'Older', observedAt: '2026-12-19T06:00:00.000Z', readAt: null as string | null,
    };
    const newer = { ...older, id: 'newer', title: 'Newer' };
    fetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/v1/projects/p1/activity?')) {
        return jsonResponse(200, { items: [], nextCursor: null, unreadCount: 2 });
      }
      if (url === '/api/v1/projects/p1/activity/older') {
        return jsonResponse(200, { ...older, readAt: '2026-12-19T08:00:00.000Z' });
      }
      return jsonResponse(404, {});
    });
    const listeners = new Map<string, (event: MessageEvent<string>) => void>();
    class FakeEventSource {
      onmessage: ((event: MessageEvent<string>) => void) | null = null;
      addEventListener(type: string, listener: EventListener): void {
        listeners.set(type, listener as (event: MessageEvent<string>) => void);
      }
      close(): void {}
    }
    vi.stubGlobal('EventSource', FakeEventSource);
    const harness = await renderHook(() => {
      hooks.useActivityEvents('p1', true, false);
      return {
        all: hooks.useActivity('p1', false),
        unread: hooks.useActivity('p1', true),
        mark: hooks.useMarkActivityRead(),
      };
    });
    await until(() => expect(harness.read()?.all.data?.pages).toHaveLength(1));
    const pageData = (items: typeof older[]) => ({
      pages: [
        { items: [newer], nextCursor: 'c1', unreadCount: 2 },
        { items, nextCursor: null, unreadCount: 2 },
      ],
      pageParams: [null, 'c1'],
    });
    harness.client.setQueryData(hooks.activityKey('p1', false), pageData([older]));
    harness.client.setQueryData(hooks.activityKey('p1', true), pageData([older]));

    await act(async () => {
      await harness.read()?.mark.mutateAsync({ projectId: 'p1', eventId: 'older' });
    });
    expect(harness.client.getQueryData<{ pages: Array<{ items: typeof older[] }>; pageParams: unknown[] }>(hooks.activityKey('p1', false))?.pages[1]?.items[0]?.readAt).not.toBeNull();
    expect(harness.client.getQueryData<{ pages: Array<{ items: typeof older[] }>; pageParams: unknown[] }>(hooks.activityKey('p1', true))?.pages[1]?.items).toEqual([]);
    expect(harness.client.getQueryData<{ pageParams: unknown[] }>(hooks.activityKey('p1', false))?.pageParams).toEqual([null, 'c1']);
    expect(harness.client.getQueryData<{ pages: Array<{ unreadCount: number }> }>(hooks.activityKey('p1', false))?.pages.map((page) => page.unreadCount)).toEqual([1, 1]);
    expect(harness.client.getQueryData<{ pages: Array<{ unreadCount: number }> }>(hooks.activityKey('p1', true))?.pages.map((page) => page.unreadCount)).toEqual([1, 1]);

    const dispatch = (payload: typeof older, type: 'activity.read' | 'activity.created') => {
      const readAt = type === 'activity.read' ? '2026-12-19T09:00:00.000Z' : payload.readAt;
      const eventPayload = { ...payload, readAt };
      act(() => listeners.get(type)?.({
        type, data: JSON.stringify({
          id: `evt-${type}`, type, projectId: 'p1', occurredAt: payload.observedAt, payload: eventPayload,
        }),
      } as MessageEvent<string>));
    };
    dispatch({ ...older, readAt: '2026-12-19T08:00:00.000Z' }, 'activity.read');
    expect(harness.client.getQueryData<{ pages: Array<{ items: typeof older[] }> }>(hooks.activityKey('p1', false))?.pages[1]?.items[0]?.readAt).toBe('2026-12-19T09:00:00.000Z');
    dispatch({ ...older, id: 'older' }, 'activity.created');
    const all = harness.client.getQueryData<{ pages: Array<{ items: typeof older[] }>; pageParams: unknown[] }>(hooks.activityKey('p1', false));
    expect(all?.pages[0]?.items.map((item) => item.id)).toEqual(['newer']);
    expect(all?.pages[1]?.items.map((item) => item.id)).toEqual(['older']);
    expect(all?.pageParams).toEqual([null, 'c1']);
    dispatch({ ...older, id: 'created' }, 'activity.created');
    const afterCreate = harness.client.getQueryData<{ pages: Array<{ items: typeof older[]; unreadCount: number }>; pageParams: unknown[] }>(hooks.activityKey('p1', false));
    expect(afterCreate?.pages[0]?.items.map((item) => item.id)).toEqual(['created', 'newer']);
    expect(afterCreate?.pages.map((page) => page.unreadCount)).toEqual([2, 2]);
    expect(afterCreate?.pageParams).toEqual([null, 'c1']);
  });

  it('decrements every cached unread count when an SSE read targets a later page', async () => {
    const older = {
      id: 'older', projectId: 'p1', terminalId: 't1', terminalName: 'Main', branch: 'main',
      kind: 'attention', title: 'Older', observedAt: '2026-12-19T06:00:00.000Z', readAt: null as string | null,
    };
    fetchMock.mockResolvedValue(jsonResponse(200, { items: [], nextCursor: null, unreadCount: 4 }));
    const listeners = new Map<string, (event: MessageEvent<string>) => void>();
    class FakeEventSource {
      onmessage: ((event: MessageEvent<string>) => void) | null = null;
      addEventListener(type: string, listener: EventListener): void {
        listeners.set(type, listener as (event: MessageEvent<string>) => void);
      }
      close(): void {}
    }
    vi.stubGlobal('EventSource', FakeEventSource);
    const harness = await renderHook(() => {
      hooks.useActivityEvents('p1', true, false);
      return hooks.useActivity('p1', false);
    });
    await until(() => expect(harness.read()?.data?.pages).toHaveLength(1));
    const pageData = () => ({
      pages: [
        { items: [{ ...older, id: 'newest' }], nextCursor: 'c1', unreadCount: 4 },
        { items: [{ ...older, id: 'middle' }], nextCursor: 'c2', unreadCount: 4 },
        { items: [older], nextCursor: null, unreadCount: 4 },
      ],
      pageParams: [null, 'c1', 'c2'],
    });
    harness.client.setQueryData(hooks.activityKey('p1', false), pageData());
    harness.client.setQueryData(hooks.activityKey('p1', true), pageData());
    const readEvent = {
      id: 'evt-older-read', type: 'activity.read', projectId: 'p1', occurredAt: '2026-12-19T09:00:00.000Z',
      payload: { ...older, readAt: '2026-12-19T09:00:00.000Z' },
    };

    act(() => listeners.get('activity.read')?.({
      type: 'activity.read', data: JSON.stringify(readEvent),
    } as MessageEvent<string>));

    const all = harness.client.getQueryData<{ pages: Array<{ unreadCount: number }>; pageParams: unknown[] }>(hooks.activityKey('p1', false));
    const unread = harness.client.getQueryData<{ pages: Array<{ items: typeof older[]; unreadCount: number }>; pageParams: unknown[] }>(hooks.activityKey('p1', true));
    expect(all?.pages.map((page) => page.unreadCount)).toEqual([3, 3, 3]);
    expect(unread?.pages.map((page) => page.unreadCount)).toEqual([3, 3, 3]);
    expect(unread?.pages[2]?.items).toEqual([]);
    expect(all?.pageParams).toEqual([null, 'c1', 'c2']);
    expect(unread?.pageParams).toEqual([null, 'c1', 'c2']);

    act(() => listeners.get('activity.read')?.({
      type: 'activity.read', data: JSON.stringify(readEvent),
    } as MessageEvent<string>));
    expect(harness.client.getQueryData<{ pages: Array<{ unreadCount: number }> }>(hooks.activityKey('p1', false))?.pages.map((page) => page.unreadCount)).toEqual([3, 3, 3]);
    expect(harness.client.getQueryData<{ pages: Array<{ unreadCount: number }> }>(hooks.activityKey('p1', true))?.pages.map((page) => page.unreadCount)).toEqual([3, 3, 3]);
  });

  it('loads activity pages with cursors and retains the infinite-query page metadata', async () => {
    const item = (id: string) => ({
      id, projectId: 'p1', terminalId: 't1', terminalName: 'Main', branch: 'main',
      kind: 'attention', title: id, observedAt: '2026-12-19T07:00:00.000Z', readAt: null,
    });
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/projects/p1/activity?unread=false&limit=50') {
        return jsonResponse(200, { items: [item('a1')], nextCursor: 'cursor-1', unreadCount: 4 });
      }
      if (url === '/api/v1/projects/p1/activity?unread=false&limit=50&cursor=cursor-1') {
        return jsonResponse(200, { items: [item('a2')], nextCursor: null, unreadCount: 4 });
      }
      return jsonResponse(404, {});
    });
    const harness = await renderHook(() => hooks.useActivity('p1', false));
    await until(() => expect(harness.read()?.data?.pages[0]?.items[0]?.id).toBe('a1'));
    expect(harness.read()?.hasNextPage).toBe(true);
    await act(async () => { await harness.read()?.fetchNextPage(); });
    await until(() => expect(harness.read()?.data?.pages).toHaveLength(2));
    expect(harness.read()?.data?.pages.map((page) => page.items[0]?.id)).toEqual(['a1', 'a2']);
    expect(harness.read()?.data?.pageParams).toEqual([null, 'cursor-1']);
    expect(harness.read()?.data?.pages.map((page) => page.unreadCount)).toEqual([4, 4]);
    expect(callsTo('/projects/p1/activity?unread=false&limit=50&cursor=cursor-1')).toHaveLength(1);
    expect(harness.read()?.hasNextPage).toBe(false);
  });

  it('applies SSE activity only to its project and does not touch preferences', async () => {
    const initialActivity = {
      id: 'a1', projectId: 'p1', terminalId: 't1', terminalName: 'Main', branch: 'main',
      kind: 'attention', title: 'Attention', observedAt: '2026-12-19T07:00:00.000Z', readAt: null,
    };
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/projects/p1/activity?unread=false&limit=50') {
        return jsonResponse(200, { items: [initialActivity], nextCursor: null, unreadCount: 1 });
      }
      if (url === '/api/v1/projects/p1/activity?unread=true&limit=50') {
        return jsonResponse(200, { items: [initialActivity], nextCursor: null, unreadCount: 1 });
      }
      return jsonResponse(404, {});
    });
    const listeners = new Map<string, (event: MessageEvent<string>) => void>();
    class FakeEventSource {
      onmessage: ((event: MessageEvent<string>) => void) | null = null;
      addEventListener(type: string, listener: EventListener): void {
        listeners.set(type, listener as (event: MessageEvent<string>) => void);
      }
      close(): void {}
      constructor(_url: string, options?: EventSourceInit) {
        expect(options?.withCredentials).toBe(true);
      }
    }
    vi.stubGlobal('EventSource', FakeEventSource);
    const harness = await renderHook(() => {
      hooks.useActivityEvents('p1', true);
      return { all: hooks.useActivity('p1', false), unread: hooks.useActivity('p1', true) };
    });
    await until(() => {
      expect(harness.read()?.all.data?.pages[0]?.items).toHaveLength(1);
      expect(harness.read()?.unread.data?.pages[0]?.items).toHaveLength(1);
    });
    const otherProject = { id: 'evt-2', type: 'activity.created', projectId: 'p2', occurredAt: '2026-12-19T07:01:00.000Z',
      payload: { ...initialActivity, id: 'a2', projectId: 'p2', title: 'Other project' } };
    act(() => listeners.get('activity.created')?.({ data: JSON.stringify(otherProject), type: 'activity.created' } as MessageEvent<string>));
    await settle();
    expect(harness.read()?.all.data?.pages[0]?.items).toHaveLength(1);
    const thisProject = { ...otherProject, id: 'evt-3', projectId: 'p1',
      payload: { ...initialActivity, id: 'a3', title: 'New attention', observedAt: '2026-12-19T07:02:00.000Z' } };
    act(() => listeners.get('activity.created')?.({ data: JSON.stringify(thisProject), type: 'activity.created' } as MessageEvent<string>));
    await settle();
    expect(harness.read()?.all.data?.pages[0]?.items.map((item) => item.id)).toEqual(['a3', 'a1']);
    expect(harness.read()?.unread.data?.pages[0]?.items.map((item) => item.id)).toEqual(['a3', 'a1']);
    const readActivity = { ...initialActivity, readAt: '2026-12-19T07:03:00.000Z' };
    const otherProjectRead = {
      id: 'evt-other-read', type: 'activity.read', projectId: 'p2', occurredAt: readActivity.readAt,
      payload: { ...readActivity, projectId: 'p2' },
    };
    act(() => listeners.get('activity.read')?.({ data: JSON.stringify(otherProjectRead), type: 'activity.read' } as MessageEvent<string>));
    await settle();
    expect(harness.read()?.all.data?.pages[0]?.items.find((item) => item.id === 'a1')?.readAt).toBeNull();
    const readEvent = { id: 'evt-4', type: 'activity.read', projectId: 'p1', occurredAt: readActivity.readAt, payload: readActivity };
    act(() => listeners.get('activity.read')?.({ data: JSON.stringify(readEvent), type: 'activity.read' } as MessageEvent<string>));
    await settle();
    expect(harness.read()?.all.data?.pages[0]?.items.find((item) => item.id === 'a1')?.readAt).toBe(readActivity.readAt);
    expect(harness.read()?.all.data?.pages[0]?.unreadCount).toBe(1);
    expect(harness.read()?.unread.data?.pages[0]?.items.map((item) => item.id)).toEqual(['a3']);
    expect(harness.read()?.unread.data?.pages[0]?.unreadCount).toBe(1);
    expect(callsTo('/preferences').length).toBe(0);
    expect(callsTo('/preferences').some(([, init]) => init?.method === 'PATCH')).toBe(false);
    expect(soundMock.play).not.toHaveBeenCalled();
    expect(soundMock.unlock).toHaveBeenCalled();
  });

  it('refetches project state on remote project.updated / terminal.updated SSE events', async () => {
    const server = { selectedTerminalId: 't1', terminalName: 'Main', detailFetches: 0 };
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/projects/p1') {
        server.detailFetches += 1;
        return jsonResponse(200, {
          project: { ...projectFixture, selectedTerminalId: server.selectedTerminalId, terminalCount: 1 },
          terminals: [{ ...terminalFixture, name: server.terminalName }],
        });
      }
      return jsonResponse(404, {});
    });
    const listeners = new Map<string, (event: MessageEvent<string>) => void>();
    class FakeEventSource {
      onmessage: ((event: MessageEvent<string>) => void) | null = null;
      addEventListener(type: string, listener: EventListener): void {
        listeners.set(type, listener as (event: MessageEvent<string>) => void);
      }
      close(): void {}
    }
    vi.stubGlobal('EventSource', FakeEventSource);
    const harness = await renderHook(() => {
      hooks.useActivityEvents('p1', true, false);
      return hooks.useProject('p1');
    });
    await until(() => {
      expect(harness.read()?.data?.project.selectedTerminalId).toBe('t1');
    });
    const initialFetches = server.detailFetches;

    server.selectedTerminalId = 't2';
    act(() =>
      listeners.get('project.updated')?.(
        {
          type: 'project.updated',
          data: JSON.stringify({
            id: 'evt-project-updated',
            type: 'project.updated',
            projectId: 'p1',
            occurredAt: '2026-12-19T07:20:00.000Z',
            payload: { selectedTerminalId: 't2' },
          }),
        } as MessageEvent<string>,
      ),
    );
    await until(() => {
      expect(harness.read()?.data?.project.selectedTerminalId).toBe('t2');
    });
    expect(server.detailFetches).toBeGreaterThan(initialFetches);

    server.terminalName = 'Renamed remotely';
    act(() =>
      listeners.get('terminal.updated')?.(
        {
          type: 'terminal.updated',
          data: JSON.stringify({
            id: 'evt-terminal-updated',
            type: 'terminal.updated',
            projectId: 'p1',
            occurredAt: '2026-12-19T07:21:00.000Z',
            payload: { terminalId: 't1' },
          }),
        } as MessageEvent<string>,
      ),
    );
    await until(() => {
      expect(harness.read()?.data?.terminals[0]?.name).toBe('Renamed remotely');
    });
  });

  it('applies activity SSE events to caches without refetching project detail/list', async () => {
    let detailFetches = 0;
    let listFetches = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/projects/p1') {
        detailFetches += 1;
        return jsonResponse(200, { project: projectFixture, terminals: [terminalFixture] });
      }
      if (url === '/api/v1/projects') {
        listFetches += 1;
        return jsonResponse(200, [projectFixture]);
      }
      if (url.startsWith('/api/v1/projects/p1/activity?')) {
        return jsonResponse(200, { items: [], nextCursor: null, unreadCount: 0 });
      }
      return jsonResponse(404, {});
    });
    const listeners = new Map<string, Array<(event: MessageEvent<string>) => void>>();
    class FakeEventSource {
      onmessage: ((event: MessageEvent<string>) => void) | null = null;
      addEventListener(type: string, listener: EventListener): void {
        const list = listeners.get(type) ?? [];
        list.push(listener as (event: MessageEvent<string>) => void);
        listeners.set(type, list);
      }
      close(): void {}
    }
    vi.stubGlobal('EventSource', FakeEventSource);
    const harness = await renderHook(() => {
      hooks.useActivityEvents('p1', true, false);
      return {
        detail: hooks.useProject('p1'),
        list: hooks.useProjects(),
        all: hooks.useActivity('p1', false),
        unread: hooks.useActivity('p1', true),
      };
    });
    await until(() => {
      expect(harness.read()?.detail.data?.project.unreadCount).toBe(0);
      expect(harness.read()?.list.data?.[0]?.unreadCount).toBe(0);
      expect(harness.read()?.all.data?.pages[0]?.items).toEqual([]);
      expect(harness.read()?.unread.data?.pages[0]?.items).toEqual([]);
    });
    expect(detailFetches).toBe(1);
    expect(listFetches).toBe(1);

    const dispatch = (type: string, event: Record<string, unknown>): void => {
      const message = { type, data: JSON.stringify(event) } as MessageEvent<string>;
      act(() => {
        for (const listener of listeners.get(type) ?? []) {
          listener(message);
        }
      });
    };

    const activity = {
      id: 'a1', projectId: 'p1', terminalId: 't1', terminalName: 'Main', branch: 'main',
      kind: 'attention', title: 'Needs attention', observedAt: '2026-12-19T07:10:00.000Z', readAt: null,
    };
    dispatch('activity.created', {
      id: 'evt-created', type: 'activity.created', projectId: 'p1',
      occurredAt: activity.observedAt, payload: activity,
    });
    await until(() => {
      expect(harness.read()?.all.data?.pages[0]?.items.map((item) => item.id)).toEqual(['a1']);
      expect(harness.read()?.unread.data?.pages[0]?.unreadCount).toBe(1);
      expect(harness.read()?.detail.data?.project.unreadCount).toBe(1);
      expect(harness.read()?.list.data?.[0]?.unreadCount).toBe(1);
    });

    const readActivity = { ...activity, readAt: '2026-12-19T07:11:00.000Z' };
    dispatch('activity.read', {
      id: 'evt-read', type: 'activity.read', projectId: 'p1',
      occurredAt: readActivity.readAt, payload: readActivity,
    });
    await until(() => {
      expect(harness.read()?.all.data?.pages[0]?.items[0]?.readAt).toBe(readActivity.readAt);
      expect(harness.read()?.unread.data?.pages[0]?.unreadCount).toBe(0);
      expect(harness.read()?.detail.data?.project.unreadCount).toBe(0);
      expect(harness.read()?.list.data?.[0]?.unreadCount).toBe(0);
    });
    await settle(80);
    expect(detailFetches).toBe(1);
    expect(listFetches).toBe(1);
  });

  it('coalesces bursts of project.updated, terminal.updated and resync_required invalidations', async () => {
    let detailFetches = 0;
    let listFetches = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/projects/p1') {
        detailFetches += 1;
        return jsonResponse(200, { project: projectFixture, terminals: [terminalFixture] });
      }
      if (url === '/api/v1/projects') {
        listFetches += 1;
        return jsonResponse(200, [projectFixture]);
      }
      return jsonResponse(404, {});
    });
    const listeners = new Map<string, Array<(event: MessageEvent<string>) => void>>();
    class FakeEventSource {
      onmessage: ((event: MessageEvent<string>) => void) | null = null;
      addEventListener(type: string, listener: EventListener): void {
        const list = listeners.get(type) ?? [];
        list.push(listener as (event: MessageEvent<string>) => void);
        listeners.set(type, list);
      }
      close(): void {}
    }
    vi.stubGlobal('EventSource', FakeEventSource);
    const harness = await renderHook(() => {
      hooks.useActivityEvents('p1', true, false);
      return { detail: hooks.useProject('p1'), list: hooks.useProjects() };
    });
    await until(() => {
      expect(harness.read()?.detail.data?.terminals).toHaveLength(1);
      expect(harness.read()?.list.data).toHaveLength(1);
    });
    expect(detailFetches).toBe(1);
    expect(listFetches).toBe(1);

    const dispatch = (type: string, data: string): void => {
      const message = { type, data } as MessageEvent<string>;
      act(() => {
        for (const listener of listeners.get(type) ?? []) {
          listener(message);
        }
      });
    };
    dispatch(
      'project.updated',
      JSON.stringify({
        id: 'evt-project', type: 'project.updated', projectId: 'p1',
        occurredAt: '2026-12-19T07:20:00.000Z', payload: projectFixture,
      }),
    );
    dispatch(
      'terminal.updated',
      JSON.stringify({
        id: 'evt-terminal', type: 'terminal.updated', projectId: 'p1',
        occurredAt: '2026-12-19T07:20:00.001Z', payload: terminalFixture,
      }),
    );
    dispatch(
      'terminal.updated',
      JSON.stringify({
        id: 'evt-terminal-2', type: 'terminal.updated', projectId: 'p1',
        occurredAt: '2026-12-19T07:20:00.002Z', payload: terminalFixture,
      }),
    );
    dispatch('resync_required', 'resync_required');

    await until(() => {
      expect(detailFetches).toBe(2);
      expect(listFetches).toBe(2);
    });
    await settle(120);
    expect(detailFetches).toBe(2);
    expect(listFetches).toBe(2);
  });

  it('plays the in-app sound only for new matching activity.created when sounds are enabled', async () => {
    const initialActivity = {
      id: 'a1', projectId: 'p1', terminalId: 't1', terminalName: 'Main', branch: 'main',
      kind: 'attention', title: 'Attention', observedAt: '2026-12-19T07:00:00.000Z', readAt: null,
    };
    fetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/v1/projects/p1/activity')) {
        return jsonResponse(200, { items: [initialActivity], nextCursor: null, unreadCount: 1 });
      }
      return jsonResponse(404, {});
    });
    const listeners = new Map<string, (event: MessageEvent<string>) => void>();
    class FakeEventSource {
      onmessage: ((event: MessageEvent<string>) => void) | null = null;
      addEventListener(type: string, listener: EventListener): void {
        listeners.set(type, listener as (event: MessageEvent<string>) => void);
      }
      close(): void {}
    }
    vi.stubGlobal('EventSource', FakeEventSource);
    const harness = await renderHook(() => {
      hooks.useActivityEvents('p1', true, true);
      return hooks.useActivity('p1', false);
    });
    await until(() => expect(harness.read()?.data?.pages[0]?.items).toHaveLength(1));
    soundMock.play.mockClear();

    // Resync never plays a sound.
    act(() =>
      listeners.get('resync_required')?.(
        { type: 'resync_required', data: 'resync_required' } as MessageEvent<string>,
      ),
    );
    expect(soundMock.play).not.toHaveBeenCalled();

    // Another project's activity never plays a sound.
    act(() =>
      listeners.get('activity.created')?.(
        {
          type: 'activity.created',
          data: JSON.stringify({
            id: 'evt-other', type: 'activity.created', projectId: 'p2',
            occurredAt: '2026-12-19T07:01:00.000Z',
            payload: { ...initialActivity, id: 'a-other', projectId: 'p2' },
          }),
        } as MessageEvent<string>,
      ),
    );
    expect(soundMock.play).not.toHaveBeenCalled();

    // A duplicate of an activity already in history never plays a sound.
    act(() =>
      listeners.get('activity.created')?.(
        {
          type: 'activity.created',
          data: JSON.stringify({
            id: 'evt-dupe', type: 'activity.created', projectId: 'p1',
            occurredAt: '2026-12-19T07:02:00.000Z',
            payload: initialActivity,
          }),
        } as MessageEvent<string>,
      ),
    );
    expect(soundMock.play).not.toHaveBeenCalled();

    // A genuinely new unread activity plays the chime once.
    act(() =>
      listeners.get('activity.created')?.(
        {
          type: 'activity.created',
          data: JSON.stringify({
            id: 'evt-new', type: 'activity.created', projectId: 'p1',
            occurredAt: '2026-12-19T07:03:00.000Z',
            payload: {
              ...initialActivity,
              id: 'a2',
              title: 'Needs input',
              kind: 'needs_input',
              observedAt: '2026-12-19T07:03:00.000Z',
            },
          }),
        } as MessageEvent<string>,
      ),
    );
    await settle();
    expect(soundMock.play).toHaveBeenCalledTimes(1);
  });

  it('respects sounds disabled on new activity.created events', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/v1/projects/p1/activity')) {
        return jsonResponse(200, { items: [], nextCursor: null, unreadCount: 0 });
      }
      return jsonResponse(404, {});
    });
    const listeners = new Map<string, (event: MessageEvent<string>) => void>();
    class FakeEventSource {
      onmessage: ((event: MessageEvent<string>) => void) | null = null;
      addEventListener(type: string, listener: EventListener): void {
        listeners.set(type, listener as (event: MessageEvent<string>) => void);
      }
      close(): void {}
    }
    vi.stubGlobal('EventSource', FakeEventSource);
    const harness = await renderHook(() => {
      hooks.useActivityEvents('p1', true, false);
      return hooks.useActivity('p1', false);
    });
    await until(() => expect(harness.read()?.data?.pages[0]?.items).toEqual([]));
    act(() =>
      listeners.get('activity.created')?.(
        {
          type: 'activity.created',
          data: JSON.stringify({
            id: 'evt-muted', type: 'activity.created', projectId: 'p1',
            occurredAt: '2026-12-19T07:03:00.000Z',
            payload: {
              id: 'a-muted', projectId: 'p1', terminalId: 't1', terminalName: 'Main',
              branch: 'main', kind: 'attention', title: 'Attention',
              observedAt: '2026-12-19T07:03:00.000Z', readAt: null,
            },
          }),
        } as MessageEvent<string>,
      ),
    );
    await settle();
    expect(soundMock.play).not.toHaveBeenCalled();
  });

  it('loads hosts, the project list and the project detail', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/hosts') {
        return jsonResponse(200, [hostFixture]);
      }
      if (url === '/api/v1/projects') {
        return jsonResponse(200, [projectFixture]);
      }
      if (url === '/api/v1/projects/p1') {
        return jsonResponse(200, { project: projectFixture, terminals: [terminalFixture] });
      }
      return jsonResponse(404, {});
    });

    const harness = await renderHook(() => ({
      hosts: hooks.useHosts(),
      projects: hooks.useProjects(),
      detail: hooks.useProject('p1'),
    }));

    await until(() => {
      expect(harness.read()?.hosts.data?.length).toBe(1);
      expect(harness.read()?.projects.data?.[0]?.name).toBe('The Life Archives');
      expect(harness.read()?.detail.data?.terminals.length).toBe(1);
    });
  });

  it('forwards the search term to GET /projects?q=', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/projects?q=work') {
        return jsonResponse(200, []);
      }
      return jsonResponse(404, {});
    });

    const harness = await renderHook(() => hooks.useProjects('work'));

    await until(() => expect(harness.read()?.data).toEqual([]));
    expect(callsTo('/projects?q=work').length).toBe(1);
  });

  it('loads and validates directories and probes, gated by enabled', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/hosts/h1/directories?path=%2Fhome') {
        return jsonResponse(200, directoryListingFixture);
      }
      if (url === '/api/v1/hosts/h1/probe-directory' && init?.method === 'POST') {
        expect(JSON.parse(String(init.body))).toEqual({ path: '/home' });
        return jsonResponse(200, directoryProbeFixture);
      }
      return jsonResponse(404, {});
    });

    const harness = await renderHook(() => ({
      directories: hooks.useDirectories('h1', '/home', true),
      probe: hooks.useProbeDirectory('h1', '/home', true),
      disabled: hooks.useDirectories('h2', '/opt', false),
    }));

    await until(() => {
      expect(harness.read()?.directories.data?.canonicalPath).toBe('/home');
      expect(harness.read()?.probe.data?.git.currentBranch).toBe('main');
    });
    // The disabled query never fetches.
    expect(harness.read()?.disabled.fetchStatus).toBe('idle');
    expect(callsTo('/hosts/h2/directories?path=%2Fopt').length).toBe(0);
  });
});

describe('project mutations', () => {
  it('resolves a 202 create Operation into the Project and invalidates the list', async () => {
    let listFetches = 0;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/projects' && init?.method === 'POST') {
        expect(init.headers).toHaveProperty('idempotency-key');
        return jsonResponse(202, { id: 'op-1', state: 'pending' });
      }
      if (url === '/api/v1/operations/op-1') {
        return jsonResponse(200, {
          id: 'op-1',
          state: 'succeeded',
          result: { project: { ...projectFixture, id: 'p-new', name: 'Brandnew' } },
        });
      }
      if (url === '/api/v1/projects') {
        listFetches += 1;
        return jsonResponse(200, [projectFixture]);
      }
      return jsonResponse(404, {});
    });

    const harness = await renderHook(() => ({
      list: hooks.useProjects(),
      create: hooks.useCreateProject(),
    }));
    await until(() => expect(harness.read()?.list.data?.length).toBe(1));
    expect(listFetches).toBe(1);

    const create = harness.read()?.create;
    await act(async () => {
      await create?.mutateAsync({ name: 'Brandnew', connectionId: 'h1', rootPath: '/home/dev/brandnew' });
    });

    expect(harness.read()?.create.data?.id).toBe('p-new');
    // The mutation polled the operation once (pending → succeeded via poll).
    expect(callsTo('/operations/op-1').length).toBeGreaterThanOrEqual(1);
    // ...and invalidated the list, which refetched.
    await until(() => expect(listFetches).toBe(2));
  });

  it('updates a project and refreshes the list without broad project invalidation', async () => {
    let listFetches = 0;
    let detailFetches = 0;
    let renamed = false;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/projects') {
        listFetches += 1;
        return jsonResponse(200, [projectFixture]);
      }
      if (url === '/api/v1/projects/p1' && init?.method === 'GET') {
        detailFetches += 1;
        const project = renamed ? { ...projectFixture, name: 'Renamed' } : projectFixture;
        return jsonResponse(200, { project, terminals: [] });
      }
      if (url === '/api/v1/projects/p1' && init?.method === 'PATCH') {
        expect(JSON.parse(String(init.body))).toEqual({ name: 'Renamed' });
        renamed = true;
        return jsonResponse(200, { ...projectFixture, name: 'Renamed' });
      }
      if (url === '/api/v1/projects/p1/artifacts') {
        return jsonResponse(200, artifactPage([]));
      }
      return jsonResponse(404, {});
    });

    const harness = await renderHook(() => ({
      list: hooks.useProjects(),
      detail: hooks.useProject('p1'),
      artifacts: hooks.useArtifacts('p1'),
      update: hooks.useUpdateProject(),
    }));
    await until(() => {
      expect(harness.read()?.detail.data?.project.name).toBe('The Life Archives');
      expect(harness.read()?.artifacts.data?.items).toEqual([]);
    });
    const initialArtifactFetches = callsTo('/projects/p1/artifacts').length;
    expect(detailFetches).toBe(1);

    await act(async () => {
      await harness
        .read()
        ?.update.mutateAsync({ projectId: 'p1', body: { name: 'Renamed' } });
    });

    // The detail cache carries the PATCH response without a broad refetch...
    await until(() => expect(harness.read()?.detail.data?.project.name).toBe('Renamed'));
    // ...and only the list was invalidated and refetched.
    await until(() => expect(listFetches).toBe(2));
    await settle();
    expect(detailFetches).toBe(1);
    expect(callsTo('/projects/p1/artifacts').length).toBe(initialArtifactFetches);
  });

  it('opens a project into cache and only invalidates list summaries', async () => {
    let listFetches = 0;
    let detailFetches = 0;
    let artifactFetches = 0;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/projects') {
        listFetches += 1;
        return jsonResponse(200, [projectFixture]);
      }
      if (url === '/api/v1/projects/p1' && init?.method === 'GET') {
        detailFetches += 1;
        return jsonResponse(200, { project: projectFixture, terminals: [] });
      }
      if (url === '/api/v1/projects/p1/open' && init?.method === 'POST') {
        return jsonResponse(200, {
          project: { ...projectFixture, lastOpenedAt: '2026-12-20T00:00:00.000Z' },
          terminals: [terminalFixture],
        });
      }
      if (url === '/api/v1/projects/p1/artifacts') {
        artifactFetches += 1;
        return jsonResponse(200, artifactPage([]));
      }
      return jsonResponse(404, {});
    });

    const harness = await renderHook(() => ({
      list: hooks.useProjects(),
      detail: hooks.useProject('p1'),
      artifacts: hooks.useArtifacts('p1'),
      open: hooks.useOpenProject(),
    }));
    await until(() => {
      expect(harness.read()?.detail.data?.terminals).toEqual([]);
      expect(harness.read()?.artifacts.data?.items).toEqual([]);
    });
    expect(detailFetches).toBe(1);
    expect(artifactFetches).toBe(1);

    await act(async () => {
      await harness.read()?.open.mutateAsync('p1');
    });

    await until(() => expect(harness.read()?.detail.data?.terminals).toHaveLength(1));
    await until(() => expect(listFetches).toBe(2));
    await settle();
    expect(detailFetches).toBe(1);
    expect(artifactFetches).toBe(1);
  });

  it('deletes with confirmedStop=true, polls the 202 and drops the cache', async () => {
    let listFetches = 0;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/projects/p1?confirmedStop=true' && init?.method === 'DELETE') {
        return jsonResponse(202, { id: 'op-d', state: 'pending' });
      }
      if (url === '/api/v1/operations/op-d') {
        return jsonResponse(200, { id: 'op-d', state: 'succeeded' });
      }
      if (url === '/api/v1/projects') {
        listFetches += 1;
        return jsonResponse(200, [projectFixture]);
      }
      return jsonResponse(404, {});
    });

    const harness = await renderHook(() => ({
      list: hooks.useProjects(),
      remove: hooks.useDeleteProject(true),
    }));
    await until(() => expect(listFetches).toBe(1));

    await act(async () => {
      await harness.read()?.remove.mutateAsync('p1');
    });

    expect(harness.read()?.remove.data?.state).toBe('succeeded');
    await until(() => expect(listFetches).toBe(2));
  });
});

describe('terminal mutations', () => {
  it('creates a terminal via the 202 Operation and appends it to cached detail without a duplicate refetch', async () => {
    let detailFetches = 0;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/projects/p1' && init?.method === 'GET') {
        detailFetches += 1;
        return jsonResponse(200, { project: projectFixture, terminals: [] });
      }
      if (url === '/api/v1/projects/p1/terminals' && init?.method === 'POST') {
        return jsonResponse(202, { id: 'op-t', state: 'pending' });
      }
      if (url === '/api/v1/operations/op-t') {
        return jsonResponse(200, {
          id: 'op-t',
          state: 'succeeded',
          result: { terminal: terminalFixture },
        });
      }
      return jsonResponse(404, {});
    });

    const harness = await renderHook(() => ({
      detail: hooks.useProject('p1'),
      create: hooks.useCreateTerminal(),
    }));
    await until(() => expect(detailFetches).toBe(1));

    await act(async () => {
      await harness.read()?.create.mutateAsync({
        projectId: 'p1',
        body: { name: 'Main', directory: { mode: 'root' }, launch: { runtime: 'shell' } },
      });
    });

    expect(harness.read()?.create.data?.id).toBe('t1');
    await until(() => {
      expect(harness.read()?.detail.data?.terminals.map((terminal) => terminal.id)).toEqual(['t1']);
    });
    await settle();
    expect(detailFetches).toBe(1);
  });

  it('stops a terminal with {confirmed:true} and refreshes the project', async () => {
    let detailFetches = 0;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/projects/p1' && init?.method === 'GET') {
        detailFetches += 1;
        return jsonResponse(200, { project: projectFixture, terminals: [terminalFixture] });
      }
      if (url === '/api/v1/projects/p1/terminals/t1/stop' && init?.method === 'POST') {
        expect(JSON.parse(String(init.body))).toEqual({ confirmed: true });
        return jsonResponse(202, { id: 'op-s', state: 'pending' });
      }
      if (url === '/api/v1/operations/op-s') {
        return jsonResponse(200, { id: 'op-s', state: 'succeeded' });
      }
      return jsonResponse(404, {});
    });

    const harness = await renderHook(() => ({
      detail: hooks.useProject('p1'),
      stop: hooks.useStopTerminal(),
    }));
    await until(() => expect(detailFetches).toBe(1));

    await act(async () => {
      await harness.read()?.stop.mutateAsync({ projectId: 'p1', terminalId: 't1' });
    });

    expect(harness.read()?.stop.data?.state).toBe('succeeded');
    await until(() => expect(detailFetches).toBe(2));
  });

  it('restarts with an idempotency key and deletes with confirmedStop=true', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/projects/p1/terminals/t1/restart' && init?.method === 'POST') {
        expect(init.headers).toHaveProperty('idempotency-key');
        expect(JSON.parse(String(init.body))).toEqual({ confirmed: true });
        return jsonResponse(202, { id: 'op-r', state: 'succeeded' });
      }
      if (url === '/api/v1/operations/op-r') {
        return jsonResponse(200, { id: 'op-r', state: 'succeeded' });
      }
      if (
        url === '/api/v1/projects/p1/terminals/t1?confirmedStop=true' &&
        init?.method === 'DELETE'
      ) {
        return jsonResponse(202, { id: 'op-x', state: 'succeeded' });
      }
      if (url === '/api/v1/operations/op-x') {
        return jsonResponse(200, { id: 'op-x', state: 'succeeded' });
      }
      return jsonResponse(404, {});
    });

    const harness = await renderHook(() => ({
      restart: hooks.useRestartTerminal(),
      remove: hooks.useDeleteTerminal(),
    }));

    await act(async () => {
      await harness.read()?.restart.mutateAsync({ projectId: 'p1', terminalId: 't1' });
    });
    await act(async () => {
      await harness.read()?.remove.mutateAsync({ projectId: 'p1', terminalId: 't1' });
    });

    await until(() => expect(harness.read()?.restart.data?.state).toBe('succeeded'));
    await until(() => expect(harness.read()?.remove.data?.state).toBe('succeeded'));
  });
});

describe('host reconnect mutation', () => {
  it('disconnects and refreshes hosts and project caches', async () => {
    let hostFetches = 0;
    let listFetches = 0;
    let detailFetches = 0;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/hosts') { hostFetches += 1; return jsonResponse(200, [hostFixture]); }
      if (url === '/api/v1/projects') { listFetches += 1; return jsonResponse(200, [projectFixture]); }
      if (url === '/api/v1/projects/p1') { detailFetches += 1; return jsonResponse(200, { project: projectFixture, terminals: [terminalFixture] }); }
      if (url === '/api/v1/hosts/h1/disconnect' && init?.method === 'POST') return new Response(null, { status: 204 });
      return jsonResponse(404, {});
    });
    const harness = await renderHook(() => ({
      hosts: hooks.useHosts(),
      projects: hooks.useProjects(),
      detail: hooks.useProject('p1'),
      disconnect: hooks.useDisconnectHost(),
    }));
    await until(() => expect([hostFetches, listFetches, detailFetches]).toEqual([1, 1, 1]));
    await act(async () => {
      await harness.read()?.disconnect.mutateAsync({ hostId: 'h1' });
    });
    await until(() => expect([hostFetches, listFetches, detailFetches]).toEqual([2, 2, 2]));
    const post = (fetchMock.mock.calls as unknown as Array<[string, RequestInit | undefined]>).find(
      ([url]) => url === '/api/v1/hosts/h1/disconnect',
    );
    expect(post?.[1]?.method).toBe('POST');
    expect(post?.[1]?.body).toBeNull();
  });

  it('POSTs reconnect and refetches hosts + active project detail/list once on ready, not on challenges', async () => {
    let ready = false;
    let hostFetches = 0;
    let listFetches = 0;
    let detailFetches = 0;
    let artifactFetches = 0;
    const host = () => ({
      ...hostFixture,
      kind: 'ssh',
      connection: ready ? 'connected' : 'disconnected',
    });
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/hosts') {
        hostFetches += 1;
        return jsonResponse(200, [host()]);
      }
      if (url === '/api/v1/projects') {
        listFetches += 1;
        return jsonResponse(200, [{ ...projectFixture, host: host() }]);
      }
      if (url === '/api/v1/projects/p1') {
        detailFetches += 1;
        return jsonResponse(200, {
          project: { ...projectFixture, host: host() },
          terminals: [terminalFixture],
        });
      }
      if (url === '/api/v1/projects/p1/artifacts') {
        artifactFetches += 1;
        return jsonResponse(200, artifactPage([]));
      }
      if (url === '/api/v1/hosts/h1/reconnect' && init?.method === 'POST') {
        return jsonResponse(
          200,
          ready
            ? { connectionId: 'draft-r', kind: 'ssh', state: 'ready' }
            : {
                connectionId: 'draft-r',
                kind: 'ssh',
                state: 'challenges',
                challenges: [
                  { challengeId: 'c1', kind: 'host_key_fingerprint', fingerprint: 'SHA256:x' },
                ],
              },
        );
      }
      return jsonResponse(404, {});
    });

    const harness = await renderHook(() => ({
      hosts: hooks.useHosts(),
      projects: hooks.useProjects(),
      detail: hooks.useProject('p1'),
      artifacts: hooks.useArtifacts('p1'),
      reconnect: hooks.useReconnectHost(),
    }));
    await until(() => {
      expect(harness.read()?.hosts.data).toHaveLength(1);
      expect(harness.read()?.projects.data).toHaveLength(1);
      expect(harness.read()?.detail.data?.project.id).toBe('p1');
      expect(harness.read()?.artifacts.data?.items).toEqual([]);
    });
    expect([hostFetches, listFetches, detailFetches, artifactFetches]).toEqual([1, 1, 1, 1]);

    await act(async () => {
      const draft = await harness.read()?.reconnect.mutateAsync('h1');
      expect(draft?.state).toBe('challenges');
    });
    await settle();
    expect([hostFetches, listFetches, detailFetches, artifactFetches]).toEqual([1, 1, 1, 1]);

    ready = true;
    await act(async () => {
      const draft = await harness.read()?.reconnect.mutateAsync('h1');
      expect(draft?.state).toBe('ready');
    });
    await until(() => expect(hostFetches).toBe(2));
    await until(() => expect(listFetches).toBe(2));
    await until(() => expect(detailFetches).toBe(2));
    await settle();
    expect([hostFetches, listFetches, detailFetches, artifactFetches]).toEqual([2, 2, 2, 1]);

    const post = (fetchMock.mock.calls as unknown as Array<[string, RequestInit | undefined]>).find(
      ([url]) => url === '/api/v1/hosts/h1/reconnect',
    );
    expect(post?.[1]?.method).toBe('POST');
    expect(post?.[1]?.credentials).toBe('same-origin');
  });

  it('useInvalidateAfterReconnect refreshes hosts and one project detail/list once without touching artifacts', async () => {
    let hostFetches = 0;
    let listFetches = 0;
    let detailFetches = 0;
    let artifactFetches = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/hosts') {
        hostFetches += 1;
        return jsonResponse(200, [hostFixture]);
      }
      if (url === '/api/v1/projects') {
        listFetches += 1;
        return jsonResponse(200, [projectFixture]);
      }
      if (url === '/api/v1/projects/p1') {
        detailFetches += 1;
        return jsonResponse(200, { project: projectFixture, terminals: [terminalFixture] });
      }
      if (url === '/api/v1/projects/p1/artifacts') {
        artifactFetches += 1;
        return jsonResponse(200, artifactPage([]));
      }
      return jsonResponse(404, {});
    });

    const harness = await renderHook(() => ({
      hosts: hooks.useHosts(),
      projects: hooks.useProjects(),
      detail: hooks.useProject('p1'),
      artifacts: hooks.useArtifacts('p1'),
      invalidate: hooks.useInvalidateAfterReconnect(),
    }));
    await until(() => {
      expect(harness.read()?.hosts.data).toHaveLength(1);
      expect(harness.read()?.projects.data).toHaveLength(1);
      expect(harness.read()?.detail.data?.project.id).toBe('p1');
      expect(harness.read()?.artifacts.data?.items).toEqual([]);
    });

    act(() => {
      harness.read()?.invalidate('p1');
    });
    await until(() => expect(hostFetches).toBe(2));
    await until(() => expect(listFetches).toBe(2));
    await until(() => expect(detailFetches).toBe(2));
    await settle();
    expect([hostFetches, listFetches, detailFetches, artifactFetches]).toEqual([2, 2, 2, 1]);
  });
});

describe('host target update mutation', () => {
  it('PATCHes the target and refetches hosts + project detail/list once without artifact refetch', async () => {
    let hostFetches = 0;
    let listFetches = 0;
    let detailFetches = 0;
    let artifactFetches = 0;
    const updatedHost = {
      ...hostFixture,
      kind: 'ssh',
      hostname: 'new.example.test',
      port: 2222,
      username: 'ops',
      authKind: 'agent',
    };
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/hosts') {
        hostFetches += 1;
        return jsonResponse(200, [updatedHost]);
      }
      if (url === '/api/v1/projects') {
        listFetches += 1;
        return jsonResponse(200, [{ ...projectFixture, host: updatedHost }]);
      }
      if (url === '/api/v1/projects/p1') {
        detailFetches += 1;
        return jsonResponse(200, {
          project: { ...projectFixture, host: updatedHost },
          terminals: [terminalFixture],
        });
      }
      if (url === '/api/v1/projects/p1/artifacts') {
        artifactFetches += 1;
        return jsonResponse(200, artifactPage([]));
      }
      if (url === '/api/v1/hosts/h1' && init?.method === 'PATCH') {
        return jsonResponse(200, updatedHost);
      }
      return jsonResponse(404, {});
    });

    const harness = await renderHook(() => ({
      hosts: hooks.useHosts(),
      projects: hooks.useProjects(),
      detail: hooks.useProject('p1'),
      artifacts: hooks.useArtifacts('p1'),
      updateTarget: hooks.useUpdateHostTarget(),
    }));
    await until(() => {
      expect(harness.read()?.hosts.data).toHaveLength(1);
      expect(harness.read()?.projects.data).toHaveLength(1);
      expect(harness.read()?.detail.data?.project.id).toBe('p1');
      expect(harness.read()?.artifacts.data?.items).toEqual([]);
    });
    expect([hostFetches, listFetches, detailFetches, artifactFetches]).toEqual([1, 1, 1, 1]);

    await act(async () => {
      const updated = await harness.read()?.updateTarget.mutateAsync({
        hostId: 'h1',
        patch: {
          hostname: 'new.example.test',
          port: 2222,
          username: 'ops',
          authKind: 'agent',
        },
      });
      expect(updated).toMatchObject({
        hostname: 'new.example.test',
        port: 2222,
        username: 'ops',
        authKind: 'agent',
      });
    });
    await until(() => expect(hostFetches).toBe(2));
    await until(() => expect(listFetches).toBe(2));
    await until(() => expect(detailFetches).toBe(2));
    await settle();
    expect([hostFetches, listFetches, detailFetches, artifactFetches]).toEqual([2, 2, 2, 1]);

    const patch = (fetchMock.mock.calls as unknown as Array<[string, RequestInit | undefined]>).find(
      ([url]) => url === '/api/v1/hosts/h1',
    );
    expect(patch?.[1]?.method).toBe('PATCH');
    expect(patch?.[1]?.credentials).toBe('same-origin');
    expect(JSON.parse(String(patch?.[1]?.body))).toEqual({
      hostname: 'new.example.test',
      port: 2222,
      username: 'ops',
      authKind: 'agent',
    });
  });

  it('does not invalidate hosts or projects when the PATCH fails', async () => {
    let hostFetches = 0;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/hosts') {
        hostFetches += 1;
        return jsonResponse(200, [hostFixture]);
      }
      if (url === '/api/v1/hosts/h1' && init?.method === 'PATCH') {
        return jsonResponse(400, {
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Hostname is invalid.',
            retryable: false,
            requestId: 'req-host-update',
          },
        });
      }
      return jsonResponse(404, {});
    });

    const harness = await renderHook(() => ({
      hosts: hooks.useHosts(),
      updateTarget: hooks.useUpdateHostTarget(),
    }));
    await until(() => expect(harness.read()?.hosts.data).toHaveLength(1));
    expect(hostFetches).toBe(1);

    await act(async () => {
      await expect(
        harness.read()?.updateTarget.mutateAsync({
          hostId: 'h1',
          patch: { hostname: 'bad' },
        }),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: 'Hostname is invalid.' });
    });
    await settle();
    expect(hostFetches).toBe(1);
  });
});

describe('push hooks', () => {
  it('loads the public key and subscriptions and invalidates after create/delete', async () => {
    const record = {
      id: 'sub-1',
      endpoint: 'https://push.example/subscription/one',
      createdAt: '2026-12-19T07:00:00.000Z',
    };
    let listCalls = 0;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (url === '/api/v1/push/public-key') {
        return jsonResponse(200, { publicKey: 'AQID' });
      }
      if (url === '/api/v1/push/subscriptions' && method === 'GET') {
        listCalls += 1;
        return jsonResponse(200, { items: [record] });
      }
      if (url === '/api/v1/push/subscriptions' && method === 'POST') {
        return jsonResponse(201, record);
      }
      if (url === '/api/v1/push/subscriptions/sub-1' && method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      return jsonResponse(404, {});
    });
    const harness = await renderHook(() => ({
      publicKey: hooks.usePushPublicKey(),
      subscriptions: hooks.usePushSubscriptions(),
      create: hooks.useCreatePushSubscription(),
      remove: hooks.useDeletePushSubscription(),
    }));
    await until(() => {
      expect(harness.read()?.publicKey.data).toBe('AQID');
      expect(harness.read()?.subscriptions.data).toEqual([record]);
    });
    expect(listCalls).toBe(1);

    await act(async () => {
      await harness.read()?.create.mutateAsync({
        endpoint: record.endpoint,
        expirationTime: null,
        keys: { p256dh: 'p', auth: 'a' },
      });
    });
    await until(() => expect(listCalls).toBe(2));

    await act(async () => {
      await harness.read()?.remove.mutateAsync(record.id);
    });
    await until(() => expect(listCalls).toBe(3));

    const post = callsTo('/push/subscriptions').find(([, init]) => init?.method === 'POST');
    expect(post).toBeDefined();
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({
      endpoint: record.endpoint,
      expirationTime: null,
      keys: { p256dh: 'p', auth: 'a' },
    });
    const del = callsTo('/push/subscriptions/sub-1').find(([, init]) => init?.method === 'DELETE');
    expect(del).toBeDefined();
  });
});

describe('preferences', () => {
  it('loads preferences and applies a successful patch to the cache', async () => {
    let preferenceFetches = 0;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/preferences' && (init?.method ?? 'GET') === 'GET') {
        preferenceFetches += 1;
        return jsonResponse(200, { sounds: true, pushEnabled: false, version: 3 });
      }
      if (url === '/api/v1/preferences' && init?.method === 'PATCH') {
        expect(JSON.parse(String(init.body))).toEqual({ sounds: false, version: 3 });
        return jsonResponse(200, { sounds: false, pushEnabled: false, version: 4 });
      }
      return jsonResponse(404, {});
    });

    const harness = await renderHook(() => ({
      preferences: hooks.usePreferences(),
      update: hooks.useUpdatePreferences(),
    }));
    await until(() => expect(harness.read()?.preferences.data?.version).toBe(3));
    expect(preferenceFetches).toBe(1);

    await act(async () => {
      await harness.read()?.update.mutateAsync({ sounds: false, version: 3 });
    });

    expect(harness.read()?.update.data?.version).toBe(4);
    // The cache was updated without a refetch.
    expect(harness.read()?.preferences.data?.sounds).toBe(false);
    expect(preferenceFetches).toBe(1);
  });

  it('surfaces VERSION_CONFLICT and refetches the authoritative settings', async () => {
    let preferenceFetches = 0;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/preferences' && (init?.method ?? 'GET') === 'GET') {
        preferenceFetches += 1;
        return jsonResponse(200, { sounds: true, pushEnabled: false, version: 7 });
      }
      if (url === '/api/v1/preferences' && init?.method === 'PATCH') {
        return jsonResponse(409, {
          error: {
            code: 'VERSION_CONFLICT',
            message: 'Settings changed elsewhere.',
            retryable: false,
            requestId: 'req-v',
          },
        });
      }
      return jsonResponse(404, {});
    });

    const harness = await renderHook(() => ({
      preferences: hooks.usePreferences(),
      update: hooks.useUpdatePreferences(),
    }));
    await until(() => expect(preferenceFetches).toBe(1));

    await act(async () => {
      await harness.read()?.update.mutateAsync({ sounds: false, version: 3 }).catch(() => {});
    });

    expect(hooks.isVersionConflict(harness.read()?.update.error)).toBe(true);
    // The stale optimistic state was dropped and the truth refetched.
    await until(() => expect(preferenceFetches).toBe(2));
    expect(harness.read()?.preferences.data?.version).toBe(7);
  });
});

describe('two-device shared state', () => {
  it('a second authenticated client receives live project.updated and terminal.updated SSE events and refetches', async () => {
    const t2 = { ...terminalFixture, id: 't2', name: 'Props' };
    const server = {
      name: 'The Life Archives',
      selectedTerminalId: 't1' as string | null,
      terminalName: 'Main',
      detailFetches: 0,
      activities: [
        {
          id: 'a1', projectId: 'p1', terminalId: 't1', terminalName: 'Main', branch: 'main',
          kind: 'attention', title: 'Attention', observedAt: '2026-12-19T07:00:00.000Z', readAt: null as string | null,
        },
      ],
    };
    const projectState = () => ({
      ...projectFixture,
      name: server.name,
      selectedTerminalId: server.selectedTerminalId,
      terminalCount: 2,
      unreadCount: server.activities.filter((item) => item.readAt === null).length,
    });
    const terminalState = () => ({ ...terminalFixture, name: server.terminalName });
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (url === '/api/v1/projects/p1' && method === 'PATCH') {
        const body = JSON.parse(String(init?.body)) as { name?: string; selectedTerminalId?: string | null };
        if (body.name !== undefined) server.name = body.name;
        if (body.selectedTerminalId !== undefined) server.selectedTerminalId = body.selectedTerminalId;
        return jsonResponse(200, projectState());
      }
      if (url === '/api/v1/projects/p1' && method === 'GET') {
        server.detailFetches += 1;
        return jsonResponse(200, {
          project: projectState(),
          terminals: [terminalState(), t2],
        });
      }
      if (url === '/api/v1/projects/p1/terminals/t1' && method === 'PATCH') {
        const body = JSON.parse(String(init?.body)) as { name?: string };
        if (body.name !== undefined) server.terminalName = body.name;
        return jsonResponse(200, terminalState());
      }
      if (url.startsWith('/api/v1/projects/p1/activity?')) {
        const unreadOnly = url.includes('unread=true');
        return jsonResponse(200, {
          items: server.activities.filter((item) => !unreadOnly || item.readAt === null),
          nextCursor: null,
          unreadCount: server.activities.filter((item) => item.readAt === null).length,
        });
      }
      if (url === '/api/v1/projects/p1/activity/a1' && method === 'PATCH') {
        server.activities = server.activities.map((item) =>
          item.id === 'a1' ? { ...item, readAt: '2026-12-19T08:00:00.000Z' } : item,
        );
        return jsonResponse(200, server.activities[0]);
      }
      return jsonResponse(404, {});
    });

    const listeners = new Map<string, Array<(event: MessageEvent<string>) => void>>();
    class FakeEventSource {
      onmessage: ((event: MessageEvent<string>) => void) | null = null;
      addEventListener(type: string, listener: EventListener): void {
        const list = listeners.get(type) ?? [];
        list.push(listener as (event: MessageEvent<string>) => void);
        listeners.set(type, list);
      }
      close(): void {}
      constructor(_url: string, options?: EventSourceInit) {
        expect(options?.withCredentials).toBe(true);
      }
    }
    vi.stubGlobal('EventSource', FakeEventSource);
    const dispatchSse = (type: string, event: Record<string, unknown>): void => {
      const message = { type, data: JSON.stringify(event) } as MessageEvent<string>;
      act(() => {
        for (const listener of listeners.get(type) ?? []) {
          listener(message);
        }
      });
    };

    // Device B holds only its own query client and listens on the live stream.
    const second = await renderHook(() => {
      hooks.useActivityEvents('p1', true, false);
      return {
        detail: hooks.useProject('p1'),
        activity: hooks.useActivity('p1', true),
        mark: hooks.useMarkActivityRead(),
      };
    });
    await until(() => {
      expect(second.read()?.detail.data?.project.selectedTerminalId).toBe('t1');
      expect(second.read()?.detail.data?.terminals[0]?.name).toBe('Main');
      expect(second.read()?.detail.data?.project.unreadCount).toBe(1);
      expect(second.read()?.activity.data?.pages[0]?.items.map((item) => item.id)).toEqual(['a1']);
    });
    const initialFetches = server.detailFetches;

    // Device A changes the persisted terminal selection via its own REST
    // client; the server broadcasts project.updated to Device B's stream.
    await hooks.patchProject('p1', { selectedTerminalId: 't2' });
    expect(server.detailFetches).toBe(initialFetches);
    dispatchSse('project.updated', {
      id: 'evt-project-updated',
      type: 'project.updated',
      projectId: 'p1',
      occurredAt: '2026-12-19T07:20:00.000Z',
      payload: projectState(),
    });
    await until(() => {
      expect(second.read()?.detail.data?.project.selectedTerminalId).toBe('t2');
    });
    expect(server.detailFetches).toBeGreaterThan(initialFetches);

    // Device A renames a terminal; terminal.updated refetches the project
    // detail cache (including its Terminal[] list).
    const beforeRename = server.detailFetches;
    await hooks.patchTerminal('p1', 't1', { name: 'Renamed remotely' });
    expect(server.detailFetches).toBe(beforeRename);
    dispatchSse('terminal.updated', {
      id: 'evt-terminal-updated',
      type: 'terminal.updated',
      projectId: 'p1',
      occurredAt: '2026-12-19T07:21:00.000Z',
      payload: terminalState(),
    });
    await until(() => {
      expect(second.read()?.detail.data?.terminals[0]?.name).toBe('Renamed remotely');
    });
    expect(server.detailFetches).toBeGreaterThan(beforeRename);

    // Another project's event is ignored by this project-scoped client.
    server.selectedTerminalId = 't1';
    const beforeOtherProject = server.detailFetches;
    dispatchSse('project.updated', {
      id: 'evt-other-project',
      type: 'project.updated',
      projectId: 'p2',
      occurredAt: '2026-12-19T07:22:00.000Z',
      payload: { selectedTerminalId: 't1' },
    });
    await settle();
    expect(server.detailFetches).toBe(beforeOtherProject);
    expect(second.read()?.detail.data?.project.selectedTerminalId).toBe('t2');
    server.selectedTerminalId = 't2';

    // Marking read on Device B is reflected in its shared caches.
    await act(async () => {
      await second.read()?.mark.mutateAsync({ projectId: 'p1', eventId: 'a1' });
    });
    await until(() => {
      expect(second.read()?.activity.data?.pages[0]?.items).toEqual([]);
      expect(second.read()?.activity.data?.pages[0]?.unreadCount).toBe(0);
      expect(second.read()?.detail.data?.project.unreadCount).toBe(0);
    });
  });
});

// --- artifacts ---------------------------------------------------------------

const artifactFixture = {
  id: 'a1',
  projectId: 'p1',
  terminalId: 't1',
  terminalName: 'Main',
  branch: 'main',
  name: 'report.md',
  path: '/home/dev/project/artifacts/report.md',
  sizeBytes: 2048,
  mime: 'text/markdown',
  source: 'registered',
  registeredAt: '2026-12-19T00:00:00.000Z',
  availability: 'available',
};

function artifactPage(items: unknown[], overrides: Record<string, unknown> = {}) {
  return {
    items,
    nextCursor: null,
    totalCount: items.length,
    countsByTerminal: { t1: items.length },
    projectOnlyCount: 0,
    ...overrides,
  };
}

describe('artifact data hooks', () => {
  it('fetches all artifact pages with the fixed filters and preserves response counts', async () => {
    const second = { ...artifactFixture, id: 'a2', name: 'notes.md' };
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/projects/p1/artifacts?terminalId=t1&type=md&q=report') {
        return jsonResponse(200, artifactPage([artifactFixture], {
          nextCursor: 'cursor-2',
          totalCount: 2,
          countsByTerminal: { t1: 2 },
        }));
      }
      if (url === '/api/v1/projects/p1/artifacts?terminalId=t1&type=md&q=report&cursor=cursor-2') {
        return jsonResponse(200, artifactPage([second], {
          totalCount: 2,
          countsByTerminal: { t1: 2 },
        }));
      }
      return jsonResponse(404, {});
    });

    const page = await hooks.fetchArtifacts('p1', { terminalId: 't1', type: 'md', q: 'report' });

    expect(page.items.map((item) => item.id)).toEqual(['a1', 'a2']);
    expect(page.items[0]?.branch).toBe('main');
    expect(page.nextCursor).toBeNull();
    expect(page.totalCount).toBe(2);
    expect(page.countsByTerminal).toEqual({ t1: 2 });
    expect(page.projectOnlyCount).toBe(0);
  });

  it('validates artifact detail and preview hooks against the response contract', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/projects/p1/artifacts') {
        return jsonResponse(200, artifactPage([artifactFixture]));
      }
      if (url === '/api/v1/projects/p1/artifacts/a1') {
        return jsonResponse(200, { ...artifactFixture, availability: 'changed' });
      }
      if (url === '/api/v1/projects/p1/artifacts/a1/preview') {
        return jsonResponse(200, { kind: 'text', text: '# Report', truncated: false });
      }
      return jsonResponse(404, {});
    });

    const harness = await renderHook(() => ({
      list: hooks.useArtifacts('p1'),
      detail: hooks.useArtifact('p1', 'a1'),
      preview: hooks.useArtifactPreview('p1', 'a1'),
    }));
    await until(() => {
      expect(harness.read()?.list.data?.items).toHaveLength(1);
      expect(harness.read()?.detail.data?.availability).toBe('changed');
      expect(harness.read()?.preview.data).toEqual({ kind: 'text', text: '# Report', truncated: false });
    });
  });

  it('maps text, zip entries, safe raster images, unsupported metadata and 422/413 fallbacks', async () => {
    let mode = 'text';
    fetchMock.mockImplementation(async (url: string) => {
      if (mode === 'text' && url === '/api/v1/projects/p1/artifacts/a1/preview') {
        return jsonResponse(200, { kind: 'text', text: 'Inert <script>alert(1)</script>', truncated: true });
      }
      if (mode === 'zip' && url === '/api/v1/projects/p1/artifacts/a1/preview') {
        return jsonResponse(200, {
          kind: 'zip_entries',
          entries: [{ name: 'HANDOFF.md', sizeBytes: 12 }, { name: 'report.json', sizeBytes: 34, compressedBytes: 20 }],
          truncated: false,
        });
      }
      if (mode === 'image' && url === '/api/v1/projects/p1/artifacts/a1/preview') {
        return new Response(new Uint8Array([137, 80, 78, 71]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      if (mode === 'html' && url === '/api/v1/projects/p1/artifacts/a1/preview') {
        return new Response('<html><script>alert(1)</script></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (mode === 'unsupported' && url === '/api/v1/projects/p1/artifacts/a1/preview') {
        return jsonResponse(200, { kind: 'unsupported', mime: 'application/pdf', sizeBytes: 4096 });
      }
      if (mode === '422' && url === '/api/v1/projects/p1/artifacts/a1/preview') {
        return jsonResponse(422, {
          error: {
            code: 'ARTIFACT_PREVIEW_UNSUPPORTED',
            message: 'Preview unavailable for this file type.',
            retryable: false,
            requestId: 'req-p',
          },
        });
      }
      if (mode === '413' && url === '/api/v1/projects/p1/artifacts/a1/preview') {
        return jsonResponse(413, {
          error: {
            code: 'ARTIFACT_TOO_LARGE',
            message: 'File is too large to preview.',
            retryable: false,
            requestId: 'req-l',
          },
        });
      }
      return jsonResponse(404, {});
    });

    await expect(hooks.fetchArtifactPreview('p1', 'a1')).resolves.toEqual({
      kind: 'text',
      text: 'Inert <script>alert(1)</script>',
      truncated: true,
    });

    mode = 'zip';
    await expect(hooks.fetchArtifactPreview('p1', 'a1')).resolves.toEqual({
      kind: 'zip_entries',
      entries: [
        { name: 'HANDOFF.md', sizeBytes: 12 },
        { name: 'report.json', sizeBytes: 34, compressedBytes: 20 },
      ],
      truncated: false,
    });

    mode = 'image';
    const image = await hooks.fetchArtifactPreview('p1', 'a1');
    expect(image.kind).toBe('image');
    if (image.kind === 'image') {
      expect(image.mime).toBe('image/png');
      expect(new Uint8Array(await image.blob.arrayBuffer())).toEqual(new Uint8Array([137, 80, 78, 71]));
    }

    mode = 'html';
    const html = await hooks.fetchArtifactPreview('p1', 'a1');
    expect(html).toMatchObject({ kind: 'unsupported', mime: 'text/html', reason: 'unsupported' });

    mode = 'unsupported';
    await expect(hooks.fetchArtifactPreview('p1', 'a1')).resolves.toEqual({
      kind: 'unsupported',
      mime: 'application/pdf',
      sizeBytes: 4096,
      reason: 'unsupported',
    });

    mode = '422';
    await expect(hooks.fetchArtifactPreview('p1', 'a1')).resolves.toMatchObject({
      kind: 'unsupported',
      reason: 'unsupported',
      message: 'Preview unavailable for this file type.',
    });

    mode = '413';
    await expect(hooks.fetchArtifactPreview('p1', 'a1')).resolves.toMatchObject({
      kind: 'unsupported',
      reason: 'too_large',
      message: 'File is too large to preview.',
    });
  });

  it('downloads a ZIP through the authenticated blob helper and saves a real object URL', async () => {
    const createObjectURL = vi.fn((blob: Blob) => { void blob; return 'blob:zip-download'; });
    const revokeObjectURL = vi.fn();
    const originalCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const originalRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: createObjectURL });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: revokeObjectURL });
    const clicked: HTMLAnchorElement[] = [];
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this);
    });
    try {
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url === '/api/v1/auth/session') {
          return jsonResponse(200, { userId: 'u1', csrfToken: 'csrf-zip' });
        }
        if (url === '/api/v1/projects/p1/artifacts/download-zip' && init?.method === 'POST') {
          return new Response(new Uint8Array([80, 75, 3, 4]), {
            status: 200,
            headers: {
              'content-type': 'application/zip',
              'content-disposition': 'attachment; filename="bundle.zip"',
            },
          });
        }
        return jsonResponse(404, {});
      });
      const { fetchSession } = await import('./client');
      await fetchSession();

      await hooks.downloadArtifactsZip('p1', ['a1', 'a2'], 'project-artifacts.zip');

      const call = callsTo('/projects/p1/artifacts/download-zip')[0];
      expect(call?.[1]?.method).toBe('POST');
      expect((call?.[1]?.headers as Record<string, string>)['x-csrf-token']).toBe('csrf-zip');
      expect(JSON.parse(String(call?.[1]?.body))).toEqual({ artifactIds: ['a1', 'a2'] });
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect((createObjectURL.mock.calls[0]?.[0] as Blob).type).toBe('application/zip');
      expect(clicked[0]?.download).toBe('bundle.zip');
      expect(clicked[0]?.href).toBe('blob:zip-download');
      expect(clicked[0]?.isConnected).toBe(false);
    } finally {
      clickSpy.mockRestore();
      if (originalCreate === undefined) {
        delete (URL as unknown as Record<string, unknown>)['createObjectURL'];
      } else {
        Object.defineProperty(URL, 'createObjectURL', originalCreate);
      }
      if (originalRevoke === undefined) {
        delete (URL as unknown as Record<string, unknown>)['revokeObjectURL'];
      } else {
        Object.defineProperty(URL, 'revokeObjectURL', originalRevoke);
      }
    }
  });

  it('rejects empty selection, 204 empty ZIPs and API failures without saving a file', async () => {
    const createObjectURL = vi.fn(() => 'blob:never');
    const originalCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: createObjectURL });
    try {
      await expect(hooks.downloadArtifactsZip('p1', [])).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      });
      expect(callsTo('/projects/p1/artifacts/download-zip')).toHaveLength(0);

      fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
      await expect(hooks.downloadArtifactsZip('p1', ['a1'])).rejects.toMatchObject({
        code: 'ARTIFACT_ZIP_EMPTY',
      });

      fetchMock.mockResolvedValue(
        jsonResponse(404, {
          error: {
            code: 'ARTIFACT_NOT_FOUND',
            message: 'Artifact not found.',
            retryable: false,
            requestId: 'req-z',
          },
        }),
      );
      await expect(hooks.downloadArtifactsZip('p1', ['a1'])).rejects.toMatchObject({
        code: 'ARTIFACT_NOT_FOUND',
        message: 'Artifact not found.',
      });
      expect(createObjectURL).not.toHaveBeenCalled();
    } finally {
      if (originalCreate === undefined) {
        delete (URL as unknown as Record<string, unknown>)['createObjectURL'];
      } else {
        Object.defineProperty(URL, 'createObjectURL', originalCreate);
      }
    }
  });

  it('invalidates artifact queries on artifact SSE events, artifact activity and resync_required', async () => {
    let artifactFetches = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/projects/p1/artifacts') {
        artifactFetches += 1;
        return jsonResponse(200, artifactPage([artifactFixture]));
      }
      return jsonResponse(404, {});
    });
    const listeners = new Map<string, Array<(event: MessageEvent<string>) => void>>();
    class FakeEventSource {
      onmessage: ((event: MessageEvent<string>) => void) | null = null;
      addEventListener(type: string, listener: EventListener): void {
        const list = listeners.get(type) ?? [];
        list.push(listener as (event: MessageEvent<string>) => void);
        listeners.set(type, list);
      }
      close(): void {}
      constructor(_url: string, options?: EventSourceInit) {
        expect(options?.withCredentials).toBe(true);
      }
    }
    vi.stubGlobal('EventSource', FakeEventSource);
    const harness = await renderHook(() => {
      hooks.useActivityEvents('p1', true);
      return hooks.useArtifacts('p1');
    });
    await until(() => expect(harness.read()?.data?.items).toHaveLength(1));
    expect(artifactFetches).toBe(1);

    const dispatch = (type: string, event: MessageEvent<string>): void => {
      act(() => {
        for (const listener of listeners.get(type) ?? []) {
          listener(event);
        }
      });
    };

    dispatch(
      'artifact.created',
      {
        type: 'artifact.created',
        data: JSON.stringify({
          id: 'evt-art-1',
          type: 'artifact.created',
          projectId: 'p2',
          occurredAt: '2026-12-19T07:00:00.000Z',
          payload: { artifactIds: ['a1'] },
        }),
      } as MessageEvent<string>,
    );
    await settle();
    expect(artifactFetches).toBe(1);

    dispatch(
      'artifact.created',
      {
        type: 'artifact.created',
        data: JSON.stringify({
          id: 'evt-art-2',
          type: 'artifact.created',
          projectId: 'p1',
          occurredAt: '2026-12-19T07:00:01.000Z',
          payload: { artifactIds: ['a1'] },
        }),
      } as MessageEvent<string>,
    );
    await until(() => expect(artifactFetches).toBe(2));

    dispatch(
      'artifact.counts',
      {
        type: 'artifact.counts',
        data: JSON.stringify({
          id: 'evt-art-3',
          type: 'artifact.counts',
          projectId: 'p1',
          occurredAt: '2026-12-19T07:00:02.000Z',
          payload: { count: 1 },
        }),
      } as MessageEvent<string>,
    );
    await until(() => expect(artifactFetches).toBe(3));

    dispatch('resync_required', {
      type: 'resync_required',
      data: 'resync_required',
    } as MessageEvent<string>);
    await until(() => expect(artifactFetches).toBe(4));
  });
});

describe('artifact root data hooks', () => {
  const rootFixture = {
    id: 'r1',
    projectId: 'p1',
    terminalId: null as string | null,
    path: '/srv/artifacts',
    discoveryEnabled: true,
  };

  it('loads roots and invalidates the root query after create, patch and delete', async () => {
    let rootFetches = 0;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (url === '/api/v1/projects/p1/artifact-roots' && method === 'GET') {
        rootFetches += 1;
        return jsonResponse(200, [rootFixture]);
      }
      if (url === '/api/v1/projects/p1/artifact-roots' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse(201, { ...rootFixture, ...body, id: 'r2' });
      }
      if (url === '/api/v1/projects/p1/artifact-roots/r1' && method === 'PATCH') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse(200, { ...rootFixture, ...body });
      }
      if (url === '/api/v1/projects/p1/artifact-roots/r1' && method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      return jsonResponse(404, {});
    });
    const harness = await renderHook(() => ({
      roots: hooks.useArtifactRoots('p1'),
      createRoot: hooks.useCreateArtifactRoot(),
      updateRoot: hooks.useUpdateArtifactRoot(),
      deleteRoot: hooks.useDeleteArtifactRoot(),
    }));
    await until(() => {
      expect(harness.read()?.roots.data).toEqual([rootFixture]);
      expect(rootFetches).toBe(1);
    });

    await act(async () => {
      await harness.read()?.createRoot.mutateAsync({
        projectId: 'p1',
        body: { terminalId: 't1', path: '/srv/terminal', discoveryEnabled: false },
      });
    });
    expect(JSON.parse(String(callsTo('/projects/p1/artifact-roots')[1]?.[1]?.body))).toEqual({
      terminalId: 't1',
      path: '/srv/terminal',
      discoveryEnabled: false,
    });
    await until(() => expect(rootFetches).toBe(2));

    await act(async () => {
      await harness.read()?.updateRoot.mutateAsync({
        projectId: 'p1',
        rootId: 'r1',
        body: { path: '/srv/edited', discoveryEnabled: false },
      });
    });
    const patchCall = fetchMock.mock.calls.find(
      (call: unknown[]) =>
        call[0] === '/api/v1/projects/p1/artifact-roots/r1' &&
        (call[1] as RequestInit | undefined)?.method === 'PATCH',
    ) as [string, RequestInit] | undefined;
    expect(JSON.parse(String(patchCall?.[1]?.body))).toEqual({
      path: '/srv/edited',
      discoveryEnabled: false,
    });
    await until(() => expect(rootFetches).toBe(3));

    await act(async () => {
      await harness.read()?.deleteRoot.mutateAsync({ projectId: 'p1', rootId: 'r1' });
    });
    const deleteCall = fetchMock.mock.calls.find(
      (call: unknown[]) =>
        call[0] === '/api/v1/projects/p1/artifact-roots/r1' &&
        (call[1] as RequestInit | undefined)?.method === 'DELETE',
    ) as [string, RequestInit] | undefined;
    expect(deleteCall).toBeDefined();
    await until(() => expect(rootFetches).toBe(4));
  });

  it('triggers bounded refresh with optional rootIds and invalidates artifact queries', async () => {
    let artifactFetches = 0;
    const operation = { id: 'op-refresh', state: 'succeeded' };
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (url === '/api/v1/projects/p1/artifacts' && method === 'GET') {
        artifactFetches += 1;
        return jsonResponse(200, artifactPage([artifactFixture]));
      }
      if (url === '/api/v1/projects/p1/artifacts/refresh' && method === 'POST') {
        return jsonResponse(202, operation);
      }
      return jsonResponse(404, {});
    });
    const harness = await renderHook(() => ({
      artifacts: hooks.useArtifacts('p1'),
      refresh: hooks.useRefreshArtifacts(),
    }));
    await until(() => {
      expect(harness.read()?.artifacts.data?.items).toHaveLength(1);
      expect(artifactFetches).toBe(1);
    });

    let refreshed: unknown;
    await act(async () => {
      refreshed = await harness.read()?.refresh.mutateAsync({ projectId: 'p1' });
    });
    expect(refreshed).toEqual(operation);
    expect(JSON.parse(String(callsTo('/projects/p1/artifacts/refresh')[0]?.[1]?.body))).toEqual({});
    await until(() => expect(artifactFetches).toBe(2));

    await act(async () => {
      await harness.read()?.refresh.mutateAsync({ projectId: 'p1', rootIds: ['r1'] });
    });
    expect(JSON.parse(String(callsTo('/projects/p1/artifacts/refresh')[1]?.[1]?.body))).toEqual({
      rootIds: ['r1'],
    });
    await until(() => expect(artifactFetches).toBe(3));
  });
});
