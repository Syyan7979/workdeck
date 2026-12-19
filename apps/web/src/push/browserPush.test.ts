import { describe, expect, it, vi } from 'vitest';
import {
  ensureBrowserPushSubscription,
  getExistingBrowserPushEndpoint,
  getPushSupport,
  pushSubscriptionToBody,
  requestPushPermission,
  urlBase64ToUint8Array,
  type PushBrowserEnvironment,
  type PushSubscriptionLike,
} from './browserPush';

function makeSubscription(overrides: Partial<PushSubscriptionLike> = {}): PushSubscriptionLike {
  return {
    endpoint: 'https://push.example/subscription/one',
    toJSON: () => ({
      endpoint: 'https://push.example/subscription/one',
      expirationTime: null,
      keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
    }),
    ...overrides,
  };
}

function makeEnv(overrides: Partial<PushBrowserEnvironment> = {}): PushBrowserEnvironment {
  return {
    isSecureContext: true,
    notification: {
      permission: 'default',
      requestPermission: vi.fn(async () => 'granted' as NotificationPermission),
    },
    serviceWorker: {
      ready: Promise.resolve({
        pushManager: {
          getSubscription: vi.fn(async () => null),
          subscribe: vi.fn(async () => makeSubscription()),
        },
      }),
    },
    pushManagerAvailable: true,
    ...overrides,
  };
}

describe('push support detection', () => {
  it('requires Notification, serviceWorker, PushManager and a secure context', () => {
    expect(getPushSupport(makeEnv())).toEqual({ kind: 'supported', permission: 'default' });
    expect(getPushSupport(makeEnv({ notification: undefined }))).toEqual({ kind: 'unsupported' });
    expect(getPushSupport(makeEnv({ serviceWorker: undefined }))).toEqual({ kind: 'unsupported' });
    expect(getPushSupport(makeEnv({ pushManagerAvailable: false }))).toEqual({
      kind: 'unsupported',
    });
    expect(getPushSupport(makeEnv({ isSecureContext: false }))).toEqual({ kind: 'insecure' });
    expect(
      getPushSupport(
        makeEnv({
          notification: {
            permission: 'denied',
            requestPermission: vi.fn(async () => 'denied' as NotificationPermission),
          },
        }),
      ),
    ).toEqual({ kind: 'supported', permission: 'denied' });
  });

  it('asks the browser for permission and reports denied/default honestly', async () => {
    const requestPermission = vi.fn(async () => 'granted' as NotificationPermission);
    const granted = await requestPushPermission(
      makeEnv({ notification: { permission: 'default', requestPermission } }),
    );
    expect(requestPermission).toHaveBeenCalledTimes(1);
    expect(granted).toEqual({ ok: true, permission: 'granted' });

    const denied = await requestPushPermission(
      makeEnv({
        notification: {
          permission: 'denied',
          requestPermission: vi.fn(async () => 'denied' as NotificationPermission),
        },
      }),
    );
    expect(denied).toEqual({ ok: false, permission: 'denied', reason: 'denied' });

    const dismissed = await requestPushPermission(
      makeEnv({
        notification: {
          permission: 'default',
          requestPermission: vi.fn(async () => 'default' as NotificationPermission),
        },
      }),
    );
    expect(dismissed).toEqual({ ok: false, permission: 'default', reason: 'default' });

    const thrown = await requestPushPermission(
      makeEnv({
        notification: {
          permission: 'default',
          requestPermission: vi.fn(async () => {
            throw new Error('blocked');
          }),
        },
      }),
    );
    expect(thrown).toEqual({ ok: false, permission: 'default', reason: 'request-failed' });
  });
});

describe('VAPID key + subscription conversion', () => {
  it('decodes URL-safe base64 into the byte array PushManager expects', () => {
    expect(Array.from(urlBase64ToUint8Array('AQID'))).toEqual([1, 2, 3]);
    expect(Array.from(urlBase64ToUint8Array('-_8'))).toEqual([251, 255]);
  });

  it('converts a browser subscription to the backend POST body', () => {
    expect(pushSubscriptionToBody(makeSubscription())).toEqual({
      endpoint: 'https://push.example/subscription/one',
      expirationTime: null,
      keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
    });
    expect(
      pushSubscriptionToBody(
        makeSubscription({
          toJSON: () => ({
            endpoint: 'https://push.example/subscription/two',
            keys: { p256dh: 'p', auth: 'a' },
          }),
        }),
      ),
    ).toEqual({
      endpoint: 'https://push.example/subscription/two',
      keys: { p256dh: 'p', auth: 'a' },
    });
    expect(pushSubscriptionToBody(makeSubscription({ toJSON: () => ({ endpoint: '' }) }))).toBeNull();
    expect(
      pushSubscriptionToBody(
        makeSubscription({ toJSON: () => ({ endpoint: 'https://push.example/x' }) }),
      ),
    ).toBeNull();
  });

  it('waits for the service worker, reuses an existing subscription or subscribes', async () => {
    const existing = makeSubscription();
    const getSubscription = vi.fn(async () => existing);
    const subscribe = vi.fn(async () => makeSubscription());
    const ready = Promise.resolve({ pushManager: { getSubscription, subscribe } });
    const reused = await ensureBrowserPushSubscription('AQID', {
      isSecureContext: true,
      notification: {
        permission: 'granted',
        requestPermission: vi.fn(async () => 'granted' as NotificationPermission),
      },
      serviceWorker: { ready },
      pushManagerAvailable: true,
    });
    expect(subscribe).not.toHaveBeenCalled();
    expect(reused).toEqual({
      ok: true,
      endpoint: 'https://push.example/subscription/one',
      body: {
        endpoint: 'https://push.example/subscription/one',
        expirationTime: null,
        keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
      },
    });

    const freshGet = vi.fn(async () => null);
    const freshSubscribe = vi.fn(
      async (options: { userVisibleOnly: boolean; applicationServerKey: BufferSource }) => {
        expect(options.userVisibleOnly).toBe(true);
        return makeSubscription();
      },
    );
    const fresh = await ensureBrowserPushSubscription('AQID', {
      isSecureContext: true,
      notification: {
        permission: 'granted',
        requestPermission: vi.fn(async () => 'granted' as NotificationPermission),
      },
      serviceWorker: {
        ready: Promise.resolve({ pushManager: { getSubscription: freshGet, subscribe: freshSubscribe } }),
      },
      pushManagerAvailable: true,
    });
    expect(freshGet).toHaveBeenCalledTimes(1);
    expect(freshSubscribe).toHaveBeenCalledTimes(1);
    const options = freshSubscribe.mock.calls[0]?.[0] as unknown as {
      userVisibleOnly: boolean;
      applicationServerKey: Uint8Array;
    };
    expect(options.userVisibleOnly).toBe(true);
    expect(Array.from(options.applicationServerKey)).toEqual([1, 2, 3]);
    expect(fresh.ok).toBe(true);
  });

  it('reports subscribe failures without exposing subscription data', async () => {
    const failed = await ensureBrowserPushSubscription('AQID', {
      isSecureContext: true,
      notification: {
        permission: 'granted',
        requestPermission: vi.fn(async () => 'granted' as NotificationPermission),
      },
      serviceWorker: {
        ready: Promise.resolve({
          pushManager: {
            getSubscription: vi.fn(async () => null),
            subscribe: vi.fn(async () => {
              throw new Error('https://push.example/secret-endpoint');
            }),
          },
        }),
      },
      pushManagerAvailable: true,
    });
    expect(failed).toEqual({ ok: false, reason: 'subscribe-failed' });
    expect(JSON.stringify(failed)).not.toContain('push.example');
  });

  it('finds the existing browser endpoint via getRegistration without hanging on ready', async () => {
    const ready = new Promise<never>(() => {});
    const endpoint = await getExistingBrowserPushEndpoint({
      isSecureContext: true,
      pushManagerAvailable: true,
      serviceWorker: {
        ready,
        getRegistration: vi.fn(async () => ({
          pushManager: {
            getSubscription: vi.fn(async () => makeSubscription()),
            subscribe: vi.fn(async () => makeSubscription()),
          },
        })),
      },
    });
    expect(endpoint).toBe('https://push.example/subscription/one');

    const missing = await getExistingBrowserPushEndpoint(
      makeEnv({ serviceWorker: undefined }),
    );
    expect(missing).toBeNull();
  });
});
