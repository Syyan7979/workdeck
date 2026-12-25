/**
 * WorkspacePage component tests. The fetch layer, the TerminalPane (xterm)
 * and the query hooks are stubbed with test-local fakes that exist only in
 * this file: the hooks mock records every mutation call and applies
 * terminal patches to a mutable fixture so re-renders reflect reality; the
 * pane stub captures the imperative kbd-bar send path. The UI store and
 * the toast element are real (store-level assertions only).
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Host, Project, Terminal } from '@workdeck/shared';
import { ApiError } from '../../api/client';
import { useUiStore } from '../../store/ui';
import WorkspacePage from './WorkspacePage';
import { runtimeLabel, terminalStatus } from './status';

function WorkspaceLocationProbe() {
  const location = useLocation();
  return <div data-testid="wd-location">{`${location.pathname}${location.search}`}</div>;
}

(globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

// --- test doubles (hoisted: the vi.mock factories below reference them) --

const api = vi.hoisted(() => {
  const calls: Array<{ name: string; vars: unknown }> = [];
  const sent: string[] = [];
  const clipboardWrites: string[] = [];
  const invalidateReconnectCalls: string[] = [];
  const reconnect = {
    calls: [] as string[],
    result: {
      connectionId: 'draft-reconnect',
      kind: 'ssh',
      state: 'ready',
      host: { id: 'h-ssh', kind: 'ssh', label: 'dev@ssh.example.test', connection: 'connected' },
    } as unknown,
  };
  const disconnect = { calls: [] as string[], pending: false };
  const updateHost = {
    calls: [] as Array<{ hostId: string; patch: unknown }>,
    result: {
      id: 'h-ssh',
      kind: 'ssh',
      label: 'dev@ssh.example.test',
      hostname: 'ssh.example.test',
      port: 22,
      username: 'dev',
      authKind: 'config',
      connection: 'disconnected',
    } as unknown,
    error: null as unknown,
  };
  const env = { mobile: false };
  const state: {
    project: unknown;
    terminals: unknown[];
    createResult: unknown;
    directories: unknown;
    createFails: boolean;
    planAction: 'create' | 'reuse';
    planId: number;
    planError: string | null;
    planStaleOnce: boolean;
    runtimeMissingOnce: boolean;
    operationFailure: {code:string;message:string}|null;
    activities: Array<{id:string;projectId:string;terminalId:string|null;terminalName:string|null;branch:string|null;kind:string;title:string;detail?:string;observedAt:string;readAt:string|null}>;
    artifacts: Array<{
      id: string;
      projectId: string;
      terminalId: string|null;
      terminalName: string|null;
      branch?: string|null;
      name: string;
      path: string;
      sizeBytes: number;
      mime?: string;
      source: 'registered'|'discovered';
      registeredAt: string;
      availability: 'available'|'missing'|'changed'|'unreachable'|'denied';
    }>;
    artifactCounts: Record<string, number>;
    artifactTotalOverride: number | null;
    artifactPreview: unknown;
    activityReadError: unknown;
    detailIsError: boolean;
    detailError: unknown;
    paneMounts: number;
  } = { paneMounts: 0, project: null, terminals: [], createResult: null, directories: null, createFails: false, planAction:'create', planId:0, planError:null, planStaleOnce:false, runtimeMissingOnce:false, operationFailure:null, activities: [], artifacts: [], artifactCounts: {}, artifactTotalOverride: null, artifactPreview: null, activityReadError: null, detailIsError: false, detailError: null };

  function record(name: string, vars: unknown): Promise<unknown> {
    calls.push({ name, vars });
    if (name === 'updateTerminal') {
      // Apply the patch to the fixture so the re-render shows it live.
      const { terminalId, body } = vars as { terminalId: string; body: Record<string, unknown> };
      for (const terminal of state.terminals as Array<Record<string, unknown>>) {
        if (terminal['id'] === terminalId) {
          Object.assign(terminal, body);
        }
      }
    }
    if (name === 'updateProject') {
      const { body } = vars as { body: Record<string, unknown> };
      if (state.project !== null) {
        Object.assign(state.project as Record<string, unknown>, body);
      }
    }
    if (name === 'markActivityRead') {
      if (state.activityReadError !== null) {
        const error = state.activityReadError;
        state.activityReadError = null;
        return Promise.reject(error);
      }
      const { eventId } = vars as { eventId: string };
      const activity = state.activities.find((item) => item.id === eventId);
      if (activity === undefined) {
        return Promise.reject(new Error('Activity not found'));
      }
      const updated = {
        ...activity,
        readAt: activity.readAt ?? '2026-12-19T07:30:00Z',
      };
      state.activities = state.activities.map((item) => (item.id === eventId ? updated : item));
      return Promise.resolve(updated);
    }
    return Promise.resolve(undefined);
  }

  const mutation = (name: string) => ({
    mutate: (
      vars: unknown,
      options?: { onSuccess?: () => void; onError?: (error: unknown) => void },
    ) => {
      void record(name, vars)
        .then(() => options?.onSuccess?.())
        .catch((error: unknown) => options?.onError?.(error));
    },
    mutateAsync: (vars: unknown) => record(name, vars),
    isPending: false,
  });

  return { calls, sent, clipboardWrites, invalidateReconnectCalls, reconnect, disconnect, updateHost, env, state, mutation, record };
});

vi.mock('../../api/hooks', async () => {
  const { ApiError, OperationError } = await import('../../api/client');
  return {
  useProject: () => ({
    data: api.state.project === null ? undefined : { project: api.state.project, terminals: api.state.terminals },
    isLoading: api.state.project === null,
    isError: api.state.detailIsError,
    error: api.state.detailError,
  }),
  useUpdateProject: () => api.mutation('updateProject'),
  useCreateTerminal: () => ({
    mutate: (vars: unknown) => {
      void api.record('createTerminal', vars);
    },
    mutateAsync: async (vars: unknown) => {
      await api.record('createTerminal', vars);
      if (api.state.createFails) {
        throw new Error('boom');
      }
      if (api.state.planStaleOnce) {
        api.state.planStaleOnce = false;
        throw new ApiError(409, 'PLAN_STALE', 'Preview expired.');
      }
      if (api.state.runtimeMissingOnce) {
        api.state.runtimeMissingOnce = false;
        throw new ApiError(422, 'RUNTIME_NOT_FOUND', 'Claude Code binary was not found on this host.');
      }
      if (api.state.operationFailure) {
        const failure = api.state.operationFailure;
        api.state.operationFailure = null;
        throw new OperationError({ id:'op-failed', state:'failed', error:{ code:failure.code, message:failure.message, retryable:false, requestId:'req-failed' } });
      }
      return api.state.createResult;
    },
    isPending: false,
  }),
  useUpdateTerminal: () => api.mutation('updateTerminal'),
  useStopTerminal: () => api.mutation('stopTerminal'),
  useRestartTerminal: () => api.mutation('restartTerminal'),
  useDeleteTerminal: () => api.mutation('deleteTerminal'),
  useDisconnectHost: () => ({
    isPending: api.disconnect.pending,
    mutate: (variables: { hostId: string }, options?: { onSuccess?: () => void }) => {
      api.disconnect.calls.push(variables.hostId);
      options?.onSuccess?.();
    },
  }),
  useInvalidateAfterReconnect: () => (projectId: string) => {
    api.invalidateReconnectCalls.push(projectId);
  },
  useActivityEvents: () => undefined,
  usePreferences: () => ({
    data: { sounds: true, pushEnabled: false, version: 1 },
    isPending: false,
    error: null,
    refetch: async () => undefined,
  }),
  useActivity: (_projectId: string, unread: boolean) => ({ data: { items: api.state.activities.filter((item) => !unread || item.readAt === null), unreadCount: api.state.activities.filter((item) => item.readAt === null).length, nextCursor: null }, isPending: false, isError: false }),
  useMarkActivityRead: () => api.mutation('markActivityRead'),
  useMarkAllActivityRead: () => api.mutation('markAllActivityRead'),
  useDirectories: () => ({ data: api.state.directories ?? undefined }),
  useArtifacts: () => ({
    data: {
      items: api.state.artifacts,
      nextCursor: null,
      totalCount: api.state.artifactTotalOverride ?? api.state.artifacts.length,
      countsByTerminal: api.state.artifactCounts,
      projectOnlyCount: api.state.artifacts.filter((artifact) => artifact.terminalId === null).length,
    },
    isPending: false,
    isError: false,
    error: null,
  }),
  useArtifact: (_projectId: string, artifactId: string | null) => ({
    data: artifactId === null ? undefined : api.state.artifacts.find((artifact) => artifact.id === artifactId),
    isPending: false,
    isError: false,
    error: null,
  }),
  useArtifactPreview: (_projectId: string, artifactId: string | null) => ({
    data: artifactId === null ? undefined : (api.state.artifactPreview ?? { kind: 'text', text: '', truncated: false }),
    isPending: false,
    isError: false,
    error: null,
  }),
  useDownloadArtifactsZip: () => api.mutation('downloadArtifactsZip'),
  };
});

vi.mock('../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client')>();
  return {
    ...actual,
    reconnectHost: async (hostId: string) => {
      api.reconnect.calls.push(hostId);
      return api.reconnect.result;
    },
    updateHost: async (hostId: string, patch: Record<string, unknown>) => {
      api.updateHost.calls.push({ hostId, patch });
      if (api.updateHost.error !== null) {
        throw api.updateHost.error;
      }
      return api.updateHost.result;
    },
    fetchBranches: async () => ({ currentBranch: 'feature/current', head: 'abc123', branches: [{ ref: 'refs/heads/feature/current', label: 'feature/current', kind: 'local', commit: 'abc123' },{ref:'refs/remotes/origin/release',label:'origin/release',kind:'remote',commit:'def456'}], worktreeEnabled: true }),
    planWorktree: async (_id: string, body: { branch: string }) => {
      api.state.planId += 1;
      if (api.state.planError) throw new Error(api.state.planError);
      return { planId: `plan-${api.state.planId}`, expiresAt: '2099-01-01T00:00:00Z', action: api.state.planAction, canonicalPath: `/real/canonical/${body.branch}`, branch: body.branch, baseCommit: 'abc123', existingBranch: api.state.planAction === 'reuse' };
    },
  };
});

vi.mock('../../terminal/TerminalPane', async () => {
  const { createElement, useEffect } = await import('react');
  const Stub = (props: {
    projectId: string;
    terminal: { id: string; fontPx: number };
    inputHandle?: { current: { send: (data: string) => void } | null };
    onRestartTerminal?: (() => void) | undefined;
    hostConnected?: boolean | undefined;
  }) => {
    useEffect(() => {
      api.state.paneMounts += 1;
    }, []);
    useEffect(() => {
      if (props.inputHandle !== undefined) {
        props.inputHandle.current = {
          send: (data: string) => {
            api.sent.push(data);
          },
        };
      }
      return () => {
        if (props.inputHandle !== undefined) {
          props.inputHandle.current = null;
        }
      };
    });
    return createElement(
      'div',
      {
        className: 'wd-term-pane',
        'data-wd-status': 'attached',
        'data-wd-terminal-id': props.terminal.id,
      },
      props.onRestartTerminal !== undefined
        ? createElement(
            'button',
            {
              type: 'button',
              'data-testid': 'pane-restart',
              onClick: props.onRestartTerminal,
            },
            'Restart terminal',
          )
        : null,
    );
  };
  return { default: Stub };
});

// --- fixtures ---------------------------------------------------------------

const host: Host = {
  id: 'h1',
  kind: 'local',
  label: 'Local machine',
  hostname: 'devbox01',
  connection: 'connected',
  workdeckAccessEnabled: true,
};

const sshHost: Host = {
  id: 'h-ssh',
  kind: 'ssh',
  label: 'dev@ssh.example.test',
  hostname: 'ssh.example.test',
  port: 22,
  username: 'dev',
  connection: 'disconnected',
  workdeckAccessEnabled: true,
};

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'p1',
    name: 'The Life Archives',
    host,
    rootPath: '/home/dev/project',
    git: { available: true, isRepo: true, currentBranch: 'main', head: 'abc123', worktreeEnabled: true },
    selectedTerminalId: 't1',
    terminalCount: 2,
    unreadCount: 0,
    workingCount: 1,
    attentionCount: 0,
    lastOpenedAt: '2026-12-19T07:00:00Z',
    ...overrides,
  };
}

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

type ArtifactFixture = {
  id: string;
  projectId: string;
  terminalId: string | null;
  terminalName: string | null;
  branch?: string | null;
  name: string;
  path: string;
  sizeBytes: number;
  mime?: string;
  source: 'registered' | 'discovered';
  registeredAt: string;
  availability: 'available' | 'missing' | 'changed' | 'unreachable' | 'denied';
};

function makeArtifact(overrides: Partial<ArtifactFixture> = {}): ArtifactFixture {
  return {
    id: 'a1',
    projectId: 'p1',
    terminalId: 't1',
    terminalName: 'Main',
    branch: 'main',
    name: 'handoff.md',
    path: '/home/dev/project/artifacts/handoff.md',
    sizeBytes: 512,
    mime: 'text/markdown',
    source: 'registered',
    registeredAt: '2026-12-19T06:00:00.000Z',
    availability: 'available',
    ...overrides,
  };
}

const directoryListing = {
  canonicalPath: '/home/dev',
  parentPath: '/home',
  homePath: '/home/dev',
  entries: [
    { name: 'project', path: '/home/dev/project', isDirectory: true, accessible: true },
    { name: 'sealed', path: '/home/dev/sealed', isDirectory: true, accessible: false },
  ],
};

// --- harness ----------------------------------------------------------------

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function renderWorkspace(initialPath = '/projects/p1'): void {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <MemoryRouter initialEntries={[initialPath]}>
        <Routes>
          <Route path="/" element={<div data-testid="wd-home" />} />
          <Route
            path="/projects/:id"
            element={
              <>
                <WorkspacePage />
                <WorkspaceLocationProbe />
              </>
            }
          />
        </Routes>
      </MemoryRouter>,
    );
  });
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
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

function type(input: Element | null | undefined, value: string): void {
  if (input === null || input === undefined) {
    throw new Error('input target not found');
  }
  act(() => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    descriptor?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function text(selector: string): string {
  return container?.querySelector(selector)?.textContent ?? '';
}

function toastText(): string {
  return document.getElementById('toast')?.textContent ?? '';
}

beforeEach(() => {
  api.calls.length = 0;
  api.sent.length = 0;
  api.clipboardWrites.length = 0;
  api.invalidateReconnectCalls.length = 0;
  api.reconnect.calls.length = 0;
  api.reconnect.result = {
    connectionId: 'draft-reconnect',
    kind: 'ssh',
    state: 'ready',
    host: { id: 'h-ssh', kind: 'ssh', label: 'dev@ssh.example.test', connection: 'connected' },
  };
  api.updateHost.calls.length = 0;
  api.updateHost.error = null;
  api.updateHost.result = {
    id: 'h-ssh',
    kind: 'ssh',
    label: 'dev@ssh.example.test',
    hostname: 'ssh.example.test',
    port: 22,
    username: 'dev',
    authKind: 'config',
    connection: 'disconnected',
  };
  api.state.paneMounts = 0;
  api.env.mobile = false;
  api.state.project = makeProject();
  api.state.terminals = [
    makeTerminal(),
    makeTerminal({
      id: 't2',
      name: 'Props',
      runtime: 'opencode',
      activity: 'working',
      branch: 'workdeck/props',
      cwd: '/home/dev/project-worktrees/props',
      unreadCount: 2,
    }),
  ];
  api.state.createResult = makeTerminal({ id: 't-new', name: 'New' });
  api.state.directories = directoryListing;
  api.state.planAction = 'create';
  api.state.planId = 0;
  api.state.planError = null;
  api.state.planStaleOnce = false;
  api.state.runtimeMissingOnce = false;
  api.state.operationFailure = null;
  api.state.activities = [];
  api.state.artifacts = [];
  api.state.artifactCounts = {};
  api.state.artifactTotalOverride = null;
  api.state.artifactPreview = null;
  api.state.activityReadError = null;
  api.state.detailIsError = false;
  api.state.detailError = null;

  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: api.env.mobile && query === '(max-width: 680px)',
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;

  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        api.clipboardWrites.push(text);
      },
      readText: async () => 'pasted-text',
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
  useUiStore.getState().resetWorkspace();
  document.getElementById('toast')?.remove();
  vi.restoreAllMocks();
  delete (window as unknown as Record<string, unknown>)['matchMedia'];
});

// --- pure status mapping -----------------------------------------------------

describe('terminalStatus', () => {
  it('maps real observations to the reference color semantics', () => {
    expect(terminalStatus(makeTerminal({ process: 'error', activity: 'unknown' }))).toEqual({
      color: 'red',
      label: 'Error',
    });
    expect(terminalStatus(makeTerminal({ activity: 'working' }))).toEqual({
      color: 'green',
      label: 'Working',
    });
    expect(terminalStatus(makeTerminal({ activity: 'needs_input' }))).toEqual({
      color: 'yellow',
      label: 'Needs input',
    });
    expect(terminalStatus(makeTerminal({ activity: 'permission_required' }))).toEqual({
      color: 'yellow',
      label: 'Permission required',
    });
    expect(terminalStatus(makeTerminal({ activity: 'turn_complete' }))).toEqual({
      color: 'blue',
      label: 'Turn complete',
    });
    expect(terminalStatus(makeTerminal({ process: 'stopped', activity: 'unknown' }))).toEqual({
      color: 'gray',
      label: 'Stopped',
    });
    expect(terminalStatus(makeTerminal())).toEqual({ color: 'gray', label: 'Running' });
    expect(terminalStatus(makeTerminal({ process: 'starting' }))).toEqual({
      color: 'gray',
      label: 'Starting',
    });
    expect(terminalStatus(makeTerminal({ process: 'unknown', activity: 'unknown' }))).toEqual({
      color: 'gray',
      label: 'Unknown',
    });
  });

  it('labels the reference runtimes', () => {
    expect(runtimeLabel(makeTerminal())).toBe('Shell');
    expect(runtimeLabel(makeTerminal({ runtime: 'opencode' }))).toBe('OpenCode');
  });
});

// --- topbar ------------------------------------------------------------------

describe('workspace topbar', () => {
  it('shows the project name, the real host line and connection dot', () => {
    renderWorkspace();
    expect(text('.project-name')).toBe('The Life Archives');
    const hostLine = container?.querySelector('.topbar .host');
    expect(hostLine?.textContent).toContain('Local · devbox01');
    expect(hostLine?.querySelector('.dot')?.className).toContain('green');
  });

  it('renders artifact and activity triggers enabled and hides zero badges', () => {
    renderWorkspace();
    const artifacts = container?.querySelector<HTMLButtonElement>('.artifact-trigger');
    const activity = container?.querySelector<HTMLButtonElement>('.activity-trigger');
    expect(artifacts?.disabled).toBe(false);
    expect(activity?.disabled).toBe(false);
    expect(artifacts?.getAttribute('aria-label')).toBe('Project artifacts, 0 files');
    expect(artifacts?.getAttribute('title')).toBe('Artifacts · 0');
    expect(artifacts?.getAttribute('aria-expanded')).toBe('false');
    expect(activity?.getAttribute('aria-label')).toContain('Project activity');
    expect(activity?.getAttribute('aria-label')).toContain('0 unread');
    // Zero counts: no badges are rendered at all.
    expect(container?.querySelectorAll('.header-count').length).toBe(0);
  });

  it('opens the project activity drawer, filters unread, and marks events read', () => {
    api.state.activities = [
      { id: 'a1', projectId: 'p1', terminalId: 't2', terminalName: 'Props', branch: 'workdeck/props', kind: 'needs_input', title: 'Needs input', detail: 'Permission requested', observedAt: '2026-12-19T07:10:00Z', readAt: null },
      { id: 'a2', projectId: 'p1', terminalId: 't1', terminalName: 'Main', branch: 'main', kind: 'attention', title: 'Attention', observedAt: '2026-12-19T07:00:00Z', readAt: '2026-12-19T07:01:00Z' },
    ];
    renderWorkspace();
    click(container?.querySelector('.activity-trigger'));
    expect(text('.activity-panel')).toContain('Needs input');
    expect(text('.activity-panel')).toContain('Permission requested');
    click(container?.querySelector('[role="tab"][aria-selected="false"]'));
    expect(text('.activity-panel')).toContain('Needs input');
    expect(text('.activity-panel')).not.toContain('Attention');
    click(container?.querySelector('.activity-event'));
    expect(api.calls.some((call) => call.name === 'markActivityRead')).toBe(true);
    expect(api.calls.some((call) => call.name === 'updateProject')).toBe(true);
    expect((api.calls.find((call) => call.name === 'updateProject')?.vars as {body:{selectedTerminalId:string}}).body.selectedTerminalId).toBe('t2');
  });

  it('does not redirect activity for a deleted terminal and captures mark-all cutoff', () => {
    api.state.activities = [{ id: 'a3', projectId: 'p1', terminalId: 'gone', terminalName: 'Deleted', branch: null, kind: 'error', title: 'Runtime error', observedAt: '2026-12-19T07:10:00Z', readAt: null }];
    renderWorkspace();
    click(container?.querySelector('.activity-trigger'));
    expect(text('.activity-event')).toContain('Unavailable');
    const markAllButton = Array.from(container?.querySelectorAll('button') ?? []).find((button) => button.textContent?.includes('Mark all read'));
    click(markAllButton);
    const cutoff = (api.calls.find((call) => call.name === 'markAllActivityRead')?.vars as {through:string}).through;
    expect(Number.isNaN(Date.parse(cutoff))).toBe(false);
    click(container?.querySelector('.activity-event'));
    expect(api.calls.some((call) => call.name === 'updateProject')).toBe(false);
  });

  it('shows the unread header-count from the real project unreadCount', () => {
    api.state.project = makeProject({ unreadCount: 3 });
    renderWorkspace();
    const activity = container?.querySelector('.activity-trigger');
    expect(activity?.querySelector('.header-count')?.textContent).toBe('3');
    expect(activity?.getAttribute('aria-label')).toContain('3 unread');
  });

  it('toggles the store settings flag from the header settings icon', () => {
    renderWorkspace();
    expect(useUiStore.getState().workspace.settingsOpen).toBe(false);
    click(container?.querySelector('button[aria-label="Settings"]'));
    expect(useUiStore.getState().workspace.settingsOpen).toBe(true);
  });

  it('navigates back to the sessions list', () => {
    renderWorkspace();
    click(container?.querySelector('button[aria-label="All sessions"]'));
    expect(container?.querySelector('[data-testid="wd-home"]')).not.toBeNull();
  });
});

// --- background refresh resilience -------------------------------------------

describe('workspace background refetch resilience', () => {
  it('keeps cached project data rendered when a background refetch errors', () => {
    renderWorkspace();
    expect(text('.project-name')).toBe('The Life Archives');
    expect(container?.querySelector('.sidebar .terminal-card')).not.toBeNull();

    api.state.detailIsError = true;
    api.state.detailError = new ApiError(429, 'RATE_LIMITED', 'Too many requests.');
    // Trigger a parent re-render as an SSE/invalidation update would.
    act(() => {
      useUiStore.getState().setActivityOpen(true);
    });

    expect(text('.project-name')).toBe('The Life Archives');
    expect(container?.textContent).not.toContain('This project could not be loaded.');
    expect(container?.querySelector('.sidebar .terminal-card')).not.toBeNull();
  });

  it('shows the fatal error page only when there is no cached project data', () => {
    api.state.project = null;
    api.state.detailIsError = true;
    api.state.detailError = new ApiError(500, 'INTERNAL_ERROR', 'Server error.');
    renderWorkspace();
    expect(container?.querySelector('.activity-empty')?.textContent).toBe(
      'This project could not be loaded.',
    );
  });

  it('keeps an open modal and its input state mounted across background refetch errors', () => {
    renderWorkspace();
    click(
      [...(container?.querySelectorAll('button') ?? [])].find((button) =>
        button.textContent?.includes('New terminal'),
      ),
    );
    const dialog = container?.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    type(dialog?.querySelector('#wd-new-terminal-name'), 'Keep this draft');

    api.state.detailIsError = true;
    api.state.detailError = new ApiError(429, 'RATE_LIMITED', 'Too many requests.');
    act(() => {
      useUiStore.getState().setActivityOpen(true);
    });

    const stillDialog = container?.querySelector('[role="dialog"]');
    expect(stillDialog).toBe(dialog);
    expect((stillDialog?.querySelector('#wd-new-terminal-name') as HTMLInputElement).value).toBe(
      'Keep this draft',
    );
  });
});

// --- artifact drawer integration ---------------------------------------------

describe('workspace artifacts', () => {
  it('shows real artifact counts and toggles the project-scoped drawer from the header', () => {
    api.state.artifacts = [
      makeArtifact({ id: 'a1', terminalId: 't1', terminalName: 'Main', name: 'handoff.md' }),
      makeArtifact({ id: 'a2', terminalId: 't1', terminalName: 'Main', name: 'review.zip' }),
      makeArtifact({ id: 'a3', terminalId: null, terminalName: null, name: 'project.json' }),
    ];
    api.state.artifactCounts = { t1: 2 };
    renderWorkspace();
    const trigger = container?.querySelector<HTMLButtonElement>('.artifact-trigger');
    expect(trigger?.disabled).toBe(false);
    expect(trigger?.getAttribute('aria-label')).toBe('Project artifacts, 3 files');
    expect(trigger?.getAttribute('title')).toBe('Artifacts · 3');
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
    expect(trigger?.querySelector('.header-count')?.textContent).toBe('3');
    expect(container?.querySelectorAll('.card-artifacts')[0]?.textContent).toContain('2 artifacts');
    expect(container?.querySelectorAll('.card-artifacts')[1]?.textContent).toContain('0 artifacts');

    click(trigger);
    expect(container?.querySelector('.artifact-panel')).not.toBeNull();
    expect(trigger?.getAttribute('aria-expanded')).toBe('true');
    expect(useUiStore.getState().workspace.artifactView.scope).toBe('all');
    expect(useUiStore.getState().workspace.artifactsOpen).toBe(true);

    click(trigger);
    expect(container?.querySelector('.artifact-panel')).toBeNull();
    expect(useUiStore.getState().workspace.artifactsOpen).toBe(false);
  });

  it('keeps the project header badge hidden at zero artifacts', () => {
    renderWorkspace();
    const trigger = container?.querySelector<HTMLButtonElement>('.artifact-trigger');
    expect(trigger?.querySelector('.header-count')).toBeNull();
    expect(trigger?.getAttribute('aria-label')).toBe('Project artifacts, 0 files');
  });

  it('closes activity when artifacts open and closes artifacts when activity opens', () => {
    renderWorkspace();
    click(container?.querySelector('.activity-trigger'));
    expect(container?.querySelector('.activity-panel')).not.toBeNull();
    click(container?.querySelector('.artifact-trigger'));
    expect(container?.querySelector('.artifact-panel')).not.toBeNull();
    expect(container?.querySelector('.activity-panel')).toBeNull();
    click(container?.querySelector('.activity-trigger'));
    expect(container?.querySelector('.activity-panel')).not.toBeNull();
    expect(container?.querySelector('.artifact-panel')).toBeNull();
  });

  it('opens a terminal-scoped artifact drawer from an artifact activity without focusing the shell', () => {
    api.state.activities = [
      {
        id: 'a-artifact', projectId: 'p1', terminalId: 't2', terminalName: 'Props', branch: 'workdeck/props',
        kind: 'artifacts_available', title: 'Artifacts available', detail: '2 files registered.',
        observedAt: '2026-12-19T07:10:00Z', readAt: null,
      },
      {
        id: 'a-project', projectId: 'p1', terminalId: null, terminalName: null, branch: null,
        kind: 'artifacts_available', title: 'Artifacts available', detail: 'Project file registered.',
        observedAt: '2026-12-19T07:11:00Z', readAt: null,
      },
    ];
    renderWorkspace();
    click(container?.querySelector('.activity-trigger'));
    click(container?.querySelector('.activity-event'));
    expect(api.calls).toContainEqual({ name: 'markActivityRead', vars: { projectId: 'p1', eventId: 'a-artifact' } });
    expect(useUiStore.getState().workspace.artifactsOpen).toBe(true);
    expect(useUiStore.getState().workspace.artifactView.scope).toBe('t2');
    expect(useUiStore.getState().workspace.activityOpen).toBe(false);
    expect(api.calls.some((call) => call.name === 'updateProject')).toBe(false);
    expect(api.calls.some((call) => call.name === 'restartTerminal')).toBe(false);
    expect(useUiStore.getState().workspace.mobileTerminalFocus).toBe(false);

    click(container?.querySelector('.activity-trigger'));
    const projectArtifactEvent = [...container!.querySelectorAll('.activity-event')]
      .find((event) => event.textContent?.includes('Project file registered.'));
    click(projectArtifactEvent);
    expect(useUiStore.getState().workspace.artifactView.scope).toBe('all');
    expect(api.calls.some((call) => call.name === 'updateProject')).toBe(false);
  });

  it('dismisses the artifact drawer on top Back before leaving the workspace', () => {
    renderWorkspace();
    click(container?.querySelector('.artifact-trigger'));
    expect(container?.querySelector('.artifact-panel')).not.toBeNull();
    click(container?.querySelector('button[aria-label="All sessions"]'));
    expect(container?.querySelector('.artifact-panel')).toBeNull();
    expect(container?.querySelector('[data-testid="wd-home"]')).toBeNull();
    click(container?.querySelector('button[aria-label="All sessions"]'));
    expect(container?.querySelector('[data-testid="wd-home"]')).not.toBeNull();
  });

  it('dismisses the artifact drawer when a terminal is selected', () => {
    renderWorkspace();
    click(container?.querySelector('.artifact-trigger'));
    expect(container?.querySelector('.artifact-panel')).not.toBeNull();
    click(container?.querySelectorAll('.terminal-card')[1]);
    expect(container?.querySelector('.artifact-panel')).toBeNull();
    expect(useUiStore.getState().workspace.artifactsOpen).toBe(false);
    expect(api.calls).toContainEqual({
      name: 'updateProject',
      vars: { projectId: 'p1', body: { selectedTerminalId: 't2' } },
    });
  });

  it('shows the production empty artifact state with no rows', () => {
    renderWorkspace();
    click(container?.querySelector('.artifact-trigger'));
    expect(text('.artifact-panel .activity-empty')).toBe('No artifacts yet.');
    expect(container?.querySelectorAll('.artifact-row').length).toBe(0);
    const zip = [...container!.querySelectorAll('.artifact-foot button')]
      .find((button) => button.textContent?.includes('Download ZIP')) as HTMLButtonElement;
    expect(zip.disabled).toBe(true);
  });

  it('opens the source terminal from a preview without restarting it and closes the drawer', () => {
    api.state.artifacts = [
      makeArtifact({ id: 'a1', terminalId: 't2', terminalName: 'Props', name: 'handoff.md' }),
    ];
    api.state.artifactCounts = { t2: 1 };
    api.state.artifactPreview = { kind: 'text', text: 'handoff', truncated: false };
    renderWorkspace();
    click(container?.querySelector('.artifact-trigger'));
    click(container?.querySelector('.artifact-file'));
    const openTerminal = [...container!.querySelectorAll('.artifact-preview-foot button')]
      .find((button) => button.textContent?.includes('Open terminal'));
    click(openTerminal);
    expect(container?.querySelector('.artifact-panel')).toBeNull();
    expect(useUiStore.getState().workspace.artifactsOpen).toBe(false);
    expect(api.calls).toContainEqual({
      name: 'updateProject',
      vars: { projectId: 'p1', body: { selectedTerminalId: 't2' } },
    });
    expect(api.calls.some((call) => call.name === 'restartTerminal')).toBe(false);
    expect(api.calls.some((call) => call.name === 'stopTerminal')).toBe(false);
  });
});

// --- sidebar cards -----------------------------------------------------------

describe('sidebar terminal cards', () => {
  it('renders real cards with status colors, unread badges and selection', () => {
    renderWorkspace();
    expect(text('.sidebar-heading')).toContain('TERMINALS');
    expect(text('.sidebar-heading')).toContain('2');
    const cards = container?.querySelectorAll('.terminal-card') ?? [];
    expect(cards.length).toBe(2);
    expect(cards[0]?.className).toContain('selected');
    // t2: activity working → green dot, unread badge of 2, branch label.
    expect(cards[1]?.querySelector('.row .dot')?.className).toContain('green');
    expect(cards[1]?.querySelector('.badge')?.textContent).toBe('2');
    expect(cards[1]?.textContent).toContain('workdeck/props');
    expect(cards[1]?.textContent).toContain('OpenCode');
    expect(cards[1]?.textContent).toContain('Working');
    // t1: no unread badge, shell runtime, branch shown, gray Running dot.
    expect(cards[0]?.querySelector('.badge')).toBeNull();
    expect(cards[0]?.textContent).toContain('Shell');
    expect(cards[0]?.querySelector('.row .dot')?.className).toContain('gray');
    expect(cards[0]?.textContent).toContain('Running');
    expect(text('.sidebar-summary')).toContain('2 terminals');
    expect(text('.sidebar-summary')).toContain('1 working');
  });

  it('shows the short cwd when a terminal has no branch', () => {
    renderWorkspace();
    const cards = container?.querySelectorAll('.terminal-card') ?? [];
    expect(cards[0]?.textContent).toContain('main');
  });

  it('renders the card artifact control clickable even at zero', () => {
    renderWorkspace();
    const control = container?.querySelector<HTMLButtonElement>('.card-artifacts');
    expect(control?.disabled).toBe(false);
    expect(control?.getAttribute('aria-label')).toBe('Artifacts for Main');
    expect(control?.textContent).toContain('0 artifacts');
  });

  it('opens the terminal-scoped artifact drawer from a card without selecting or restarting it', () => {
    api.state.artifacts = [
      makeArtifact({ id: 'a1', terminalId: 't1', terminalName: 'Main', name: 'report.md' }),
      makeArtifact({ id: 'a2', terminalId: 't2', terminalName: 'Props', name: 'bundle.zip' }),
    ];
    api.state.artifactCounts = { t1: 1, t2: 1 };
    renderWorkspace();
    click(container?.querySelectorAll('.card-artifacts')[1]);
    expect(useUiStore.getState().workspace.artifactsOpen).toBe(true);
    expect(useUiStore.getState().workspace.artifactView.scope).toBe('t2');
    expect(useUiStore.getState().workspace.mobileTerminalFocus).toBe(false);
    expect(container?.querySelector('.artifact-panel')).not.toBeNull();
    expect(api.calls.some((call) => call.name === 'updateProject')).toBe(false);
    expect(api.calls.some((call) => call.name === 'restartTerminal')).toBe(false);
    expect(api.calls.some((call) => call.name === 'stopTerminal')).toBe(false);
  });

  it('selects a card server-side and enters mobile terminal focus', () => {
    renderWorkspace();
    expect(useUiStore.getState().workspace.mobileTerminalFocus).toBe(false);
    click(container?.querySelectorAll('.terminal-card')[1]);
    expect(api.calls).toContainEqual({
      name: 'updateProject',
      vars: { projectId: 'p1', body: { selectedTerminalId: 't2' } },
    });
    expect(useUiStore.getState().workspace.mobileTerminalFocus).toBe(true);
  });
});

// --- terminal menu + lifecycle flows -----------------------------------------

describe('terminal menu lifecycle', () => {
  function openCardMenu(index = 0): void {
    click(container?.querySelectorAll('.terminal-card .dots')[index]);
  }

  it('stops through the reference confirm copy', async () => {
    renderWorkspace();
    openCardMenu(1);
    click([...(container?.querySelectorAll('.menu button') ?? [])].find((b) => b.textContent?.includes('Stop terminal')) ?? null);
    const dialog = container?.querySelector('[role="dialog"]');
    expect(dialog?.getAttribute('aria-label')).toBe('Stop Props?');
    expect(dialog?.textContent).toContain(
      'This stops the terminal process. Its configuration and worktree are preserved.',
    );
    click([...(dialog?.querySelectorAll('button') ?? [])].find((b) => b.textContent === 'Confirm') ?? null);
    await settle();
    expect(api.calls).toContainEqual({
      name: 'stopTerminal',
      vars: { projectId: 'p1', terminalId: 't2' },
    });
  });

  it('offers restart for a stopped terminal and restarts after confirm', async () => {
    api.state.terminals = [makeTerminal({ process: 'stopped', activity: 'unknown' })];
    renderWorkspace();
    openCardMenu(0);
    const menuButtons = [...(container?.querySelectorAll('.menu button') ?? [])];
    expect(menuButtons.some((b) => b.textContent?.includes('Stop terminal'))).toBe(false);
    click(menuButtons.find((b) => b.textContent?.includes('Restart terminal')) ?? null);
    const dialog = container?.querySelector('[role="dialog"]');
    expect(dialog?.getAttribute('aria-label')).toBe('Restart Main?');
    click([...(dialog?.querySelectorAll('button') ?? [])].find((b) => b.textContent === 'Confirm') ?? null);
    await settle();
    expect(api.calls).toContainEqual({
      name: 'restartTerminal',
      vars: { projectId: 'p1', terminalId: 't1' },
    });
  });

  it('opens the existing restart confirmation from the terminal pane action', async () => {
    api.state.terminals = [makeTerminal({ process: 'stopped', activity: 'unknown' })];
    renderWorkspace();
    click(container?.querySelector('[data-testid="pane-restart"]') ?? null);
    const dialog = container?.querySelector('[role="dialog"]');
    expect(dialog?.getAttribute('aria-label')).toBe('Restart Main?');
    expect(api.calls.some((call) => call.name === 'restartTerminal')).toBe(false);
    click([...(dialog?.querySelectorAll('button') ?? [])].find((b) => b.textContent === 'Confirm') ?? null);
    await settle();
    expect(api.calls).toContainEqual({
      name: 'restartTerminal',
      vars: { projectId: 'p1', terminalId: 't1' },
    });
  });

  it('deletes through the reference confirm copy', async () => {
    renderWorkspace();
    openCardMenu(0);
    click([...(container?.querySelectorAll('.menu button') ?? [])].find((b) => b.textContent?.includes('Delete terminal')) ?? null);
    const dialog = container?.querySelector('[role="dialog"]');
    expect(dialog?.getAttribute('aria-label')).toBe('Delete Main?');
    expect(dialog?.textContent).toContain(
      'Remove this terminal configuration. The Git branch and directory are not deleted.',
    );
    click([...(dialog?.querySelectorAll('button') ?? [])].find((b) => b.textContent === 'Confirm') ?? null);
    await settle();
    expect(api.calls).toContainEqual({
      name: 'deleteTerminal',
      vars: { projectId: 'p1', terminalId: 't1' },
    });
  });

  it('renames via the modal and toasts', async () => {
    renderWorkspace();
    openCardMenu(0);
    click([...(container?.querySelectorAll('.menu button') ?? [])].find((b) => b.textContent?.includes('Rename terminal')) ?? null);
    const dialog = container?.querySelector('[role="dialog"]');
    expect(dialog?.getAttribute('aria-label')).toBe('Rename terminal');
    const input = dialog?.querySelector('#wd-rename-name');
    type(input, 'Renamed main');
    click([...(dialog?.querySelectorAll('button') ?? [])].find((b) => b.textContent === 'Save') ?? null);
    await settle();
    expect(api.calls).toContainEqual({
      name: 'updateTerminal',
      vars: { projectId: 'p1', terminalId: 't1', body: { name: 'Renamed main' } },
    });
    expect(toastText()).toBe('Renamed');
  });

  it('copies the real cwd to the clipboard and toasts', async () => {
    renderWorkspace();
    openCardMenu(1);
    click([...(container?.querySelectorAll('.menu button') ?? [])].find((b) => b.textContent?.includes('Copy directory')) ?? null);
    await settle();
    expect(api.clipboardWrites).toEqual(['/home/dev/project-worktrees/props']);
    expect(toastText()).toBe('Directory copied');
  });
});

// --- pane header, footer, font menu ------------------------------------------

describe('terminal pane chrome', () => {
  it('shows the selected terminal name, short cwd and the footer copy', () => {
    renderWorkspace();
    expect(text('.terminal-header strong')).toBe('Main');
    expect(text('.terminal-header .path')).toBe('~/project');
    expect(text('.terminal-footer .branch')).toContain('main');
    expect(text('.terminal-footer')).toContain('UTF-8');
    expect(text('.terminal-footer')).toContain('xterm');
    expect(text('.terminal-footer')).toContain('14px');
  });

  it('footer shows "No Git branch" for a branchless terminal', () => {
    api.state.terminals = [makeTerminal({ branch: null })];
    renderWorkspace();
    expect(text('.terminal-footer .branch')).toContain('No Git branch');
  });

  it('applies a live font change through useUpdateTerminal', () => {
    renderWorkspace();
    click(container?.querySelector('button[aria-label="Adjust terminal font size"]'));
    const menu = container?.querySelector('.wd-font-menu .menu');
    const buttons = [...(menu?.querySelectorAll('button') ?? [])];
    expect(buttons.map((b) => b.textContent)).toEqual([
      '10px',
      '12px',
      '14px',
      '16px',
      '18px',
      '20px',
      '22px',
    ]);
    // Current size highlighted per the reference.
    const current = menu?.querySelector('.current-font');
    expect(current?.textContent).toContain('14px');
    expect(current?.querySelector('.ico')).not.toBeNull();
    click(buttons.find((b) => b.textContent === '16px') ?? null);
    expect(api.calls).toContainEqual({
      name: 'updateTerminal',
      vars: { projectId: 'p1', terminalId: 't1', body: { fontPx: 16 } },
    });
    // The fixture patch flows back through the mock → live footer.
    expect(text('.terminal-footer')).toContain('16px');
    expect(container?.querySelector('.wd-font-menu .menu')).toBeNull();
  });

  it('hides the pane and shows the empty state for a project without terminals', () => {
    api.state.project = makeProject({ selectedTerminalId: null, terminalCount: 0 });
    api.state.terminals = [];
    renderWorkspace();
    expect(container?.querySelector('.terminal-pane')).toBeNull();
    expect(text('.empty-workspace h2')).toBe('No terminals yet');
    expect(text('.empty-workspace p')).toBe('Create a terminal to start working on this project.');
    expect(text('.empty-workspace .source-root')).toBe('~/project');
    expect(text('.empty-workspace .status')).toContain('Git repository detected');
    expect(container?.querySelector('.empty-workspace .status')?.className).toContain('green');
    expect(container?.querySelector('.terminal-list .empty-list')?.textContent).toBe('No terminals yet');
  });

  it('shows the honest non-repo git status from the real observation', () => {
    api.state.project = makeProject({
      selectedTerminalId: null,
      terminalCount: 0,
      git: { available: true, isRepo: false, currentBranch: null, head: null, worktreeEnabled: false },
    });
    api.state.terminals = [];
    renderWorkspace();
    expect(text('.empty-workspace .status')).toContain('Not a Git repository');
    expect(container?.querySelector('.empty-workspace .status')?.className).toContain('gray');
  });
});

// --- new terminal modal ------------------------------------------------------

describe('new terminal modal', () => {
  function openModal(): void {
    click(container?.querySelector('.sidebar .new-terminal'));
  }

  it('opens via the store flag and renders the project summary', () => {
    renderWorkspace();
    openModal();
    expect(useUiStore.getState().workspace.newTerminalOpen).toBe(true);
    const dialog = container?.querySelector('[role="dialog"]');
    expect(dialog?.getAttribute('aria-label')).toBe('New terminal');
    expect(dialog?.textContent).toContain('The Life Archives');
    expect(dialog?.textContent).toContain('Local machine · ~/project');
  });

  it('offers exactly three directory modes and enables worktrees when Git allows them', () => {
    renderWorkspace();
    openModal();
    const dialog = container?.querySelector('[role="dialog"]');
    const options = [...(dialog?.querySelectorAll('.option') ?? [])];
    expect(options.map((o) => o.querySelector('strong')?.textContent)).toEqual([
      'Session directory',
      'Automatic worktree',
      'Custom directory',
    ]);
    // Session directory is chosen by default.
    expect(options[0]?.className).toContain('chosen');
    expect(options[1]?.className).not.toContain('unavailable');
    expect((options[1] as HTMLButtonElement)?.disabled).toBe(false);
  });

  it('explains the no-repo reason when the session directory is not a Git repository', () => {
    api.state.project = makeProject({
      git: { available: true, isRepo: false, currentBranch: null, head: null, worktreeEnabled: false },
    });
    renderWorkspace();
    openModal();
    const unavailable = container?.querySelector('[role="dialog"] .option.unavailable');
    expect(unavailable?.textContent).toContain(
      'Unavailable: the session directory is not a Git repository.',
    );
  });

  it('offers launch runtimes and exposes custom command only when selected', () => {
    renderWorkspace();
    openModal();
    const grid = [...(container?.querySelectorAll('[role="dialog"] .runtime-grid button') ?? [])];
    expect(grid.map((b) => b.textContent)).toEqual([
      'Default shell',
      'Claude Code',
      'OpenCode',
      'Custom command',
    ]);
    expect(grid[0]?.className).toContain('chosen');
    for (const button of grid.slice(1)) expect((button as HTMLButtonElement).disabled).toBe(false);
    expect(container?.querySelector('[role="dialog"] #wd-custom-command')).toBeNull();
    click(grid[3] ?? null);
    expect(container?.querySelector('[role="dialog"] #wd-custom-command')).not.toBeNull();
  });

  it('tracks generated worktree branches, preserves overrides until reset, and searches local and remote refs', async () => {
    api.state.project = makeProject({ git: { available:true, isRepo:true, currentBranch:'feature/current', head:'abc123', worktreeEnabled:true } });
    renderWorkspace();
    openModal();
    await settle();
    click([...container!.querySelectorAll('.option')].find(option => option.textContent?.includes('Automatic worktree')));
    await settle();
    const branch = container?.querySelector<HTMLInputElement>('#wd-worktree-branch');
    expect(branch?.value).toBe('workdeck/terminal');
    type(container?.querySelector('#wd-new-terminal-name'), 'My Terminal');
    expect(branch?.value).toBe('workdeck/my-terminal');
    type(branch, 'feature/manual');
    type(container?.querySelector('#wd-new-terminal-name'), 'Renamed');
    expect(branch?.value).toBe('feature/manual');
    click([...container!.querySelectorAll('button')].find((button) => button.textContent?.includes('Reset generated branch')) ?? null);
    expect(branch?.value).toBe('workdeck/renamed');
    expect(container?.querySelector<HTMLSelectElement>('#wd-worktree-base')?.value).toBe('refs/heads/feature/current');
    type(container?.querySelector('#wd-worktree-search'), 'release');
    await settle();
    expect([...container!.querySelectorAll('#wd-worktree-base option')].map(option => option.textContent)).toContain('origin/release');
  });

  it('previews canonical create/reuse paths, requires explicit confirmation, and replans stale plans', async () => {
    api.state.project = makeProject({ git: { available:true, isRepo:true, currentBranch:'feature/current', head:'abc123', worktreeEnabled:true } });
    renderWorkspace();
    openModal();
    click([...container!.querySelectorAll('.option')].find(option => option.textContent?.includes('Automatic worktree')));
    type(container?.querySelector('#wd-new-terminal-name'), 'Props');
    click([...container!.querySelectorAll('button')].find(button => button.textContent === 'Preview worktree') ?? null);
    await settle();
    expect(container?.textContent).toContain('Will create workdeck/props at /real/canonical/workdeck/props');
    // First create attempt only produces a preview; no terminal request is made.
    click([...container!.querySelectorAll('button')].find(button => button.textContent === 'Create terminal') ?? null);
    await settle();
    expect(api.calls.filter(call => call.name === 'createTerminal')).toHaveLength(0);
    click([...container!.querySelectorAll('button')].find(button => button.textContent === 'Confirm this plan') ?? null);
    click([...container!.querySelectorAll('button')].find(button => button.textContent === 'Create terminal') ?? null);
    await settle();
    expect(api.calls.find(call => call.name === 'createTerminal')?.vars).toMatchObject({
      body: { directory: { mode:'auto', branch:'workdeck/props', baseRef:'refs/heads/feature/current', planId:'plan-1' } },
    });

  });

  it('shows a real reuse plan path and stale plans require a refreshed preview', async () => {
    api.state.planAction = 'reuse';
    api.state.project = makeProject({ git: { available:true, isRepo:true, currentBranch:'feature/current', head:'abc123', worktreeEnabled:true } });
    renderWorkspace(); openModal();
    click([...container!.querySelectorAll('.option')].find(option => option.textContent?.includes('Automatic worktree')));
    type(container?.querySelector('#wd-new-terminal-name'), 'Reuse');
    click([...container!.querySelectorAll('button')].find(button => button.textContent === 'Preview worktree') ?? null);
    await settle();
    expect(container?.textContent).toContain('Will reuse workdeck/reuse at /real/canonical/workdeck/reuse');
    click([...container!.querySelectorAll('button')].find(button => button.textContent === 'Confirm this plan') ?? null);
    api.state.planStaleOnce = true;
    click([...container!.querySelectorAll('button')].find(button => button.textContent === 'Create terminal') ?? null);
    await settle();
    expect(container?.textContent).toContain('plan changed or is stale');
    click([...container!.querySelectorAll('button')].find(button => button.textContent === 'Preview worktree') ?? null);
    await settle();
    expect(container?.querySelector('button')?.textContent).not.toContain('Confirm this plan');
    expect([...container!.querySelectorAll('button')].some(button => button.textContent === 'Confirm this plan')).toBe(true);
  });

  it('surfaces the server RUNTIME_NOT_FOUND response without substituting another runtime', async () => {
    api.state.runtimeMissingOnce = true;
    renderWorkspace(); openModal();
    type(container?.querySelector('#wd-new-terminal-name'), 'Claude task');
    click([...container!.querySelectorAll('.runtime-grid button')].find(button => button.textContent === 'Claude Code'));
    click([...container!.querySelectorAll('button')].find(button => button.textContent === 'Create terminal') ?? null);
    await settle();
    expect(container?.textContent).toContain('Claude Code binary was not found on this host.');
    expect(api.calls.find(call => call.name === 'createTerminal')?.vars).toMatchObject({
      body: { launch: { runtime:'claude' } },
    });
  });

  it('shows the safe RUNTIME_NOT_FOUND message from a failed Operation response', async () => {
    api.state.operationFailure = {
      code: 'RUNTIME_NOT_FOUND',
      message: 'The requested runtime binary was not found on the target host.',
    };
    renderWorkspace(); openModal();
    type(container?.querySelector('#wd-new-terminal-name'), 'OpenCode task');
    click([...container!.querySelectorAll('.runtime-grid button')].find(button => button.textContent === 'OpenCode'));
    click([...container!.querySelectorAll('button')].find(button => button.textContent === 'Create terminal') ?? null);
    await settle();
    expect(container?.textContent).toContain('The requested runtime binary was not found on the target host.');
    expect(container?.textContent).not.toContain('Terminal could not be created. Try again.');
  });

  it('validates a required name and an absolute custom path', () => {
    renderWorkspace();
    openModal();
    const dialog = container?.querySelector('[role="dialog"]');
    click([...(dialog?.querySelectorAll('button') ?? [])].find((b) => b.textContent === 'Create terminal') ?? null);
    expect(dialog?.querySelector('.error')?.textContent).toBe('Enter a terminal name.');
    expect(api.calls.filter((c) => c.name === 'createTerminal').length).toBe(0);

    type(dialog?.querySelector('#wd-new-terminal-name'), 'Props');
    click([...(dialog?.querySelectorAll('.option') ?? [])].find((o) => o.querySelector('strong')?.textContent === 'Custom directory') ?? null);
    click([...(dialog?.querySelectorAll('button') ?? [])].find((b) => b.textContent === 'Create terminal') ?? null);
    expect(dialog?.querySelector('.error')?.textContent).toBe('Enter an absolute directory path.');
    expect(api.calls.filter((c) => c.name === 'createTerminal').length).toBe(0);
  });

  it('creates a root+shell terminal, selects it and toasts', async () => {
    renderWorkspace();
    openModal();
    const dialog = container?.querySelector('[role="dialog"]');
    type(dialog?.querySelector('#wd-new-terminal-name'), 'Props');
    click([...(dialog?.querySelectorAll('button') ?? [])].find((b) => b.textContent === 'Create terminal') ?? null);
    await settle();
    expect(api.calls.filter((c) => c.name === 'createTerminal').length).toBe(1);
    expect(api.calls.find((c) => c.name === 'createTerminal')?.vars).toEqual({
      projectId: 'p1',
      body: { name: 'Props', directory: { mode: 'root' }, launch: { runtime: 'shell' } },
    });
    expect(api.calls).toContainEqual({
      name: 'updateProject',
      vars: { projectId: 'p1', body: { selectedTerminalId: 't-new' } },
    });
    expect(toastText()).toBe('Terminal created');
    expect(useUiStore.getState().workspace.newTerminalOpen).toBe(false);
    expect(useUiStore.getState().workspace.mobileTerminalFocus).toBe(true);
    expect(container?.querySelector('[role="dialog"]')).toBeNull();
  });

  it('creates a custom-directory terminal with the entered path', async () => {
    renderWorkspace();
    openModal();
    const dialog = container?.querySelector('[role="dialog"]');
    type(dialog?.querySelector('#wd-new-terminal-name'), 'Custom');
    click([...(dialog?.querySelectorAll('.option') ?? [])].find((o) => o.querySelector('strong')?.textContent === 'Custom directory') ?? null);
    type(dialog?.querySelector('#wd-new-terminal-directory'), '/tmp/opencode/sandbox');
    click([...(dialog?.querySelectorAll('button') ?? [])].find((b) => b.textContent === 'Create terminal') ?? null);
    await settle();
    expect(api.calls.find((c) => c.name === 'createTerminal')?.vars).toEqual({
      projectId: 'p1',
      body: {
        name: 'Custom',
        directory: { mode: 'custom', path: '/tmp/opencode/sandbox' },
        launch: { runtime: 'shell' },
      },
    });
  });

  it('browses the real directory listing and selects the canonical path', () => {
    renderWorkspace();
    openModal();
    const dialog = container?.querySelector('[role="dialog"]');
    click([...(dialog?.querySelectorAll('.option') ?? [])].find((o) => o.querySelector('strong')?.textContent === 'Custom directory') ?? null);
    click([...(dialog?.querySelectorAll('button') ?? [])].find((b) => b.textContent === 'Browse') ?? null);
    expect(dialog?.querySelector('.directory-browser')).not.toBeNull();
    const rows = [...(dialog?.querySelectorAll('.folder-row') ?? [])];
    expect(rows.map((r) => r.textContent)).toContain('project');
    // Inaccessible entries render disabled, never silently hidden.
    expect((rows.find((r) => r.textContent?.includes('sealed')) as HTMLButtonElement).disabled).toBe(true);
    click(rows.find((r) => r.textContent?.includes('project')) ?? null);
    click([...(dialog?.querySelectorAll('button') ?? [])].find((b) => b.textContent === 'Select directory') ?? null);
    expect((dialog?.querySelector('#wd-new-terminal-directory') as HTMLInputElement).value).toBe(
      '/home/dev',
    );
    expect(dialog?.querySelector('.directory-browser')).toBeNull();
  });

  it('keeps the modal open with the safe server error on a failed create', async () => {
    api.state.createFails = true;
    renderWorkspace();
    openModal();
    const dialog = container?.querySelector('[role="dialog"]');
    type(dialog?.querySelector('#wd-new-terminal-name'), 'Broken');
    click([...(dialog?.querySelectorAll('button') ?? [])].find((b) => b.textContent === 'Create terminal') ?? null);
    await settle();
    expect(dialog?.querySelector('.error')?.textContent).toContain('Terminal could not be created');
    expect(useUiStore.getState().workspace.newTerminalOpen).toBe(true);
  });
});

// --- mobile flow -------------------------------------------------------------

describe('SSH host reconnect', () => {
  function hostReconnectButton(): HTMLButtonElement | null {
    return container?.querySelector<HTMLButtonElement>('.topbar button[aria-label="Reconnect SSH host"]') ?? null;
  }
  function hostAccessButton(label: string): HTMLButtonElement | null {
    return container?.querySelector<HTMLButtonElement>(`.topbar button[aria-label="${label}"]`) ?? null;
  }

  it('shows a topbar reconnect action only for disconnected SSH hosts and opens the dialog', () => {
    api.state.project = makeProject({ host: sshHost });
    renderWorkspace();
    expect(text('.topbar .host')).toContain('SSH · ssh.example.test');
    const button = hostReconnectButton();
    expect(button).not.toBeNull();
    expect(button?.getAttribute('title')).toBe('Reconnect SSH host');
    click(button);
    const dialog = container?.querySelector('[role="dialog"]');
    expect(dialog?.getAttribute('aria-label')).toBe('Reconnect SSH host');
    expect(dialog?.textContent).toContain('dev@ssh.example.test');
  });

  it('hides the topbar reconnect action for non-SSH hosts', () => {
    api.state.project = makeProject({
      host: { ...host, connection: 'disconnected' },
    });
    renderWorkspace();
    expect(hostReconnectButton()).toBeNull();
  });

  it('offers Disconnect for connected enabled SSH hosts and explains tmux survival', () => {
    api.state.project = makeProject({
      host: { ...sshHost, connection: 'connected' },
    });
    renderWorkspace();
    expect(hostReconnectButton()).toBeNull();
    click(hostAccessButton('Disconnect SSH host'));
    expect(container?.textContent).toContain('All active Workdeck terminal attachments will close');
    expect(container?.textContent).toContain('Remote tmux sessions keep running');
    click([...((container?.querySelector('[role="dialog"]'))?.querySelectorAll('button') ?? [])].find((button) => button.textContent === 'Disconnect') ?? null);
    expect(api.disconnect.calls).toEqual(['h-ssh']);
  });

  it('offers Connect when Workdeck access is disabled and prevents terminal creation', async () => {
    api.state.project = makeProject({ host: { ...sshHost, connection: 'connected', workdeckAccessEnabled: false } });
    renderWorkspace();
    click(hostAccessButton('Connect SSH host'));
    expect(container?.querySelector('[role="dialog"]')?.getAttribute('aria-label')).toBe('Reconnect SSH host');
    click(container?.querySelector('[role="dialog"] button[aria-label="Close"]') ?? null);
    useUiStore.getState().setNewTerminalOpen(true);
    await settle();
    const dialog = container?.querySelector('[role="dialog"]');
    type(dialog?.querySelector('#wd-new-terminal-name'), 'Blocked');
    click([...((dialog)?.querySelectorAll('button') ?? [])].find((button) => button.textContent === 'Create terminal') ?? null);
    await settle();
    expect(api.calls.some((call) => call.name === 'createTerminal')).toBe(false);
    expect(api.calls.some((call) => call.name === 'updateProject')).toBe(false);
  });

  it('offers Reconnect SSH host from the terminal action menu for SSH hosts only', async () => {
    api.state.project = makeProject({ host: sshHost });
    renderWorkspace();
    click(container?.querySelectorAll('.terminal-card .dots')[0] ?? null);
    const menu = container?.querySelector('.menu');
    const reconnectItem = [...(menu?.querySelectorAll('button') ?? [])].find((button) =>
      button.textContent?.includes('Reconnect SSH host'),
    );
    expect(reconnectItem).toBeDefined();
    click(reconnectItem);
    await settle();
    expect(container?.querySelector('.menu')).toBeNull();
    expect(container?.querySelector('[role="dialog"]')?.getAttribute('aria-label')).toBe(
      'Reconnect SSH host',
    );
  });

  it('does not offer the SSH reconnect menu item for local hosts', () => {
    renderWorkspace();
    click(container?.querySelectorAll('.terminal-card .dots')[0] ?? null);
    const menuButtons = [...(container?.querySelectorAll('.menu button') ?? [])];
    expect(menuButtons.some((button) => button.textContent?.includes('Reconnect SSH host'))).toBe(
      false,
    );
  });

  it('remounts the terminal pane, keeps the selected terminal and toasts after reconnect success', async () => {
    api.state.project = makeProject({ host: sshHost });
    renderWorkspace();
    expect(api.state.paneMounts).toBe(1);
    expect(text('.terminal-header strong')).toBe('Main');

    click(hostReconnectButton());
    const dialog = container?.querySelector('[role="dialog"]');
    click(
      [...(dialog?.querySelectorAll('button') ?? [])].find(
        (button) => button.textContent?.trim() === 'Reconnect',
      ) ?? null,
    );
    await settle();

    expect(api.reconnect.calls).toEqual(['h-ssh']);
    expect(api.invalidateReconnectCalls).toContain('p1');
    expect(toastText()).toBe('SSH host reconnected');
    expect(container?.querySelector('[role="dialog"]')).toBeNull();
    expect(api.state.paneMounts).toBe(2);
    expect(text('.terminal-header strong')).toBe('Main');
    expect(
      container
        ?.querySelector('.wd-term-pane')
        ?.getAttribute('data-wd-terminal-id'),
    ).toBe('t1');
  });

  it('passes the current SSH target and authKind to the dialog and edit+reconnect remounts', async () => {
    const sshHostWithAuth = {
      ...sshHost,
      authKind: 'key',
    } as unknown as Host;
    api.state.project = makeProject({ host: sshHostWithAuth });
    api.updateHost.result = {
      id: 'h-ssh',
      kind: 'ssh',
      label: 'ops@new.example.test',
      hostname: 'new.example.test',
      port: 2222,
      username: 'ops',
      authKind: 'agent',
      connection: 'disconnected',
    };
    renderWorkspace();

    click(hostReconnectButton());
    const dialog = container?.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain('dev@ssh.example.test:22');
    expect(dialog?.textContent).toContain('Authentication: Key');

    click(
      [...(dialog?.querySelectorAll('button') ?? [])].find(
        (button) => button.textContent?.trim() === 'Edit SSH target',
      ) ?? null,
    );
    type(dialog?.querySelector('#wd-reconnect-hostname'), 'new.example.test');
    type(dialog?.querySelector('#wd-reconnect-port'), '2222');
    type(dialog?.querySelector('#wd-reconnect-username'), 'ops');
    const authSelect = dialog?.querySelector<HTMLSelectElement>('#wd-reconnect-auth');
    act(() => {
      if (authSelect !== null && authSelect !== undefined) {
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
        setter?.call(authSelect, 'agent');
        authSelect.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
    click(
      [...(dialog?.querySelectorAll('button') ?? [])].find(
        (button) => button.textContent?.trim() === 'Save and reconnect',
      ) ?? null,
    );
    await settle();
    await settle();

    expect(api.updateHost.calls).toEqual([
      {
        hostId: 'h-ssh',
        patch: {
          hostname: 'new.example.test',
          port: 2222,
          username: 'ops',
          authKind: 'agent',
        },
      },
    ]);
    expect(api.reconnect.calls).toEqual(['h-ssh']);
    expect(api.invalidateReconnectCalls).toContain('p1');
    expect(api.state.paneMounts).toBe(2);
    expect(toastText()).toBe('SSH host reconnected');
    expect(container?.querySelector('[role="dialog"]')).toBeNull();
  });

  it('omits authKind gracefully when the project host does not include it', () => {
    api.state.project = makeProject({ host: sshHost });
    renderWorkspace();
    click(hostReconnectButton());
    const dialog = container?.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain('dev@ssh.example.test:22');
    expect(dialog?.textContent).not.toContain('Authentication:');
  });

  it('keeps SSH reconnect in the host header rather than the terminal pane', async () => {
    api.state.project = makeProject({ host: sshHost });
    renderWorkspace();
    expect(container?.querySelector('[data-testid="pane-restart"]')).not.toBeNull();
    expect(hostReconnectButton()).not.toBeNull();
    click(hostReconnectButton());
    await settle();
    expect(container?.querySelector('[role="dialog"]')?.getAttribute('aria-label')).toBe(
      'Reconnect SSH host',
    );
  });
});

describe('mobile flow', () => {
  it('focuses the selected terminal, lists via back, then returns to sessions', () => {
    api.env.mobile = true;
    renderWorkspace();
    // On the mobile list the workspace is NOT in terminal focus yet.
    expect(container?.querySelector('.workspace')?.className).not.toContain('mobile-terminal');
    click(container?.querySelectorAll('.terminal-card')[0]);
    expect(useUiStore.getState().workspace.mobileTerminalFocus).toBe(true);
    expect(container?.querySelector('.workspace')?.className).toContain('mobile-terminal');
    // Back in focus: to the project terminal list.
    expect(container?.querySelector('button[aria-label="Project terminals"]')).not.toBeNull();
    click(container?.querySelector('button[aria-label="Project terminals"]'));
    expect(useUiStore.getState().workspace.mobileTerminalFocus).toBe(false);
    expect(container?.querySelector('.workspace')?.className).not.toContain('mobile-terminal');
    // Back on the list: to all sessions.
    click(container?.querySelector('button[aria-label="All sessions"]'));
    expect(container?.querySelector('[data-testid="wd-home"]')).not.toBeNull();
  });

  it('closes an open artifact drawer before navigating on the mobile back control', () => {
    api.env.mobile = true;
    renderWorkspace();
    click(container?.querySelectorAll('.terminal-card')[0]);
    expect(useUiStore.getState().workspace.mobileTerminalFocus).toBe(true);
    click(container?.querySelector('.artifact-trigger'));
    expect(container?.querySelector('.artifact-panel')).not.toBeNull();
    click(container?.querySelector('button[aria-label="Project terminals"]'));
    expect(container?.querySelector('.artifact-panel')).toBeNull();
    expect(container?.querySelector('.workspace')?.className).toContain('mobile-terminal');
    expect(container?.querySelector('[data-testid="wd-home"]')).toBeNull();
    click(container?.querySelector('button[aria-label="Project terminals"]'));
    expect(useUiStore.getState().workspace.mobileTerminalFocus).toBe(false);
    click(container?.querySelector('button[aria-label="All sessions"]'));
    expect(container?.querySelector('[data-testid="wd-home"]')).not.toBeNull();
  });

  it('keeps the desktop back button labeled "All sessions"', () => {
    renderWorkspace();
    click(container?.querySelectorAll('.terminal-card')[0]);
    expect(useUiStore.getState().workspace.mobileTerminalFocus).toBe(true);
    expect(container?.querySelector('button[aria-label="Project terminals"]')).toBeNull();
    click(container?.querySelector('button[aria-label="All sessions"]'));
    expect(container?.querySelector('[data-testid="wd-home"]')).not.toBeNull();
  });

  it('wires the kbd-bar through the pane send path with real byte sequences', () => {
    api.env.mobile = true;
    renderWorkspace();
    click(container?.querySelectorAll('.terminal-card')[0]);
    const keys = [...(container?.querySelectorAll('.kbd-bar button') ?? [])];
    expect(keys.map((k) => k.textContent)).toEqual(['Esc', 'Tab', 'Ctrl', 'Alt', '↑', '↓', '←', '→', 'Paste']);
    click(keys.find((k) => k.textContent === 'Esc'));
    click(keys.find((k) => k.textContent === 'Tab'));
    click(keys.find((k) => k.textContent === '↑'));
    expect(api.sent).toEqual(['\x1b', '\t', '\x1b[A']);
    // Ctrl arms the next helper key: arrows send the modified sequence.
    click(keys.find((k) => k.textContent === 'Ctrl'));
    expect(toastText()).toBe('Ctrl set for next key');
    click(keys.find((k) => k.textContent === '→'));
    expect(api.sent.at(-1)).toBe('\x1b[1;5C');
    // The modifier was consumed and cleared.
    click(keys.find((k) => k.textContent === '↓'));
    expect(api.sent.at(-1)).toBe('\x1b[B');
  });

  it('sends the clipboard text through Paste', async () => {
    api.env.mobile = true;
    renderWorkspace();
    click(container?.querySelectorAll('.terminal-card')[0]);
    click([...(container?.querySelectorAll('.kbd-bar button') ?? [])].find((k) => k.textContent === 'Paste'));
    await settle();
    expect(api.sent).toEqual(['pasted-text']);
  });
});

// --- push/activity deep links ------------------------------------------------

describe('workspace deep links', () => {
  function makeActivity(
    overrides: Partial<{
      id: string;
      projectId: string;
      terminalId: string | null;
      terminalName: string | null;
      branch: string | null;
      kind: string;
      title: string;
      detail?: string;
      observedAt: string;
      readAt: string | null;
    }> = {},
  ) {
    return {
      id: 'a1',
      projectId: 'p1',
      terminalId: 't2',
      terminalName: 'Props',
      branch: 'workdeck/props',
      kind: 'needs_input',
      title: 'Needs input',
      observedAt: '2026-12-19T07:10:00Z',
      readAt: null,
      ...overrides,
    };
  }

  it('focuses an ordinary event terminal, marks it read even if already read, and cleans the URL', async () => {
    api.state.activities = [
      makeActivity({ id: 'a-read', readAt: '2026-12-19T07:11:00Z' }),
    ];
    api.state.project = makeProject({ selectedTerminalId: 't1' });
    renderWorkspace('/projects/p1?terminal=t2&event=a-read');
    await settle();
    await settle();

    expect(api.calls).toContainEqual({
      name: 'markActivityRead',
      vars: { projectId: 'p1', eventId: 'a-read' },
    });
    expect(api.calls).toContainEqual({
      name: 'updateProject',
      vars: { projectId: 'p1', body: { selectedTerminalId: 't2' } },
    });
    expect(useUiStore.getState().workspace.mobileTerminalFocus).toBe(true);
    expect(container?.querySelector('[data-testid="wd-location"]')?.textContent).toBe('/projects/p1');
    expect(text('.terminal-header strong')).toBe('Props');
    const readCalls = api.calls.filter((call) => call.name === 'markActivityRead');
    expect(readCalls).toHaveLength(1);
    // URL cleanup / rerenders never replay the event.
    await settle();
    expect(api.calls.filter((call) => call.name === 'markActivityRead')).toHaveLength(1);
  });

  it('opens an artifact notification scoped to its terminal without focusing a shell', async () => {
    api.state.activities = [
      makeActivity({
        id: 'a-artifact',
        kind: 'artifacts_available',
        title: 'Artifacts available',
        terminalId: 't2',
        readAt: null,
      }),
    ];
    renderWorkspace('/projects/p1?artifact=t2&event=a-artifact');
    await settle();
    await settle();

    expect(api.calls).toContainEqual({
      name: 'markActivityRead',
      vars: { projectId: 'p1', eventId: 'a-artifact' },
    });
    expect(useUiStore.getState().workspace.artifactsOpen).toBe(true);
    expect(useUiStore.getState().workspace.artifactView.scope).toBe('t2');
    expect(useUiStore.getState().workspace.activityOpen).toBe(false);
    expect(useUiStore.getState().workspace.mobileTerminalFocus).toBe(false);
    expect(api.calls.some((call) => call.name === 'updateProject')).toBe(false);
    expect(container?.querySelector('.artifact-panel')).not.toBeNull();
    expect(container?.querySelector('[data-testid="wd-location"]')?.textContent).toBe('/projects/p1');
  });

  it('opens a project-level artifact notification with scope all', async () => {
    api.state.activities = [
      makeActivity({
        id: 'a-artifact-project',
        kind: 'artifacts_available',
        title: 'Artifacts available',
        terminalId: null,
        terminalName: null,
        branch: null,
        readAt: null,
      }),
    ];
    renderWorkspace('/projects/p1?artifact=all&event=a-artifact-project');
    await settle();
    await settle();

    expect(useUiStore.getState().workspace.artifactsOpen).toBe(true);
    expect(useUiStore.getState().workspace.artifactView.scope).toBe('all');
    expect(useUiStore.getState().workspace.mobileTerminalFocus).toBe(false);
    expect(api.calls.some((call) => call.name === 'updateProject')).toBe(false);
    expect(container?.querySelector('[data-testid="wd-location"]')?.textContent).toBe('/projects/p1');
  });

  it('marks a deleted-terminal event unavailable without redirecting or focusing another terminal', async () => {
    api.state.activities = [
      makeActivity({ id: 'a-gone', terminalId: 'gone', terminalName: 'Deleted' }),
    ];
    renderWorkspace('/projects/p1?terminal=gone&event=a-gone');
    await settle();
    await settle();

    expect(api.calls).toContainEqual({
      name: 'markActivityRead',
      vars: { projectId: 'p1', eventId: 'a-gone' },
    });
    expect(toastText()).toBe('This terminal is no longer available.');
    expect(api.calls.some((call) => call.name === 'updateProject')).toBe(false);
    expect(useUiStore.getState().workspace.mobileTerminalFocus).toBe(false);
    expect(container?.querySelector('[data-testid="wd-home"]')).toBeNull();
    expect(container?.querySelector('[data-testid="wd-location"]')?.textContent).toBe('/projects/p1');
    // Selection stayed on the server's current terminal.
    expect(text('.terminal-header strong')).toBe('Main');
  });

  it('marks a project-level non-artifact event unavailable honestly', async () => {
    api.state.activities = [
      makeActivity({
        id: 'a-null',
        kind: 'attention',
        terminalId: null,
        terminalName: null,
        branch: null,
      }),
    ];
    renderWorkspace('/projects/p1?event=a-null');
    await settle();
    await settle();

    expect(toastText()).toBe('This activity is not associated with a terminal.');
    expect(api.calls.some((call) => call.name === 'updateProject')).toBe(false);
    expect(container?.querySelector('[data-testid="wd-location"]')?.textContent).toBe('/projects/p1');
  });

  it('opens artifact scope from an artifact query without an event only for all or an existing terminal', async () => {
    renderWorkspace('/projects/p1?artifact=t2');
    await settle();
    await settle();
    expect(useUiStore.getState().workspace.artifactsOpen).toBe(true);
    expect(useUiStore.getState().workspace.artifactView.scope).toBe('t2');
    expect(useUiStore.getState().workspace.mobileTerminalFocus).toBe(false);
    expect(api.calls.some((call) => call.name === 'markActivityRead')).toBe(false);
    expect(api.calls.some((call) => call.name === 'updateProject')).toBe(false);
    expect(container?.querySelector('[data-testid="wd-location"]')?.textContent).toBe('/projects/p1');
  });

  it('opens the project-level artifact scope from artifact=all without an event', async () => {
    renderWorkspace('/projects/p1?artifact=all');
    await settle();
    await settle();

    expect(useUiStore.getState().workspace.artifactsOpen).toBe(true);
    expect(useUiStore.getState().workspace.artifactView.scope).toBe('all');
    expect(useUiStore.getState().workspace.mobileTerminalFocus).toBe(false);
    expect(api.calls.some((call) => call.name === 'markActivityRead')).toBe(false);
    expect(api.calls.some((call) => call.name === 'updateProject')).toBe(false);
    expect(container?.querySelector('[data-testid="wd-location"]')?.textContent).toBe('/projects/p1');
  });

  it('rejects an unknown artifact terminal scope without silently redirecting', async () => {
    renderWorkspace('/projects/p1?artifact=gone');
    await settle();
    await settle();

    expect(useUiStore.getState().workspace.artifactsOpen).toBe(false);
    expect(toastText()).toBe('This artifact scope is no longer available.');
    expect(container?.querySelector('[data-testid="wd-home"]')).toBeNull();
    expect(container?.querySelector('[data-testid="wd-location"]')?.textContent).toBe('/projects/p1');
  });

  it('reports invalid/forbidden event errors honestly and cleans the URL', async () => {
    api.state.activityReadError = new ApiError(404, 'ACTIVITY_NOT_FOUND', 'Activity not found.');
    renderWorkspace('/projects/p1?terminal=t2&event=missing');
    await settle();
    await settle();

    expect(toastText()).toBe('Notification could not be opened: Activity not found.');
    expect(api.calls.some((call) => call.name === 'updateProject')).toBe(false);
    expect(useUiStore.getState().workspace.mobileTerminalFocus).toBe(false);
    expect(container?.querySelector('[data-testid="wd-location"]')?.textContent).toBe('/projects/p1');
    expect(text('.terminal-header strong')).toBe('Main');
  });

  it('never follows an event DTO that belongs to another project', async () => {
    api.state.activities = [
      makeActivity({ id: 'a-other-project', projectId: 'p2', terminalId: 't2' }),
    ];
    renderWorkspace('/projects/p1?terminal=t2&event=a-other-project');
    await settle();
    await settle();

    expect(toastText()).toBe('This notification belongs to another project.');
    expect(api.calls.some((call) => call.name === 'updateProject')).toBe(false);
    expect(container?.querySelector('[data-testid="wd-home"]')).toBeNull();
    expect(container?.querySelector('[data-testid="wd-location"]')?.textContent).toBe('/projects/p1');
  });

  it('opens a deep-linked artifact drawer full-screen state on mobile without shell focus', async () => {
    api.env.mobile = true;
    api.state.activities = [
      makeActivity({
        id: 'a-mobile-artifact',
        kind: 'artifacts_available',
        terminalId: 't2',
        readAt: null,
      }),
    ];
    renderWorkspace('/projects/p1?artifact=t2&event=a-mobile-artifact');
    await settle();
    await settle();

    expect(useUiStore.getState().workspace.artifactsOpen).toBe(true);
    expect(useUiStore.getState().workspace.artifactView.scope).toBe('t2');
    expect(useUiStore.getState().workspace.mobileTerminalFocus).toBe(false);
    expect(container?.querySelector('.workspace')?.className).not.toContain('mobile-terminal');
    expect(container?.querySelector('.artifact-panel')).not.toBeNull();
  });
});
