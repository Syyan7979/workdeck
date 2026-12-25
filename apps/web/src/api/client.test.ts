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

  it('shares one in-flight session probe between concurrent callers', async () => {
    let resolveResponse!: (response: Response) => void;
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveResponse = resolve;
        }),
    );

    const first = api.fetchSession();
    const second = api.fetchSession();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveResponse(jsonResponse(200, { userId: 'u1', csrfToken: 'csrf-single' }));
    const [firstSession, secondSession] = await Promise.all([first, second]);

    expect(firstSession).toEqual({ userId: 'u1', csrfToken: 'csrf-single' });
    expect(secondSession).toEqual(firstSession);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // The in-flight slot clears once settled so later probes run normally.
    fetchMock.mockResolvedValue(jsonResponse(200, { userId: 'u1', csrfToken: 'csrf-next' }));
    await expect(api.fetchSession()).resolves.toEqual({
      userId: 'u1',
      csrfToken: 'csrf-next',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('refreshes the session once and retries a CSRF 403 mutation', async () => {
    let sessionCalls = 0;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/auth/session') {
        sessionCalls += 1;
        return jsonResponse(200, {
          userId: 'u1',
          csrfToken: sessionCalls === 1 ? 'csrf-stale' : 'csrf-fresh',
        });
      }
      if (url === '/api/v1/projects' && init?.method === 'POST') {
        const token = (init.headers as Record<string, string>)['x-csrf-token'];
        if (token !== 'csrf-fresh') {
          return jsonResponse(403, {
            error: {
              code: 'FORBIDDEN',
              message: 'CSRF token missing or invalid.',
              retryable: false,
              requestId: 'req-csrf',
            },
          });
        }
        return jsonResponse(201, { ok: true });
      }
      return jsonResponse(404, {});
    });
    await api.fetchSession();

    await expect(
      api.apiFetch<unknown>('/projects', { method: 'POST', body: { name: 'p' } }),
    ).resolves.toEqual({ ok: true });

    expect(sessionCalls).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>;
    expect(calls[0]?.[0]).toBe('/api/v1/auth/session');
    expect((calls[1]?.[1].headers as Record<string, string>)['x-csrf-token']).toBe('csrf-stale');
    expect(calls[2]?.[0]).toBe('/api/v1/auth/session');
    expect((calls[3]?.[1].headers as Record<string, string>)['x-csrf-token']).toBe('csrf-fresh');
  });

  it('does not loop when the retried mutation still fails with a CSRF 403', async () => {
    let sessionCalls = 0;
    let postCalls = 0;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/auth/session') {
        sessionCalls += 1;
        return jsonResponse(200, { userId: 'u1', csrfToken: `csrf-${sessionCalls}` });
      }
      if (url === '/api/v1/projects' && init?.method === 'POST') {
        postCalls += 1;
        return jsonResponse(403, {
          error: {
            code: 'FORBIDDEN',
            message: 'CSRF token missing or invalid.',
            retryable: false,
            requestId: 'req-csrf',
          },
        });
      }
      return jsonResponse(404, {});
    });
    await api.fetchSession();

    await expect(
      api.apiFetch<unknown>('/projects', { method: 'POST', body: { name: 'p' } }),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    expect(postCalls).toBe(2);
    expect(sessionCalls).toBe(2);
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

describe('artifact root client helpers', () => {
  it('lists, creates, patches, deletes and refreshes roots with contract parsing', async () => {
    const root = {
      id: 'r 1',
      projectId: 'p1',
      terminalId: 't1',
      path: '/srv/artifacts',
      discoveryEnabled: true,
    };
    const operation = { id: 'op1', state: 'succeeded' };
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (url === '/api/v1/projects/p1/artifact-roots' && method === 'GET') {
        return jsonResponse(200, [root]);
      }
      if (url === '/api/v1/projects/p1/artifact-roots' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (body['terminalId'] === undefined) {
          return jsonResponse(201, {
            id: 'r-project',
            projectId: 'p1',
            terminalId: null,
            path: body['path'],
            discoveryEnabled: body['discoveryEnabled'],
          });
        }
        return jsonResponse(201, { ...root, id: 'r-terminal', ...body });
      }
      if (url === '/api/v1/projects/p1/artifact-roots/r%201' && method === 'PATCH') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse(200, { ...root, ...body });
      }
      if (url === '/api/v1/projects/p1/artifact-roots/r%201' && method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      if (url === '/api/v1/projects/p1/artifacts/refresh' && method === 'POST') {
        return jsonResponse(202, operation);
      }
      return jsonResponse(404, {});
    });

    await expect(api.listArtifactRoots('p1')).resolves.toEqual([root]);
    await expect(
      api.createArtifactRoot('p1', { path: '/srv/project', discoveryEnabled: true }),
    ).resolves.toEqual({
      id: 'r-project',
      projectId: 'p1',
      terminalId: null,
      path: '/srv/project',
      discoveryEnabled: true,
    });
    await expect(
      api.createArtifactRoot('p1', {
        terminalId: 't1',
        path: '/srv/terminal',
        discoveryEnabled: false,
      }),
    ).resolves.toMatchObject({ id: 'r-terminal', terminalId: 't1', path: '/srv/terminal' });
    await expect(
      api.patchArtifactRoot('p1', 'r 1', { path: '/srv/edited', discoveryEnabled: false }),
    ).resolves.toEqual({ ...root, path: '/srv/edited', discoveryEnabled: false });
    await expect(api.deleteArtifactRoot('p1', 'r 1')).resolves.toBeUndefined();
    await expect(api.refreshArtifacts('p1')).resolves.toEqual(operation);
    await expect(api.refreshArtifacts('p1', ['r 1'])).resolves.toEqual(operation);

    const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>;
    expect(calls[0]?.[0]).toBe('/api/v1/projects/p1/artifact-roots');
    expect(calls[0]?.[1].method).toBe('GET');
    expect(calls[1]?.[1].body).toBe(
      JSON.stringify({ path: '/srv/project', discoveryEnabled: true }),
    );
    expect(calls[2]?.[1].body).toBe(
      JSON.stringify({ terminalId: 't1', path: '/srv/terminal', discoveryEnabled: false }),
    );
    expect(calls[3]?.[0]).toBe('/api/v1/projects/p1/artifact-roots/r%201');
    expect(calls[3]?.[1].method).toBe('PATCH');
    expect(JSON.parse(String(calls[3]?.[1].body))).toEqual({
      path: '/srv/edited',
      discoveryEnabled: false,
    });
    expect(calls[4]?.[1].method).toBe('DELETE');
    expect(calls[5]?.[1].body).toBe('{}');
    expect(calls[6]?.[1].body).toBe(JSON.stringify({ rootIds: ['r 1'] }));
  });
});

describe('push subscription client helpers', () => {
  it('lists, creates and deletes push subscriptions with CSRF and contract parsing', async () => {
    const record = {
      id: 'sub/1',
      endpoint: 'https://push.example/subscription/one',
      createdAt: '2026-12-19T07:00:00.000Z',
    };
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (url === '/api/v1/auth/session') {
        return jsonResponse(200, { userId: 'u1', csrfToken: 'csrf-push' });
      }
      if (url === '/api/v1/push/public-key' && method === 'GET') {
        return jsonResponse(200, { publicKey: 'AQID' });
      }
      if (url === '/api/v1/push/subscriptions' && method === 'GET') {
        return jsonResponse(200, { items: [record] });
      }
      if (url === '/api/v1/push/subscriptions' && method === 'POST') {
        return jsonResponse(201, record);
      }
      if (url === '/api/v1/push/subscriptions/sub%2F1' && method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      return jsonResponse(404, {});
    });
    await api.fetchSession();

    await expect(api.fetchPushPublicKey()).resolves.toBe('AQID');
    await expect(api.listPushSubscriptions()).resolves.toEqual([record]);
    const body = {
      endpoint: 'https://push.example/subscription/one',
      expirationTime: null,
      keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
    };
    await expect(api.createPushSubscription(body)).resolves.toEqual(record);
    await expect(api.deletePushSubscription('sub/1')).resolves.toBeUndefined();

    const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>;
    expect(calls[1]?.[0]).toBe('/api/v1/push/public-key');
    expect(calls[2]?.[0]).toBe('/api/v1/push/subscriptions');
    expect(calls[2]?.[1].method).toBe('GET');
    expect(calls[3]?.[0]).toBe('/api/v1/push/subscriptions');
    expect(calls[3]?.[1].method).toBe('POST');
    expect(JSON.parse(String(calls[3]?.[1].body))).toEqual(body);
    expect((calls[3]?.[1].headers as Record<string, string>)['x-csrf-token']).toBe('csrf-push');
    expect(calls[4]?.[0]).toBe('/api/v1/push/subscriptions/sub%2F1');
    expect(calls[4]?.[1].method).toBe('DELETE');
    expect((calls[4]?.[1].headers as Record<string, string>)['x-csrf-token']).toBe('csrf-push');
  });

  it('surfaces PUSH_NOT_CONFIGURED and malformed responses safely without leaking data', async () => {
    let publicKeyConfigured = false;
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/push/public-key') {
        if (!publicKeyConfigured) {
          return jsonResponse(503, {
            error: {
              code: 'PUSH_NOT_CONFIGURED',
              message: 'Push notifications are not configured.',
              retryable: false,
              requestId: 'req-push',
            },
          });
        }
        return jsonResponse(200, { publicKey: 'AQID' });
      }
      if (url === '/api/v1/push/subscriptions') {
        return jsonResponse(200, { items: [{ id: 'x', endpoint: 'not-a-url', createdAt: '' }] });
      }
      return jsonResponse(404, {});
    });

    let thrown: unknown;
    try {
      await api.fetchPushPublicKey();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(api.ApiError);
    expect((thrown as ApiErrorInstance).code).toBe('PUSH_NOT_CONFIGURED');
    publicKeyConfigured = true;
    await expect(api.fetchPushPublicKey()).resolves.toBe('AQID');

    let malformed: unknown;
    try {
      await api.listPushSubscriptions();
    } catch (error) {
      malformed = error;
    }
    expect(malformed).toBeInstanceOf(api.ApiError);
    expect((malformed as ApiErrorInstance).code).toBe('INVALID_RESPONSE');
    expect((malformed as ApiErrorInstance).message).not.toContain('not-a-url');

    await expect(
      api.createPushSubscription({
        endpoint: 'not-a-url',
        keys: {},
      }),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
  });
});

describe('host reconnect client helper', () => {
  it('POSTs to /hosts/:id/reconnect with credentials and CSRF and returns the draft', async () => {
    const draft = {
      connectionId: 'draft-1',
      kind: 'ssh',
      state: 'challenges',
      challenges: [
        { challengeId: 'c1', kind: 'host_key_fingerprint', fingerprint: 'SHA256:abc' },
      ],
    };
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/auth/session') {
        return jsonResponse(200, { userId: 'u1', csrfToken: 'csrf-reconnect' });
      }
      if (url === '/api/v1/hosts/h%2Fssh/reconnect' && init?.method === 'POST') {
        return jsonResponse(200, draft);
      }
      return jsonResponse(404, {});
    });
    await api.fetchSession();

    await expect(api.reconnectHost('h/ssh')).resolves.toEqual(draft);

    const call = (fetchMock.mock.calls as unknown as Array<[string, RequestInit]>).find(
      ([url]) => url === '/api/v1/hosts/h%2Fssh/reconnect',
    );
    expect(call).toBeDefined();
    const init = call![1];
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('same-origin');
    expect((init.headers as Record<string, string>)['x-csrf-token']).toBe('csrf-reconnect');
    expect((init.headers as Record<string, string>)['content-type']).toBeUndefined();
    expect(init.body).toBeNull();
  });

  it('surfaces a safe reconnect ApiError with status, code, message and details', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(502, {
        error: {
          code: 'SSH_HOST_KEY_CHANGED',
          message: 'The host key changed; accept the new fingerprint explicitly to continue.',
          retryable: false,
          requestId: 'req-reconnect',
          details: {
            connectionId: 'draft-r',
            challenge: { challengeId: 'changed', kind: 'host_key_changed', fingerprint: 'SHA256:new' },
          },
        },
      }),
    );

    let thrown: unknown;
    try {
      await api.reconnectHost('h-ssh');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(api.ApiError);
    const reconnectError = thrown as ApiErrorInstance;
    expect(reconnectError.status).toBe(502);
    expect(reconnectError.code).toBe('SSH_HOST_KEY_CHANGED');
    expect(reconnectError.message).toBe(
      'The host key changed; accept the new fingerprint explicitly to continue.',
    );
    expect(reconnectError.details).toEqual({
      connectionId: 'draft-r',
      challenge: { challengeId: 'changed', kind: 'host_key_changed', fingerprint: 'SHA256:new' },
    });
  });
});

describe('host disconnect client helper', () => {
  it('POSTs without a body and accepts the 204 response', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/auth/session') return jsonResponse(200, { userId: 'u1', csrfToken: 'csrf-disconnect' });
      if (url === '/api/v1/hosts/h%2Fssh/disconnect' && init?.method === 'POST') return new Response(null, { status: 204 });
      return jsonResponse(404, {});
    });
    await api.fetchSession();
    await expect(api.disconnectHost('h/ssh')).resolves.toBeUndefined();
    const call = (fetchMock.mock.calls as unknown as Array<[string, RequestInit]>).find(
      ([url]) => url === '/api/v1/hosts/h%2Fssh/disconnect',
    );
    expect(call?.[1].method).toBe('POST');
    expect(call?.[1].body).toBeNull();
  });
});

describe('host target update client helper', () => {
  it('PATCHes /hosts/:id with only target fields, CSRF and returns the parsed host', async () => {
    const updated = {
      id: 'h/ssh',
      kind: 'ssh',
      label: 'ops@new.example.test',
      hostname: 'new.example.test',
      port: 2222,
      username: 'ops',
      authKind: 'agent',
      connection: 'disconnected',
      workdeckAccessEnabled: true,
    };
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/auth/session') {
        return jsonResponse(200, { userId: 'u1', csrfToken: 'csrf-host' });
      }
      if (url === '/api/v1/hosts/h%2Fssh' && init?.method === 'PATCH') {
        return jsonResponse(200, updated);
      }
      return jsonResponse(404, {});
    });
    await api.fetchSession();

    await expect(
      api.updateHost('h/ssh', {
        hostname: 'new.example.test',
        port: 2222,
        username: 'ops',
        authKind: 'agent',
      }),
    ).resolves.toEqual(updated);

    const call = (fetchMock.mock.calls as unknown as Array<[string, RequestInit]>).find(
      ([url]) => url === '/api/v1/hosts/h%2Fssh',
    );
    expect(call).toBeDefined();
    const init = call![1];
    expect(init.method).toBe('PATCH');
    expect(init.credentials).toBe('same-origin');
    expect((init.headers as Record<string, string>)['x-csrf-token']).toBe('csrf-host');
    expect((init.headers as Record<string, string>)['content-type']).toBe('application/json');
    expect(JSON.parse(String(init.body))).toEqual({
      hostname: 'new.example.test',
      port: 2222,
      username: 'ops',
      authKind: 'agent',
    });
  });

  it('rejects secret fields and invalid target values before any PATCH request', async () => {
    const patchWithSecret = {
      hostname: 'ssh.example.test',
      password: 'never-send-me',
    } as unknown as Parameters<typeof api.updateHost>[1];
    await expect(api.updateHost('h-ssh', patchWithSecret)).rejects.toMatchObject({
      name: 'ApiError',
      status: 400,
      code: 'VALIDATION_ERROR',
    });
    await expect(
      api.updateHost('h-ssh', { hostname: 'ssh.example.test', port: 70000 }),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
    await expect(api.updateHost('h-ssh', {})).rejects.toMatchObject({
      status: 400,
      code: 'VALIDATION_ERROR',
    });
    expect(
      (fetchMock.mock.calls as unknown as Array<[string]>).some(
        ([url]) => url === '/api/v1/hosts/h-ssh',
      ),
    ).toBe(false);
  });

  it('accepts a partial PATCH and surfaces safe server errors', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/hosts/h-ssh' && init?.method === 'PATCH') {
        return jsonResponse(400, {
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Port must be between 1 and 65535.',
            retryable: false,
            requestId: 'req-host',
            field: 'port',
          },
        });
      }
      return jsonResponse(404, {});
    });

    await expect(api.updateHost('h-ssh', { port: 2222 })).rejects.toMatchObject({
      status: 400,
      code: 'VALIDATION_ERROR',
      message: 'Port must be between 1 and 65535.',
      field: 'port',
    });
    const call = (fetchMock.mock.calls as unknown as Array<[string, RequestInit]>).find(
      ([url]) => url === '/api/v1/hosts/h-ssh',
    );
    expect(call).toBeDefined();
    expect(JSON.parse(String(call![1].body))).toEqual({ port: 2222 });
  });
});

describe('default unauthorized redirect', () => {
  it('redirects to /login preserving the current path and query', async () => {
    vi.resetModules();
    const assign = vi.fn();
    const fakeWindow = {
      location: {
        pathname: '/projects/p1',
        search: '?terminal=t2&event=e1',
      },
      fetch: fetchMock,
    };
    assign.mockImplementation(() => {});
    (fakeWindow.location as unknown as Record<string, unknown>)['assign'] = assign;
    vi.stubGlobal('window', fakeWindow);
    fetchMock.mockResolvedValue(
      jsonResponse(401, {
        error: {
          code: 'AUTH_REQUIRED',
          message: 'Authentication required.',
          retryable: false,
          requestId: 'req-1',
        },
      }),
    );
    const fresh = await import('./client');

    await expect(fresh.apiFetch<unknown[]>('/projects')).rejects.toBeInstanceOf(fresh.ApiError);
    expect(assign).toHaveBeenCalledWith(
      '/login?next=%2Fprojects%2Fp1%3Fterminal%3Dt2%26event%3De1',
    );
  });
});
