import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { eq } from 'drizzle-orm';
import { generateVAPIDKeys } from 'web-push';
import { afterEach, describe, expect, it } from 'vitest';
import { createDatabase, hosts, projects, terminals, pushSubscriptions as pushSubscriptionsTable } from '@workdeck/database';
import type { Activity, PushSubscriptionRecord, RuntimeActivityEvent } from '@workdeck/shared';
import { createApp } from '../app.js';
import { createSessionValue } from './auth.js';
import {
  INITIAL_PASSWORD,
  SESSION_SECRET,
  authHeaders,
  cleanupTestDir,
  expectErrorBody,
  makeTempDir,
  openSession,
  type AuthedSession,
} from '../ssh-harness/http.js';
import {
  createWebPushSender,
  resolveVapidConfig,
  type PushSendTarget,
  type PushSender,
  type VapidConfig,
  type VapidInput,
} from './push.js';

const generatedVapid = generateVAPIDKeys();
const VAPID: VapidConfig = {
  publicKey: generatedVapid.publicKey,
  privateKey: generatedVapid.privateKey,
  subject: 'mailto:workdeck-test@example.com',
};

interface Ctx {
  app: FastifyInstance;
  dir: string;
  dbPath: string;
  session: AuthedSession;
  projectId: string;
  terminalId: string;
}

const contexts: Ctx[] = [];
const httpsServers: https.Server[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) {
    await ctx.app.pushService.flush();
    await ctx.app.close();
    cleanupTestDir(ctx.dir);
  }
  for (const server of httpsServers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function seedProject(dbPath: string, name = 'Push Project'): { projectId: string; terminalId: string } {
  const database = createDatabase(dbPath);
  try {
    const host = database.db.select().from(hosts).get();
    if (host === undefined) throw new Error('local host row missing');
    const projectId = randomUUID();
    const terminalId = randomUUID();
    const now = new Date().toISOString();
    database.db
      .insert(projects)
      .values({
        id: projectId,
        hostId: host.id,
        name,
        rootPath: '/tmp/opencode/push-project-root',
        canonicalRepoId: null,
        tmuxNamespace: `wd-${projectId}`,
        selectedTerminalId: null,
        lifecycle: 'active',
        createdAt: now,
        updatedAt: now,
        lastOpenedAt: null,
      })
      .run();
    database.db
      .insert(terminals)
      .values({
        id: terminalId,
        projectId,
        name: 'Runtime',
        directoryMode: 'root',
        cwd: '/tmp/opencode',
        worktreeId: null,
        branch: null,
        baseRef: null,
        runtime: 'claude',
        startupCommand: null,
        tmuxSessionName: `wd-t-${terminalId}`,
        fontPx: 14,
        desiredState: 'stopped',
        lifecycle: 'stopped',
        createdAt: now,
        updatedAt: now,
        exitedAt: null,
      })
      .run();
    return { projectId, terminalId };
  } finally {
    database.sqlite.close();
  }
}

async function buildCtx(
  options: { vapid?: VapidInput; sender?: PushSender; seed?: boolean } = {},
): Promise<Ctx> {
  const dir = makeTempDir('workdeck-push-test-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dir, 'workdeck.sqlite');
  const app = await createApp({
    logger: false,
    dbPath,
    dataDir,
    sessionSecret: SESSION_SECRET,
    initialPassword: INITIAL_PASSWORD,
    rateLimitMax: 100_000,
    ...(options.vapid !== undefined ? { vapid: options.vapid } : {}),
    ...(options.sender !== undefined ? { pushSender: options.sender } : {}),
  });
  const session = await openSession(app);
  const seeded = options.seed === false
    ? { projectId: '', terminalId: '' }
    : seedProject(dbPath);
  const ctx: Ctx = { app, dir, dbPath, session, ...seeded };
  contexts.push(ctx);
  return ctx;
}

async function inject(
  ctx: Ctx,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: unknown,
  session: AuthedSession = ctx.session,
  headers: Record<string, string> = {},
): Promise<LightMyRequestResponse> {
  return ctx.app.inject({
    method,
    url,
    headers: { ...authHeaders(session), ...headers },
    ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
  });
}

interface BrowserSubscription {
  endpoint: string;
  expirationTime: null;
  keys: { p256dh: string; auth: string };
}

function makeSubscription(endpoint: string): BrowserSubscription {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    endpoint,
    expirationTime: null,
    keys: {
      p256dh: ecdh.getPublicKey().toString('base64url'),
      auth: randomBytes(16).toString('base64url'),
    },
  };
}

async function subscribe(
  ctx: Ctx,
  endpoint: string,
  override?: BrowserSubscription,
): Promise<{ body: BrowserSubscription; record: PushSubscriptionRecord }> {
  const body = override ?? makeSubscription(endpoint);
  const response = await inject(ctx, 'POST', '/api/v1/push/subscriptions', body);
  expect(response.statusCode, response.body).toBe(201);
  return { body, record: response.json() as PushSubscriptionRecord };
}

interface SentPush {
  target: PushSendTarget;
  payload: string;
  json: Record<string, unknown>;
}

function recordingSender(
  onSend?: (target: PushSendTarget, attemptIndex: number) => void | Promise<void>,
): { sender: PushSender; sent: SentPush[] } {
  const sent: SentPush[] = [];
  const sender: PushSender = {
    async send(target, payload) {
      sent.push({
        target: { endpoint: target.endpoint, keys: { ...target.keys } },
        payload,
        json: JSON.parse(payload) as Record<string, unknown>,
      });
      if (onSend !== undefined) await onSend(target, sent.length - 1);
    },
  };
  return { sender, sent };
}

function runtimeEvent(eventId: string, title: string, detail?: string): RuntimeActivityEvent {
  return {
    schemaVersion: 1,
    eventId,
    eventType: 'needs_input',
    occurredAt: new Date().toISOString(),
    runtimeSessionId: 'runtime-session',
    sourceEvent: 'test',
    title,
    ...(detail === undefined ? {} : { detail }),
  };
}

async function flush(ctx: Ctx): Promise<void> {
  await ctx.app.pushService.flush();
}

async function openSecondUserSession(
  app: FastifyInstance,
  userId: string,
): Promise<{ cookie: string; csrfToken: string }> {
  const exp = Math.floor((Date.now() + 60 * 60 * 1000) / 1000);
  const sessionValue = createSessionValue(SESSION_SECRET, userId, exp);
  const cookies = new Map<string, string>([['wd_session', sessionValue]]);
  const response = await app.inject({
    method: 'GET',
    url: '/api/v1/auth/session',
    headers: { cookie: `wd_session=${sessionValue}` },
  });
  expect(response.statusCode).toBe(200);
  for (const cookie of response.cookies) cookies.set(cookie.name, cookie.value);
  const cookieHeader = [...cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
  return { cookie: cookieHeader, csrfToken: response.json<{ csrfToken: string }>().csrfToken };
}

describe('push configuration, auth and validation', () => {
  it('returns 503 PUSH_NOT_CONFIGURED for missing or invalid VAPID keys and never fakes a key', async () => {
    const missing = await buildCtx({ vapid: {}, seed: false });
    expectErrorBody(
      await inject(missing, 'GET', '/api/v1/push/public-key'),
      503,
      'PUSH_NOT_CONFIGURED',
    );
    expectErrorBody(
      await inject(missing, 'GET', '/api/v1/push/subscriptions'),
      503,
      'PUSH_NOT_CONFIGURED',
    );
    expectErrorBody(
      await inject(
        missing,
        'POST',
        '/api/v1/push/subscriptions',
        makeSubscription('https://push.example/sub/device'),
      ),
      503,
      'PUSH_NOT_CONFIGURED',
    );
    expectErrorBody(
      await inject(missing, 'DELETE', '/api/v1/push/subscriptions/unknown'),
      503,
      'PUSH_NOT_CONFIGURED',
    );

    const invalid = await buildCtx({
      vapid: { publicKey: 'not-a-valid-key', privateKey: 'not-a-valid-key' },
      seed: false,
    });
    expectErrorBody(
      await inject(invalid, 'GET', '/api/v1/push/public-key'),
      503,
      'PUSH_NOT_CONFIGURED',
    );

    const mismatched = await buildCtx({
      vapid: {
        publicKey: generatedVapid.publicKey,
        privateKey: generateVAPIDKeys().privateKey,
      },
      seed: false,
    });
    expectErrorBody(
      await inject(mismatched, 'GET', '/api/v1/push/public-key'),
      503,
      'PUSH_NOT_CONFIGURED',
    );
    expect(resolveVapidConfig({ publicKey: 'x', privateKey: 'y', subject: 'http://bad' })).toBeNull();

    // A malformed VAPID subject is also treated as not configured.
    expectErrorBody(
      await inject(
        await buildCtx({ vapid: { ...VAPID, subject: 'http://not-allowed.example' }, seed: false }),
        'GET',
        '/api/v1/push/public-key',
      ),
      503,
      'PUSH_NOT_CONFIGURED',
    );
  });

  it('requires authentication and CSRF, returns the configured public key, and validates endpoint/keys', async () => {
    const ctx = await buildCtx({ vapid: VAPID, seed: false });
    const publicKey = await inject(ctx, 'GET', '/api/v1/push/public-key');
    expect(publicKey.statusCode).toBe(200);
    expect(publicKey.json()).toEqual({ publicKey: VAPID.publicKey });

    for (const [method, url, payload] of [
      ['GET', '/api/v1/push/public-key', undefined],
      ['GET', '/api/v1/push/subscriptions', undefined],
      ['POST', '/api/v1/push/subscriptions', makeSubscription('https://push.example/sub/device')],
      ['DELETE', '/api/v1/push/subscriptions/unknown', undefined],
    ] as const) {
      const anonymous = await ctx.app.inject({
        method,
        url,
        ...(payload !== undefined ? { payload: payload as unknown as Record<string, unknown> } : {}),
      });
      expectErrorBody(anonymous, 401, 'AUTH_REQUIRED');
    }

    const noCsrfSubscribe = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/push/subscriptions',
      headers: authHeaders(ctx.session, { csrf: false }),
      payload: makeSubscription('https://push.example/sub/device') as unknown as Record<string, unknown>,
    });
    expectErrorBody(noCsrfSubscribe, 403, 'FORBIDDEN');
    const noCsrfDelete = await ctx.app.inject({
      method: 'DELETE',
      url: '/api/v1/push/subscriptions/unknown',
      headers: authHeaders(ctx.session, { csrf: false }),
    });
    expectErrorBody(noCsrfDelete, 403, 'FORBIDDEN');

    const valid = makeSubscription('https://push.example/sub/device');
    expectErrorBody(
      await inject(ctx, 'POST', '/api/v1/push/subscriptions', { endpoint: valid.endpoint, keys: {} }),
      400,
      'VALIDATION_ERROR',
    );
    expectErrorBody(
      await inject(ctx, 'POST', '/api/v1/push/subscriptions', {
        endpoint: valid.endpoint,
        keys: { p256dh: valid.keys.p256dh },
      }),
      400,
      'VALIDATION_ERROR',
    );
    expectErrorBody(
      await inject(ctx, 'POST', '/api/v1/push/subscriptions', {
        ...valid,
        keys: { ...valid.keys, auth: 'short' },
      }),
      400,
      'VALIDATION_ERROR',
    );
    expectErrorBody(
      await inject(ctx, 'POST', '/api/v1/push/subscriptions', {
        ...valid,
        keys: { ...valid.keys, p256dh: 'zzzz' },
      }),
      400,
      'VALIDATION_ERROR',
    );
    expectErrorBody(
      await inject(ctx, 'POST', '/api/v1/push/subscriptions', {
        ...valid,
        endpoint: 'http://push.example/sub/device',
      }),
      400,
      'VALIDATION_ERROR',
    );
    expectErrorBody(
      await inject(ctx, 'POST', '/api/v1/push/subscriptions', {
        ...valid,
        endpoint: 'https://push.example/sub/' + 'x'.repeat(2050),
      }),
      400,
      'VALIDATION_ERROR',
    );

    const list = await inject(ctx, 'GET', '/api/v1/push/subscriptions');
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual({ items: [] });
  });
});

describe('push subscription lifecycle, encryption at rest and ownership', () => {
  it('stores encrypted keys, hides keys from responses, upserts same user and enforces ownership', async () => {
    const ctx = await buildCtx({ vapid: VAPID, seed: false });
    const endpoint = 'https://push.example/sub/device-a';
    const first = await subscribe(ctx, endpoint);
    expect(first.record).toMatchObject({ endpoint });
    expect(Object.keys(first.record).sort()).toEqual(['createdAt', 'endpoint', 'id']);
    expect(first.record.id.length).toBeGreaterThan(0);
    expect(typeof first.record.createdAt).toBe('string');

    // The encrypted column never stores plaintext keys and decrypts only via the service.
    const database = createDatabase(ctx.dbPath);
    let stored: typeof pushSubscriptionsTable.$inferSelect | undefined;
    try {
      stored = database.db.select().from(pushSubscriptionsTable).get();
    } finally {
      database.sqlite.close();
    }
    expect(stored).toBeDefined();
    expect(stored!.userId).toBe(ctx.session.userId);
    expect(stored!.revokedAt).toBeNull();
    expect(stored!.keysEncrypted).toBeTypeOf('string');
    expect(stored!.keysEncrypted).not.toContain(first.body.keys.p256dh);
    expect(stored!.keysEncrypted).not.toContain(first.body.keys.auth);
    expect(stored!.keysEncrypted).not.toContain('p256dh');
    expect(stored!.keysEncrypted!.startsWith('v1:')).toBe(true);
    expect(ctx.app.pushService.decryptKeys(stored!.keysEncrypted!)).toEqual(first.body.keys);

    const list = await inject(ctx, 'GET', '/api/v1/push/subscriptions');
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual({ items: [first.record] });
    expect(list.body).not.toContain(first.body.keys.p256dh);
    expect(list.body).not.toContain(first.body.keys.auth);

    // Same user + same endpoint: returns the existing row id and refreshes encrypted keys.
    const rotated = makeSubscription(endpoint);
    const again = await subscribe(ctx, endpoint, rotated);
    expect(again.record.id).toBe(first.record.id);
    expect(again.record.createdAt).toBe(first.record.createdAt);
    const afterUpsert = await inject(ctx, 'GET', '/api/v1/push/subscriptions');
    expect((afterUpsert.json() as { items: PushSubscriptionRecord[] }).items).toHaveLength(1);
    const databaseAgain = createDatabase(ctx.dbPath);
    try {
      const updated = databaseAgain.db.select().from(pushSubscriptionsTable).get();
      expect(updated?.keysEncrypted).not.toContain(rotated.keys.p256dh);
      expect(ctx.app.pushService.decryptKeys(updated!.keysEncrypted!)).toEqual(rotated.keys);
    } finally {
      databaseAgain.sqlite.close();
    }

    // Another authenticated user cannot see, steal (same endpoint) or delete it.
    const other = await openSecondUserSession(ctx.app, 'other-user-id');
    const otherHeaders = { cookie: other.cookie, 'x-csrf-token': other.csrfToken };
    const otherList = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/push/subscriptions',
      headers: { cookie: other.cookie },
    });
    expect(otherList.statusCode).toBe(200);
    expect(otherList.json()).toEqual({ items: [] });

    const hijack = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/push/subscriptions',
      headers: otherHeaders,
      payload: makeSubscription(endpoint) as unknown as Record<string, unknown>,
    });
    expectErrorBody(hijack, 403, 'FORBIDDEN');
    const foreignDelete = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/v1/push/subscriptions/${first.record.id}`,
      headers: otherHeaders,
    });
    expectErrorBody(foreignDelete, 404, 'PUSH_SUBSCRIPTION_NOT_FOUND');
    expect(foreignDelete.body).not.toContain(endpoint);

    const stillThere = await inject(ctx, 'GET', '/api/v1/push/subscriptions');
    expect((stillThere.json() as { items: PushSubscriptionRecord[] }).items).toHaveLength(1);

    // Owner unsubscribe -> 204, list empty, repeat -> 404.
    const deleted = await inject(ctx, 'DELETE', `/api/v1/push/subscriptions/${first.record.id}`);
    expect(deleted.statusCode).toBe(204);
    expect(deleted.body).toBe('');
    const empty = await inject(ctx, 'GET', '/api/v1/push/subscriptions');
    expect(empty.json()).toEqual({ items: [] });
    expectErrorBody(
      await inject(ctx, 'DELETE', `/api/v1/push/subscriptions/${first.record.id}`),
      404,
      'PUSH_SUBSCRIPTION_NOT_FOUND',
    );

    // Owner may also delete an already-revoked row (e.g. after a push-service 410).
    const second = await subscribe(ctx, 'https://push.example/sub/device-b');
    const dbMark = createDatabase(ctx.dbPath);
    try {
      dbMark.db
        .update(pushSubscriptionsTable)
        .set({ revokedAt: new Date().toISOString() })
        .run();
    } finally {
      dbMark.sqlite.close();
    }
    const hidden = await inject(ctx, 'GET', '/api/v1/push/subscriptions');
    expect(hidden.json()).toEqual({ items: [] });
    const deleteRevoked = await inject(ctx, 'DELETE', `/api/v1/push/subscriptions/${second.record.id}`);
    expect(deleteRevoked.statusCode).toBe(204);
  });

  it('requires an active subscription to enable push and allows disabling unconditionally', async () => {
    const ctx = await buildCtx({ vapid: VAPID, seed: false });
    expectErrorBody(
      await inject(ctx, 'PATCH', '/api/v1/preferences', { pushEnabled: true, version: 1 }),
      409,
      'PUSH_SUBSCRIPTION_REQUIRED',
    );
    const afterRejected = await inject(ctx, 'GET', '/api/v1/preferences');
    expect(afterRejected.json()).toEqual({ sounds: true, pushEnabled: false, version: 1 });

    const disabled = await inject(ctx, 'PATCH', '/api/v1/preferences', {
      pushEnabled: false,
      version: 1,
    });
    expect(disabled.statusCode).toBe(200);
    expect(disabled.json()).toEqual({ sounds: true, pushEnabled: false, version: 2 });

    const sub = await subscribe(ctx, 'https://push.example/sub/device');
    const enabled = await inject(ctx, 'PATCH', '/api/v1/preferences', {
      pushEnabled: true,
      version: 2,
    });
    expect(enabled.statusCode).toBe(200);
    expect(enabled.json()).toEqual({ sounds: true, pushEnabled: true, version: 3 });

    // A revoked subscription is not active.
    const database = createDatabase(ctx.dbPath);
    try {
      database.db
        .update(pushSubscriptionsTable)
        .set({ revokedAt: new Date().toISOString() })
        .where(eq(pushSubscriptionsTable.id, sub.record.id))
        .run();
    } finally {
      database.sqlite.close();
    }
    const disableAgain = await inject(ctx, 'PATCH', '/api/v1/preferences', {
      pushEnabled: false,
      version: 3,
    });
    expect(disableAgain.statusCode).toBe(200);
    expect(disableAgain.json()).toEqual({ sounds: true, pushEnabled: false, version: 4 });
    expectErrorBody(
      await inject(ctx, 'PATCH', '/api/v1/preferences', { pushEnabled: true, version: 4 }),
      409,
      'PUSH_SUBSCRIPTION_REQUIRED',
    );
    const finalPrefs = await inject(ctx, 'GET', '/api/v1/preferences');
    expect(finalPrefs.json()).toEqual({ sounds: true, pushEnabled: false, version: 4 });
  });
});

describe('push delivery for newly persisted activity', () => {
  it('delivers to every active device with contract payload/URLs and skips disabled/duplicate/read/unsubscribed cases', async () => {
    const recording = recordingSender();
    const ctx = await buildCtx({ vapid: VAPID, sender: recording.sender });
    const deviceA = await subscribe(ctx, 'https://push.example/sub/device-a');
    const deviceB = await subscribe(ctx, 'https://push.example/sub/device-b');
    const enabled = await inject(ctx, 'PATCH', '/api/v1/preferences', {
      pushEnabled: true,
      version: 1,
    });
    expect(enabled.statusCode).toBe(200);

    const generation = 'generation-push';
    ctx.app.runtimeActivity.registerInstance({
      projectId: ctx.projectId,
      terminalId: ctx.terminalId,
      runtime: 'claude',
      generation,
    });
    expect(
      await ctx.app.runtimeActivity.ingest({
        terminalId: ctx.terminalId,
        generation,
        event: runtimeEvent('event-1', 'Needs input', 'Please\u0000 approve\n now'),
      }),
    ).toBe(true);
    await flush(ctx);

    expect(recording.sent).toHaveLength(2);
    const activityList = await inject(
      ctx,
      'GET',
      `/api/v1/projects/${ctx.projectId}/activity?unread=true`,
    );
    expect(activityList.statusCode).toBe(200);
    const activities = activityList.json<{ items: Activity[]; unreadCount: number }>();
    expect(activities.unreadCount).toBe(1);
    const runtimeActivity = activities.items[0]!;
    expect(runtimeActivity.kind).toBe('needs_input');

    const byEndpoint = new Map(recording.sent.map((entry) => [entry.target.endpoint, entry]));
    expect(new Set(byEndpoint.keys())).toEqual(
      new Set(['https://push.example/sub/device-a', 'https://push.example/sub/device-b']),
    );
    expect(byEndpoint.get('https://push.example/sub/device-a')!.target.keys).toEqual(deviceA.body.keys);
    expect(byEndpoint.get('https://push.example/sub/device-b')!.target.keys).toEqual(deviceB.body.keys);
    for (const entry of recording.sent) {
      expect(entry.json).toEqual({
        title: 'Needs input',
        body: 'Please approve now',
        url: `/projects/${ctx.projectId}?terminal=${ctx.terminalId}&event=${runtimeActivity.id}`,
        tag: runtimeActivity.id,
        projectId: ctx.projectId,
        terminalId: ctx.terminalId,
        eventId: runtimeActivity.id,
        kind: 'needs_input',
      });
    }

    // Duplicate runtime ingestion never persists a new row and never pushes.
    expect(
      await ctx.app.runtimeActivity.ingest({
        terminalId: ctx.terminalId,
        generation,
        event: runtimeEvent('event-1', 'Needs input'),
      }),
    ).toBe(false);
    await flush(ctx);
    expect(recording.sent).toHaveLength(2);

    // Read updates and read-all never push.
    const markRead = await inject(
      ctx,
      'PATCH',
      `/api/v1/projects/${ctx.projectId}/activity/${runtimeActivity.id}`,
      { read: true },
    );
    expect(markRead.statusCode).toBe(200);
    const readAll = await inject(ctx, 'POST', `/api/v1/projects/${ctx.projectId}/activity/read-all`, {
      through: new Date().toISOString(),
    });
    expect(readAll.statusCode).toBe(200);
    await flush(ctx);
    expect(recording.sent).toHaveLength(2);

    // Artifact activity (deduped by its publisher) still pushes when newly persisted.
    const artifactActivity = ctx.app.activityPublisher.publishActivity({
      projectId: ctx.projectId,
      terminalId: ctx.terminalId,
      kind: 'artifacts_available',
      title: 'Artifacts available',
      detail: '1 artifact available: report.pdf',
      source: 'artifact',
      dedupeKey: 'artifacts_available:push-test:1',
    });
    expect(artifactActivity).not.toBeNull();
    await flush(ctx);
    expect(recording.sent).toHaveLength(4);
    for (const entry of recording.sent.slice(-2)) {
      expect(entry.json).toEqual({
        title: 'Artifacts available',
        body: '1 artifact available: report.pdf',
        url: `/projects/${ctx.projectId}?artifact=${ctx.terminalId}&event=${artifactActivity!.id}`,
        tag: artifactActivity!.id,
        projectId: ctx.projectId,
        terminalId: ctx.terminalId,
        eventId: artifactActivity!.id,
        kind: 'artifacts_available',
      });
    }

    const duplicateArtifact = ctx.app.activityPublisher.publishActivity({
      projectId: ctx.projectId,
      terminalId: ctx.terminalId,
      kind: 'artifacts_available',
      title: 'Artifacts available',
      detail: '1 artifact available: report.pdf',
      source: 'artifact',
      dedupeKey: 'artifacts_available:push-test:1',
    });
    expect(duplicateArtifact).toBeNull();
    await flush(ctx);
    expect(recording.sent).toHaveLength(4);

    // Project-level artifact activity uses ?artifact=all and terminalId null.
    const projectArtifact = ctx.app.activityPublisher.publishActivity({
      projectId: ctx.projectId,
      terminalId: null,
      kind: 'artifacts_available',
      title: 'Artifacts available',
      detail: '2 artifacts available',
      source: 'artifact',
      dedupeKey: 'artifacts_available:push-test:2',
    });
    expect(projectArtifact).not.toBeNull();
    await flush(ctx);
    expect(recording.sent).toHaveLength(6);
    for (const entry of recording.sent.slice(-2)) {
      expect(entry.json).toEqual({
        title: 'Artifacts available',
        body: '2 artifacts available',
        url: `/projects/${ctx.projectId}?artifact=all&event=${projectArtifact!.id}`,
        tag: projectArtifact!.id,
        projectId: ctx.projectId,
        terminalId: null,
        eventId: projectArtifact!.id,
        kind: 'artifacts_available',
      });
    }

    // Ordinary project-level activity omits the terminal query parameter.
    const projectNotice = ctx.app.activityPublisher.publishActivity({
      projectId: ctx.projectId,
      terminalId: null,
      kind: 'project_notice',
      title: 'Project notice',
      source: 'test',
      dedupeKey: 'project_notice:push-test:1',
    });
    expect(projectNotice).not.toBeNull();
    await flush(ctx);
    expect(recording.sent).toHaveLength(8);
    for (const entry of recording.sent.slice(-2)) {
      expect(entry.json).toEqual({
        title: 'Project notice',
        body: 'Push Project',
        url: `/projects/${ctx.projectId}?event=${projectNotice!.id}`,
        tag: projectNotice!.id,
        projectId: ctx.projectId,
        terminalId: null,
        eventId: projectNotice!.id,
        kind: 'project_notice',
      });
    }

    // Disabled preference suppresses delivery.
    const disabled = await inject(ctx, 'PATCH', '/api/v1/preferences', {
      pushEnabled: false,
      version: 2,
    });
    expect(disabled.statusCode).toBe(200);
    expect(
      ctx.app.activityPublisher.publishActivity({
        projectId: ctx.projectId,
        terminalId: ctx.terminalId,
        kind: 'needs_input',
        title: 'While disabled',
        source: 'test',
        dedupeKey: 'disabled:push-test:1',
      }),
    ).not.toBeNull();
    await flush(ctx);
    expect(recording.sent).toHaveLength(8);

    const reenabled = await inject(ctx, 'PATCH', '/api/v1/preferences', {
      pushEnabled: true,
      version: 3,
    });
    expect(reenabled.statusCode).toBe(200);

    // Unsubscribing device A leaves only device B receiving.
    const deleteA = await inject(
      ctx,
      'DELETE',
      `/api/v1/push/subscriptions/${deviceA.record.id}`,
    );
    expect(deleteA.statusCode).toBe(204);
    expect(
      ctx.app.activityPublisher.publishActivity({
        projectId: ctx.projectId,
        terminalId: ctx.terminalId,
        kind: 'needs_input',
        title: 'One device left',
        source: 'test',
        dedupeKey: 'one-device:push-test:1',
      }),
    ).not.toBeNull();
    await flush(ctx);
    expect(recording.sent).toHaveLength(9);
    expect(recording.sent[8]!.target.endpoint).toBe('https://push.example/sub/device-b');
  });

  it('sends nothing without subscriptions and revokes on 404/410 without breaking ingestion or other failures', async () => {
    const attempts = new Map<string, number>();
    const mode = { fail500: true };
    const recording = recordingSender((target) => {
      attempts.set(target.endpoint, (attempts.get(target.endpoint) ?? 0) + 1);
      if (target.endpoint.endsWith('/gone')) {
        throw Object.assign(new Error('push revoked'), { statusCode: 410 });
      }
      if (target.endpoint.endsWith('/missing')) {
        throw Object.assign(new Error('push missing'), { statusCode: 404 });
      }
      if (target.endpoint.endsWith('/error') && mode.fail500) {
        throw Object.assign(new Error('push unavailable'), { statusCode: 500 });
      }
    });
    const ctx = await buildCtx({ vapid: VAPID, sender: recording.sender });

    // No subscriptions yet: even if preference enable were impossible, publishing sends nothing.
    expect(
      ctx.app.activityPublisher.publishActivity({
        projectId: ctx.projectId,
        terminalId: ctx.terminalId,
        kind: 'needs_input',
        title: 'No subscriptions yet',
        source: 'test',
        dedupeKey: 'no-subs:push-test:1',
      }),
    ).not.toBeNull();
    await flush(ctx);
    expect(recording.sent).toHaveLength(0);

    const gone = await subscribe(ctx, 'https://push.example/sub/gone');
    const missing = await subscribe(ctx, 'https://push.example/sub/missing');
    const error = await subscribe(ctx, 'https://push.example/sub/error');
    const ok = await subscribe(ctx, 'https://push.example/sub/ok');
    expect((await inject(ctx, 'PATCH', '/api/v1/preferences', { pushEnabled: true, version: 1 })).statusCode).toBe(200);

    // Runtime ingestion while a sender fails must still persist and return true.
    ctx.app.runtimeActivity.registerInstance({
      projectId: ctx.projectId,
      terminalId: ctx.terminalId,
      runtime: 'claude',
      generation: 'generation-failures',
    });
    expect(
      await ctx.app.runtimeActivity.ingest({
        terminalId: ctx.terminalId,
        generation: 'generation-failures',
        event: runtimeEvent('failure-event', 'While failing'),
      }),
    ).toBe(true);
    await flush(ctx);
    expect(attempts.size).toBe(4);
    for (const count of attempts.values()) expect(count).toBe(1);

    // 410/404 subscriptions are revoked; 500 and successful ones stay active.
    const list = await inject(ctx, 'GET', '/api/v1/push/subscriptions');
    const activeIds = (list.json() as { items: PushSubscriptionRecord[] }).items
      .map((item) => item.id)
      .sort();
    expect(activeIds).toEqual([error.record.id, ok.record.id].sort());

    const database = createDatabase(ctx.dbPath);
    try {
      const rows = database.db.select().from(pushSubscriptionsTable).all();
      const rowById = new Map(rows.map((row) => [row.id, row]));
      expect(rowById.get(gone.record.id)?.revokedAt).toBeTypeOf('string');
      expect(rowById.get(missing.record.id)?.revokedAt).toBeTypeOf('string');
      expect(rowById.get(error.record.id)?.revokedAt).toBeNull();
      expect(rowById.get(ok.record.id)?.revokedAt).toBeNull();
    } finally {
      database.sqlite.close();
    }
    const activityResponse = await inject(
      ctx,
      'GET',
      `/api/v1/projects/${ctx.projectId}/activity`,
    );
    expect(activityResponse.statusCode).toBe(200);
    expect(
      (activityResponse.json() as { items: Array<{ title: string }> }).items.some(
        (item) => item.title === 'While failing',
      ),
    ).toBe(true);

    // Next persisted activity retries only still-active 500/ok; previously revoked ones never retried.
    mode.fail500 = false;
    const second = ctx.app.activityPublisher.publishActivity({
      projectId: ctx.projectId,
      terminalId: ctx.terminalId,
      kind: 'needs_input',
      title: 'Second while active',
      source: 'test',
      dedupeKey: 'failures:push-test:2',
    });
    expect(second).not.toBeNull();
    await flush(ctx);
    expect(attempts.get('https://push.example/sub/gone')).toBe(1);
    expect(attempts.get('https://push.example/sub/missing')).toBe(1);
    expect(attempts.get('https://push.example/sub/error')).toBe(2);
    expect(attempts.get('https://push.example/sub/ok')).toBe(2);

    // With only the ok device still active after unsubscribing error, a fresh activity reaches it.
    expect(
      (await inject(ctx, 'DELETE', `/api/v1/push/subscriptions/${error.record.id}`)).statusCode,
    ).toBe(204);
    const third = ctx.app.activityPublisher.publishActivity({
      projectId: ctx.projectId,
      terminalId: ctx.terminalId,
      kind: 'needs_input',
      title: 'Third active',
      source: 'test',
      dedupeKey: 'failures:push-test:3',
    });
    expect(third).not.toBeNull();
    await flush(ctx);
    expect(attempts.get('https://push.example/sub/ok')).toBe(3);
    expect(attempts.get('https://push.example/sub/gone')).toBe(1);
  });
});

// Test-only self-signed certificate for 127.0.0.1 (rejectUnauthorized is disabled on the test agent).
const TEST_TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgL6nnJm3CyTlZYgfY
/uJrf0Gkr1r+XUSDtUL8hEpfddShRANCAATROVI9inojlmI4uYmP+H1YtLni2OE7
9Hyz2Mqp/fQkmq2KgZ6i29cMVERw0iATbu+Ng3Ohy18sjG21wv+j9xoM
-----END PRIVATE KEY-----`;
const TEST_TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIBbDCCAROgAwIBAgIUEVJKNhPdctScxwfBZj8YImK12KIwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJMTI3LjAuMC4xMB4XDTI2MTIxOTA4MjIxNVoXDTM2MTIxNjA4
MjIxNVowFDESMBAGA1UEAwwJMTI3LjAuMC4xMFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAE0TlSPYp6I5ZiOLmJj/h9WLS54tjhO/R8s9jKqf30JJqtioGeotvXDFRE
cNIgE27vjYNzoctfLIxttcL/o/caDKNDMEEwHQYDVR0OBBYEFI8dRVaWwLoVO8D6
Px3uxdUUpD11MA8GA1UdEwEB/wQFMAMBAf8wDwYDVR0RBAgwBocEfwAAATAKBggq
hkjOPQQDAgNHADBEAiBnaZG0iXuTj2Bbv+aAJebiMUhFAJUNVwi/1lW57u0QfQIg
VF3m7pn9JceJP9kqEMEyyJ+O5R8vNzEf8kd2cJXJfCs=
-----END CERTIFICATE-----`;

describe('real web-push delivery path', () => {
  it('sends an encrypted VAPID request through web-push to a local HTTPS endpoint and revokes on 410', async () => {
    const received: Array<{ method: string; url: string; headers: Record<string, string | string[] | undefined>; body: Buffer }> = [];
    const responses: number[] = [201, 410];
    const server = https.createServer(
      { key: TEST_TLS_KEY, cert: TEST_TLS_CERT },
      (request, response) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
          received.push({
            method: request.method ?? '',
            url: request.url ?? '',
            headers: request.headers,
            body: Buffer.concat(chunks),
          });
          const status = responses.shift() ?? 201;
          response.writeHead(status, { 'content-type': 'text/plain' });
          response.end(status >= 200 && status < 300 ? 'ok' : 'gone');
        });
      },
    );
    httpsServers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const endpoint = `https://127.0.0.1:${port}/push/device-a`;
    const agent = new https.Agent({ rejectUnauthorized: false });
    const sender = createWebPushSender(VAPID, { agent, timeoutMs: 5000 });
    const ctx = await buildCtx({ vapid: VAPID, sender });
    const subscription = await subscribe(ctx, endpoint);
    expect(
      (await inject(ctx, 'PATCH', '/api/v1/preferences', { pushEnabled: true, version: 1 })).statusCode,
    ).toBe(200);

    const firstActivity = ctx.app.activityPublisher.publishActivity({
      projectId: ctx.projectId,
      terminalId: ctx.terminalId,
      kind: 'needs_input',
      title: 'Real web push',
      detail: 'Encrypted transport test',
      source: 'test',
      dedupeKey: 'real-web-push:1',
    });
    expect(firstActivity).not.toBeNull();
    await flush(ctx);
    expect(received).toHaveLength(1);
    const request = received[0]!;
    expect(request.method).toBe('POST');
    expect(request.url).toBe('/push/device-a');
    expect(request.headers['content-encoding']).toBe('aes128gcm');
    expect(request.headers['content-type']).toBe('application/octet-stream');
    expect(request.headers['authorization']).toMatch(/^vapid t=/);
    expect(request.headers['ttl']).toBeTypeOf('string');
    expect(request.headers['urgency']).toBe('normal');
    expect(request.body.length).toBeGreaterThan(0);
    // Payload is encrypted in transit: activity id/title are not plaintext on the wire.
    expect(request.body.toString('utf8')).not.toContain(firstActivity!.id);
    expect(request.body.toString('utf8')).not.toContain('Real web push');

    // The service endpoint returns 410 -> subscription revoked; later activity is not sent.
    const secondActivity = ctx.app.activityPublisher.publishActivity({
      projectId: ctx.projectId,
      terminalId: ctx.terminalId,
      kind: 'needs_input',
      title: 'Will be rejected',
      source: 'test',
      dedupeKey: 'real-web-push:2',
    });
    expect(secondActivity).not.toBeNull();
    await flush(ctx);
    expect(received).toHaveLength(2);
    const activeList = await inject(ctx, 'GET', '/api/v1/push/subscriptions');
    expect(activeList.json()).toEqual({ items: [] });

    const thirdActivity = ctx.app.activityPublisher.publishActivity({
      projectId: ctx.projectId,
      terminalId: ctx.terminalId,
      kind: 'needs_input',
      title: 'After revocation',
      source: 'test',
      dedupeKey: 'real-web-push:3',
    });
    expect(thirdActivity).not.toBeNull();
    await flush(ctx);
    expect(received).toHaveLength(2);

    // The revoked row still exists (owned by this user) and can be removed with DELETE.
    const database = createDatabase(ctx.dbPath);
    try {
      const row = database.db.select().from(pushSubscriptionsTable).get();
      expect(row?.revokedAt).toBeTypeOf('string');
      expect(row?.id).toBe(subscription.record.id);
    } finally {
      database.sqlite.close();
    }
    const deleted = await inject(
      ctx,
      'DELETE',
      `/api/v1/push/subscriptions/${subscription.record.id}`,
    );
    expect(deleted.statusCode).toBe(204);
  });
});
