/**
 * Landing page component tests: real Project cards, client-side search over
 * name/path/host, the first-use and no-match empty states, the session
 * options menu, the rename modal and the delete flow including the
 * 409 TERMINAL_ACTIVE → confirmedStop=true retry. The hook stubs in the
 * vi.mock factory below are test infrastructure and exist only in this
 * file; the UI store, Menu/ModalShell/ConfirmDialog and the toast element
 * are the real production modules.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Project } from '@workdeck/shared';
import { useUiStore } from '../../store/ui';
import LandingPage from './LandingPage';

(globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

// --- stubbed hook state (hoisted for the vi.mock factory) ----------------

const state = vi.hoisted(() => ({
  projects: [] as Project[],
  failDeleteWithActive: false,
  openCalls: [] as string[],
  updateCalls: [] as Array<{ projectId: string; body: { name: string } }>,
  deletePlainCalls: [] as string[],
  deleteConfirmedCalls: [] as string[],
}));

vi.mock('../../api/hooks', async () => {
  const { ApiError: MockApiError } = await import('../../api/client');
  return {
    useProjects: () => ({ data: state.projects, isPending: false, error: null }),
    useOpenProject: () => ({
      isPending: false,
      mutate: (projectId: string, opts: { onSuccess?: () => void }) => {
        state.openCalls.push(projectId);
        opts.onSuccess?.();
      },
    }),
    useUpdateProject: () => ({
      isPending: false,
      mutate: (
        vars: { projectId: string; body: { name: string } },
        opts: { onSuccess?: () => void },
      ) => {
        state.updateCalls.push(vars);
        opts.onSuccess?.();
      },
    }),
    useDeleteProject: (confirmedStop: boolean) => ({
      isPending: false,
      mutate: (
        projectId: string,
        opts: { onSuccess?: () => void; onError?: (error: unknown) => void },
      ) => {
        if (confirmedStop) {
          state.deleteConfirmedCalls.push(projectId);
          opts.onSuccess?.();
          return;
        }
        state.deletePlainCalls.push(projectId);
        if (state.failDeleteWithActive) {
          opts.onError?.(
            new MockApiError(
              409,
              'TERMINAL_ACTIVE',
              'Project has a terminal with a live session; pass confirmedStop=true to stop and delete it.',
            ),
          );
        } else {
          opts.onSuccess?.();
        }
      },
    }),
    // The wizard mounts from the empty-state CTA; its data hooks stay
    // quiet here (its own tests cover the wizard in depth).
    useHosts: () => ({ data: [], isPending: false, error: null }),
    useDirectories: () => ({ data: undefined, isPending: false, error: null }),
    useProbeDirectory: () => ({ data: undefined, isPending: false, error: null }),
    useDraftDirectories: () => ({ data: undefined, isPending: false, error: null }),
    useDraftProbe: () => ({ data: undefined, isPending: false, error: null }),
    useCreateProject: () => ({ isPending: false, mutate: () => {} }),
  };
});

// --- fixtures -------------------------------------------------------------

const localHost = {
  id: 'h1',
  kind: 'local',
  label: 'Local machine',
  hostname: 'devbox',
  connection: 'connected',
  workdeckAccessEnabled: true,
} as const;

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'p1',
    name: 'The Life Archives',
    host: localHost,
    rootPath: '/home/dev/the-life-archives',
    git: { available: true, isRepo: true, currentBranch: 'main', head: 'abc', worktreeEnabled: true },
    selectedTerminalId: null,
    terminalCount: 2,
    unreadCount: 1,
    workingCount: 1,
    attentionCount: 0,
    lastOpenedAt: null,
    ...overrides,
  };
}

// --- harness --------------------------------------------------------------

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function renderLanding(): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<LandingPage />} />
          <Route path="/projects/:id" element={<div data-testid="wd-workspace-marker" />} />
        </Routes>
      </MemoryRouter>,
    );
  });
}

async function setInputValue(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function click(element: Element): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

/** The primary button in a dialog foot, or in home-actions. */
function primaryButton(scope: ParentNode): HTMLButtonElement | null {
  const buttons = scope.querySelectorAll<HTMLButtonElement>('button.primary');
  return buttons.length > 0 ? (buttons[buttons.length - 1] ?? null) : null;
}

beforeEach(() => {
  state.projects = [];
  state.failDeleteWithActive = false;
  state.openCalls = [];
  state.updateCalls = [];
  state.deletePlainCalls = [];
  state.deleteConfirmedCalls = [];
  useUiStore.getState().resetWizard();
  useUiStore.getState().setLandingQuery('');
  useUiStore.getState().setSettingsOpen(false);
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
});

// --- tests ----------------------------------------------------------------

it('renders real project cards from the projects query', () => {
  state.projects = [makeProject()];
  renderLanding();

  expect(container?.querySelector('.session-card h2')?.textContent).toBe('The Life Archives');
  expect(container?.querySelector('.session-location .row span')?.textContent).toBe(
    'Local · Local machine',
  );
  expect(container?.querySelector('.session-card .path')?.textContent).toBe('~/the-life-archives');
  const metrics = container?.querySelector('.metrics')?.textContent ?? '';
  expect(metrics).toContain('2 terminals');
  expect(metrics).toContain('1 working');
  expect(metrics).toContain('1 unread');
  expect(container?.querySelector('.session-recent')?.textContent).toBe('New session');
  // Production ships no demo label.
  expect(container?.querySelector('.demo-label')).toBeNull();
});

it('pluralizes one terminal and hides zero-count statuses', () => {
  state.projects = [makeProject({ terminalCount: 1, workingCount: 0, unreadCount: 0 })];
  renderLanding();

  const metrics = container?.querySelector('.metrics')?.textContent ?? '';
  expect(metrics).toContain('1 terminal');
  expect(metrics).not.toContain('working');
  expect(metrics).not.toContain('unread');
});

it('filters cards client-side by name, path and host, and shows the no-match line', async () => {
  state.projects = [
    makeProject({ id: 'p1', name: 'Alpha', rootPath: '/home/dev/alpha' }),
    makeProject({ id: 'p2', name: 'Brandboom', rootPath: '/srv/brandboom' }),
  ];
  renderLanding();

  const search = container?.querySelector<HTMLInputElement>('.search input');
  if (search === null || search === undefined) {
    throw new Error('search input missing');
  }

  await setInputValue(search, 'brandboom');
  expect(container?.querySelectorAll('.session-card')).toHaveLength(1);
  expect(container?.querySelector('.session-card h2')?.textContent).toBe('Brandboom');

  await setInputValue(search, '/srv');
  expect(container?.querySelectorAll('.session-card')).toHaveLength(1);
  expect(container?.querySelector('.session-card h2')?.textContent).toBe('Brandboom');

  await setInputValue(search, 'local');
  expect(container?.querySelectorAll('.session-card')).toHaveLength(2);

  await setInputValue(search, 'no-such-session');
  expect(container?.querySelector('.home-empty')?.textContent).toBe('No matching sessions.');
  expect(container?.querySelectorAll('.session-card')).toHaveLength(0);
});

it('shows the first-use empty state and opens the wizard from the New session CTA', async () => {
  state.projects = [];
  renderLanding();

  expect(container?.querySelector('.home-empty')?.textContent).toBe('No sessions yet.');

  const newSessionButtons = container?.querySelectorAll<HTMLButtonElement>(
    '.home-actions button.primary',
  );
  const newSession = newSessionButtons?.[0];
  if (newSession === null || newSession === undefined) {
    throw new Error('New session CTA missing');
  }
  await click(newSession);

  expect(container?.querySelector('.dialog')?.getAttribute('aria-label')).toBe('New session');
  expect(useUiStore.getState().wizard.open).toBe(true);
});

it('opens the project when the whole card is clicked', async () => {
  state.projects = [makeProject({ id: 'p-open' })];
  renderLanding();

  const card = container?.querySelector('.session-card');
  if (card === null || card === undefined) {
    throw new Error('session card missing');
  }
  await click(card);

  expect(state.openCalls).toEqual(['p-open']);
  expect(container?.querySelector('[data-testid="wd-workspace-marker"]')).not.toBeNull();
});

it('offers Rename and Delete in the per-card session options menu', async () => {
  state.projects = [makeProject()];
  renderLanding();

  const menuButton = container?.querySelector<HTMLButtonElement>(
    'button[aria-label="Session options"]',
  );
  if (menuButton === null || menuButton === undefined) {
    throw new Error('session options button missing');
  }
  await click(menuButton);

  const menu = document.querySelector('.menu');
  expect(menu?.getAttribute('aria-label')).toBe('Session options');
  expect(menu?.textContent).toContain('Rename session');
  expect(menu?.textContent).toContain('Delete session');
});

it('renames a session through the name modal and toasts', async () => {
  state.projects = [makeProject({ id: 'p-rename' })];
  renderLanding();

  await click(container!.querySelector('button[aria-label="Session options"]')!);
  const renameButton = [...document.querySelectorAll('.menu button')].find((button) =>
    button.textContent?.includes('Rename session'),
  );
  if (renameButton === undefined) {
    throw new Error('Rename menu item missing');
  }
  await click(renameButton);

  expect(container?.querySelector('.dialog')?.getAttribute('aria-label')).toBe('Rename session');
  const input = container?.querySelector<HTMLInputElement>('#wd-rename-name');
  if (input === null || input === undefined) {
    throw new Error('rename input missing');
  }
  expect(input.value).toBe('The Life Archives');

  await setInputValue(input, 'Renamed archives');
  const save = primaryButton(container!);
  if (save === null) {
    throw new Error('Save button missing');
  }
  await click(save);

  expect(state.updateCalls).toEqual([{ projectId: 'p-rename', body: { name: 'Renamed archives' } }]);
  expect(container?.querySelector('.dialog')).toBeNull();
  expect(document.getElementById('toast')?.textContent).toBe('Renamed');
});

it('deletes a session directly when no terminal is live', async () => {
  state.projects = [makeProject({ id: 'p-del' })];
  renderLanding();

  await click(container!.querySelector('button[aria-label="Session options"]')!);
  const deleteButton = [...document.querySelectorAll('.menu button')].find((button) =>
    button.textContent?.includes('Delete session'),
  );
  if (deleteButton === undefined) {
    throw new Error('Delete menu item missing');
  }
  await click(deleteButton);

  expect(container?.querySelector('.dialog')?.textContent).toContain(
    'Remove this workspace and its terminal configurations. Project files and Git worktrees are preserved.',
  );
  const confirm = [...container!.querySelectorAll<HTMLButtonElement>('.dialog-foot button')].find(
    (button) => button.textContent === 'Confirm',
  );
  if (confirm === undefined) {
    throw new Error('Confirm button missing');
  }
  await click(confirm);

  expect(state.deletePlainCalls).toEqual(['p-del']);
  expect(state.deleteConfirmedCalls).toEqual([]);
  expect(container?.querySelector('.dialog')).toBeNull();
});

it('retries the delete with confirmedStop after a 409 TERMINAL_ACTIVE', async () => {
  state.projects = [makeProject({ id: 'p-live' })];
  state.failDeleteWithActive = true;
  renderLanding();

  await click(container!.querySelector('button[aria-label="Session options"]')!);
  const deleteButton = [...document.querySelectorAll('.menu button')].find((button) =>
    button.textContent?.includes('Delete session'),
  );
  if (deleteButton === undefined) {
    throw new Error('Delete menu item missing');
  }
  await click(deleteButton);

  const confirm = () => {
    const button = [...container!.querySelectorAll<HTMLButtonElement>('.dialog-foot button')].find(
      (candidate) => candidate.textContent === 'Confirm',
    );
    if (button === undefined) {
      throw new Error('Confirm button missing');
    }
    return button;
  };

  // First confirmation hits the live session and switches to the
  // stop-confirmation copy without deleting anything yet.
  await click(confirm());
  expect(state.deletePlainCalls).toEqual(['p-live']);
  expect(state.deleteConfirmedCalls).toEqual([]);
  expect(container?.querySelector('.dialog')?.textContent).toContain(
    'A terminal in this workspace still has a live session. Stopping it ends the running process.',
  );

  // Second confirmation retries with confirmedStop=true.
  await click(confirm());
  expect(state.deleteConfirmedCalls).toEqual(['p-live']);
  expect(container?.querySelector('.dialog')).toBeNull();
});
