/**
 * PWA service-worker registration (G5). Manual registration replaces a
 * vite-plugin-pwa dependency so the lockfile stays shared and predictable.
 * The app works without it: unsupported/insecure contexts and registration
 * failures are ignored silently and never block startup. The service worker
 * itself lives at the fixed URL /sw.js in public/.
 */
export const SERVICE_WORKER_URL = '/sw.js';

export function registerServiceWorker(): void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return;
  }
  if (typeof window !== 'undefined' && window.isSecureContext === false) {
    return;
  }
  try {
    const registration = navigator.serviceWorker.register(SERVICE_WORKER_URL);
    if (registration !== undefined && typeof registration.catch === 'function') {
      // Registration is optional; never surface an unhandled rejection.
      void registration.catch(() => undefined);
    }
  } catch {
    // Some embedded browsers throw synchronously; keep the app running.
  }
}
