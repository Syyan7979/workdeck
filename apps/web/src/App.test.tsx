/**
 * Router guard tests: unauthenticated visits to G2 routes land on /login;
 * authenticated visits render the real sessions landing. The G1
 * verification harness route is gone — /harness now falls through to the
 * wildcard redirect. The fetch stub is test infrastructure and exists only
 * in this file.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App';

(globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let fetchMock: ReturnType<typeof vi.fn>;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function renderApp(): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(<App />);
  });
}

/** Flushes the async session probe inside act. */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const unauthenticatedBody = {
  error: { code: 'AUTH_REQUIRED', message: 'Authentication required.', retryable: false, requestId: 'req-1' },
};

beforeEach(() => {
  fetchMock = vi.fn(async () => jsonResponse(401, unauthenticatedBody));
  vi.stubGlobal('fetch', fetchMock);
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
  vi.unstubAllGlobals();
  // Reset the jsdom location between tests.
  window.history.pushState({}, '', '/');
});

it('redirects an unauthenticated visit to / to /login', async () => {
  renderApp();
  await settle();

  expect(window.location.pathname).toBe('/login');
  expect(container?.querySelector('#wd-login-password')).not.toBeNull();
});

it('redirects an unauthenticated visit to /projects/:id to /login', async () => {
  window.history.pushState({}, '', '/projects/p1');
  renderApp();
  await settle();

  expect(window.location.pathname).toBe('/login');
  expect(window.location.search).toBe('?next=%2Fprojects%2Fp1');
  expect(container?.querySelector('#wd-login-password')).not.toBeNull();
});

it('preserves the deep-link query in the login next redirect', async () => {
  window.history.pushState({}, '', '/projects/p1?terminal=t2&event=e1');
  renderApp();
  await settle();

  expect(window.location.pathname).toBe('/login');
  expect(window.location.search).toBe(
    '?next=%2Fprojects%2Fp1%3Fterminal%3Dt2%26event%3De1',
  );
});

it('does not redirect on a 429 session probe and surfaces a retryable error instead', async () => {
  let probes = 0;
  fetchMock.mockImplementation(async (url: string) => {
    if (url === '/api/v1/auth/session') {
      probes += 1;
      if (probes === 1) {
        return jsonResponse(429, {
          error: {
            code: 'RATE_LIMITED',
            message: 'Rate limit exceeded; retry after 1 second.',
            retryable: true,
            requestId: 'req-429',
          },
        });
      }
      return jsonResponse(200, { userId: 'u1', csrfToken: 'csrf-1' });
    }
    return jsonResponse(404, {});
  });

  renderApp();
  await settle();

  expect(window.location.pathname).toBe('/');
  expect(container?.querySelector('#wd-login-password')).toBeNull();
  expect(container?.querySelector('[data-testid="wd-session-error"]')).not.toBeNull();

  const retry = container?.querySelector<HTMLButtonElement>('[data-testid="wd-session-retry"]');
  expect(retry).not.toBeNull();
  await act(async () => {
    retry?.click();
  });
  await settle();

  expect(probes).toBe(2);
  expect(container?.querySelector('[data-testid="wd-session-error"]')).toBeNull();
  expect(container?.querySelector('.home-head h1')?.textContent).toBe('Sessions');
});

it('does not redirect on a network session-probe failure and keeps the protected path', async () => {
  fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));

  window.history.pushState({}, '', '/projects/p1');
  renderApp();
  await settle();

  expect(window.location.pathname).toBe('/projects/p1');
  expect(container?.querySelector('#wd-login-password')).toBeNull();
  expect(container?.querySelector('[data-testid="wd-session-error"]')).not.toBeNull();
});

it('renders the G2 landing page for an authenticated visit to /', async () => {
  fetchMock.mockImplementation(async (url: string) => {
    if (url === '/api/v1/auth/session') {
      return jsonResponse(200, { userId: 'u1', csrfToken: 'csrf-1' });
    }
    return jsonResponse(404, {});
  });

  renderApp();
  await settle();

  expect(window.location.pathname).toBe('/');
  const heading = container?.querySelector('.home-head h1');
  expect(heading?.textContent).toBe('Sessions');
  expect(container?.querySelector('.brand')?.textContent).toContain('workdeck');
  // Production removes the prototype's demo label.
  expect(container?.querySelector('.demo-label')).toBeNull();
});

it('redirects /harness to / now that the G1 verification harness is gone', async () => {
  fetchMock.mockImplementation(async (url: string) => {
    if (url === '/api/v1/auth/session') {
      return jsonResponse(200, { userId: 'u1', csrfToken: 'csrf-1' });
    }
    return jsonResponse(404, {});
  });

  window.history.pushState({}, '', '/harness');
  renderApp();
  await settle();

  expect(window.location.pathname).toBe('/');
  const heading = container?.querySelector('.home-head h1');
  expect(heading?.textContent).toBe('Sessions');
});
