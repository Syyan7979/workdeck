/**
 * G1 integration tests: real Fastify instances (fastify.inject) against a
 * temporary WORKDECK_DATA_DIR/SQLite database — no mocks, no fake signals.
 *
 * Covered: password bootstrap + login flow, wrong-password 401, session
 * roundtrip, tampered cookie, logout, central CSRF enforcement on POST,
 * hosts list, project create validation (valid/missing/relative/realpath),
 * terminal create scope (root and custom directory shell happy paths,
 * auto/claude/opencode/custom-command rejected 422) and per-ID
 * authorization (404 on random ids, cross-project terminal →
 * TERMINAL_NOT_FOUND, anonymous access → 401).
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  createDatabase,
  hosts as hostsTable,
  projects as projectsTable,
  terminals as terminalsTable,
} from '@workdeck/database';
import type { FastifyInstance } from 'fastify';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from './app.js';
import type { ErrorBody, Host, Operation, Project, Terminal } from '@workdeck/shared';

const execFileAsync = promisify(execFile);

const TEMP_ROOT = '/tmp/opencode';
fs.mkdirSync(TEMP_ROOT, { recursive: true });

const SESSION_SECRET = 'integration-test-session-secret-0123456789';
const INITIAL_PASSWORD = 'correct horse battery staple';
const WRONG_PASSWORD = 'definitely not the password';

interface TestApp {
  app: FastifyInstance;
  dir: string;
  dbPath: string;
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(TEMP_ROOT, prefix));
}

async function buildApp(options: { dbPath?: string } = {}): Promise<TestApp> {
  const dir = makeTempDir('workdeck-server-');
  const dbPath = options.dbPath ?? path.join(dir, 'workdeck.sqlite');
  const app = await createApp({
    logger: false,
    dbPath,
    sessionSecret: SESSION_SECRET,
    initialPassword: INITIAL_PASSWORD,
    rateLimitMax: 1000,
  });
  return { app, dir, dbPath };
}

function cleanupTestDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

/** Minimal cookie jar over light-my-request responses. */
class CookieJar {
  private readonly cookies = new Map<string, string>();

  absorb(response: LightMyRequestResponse): void {
    for (const cookie of response.cookies) {
      this.cookies.set(cookie.name, cookie.value);
    }
  }

  header(): string {
    return [...this.cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  get(name: string): string | undefined {
    return this.cookies.get(name);
  }
}

interface AuthedSession {
  jar: CookieJar;
  userId: string;
  csrfToken: string;
}

async function login(app: FastifyInstance, password: string): Promise<LightMyRequestResponse> {
  return app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { password } });
}

/** Login + GET /auth/session → cookie jar with session and CSRF token. */
async function openSession(app: FastifyInstance, password = INITIAL_PASSWORD): Promise<AuthedSession> {
  const loginResponse = await login(app, password);
  expect(loginResponse.statusCode).toBe(200);
  const jar = new CookieJar();
  jar.absorb(loginResponse);
  const sessionResponse = await app.inject({
    method: 'GET',
    url: '/api/v1/auth/session',
    headers: { cookie: jar.header() },
  });
  expect(sessionResponse.statusCode).toBe(200);
  jar.absorb(sessionResponse);
  const body = sessionResponse.json() as { userId: string; csrfToken: string };
  return { jar, userId: body.userId, csrfToken: body.csrfToken };
}

function authHeaders(session: AuthedSession, options: { csrf?: boolean } = {}): Record<string, string> {
  return {
    cookie: session.jar.header(),
    ...(options.csrf === false ? {} : { 'x-csrf-token': session.csrfToken }),
  };
}

function expectErrorBody(response: LightMyRequestResponse, status: number, code: string): ErrorBody {
  expect(response.statusCode).toBe(status);
  const body = response.json() as ErrorBody;
  expect(body.error.code).toBe(code);
  expect(body.error.message).toBeTypeOf('string');
  expect(body.error.message.length).toBeGreaterThan(0);
  expect(body.error.requestId).toBeTypeOf('string');
  expect(body.error.retryable).toBeTypeOf('boolean');
  return body;
}

/** First host of a hosts list (the G1 local host). */
function firstHost(response: LightMyRequestResponse): Host {
  const hosts = response.json() as Host[];
  const first = hosts[0];
  if (first === undefined) {
    throw new Error('expected the local host to be listed');
  }
  return first;
}

// ---------------------------------------------------------------------------
// Auth: bootstrap, login, session, logout, CSRF
// ---------------------------------------------------------------------------

describe('auth: bootstrap, login, session, logout and CSRF', () => {
  let test: TestApp;

  beforeAll(async () => {
    test = await buildApp();
  });

  afterAll(async () => {
    await test.app.close();
    cleanupTestDir(test.dir);
  });

  it('rejects anonymous access to protected resources with 401 AUTH_REQUIRED', async () => {
    const response = await test.app.inject({ method: 'GET', url: '/api/v1/projects' });
    expectErrorBody(response, 401, 'AUTH_REQUIRED');
  });

  it('rejects a wrong bootstrap password without consuming the bootstrap', async () => {
    const response = await login(test.app, WRONG_PASSWORD);
    const body = expectErrorBody(response, 401, 'AUTH_REQUIRED');
    // Generic message: never echoes or hints at the initial password.
    expect(body.error.message).not.toContain(INITIAL_PASSWORD);
    expect(response.cookies.some((cookie) => cookie.name === 'wd_session')).toBe(false);

    // The bootstrap is still pending: the correct password must still work.
    const retry = await login(test.app, INITIAL_PASSWORD);
    expect(retry.statusCode).toBe(200);
  });

  it('bootstraps with the initial password and issues a session cookie', async () => {
    const jar = new CookieJar();
    const loginResponse = await login(test.app, INITIAL_PASSWORD);
    expect(loginResponse.statusCode).toBe(200);
    jar.absorb(loginResponse);

    const setCookie = loginResponse.headers['set-cookie'] ?? '';
    expect(setCookie).toContain('wd_session=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');

    const sessionResponse = await test.app.inject({
      method: 'GET',
      url: '/api/v1/auth/session',
      headers: { cookie: jar.header() },
    });
    expect(sessionResponse.statusCode).toBe(200);
    const body = sessionResponse.json() as { userId: string; csrfToken: string };
    expect(body.userId).toBeTypeOf('string');
    expect(body.userId.length).toBeGreaterThan(0);
    expect(body.csrfToken).toBeTypeOf('string');
    expect(body.csrfToken.length).toBeGreaterThan(0);
  });

  it('verifies against the stored argon2 hash after a restart', async () => {
    // Second app instance over the same database file = persisted state.
    const restart = await buildApp({ dbPath: test.dbPath });
    try {
      const again = await login(restart.app, INITIAL_PASSWORD);
      expect(again.statusCode).toBe(200);
      const wrong = await login(restart.app, WRONG_PASSWORD);
      expectErrorBody(wrong, 401, 'AUTH_REQUIRED');
    } finally {
      await restart.app.close();
      cleanupTestDir(restart.dir);
    }
  });

  it('rejects a tampered session cookie and requires a session for GET /auth/session', async () => {
    const anonymous = await test.app.inject({ method: 'GET', url: '/api/v1/auth/session' });
    expectErrorBody(anonymous, 401, 'AUTH_REQUIRED');

    const jar = new CookieJar();
    jar.absorb(await login(test.app, INITIAL_PASSWORD));
    const value = jar.get('wd_session');
    expect(value).toBeDefined();
    const forged = `${(value as string).slice(0, -4)}dead`;
    const tampered = await test.app.inject({
      method: 'GET',
      url: '/api/v1/auth/session',
      headers: { cookie: `wd_session=${forged}` },
    });
    expectErrorBody(tampered, 401, 'AUTH_REQUIRED');
  });

  it('logs out, clears the cookie and ends the session', async () => {
    const session = await openSession(test.app);
    const logout = await test.app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: authHeaders(session),
    });
    expect(logout.statusCode).toBe(204);
    // The cookie is cleared by Set-Cookie deletion; a client honoring it (as
    // a browser does) drops the session cookie and is anonymous again.
    expect(String(logout.headers['set-cookie'] ?? '')).toContain('wd_session=');
    session.jar.absorb(logout);

    const after = await test.app.inject({
      method: 'GET',
      url: '/api/v1/auth/session',
      headers: { cookie: session.jar.header() },
    });
    expectErrorBody(after, 401, 'AUTH_REQUIRED');
  });

  it('requires the CSRF header on state-changing requests with a session', async () => {
    const session = await openSession(test.app);
    const rootDir = makeTempDir('workdeck-csrf-root-');

    const missing = await test.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: authHeaders(session, { csrf: false }),
      payload: { name: 'NoToken', connectionId: 'any', rootPath: rootDir },
    });
    expectErrorBody(missing, 403, 'FORBIDDEN');

    const wrong = await test.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { ...authHeaders(session, { csrf: false }), 'x-csrf-token': 'forged-token' },
      payload: { name: 'WrongToken', connectionId: 'any', rootPath: rootDir },
    });
    expectErrorBody(wrong, 403, 'FORBIDDEN');

    // With the correct double-submit pair the request reaches the handler.
    const hosts = await test.app.inject({
      method: 'GET',
      url: '/api/v1/hosts',
      headers: { cookie: session.jar.header() },
    });
    const hostId = firstHost(hosts).id;
    const valid = await test.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: authHeaders(session),
      payload: { name: 'CsrfOk', connectionId: hostId, rootPath: rootDir },
    });
    expect(valid.statusCode).toBe(201);
    cleanupTestDir(rootDir);
  });
});

// ---------------------------------------------------------------------------
// Hosts
// ---------------------------------------------------------------------------

describe('hosts: the persistent local host', () => {
  let test: TestApp;
  let session: AuthedSession;

  beforeAll(async () => {
    test = await buildApp();
    session = await openSession(test.app);
  });

  afterAll(async () => {
    await test.app.close();
    cleanupTestDir(test.dir);
  });

  it('lists the local host as connected', async () => {
    const response = await test.app.inject({
      method: 'GET',
      url: '/api/v1/hosts',
      headers: { cookie: session.jar.header() },
    });
    expect(response.statusCode).toBe(200);
    const hosts = response.json() as Host[];
    expect(hosts).toHaveLength(1);
    const local = firstHost(response);
    expect(local).toMatchObject({
      kind: 'local',
      label: 'Local machine',
      connection: 'connected',
    });
    expect(local.id).toBeTypeOf('string');
    expect(local.hostname).toBeTypeOf('string');
  });
});

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

describe('projects: create, validate, search and fetch', () => {
  let test: TestApp;
  let session: AuthedSession;
  let plainDir: string;
  let repoDir: string;

  async function createProject(
    name: string,
    rootPath: string,
    connectionId?: string,
  ): Promise<LightMyRequestResponse> {
    return test.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: authHeaders(session),
      payload: { name, connectionId: connectionId ?? discoveredHostId, rootPath },
    });
  }

  async function createIsolatedGitProject(name: string): Promise<{ project: Project; directory: string }> {
    const directory = makeTempDir('workdeck-worktree-route-');
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: directory });
    await execFileAsync('git', ['config', 'user.email', 'route-test@example.invalid'], { cwd: directory });
    await execFileAsync('git', ['config', 'user.name', 'Route Test'], { cwd: directory });
    fs.writeFileSync(path.join(directory, 'tracked.txt'), 'base\n');
    await execFileAsync('git', ['add', 'tracked.txt'], { cwd: directory });
    await execFileAsync('git', ['commit', '-m', 'initial'], { cwd: directory });
    const response = await createProject(name, directory);
    expect(response.statusCode).toBe(201);
    return { project: response.json() as Project, directory };
  }

  let discoveredHostId = '';

  beforeAll(async () => {
    test = await buildApp();
    session = await openSession(test.app);
    plainDir = makeTempDir('workdeck-plain-');
    repoDir = makeTempDir('workdeck-repo-');

    const hostsResponse = await test.app.inject({
      method: 'GET',
      url: '/api/v1/hosts',
      headers: { cookie: session.jar.header() },
    });
    discoveredHostId = firstHost(hostsResponse).id;

    // A real git repository with a real commit for the git probe.
    await execFileAsync('git', ['init'], { cwd: repoDir });
    await execFileAsync(
      'git',
      ['-c', 'user.email=workdeck@test', '-c', 'user.name=Workdeck Test', 'commit', '--allow-empty', '-m', 'initial'],
      { cwd: repoDir },
    );
  });

  afterAll(async () => {
    await test.app.close();
    cleanupTestDir(test.dir);
    cleanupTestDir(plainDir);
    cleanupTestDir(repoDir);
  });

  it('creates a project with the canonical realpath of its root', async () => {
    // Symlink indirection must be resolved, not stored.
    const realSub = path.join(plainDir, 'real-subdir');
    fs.mkdirSync(realSub);
    const linkPath = path.join(plainDir, 'link-to-real');
    fs.symlinkSync(realSub, linkPath);

    const response = await createProject('Linked', linkPath);
    expect(response.statusCode).toBe(201);
    const project = response.json() as Project;
    expect(project.rootPath).toBe(realSub);
    expect(project.name).toBe('Linked');
    expect(project.id).toBeTypeOf('string');
    expect(project.selectedTerminalId).toBeNull();
    expect(project.terminalCount).toBe(0);
    expect(project.unreadCount).toBe(0);
    expect(project.workingCount).toBe(0);
    expect(project.attentionCount).toBe(0);
    expect(project.lastOpenedAt).toBeNull();
    expect(project.host.kind).toBe('local');
  });

  it('reports real git info for a repository root', async () => {
    const response = await createProject('Repo', repoDir);
    expect(response.statusCode).toBe(201);
    const project = response.json() as Project;
    expect(project.git.available).toBe(true);
    expect(project.git.isRepo).toBe(true);
    expect(project.git.currentBranch).toBeTypeOf('string');
    expect(project.git.head).toMatch(/^[0-9a-f]{40}$/);
    expect(project.git.worktreeEnabled).toBe(true);
    expect(project.git.reason).toBeUndefined();
  });

  it('reports git.available=true, isRepo=false for a plain directory', async () => {
    const response = await createProject('Plain', plainDir);
    expect(response.statusCode).toBe(201);
    const project = response.json() as Project;
    expect(project.git.isRepo).toBe(false);
    expect(project.git.currentBranch).toBeNull();
    expect(project.git.head).toBeNull();
  });

  it('rejects a missing rootPath with 400 INVALID_PATH', async () => {
    const response = await createProject('Ghost', path.join(plainDir, 'does-not-exist'));
    expectErrorBody(response, 400, 'INVALID_PATH');
  });

  it('rejects a relative rootPath with 400 INVALID_PATH', async () => {
    const response = await createProject('Relative', 'some/relative/path');
    expectErrorBody(response, 400, 'INVALID_PATH');
  });

  it('rejects a rootPath that is not a directory with 400 INVALID_PATH', async () => {
    const filePath = path.join(plainDir, 'a-file.txt');
    fs.writeFileSync(filePath, 'not a directory');
    const response = await createProject('FileRoot', filePath);
    expectErrorBody(response, 400, 'INVALID_PATH');
  });

  it('rejects an invalid body with 400 VALIDATION_ERROR', async () => {
    const response = await test.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: authHeaders(session),
      payload: { connectionId: discoveredHostId, rootPath: plainDir },
    });
    const body = expectErrorBody(response, 400, 'VALIDATION_ERROR');
    expect(body.error.field).toContain('name');
  });

  it('rejects a connectionId that is not the local host', async () => {
    const response = await createProject('Remote-ish', plainDir, '00000000-0000-4000-8000-000000000000');
    expectErrorBody(response, 400, 'VALIDATION_ERROR');
  });

  it('searches projects by name, rootPath and host label', async () => {
    const all = await test.app.inject({
      method: 'GET',
      url: '/api/v1/projects',
      headers: { cookie: session.jar.header() },
    });
    expect(all.statusCode).toBe(200);
    const projects = all.json() as Project[];
    expect(projects.map((p) => p.name)).toContain('Repo');

    const found = await test.app.inject({
      method: 'GET',
      url: '/api/v1/projects?q=repo',
      headers: { cookie: session.jar.header() },
    });
    expect(found.statusCode).toBe(200);
    expect((found.json() as Project[]).map((p) => p.name)).toContain('Repo');

    const none = await test.app.inject({
      method: 'GET',
      url: '/api/v1/projects?q=no-such-project-anywhere',
      headers: { cookie: session.jar.header() },
    });
    expect(none.statusCode).toBe(200);
    expect(none.json()).toEqual([]);
  });

  it('fetches a project with its terminals and 404s on random ids', async () => {
    const created = (await (await createProject('FetchMe', plainDir)).json()) as Project;
    const response = await test.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${created.id}`,
      headers: { cookie: session.jar.header() },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { project: Project; terminals: Terminal[] };
    expect(body.project.id).toBe(created.id);
    expect(body.project.terminalCount).toBe(0);
    expect(body.terminals).toEqual([]);

    const missing = await test.app.inject({
      method: 'GET',
      url: '/api/v1/projects/11111111-2222-4333-8444-555555555555',
      headers: { cookie: session.jar.header() },
    });
    expectErrorBody(missing, 404, 'PROJECT_NOT_FOUND');
  });

  it('returns locally known Git refs, previews, and rejects a stale ref plan', async () => {
    const project = (await (await createProject('PlanRepo', repoDir)).json()) as Project;
    const headers = authHeaders(session);
    const arbitraryBase = await test.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${project.id}/worktree-plan`,
      headers,
      payload: { name: 'Arbitrary base', branch: 'workdeck/arbitrary', baseRef: 'HEAD~0' },
    });
    expectErrorBody(arbitraryBase, 400, 'INVALID_BRANCH');
    const branchResponse = await test.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${project.id}/git/branches?q=main`,
      headers,
    });
    expect(branchResponse.statusCode).toBe(200);
    expect(branchResponse.json()).toMatchObject({ worktreeEnabled: true });
    const planResponse = await test.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${project.id}/worktree-plan`,
      headers,
      payload: { name: 'Stale ref', branch: 'workdeck/stale' },
    });
    expect(planResponse.statusCode).toBe(200);
    const plan = planResponse.json() as { planId: string; canonicalPath: string };
    await execFileAsync('git', ['branch', 'workdeck/stale'], { cwd: repoDir });
    const terminal = await test.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${project.id}/terminals`,
      headers,
      payload: {
        name: 'Stale ref',
        directory: { mode: 'auto', branch: 'workdeck/stale', planId: plan.planId },
        launch: { runtime: 'shell' },
      },
    });
    expectErrorBody(terminal, 409, 'PLAN_STALE');
  });

  it('rejects a worktree plan destination occupied after preview', async () => {
    const project = (await (await createProject('ConflictRepo', repoDir)).json()) as Project;
    const headers = authHeaders(session);
    const preview = await test.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${project.id}/worktree-plan`,
      headers,
      payload: { name: 'Occupied later', branch: 'workdeck/occupied' },
    });
    expect(preview.statusCode).toBe(200);
    const { planId, canonicalPath } = preview.json() as { planId: string; canonicalPath: string };
    fs.mkdirSync(canonicalPath, { recursive: true });
    const response = await test.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${project.id}/terminals`,
      headers,
      payload: {
        name: 'Occupied later',
        directory: { mode: 'auto', branch: 'workdeck/occupied', planId },
        launch: { runtime: 'shell' },
      },
    });
    expectErrorBody(response, 409, 'WORKTREE_PATH_CONFLICT');
  });

  it('rejects a symlink planted at the preview path without following it', async () => {
    const project = (await (await createProject('SymlinkRepo', repoDir)).json()) as Project;
    const headers = authHeaders(session);
    const preview = await test.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${project.id}/worktree-plan`,
      headers,
      payload: { name: 'Symlink target', branch: 'workdeck/symlink' },
    });
    expect(preview.statusCode).toBe(200);
    const { planId, canonicalPath } = preview.json() as { planId: string; canonicalPath: string };
    const target = path.join(repoDir, 'user-data');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'keep.txt'), 'keep');
    fs.symlinkSync(target, canonicalPath);
    const response = await test.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${project.id}/terminals`,
      headers,
      payload: {
        name: 'Symlink target',
        directory: { mode: 'auto', branch: 'workdeck/symlink', planId },
        launch: { runtime: 'shell' },
      },
    });
    expectErrorBody(response, 409, 'WORKTREE_PATH_CONFLICT');
    expect(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8')).toBe('keep');
  });

  it('handles checked-out branch reuse and unchecked existing branch through API handlers', async () => {
    const { project, directory } = await createIsolatedGitProject('RouteReuse');
    try {
      const headers = authHeaders(session);
      fs.writeFileSync(path.join(directory, 'user-dirty.txt'), 'preserve me\n');
      const reusePlanResponse = await test.app.inject({
        method: 'POST',
        url: `/api/v1/projects/${project.id}/worktree-plan`,
        headers,
        payload: { name: 'reuse-checkout', branch: 'main' },
      });
      const reusePlan = reusePlanResponse.json() as { planId: string; action: string; canonicalPath: string };
      expect(reusePlanResponse.statusCode).toBe(200);
      expect(reusePlan.action).toBe('reuse');
      expect(reusePlan.canonicalPath).toBe(directory);
      const reuseTerminal = await test.app.inject({
        method: 'POST',
        url: `/api/v1/projects/${project.id}/terminals`,
        headers,
        payload: {
          name: 'reuse-checkout',
          directory: { mode: 'auto', branch: 'main', planId: reusePlan.planId },
          launch: { runtime: 'shell' },
        },
      });
      expect(reuseTerminal.statusCode).toBe(202);
      expect((reuseTerminal.json() as Operation).result).toMatchObject({ cwd: directory, branch: 'main' });
      expect(fs.readFileSync(path.join(directory, 'user-dirty.txt'), 'utf8')).toBe('preserve me\n');

      await execFileAsync('git', ['branch', 'workdeck/already-exists'], { cwd: directory });
      const existingPlanResponse = await test.app.inject({
        method: 'POST',
        url: `/api/v1/projects/${project.id}/worktree-plan`,
        headers,
        payload: { name: 'existing-unchecked', branch: 'workdeck/already-exists' },
      });
      const existingPlan = existingPlanResponse.json() as { planId: string; action: string; canonicalPath: string };
      expect(existingPlanResponse.statusCode).toBe(200);
      expect(existingPlan.action).toBe('create');
      const created = await test.app.inject({
        method: 'POST',
        url: `/api/v1/projects/${project.id}/terminals`,
        headers,
        payload: {
          name: 'existing-unchecked',
          directory: { mode: 'auto', branch: 'workdeck/already-exists', planId: existingPlan.planId },
          launch: { runtime: 'shell' },
        },
      });
      expect(created.statusCode).toBe(202);
      expect((created.json() as Operation).result).toMatchObject({
        cwd: existingPlan.canonicalPath,
        branch: 'workdeck/already-exists',
      });
      expect(fs.readFileSync(path.join(existingPlan.canonicalPath, 'tracked.txt'), 'utf8')).toBe('base\n');
      expect((await execFileAsync('git', ['branch', '--list', 'workdeck/already-exists'], { cwd: directory })).stdout)
        .toContain('workdeck/already-exists');
    } finally {
      cleanupTestDir(directory);
    }
  });

  it('rejects a reuse plan if the selected checkout moves before terminal creation', async () => {
    const { project, directory } = await createIsolatedGitProject('RouteStaleReuse');
    const checkout = `${directory}-existing-checkout`;
    const moved = `${directory}-moved-checkout`;
    try {
      await execFileAsync('git', ['branch', 'feature/reuse'], { cwd: directory });
      await execFileAsync('git', ['worktree', 'add', checkout, 'feature/reuse'], { cwd: directory });
      const headers = authHeaders(session);
      const preview = await test.app.inject({
        method: 'POST',
        url: `/api/v1/projects/${project.id}/worktree-plan`,
        headers,
        payload: { name: 'stale-reuse', branch: 'feature/reuse' },
      });
      expect(preview.statusCode).toBe(200);
      const plan = preview.json() as { action: string; canonicalPath: string; planId: string };
      expect(plan.action).toBe('reuse');
      expect(plan.canonicalPath).toBe(checkout);
      await execFileAsync('git', ['worktree', 'move', checkout, moved], { cwd: directory });
      const response = await test.app.inject({
        method: 'POST',
        url: `/api/v1/projects/${project.id}/terminals`,
        headers,
        payload: {
          name: 'stale-reuse',
          directory: { mode: 'auto', branch: 'feature/reuse', planId: plan.planId },
          launch: { runtime: 'shell' },
        },
      });
      expectErrorBody(response, 409, 'PLAN_STALE');
      expect(fs.existsSync(moved)).toBe(true);
    } finally {
      cleanupTestDir(checkout);
      cleanupTestDir(moved);
      cleanupTestDir(directory);
    }
  });

  it('creates a new branch from the selected non-main base and replays idempotent create', async () => {
    const { project, directory } = await createIsolatedGitProject('RouteBase');
    try {
      await execFileAsync('git', ['checkout', '-b', 'feature/non-main'], { cwd: directory });
      fs.writeFileSync(path.join(directory, 'non-main.txt'), 'base-commit\n');
      await execFileAsync('git', ['add', 'non-main.txt'], { cwd: directory });
      await execFileAsync('git', ['commit', '-m', 'non-main base'], { cwd: directory });
      const baseCommit = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: directory })).stdout.trim();
      const headers = authHeaders(session);
      const planResponse = await test.app.inject({
        method: 'POST',
        url: `/api/v1/projects/${project.id}/worktree-plan`,
        headers,
        payload: { name: 'new-from-feature', branch: 'workdeck/from-feature', baseRef: 'refs/heads/feature/non-main' },
      });
      expect(planResponse.statusCode).toBe(200);
      const plan = planResponse.json() as { planId: string; baseCommit: string };
      expect(plan.baseCommit).toBe(baseCommit);
      const payload = {
        name: 'new-from-feature',
        directory: { mode: 'auto' as const, branch: 'workdeck/from-feature', baseRef: 'refs/heads/feature/non-main', planId: plan.planId },
        launch: { runtime: 'shell' as const },
      };
      const first = await test.app.inject({
        method: 'POST', url: `/api/v1/projects/${project.id}/terminals`, headers: { ...headers, 'idempotency-key': 'worktree-create-replay' }, payload,
      });
      expect(first.statusCode).toBe(202);
      const result = (first.json() as Operation).result as Terminal;
      expect((await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: result.cwd })).stdout.trim()).toBe(baseCommit);
      expect((await execFileAsync('git', ['branch', '--show-current'], { cwd: result.cwd })).stdout.trim()).toBe('workdeck/from-feature');
      const replay = await test.app.inject({
        method: 'POST', url: `/api/v1/projects/${project.id}/terminals`, headers: { ...headers, 'idempotency-key': 'worktree-create-replay' }, payload,
      });
      expect(replay.statusCode).toBe(202);
      expect((replay.json() as Operation).id).toBe((first.json() as Operation).id);
      const conflict = await test.app.inject({
        method: 'POST', url: `/api/v1/projects/${project.id}/terminals`, headers: { ...headers, 'idempotency-key': 'worktree-create-replay' },
        payload: { ...payload, name: 'different terminal' },
      });
      expectErrorBody(conflict, 409, 'IDEMPOTENCY_CONFLICT');
      expect((await execFileAsync('git', ['branch', '--show-current'], { cwd: directory })).stdout.trim()).toBe('feature/non-main');
    } finally {
      cleanupTestDir(directory);
    }
  });
});

// ---------------------------------------------------------------------------
// Terminals
// ---------------------------------------------------------------------------

describe('terminals: G1 root/shell scope and per-ID authorization', () => {
  let test: TestApp;
  let session: AuthedSession;
  let projectA: Project;
  let projectB: Project;
  let rootDir: string;

  const createTerminal = (
    projectId: string,
    payload: object,
    options: { idempotencyKey?: string } = {},
  ): Promise<LightMyRequestResponse> =>
    test.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/terminals`,
      headers: {
        ...authHeaders(session),
        ...(options.idempotencyKey === undefined
          ? {}
          : { 'idempotency-key': options.idempotencyKey }),
      },
      payload,
    });

  /** Create and unwrap the 202 Operation envelope (result = Terminal). */
  const createTerminalEnvelope = async (
    projectId: string,
    payload: object,
    options: { idempotencyKey?: string } = {},
  ): Promise<Operation> => {
    const response = await createTerminal(projectId, payload, options);
    expect(response.statusCode).toBe(202);
    const operation = response.json() as Operation;
    expect(operation.state).toBe('succeeded');
    expect(operation.result).toBeDefined();
    return operation;
  };

  const rootShellBody = (name: string): object => ({
    name,
    directory: { mode: 'root' },
    launch: { runtime: 'shell' },
  });

  beforeAll(async () => {
    test = await buildApp();
    session = await openSession(test.app);
    rootDir = makeTempDir('workdeck-terminal-root-');

    const hostsResponse = await test.app.inject({
      method: 'GET',
      url: '/api/v1/hosts',
      headers: { cookie: session.jar.header() },
    });
    const hostId = firstHost(hostsResponse).id;

    const createProject = async (name: string): Promise<Project> => {
      const response = await test.app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        headers: authHeaders(session),
        payload: { name, connectionId: hostId, rootPath: rootDir },
      });
      expect(response.statusCode).toBe(201);
      return response.json() as Project;
    };
    projectA = await createProject('Alpha');
    projectB = await createProject('Beta');
  });

  afterAll(async () => {
    await test.app.close();
    cleanupTestDir(test.dir);
    cleanupTestDir(rootDir);
  });

  it('creates a root/shell terminal as a 202 Operation without spawning a process', async () => {
    const response = await createTerminal(projectA.id, rootShellBody('Main shell'));
    expect(response.statusCode).toBe(202);
    const operation = response.json() as Operation;
    expect(operation.id).toBeTypeOf('string');
    expect(operation.id.length).toBeGreaterThan(0);
    expect(operation.state).toBe('succeeded');
    const terminal = operation.result as Terminal;
    expect(terminal.projectId).toBe(projectA.id);
    expect(terminal.name).toBe('Main shell');
    expect(terminal.directoryMode).toBe('root');
    expect(terminal.cwd).toBe(projectA.rootPath);
    expect(terminal.runtime).toBe('shell');
    expect(terminal.fontPx).toBe(12);
    expect(terminal.transport).toBe('unknown');
    expect(terminal.process).toBe('starting');
    expect(terminal.activity).toBe('unknown');
    expect(terminal.unreadCount).toBe(0);
    expect(terminal.branch).toBeNull();
    expect(terminal.baseRef).toBeNull();
    expect(terminal.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(terminal.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('fetches the terminal scoped to its project', async () => {
    const operation = await createTerminalEnvelope(projectA.id, rootShellBody('Fetch shell'));
    const created = operation.result as Terminal;
    const response = await test.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectA.id}/terminals/${created.id}`,
      headers: { cookie: session.jar.header() },
    });
    expect(response.statusCode).toBe(200);
    const terminal = response.json() as Terminal;
    expect(terminal.id).toBe(created.id);
    expect(terminal.name).toBe('Fetch shell');
  });

  it('includes the terminal in the project detail list', async () => {
    const response = await test.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectA.id}`,
      headers: { cookie: session.jar.header() },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { project: Project; terminals: Terminal[] };
    expect(body.project.terminalCount).toBeGreaterThanOrEqual(2);
    expect(body.terminals.map((t) => t.name)).toContain('Main shell');
  });

  it('loads projects for a disabled SSH host without probing the target', async () => {
    const fixtureDb = createDatabase(test.dbPath);
    const now = new Date().toISOString();
    const hostId = randomUUID();
    const projectId = randomUUID();
    fixtureDb.db.insert(hostsTable).values({
      id: hostId,
      kind: 'ssh',
      label: 'Disabled fixture',
      hostname: 'disabled.invalid',
      port: 22,
      username: 'workdeck',
      authKind: 'key',
      credentialRef: 'fixture-key',
      trustedHostKeyRef: 'fixture-host-key',
      workdeckAccessEnabled: false,
      workdeckAccessGeneration: 1,
      createdAt: now,
      updatedAt: now,
    }).run();
    fixtureDb.db.insert(projectsTable).values({
      id: projectId,
      hostId,
      name: 'Disabled host project',
      rootPath: '/workspace/project',
      tmuxNamespace: `workdeck-${projectId}`,
      lifecycle: 'active',
      createdAt: now,
      updatedAt: now,
    }).run();
    const terminalId = randomUUID();
    fixtureDb.db.insert(terminalsTable).values({
      id: terminalId,
      projectId,
      name: 'Persisted shell',
      directoryMode: 'root',
      cwd: '/workspace/project',
      worktreeId: null,
      branch: null,
      baseRef: null,
      runtime: 'shell',
      startupCommand: null,
      tmuxSessionName: `${projectId}-terminal`,
      fontPx: 14,
      desiredState: 'stopped',
      lifecycle: 'active',
      createdAt: now,
      updatedAt: now,
      exitedAt: null,
    }).run();
    fixtureDb.sqlite.close();

    const expectAvailableMetadata = (project: Project): void => {
      expect(project.host).toMatchObject({
        connection: 'disconnected',
        workdeckAccessEnabled: false,
      });
      expect(project.git).toMatchObject({
        available: false,
        isRepo: false,
        currentBranch: null,
        head: null,
        worktreeEnabled: false,
      });
      expect(project.git.reason).toBeTypeOf('string');
    };
    const headers = { cookie: session.jar.header() };
    const detail = await test.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}`,
      headers,
    });
    expect(detail.statusCode).toBe(200);
    const detailBody = detail.json() as { project: Project; terminals: Terminal[] };
    expectAvailableMetadata(detailBody.project);
    expect(detailBody.terminals).toMatchObject([{ id: terminalId, name: 'Persisted shell' }]);
    expect(detailBody.project.terminalCount).toBe(1);

    const listing = await test.app.inject({ method: 'GET', url: '/api/v1/projects', headers });
    expect(listing.statusCode).toBe(200);
    const listedProject = (listing.json() as Project[]).find((project) => project.id === projectId);
    expect(listedProject).toBeDefined();
    expectAvailableMetadata(listedProject!);

    const opened = await test.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/open`,
      headers: authHeaders(session),
    });
    expect(opened.statusCode).toBe(200);
    const openedBody = opened.json() as { project: Project; terminals: Terminal[] };
    expectAvailableMetadata(openedBody.project);
    expect(openedBody.terminals).toMatchObject([{ id: terminalId, name: 'Persisted shell' }]);
  });

  it('rejects directory mode auto without a valid plan', async () => {
    const response = await createTerminal(projectA.id, {
      name: 'Auto terminal',
      directory: { mode: 'auto', branch: 'workdeck/props', planId: 'opaque-plan' },
      launch: { runtime: 'shell' },
    });
    expectErrorBody(response, 409, 'PLAN_STALE');
  });

  it('creates a custom-directory shell terminal with the realpath cwd', async () => {
    // Symlink indirection must be resolved for the stored cwd, exactly as
    // for project roots.
    const realSub = path.join(rootDir, 'custom-real');
    fs.mkdirSync(realSub);
    const linkPath = path.join(rootDir, 'link-to-custom');
    fs.symlinkSync(realSub, linkPath);

    const response = await createTerminal(projectA.id, {
      name: 'Custom dir shell',
      directory: { mode: 'custom', path: linkPath },
      launch: { runtime: 'shell' },
    });
    expect(response.statusCode).toBe(202);
    const operation = response.json() as Operation;
    expect(operation.state).toBe('succeeded');
    const terminal = operation.result as Terminal;
    expect(terminal.directoryMode).toBe('custom');
    expect(terminal.cwd).toBe(realSub);
    expect(terminal.runtime).toBe('shell');
  });

  it('rejects a custom directory path that is relative or nonexistent', async () => {
    const relative = await createTerminal(projectA.id, {
      name: 'Relative custom',
      directory: { mode: 'custom', path: 'some/relative/dir' },
      launch: { runtime: 'shell' },
    });
    const relativeBody = expectErrorBody(relative, 400, 'INVALID_PATH');
    expect(relativeBody.error.field).toBe('directory.path');

    const missing = await createTerminal(projectA.id, {
      name: 'Missing custom',
      directory: { mode: 'custom', path: path.join(rootDir, 'no-such-dir') },
      launch: { runtime: 'shell' },
    });
    expectErrorBody(missing, 400, 'INVALID_PATH');
  });

  it('stores no fabricated branch outside a repository', async () => {
    const operation = await createTerminalEnvelope(projectA.id, rootShellBody('Gitless shell'));
    const terminal = operation.result as Terminal;
    // The shared test root is not a repository: no fabricated branch.
    expect(terminal.branch).toBeNull();
  });

  it('persists selected runtime and custom startup command in the 202 Terminal result', async () => {
    const originalPath = process.env['PATH'];
    const originalHome = process.env['HOME'];
    const runtimeBin = path.join(rootDir, 'runtime-bin');
    const runtimeHome = path.join(rootDir, 'runtime-home');
    fs.mkdirSync(runtimeBin);
    fs.mkdirSync(runtimeHome);
    for (const binary of ['sh', 'claude', 'opencode']) {
      fs.symlinkSync('/bin/sh', path.join(runtimeBin, binary));
    }
    process.env['PATH'] = runtimeBin;
    process.env['HOME'] = runtimeHome;
    try {
      for (const runtime of ['claude', 'opencode'] as const) {
        const response = await createTerminal(projectA.id, {
          name: `${runtime} terminal`,
          directory: { mode: 'root' },
          launch: { runtime },
        });
        expect(response.statusCode).toBe(202);
        expect((response.json() as Operation).result).toMatchObject({ runtime, startupCommand: null });
      }
      const response = await createTerminal(projectA.id, {
        name: 'Custom run',
        directory: { mode: 'root' },
        launch: { runtime: 'custom', command: 'printf custom-start' },
      });
      expect(response.statusCode).toBe(202);
      expect((response.json() as Operation).result).toMatchObject({
        runtime: 'custom',
        startupCommand: 'printf custom-start',
      });
    } finally {
      if (originalPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = originalPath;
      if (originalHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = originalHome;
    }
  });

  it('reports missing Claude/OpenCode binaries as RUNTIME_NOT_FOUND', async () => {
    const originalPath = process.env['PATH'];
    const originalHome = process.env['HOME'];
    const emptyBin = path.join(rootDir, 'empty-bin');
    const emptyHome = path.join(rootDir, 'empty-home');
    fs.mkdirSync(emptyBin);
    fs.mkdirSync(emptyHome);
    fs.symlinkSync('/bin/sh', path.join(emptyBin, 'sh'));
    process.env['PATH'] = emptyBin;
    process.env['HOME'] = emptyHome;
    try {
      const claude = await createTerminal(projectA.id, {
        name: 'Claude terminal',
        directory: { mode: 'root' },
        launch: { runtime: 'claude' },
      });
      expectErrorBody(claude, 422, 'RUNTIME_NOT_FOUND');

      const opencode = await createTerminal(projectA.id, {
        name: 'OpenCode terminal',
        directory: { mode: 'root' },
        launch: { runtime: 'opencode' },
      });
      expectErrorBody(opencode, 422, 'RUNTIME_NOT_FOUND');
    } finally {
      if (originalPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = originalPath;
      if (originalHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = originalHome;
    }
  });

  it('rejects an empty name with 400 VALIDATION_ERROR', async () => {
    const response = await createTerminal(projectA.id, rootShellBody(''));
    const body = expectErrorBody(response, 400, 'VALIDATION_ERROR');
    expect(body.error.message).toContain('Invalid terminal request body');
  });

  it('404s on a random project id', async () => {
    const response = await createTerminal('99999999-8888-4777-a666-555555555555', rootShellBody('Ghost'));
    expectErrorBody(response, 404, 'PROJECT_NOT_FOUND');
  });

  it('treats another project’s terminal as TERMINAL_NOT_FOUND', async () => {
    const operation = await createTerminalEnvelope(projectB.id, rootShellBody('Beta shell'));
    const foreign = operation.result as Terminal;
    expect(foreign.projectId).toBe(projectB.id);

    const response = await test.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectA.id}/terminals/${foreign.id}`,
      headers: { cookie: session.jar.header() },
    });
    expectErrorBody(response, 404, 'TERMINAL_NOT_FOUND');

    const randomTerminal = await test.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectA.id}/terminals/12345678-1234-4123-8123-123456789012`,
      headers: { cookie: session.jar.header() },
    });
    expectErrorBody(randomTerminal, 404, 'TERMINAL_NOT_FOUND');
  });

  it('round-trips the operation via GET /operations/:id', async () => {
    const operation = await createTerminalEnvelope(projectA.id, rootShellBody('Op shell'));

    const response = await test.app.inject({
      method: 'GET',
      url: `/api/v1/operations/${operation.id}`,
      headers: { cookie: session.jar.header() },
    });
    expect(response.statusCode).toBe(200);
    const roundtrip = response.json() as Operation;
    expect(roundtrip.id).toBe(operation.id);
    expect(roundtrip.state).toBe('succeeded');
    const result = roundtrip.result as Terminal;
    expect(result.name).toBe('Op shell');
    expect(result.projectId).toBe(projectA.id);

    const unauthorized = await test.app.inject({
      method: 'GET',
      url: `/api/v1/operations/${operation.id}`,
    });
    expectErrorBody(unauthorized, 401, 'AUTH_REQUIRED');

    const missing = await test.app.inject({
      method: 'GET',
      url: '/api/v1/operations/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      headers: { cookie: session.jar.header() },
    });
    expectErrorBody(missing, 404, 'OPERATION_NOT_FOUND');
  });

  it('replays an idempotent create without duplicating the terminal', async () => {
    const body = rootShellBody('Idem shell');
    const first = await createTerminalEnvelope(projectA.id, body, {
      idempotencyKey: 'test-idem-replay',
    });
    const secondResponse = await createTerminal(projectA.id, body, {
      idempotencyKey: 'test-idem-replay',
    });
    expect(secondResponse.statusCode).toBe(202);
    const second = secondResponse.json() as Operation;
    expect(second.id).toBe(first.id);

    const detail = await test.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectA.id}`,
      headers: { cookie: session.jar.header() },
    });
    const detailBody = detail.json() as { project: Project; terminals: Terminal[] };
    // Exactly one terminal row exists for the replayed request.
    expect(detailBody.terminals.filter((t) => t.name === 'Idem shell')).toHaveLength(1);
  });

  it('rejects an idempotency key reused with a different body (409)', async () => {
    const first = await createTerminalEnvelope(projectA.id, rootShellBody('Conflict A'), {
      idempotencyKey: 'test-idem-conflict',
    });
    expect(first.state).toBe('succeeded');

    const second = await createTerminal(projectA.id, rootShellBody('Conflict B'), {
      idempotencyKey: 'test-idem-conflict',
    });
    const body = expectErrorBody(second, 409, 'IDEMPOTENCY_CONFLICT');
    expect(body.error.message).toBeTypeOf('string');

    // The original operation is untouched and still pollable.
    const original = await test.app.inject({
      method: 'GET',
      url: `/api/v1/operations/${first.id}`,
      headers: { cookie: session.jar.header() },
    });
    expect(original.statusCode).toBe(200);
  });
});
