/* Workdeck service worker: PWA installability, Web Push notification display
 * and notification-click deep-link routing. Plain modern JS copied verbatim
 * from public/ (no build plugin). It never caches API, terminal stream, SSE
 * or auth traffic, and it never generates notifications outside push events. */
/* global self, caches, fetch, Response, URL */

const CACHE_NAME = 'workdeck-static-v1';
const MAX_CACHE_ENTRIES = 40;
const STATIC_DESTINATIONS = new Set(['script', 'style', 'font', 'image', 'manifest']);
const OFFLINE_HTML =
  '<!doctype html><html lang="en"><head><meta charset="UTF-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<title>Workdeck offline</title></head><body>' +
  '<main style="font-family:system-ui,sans-serif;padding:32px;max-width:32rem;margin:0 auto">' +
  '<h1>Workdeck is offline</h1>' +
  '<p>This page is not available right now. Reconnect and reload to continue.</p>' +
  '</main></body></html>';

function isSensitivePath(pathname) {
  return (
    pathname === '/api' ||
    pathname.startsWith('/api/') ||
    pathname === '/terminal-stream' ||
    pathname.startsWith('/terminal-stream/') ||
    pathname === '/events' ||
    pathname.startsWith('/events/') ||
    pathname === '/auth' ||
    pathname.startsWith('/auth/')
  );
}

function hasSensitiveRequestHeader(request) {
  const headers = request.headers;
  if (headers === undefined || headers === null || typeof headers.has !== 'function') {
    return false;
  }
  return headers.has('authorization') || headers.has('range');
}

function parsePushPayload(event) {
  const data = event.data;
  if (data === undefined || data === null) {
    return null;
  }
  const tryParse = (raw) => {
    if (raw !== null && typeof raw === 'object') {
      return raw;
    }
    return null;
  };
  if (typeof data.json === 'function') {
    try {
      const parsed = tryParse(data.json());
      if (parsed !== null) {
        return parsed;
      }
    } catch {
      // Fall through to text parsing for non-JSON service worker data.
    }
  }
  if (typeof data.text === 'function') {
    try {
      const parsed = tryParse(JSON.parse(data.text()));
      if (parsed !== null) {
        return parsed;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function showPushNotification(payload) {
  const title =
    typeof payload.title === 'string' && payload.title.length > 0 ? payload.title : 'Workdeck';
  const body = typeof payload.body === 'string' ? payload.body : '';
  const url = typeof payload.url === 'string' ? payload.url : '/';
  const options = {
    body,
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    data: { url },
  };
  if (typeof payload.tag === 'string' && payload.tag.length > 0) {
    options.tag = payload.tag;
  }
  return self.registration.showNotification(title, options);
}

function hasControlChars(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function safeNotificationUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/projects/')) {
    return '/';
  }
  if (rawUrl.startsWith('//') || rawUrl.startsWith('/\\')) {
    return '/';
  }
  if (hasControlChars(rawUrl)) {
    return '/';
  }
  try {
    const parsed = new URL(rawUrl, self.location.origin);
    if (parsed.origin !== self.location.origin) {
      return '/';
    }
    if (!parsed.pathname.startsWith('/projects/')) {
      return '/';
    }
    return rawUrl;
  } catch {
    return '/';
  }
}

function focusOrOpenClient(targetUrl) {
  return Promise.resolve(self.clients.matchAll({ type: 'window', includeUncontrolled: true })).then(
    (clients) => {
      for (const client of clients) {
        let origin;
        try {
          origin = new URL(client.url).origin;
        } catch {
          continue;
        }
        if (origin !== self.location.origin) {
          continue;
        }
        const focusResult =
          typeof client.focus === 'function' ? Promise.resolve(client.focus()) : Promise.resolve(client);
        return focusResult
          .catch(() => client)
          .then((focused) => {
            const target = focused && typeof focused.navigate === 'function' ? focused : client;
            if (typeof target.navigate === 'function') {
              return Promise.resolve(target.navigate(targetUrl)).catch(() => {
                if (typeof self.clients.openWindow === 'function') {
                  return self.clients.openWindow(targetUrl);
                }
                return undefined;
              });
            }
            return undefined;
          });
      }
      if (typeof self.clients.openWindow === 'function') {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    },
  );
}

function isCacheableResponse(response) {
  if (response === undefined || response === null || response.status !== 200) {
    return false;
  }
  const headers = response.headers;
  if (headers !== undefined && headers !== null && typeof headers.get === 'function') {
    const cacheControl = headers.get('cache-control') ?? '';
    if (/(^|,)\s*(no-store|private)\b/i.test(cacheControl)) {
      return false;
    }
    const vary = headers.get('vary') ?? '';
    if (vary.trim() === '*') {
      return false;
    }
  }
  return true;
}

async function trimCache(cache) {
  if (typeof cache.keys !== 'function') {
    return;
  }
  const keys = await cache.keys();
  while (keys.length > MAX_CACHE_ENTRIES) {
    const oldest = keys.shift();
    if (oldest === undefined) {
      break;
    }
    await cache.delete(oldest);
  }
}

async function openCache() {
  try {
    return await caches.open(CACHE_NAME);
  } catch {
    return null;
  }
}

async function networkFirst(request) {
  const cache = await openCache();
  try {
    const response = await fetch(request);
    if (cache !== null && isCacheableResponse(response)) {
      try {
        await cache.put(request, response.clone());
        await trimCache(cache);
      } catch {
        // Cache quota/storage errors must never break the live request.
      }
    }
    return response;
  } catch {
    if (cache !== null) {
      try {
        const cached = await cache.match(request);
        if (cached !== undefined && cached !== null) {
          return cached;
        }
      } catch {
        // Fall through to the honest offline response.
      }
    }
    const isNavigation = request.mode === 'navigate' || request.destination === 'document';
    return new Response(isNavigation ? OFFLINE_HTML : 'Offline', {
      status: 503,
      headers: {
        'content-type': isNavigation ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
      },
    });
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(Promise.resolve(self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const keys = await caches.keys();
        await Promise.all(
          keys
            .filter((key) => key.startsWith('workdeck-') && key !== CACHE_NAME)
            .map((key) => caches.delete(key)),
        );
      } catch {
        // Cache cleanup is best-effort.
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('push', (event) => {
  const payload = parsePushPayload(event);
  if (payload === null) {
    return;
  }
  event.waitUntil(
    Promise.resolve()
      .then(() => showPushNotification(payload))
      .catch(() => undefined),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.preventDefault();
  const notification = event.notification;
  if (notification !== undefined && notification !== null && typeof notification.close === 'function') {
    notification.close();
  }
  const data =
    notification !== undefined &&
    notification !== null &&
    notification.data !== undefined &&
    notification.data !== null &&
    typeof notification.data === 'object'
      ? notification.data
      : null;
  const targetUrl = safeNotificationUrl(data !== null ? data.url : '/');
  event.waitUntil(focusOrOpenClient(targetUrl));
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request === undefined || request === null || request.method !== 'GET') {
    return;
  }
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) {
    return;
  }
  if (isSensitivePath(url.pathname) || hasSensitiveRequestHeader(request)) {
    return;
  }
  const isNavigation = request.mode === 'navigate' || request.destination === 'document';
  if (!isNavigation && !STATIC_DESTINATIONS.has(request.destination)) {
    return;
  }
  event.respondWith(networkFirst(request));
});
