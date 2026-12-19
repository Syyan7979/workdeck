/**
 * G2 lifecycle integration tests: real Fastify instances (fastify.inject)
 * against a temporary WORKDECK_DATA_DIR/SQLite database with REAL tmux
 * sessions — no mocks of tmux, no fake running/stopped signals.
 *
 * Covered:
 * - project PATCH (name/selection incl. foreign-terminal 404), open
 *   (last_opened_at stamp, {project, terminals} shape), confirmed delete
 *   (409 TERMINAL_ACTIVE with a live session, kill + metadata-only delete
 *   with confirmation, other projects untouched, files preserved,
 *   idempotent replay after deletion);
 * - local host directories listing (subdirs only, sorted, inaccessible
 *   subdir flagged, realpath canonicalization, ~ expansion, 404/400 paths)
 *   and probe-directory (git vs non-git vs missing), ssh host → honest 422;
 * - terminal create in root AND custom mode with the observed git branch;
 * - PATCH terminal (name/fontPx with FONT_SIZES validation);
 * - stop kills a REAL session (verified via tmux list-sessions), restart
 *   creates exactly one new session in the existing cwd, delete never
 *   touches files and fixes up selected_terminal_id;
 * - preferences roundtrip with optimistic version conflicts;
 * - boot reconcile: restart the backend over the same DATA_DIR/DB — a
 *   survived session reports process 'running', a stopped one 'stopped'.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, hosts as hostsTable } from '@workdeck/database';
import type { ErrorBody, Host, Operation, Project, Terminal } from '@workdeck/shared';
import { createApp } from './app.js';
import { tmuxSessionName, tmuxSocketName, TmuxManager } from './terminal/manager.js';

const execFileAsync = promisify(execFile);

const TEMP_ROOT = '/tmp/opencode';
fs.mkdirSync(TEMP_ROOT, { recursive: true });

const SESSION_SECRET = 'lifecycle-test-session-secret-0123456789';
const INITIAL_PASSWORD = 'correct horse battery staple';

// Isolate every tmux -L socket this file creates (the sockets themselves are
// per-project UUIDs; TMUX_TMPDIR keeps them out of the shared /tmp).
const TMUX_TMP = fs.mkdtempSync(path.join(TEMP_ROOT, 'wd-lifecycle-tmux-'));
process.env['TMUX_TMPDIR'] = TMUX_TMP;

interface TestApp {
  app: FastifyInstance;
  dir: string;
  dbPath: string;
  dataDir: string;
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(TEMP_ROOT, prefix));
}

function cleanupTestDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

async function buildApp(options: { dbPath?: string; dataDir?: string } = {}): Promise<TestApp> {
  const dir = makeTempDir('workdeck-lifecycle-');
  const dbPath = options.dbPath ?? path.join(dir, 'workdeck.sqlite');
  const dataDir = options.dataDir ?? path.join(dir, 'data');
  const app = await createApp({
    logger: false,
    dbPath,
    dataDir,
    sessionSecret: SESSION_SECRET,
    initialPassword: INITIAL_PASSWORD,
    rateLimitMax: 1000,
  });
  return { app, dir, dbPath, dataDir };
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
}

interface AuthedSession {
  jar: CookieJar;
  userId: string;
  csrfToken: string;
}

/** Login + GET /auth/session → cookie jar with session and CSRF token. */
async function openSession(app: FastifyInstance): Promise<AuthedSession> {
  const loginResponse = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { password: INITIAL_PASSWORD },
  });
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

async function localHostId(app: FastifyInstance, session: AuthedSession): Promise<string> {
  const response = await app.inject({
    method: 'GET',
    url: '/api/v1/hosts',
    headers: { cookie: session.jar.header() },
  });
  const hosts = response.json() as Host[];
  const local = hosts.find((host) => host.kind === 'local');
  if (local === undefined) throw new Error('local host missing');
  return local.id;
}

async function createProject(
  app: FastifyInstance,
  session: AuthedSession,
  name: string,
  rootPath: string,
): Promise<Project> {
  const hostId = await localHostId(app, session);
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    headers: authHeaders(session),
    payload: { name, connectionId: hostId, rootPath },
  });
  expect(response.statusCode).toBe(201);
  return response.json() as Project;
}

async function createTerminal(
  app: FastifyInstance,
  session: AuthedSession,
  projectId: string,
  payload: object,
  options: { idempotencyKey?: string } = {},
): Promise<Operation> {
  const response = await app.inject({
    method: 'POST',
    url: `/api/v1/projects/${projectId}/terminals`,
    headers: {
      ...authHeaders(session),
      ...(options.idempotencyKey === undefined ? {} : { 'idempotency-key': options.idempotencyKey }),
    },
    payload,
  });
  expect(response.statusCode).toBe(202);
  const operation = response.json() as Operation;
  expect(operation.state).toBe('succeeded');
  expect(operation.result).toBeDefined();
  return operation;
}

const rootShellBody = (name: string): object => ({
  name,
  directory: { mode: 'root' },
  launch: { runtime: 'shell' },
});

/**
 * Independent verification through tmux itself (never through the code under
 * test): the session names live in the project's own -L socket.
 */
async function listSessions(dataDir: string, projectId: string): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync(
      'tmux',
      [
        '-L',
        tmuxSocketName(projectId),
        '-f',
        path.join(dataDir, 'tmux.conf'),
        'list-sessions',
        '-F',
        '#{session_name}',
      ],
      { encoding: 'utf8' },
    );
    return stdout.split('\n').filter((line) => line !== '');
  } catch {
    // No server running for the socket: no sessions.
    return [];
  }
}

/** Kill only the tmux server Workdeck itself created for the project. */
async function killTmuxServer(dataDir: string, projectId: string): Promise<void> {
  await execFileAsync('tmux', [
    '-L',
    tmuxSocketName(projectId),
    '-f',
    path.join(dataDir, 'tmux.conf'),
    'kill-server',
  ]).catch(() => {});
}

/** A real git repository with a real commit (for branch/git probes). */
async function makeRepoDir(prefix: string): Promise<string> {
  const repoDir = makeTempDir(prefix);
  await execFileAsync('git', ['init'], { cwd: repoDir });
  await execFileAsync(
    'git',
    ['-c', 'user.email=workdeck@test', '-c', 'user.name=Workdeck Test', 'commit', '--allow-empty', '-m', 'initial'],
    { cwd: repoDir },
  );
  return repoDir;
}

// ---------------------------------------------------------------------------
// Projects: patch, open, confirmed delete
// ---------------------------------------------------------------------------

describe('projects: patch, open and confirmed delete', () => {
  let test: TestApp;
  let session: AuthedSession;
  let projectA: Project;
  let projectB: Project;
  let terminalA: Terminal;
  let terminalB: Terminal;
  let rootDirA: string;
  let rootDirB: string;

  beforeAll(async () => {
    test = await buildApp();
    session = await openSession(test.app);
    rootDirA = makeTempDir('wd-proj-a-');
    rootDirB = makeTempDir('wd-proj-b-');
    projectA = await createProject(test.app, session, 'Alpha', rootDirA);
    projectB = await createProject(test.app, session, 'Beta', rootDirB);
    terminalA = (await createTerminal(test.app, session, projectA.id, rootShellBody('Alpha shell'))).result as Terminal;
    terminalB = (await createTerminal(test.app, session, projectB.id, rootShellBody('Beta shell'))).result as Terminal;
  });

  afterAll(async () => {
    await killTmuxServer(test.dataDir, projectA.id);
    await killTmuxServer(test.dataDir, projectB.id);
    await test.app.close();
    cleanupTestDir(test.dir);
    cleanupTestDir(rootDirA);
    cleanupTestDir(rootDirB);
  });

  it('renames a project and persists the terminal selection', async () => {
    const renamed = await test.app.inject({
      method: 'PATCH',
      url: `/api/v1/projects/${projectA.id}`,
      headers: authHeaders(session),
      payload: { name: 'Alpha renamed' },
    });
    expect(renamed.statusCode).toBe(200);
    const project = renamed.json() as Project;
    expect(project.id).toBe(projectA.id);
    expect(project.name).toBe('Alpha renamed');

    const selected = await test.app.inject({
      method: 'PATCH',
      url: `/api/v1/projects/${projectA.id}`,
      headers: authHeaders(session),
      payload: { selectedTerminalId: terminalA.id },
    });
    expect(selected.statusCode).toBe(200);
    expect((selected.json() as Project).selectedTerminalId).toBe(terminalA.id);

    const cleared = await test.app.inject({
      method: 'PATCH',
      url: `/api/v1/projects/${projectA.id}`,
      headers: authHeaders(session),
      payload: { selectedTerminalId: null },
    });
    expect(cleared.statusCode).toBe(200);
    expect((cleared.json() as Project).selectedTerminalId).toBeNull();
  });

  it('rejects an invalid patch body and a foreign selectedTerminalId', async () => {
    const emptyName = await test.app.inject({
      method: 'PATCH',
      url: `/api/v1/projects/${projectA.id}`,
      headers: authHeaders(session),
      payload: { name: '' },
    });
    const body = expectErrorBody(emptyName, 400, 'VALIDATION_ERROR');
    expect(body.error.field).toContain('name');

    // A terminal of another project is indistinguishable from a missing one.
    const foreign = await test.app.inject({
      method: 'PATCH',
      url: `/api/v1/projects/${projectA.id}`,
      headers: authHeaders(session),
      payload: { selectedTerminalId: terminalB.id },
    });
    expectErrorBody(foreign, 404, 'TERMINAL_NOT_FOUND');

    const missing = await test.app.inject({
      method: 'PATCH',
      url: '/api/v1/projects/11111111-2222-4333-8444-555555555555',
      headers: authHeaders(session),
      payload: { name: 'Ghost' },
    });
    expectErrorBody(missing, 404, 'PROJECT_NOT_FOUND');
  });

  it('opens a project: stamps last_opened_at and returns project + terminals', async () => {
    const response = await test.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectA.id}/open`,
      headers: authHeaders(session),
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { project: Project; terminals: Terminal[] };
    expect(body.project.id).toBe(projectA.id);
    expect(body.project.lastOpenedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(body.project.name).toBe('Alpha renamed');
    expect(body.terminals.map((t) => t.id)).toContain(terminalA.id);

    // Same {project, terminals} shape as GET /projects/:id.
    const detail = await test.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectA.id}`,
      headers: { cookie: session.jar.header() },
    });
    const detailBody = detail.json() as { project: Project; terminals: Terminal[] };
    expect(detailBody.project.lastOpenedAt).toBe(body.project.lastOpenedAt);
    expect(detailBody.terminals.map((t) => t.id)).toEqual(body.terminals.map((t) => t.id));

    expectErrorBody(
      await test.app.inject({ method: 'POST', url: '/api/v1/projects/11111111-2222-4333-8444-555555555555/open', headers: authHeaders(session) }),
      404,
      'PROJECT_NOT_FOUND',
    );
  });

  it('requires authentication for patch, open and delete', async () => {
    expectErrorBody(
      await test.app.inject({ method: 'PATCH', url: `/api/v1/projects/${projectA.id}`, payload: { name: 'X' } }),
      401,
      'AUTH_REQUIRED',
    );
    expectErrorBody(
      await test.app.inject({ method: 'POST', url: `/api/v1/projects/${projectA.id}/open` }),
      401,
      'AUTH_REQUIRED',
    );
    expectErrorBody(
      await test.app.inject({ method: 'DELETE', url: `/api/v1/projects/${projectA.id}` }),
      401,
      'AUTH_REQUIRED',
    );
  });

  it('deletes a project with no live sessions without confirmation', async () => {
    const empty = await createProject(test.app, session, 'Empty', makeTempDir('wd-proj-empty-'));
    const response = await test.app.inject({
      method: 'DELETE',
      url: `/api/v1/projects/${empty.id}`,
      headers: authHeaders(session),
    });
    expect(response.statusCode).toBe(202);
    const operation = response.json() as Operation;
    expect(operation.state).toBe('succeeded');

    expectErrorBody(
      await test.app.inject({
        method: 'GET',
        url: `/api/v1/projects/${empty.id}`,
        headers: { cookie: session.jar.header() },
      }),
      404,
      'PROJECT_NOT_FOUND',
    );
  });

  it('refuses to delete a project with a live session unless confirmed', async () => {
    // Real session via the same manager the attach flow uses.
    const manager = new TmuxManager(test.dataDir);
    await manager.ensureSession({ id: projectA.id }, { id: terminalA.id, cwd: terminalA.cwd }, 80, 24);
    expect(await listSessions(test.dataDir, projectA.id)).toEqual([tmuxSessionName(terminalA.id)]);

    const unconfirmed = await test.app.inject({
      method: 'DELETE',
      url: `/api/v1/projects/${projectA.id}`,
      headers: authHeaders(session),
    });
    expectErrorBody(unconfirmed, 409, 'TERMINAL_ACTIVE');

    // Nothing happened: the project, its terminal and the session remain.
    expect(
      (await test.app.inject({
        method: 'GET',
        url: `/api/v1/projects/${projectA.id}`,
        headers: { cookie: session.jar.header() },
      })).statusCode,
    ).toBe(200);
    expect(await listSessions(test.dataDir, projectA.id)).toEqual([tmuxSessionName(terminalA.id)]);
  });

  it('confirmed delete kills the managed sessions and removes metadata only', async () => {
    // Beta also gets a live session: it must survive Alpha's deletion.
    const manager = new TmuxManager(test.dataDir);
    await manager.ensureSession({ id: projectB.id }, { id: terminalB.id, cwd: terminalB.cwd }, 80, 24);

    const response = await test.app.inject({
      method: 'DELETE',
      url: `/api/v1/projects/${projectA.id}?confirmedStop=true`,
      headers: { ...authHeaders(session), 'idempotency-key': 'delete-alpha-1' },
    });
    expect(response.statusCode).toBe(202);
    const operation = response.json() as Operation;
    expect(operation.state).toBe('succeeded');

    // The project's sessions are really gone; Beta's server is untouched.
    expect(await listSessions(test.dataDir, projectA.id)).toEqual([]);
    expect(await listSessions(test.dataDir, projectB.id)).toEqual([tmuxSessionName(terminalB.id)]);

    // Metadata gone; other project untouched; files never touched.
    expectErrorBody(
      await test.app.inject({
        method: 'GET',
        url: `/api/v1/projects/${projectA.id}`,
        headers: { cookie: session.jar.header() },
      }),
      404,
      'PROJECT_NOT_FOUND',
    );
    const betaDetail = await test.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectB.id}`,
      headers: { cookie: session.jar.header() },
    });
    expect(betaDetail.statusCode).toBe(200);
    expect((betaDetail.json() as { terminals: Terminal[] }).terminals.map((t) => t.id)).toContain(terminalB.id);
    expect(fs.existsSync(rootDirA)).toBe(true);
  });

  it('replays a confirmed delete after the project is gone', async () => {
    const first = await test.app.inject({
      method: 'DELETE',
      url: `/api/v1/projects/${projectB.id}?confirmedStop=true`,
      headers: { ...authHeaders(session), 'idempotency-key': 'delete-beta-1' },
    });
    expect(first.statusCode).toBe(202);
    const operation = first.json() as Operation;

    const replay = await test.app.inject({
      method: 'DELETE',
      url: `/api/v1/projects/${projectB.id}?confirmedStop=true`,
      headers: { ...authHeaders(session), 'idempotency-key': 'delete-beta-1' },
    });
    expect(replay.statusCode).toBe(202);
    expect((replay.json() as Operation).id).toBe(operation.id);

    // Same key, different request (no flag) → 409 IDEMPOTENCY_CONFLICT.
    const conflict = await test.app.inject({
      method: 'DELETE',
      url: `/api/v1/projects/${projectB.id}`,
      headers: { ...authHeaders(session), 'idempotency-key': 'delete-beta-1' },
    });
    expectErrorBody(conflict, 409, 'IDEMPOTENCY_CONFLICT');

    expect(fs.existsSync(rootDirB)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Hosts: local directory listing and probe
// ---------------------------------------------------------------------------

describe('hosts: local directory listing and probe-directory', () => {
  let test: TestApp;
  let session: AuthedSession;
  let hostId: string;
  let treeRoot: string;
  let treeReal: string;
  let repoDir: string;
  let plainDir: string;
  let sshHostId: string;

  beforeAll(async () => {
    test = await buildApp();
    session = await openSession(test.app);
    hostId = await localHostId(test.app, session);

    treeRoot = makeTempDir('wd-tree-');
    treeReal = path.join(treeRoot, 'real-target');
    fs.mkdirSync(treeReal);
    for (const name of ['zeta', 'alpha', 'beta']) {
      fs.mkdirSync(path.join(treeRoot, name));
    }
    fs.mkdirSync(path.join(treeRoot, 'locked'), { mode: 0o000 });
    fs.writeFileSync(path.join(treeRoot, 'notes.txt'), 'a file, not a directory');
    fs.symlinkSync(treeReal, path.join(treeRoot, 'link-to-real'));

    repoDir = await makeRepoDir('wd-probe-repo-');
    plainDir = makeTempDir('wd-probe-plain-');

    // A persisted ssh-kind host row (inserted directly). G3 answers ssh
    // hosts through the real transport; an unresolvable target gets the
    // honest HOST_UNREACHABLE error, never a fake listing.
    const database = createDatabase(test.dbPath);
    sshHostId = randomUUID();
    database.db
      .insert(hostsTable)
      .values({
        id: sshHostId,
        kind: 'ssh',
        label: 'Remote box',
        hostname: 'example.invalid',
        port: 22,
        username: 'user',
        authKind: 'password',
        credentialRef: null,
        trustedHostKeyRef: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
      .run();
    database.sqlite.close();
  });

  afterAll(async () => {
    await test.app.close();
    fs.chmodSync(path.join(treeRoot, 'locked'), 0o755);
    cleanupTestDir(test.dir);
    cleanupTestDir(treeRoot);
    cleanupTestDir(repoDir);
    cleanupTestDir(plainDir);
  });

  interface ListingEntry {
    name: string;
    path: string;
    isDirectory: boolean;
    accessible: boolean;
  }
  interface Listing {
    canonicalPath: string;
    parentPath: string;
    homePath: string;
    entries: ListingEntry[];
  }

  it('lists directories only, sorted, with the inaccessible one flagged', async () => {
    const response = await test.app.inject({
      method: 'GET',
      url: `/api/v1/hosts/${hostId}/directories?path=${encodeURIComponent(treeRoot)}`,
      headers: { cookie: session.jar.header() },
    });
    expect(response.statusCode).toBe(200);
    const listing = response.json() as Listing;
    expect(listing.canonicalPath).toBe(await fs.promises.realpath(treeRoot));
    expect(listing.parentPath).toBe(path.dirname(listing.canonicalPath));
    expect(listing.homePath).toBe(os.homedir());

    // Subdirectories only (the file is excluded), sorted by name, the
    // symlink to a directory included, the 0o000 dir flagged but present.
    expect(listing.entries.map((entry) => entry.name)).toEqual([
      'alpha',
      'beta',
      'link-to-real',
      'locked',
      'real-target',
      'zeta',
    ]);
    const byName = new Map(listing.entries.map((entry) => [entry.name, entry] as const));
    expect(byName.get('notes.txt')).toBeUndefined();
    for (const entry of listing.entries) {
      expect(entry.isDirectory).toBe(true);
      expect(entry.path).toBe(path.join(listing.canonicalPath, entry.name));
    }
    expect(byName.get('locked')?.accessible).toBe(false);
    expect(byName.get('alpha')?.accessible).toBe(true);
    expect(byName.get('zeta')?.accessible).toBe(true);
  });

  it('expands ~ to the backend home directory', async () => {
    const response = await test.app.inject({
      method: 'GET',
      url: `/api/v1/hosts/${hostId}/directories?path=${encodeURIComponent('~')}`,
      headers: { cookie: session.jar.header() },
    });
    expect(response.statusCode).toBe(200);
    const listing = response.json() as Listing;
    expect(listing.canonicalPath).toBe(await fs.promises.realpath(os.homedir()));
    expect(listing.homePath).toBe(os.homedir());
    expect(Array.isArray(listing.entries)).toBe(true);
  });

  it('rejects missing, relative and non-directory paths honestly', async () => {
    const missing = await test.app.inject({
      method: 'GET',
      url: `/api/v1/hosts/${hostId}/directories?path=${encodeURIComponent(path.join(treeRoot, 'nope'))}`,
      headers: { cookie: session.jar.header() },
    });
    expectErrorBody(missing, 404, 'DIRECTORY_NOT_FOUND');

    const relative = await test.app.inject({
      method: 'GET',
      url: `/api/v1/hosts/${hostId}/directories?path=relative/path`,
      headers: { cookie: session.jar.header() },
    });
    expectErrorBody(relative, 400, 'INVALID_PATH');

    const file = await test.app.inject({
      method: 'GET',
      url: `/api/v1/hosts/${hostId}/directories?path=${encodeURIComponent(path.join(treeRoot, 'notes.txt'))}`,
      headers: { cookie: session.jar.header() },
    });
    expectErrorBody(file, 400, 'INVALID_PATH');
  });

  it('answers ssh and unknown hosts with honest errors and requires auth', async () => {
    const ssh = await test.app.inject({
      method: 'GET',
      url: `/api/v1/hosts/${sshHostId}/directories?path=/`,
      headers: { cookie: session.jar.header() },
    });
    expectErrorBody(ssh, 503, 'HOST_UNREACHABLE');

    const unknown = await test.app.inject({
      method: 'GET',
      url: '/api/v1/hosts/11111111-2222-4333-8444-555555555555/directories?path=/',
      headers: { cookie: session.jar.header() },
    });
    expectErrorBody(unknown, 404, 'VALIDATION_ERROR');

    expectErrorBody(
      await test.app.inject({ method: 'GET', url: `/api/v1/hosts/${hostId}/directories?path=/` }),
      401,
      'AUTH_REQUIRED',
    );
  });

  it('probes a git repository with real branch and head', async () => {
    const response = await test.app.inject({
      method: 'POST',
      url: `/api/v1/hosts/${hostId}/probe-directory`,
      headers: authHeaders(session),
      payload: { path: repoDir },
    });
    expect(response.statusCode).toBe(200);
    const probe = response.json() as {
      canonicalPath: string;
      accessible: boolean;
      git: { available: boolean; isRepo: boolean; currentBranch: string | null; head: string | null };
    };
    expect(probe.canonicalPath).toBe(await fs.promises.realpath(repoDir));
    expect(probe.accessible).toBe(true);
    expect(probe.git.available).toBe(true);
    expect(probe.git.isRepo).toBe(true);
    expect(probe.git.currentBranch).toBeTypeOf('string');
    expect(probe.git.head).toMatch(/^[0-9a-f]{40}$/);
  });

  it('probes a plain directory as not-a-repo and a missing path as inaccessible', async () => {
    const plain = await test.app.inject({
      method: 'POST',
      url: `/api/v1/hosts/${hostId}/probe-directory`,
      headers: authHeaders(session),
      payload: { path: plainDir },
    });
    expect(plain.statusCode).toBe(200);
    const plainProbe = plain.json() as {
      accessible: boolean;
      git: { available: boolean; isRepo: boolean; currentBranch: string | null; head: string | null };
    };
    expect(plainProbe.accessible).toBe(true);
    expect(plainProbe.git.isRepo).toBe(false);
    expect(plainProbe.git.currentBranch).toBeNull();
    expect(plainProbe.git.head).toBeNull();

    const missing = await test.app.inject({
      method: 'POST',
      url: `/api/v1/hosts/${hostId}/probe-directory`,
      headers: authHeaders(session),
      payload: { path: path.join(plainDir, 'does-not-exist') },
    });
    expect(missing.statusCode).toBe(200);
    const missingProbe = missing.json() as { accessible: boolean; git: { isRepo: boolean } };
    expect(missingProbe.accessible).toBe(false);
    expect(missingProbe.git.isRepo).toBe(false);
  });

  it('validates probe bodies and host ids, and requires auth', async () => {
    expectErrorBody(
      await test.app.inject({
        method: 'POST',
        url: `/api/v1/hosts/${hostId}/probe-directory`,
        headers: authHeaders(session),
        payload: { path: 'relative/path' },
      }),
      400,
      'INVALID_PATH',
    );
    expectErrorBody(
      await test.app.inject({
        method: 'POST',
        url: `/api/v1/hosts/${hostId}/probe-directory`,
        headers: authHeaders(session),
        payload: {},
      }),
      400,
      'VALIDATION_ERROR',
    );
    const ssh = await test.app.inject({
      method: 'POST',
      url: `/api/v1/hosts/${sshHostId}/probe-directory`,
      headers: authHeaders(session),
      payload: { path: '/some/remote/dir' },
    });
    expectErrorBody(ssh, 503, 'HOST_UNREACHABLE');
    expectErrorBody(
      await test.app.inject({
        method: 'POST',
        url: `/api/v1/hosts/${hostId}/probe-directory`,
        payload: { path: '/tmp' },
      }),
      401,
      'AUTH_REQUIRED',
    );
  });
});

// ---------------------------------------------------------------------------
// Terminals: patch, stop, restart, delete
// ---------------------------------------------------------------------------

describe('terminals: patch, stop, restart and delete lifecycle', () => {
  let test: TestApp;
  let session: AuthedSession;
  let projectA: Project;
  let projectB: Project;
  let repoDir: string;
  let customDir: string;

  beforeAll(async () => {
    test = await buildApp();
    session = await openSession(test.app);
    repoDir = await makeRepoDir('wd-term-repo-');
    projectA = await createProject(test.app, session, 'Repo project', repoDir);
    projectB = await createProject(test.app, session, 'Plain project', makeTempDir('wd-term-plain-'));
    customDir = path.join(repoDir, 'packages-tmp');
    fs.mkdirSync(customDir);
  });

  afterAll(async () => {
    await killTmuxServer(test.dataDir, projectA.id);
    await killTmuxServer(test.dataDir, projectB.id);
    await test.app.close();
    cleanupTestDir(test.dir);
    cleanupTestDir(repoDir);
  });

  it('stores the observed branch on create for root and custom modes', async () => {
    const rootTerminal = (await createTerminal(test.app, session, projectA.id, rootShellBody('Root in repo'))).result as Terminal;
    expect(rootTerminal.cwd).toBe(projectA.rootPath);
    expect(rootTerminal.branch).toBeTypeOf('string');
    expect(rootTerminal.branch!.length).toBeGreaterThan(0);

    // Custom mode inside the same repository: realpath cwd, same branch.
    const custom = await createTerminal(test.app, session, projectA.id, {
      name: 'Custom in repo',
      directory: { mode: 'custom', path: customDir },
      launch: { runtime: 'shell' },
    });
    const customTerminal = custom.result as Terminal;
    expect(customTerminal.directoryMode).toBe('custom');
    expect(customTerminal.cwd).toBe(customDir);
    expect(customTerminal.branch).toBe(rootTerminal.branch);

    // A plain directory outside any repository stores no fabricated branch.
    const plainTerminal = (await createTerminal(test.app, session, projectB.id, rootShellBody('Plain shell'))).result as Terminal;
    expect(plainTerminal.branch).toBeNull();
  });

  it('patches name and fontPx and validates the font against FONT_SIZES', async () => {
    const created = (await createTerminal(test.app, session, projectA.id, rootShellBody('Patched shell'))).result as Terminal;

    const patched = await test.app.inject({
      method: 'PATCH',
      url: `/api/v1/projects/${projectA.id}/terminals/${created.id}`,
      headers: authHeaders(session),
      payload: { name: 'Patched shell II', fontPx: 20 },
    });
    expect(patched.statusCode).toBe(200);
    const terminal = patched.json() as Terminal;
    expect(terminal.name).toBe('Patched shell II');
    expect(terminal.fontPx).toBe(20);

    const badFont = await test.app.inject({
      method: 'PATCH',
      url: `/api/v1/projects/${projectA.id}/terminals/${created.id}`,
      headers: authHeaders(session),
      payload: { fontPx: 11 },
    });
    const body = expectErrorBody(badFont, 400, 'VALIDATION_ERROR');
    expect(body.error.field).toContain('fontPx');

    const emptyName = await test.app.inject({
      method: 'PATCH',
      url: `/api/v1/projects/${projectA.id}/terminals/${created.id}`,
      headers: authHeaders(session),
      payload: { name: '' },
    });
    expectErrorBody(emptyName, 400, 'VALIDATION_ERROR');

    // Cross-project and unknown ids are TERMINAL_NOT_FOUND / PROJECT_NOT_FOUND.
    const foreign = await createTerminal(test.app, session, projectB.id, rootShellBody('Beta shell'));
    const foreignTerminal = foreign.result as Terminal;
    expectErrorBody(
      await test.app.inject({
        method: 'PATCH',
        url: `/api/v1/projects/${projectA.id}/terminals/${foreignTerminal.id}`,
        headers: authHeaders(session),
        payload: { name: 'Stolen' },
      }),
      404,
      'TERMINAL_NOT_FOUND',
    );
    expectErrorBody(
      await test.app.inject({
        method: 'PATCH',
        url: `/api/v1/projects/11111111-2222-4333-8444-555555555555/terminals/${created.id}`,
        headers: authHeaders(session),
        payload: { name: 'X' },
      }),
      404,
      'PROJECT_NOT_FOUND',
    );
    expectErrorBody(
      await test.app.inject({
        method: 'PATCH',
        url: `/api/v1/projects/${projectA.id}/terminals/${created.id}`,
        payload: { name: 'X' },
      }),
      401,
      'AUTH_REQUIRED',
    );
  });

  it('stops a REAL session: kill is verified through tmux itself', async () => {
    const created = (await createTerminal(test.app, session, projectA.id, rootShellBody('Stop me'))).result as Terminal;

    // No confirmation → honest validation error, nothing stopped.
    expectErrorBody(
      await test.app.inject({
        method: 'POST',
        url: `/api/v1/projects/${projectA.id}/terminals/${created.id}/stop`,
        headers: authHeaders(session),
        payload: {},
      }),
      400,
      'VALIDATION_ERROR',
    );

    // The attach seam (what the WSS relay runs) creates the real session.
    const manager = new TmuxManager(test.dataDir);
    await manager.ensureSession({ id: projectA.id }, { id: created.id, cwd: created.cwd }, 80, 24);
    expect(await listSessions(test.dataDir, projectA.id)).toContain(tmuxSessionName(created.id));

    const stop = await test.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectA.id}/terminals/${created.id}/stop`,
      headers: { ...authHeaders(session), 'idempotency-key': 'stop-1' },
      payload: { confirmed: true },
    });
    expect(stop.statusCode).toBe(202);
    const stopOperation = stop.json() as Operation;
    expect(stopOperation.state).toBe('succeeded');
    expect((stopOperation.result as Terminal).process).toBe('stopped');

    // REALITY check via tmux, not via the DTO.
    expect(await listSessions(test.dataDir, projectA.id)).not.toContain(tmuxSessionName(created.id));

    const fetched = await test.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectA.id}/terminals/${created.id}`,
      headers: { cookie: session.jar.header() },
    });
    const terminal = fetched.json() as Terminal;
    expect(terminal.process).toBe('stopped');
    // Observations survive, not erased by the stop.
    expect(terminal.branch).toBeTypeOf('string');

    // Idempotent replay: same key → the SAME operation, no second kill.
    const replay = await test.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectA.id}/terminals/${created.id}/stop`,
      headers: { ...authHeaders(session), 'idempotency-key': 'stop-1' },
      payload: { confirmed: true },
    });
    expect(replay.statusCode).toBe(202);
    expect((replay.json() as Operation).id).toBe(stopOperation.id);

    // Same key on a different operation type → 409.
    expectErrorBody(
      await test.app.inject({
        method: 'POST',
        url: `/api/v1/projects/${projectA.id}/terminals/${created.id}/restart`,
        headers: { ...authHeaders(session), 'idempotency-key': 'stop-1' },
        payload: { confirmed: true },
      }),
      409,
      'IDEMPOTENCY_CONFLICT',
    );

    expectErrorBody(
      await test.app.inject({
        method: 'POST',
        url: `/api/v1/projects/${projectA.id}/terminals/${created.id}/stop`,
        payload: { confirmed: true },
      }),
      401,
      'AUTH_REQUIRED',
    );
  });

  it('restarts into the existing cwd with exactly one new session', async () => {
    const created = (await createTerminal(test.app, session, projectA.id, rootShellBody('Restart me'))).result as Terminal;
    const manager = new TmuxManager(test.dataDir);
    await manager.ensureSession({ id: projectA.id }, { id: created.id, cwd: created.cwd }, 80, 24);

    // Stop it first so restart starts from a really dead session.
    await test.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectA.id}/terminals/${created.id}/stop`,
      headers: authHeaders(session),
      payload: { confirmed: true },
    });
    expect(await listSessions(test.dataDir, projectA.id)).not.toContain(tmuxSessionName(created.id));

    const restart = await test.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectA.id}/terminals/${created.id}/restart`,
      headers: { ...authHeaders(session), 'idempotency-key': 'restart-1' },
      payload: { confirmed: true },
    });
    expect(restart.statusCode).toBe(202);
    const restartOperation = restart.json() as Operation;
    expect(restartOperation.state).toBe('succeeded');
    const restarted = restartOperation.result as Terminal;
    expect(restarted.process).toBe('running');
    // The EXISTING cwd — restart never moves or re-creates the directory.
    expect(restarted.cwd).toBe(created.cwd);

    // Exactly one session for this terminal exists now.
    expect(await listSessions(test.dataDir, projectA.id)).toEqual([tmuxSessionName(created.id)]);

    // Replay: same operation, still exactly one session (no duplicate).
    const replay = await test.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectA.id}/terminals/${created.id}/restart`,
      headers: { ...authHeaders(session), 'idempotency-key': 'restart-1' },
      payload: { confirmed: true },
    });
    expect(replay.statusCode).toBe(202);
    expect((replay.json() as Operation).id).toBe(restartOperation.id);
    expect(await listSessions(test.dataDir, projectA.id)).toEqual([tmuxSessionName(created.id)]);

    expectErrorBody(
      await test.app.inject({
        method: 'POST',
        url: `/api/v1/projects/${projectA.id}/terminals/${created.id}/restart`,
        headers: authHeaders(session),
        payload: { confirmed: false },
      }),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('delete: 409 while live without confirmation, then metadata-only removal', async () => {
    const created = (await createTerminal(test.app, session, projectA.id, rootShellBody('Delete me'))).result as Terminal;
    const manager = new TmuxManager(test.dataDir);
    await manager.ensureSession({ id: projectA.id }, { id: created.id, cwd: created.cwd }, 80, 24);

    const unconfirmed = await test.app.inject({
      method: 'DELETE',
      url: `/api/v1/projects/${projectA.id}/terminals/${created.id}`,
      headers: authHeaders(session),
    });
    expectErrorBody(unconfirmed, 409, 'TERMINAL_ACTIVE');
    expect(await listSessions(test.dataDir, projectA.id)).toContain(tmuxSessionName(created.id));

    const confirmed = await test.app.inject({
      method: 'DELETE',
      url: `/api/v1/projects/${projectA.id}/terminals/${created.id}?confirmedStop=true`,
      headers: { ...authHeaders(session), 'idempotency-key': 'delete-terminal-1' },
    });
    expect(confirmed.statusCode).toBe(202);
    const operation = confirmed.json() as Operation;
    expect(operation.state).toBe('succeeded');

    // The session is really dead and the metadata is gone…
    expect(await listSessions(test.dataDir, projectA.id)).not.toContain(tmuxSessionName(created.id));
    expectErrorBody(
      await test.app.inject({
        method: 'GET',
        url: `/api/v1/projects/${projectA.id}/terminals/${created.id}`,
        headers: { cookie: session.jar.header() },
      }),
      404,
      'TERMINAL_NOT_FOUND',
    );
    // …but the files (the cwd directory itself) are never touched.
    expect(fs.existsSync(created.cwd)).toBe(true);
    expect(fs.existsSync(repoDir)).toBe(true);

    // Replay after deletion returns the SAME operation.
    const replay = await test.app.inject({
      method: 'DELETE',
      url: `/api/v1/projects/${projectA.id}/terminals/${created.id}?confirmedStop=true`,
      headers: { ...authHeaders(session), 'idempotency-key': 'delete-terminal-1' },
    });
    expect(replay.statusCode).toBe(202);
    expect((replay.json() as Operation).id).toBe(operation.id);
  });

  it('deleting the selected terminal clears the project selection', async () => {
    const created = (await createTerminal(test.app, session, projectB.id, rootShellBody('Selected'))).result as Terminal;
    const selected = await test.app.inject({
      method: 'PATCH',
      url: `/api/v1/projects/${projectB.id}`,
      headers: authHeaders(session),
      payload: { selectedTerminalId: created.id },
    });
    expect((selected.json() as Project).selectedTerminalId).toBe(created.id);

    // No live session: deletion needs no confirmation.
    const response = await test.app.inject({
      method: 'DELETE',
      url: `/api/v1/projects/${projectB.id}/terminals/${created.id}`,
      headers: authHeaders(session),
    });
    expect(response.statusCode).toBe(202);

    const detail = await test.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectB.id}`,
      headers: { cookie: session.jar.header() },
    });
    expect((detail.json() as { project: Project }).project.selectedTerminalId).toBeNull();
  });

  it('stops cleanly when the terminal never had a session', async () => {
    const created = (await createTerminal(test.app, session, projectB.id, rootShellBody('Never attached'))).result as Terminal;
    const response = await test.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectB.id}/terminals/${created.id}/stop`,
      headers: authHeaders(session),
      payload: { confirmed: true },
    });
    expect(response.statusCode).toBe(202);
    const operation = response.json() as Operation;
    expect((operation.result as Terminal).process).toBe('stopped');
  });
});

// ---------------------------------------------------------------------------
// Preferences
// ---------------------------------------------------------------------------

describe('preferences: roundtrip with optimistic version', () => {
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

  it('bootstraps honest defaults on first access', async () => {
    const response = await test.app.inject({
      method: 'GET',
      url: '/api/v1/preferences',
      headers: { cookie: session.jar.header() },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ sounds: true, pushEnabled: false, version: 1 });

    // Reads never bump the version.
    const again = await test.app.inject({
      method: 'GET',
      url: '/api/v1/preferences',
      headers: { cookie: session.jar.header() },
    });
    expect((again.json() as { version: number }).version).toBe(1);
  });

  it('rejects enabling push without an active subscription without bumping the version', async () => {
    const rejected = await test.app.inject({
      method: 'PATCH',
      url: '/api/v1/preferences',
      headers: authHeaders(session),
      payload: { sounds: false, pushEnabled: true, version: 1 },
    });
    expectErrorBody(rejected, 409, 'PUSH_SUBSCRIPTION_REQUIRED');

    const after = await test.app.inject({
      method: 'GET',
      url: '/api/v1/preferences',
      headers: { cookie: session.jar.header() },
    });
    expect(after.json()).toEqual({ sounds: true, pushEnabled: false, version: 1 });
  });

  it('patches with the current version and bumps it (disabling push is always allowed)', async () => {
    const response = await test.app.inject({
      method: 'PATCH',
      url: '/api/v1/preferences',
      headers: authHeaders(session),
      payload: { sounds: false, pushEnabled: false, version: 1 },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ sounds: false, pushEnabled: false, version: 2 });
  });

  it('rejects a stale version with 409 VERSION_CONFLICT', async () => {
    const stale = await test.app.inject({
      method: 'PATCH',
      url: '/api/v1/preferences',
      headers: authHeaders(session),
      payload: { sounds: true, version: 1 },
    });
    const body = expectErrorBody(stale, 409, 'VERSION_CONFLICT');
    expect(body.error.details).toMatchObject({ currentVersion: 2 });

    const fresh = await test.app.inject({
      method: 'PATCH',
      url: '/api/v1/preferences',
      headers: authHeaders(session),
      payload: { sounds: true, version: 2 },
    });
    expect(fresh.statusCode).toBe(200);
    expect(fresh.json()).toEqual({ sounds: true, pushEnabled: false, version: 3 });
  });

  it('validates the body and requires authentication', async () => {
    expectErrorBody(
      await test.app.inject({
        method: 'PATCH',
        url: '/api/v1/preferences',
        headers: authHeaders(session),
        payload: { sounds: true },
      }),
      400,
      'VALIDATION_ERROR',
    );
    expectErrorBody(
      await test.app.inject({ method: 'GET', url: '/api/v1/preferences' }),
      401,
      'AUTH_REQUIRED',
    );
    expectErrorBody(
      await test.app.inject({
        method: 'PATCH',
        url: '/api/v1/preferences',
        payload: { sounds: true, version: 3 },
      }),
      401,
      'AUTH_REQUIRED',
    );
  });
});

// ---------------------------------------------------------------------------
// Boot reconcile across backend restarts
// ---------------------------------------------------------------------------

describe('boot reconcile: process state from reality across restarts', () => {
  const dbPath = path.join(makeTempDir('wd-reconcile-root-'), 'workdeck.sqlite');
  const dataDir = makeTempDir('wd-reconcile-data-');
  const rootDir = makeTempDir('wd-reconcile-cwd-');
  let projectId = '';
  let terminalId = '';

  afterAll(async () => {
    if (projectId !== '') await killTmuxServer(dataDir, projectId);
    cleanupTestDir(path.dirname(dbPath));
    cleanupTestDir(dataDir);
    cleanupTestDir(rootDir);
  });

  it('cycle 1: create a terminal and bring its session to life', async () => {
    const test = await buildApp({ dbPath, dataDir });
    try {
      const session = await openSession(test.app);
      const project = await createProject(test.app, session, 'Survivor', rootDir);
      projectId = project.id;
      const operation = await createTerminal(test.app, session, project.id, rootShellBody('Survivor shell'));
      terminalId = (operation.result as Terminal).id;

      // Attaching is what creates the session (the WSS relay calls exactly
      // this manager seam); here the same call stands in for the attach.
      const manager = new TmuxManager(dataDir);
      await manager.ensureSession({ id: project.id }, { id: terminalId, cwd: rootDir }, 80, 24);
      expect(await listSessions(dataDir, project.id)).toEqual([tmuxSessionName(terminalId)]);
    } finally {
      await test.app.close();
    }
  });

  it('cycle 2: the survived session reports process running', async () => {
    // The tmux server is an independent process: the session really
    // survived the backend death.
    expect(await listSessions(dataDir, projectId)).toEqual([tmuxSessionName(terminalId)]);

    const test = await buildApp({ dbPath, dataDir });
    try {
      const session = await openSession(test.app);
      const fetched = await test.app.inject({
        method: 'GET',
        url: `/api/v1/projects/${projectId}/terminals/${terminalId}`,
        headers: { cookie: session.jar.header() },
      });
      expect(fetched.statusCode).toBe(200);
      const terminal = fetched.json() as Terminal;
      expect(terminal.process).toBe('running');

      // Same observation via the project detail list.
      const detail = await test.app.inject({
        method: 'GET',
        url: `/api/v1/projects/${projectId}`,
        headers: { cookie: session.jar.header() },
      });
      const terminals = (detail.json() as { terminals: Terminal[] }).terminals;
      expect(terminals.find((t) => t.id === terminalId)?.process).toBe('running');

      // Stop it for cycle 3: a REAL kill, confirmed.
      const stop = await test.app.inject({
        method: 'POST',
        url: `/api/v1/projects/${projectId}/terminals/${terminalId}/stop`,
        headers: authHeaders(session),
        payload: { confirmed: true },
      });
      expect(stop.statusCode).toBe(202);
      expect(await listSessions(dataDir, projectId)).toEqual([]);
    } finally {
      await test.app.close();
    }
  });

  it('cycle 3: the stopped terminal reports process stopped', async () => {
    const test = await buildApp({ dbPath, dataDir });
    try {
      const session = await openSession(test.app);
      const fetched = await test.app.inject({
        method: 'GET',
        url: `/api/v1/projects/${projectId}/terminals/${terminalId}`,
        headers: { cookie: session.jar.header() },
      });
      expect(fetched.statusCode).toBe(200);
      const terminal = fetched.json() as Terminal;
      expect(terminal.process).toBe('stopped');
    } finally {
      await test.app.close();
    }
  });
});
