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

describe('binary helpers and artifact URLs', () => {
  it('sends CSRF on binary POSTs and returns blob metadata', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/auth/session') {
        return jsonResponse(200, { userId: 'u1', csrfToken: 'csrf-binary' });
      }
      if (url === '/api/v1/projects/p1/artifacts/download-zip') {
        return new Response(new Uint8Array([80, 75, 3, 4]), {
          status: 200,
          headers: {
            'content-type': 'application/zip',
            'content-disposition': 'attachment; filename="bundle.zip"',
          },
        });
      }
      return jsonResponse(404, {});
    });
    await api.fetchSession();

    const result = await api.apiFetchBlobResponse('/projects/p1/artifacts/download-zip', {
      method: 'POST',
      body: { artifactIds: ['a1'] },
    });

    expect(result?.contentType).toBe('application/zip');
    expect(result?.contentDisposition).toBe('attachment; filename="bundle.zip"');
    expect(new Uint8Array(await result!.blob.arrayBuffer())).toEqual(new Uint8Array([80, 75, 3, 4]));
    const [, init] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(init.credentials).toBe('same-origin');
    expect((init.headers as Record<string, string>)['x-csrf-token']).toBe('csrf-binary');
  });

  it('returns null for a 204 binary response and throws safe ApiError on failure', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(api.apiFetchBlob('/projects/p1/artifacts/a1/preview')).resolves.toBeNull();

    fetchMock.mockResolvedValue(
      jsonResponse(404, {
        error: {
          code: 'ARTIFACT_NOT_FOUND',
          message: 'Artifact not found.',
          retryable: false,
          requestId: 'req-a',
        },
      }),
    );
    let thrown: unknown;
    try {
      await api.apiFetchBlob('/projects/p1/artifacts/a1/download');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(api.ApiError);
    expect((thrown as ApiErrorInstance).code).toBe('ARTIFACT_NOT_FOUND');
    expect((thrown as ApiErrorInstance).message).toBe('Artifact not found.');
  });

  it('builds encoded authenticated download URLs and parses safe filenames', () => {
    expect(api.artifactDownloadUrl('p 1', 'a/1')).toBe('/api/v1/projects/p%201/artifacts/a%2F1/download');
    expect(api.filenameFromContentDisposition('attachment; filename="review.zip"')).toBe('review.zip');
    expect(api.filenameFromContentDisposition("attachment; filename*=UTF-8''my%20bundle.zip")).toBe(
      'my bundle.zip',
    );
    expect(api.filenameFromContentDisposition(null)).toBeNull();
  });
});
