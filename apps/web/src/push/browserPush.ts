/**
 * Browser Web Push support/permission/subscription helpers.
 *
 * All calls accept an optional `PushBrowserEnvironment` so tests can inject
 * the browser surface without touching globals. Production callers use the
 * real browser APIs via `currentPushBrowser()`. No endpoint, subscription
 * key or VAPID payload is ever logged or embedded in an error message.
 */
import type { PushSubscriptionBody } from '@workdeck/shared';

export interface PushNotificationLike {
  readonly permission: NotificationPermission;
  requestPermission(): Promise<NotificationPermission>;
}

export interface PushSubscriptionJsonLike {
  endpoint?: string;
  expirationTime?: number | null;
  keys?: Record<string, string>;
}

export interface PushSubscriptionLike {
  readonly endpoint: string;
  toJSON(): PushSubscriptionJsonLike;
}

export interface PushSubscribeOptions {
  userVisibleOnly: boolean;
  applicationServerKey: BufferSource;
}

export interface PushManagerLike {
  getSubscription(): Promise<PushSubscriptionLike | null>;
  subscribe(options: PushSubscribeOptions): Promise<PushSubscriptionLike>;
}

export interface PushRegistrationLike {
  pushManager: PushManagerLike;
}

export interface PushServiceWorkerLike {
  ready: Promise<PushRegistrationLike>;
  getRegistration?(): Promise<PushRegistrationLike | undefined>;
}

export interface PushBrowserEnvironment {
  isSecureContext: boolean;
  notification?: PushNotificationLike | undefined;
  serviceWorker?: PushServiceWorkerLike | undefined;
  pushManagerAvailable: boolean;
}

export type PushUnavailableReason = 'unsupported' | 'insecure';

export type PushAvailability =
  | { ok: true; browser: PushBrowserEnvironment; notification: PushNotificationLike }
  | { ok: false; reason: PushUnavailableReason; browser: PushBrowserEnvironment };

export type PushSupport =
  | { kind: 'supported'; permission: NotificationPermission }
  | { kind: 'insecure' }
  | { kind: 'unsupported' };

export type PushPermissionOutcome =
  | { ok: true; permission: 'granted' }
  | {
      ok: false;
      permission: 'denied' | 'default' | 'unsupported';
      reason: 'denied' | 'default' | 'unsupported' | 'insecure' | 'request-failed';
    };

export type PushSubscriptionOutcome =
  | { ok: true; endpoint: string; body: PushSubscriptionBody }
  | {
      ok: false;
      reason:
        | 'unsupported'
        | 'insecure'
        | 'service-worker-failed'
        | 'subscribe-failed'
        | 'invalid-subscription';
    };

interface NotificationGlobal {
  readonly permission: NotificationPermission;
  requestPermission(): Promise<NotificationPermission>;
}

interface WindowWithPush extends Window {
  PushManager?: unknown;
}

/** Snapshot the real browser APIs needed by the Web Push flow. */
export function currentPushBrowser(): PushBrowserEnvironment {
  const win = typeof window !== 'undefined' ? (window as WindowWithPush) : undefined;
  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  const notificationGlobal =
    typeof Notification !== 'undefined' ? (Notification as unknown as NotificationGlobal) : undefined;
  const rawServiceWorker =
    nav !== undefined && 'serviceWorker' in nav
      ? (nav.serviceWorker as unknown as PushServiceWorkerLike | undefined)
      : undefined;
  const pushManagerAvailable = win !== undefined && win.PushManager !== undefined;

  const notification: PushNotificationLike | undefined =
    notificationGlobal === undefined
      ? undefined
      : {
          get permission(): NotificationPermission {
            return notificationGlobal.permission;
          },
          requestPermission(): Promise<NotificationPermission> {
            return notificationGlobal.requestPermission();
          },
        };

  return {
    isSecureContext: win?.isSecureContext === true,
    notification,
    serviceWorker: rawServiceWorker ?? undefined,
    pushManagerAvailable,
  };
}

/** Check Notification, PushManager, navigator.serviceWorker and HTTPS. */
export function getPushAvailability(
  browser: PushBrowserEnvironment = currentPushBrowser(),
): PushAvailability {
  if (
    browser.notification === undefined ||
    browser.serviceWorker === undefined ||
    !browser.pushManagerAvailable
  ) {
    return { ok: false, reason: 'unsupported', browser };
  }
  if (!browser.isSecureContext) {
    return { ok: false, reason: 'insecure', browser };
  }
  return { ok: true, browser, notification: browser.notification };
}

export function getPushSupport(
  browser: PushBrowserEnvironment = currentPushBrowser(),
): PushSupport {
  const availability = getPushAvailability(browser);
  if (!availability.ok) {
    return { kind: availability.reason === 'insecure' ? 'insecure' : 'unsupported' };
  }
  let raw: unknown;
  try {
    raw = availability.notification.permission;
  } catch {
    raw = undefined;
  }
  const permission: NotificationPermission =
    raw === 'granted' || raw === 'denied' ? raw : 'default';
  return { kind: 'supported', permission };
}

/** Convert a URL-safe base64 VAPID key into the bytes PushManager expects. */
export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  const outputArray = new Uint8Array(new ArrayBuffer(rawData.length));
  for (let index = 0; index < rawData.length; index += 1) {
    outputArray[index] = rawData.charCodeAt(index);
  }
  return outputArray;
}

/** Ask the browser for notification permission (must be called from a gesture). */
export async function requestPushPermission(
  browser: PushBrowserEnvironment = currentPushBrowser(),
): Promise<PushPermissionOutcome> {
  const availability = getPushAvailability(browser);
  if (!availability.ok) {
    return {
      ok: false,
      permission: 'unsupported',
      reason: availability.reason === 'insecure' ? 'insecure' : 'unsupported',
    };
  }
  try {
    const permission = await availability.notification.requestPermission();
    if (permission === 'granted') {
      return { ok: true, permission: 'granted' };
    }
    if (permission === 'denied') {
      return { ok: false, permission: 'denied', reason: 'denied' };
    }
    return { ok: false, permission: 'default', reason: 'default' };
  } catch {
    return { ok: false, permission: 'default', reason: 'request-failed' };
  }
}

/** Convert a browser PushSubscription into the backend POST body. */
export function pushSubscriptionToBody(
  subscription: PushSubscriptionLike,
): PushSubscriptionBody | null {
  let json: PushSubscriptionJsonLike;
  try {
    json = subscription.toJSON();
  } catch {
    return null;
  }
  const endpoint =
    typeof json.endpoint === 'string' && json.endpoint.length > 0
      ? json.endpoint
      : typeof subscription.endpoint === 'string'
        ? subscription.endpoint
        : '';
  if (endpoint.length === 0) {
    return null;
  }
  if (json.keys === undefined || json.keys === null || typeof json.keys !== 'object') {
    return null;
  }
  const keys: Record<string, string> = {};
  for (const [name, value] of Object.entries(json.keys)) {
    if (typeof value !== 'string') {
      return null;
    }
    keys[name] = value;
  }
  const body: PushSubscriptionBody = { endpoint, keys };
  if (json.expirationTime !== undefined) {
    body.expirationTime = json.expirationTime;
  }
  return body;
}

/**
 * Wait for the active service worker, reuse an existing PushSubscription or
 * subscribe with the VAPID public key, then serialize it for POST.
 */
export async function ensureBrowserPushSubscription(
  publicKey: string,
  browser: PushBrowserEnvironment = currentPushBrowser(),
): Promise<PushSubscriptionOutcome> {
  const availability = getPushAvailability(browser);
  if (!availability.ok) {
    return { ok: false, reason: availability.reason };
  }
  try {
    const registration = await browser.serviceWorker!.ready;
    const manager = registration?.pushManager;
    if (
      manager === undefined ||
      manager === null ||
      typeof manager.getSubscription !== 'function' ||
      typeof manager.subscribe !== 'function'
    ) {
      return { ok: false, reason: 'unsupported' };
    }
    let subscription = await manager.getSubscription();
    if (subscription === null) {
      const applicationServerKey = urlBase64ToUint8Array(publicKey);
      subscription = await manager.subscribe({
        userVisibleOnly: true,
        applicationServerKey,
      });
    }
    const body = pushSubscriptionToBody(subscription);
    if (body === null) {
      return { ok: false, reason: 'invalid-subscription' };
    }
    return { ok: true, endpoint: body.endpoint, body };
  } catch {
    return { ok: false, reason: 'subscribe-failed' };
  }
}

/**
 * Existing browser subscription endpoint for unsubscribe matching. Never waits
 * forever for a service worker that was never registered when
 * `getRegistration()` is available.
 */
export async function getExistingBrowserPushEndpoint(
  browser: PushBrowserEnvironment = currentPushBrowser(),
): Promise<string | null> {
  if (browser.serviceWorker === undefined || !browser.pushManagerAvailable) {
    return null;
  }
  try {
    let registration: PushRegistrationLike | undefined;
    if (typeof browser.serviceWorker.getRegistration === 'function') {
      registration = await browser.serviceWorker.getRegistration();
    } else {
      registration = await browser.serviceWorker.ready;
    }
    const manager = registration?.pushManager;
    if (manager === undefined || manager === null) {
      return null;
    }
    const subscription = await manager.getSubscription();
    if (subscription === null || subscription === undefined) {
      return null;
    }
    const body = pushSubscriptionToBody(subscription);
    return body?.endpoint ?? (subscription.endpoint.length > 0 ? subscription.endpoint : null);
  } catch {
    return null;
  }
}
