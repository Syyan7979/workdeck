/**
 * G6 secrets-in-logs audit tests.
 *
 * The server log stream is captured through a pino destination and every
 * secret-shaped marker that crosses a request or an internal path is
 * asserted absent from it, while diagnostics (generic messages, error
 * names, status codes) still appear — proving failures stay debuggable
 * without leaking:
 * - login passwords (failed logins),
 * - session cookie values and CSRF tokens (auth headers, CSRF failures),
 * - push subscription endpoints/keys and the VAPID private key,
 * - artifact registration tokens (bridge spool processing).
 *
 * Terminal input/output bytes are covered by the /terminal-stream suite
 * (same capture technique, real pty/tmux traffic).
 */
import fs from 'node:fs';
import path from 'node:path';
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createDatabase, hosts, projects, terminals } from '@workdeck/database';
import { createApp } from './app.js';
import { ArtifactRegistrationBridge } from './terminal/artifact-registration.js';
import type { PushSender, VapidInput } from './plugins/push.js';

const TEMP_ROOT = '/tmp/opencode';
fs.mkdirSync(TEMP_ROOT, { recursive: true });

const SESSION_SECRET = 'secrets-logs-test-secret-0123456789abcdef';
const INITIAL_PASSWORD = 'secrets logs test password';

/** Synchronous in-memory pino destination. */
class LogCapture extends Writable {
  private readonly chunks: string[] = [];

  override _write(chunk: Buffer, _encoding: string, callback: (error?: Error | null) => void): void {
    this.chunks.push(chunk.toString('utf8'));
    callback();
  }

  text(): string {
    return this.chunks.join('');
  }
}

interface TestInstance {
  app: FastifyInstance;
  capture: LogCapture;
  dir: string;
  dbPath: string;
  dataDir: string;
}

const instances: TestInstance[] = [];

async function buildApp(
  options: { vapid?: VapidInput; pushSender?: PushSender } = {},
): Promise<TestInstance> {
  const dir = fs.mkdtempSync(path.join(TEMP_ROOT, 'workdeck-secrets-'));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dir, 'workdeck.sqlite');
  const capture = new LogCapture();
  const app = await createApp({
    logger: { level: 'debug', stream: capture },
    dbPath,
    dataDir,
    sessionSecret: SESSION_SECRET,
    initialPassword: INITIAL_PASSWORD,
    rateLimitMax: 1000,
    ...(options.vapid !== undefined ? { vapid: options.vapid } : {}),
    ...(options.pushSender !== undefined ? { pushSender: options.pushSender } : {}),
  });
  const instance = { app, capture, dir, dbPath, dataDir };
  instances.push(instance);
  return instance;
}

/** Let pino flush queued log lines into the capture before asserting. */
async function settleLogs(): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, 100);
  });
}

interface Session {
  /** Full browser-like Cookie header: wd_session + _csrf double-submit pair. */
  cookie: string;
  csrfToken: string;
}

async function openSession(app: FastifyInstance): Promise<Session> {
  const login = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { password: INITIAL_PASSWORD },
  });
  expect(login.statusCode, login.body).toBe(200);
  const session = await app.inject({
    method: 'GET',
    url: '/api/v1/auth/session',
    headers: {
      cookie: login.cookies.map((entry) => `${entry.name}=${entry.value}`).join('; '),
    },
  });
  expect(session.statusCode).toBe(200);
  const jar = new Map<string, string>();
  for (const entry of [...login.cookies, ...session.cookies]) jar.set(entry.name, entry.value);
  return {
    cookie: [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; '),
    csrfToken: session.json<{ csrfToken: string }>().csrfToken,
  };
}

afterEach(async () => {
  for (const { app, dir } of instances.splice(0)) {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('failed logins and auth headers never reach the log stream', () => {
  it('logs the generic 401 without the attempted password', async () => {
    const { app, capture } = await buildApp();
    const marker = 'marker-wrong-password-7f3a91';
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { password: marker },
    });
    expect(response.statusCode).toBe(401);
    await settleLogs();
    const text = capture.text();
    expect(text).not.toContain(marker);
    // Diagnostics are not weakened: the failure is still logged (debug).
    expect(text).toContain('Invalid credentials.');
  });

  it('logs CSRF failures without the rejected token or the session cookie', async () => {
    const { app, capture } = await buildApp();
    const session = await openSession(app);
    const marker = 'marker-bad-csrf-token-51cc';
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { cookie: session.cookie, 'x-csrf-token': marker },
    });
    expect(response.statusCode).toBe(403);
    await settleLogs();
    const text = capture.text();
    expect(text).not.toContain(marker);
    expect(text).not.toContain(session.cookie);
    // The framework failure is still diagnosable.
    expect(text).toContain('Invalid csrf token');
  });

  it('request logging never includes cookie or CSRF header values', async () => {
    const { app, capture } = await buildApp();
    const session = await openSession(app);
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/session',
      headers: { cookie: session.cookie, 'x-csrf-token': session.csrfToken },
    });
    expect(response.statusCode).toBe(200);
    await settleLogs();
    const text = capture.text();
    expect(text).not.toContain(session.cookie);
    expect(text).not.toContain(session.csrfToken);
    // Incoming request lines exist (so the absence above is meaningful).
    expect(text).toContain('incoming request');
  });
});

/** Real EC P-256 pair; the private key is the secret under test. */
function generateVapid(): VapidInput {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    publicKey: ecdh.getPublicKey().toString('base64url'),
    privateKey: ecdh.getPrivateKey().toString('base64url'),
    subject: 'mailto:secrets-test@localhost',
  };
}

describe('push subscription material never reaches the log stream', () => {
  it('keeps endpoints, keys and the VAPID private key out of logs, diagnostics in', async () => {
    const vapid = generateVapid();
    const sender: PushSender = {
      async send() {
        throw new Error('simulated push service outage');
      },
    };
    const instance = await buildApp({ vapid, pushSender: sender });
    const { app, capture } = instance;
    const session = await openSession(app);

    const endpointMarker = 'https://push.example.invalid/endpoint-marker-5d21aa';
    // Real generated key material (valid base64url keys); the exact values
    // double as unique markers — if either ever reached the log stream the
    // containment assertion below fails.
    const ecdh = createECDH('prime256v1');
    ecdh.generateKeys();
    const p256dhMarker = ecdh.getPublicKey().toString('base64url');
    const authMarker = randomBytes(16).toString('base64url');
    const subscribe = await app.inject({
      method: 'POST',
      url: '/api/v1/push/subscriptions',
      headers: { cookie: session.cookie, 'x-csrf-token': session.csrfToken },
      payload: {
        endpoint: endpointMarker,
        expirationTime: null,
        keys: { p256dh: p256dhMarker, auth: authMarker },
      },
    });
    expect(subscribe.statusCode, subscribe.body).toBe(201);

    const enable = await app.inject({
      method: 'PATCH',
      url: '/api/v1/preferences',
      headers: { cookie: session.cookie, 'x-csrf-token': session.csrfToken },
      payload: { pushEnabled: true, version: 1 },
    });
    expect(enable.statusCode, enable.body).toBe(200);

    // A project row so a persisted activity can be published (push observes
    // only persisted activity).
    const database = createDatabase(instance.dbPath);
    const host = database.db.select().from(hosts).get();
    if (host === undefined) throw new Error('expected the local host row');
    const projectId = randomUUID();
    const now = new Date().toISOString();
    database.db
      .insert(projects)
      .values({
        id: projectId,
        hostId: host.id,
        name: 'secrets test',
        rootPath: instance.dir,
        canonicalRepoId: null,
        tmuxNamespace: `wd-${projectId}`,
        selectedTerminalId: null,
        lifecycle: 'active',
        createdAt: now,
        updatedAt: now,
        lastOpenedAt: null,
      })
      .run();
    database.sqlite.close();

    const activity = app.activityPublisher.publishActivity({
      projectId,
      terminalId: null,
      kind: 'secrets-test',
      title: 'trigger push delivery',
      source: 'test',
      dedupeKey: `secrets-${randomUUID()}`,
    });
    expect(activity).not.toBeNull();
    await app.pushService.flush();
    await settleLogs();

    const text = capture.text();
    expect(text).not.toContain(endpointMarker);
    expect(text).not.toContain(p256dhMarker);
    expect(text).not.toContain(authMarker);
    if (vapid.privateKey !== undefined) expect(text).not.toContain(vapid.privateKey);
    // Diagnostics: the failed delivery is logged (by error name), not payload.
    expect(text).toContain('push delivery failed');
    expect(text).toContain('"errorName":"Error"');
  });
});

describe('artifact registration tokens never reach the log stream', () => {
  it('processes a bad-token registration request without logging any token', async () => {
    const { app, capture, dbPath, dataDir, dir } = await buildApp();

    const database = createDatabase(dbPath);
    const host = database.db.select().from(hosts).get();
    if (host === undefined) throw new Error('expected the local host row');
    const projectId = randomUUID();
    const terminalId = randomUUID();
    const now = new Date().toISOString();
    database.db
      .insert(projects)
      .values({
        id: projectId,
        hostId: host.id,
        name: 'secrets bridge test',
        rootPath: dir,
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
        name: 'shell',
        directoryMode: 'root',
        cwd: dir,
        worktreeId: null,
        branch: null,
        baseRef: null,
        runtime: 'shell',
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
    database.sqlite.close();

    const bridge = new ArtifactRegistrationBridge(dataDir, 20);
    bridge.setServices(app.artifactRegistration, app.artifactRegistry);
    const launch = await bridge.prepare(
      { kind: 'local', hostname: null, port: null, username: null },
      projectId,
      { id: terminalId, cwd: dir, runtime: 'shell' },
    );
    if (launch === null) throw new Error('expected the bridge to prepare the context');
    bridge.started(launch);
    const context = JSON.parse(fs.readFileSync(launch.contextFile, 'utf8')) as {
      token: string;
      requestSpool: string;
      responseSpool: string;
    };

    const badMarker = 'marker-bad-registration-token-4c1de8';
    const requestPath = path.join(launch.requestSpool, 'bad-token.json');
    const tempPath = path.join(launch.requestSpool, `.tmp-${randomUUID()}`);
    fs.writeFileSync(tempPath, JSON.stringify({ token: badMarker, body: {} }), { mode: 0o600 });
    fs.renameSync(tempPath, requestPath);

    const responsePath = path.join(launch.responseSpool, 'bad-token.json');
    const deadline = Date.now() + 5_000;
    let response: Record<string, unknown> | undefined;
    for (;;) {
      try {
        response = JSON.parse(fs.readFileSync(responsePath, 'utf8')) as Record<string, unknown>;
        break;
      } catch {
        if (Date.now() >= deadline) throw new Error('timed out waiting for the spool response');
        await new Promise((resolve) => {
          setTimeout(resolve, 15);
        });
      }
    }
    expect(response['status']).toBe(401);
    await bridge.dispose();
    await settleLogs();

    const text = capture.text();
    expect(text).not.toContain(badMarker);
    expect(text).not.toContain(context.token);
  });
});
