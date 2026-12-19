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

// --- fixtures: full valid shapes for the shared Zod schemas -------------

const hostFixture = { id: 'h1', kind: 'local', label: 'Workdeck host', connection: 'connected' };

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
      expect(harness.read()?.all.data?.items).toHaveLength(1);
      expect(harness.read()?.unread.data?.items).toHaveLength(1);
    });
    const otherProject = { id: 'evt-2', type: 'activity.created', projectId: 'p2', occurredAt: '2026-12-19T07:01:00.000Z',
      payload: { ...initialActivity, id: 'a2', projectId: 'p2', title: 'Other project' } };
    act(() => listeners.get('activity.created')?.({ data: JSON.stringify(otherProject), type: 'activity.created' } as MessageEvent<string>));
    await settle();
    expect(harness.read()?.all.data?.items).toHaveLength(1);
    const thisProject = { ...otherProject, id: 'evt-3', projectId: 'p1',
      payload: { ...initialActivity, id: 'a3', title: 'New attention', observedAt: '2026-12-19T07:02:00.000Z' } };
    act(() => listeners.get('activity.created')?.({ data: JSON.stringify(thisProject), type: 'activity.created' } as MessageEvent<string>));
    await settle();
    expect(harness.read()?.all.data?.items.map((item) => item.id)).toEqual(['a3', 'a1']);
    expect(harness.read()?.unread.data?.items.map((item) => item.id)).toEqual(['a3', 'a1']);
    const readActivity = { ...initialActivity, readAt: '2026-12-19T07:03:00.000Z' };
    const otherProjectRead = {
      id: 'evt-other-read', type: 'activity.read', projectId: 'p2', occurredAt: readActivity.readAt,
      payload: { ...readActivity, projectId: 'p2' },
    };
    act(() => listeners.get('activity.read')?.({ data: JSON.stringify(otherProjectRead), type: 'activity.read' } as MessageEvent<string>));
    await settle();
    expect(harness.read()?.all.data?.items.find((item) => item.id === 'a1')?.readAt).toBeNull();
    const readEvent = { id: 'evt-4', type: 'activity.read', projectId: 'p1', occurredAt: readActivity.readAt, payload: readActivity };
    act(() => listeners.get('activity.read')?.({ data: JSON.stringify(readEvent), type: 'activity.read' } as MessageEvent<string>));
    await settle();
    expect(harness.read()?.all.data?.items.find((item) => item.id === 'a1')?.readAt).toBe(readActivity.readAt);
    expect(harness.read()?.all.data?.unreadCount).toBe(1);
    expect(harness.read()?.unread.data?.items.map((item) => item.id)).toEqual(['a3']);
    expect(harness.read()?.unread.data?.unreadCount).toBe(1);
    expect(callsTo('/preferences').length).toBe(0);
    expect(callsTo('/preferences').some(([, init]) => init?.method === 'PATCH')).toBe(false);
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

  it('updates a project and refreshes list + detail caches', async () => {
    let listFetches = 0;
    let renamed = false;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/projects') {
        listFetches += 1;
        return jsonResponse(200, [projectFixture]);
      }
      if (url === '/api/v1/projects/p1' && init?.method === 'GET') {
        const project = renamed ? { ...projectFixture, name: 'Renamed' } : projectFixture;
        return jsonResponse(200, { project, terminals: [] });
      }
      if (url === '/api/v1/projects/p1' && init?.method === 'PATCH') {
        expect(JSON.parse(String(init.body))).toEqual({ name: 'Renamed' });
        renamed = true;
        return jsonResponse(200, { ...projectFixture, name: 'Renamed' });
      }
      return jsonResponse(404, {});
    });

    const harness = await renderHook(() => ({
      list: hooks.useProjects(),
      detail: hooks.useProject('p1'),
      update: hooks.useUpdateProject(),
    }));
    await until(() => expect(harness.read()?.detail.data?.project.name).toBe('The Life Archives'));

    await act(async () => {
      await harness
        .read()
        ?.update.mutateAsync({ projectId: 'p1', body: { name: 'Renamed' } });
    });

    // The detail cache now carries the renamed project...
    await until(() => expect(harness.read()?.detail.data?.project.name).toBe('Renamed'));
    // ...and the list was invalidated and refetched.
    await until(() => expect(listFetches).toBe(2));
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
  it('creates a terminal via the 202 Operation and invalidates its project', async () => {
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
    await until(() => expect(detailFetches).toBe(2));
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

    expect(harness.read()?.restart.data?.state).toBe('succeeded');
    expect(harness.read()?.remove.data?.state).toBe('succeeded');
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
