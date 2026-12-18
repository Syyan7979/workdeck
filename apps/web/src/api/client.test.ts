/**
 * Fetch-wrapper tests: CSRF token flow and the 401 → /login redirect.
 * The fetch stub is test infrastructure and exists only in this file.
 */
import { beforeEach, afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import type * as clientModule from './client';

type Client = typeof clientModule;
type ApiErrorInstance = InstanceType<typeof clientModule.ApiError>;

let api: Client;
let fetchMock: Mock;
let unauthorized: Mock;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(async () => {
  vi.resetModules();
  fetchMock = vi.fn(async () => jsonResponse(204, {}));
  vi.stubGlobal('fetch', fetchMock);
  unauthorized = vi.fn();
  api = await import('./client');
  api.setUnauthorizedHandler(() => unauthorized());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('apiFetch', () => {
  it('sends same-origin credentials on plain GETs', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, []));

    await api.apiFetch<unknown[]>('/projects');

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/v1/projects');
    expect(init.credentials).toBe('same-origin');
    expect((init.headers as Record<string, string>)['x-csrf-token']).toBeUndefined();
  });

  it('replays the stored CSRF token on mutations', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/auth/session') {
        return jsonResponse(200, { userId: 'u1', csrfToken: 'csrf-1' });
      }
      return jsonResponse(201, {});
    });
    const session = await api.fetchSession();
    expect(session?.csrfToken).toBe('csrf-1');

    await api.apiFetch<unknown>('/projects', { method: 'POST', body: { name: 'p' } });

    const [, init] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers['x-csrf-token']).toBe('csrf-1');
    expect(headers['content-type']).toBe('application/json');
  });

  it('routes to /login on a 401 and forgets the CSRF token', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/auth/session') {
        return jsonResponse(200, { userId: 'u1', csrfToken: 'csrf-1' });
      }
      if (url === '/api/v1/projects' && (init?.method ?? 'GET') === 'GET') {
        return jsonResponse(401, {
          error: {
            code: 'AUTH_REQUIRED',
            message: 'Authentication required.',
            retryable: false,
            requestId: 'req-1',
          },
        });
      }
      return jsonResponse(200, {});
    });
    await api.fetchSession();

    let thrown: unknown;
    try {
      await api.apiFetch<unknown[]>('/projects');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(api.ApiError);
    expect((thrown as ApiErrorInstance).status).toBe(401);
    expect((thrown as ApiErrorInstance).code).toBe('AUTH_REQUIRED');
    expect(unauthorized).toHaveBeenCalledTimes(1);

    // The stale token must not be replayed after the session was rejected.
    await api.apiFetch<unknown>('/projects', { method: 'POST', body: {} });
    const [, init] = fetchMock.mock.calls[2] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>)['x-csrf-token']).toBeUndefined();
  });

  it('session probe observes 401 without redirecting', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(401, {
        error: { code: 'AUTH_REQUIRED', message: 'Authentication required.', retryable: false, requestId: 'req-2' },
      }),
    );

    const session = await api.fetchSession();

    expect(session).toBeNull();
    expect(unauthorized).not.toHaveBeenCalled();
  });

  it('login stores the session CSRF token after a successful login', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/auth/login') {
        expect(init?.method).toBe('POST');
        expect(init?.body).toBe(JSON.stringify({ password: 'hunter2' }));
        return jsonResponse(200, { userId: 'u1' });
      }
      if (url === '/api/v1/auth/session') {
        return jsonResponse(200, { userId: 'u1', csrfToken: 'csrf-login' });
      }
      return jsonResponse(200, {});
    });

    await api.login('hunter2');

    await api.apiFetch<unknown>('/projects', { method: 'POST', body: {} });
    const [, init] = fetchMock.mock.calls[2] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>)['x-csrf-token']).toBe('csrf-login');
  });
});
