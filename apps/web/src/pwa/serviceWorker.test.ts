// @vitest-environment node
/**
 * Service worker unit tests (G5): evaluates the real public/sw.js in a Node
 * vm with fake service-worker globals and drives its real event handlers.
 * Covers push payload parsing/display, notification-click focus/navigate/
 * openWindow deep-link validation, install/activate lifecycle and fetch
 * bypass/caching behavior. No browser or network is involved; the file is
 * still exercised in the real PWA e2e/build checks separately.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

const swSource = readFileSync(fileURLToPath(new URL('../../public/sw.js', import.meta.url)), 'utf8');
const ORIGIN = 'https://workdeck.test';

function keyOf(request: unknown): string {
  if (typeof request === 'string') {
    return request;
  }
  return String((request as { url?: unknown }).url ?? request);
}

class FakeCache {
  readonly entries = new Map<string, Response>();

  async put(request: unknown, response: Response): Promise<void> {
    this.entries.set(keyOf(request), response);
  }

  async match(request: unknown): Promise<Response | undefined> {
    return this.entries.get(keyOf(request));
  }

  async keys(): Promise<Array<{ url: string }>> {
    return [...this.entries.keys()].map((url) => ({ url }));
  }

  async delete(key: unknown): Promise<boolean> {
    return this.entries.delete(keyOf(key));
  }
}

interface FakeClient {
  url: string;
  focus: ReturnType<typeof vi.fn>;
  navigate: ReturnType<typeof vi.fn>;
}

interface SwEnvironment {
  self: Record<string, unknown>;
  caches: {
    open(name: string): Promise<FakeCache>;
    keys(): Promise<string[]>;
    delete(name: string): Promise<boolean>;
  };
  cacheInstances: Map<string, FakeCache>;
  showNotification: ReturnType<typeof vi.fn>;
  clients: {
    list: FakeClient[];
    matchAll: ReturnType<typeof vi.fn>;
    openWindow: ReturnType<typeof vi.fn>;
    claim: ReturnType<typeof vi.fn>;
  };
  skipWaiting: ReturnType<typeof vi.fn>;
  fetchMock: ReturnType<typeof vi.fn>;
  dispatch(type: string, event: Record<string, unknown>): void;
  listenerCount(type: string): number;
}

function createSwEnvironment(): SwEnvironment {
  const listeners = new Map<string, Array<(event: Record<string, unknown>) => void>>();
  const cacheInstances = new Map<string, FakeCache>();
  const showNotification = vi.fn(async () => undefined);
  const skipWaiting = vi.fn(async () => undefined);
  const clients = {
    list: [] as FakeClient[],
    matchAll: vi.fn(async () => clients.list),
    openWindow: vi.fn(async () => undefined),
    claim: vi.fn(async () => undefined),
  };
  const fetchMock = vi.fn();
  const self: Record<string, unknown> = {
    location: { origin: ORIGIN },
    registration: { showNotification },
    clients,
    skipWaiting,
    addEventListener(type: string, handler: (event: Record<string, unknown>) => void) {
      const list = listeners.get(type) ?? [];
      list.push(handler);
      listeners.set(type, list);
    },
  };
  const caches = {
    async open(name: string) {
      let cache = cacheInstances.get(name);
      if (cache === undefined) {
        cache = new FakeCache();
        cacheInstances.set(name, cache);
      }
      return cache;
    },
    async keys() {
      return [...cacheInstances.keys()];
    },
    async delete(name: string) {
      return cacheInstances.delete(name);
    },
  };
  return {
    self,
    caches,
    cacheInstances,
    showNotification,
    clients,
    skipWaiting,
    fetchMock,
    dispatch(type, event) {
      for (const handler of listeners.get(type) ?? []) {
        handler(event);
      }
    },
    listenerCount(type) {
      return (listeners.get(type) ?? []).length;
    },
  };
}

async function evaluateSw(env: SwEnvironment): Promise<void> {
  const { runInNewContext } = await import('node:vm');
  runInNewContext(swSource, {
    self: env.self,
    caches: env.caches,
    fetch: env.fetchMock,
    Response,
    URL,
    Headers,
    Request,
  });
}

async function makeEnv(): Promise<SwEnvironment> {
  const env = createSwEnvironment();
  await evaluateSw(env);
  return env;
}

function pushEvent(data: unknown) {
  const waits: Array<Promise<unknown>> = [];
  return {
    event: {
      data,
      waitUntil(promise: Promise<unknown>) {
        waits.push(Promise.resolve(promise));
      },
    },
    settle: async () => {
      await Promise.all(waits);
    },
  };
}

function clickEvent(notification: unknown) {
  const waits: Array<Promise<unknown>> = [];
  const preventDefault = vi.fn();
  return {
    event: {
      notification,
      preventDefault,
      waitUntil(promise: Promise<unknown>) {
        waits.push(Promise.resolve(promise));
      },
    },
    preventDefault,
    settle: async () => {
      await Promise.all(waits);
    },
  };
}

function makeClient(url: string): FakeClient {
  const client: FakeClient = {
    url,
    focus: vi.fn(),
    navigate: vi.fn(async () => undefined),
  };
  client.focus = vi.fn(async () => client);
  return client;
}

describe('service worker registration surface', () => {
  it('registers install/activate/push/notificationclick/fetch handlers and exposes /sw.js from public', async () => {
    const env = await makeEnv();
    expect(env.listenerCount('install')).toBe(1);
    expect(env.listenerCount('activate')).toBe(1);
    expect(env.listenerCount('push')).toBe(1);
    expect(env.listenerCount('notificationclick')).toBe(1);
    expect(env.listenerCount('fetch')).toBe(1);
  });

  it('installs with skipWaiting and activates by claiming clients and deleting stale workdeck caches', async () => {
    const env = await makeEnv();
    await env.caches.open('workdeck-static-v0');
    await env.caches.open('unrelated-cache');
    const installWaits: Array<Promise<unknown>> = [];
    env.dispatch('install', {
      waitUntil(promise: Promise<unknown>) {
        installWaits.push(Promise.resolve(promise));
      },
    });
    await Promise.all(installWaits);
    expect(env.skipWaiting).toHaveBeenCalledTimes(1);

    const activateWaits: Array<Promise<unknown>> = [];
    env.dispatch('activate', {
      waitUntil(promise: Promise<unknown>) {
        activateWaits.push(Promise.resolve(promise));
      },
    });
    await Promise.all(activateWaits);
    expect(await env.caches.keys()).toEqual(['unrelated-cache']);
    expect(env.clients.claim).toHaveBeenCalledTimes(1);
  });
});

describe('push handler', () => {
  it('parses the fixed JSON payload and shows the real notification with icon/badge/data.url', async () => {
    const env = await makeEnv();
    const payload = {
      title: 'Turn complete',
      body: 'main finished its task.',
      url: '/projects/p1?terminal=t1&event=e1',
      tag: 'evt-1',
      projectId: 'p1',
      terminalId: 't1',
      eventId: 'e1',
      kind: 'turn_complete',
    };
    const { event, settle } = pushEvent({ json: () => payload });
    env.dispatch('push', event);
    await settle();
    expect(env.showNotification).toHaveBeenCalledWith('Turn complete', {
      body: 'main finished its task.',
      tag: 'evt-1',
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      data: { url: '/projects/p1?terminal=t1&event=e1' },
    });
  });

  it('supports text-only payloads and omits an absent tag while preserving the exact URL', async () => {
    const env = await makeEnv();
    const payload = {
      title: 'Artifacts available',
      body: '2 files registered.',
      url: '/projects/p1?artifact=t1&event=evt-artifacts',
      projectId: 'p1',
      terminalId: 't1',
      eventId: 'evt-artifacts',
      kind: 'artifacts_available',
    };
    const { event, settle } = pushEvent({ text: () => JSON.stringify(payload) });
    env.dispatch('push', event);
    await settle();
    const [title, options] = env.showNotification.mock.calls[0] as [string, Record<string, unknown>];
    expect(title).toBe('Artifacts available');
    expect(options).toEqual({
      body: '2 files registered.',
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      data: { url: '/projects/p1?artifact=t1&event=evt-artifacts' },
    });
    expect('tag' in options).toBe(false);
  });

  it('ignores missing/malformed push data safely without fabricating notifications', async () => {
    const env = await makeEnv();
    const missing = pushEvent(undefined);
    expect(() => env.dispatch('push', missing.event)).not.toThrow();
    const broken = pushEvent({
      json: () => {
        throw new Error('not json');
      },
      text: () => 'not json either',
    });
    expect(() => env.dispatch('push', broken.event)).not.toThrow();
    await missing.settle();
    await broken.settle();
    expect(env.showNotification).not.toHaveBeenCalled();
  });
});

describe('notificationclick handler', () => {
  it('prevents default, closes the notification, focuses a same-origin client and navigates the exact deep link', async () => {
    const env = await makeEnv();
    const foreign = makeClient('https://evil.example/projects/p1');
    const existing = makeClient(`${ORIGIN}/projects/other`);
    env.clients.list = [foreign, existing];
    const close = vi.fn();
    const { event, preventDefault, settle } = clickEvent({
      data: { url: '/projects/p1?terminal=t1&event=e1' },
      close,
    });
    env.dispatch('notificationclick', event);
    await settle();
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(foreign.focus).not.toHaveBeenCalled();
    expect(foreign.navigate).not.toHaveBeenCalled();
    expect(existing.focus).toHaveBeenCalledTimes(1);
    expect(existing.navigate).toHaveBeenCalledWith('/projects/p1?terminal=t1&event=e1');
    expect(env.clients.openWindow).not.toHaveBeenCalled();
  });

  it('opens a new window with the exact artifact deep link when no same-origin client exists', async () => {
    const env = await makeEnv();
    env.clients.list = [makeClient('https://evil.example/')];
    const { event, settle } = clickEvent({
      data: { url: '/projects/p1?artifact=all&event=evt-artifacts' },
      close: vi.fn(),
    });
    env.dispatch('notificationclick', event);
    await settle();
    expect(env.clients.openWindow).toHaveBeenCalledWith(
      '/projects/p1?artifact=all&event=evt-artifacts',
    );
  });

  it('falls back to / for unauthorized or non-project URLs (never another origin)', async () => {
    const invalidUrls: unknown[] = [
      'https://evil.example/projects/p1',
      '//evil.example/projects/p1',
      '/\\evil.example/projects/p1',
      '/api/v1/projects/p1',
      '/projects/../api/v1/projects/p1',
      '/projects/p1\nSet-Cookie: x',
      '/login',
      '',
      undefined,
      42,
    ];
    for (const rawUrl of invalidUrls) {
      const env = await makeEnv();
      const { event, settle } = clickEvent({
        data: { url: rawUrl },
        close: vi.fn(),
      });
      env.dispatch('notificationclick', event);
      await settle();
      expect(env.clients.openWindow).toHaveBeenCalledWith('/');
    }
  });

  it('handles missing notification data safely', async () => {
    const env = await makeEnv();
    const { event, settle } = clickEvent({ close: vi.fn() });
    env.dispatch('notificationclick', event);
    await settle();
    expect(env.clients.openWindow).toHaveBeenCalledWith('/');
  });
});

interface FetchEventShape {
  request: {
    url: string;
    method: string;
    mode: string;
    destination: string;
    headers: Headers;
  };
  respondWith: ReturnType<typeof vi.fn>;
}

function makeFetchEvent(
  url: string,
  options: { method?: string; mode?: string; destination?: string; headers?: Headers } = {},
): FetchEventShape {
  return {
    request: {
      url,
      method: options.method ?? 'GET',
      mode: options.mode ?? 'no-cors',
      destination: options.destination ?? 'empty',
      headers: options.headers ?? new Headers(),
    },
    respondWith: vi.fn(),
  };
}

function makeNavigationEvent(url: string): FetchEventShape {
  return makeFetchEvent(url, { mode: 'navigate', destination: 'document' });
}

async function responseFor(event: FetchEventShape): Promise<Response> {
  expect(event.respondWith).toHaveBeenCalledTimes(1);
  const promise = event.respondWith.mock.calls[0]?.[0] as Promise<Response>;
  return promise;
}

describe('fetch handler', () => {
  it('never intercepts or caches API, terminal-stream, SSE/auth or authorized/range requests', async () => {
    const env = await makeEnv();
    const bypassed = [
      makeFetchEvent(`${ORIGIN}/api/v1/projects`, { destination: 'empty' }),
      makeFetchEvent(`${ORIGIN}/api/v1/auth/session`, { destination: 'empty' }),
      makeFetchEvent(`${ORIGIN}/api/v1/events`, { destination: 'empty' }),
      makeFetchEvent(`${ORIGIN}/terminal-stream`, { mode: 'websocket', destination: 'empty' }),
      makeNavigationEvent(`${ORIGIN}/api/v1/projects`),
      makeFetchEvent(`${ORIGIN}/assets/app.js`, {
        destination: 'script',
        headers: new Headers({ Authorization: 'Bearer secret' }),
      }),
      makeFetchEvent(`${ORIGIN}/media/file.mp4`, {
        destination: 'image',
        headers: new Headers({ Range: 'bytes=0-10' }),
      }),
      makeFetchEvent(`${ORIGIN}/api/v1/projects`, { method: 'POST', destination: 'empty' }),
      makeFetchEvent('https://cdn.example/app.js', { destination: 'script' }),
    ];
    for (const event of bypassed) {
      env.dispatch('fetch', event as unknown as Record<string, unknown>);
      expect(event.respondWith).not.toHaveBeenCalled();
    }
    expect(env.fetchMock).not.toHaveBeenCalled();
    const cache = await env.caches.open('workdeck-static-v1');
    expect(cache.entries.size).toBe(0);
  });

  it('uses network-first for navigations/static assets and caches a bounded safe copy', async () => {
    const env = await makeEnv();
    env.fetchMock.mockImplementation(async () => new Response('<html>ok</html>', { status: 200 }));
    const url = `${ORIGIN}/projects/p1?terminal=t1&event=e1`;
    const event = makeNavigationEvent(url);
    env.dispatch('fetch', event as unknown as Record<string, unknown>);
    const response = await responseFor(event);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('<html>ok</html>');
    const cache = await env.caches.open('workdeck-static-v1');
    expect(cache.entries.has(url)).toBe(true);

    // Bounded: 42 unique static scripts keep at most the newest 40 entries.
    for (let index = 0; index < 42; index += 1) {
      env.fetchMock.mockImplementation(async () => new Response(`script-${index}`, { status: 200 }));
      const scriptEvent = makeFetchEvent(`${ORIGIN}/assets/${index}.js`, { destination: 'script' });
      env.dispatch('fetch', scriptEvent as unknown as Record<string, unknown>);
      await responseFor(scriptEvent);
    }
    expect(cache.entries.size).toBe(40);
    expect(cache.entries.has(`${ORIGIN}/assets/0.js`)).toBe(false);
    expect(cache.entries.has(`${ORIGIN}/assets/41.js`)).toBe(true);
  });

  it('serves a cached network-first copy offline and an honest no-store offline response otherwise', async () => {
    const env = await makeEnv();
    const url = `${ORIGIN}/projects/p1`;
    env.fetchMock.mockImplementationOnce(async () => new Response('<html>cached</html>', { status: 200 }));
    const online = makeNavigationEvent(url);
    env.dispatch('fetch', online as unknown as Record<string, unknown>);
    expect(await (await responseFor(online)).text()).toBe('<html>cached</html>');

    env.fetchMock.mockRejectedValueOnce(new Error('offline'));
    const offlineCached = makeNavigationEvent(url);
    env.dispatch('fetch', offlineCached as unknown as Record<string, unknown>);
    const cachedResponse = await responseFor(offlineCached);
    expect(cachedResponse.status).toBe(200);
    expect(await cachedResponse.text()).toBe('<html>cached</html>');

    env.fetchMock.mockRejectedValueOnce(new Error('offline'));
    const offlineNew = makeNavigationEvent(`${ORIGIN}/projects/p2`);
    env.dispatch('fetch', offlineNew as unknown as Record<string, unknown>);
    const offlineResponse = await responseFor(offlineNew);
    expect(offlineResponse.status).toBe(503);
    expect(offlineResponse.headers.get('cache-control')).toBe('no-store');
    expect(await offlineResponse.text()).toContain('Workdeck is offline');

    env.fetchMock.mockRejectedValueOnce(new Error('offline'));
    const offlineScript = makeFetchEvent(`${ORIGIN}/assets/missing.js`, { destination: 'script' });
    env.dispatch('fetch', offlineScript as unknown as Record<string, unknown>);
    const scriptResponse = await responseFor(offlineScript);
    expect(scriptResponse.status).toBe(503);
    expect(await scriptResponse.text()).toBe('Offline');
  });

  it('does not cache no-store/private static responses', async () => {
    const env = await makeEnv();
    env.fetchMock.mockResolvedValue(
      new Response('secret-ish', { status: 200, headers: { 'cache-control': 'private, no-store' } }),
    );
    const event = makeFetchEvent(`${ORIGIN}/assets/config.js`, { destination: 'script' });
    env.dispatch('fetch', event as unknown as Record<string, unknown>);
    const response = await responseFor(event);
    expect(await response.text()).toBe('secret-ish');
    const cache = await env.caches.open('workdeck-static-v1');
    expect(cache.entries.size).toBe(0);
  });
});
