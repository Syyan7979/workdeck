/**
 * Settings dialog component tests: store-driven mount, the two autosave
 * switches with their accessible wiring, immediate PATCH on sounds toggle,
 * visual rollback + toast on failure, the VERSION_CONFLICT honest re-sync
 * copy, and the real Web Push permission/subscription/unsubscribe flow
 * against mocked browser APIs (support/secure context, Notification,
 * PushManager, navigator.serviceWorker) and typed client helpers. The hook
 * and client stubs in the vi.mock factories are test infrastructure and
 * exist only in this file; the UI store and the toast element are real.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/client';
import { useUiStore } from '../../store/ui';
import SettingsDialog from './SettingsDialog';

(globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

// --- stubbed settings state (hoisted for the vi.mock factories) -----------

interface PreferencesFixture {
  sounds: boolean;
  pushEnabled: boolean;
  version: number;
}

interface SubscriptionRecordFixture {
  id: string;
  endpoint: string;
  createdAt: string;
}

const settings = vi.hoisted(() => ({
  preferences: { sounds: true, pushEnabled: false, version: 3 } as PreferencesFixture,
  authoritativePreferences: null as PreferencesFixture | null,
  updateCalls: [] as Array<Record<string, unknown>>,
  failWith: null as unknown,
  refetchCalls: 0,
  events: [] as string[],
  publicKey: 'AQID',
  publicKeyCalls: 0,
  publicKeyError: null as unknown,
  postBodies: [] as unknown[],
  createError: null as unknown,
  createResult: {
    id: 'sub-1',
    endpoint: 'https://push.example/current',
    createdAt: '2026-12-19T07:00:00.000Z',
  } as SubscriptionRecordFixture,
  listResult: [] as SubscriptionRecordFixture[],
  listError: null as unknown,
  deleteCalls: [] as string[],
  deleteError: null as unknown,
  subscribeError: null as unknown,
  subscribeOptions: null as unknown,
  createdEndpoint: 'https://push.example/current',
  resolvePermission: null as ((permission: NotificationPermission) => void) | null,
}));

function performUpdate(body: {
  sounds?: boolean;
  pushEnabled?: boolean;
  version: number;
}): { ok: true; value: PreferencesFixture } | { ok: false; error: unknown } {
  settings.updateCalls.push(body);
  settings.events.push('PATCH');
  const failure = settings.failWith;
  if (failure !== null) {
    settings.failWith = null;
    return { ok: false, error: failure };
  }
  const updated: PreferencesFixture = {
    sounds: body.sounds ?? settings.preferences.sounds,
    pushEnabled: body.pushEnabled ?? settings.preferences.pushEnabled,
    version: settings.preferences.version + 1,
  };
  settings.preferences = updated;
  return { ok: true, value: updated };
}

vi.mock('../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client')>();
  return {
    ...actual,
    fetchPushPublicKey: async () => {
      settings.publicKeyCalls += 1;
      settings.events.push('GET_PUBLIC_KEY');
      if (settings.publicKeyError !== null) {
        const error = settings.publicKeyError;
        settings.publicKeyError = null;
        throw error;
      }
      return settings.publicKey;
    },
    createPushSubscription: async (body: unknown) => {
      settings.events.push('POST');
      settings.postBodies.push(body);
      if (settings.createError !== null) {
        const error = settings.createError;
        settings.createError = null;
        throw error;
      }
      return { ...settings.createResult };
    },
    listPushSubscriptions: async () => {
      settings.events.push('GET_LIST');
      if (settings.listError !== null) {
        const error = settings.listError;
        settings.listError = null;
        throw error;
      }
      return [...settings.listResult];
    },
    deletePushSubscription: async (id: string) => {
      settings.events.push('DELETE');
      settings.deleteCalls.push(id);
      if (settings.deleteError !== null) {
        const error = settings.deleteError;
        settings.deleteError = null;
        throw error;
      }
    },
  };
});

vi.mock('../../api/hooks', async () => {
  const { ApiError: MockApiError } = await import('../../api/client');
  return {
    usePreferences: () => ({
      data: settings.preferences,
      isPending: false,
      error: null,
      refetch: async () => {
        settings.refetchCalls += 1;
        if (settings.authoritativePreferences !== null) {
          settings.preferences = { ...settings.authoritativePreferences };
        }
        return {};
      },
    }),
    useUpdatePreferences: () => ({
      isPending: false,
      mutate: (
        body: { sounds?: boolean; pushEnabled?: boolean; version: number },
        opts: { onSuccess?: () => void; onError?: (error: unknown) => void },
      ) => {
        const result = performUpdate(body);
        if (result.ok) {
          opts.onSuccess?.();
        } else {
          opts.onError?.(result.error);
        }
      },
      mutateAsync: async (body: { sounds?: boolean; pushEnabled?: boolean; version: number }) => {
        const result = performUpdate(body);
        if (result.ok) {
          return result.value;
        }
        throw result.error;
      },
    }),
    isVersionConflict: (error: unknown) =>
      error instanceof MockApiError && error.code === 'VERSION_CONFLICT',
  };
});

// --- browser stubs ---------------------------------------------------------

const originalSecureContext = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
const originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');

function setSecureContext(value: boolean): void {
  Object.defineProperty(window, 'isSecureContext', { configurable: true, value });
}

function makeSubscription(endpoint: string) {
  return {
    endpoint,
    toJSON: () => ({
      endpoint,
      expirationTime: null,
      keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
    }),
  };
}

function installUnsupportedBrowser(): void {
  vi.stubGlobal('Notification', undefined);
  vi.stubGlobal('PushManager', undefined);
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: undefined,
  });
  setSecureContext(true);
}

function installSupportedBrowser(
  options: {
    permission?: NotificationPermission;
    requestPermissionResult?: NotificationPermission;
    existingEndpoint?: string | null;
    deferPermission?: boolean;
  } = {},
): void {
  const result = options.requestPermissionResult ?? 'granted';
  const notification = {
    permission: options.permission ?? 'default',
    requestPermission: vi.fn(() => {
      settings.events.push('requestPermission');
      if (options.deferPermission === true) {
        return new Promise<NotificationPermission>((resolve) => {
          settings.resolvePermission = (permission: NotificationPermission) => {
            notification.permission = permission;
            resolve(permission);
          };
        });
      }
      notification.permission = result;
      return Promise.resolve(result);
    }),
  };
  let existing =
    options.existingEndpoint === undefined || options.existingEndpoint === null
      ? null
      : makeSubscription(options.existingEndpoint);
  const pushManager = {
    getSubscription: vi.fn(async () => {
      settings.events.push('getSubscription');
      return existing;
    }),
    subscribe: vi.fn(async (subscribeOptions: unknown) => {
      settings.events.push('subscribe');
      settings.subscribeOptions = subscribeOptions;
      if (settings.subscribeError !== null) {
        const error = settings.subscribeError;
        settings.subscribeError = null;
        throw error;
      }
      const created = makeSubscription(settings.createdEndpoint);
      existing = created;
      return created;
    }),
  };
  const registration = { pushManager };
  const serviceWorker = {
    ready: Promise.resolve(registration),
    getRegistration: vi.fn(async () => registration),
  };
  vi.stubGlobal('Notification', notification);
  vi.stubGlobal('PushManager', class PushManager {});
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: serviceWorker,
  });
  setSecureContext(true);
}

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

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function waitFor(assertion: () => void): Promise<void> {
  const deadline = Date.now() + 2000;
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

function switchInput(key: 'sounds' | 'pushEnabled'): HTMLInputElement {
  const input = container?.querySelector<HTMLInputElement>(
    `input[aria-labelledby="settings-${key === 'sounds' ? 'sounds' : 'push'}-label"]`,
  );
  if (input === null || input === undefined) {
    throw new Error(`${key} switch missing`);
  }
  return input;
}

async function toggleSwitch(key: 'sounds' | 'pushEnabled'): Promise<void> {
  const input = switchInput(key);
  await act(async () => {
    input.click();
  });
}

function statusText(): string {
  return container?.querySelector('[data-testid="wd-push-status"]')?.textContent ?? '';
}

function toastText(): string {
  return document.getElementById('toast')?.textContent ?? '';
}

beforeEach(() => {
  settings.preferences = { sounds: true, pushEnabled: false, version: 3 };
  settings.authoritativePreferences = null;
  settings.updateCalls = [];
  settings.failWith = null;
  settings.refetchCalls = 0;
  settings.events = [];
  settings.publicKey = 'AQID';
  settings.publicKeyCalls = 0;
  settings.publicKeyError = null;
  settings.postBodies = [];
  settings.createError = null;
  settings.createResult = {
    id: 'sub-1',
    endpoint: 'https://push.example/current',
    createdAt: '2026-12-19T07:00:00.000Z',
  };
  settings.listResult = [];
  settings.listError = null;
  settings.deleteCalls = [];
  settings.deleteError = null;
  settings.subscribeError = null;
  settings.subscribeOptions = null;
  settings.createdEndpoint = 'https://push.example/current';
  settings.resolvePermission = null;
  useUiStore.getState().setSettingsOpen(false);
  installUnsupportedBrowser();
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
  vi.unstubAllGlobals();
  if (originalSecureContext === undefined) {
    delete (window as unknown as Record<string, unknown>)['isSecureContext'];
  } else {
    Object.defineProperty(window, 'isSecureContext', originalSecureContext);
  }
  if (originalServiceWorker === undefined) {
    delete (navigator as unknown as Record<string, unknown>)['serviceWorker'];
  } else {
    Object.defineProperty(navigator, 'serviceWorker', originalServiceWorker);
  }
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
  const dialogText = container?.querySelector('.settings-dialog')?.textContent ?? '';
  expect(dialogText).toContain('Receive notifications when away from Workdeck.');
  expect(dialogText).not.toContain('Web Push delivery activates in G5');
  // The actual browser support status is shown instead of the G5 placeholder.
  expect(statusText()).toContain('Push notifications are not supported in this browser.');

  // Reference rule: autosave dialog has no Done CTA, no footer.
  expect(container?.querySelector('.dialog-foot')).toBeNull();
});

it('autosaves sounds immediately with the loaded version and reflects the toggle', async () => {
  useUiStore.getState().setSettingsOpen(true);
  renderDialog();

  await toggleSwitch('sounds');

  expect(settings.updateCalls).toEqual([{ sounds: false, version: 3 }]);
  expect(switchInput('sounds').checked).toBe(false);
});

it('rolls the sounds switch back visually and toasts the safe server error on failure', async () => {
  settings.failWith = new ApiError(500, 'INTERNAL_ERROR', 'Saving settings failed on the server.');
  useUiStore.getState().setSettingsOpen(true);
  renderDialog();

  await toggleSwitch('sounds');

  expect(settings.updateCalls).toEqual([{ sounds: false, version: 3 }]);
  expect(switchInput('sounds').checked).toBe(true);
  expect(toastText()).toBe('Saving settings failed on the server.');
});

it('re-syncs honestly after a VERSION_CONFLICT instead of keeping the toggle', async () => {
  settings.failWith = new ApiError(409, 'VERSION_CONFLICT', 'Preferences were modified concurrently.');
  useUiStore.getState().setSettingsOpen(true);
  renderDialog();

  await toggleSwitch('sounds');

  expect(switchInput('sounds').checked).toBe(true);
  expect(toastText()).toBe('Settings were changed elsewhere. Showing the saved values.');
});

it('enables push after support, public key, permission, subscribe, POST and PATCH in order', async () => {
  installSupportedBrowser();
  useUiStore.getState().setSettingsOpen(true);
  renderDialog();

  await toggleSwitch('pushEnabled');
  await waitFor(() => expect(switchInput('pushEnabled').checked).toBe(true));

  const order = [
    'GET_PUBLIC_KEY',
    'requestPermission',
    'getSubscription',
    'subscribe',
    'POST',
    'PATCH',
  ].map((event) => settings.events.indexOf(event));
  expect(order.every((index) => index >= 0)).toBe(true);
  expect(order).toEqual([...order].sort((left, right) => left - right));
  expect(settings.events.filter((event) => event === 'PATCH')).toHaveLength(1);
  expect(settings.publicKeyCalls).toBe(1);
  expect(settings.updateCalls).toEqual([{ pushEnabled: true, version: 3 }]);
  expect(settings.postBodies).toEqual([
    {
      endpoint: 'https://push.example/current',
      expirationTime: null,
      keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
    },
  ]);
  const subscribeOptions = settings.subscribeOptions as {
    userVisibleOnly: boolean;
    applicationServerKey: Uint8Array;
  };
  expect(subscribeOptions.userVisibleOnly).toBe(true);
  expect(Array.from(subscribeOptions.applicationServerKey)).toEqual([1, 2, 3]);
  expect(switchInput('pushEnabled').checked).toBe(true);
  expect(statusText()).toContain('Push notifications are enabled.');
  expect(settings.refetchCalls).toBe(0);
  expect(JSON.stringify(settings.postBodies)).not.toContain('toast');
});

it('reuses an existing browser subscription and still POSTs it then PATCHes', async () => {
  installSupportedBrowser({ existingEndpoint: 'https://push.example/existing' });
  settings.createResult = {
    id: 'sub-existing',
    endpoint: 'https://push.example/existing',
    createdAt: '2026-12-19T07:00:00.000Z',
  };
  useUiStore.getState().setSettingsOpen(true);
  renderDialog();

  await toggleSwitch('pushEnabled');
  await waitFor(() => expect(switchInput('pushEnabled').checked).toBe(true));

  expect(settings.events).not.toContain('subscribe');
  expect(settings.postBodies).toEqual([
    {
      endpoint: 'https://push.example/existing',
      expirationTime: null,
      keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
    },
  ]);
  expect(settings.updateCalls).toEqual([{ pushEnabled: true, version: 3 }]);
});

it('explains permission denied without posting, patching or subscribing', async () => {
  installSupportedBrowser({ permission: 'default', requestPermissionResult: 'denied' });
  useUiStore.getState().setSettingsOpen(true);
  renderDialog();

  await toggleSwitch('pushEnabled');
  await waitFor(() => expect(statusText()).toContain('denied'));

  expect(settings.events).toContain('GET_PUBLIC_KEY');
  expect(settings.events).toContain('requestPermission');
  expect(settings.events).not.toContain('getSubscription');
  expect(settings.events).not.toContain('subscribe');
  expect(settings.events).not.toContain('POST');
  expect(settings.events).not.toContain('PATCH');
  expect(settings.deleteCalls).toHaveLength(0);
  expect(settings.updateCalls).toHaveLength(0);
  expect(switchInput('pushEnabled').checked).toBe(false);
  expect(statusText()).toContain('Notification permission was denied');
  expect(toastText()).toContain('Notification permission was denied');
  expect(settings.refetchCalls).toBeGreaterThan(0);
});

it('explains unsupported browsers without fetching keys or prompting', async () => {
  useUiStore.getState().setSettingsOpen(true);
  renderDialog();

  await toggleSwitch('pushEnabled');
  await settle();

  expect(settings.events).toEqual([]);
  expect(settings.publicKeyCalls).toBe(0);
  expect(switchInput('pushEnabled').checked).toBe(false);
  expect(statusText()).toContain('not supported in this browser');
  expect(toastText()).toContain('not supported in this browser');
  expect(settings.refetchCalls).toBeGreaterThan(0);
});

it('explains that push requires HTTPS on an insecure context', async () => {
  installSupportedBrowser();
  setSecureContext(false);
  useUiStore.getState().setSettingsOpen(true);
  renderDialog();

  await toggleSwitch('pushEnabled');
  await settle();

  expect(settings.events).toEqual([]);
  expect(switchInput('pushEnabled').checked).toBe(false);
  expect(statusText()).toContain('require HTTPS');
  expect(toastText()).toContain('require HTTPS');
});

it('explains PUSH_NOT_CONFIGURED without requesting permission or saving', async () => {
  installSupportedBrowser();
  settings.publicKeyError = new ApiError(
    503,
    'PUSH_NOT_CONFIGURED',
    'Push notifications are not configured.',
  );
  useUiStore.getState().setSettingsOpen(true);
  renderDialog();

  await toggleSwitch('pushEnabled');
  await waitFor(() => expect(statusText()).toContain('not configured on the server'));

  expect(settings.events).toContain('GET_PUBLIC_KEY');
  expect(settings.events).not.toContain('requestPermission');
  expect(settings.events).not.toContain('subscribe');
  expect(settings.events).not.toContain('POST');
  expect(settings.events).not.toContain('PATCH');
  expect(switchInput('pushEnabled').checked).toBe(false);
  expect(statusText()).toContain('Push notifications are not configured on the server.');
  expect(toastText()).toContain('Push notifications are not configured on the server.');
  expect(settings.refetchCalls).toBeGreaterThan(0);
});

it('rolls back honestly when the browser subscription fails', async () => {
  installSupportedBrowser();
  settings.subscribeError = new Error('https://push.example/secret-endpoint failed');
  useUiStore.getState().setSettingsOpen(true);
  renderDialog();

  await toggleSwitch('pushEnabled');
  await waitFor(() => expect(settings.events).toContain('subscribe'));
  await settle();

  expect(settings.events).not.toContain('POST');
  expect(settings.events).not.toContain('PATCH');
  expect(switchInput('pushEnabled').checked).toBe(false);
  expect(statusText()).toContain('browser push subscription could not be created');
  expect(statusText()).not.toContain('secret-endpoint');
  expect(toastText()).not.toContain('secret-endpoint');
  expect(settings.refetchCalls).toBeGreaterThan(0);
});

it('rolls back honestly when POST /push/subscriptions fails', async () => {
  installSupportedBrowser();
  settings.createError = new ApiError(500, 'INTERNAL_ERROR', 'Could not persist subscription.');
  useUiStore.getState().setSettingsOpen(true);
  renderDialog();

  await toggleSwitch('pushEnabled');
  await waitFor(() => expect(settings.events).toContain('POST'));
  await settle();

  expect(settings.events).toContain('subscribe');
  expect(settings.events).not.toContain('PATCH');
  expect(settings.updateCalls).toHaveLength(0);
  expect(switchInput('pushEnabled').checked).toBe(false);
  expect(statusText()).toContain('Could not persist subscription.');
  expect(toastText()).toContain('Could not persist subscription.');
  expect(settings.refetchCalls).toBeGreaterThan(0);
});

it('rolls back honestly when PATCH /preferences fails after subscription POST', async () => {
  installSupportedBrowser();
  settings.failWith = new ApiError(500, 'INTERNAL_ERROR', 'Saving settings failed on the server.');
  useUiStore.getState().setSettingsOpen(true);
  renderDialog();

  await toggleSwitch('pushEnabled');
  await waitFor(() => expect(settings.events).toContain('PATCH'));
  await settle();

  expect(settings.events).toContain('POST');
  expect(settings.postBodies).toHaveLength(1);
  expect(settings.deleteCalls).toHaveLength(0);
  expect(settings.preferences.pushEnabled).toBe(false);
  expect(switchInput('pushEnabled').checked).toBe(false);
  expect(statusText()).toContain('Saving settings failed on the server.');
  expect(toastText()).toContain('Saving settings failed on the server.');
  expect(settings.refetchCalls).toBeGreaterThan(0);
});

it('disables push: PATCH false first, then matches the current endpoint among subscriptions and DELETEs only that id', async () => {
  installSupportedBrowser({
    permission: 'granted',
    existingEndpoint: 'https://push.example/current',
  });
  settings.preferences = { sounds: true, pushEnabled: true, version: 4 };
  settings.listResult = [
    { id: 'sub-other', endpoint: 'https://push.example/other', createdAt: '2026-12-19T07:00:00.000Z' },
    { id: 'sub-current', endpoint: 'https://push.example/current', createdAt: '2026-12-19T07:01:00.000Z' },
  ];
  useUiStore.getState().setSettingsOpen(true);
  renderDialog();

  await toggleSwitch('pushEnabled');
  await waitFor(() => expect(settings.deleteCalls).toEqual(['sub-current']));
  await settle();

  expect(settings.updateCalls).toEqual([{ pushEnabled: false, version: 4 }]);
  expect(settings.deleteCalls).toEqual(['sub-current']);
  expect(settings.events).not.toContain('GET_PUBLIC_KEY');
  expect(settings.events).not.toContain('requestPermission');
  expect(settings.events).not.toContain('POST');
  expect(settings.events.indexOf('PATCH')).toBeLessThan(settings.events.indexOf('GET_LIST'));
  expect(settings.events.indexOf('GET_LIST')).toBeLessThan(settings.events.indexOf('DELETE'));
  expect(switchInput('pushEnabled').checked).toBe(false);
  expect(statusText()).toContain('disabled');
  expect(statusText()).toContain('removed');
});

it('keeps preference false after PATCH but reports a real DELETE failure without faking unsubscribe', async () => {
  installSupportedBrowser({
    permission: 'granted',
    existingEndpoint: 'https://push.example/current',
  });
  settings.preferences = { sounds: true, pushEnabled: true, version: 4 };
  settings.listResult = [
    { id: 'sub-current', endpoint: 'https://push.example/current', createdAt: '2026-12-19T07:01:00.000Z' },
  ];
  settings.deleteError = new ApiError(500, 'INTERNAL_ERROR', 'Removal failed on the server.');
  useUiStore.getState().setSettingsOpen(true);
  renderDialog();

  await toggleSwitch('pushEnabled');
  await waitFor(() => expect(statusText()).toContain('could not be removed'));
  await settle();

  expect(settings.updateCalls).toEqual([{ pushEnabled: false, version: 4 }]);
  expect(settings.preferences.pushEnabled).toBe(false);
  expect(settings.deleteCalls).toEqual(['sub-current']);
  expect(switchInput('pushEnabled').checked).toBe(false);
  expect(statusText()).toBe(
    'Push notifications are disabled, but the browser subscription could not be removed: Removal failed on the server.',
  );
  expect(toastText()).toContain('Removal failed on the server.');
  expect(statusText().toLowerCase()).not.toContain('unsubscribed');
  expect(settings.refetchCalls).toBeGreaterThan(0);
});

it('refreshes authoritative settings after a push-enable VERSION_CONFLICT without claiming success', async () => {
  installSupportedBrowser();
  settings.failWith = new ApiError(409, 'VERSION_CONFLICT', 'Preferences were modified concurrently.');
  settings.authoritativePreferences = { sounds: true, pushEnabled: false, version: 9 };
  useUiStore.getState().setSettingsOpen(true);
  renderDialog();

  await toggleSwitch('pushEnabled');
  await waitFor(() => expect(toastText()).toContain('Settings were changed elsewhere'));
  await settle();

  expect(settings.events).toContain('POST');
  expect(settings.events).toContain('PATCH');
  expect(switchInput('pushEnabled').checked).toBe(false);
  expect(statusText()).toBe('Settings were changed elsewhere. Showing the saved values.');
  expect(settings.refetchCalls).toBeGreaterThan(0);
  expect(settings.preferences).toMatchObject({ pushEnabled: false, version: 9 });
});

it('refreshes authoritative settings after a push-disable VERSION_CONFLICT and does not DELETE', async () => {
  installSupportedBrowser({
    permission: 'granted',
    existingEndpoint: 'https://push.example/current',
  });
  settings.preferences = { sounds: true, pushEnabled: true, version: 4 };
  settings.failWith = new ApiError(409, 'VERSION_CONFLICT', 'Preferences were modified concurrently.');
  settings.authoritativePreferences = { sounds: true, pushEnabled: true, version: 8 };
  useUiStore.getState().setSettingsOpen(true);
  renderDialog();

  await toggleSwitch('pushEnabled');
  await waitFor(() => expect(toastText()).toContain('Settings were changed elsewhere'));
  await settle();

  expect(settings.updateCalls).toEqual([{ pushEnabled: false, version: 4 }]);
  expect(settings.deleteCalls).toHaveLength(0);
  expect(settings.events).not.toContain('GET_LIST');
  expect(switchInput('pushEnabled').checked).toBe(true);
  expect(statusText()).toBe('Settings were changed elsewhere. Showing the saved values.');
  expect(settings.refetchCalls).toBeGreaterThan(0);
  expect(settings.preferences).toMatchObject({ pushEnabled: true, version: 8 });
});

it('disables the switches while a push request is in flight to prevent double submits', async () => {
  installSupportedBrowser({ deferPermission: true });
  useUiStore.getState().setSettingsOpen(true);
  renderDialog();

  await act(async () => {
    const input = switchInput('pushEnabled');
    input.click();
    // Same-tick second click must not start a second flow either.
    input.click();
    await Promise.resolve();
  });
  await waitFor(() => expect(settings.events).toContain('requestPermission'));

  expect(switchInput('pushEnabled').disabled).toBe(true);
  expect(switchInput('sounds').disabled).toBe(true);
  expect(statusText()).toContain('Requesting browser notification permission');

  // Clicking the disabled switch again must not re-enter the flow.
  await act(async () => {
    switchInput('pushEnabled').click();
    await Promise.resolve();
  });
  expect(settings.publicKeyCalls).toBe(1);
  expect(settings.events.filter((event) => event === 'requestPermission')).toHaveLength(1);

  await act(async () => {
    settings.resolvePermission?.('granted');
  });
  await waitFor(() => expect(switchInput('pushEnabled').checked).toBe(true));
  expect(switchInput('pushEnabled').disabled).toBe(false);
  expect(settings.updateCalls).toEqual([{ pushEnabled: true, version: 3 }]);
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
