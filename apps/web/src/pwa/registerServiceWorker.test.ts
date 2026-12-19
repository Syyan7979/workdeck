/**
 * Service-worker registration tests: predictable /sw.js registration in a
 * secure, supporting context; silent no-op when unsupported, insecure or
 * when registration throws/rejects; the app never blocks on it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerServiceWorker, SERVICE_WORKER_URL } from './registerServiceWorker';

const originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
const originalIsSecureContext = Object.getOwnPropertyDescriptor(window, 'isSecureContext');

function installServiceWorker(register: ReturnType<typeof vi.fn>): void {
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { register },
  });
}

beforeEach(() => {
  expect(SERVICE_WORKER_URL).toBe('/sw.js');
});

afterEach(() => {
  if (originalServiceWorker === undefined) {
    delete (navigator as unknown as Record<string, unknown>)['serviceWorker'];
  } else {
    Object.defineProperty(navigator, 'serviceWorker', originalServiceWorker);
  }
  if (originalIsSecureContext === undefined) {
    delete (window as unknown as Record<string, unknown>)['isSecureContext'];
  } else {
    Object.defineProperty(window, 'isSecureContext', originalIsSecureContext);
  }
  vi.restoreAllMocks();
});

describe('registerServiceWorker', () => {
  it('registers the fixed /sw.js scope URL when the browser supports service workers', async () => {
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
    const register = vi.fn(async () => ({}) as ServiceWorkerRegistration);
    installServiceWorker(register);
    registerServiceWorker();
    expect(register).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledWith('/sw.js');
    await Promise.resolve();
  });

  it('is a silent no-op without serviceWorker support or in an insecure context', () => {
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
    delete (navigator as unknown as Record<string, unknown>)['serviceWorker'];
    expect(() => registerServiceWorker()).not.toThrow();

    const register = vi.fn(async () => ({}) as ServiceWorkerRegistration);
    installServiceWorker(register);
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: false });
    expect(() => registerServiceWorker()).not.toThrow();
    expect(register).not.toHaveBeenCalled();
  });

  it('swallows synchronous throws and rejected registrations without blocking startup', async () => {
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
    installServiceWorker(
      vi.fn(() => {
        throw new Error('blocked');
      }),
    );
    expect(() => registerServiceWorker()).not.toThrow();

    const rejecting = vi.fn(() => Promise.reject(new Error('not allowed')));
    installServiceWorker(rejecting);
    expect(() => registerServiceWorker()).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();
    expect(rejecting).toHaveBeenCalledWith('/sw.js');
  });
});
