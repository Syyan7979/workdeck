/**
 * Draft host-connection tests that need NO sshd: local drafts are
 * immediately ready and bound to the local host row, drafts expire after
 * their TTL, ssh draft input is validated before any keyscan, and unknown
 * drafts answer honestly.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  authHeaders,
  buildApp,
  cleanupTestDir,
  makeTempDir,
  openSession,
  type AuthedSession,
  type TestApp,
} from './http.js';

describe('G3 draft host-connections without ssh', () => {
  let test: TestApp;
  let session: AuthedSession;
  let treeRoot: string;

  beforeAll(async () => {
    test = await buildApp();
    session = await openSession(test.app);
    treeRoot = makeTempDir('wd-draft-tree-');
    fs.mkdirSync(path.join(treeRoot, 'inner'));
  });

  afterAll(async () => {
    await test.app.close();
    cleanupTestDir(treeRoot);
    cleanupTestDir(test.dir);
  });

  async function post(body: unknown): Promise<{ statusCode: number; body: Record<string, unknown> }> {
    const response = await test.app.inject({
      method: 'POST',
      url: '/api/v1/host-connections',
      headers: authHeaders(session),
      payload: body as Record<string, unknown>,
    });
    return { statusCode: response.statusCode, body: response.json() as Record<string, unknown> };
  }

  it('makes a local draft immediately ready and bound to the local host', async () => {
    const { statusCode, body } = await post({ kind: 'local' });
    expect(statusCode).toBe(200);
    expect(body['state']).toBe('ready');
    const connectionId = body['connectionId'] as string;
    expect(connectionId).toBeTypeOf('string');
    const host = body['host'] as { kind: string; connection: string };
    expect(host.kind).toBe('local');
    expect(host.connection).toBe('connected');

    // The local draft browses like the local host (same shapes as G2).
    const listing = await test.app.inject({
      method: 'GET',
      url: `/api/v1/host-connections/${connectionId}/directories?path=${encodeURIComponent(treeRoot)}`,
      headers: { cookie: session.jar.header() },
    });
    expect(listing.statusCode).toBe(200);
    const listingBody = listing.json() as {
      canonicalPath: string;
      entries: Array<{ name: string; accessible: boolean }>;
    };
    expect(listingBody.canonicalPath).toBe(await fs.promises.realpath(treeRoot));
    expect(listingBody.entries.map((entry) => entry.name)).toEqual(['inner']);
    expect(listingBody.entries[0]?.accessible).toBe(true);

    // And probes with real local git state.
    const probe = await test.app.inject({
      method: 'POST',
      url: `/api/v1/host-connections/${connectionId}/probe-directory`,
      headers: authHeaders(session),
      payload: { path: treeRoot },
    });
    expect(probe.statusCode).toBe(200);
    const probeBody = probe.json() as { accessible: boolean; git: { isRepo: boolean } };
    expect(probeBody.accessible).toBe(true);
    expect(probeBody.git.isRepo).toBe(false);

    // A project can be created through the ready local draft.
    const project = await test.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: authHeaders(session),
      payload: { name: 'ViaLocalDraft', connectionId, rootPath: treeRoot },
    });
    expect(project.statusCode).toBe(201);
    expect((project.json() as { host: { kind: string } }).host.kind).toBe('local');
  });

  it('validates ssh draft input before any keyscan', async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ kind: 'bogus' }, 'kind'],
      [{}, 'kind'],
      [
        { kind: 'ssh', hostname: '127.0.0.1', port: 22, username: 'u', authKind: 'nope' },
        'authKind',
      ],
      [{ kind: 'ssh', hostname: 'host with spaces', authKind: 'key' }, 'hostname'],
      [{ kind: 'ssh', authKind: 'key' }, 'hostname'],
      [{ kind: 'ssh', hostname: 'x', port: 0, authKind: 'key' }, 'port'],
      [{ kind: 'ssh', hostname: 'x', port: 99999, authKind: 'key' }, 'port'],
    ];
    for (const [payload, field] of cases) {
      const { statusCode, body } = await post(payload);
      expect(statusCode).toBe(400);
      const error = (body as { error: { code: string; field?: string } }).error;
      expect(error.code).toBe('VALIDATION_ERROR');
      expect(error.field).toBe(field);
    }
  });

  it('answers unknown drafts honestly (404)', async () => {
    for (const attempt of [
      { method: 'GET', url: '/api/v1/host-connections/00000000-0000-0000-0000-000000000000/directories?path=/' },
      { method: 'DELETE', url: '/api/v1/host-connections/00000000-0000-0000-0000-000000000000' },
      {
        method: 'POST',
        url: '/api/v1/host-connections/00000000-0000-0000-0000-000000000000/challenges/00000000-0000-0000-0000-000000000000',
      },
    ]) {
      const response = await test.app.inject({
        method: attempt.method,
        url: attempt.url,
        headers: authHeaders(session),
        ...(attempt.method === 'POST' ? { payload: { accepted: true } } : {}),
      });
      expect(response.statusCode).toBe(404);
      expect((response.json() as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('expires drafts after their TTL', async () => {
    // A short-TTL app instance: the draft store is per-app and in-memory.
    const shortTtl = await buildApp({ draftTtlMs: 150 });
    try {
      const shortSession = await openSession(shortTtl.app);
      const { statusCode, body } = await postOn(shortTtl.app, shortSession, { kind: 'local' });
      expect(statusCode).toBe(200);
      const connectionId = body['connectionId'] as string;

      const listing = await shortTtl.app.inject({
        method: 'GET',
        url: `/api/v1/host-connections/${connectionId}/directories?path=/`,
        headers: { cookie: shortSession.jar.header() },
      });
      expect(listing.statusCode).toBe(200);

      await new Promise((resolve) => setTimeout(resolve, 400));

      const expired = await shortTtl.app.inject({
        method: 'GET',
        url: `/api/v1/host-connections/${connectionId}/directories?path=/`,
        headers: { cookie: shortSession.jar.header() },
      });
      expect(expired.statusCode).toBe(404);
      expect((expired.json() as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');

      // Expired drafts cannot create projects either.
      const project = await shortTtl.app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        headers: authHeaders(shortSession),
        payload: { name: 'TooLate', connectionId, rootPath: treeRoot },
      });
      expect(project.statusCode).toBe(400);
      expect((project.json() as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');
    } finally {
      await shortTtl.app.close();
      cleanupTestDir(shortTtl.dir);
    }
  });
});

async function postOn(
  app: TestApp['app'],
  session: AuthedSession,
  body: unknown,
): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/host-connections',
    headers: authHeaders(session),
    payload: body as Record<string, unknown>,
  });
  return { statusCode: response.statusCode, body: response.json() as Record<string, unknown> };
}
