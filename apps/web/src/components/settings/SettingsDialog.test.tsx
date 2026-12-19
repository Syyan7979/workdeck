/**
 * Settings dialog component tests: store-driven mount, the two autosave
 * switches with their accessible wiring, immediate PATCH on toggle, visual
 * rollback + toast on failure, the VERSION_CONFLICT honest re-sync copy,
 * and that no Done/footer exists. The hook stubs in the vi.mock factory
 * below are test infrastructure and exist only in this file; the UI store
 * and the toast element are the real production modules.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/client';
import { useUiStore } from '../../store/ui';
import SettingsDialog from './SettingsDialog';

(globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

// --- stubbed hook state (hoisted for the vi.mock factory) ----------------

const settings = vi.hoisted(() => ({
  preferences: { sounds: true, pushEnabled: false, version: 3 },
  updateCalls: [] as Array<Record<string, unknown>>,
  failWith: null as unknown,
}));

vi.mock('../../api/hooks', async () => {
  const { ApiError: MockApiError } = await import('../../api/client');
  return {
    usePreferences: () => ({ data: settings.preferences, isPending: false, error: null }),
    useUpdatePreferences: () => ({
      isPending: false,
      mutate: (
        body: { sounds?: boolean; pushEnabled?: boolean; version: number },
        opts: { onSuccess?: () => void; onError?: (error: unknown) => void },
      ) => {
        settings.updateCalls.push(body);
        const failure = settings.failWith;
        if (failure !== null) {
          settings.failWith = null;
          opts.onError?.(failure);
          return;
        }
        // Server semantics: the response is the authoritative state with a
        // bumped version; the real hook caches it into the query.
        settings.preferences = {
          ...settings.preferences,
          sounds: body.sounds ?? settings.preferences.sounds,
          pushEnabled: body.pushEnabled ?? settings.preferences.pushEnabled,
          version: settings.preferences.version + 1,
        };
        opts.onSuccess?.();
      },
    }),
    isVersionConflict: (error: unknown) =>
      error instanceof MockApiError && error.code === 'VERSION_CONFLICT',
  };
});

// --- harness --------------------------------------------------------------

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function renderDialog(): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(<SettingsDialog />);
  });
}

async function toggleSwitch(key: 'sounds' | 'pushEnabled'): Promise<void> {
  const input = container?.querySelector<HTMLInputElement>(
    `input[aria-labelledby="settings-${key === 'sounds' ? 'sounds' : 'push'}-label"]`,
  );
  if (input === null || input === undefined) {
    throw new Error(`${key} switch missing`);
  }
  await act(async () => {
    input.click();
  });
}

beforeEach(() => {
  settings.preferences = { sounds: true, pushEnabled: false, version: 3 };
  settings.updateCalls = [];
  settings.failWith = null;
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

it('renders nothing while the store flag is closed', () => {
  renderDialog();
  expect(container?.innerHTML).toBe('');
});

it('shows the two notification switches with accessible wiring and no footer', () => {
  useUiStore.getState().setSettingsOpen(true);
  renderDialog();

  expect(container?.querySelector('.settings-dialog')?.getAttribute('aria-label')).toBe(
    'Settings',
  );
  expect(container?.querySelector('.notification-settings h3')?.textContent).toBe(
    'Notifications',
  );

  const switches = container?.querySelectorAll<HTMLInputElement>('input[role="switch"]');
  expect(switches).toHaveLength(2);

  const sounds = switches?.[0];
  expect(sounds?.getAttribute('aria-labelledby')).toBe('settings-sounds-label');
  expect(sounds?.getAttribute('aria-describedby')).toBe('settings-sounds-description');
  expect(sounds?.checked).toBe(true);

  const push = switches?.[1];
  expect(push?.getAttribute('aria-labelledby')).toBe('settings-push-label');
  expect(push?.getAttribute('aria-describedby')).toBe('settings-push-description');
  expect(push?.checked).toBe(false);
  expect(container?.querySelector('.settings-dialog')?.textContent).toContain(
    'Web Push delivery activates in G5',
  );

  // Reference rule: autosave dialog has no Done CTA, no footer.
  expect(container?.querySelector('.dialog-foot')).toBeNull();
});

it('autosaves immediately with the loaded version and reflects the toggle', async () => {
  useUiStore.getState().setSettingsOpen(true);
  renderDialog();

  await toggleSwitch('sounds');

  expect(settings.updateCalls).toEqual([{ sounds: false, version: 3 }]);
  const sounds = container?.querySelector<HTMLInputElement>(
    'input[aria-labelledby="settings-sounds-label"]',
  );
  expect(sounds?.checked).toBe(false);
});

it('rolls the switch back visually and toasts the safe server error on failure', async () => {
  settings.failWith = new ApiError(500, 'INTERNAL_ERROR', 'Saving settings failed on the server.');
  useUiStore.getState().setSettingsOpen(true);
  renderDialog();

  await toggleSwitch('sounds');

  expect(settings.updateCalls).toEqual([{ sounds: false, version: 3 }]);
  const sounds = container?.querySelector<HTMLInputElement>(
    'input[aria-labelledby="settings-sounds-label"]',
  );
  expect(sounds?.checked).toBe(true);
  expect(document.getElementById('toast')?.textContent).toBe('Saving settings failed on the server.');
});

it('re-syncs honestly after a VERSION_CONFLICT instead of keeping the toggle', async () => {
  settings.failWith = new ApiError(409, 'VERSION_CONFLICT', 'Preferences were modified concurrently.');
  useUiStore.getState().setSettingsOpen(true);
  renderDialog();

  await toggleSwitch('pushEnabled');

  const push = container?.querySelector<HTMLInputElement>(
    'input[aria-labelledby="settings-push-label"]',
  );
  expect(push?.checked).toBe(false);
  expect(document.getElementById('toast')?.textContent).toBe(
    'Settings were changed elsewhere. Showing the saved values.',
  );
});

it('closes on Escape by clearing the store flag', async () => {
  useUiStore.getState().setSettingsOpen(true);
  renderDialog();

  await act(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  });

  expect(useUiStore.getState().workspace.settingsOpen).toBe(false);
  expect(container?.querySelector('.settings-dialog')).toBeNull();
});
