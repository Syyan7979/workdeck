/**
 * G3 end-to-end SSH tests against a REAL sshd (src/ssh-harness/sshd.ts) —
 * no mocks, no fake signals. The harness spawns /usr/sbin/sshd on a free
 * localhost port with a fresh host key and fresh client keypairs; the ssh
 * client side is isolated through the WORKDECK_SSH_CONFIG sandbox config.
 *
 * Covered (plain-key harness):
 * 1. full draft lifecycle: keyscan → fingerprint challenge (asserted
 *    equal to `ssh-keygen -lf` of the harness host key) → accept →
 *    known_hosts written → BatchMode connect → ready + persisted ssh host
 *    row (credential_ref NULL, trusted_host_key_ref = fingerprint).
 * 2. browse + probe over the transport (directories only, sorted,
 *    inaccessible flagged, ~ expansion, canonicalization, target git).
 * 3. project create via the ssh draft with REMOTE rootPath validation.
 * 4. persisted hosts: GET /hosts with real on-demand status, directories
 *    + probe on the host row.
 * 5. auth failure (authorized_keys emptied) → disconnected + honest
 *    SSH_AUTH_FAILED re-auth error.
 * 6. host-key changed: tampered known_hosts → 502 SSH_HOST_KEY_CHANGED,
 *    no auto-trust, explicit re-accept replaces the entry and works.
 * 7. connect attempt BEFORE trust → honest 409/422, nothing auto-added.
 * 8. fingerprint rejection → failed state; one-use challenges; DELETE.
 * 9. 401/CSRF on every new endpoint.
 *
 * Passphrase harness: the real ephemeral key_passphrase challenge flow
 * (wrong passphrase re-prompt, correct passphrase → ready, credential
 * never persisted anywhere in the DB), plus the honest password-kind
 * failure when the server offers no password auth.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '@workdeck/database';
import { startSshd, type SshdHarness } from './sshd.js';
import {
  SESSION_SECRET,
  authHeaders,
  buildApp,
  cleanupTestDir,
  makeTempDir,
  openSession,
  type AuthedSession,
  type TestApp,
} from './http.js';
import { SESSION_COOKIE, createSessionValue } from '../plugins/auth.js';
import { controlPathFor } from '../target/runner.js';

const execFileAsync = promisify(execFile);

interface Challenge {
  challengeId: string;
  kind: string;
  fingerprint?: string;
  keyType?: string;
  prompt?: string;
}

interface DraftResponse {
  connectionId: string;
  kind: string;
  state: string;
  challenges?: Challenge[];
  host?: {
    id: string;
    kind: string;
    label: string;
    connection: string;
    hostname?: string;
    port?: number;
    username?: string;
    authKind?: string;
  };
}

interface Listing {
  canonicalPath: string;
  parentPath: string;
  homePath: string;
  entries: Array<{ name: string; path: string; isDirectory: boolean; accessible: boolean }>;
}

interface Injected {
  statusCode: number;
  body: Record<string, unknown>;
}

/** app.inject with JSON parsing and default auth headers. */
async function inject(
  app: TestApp['app'],
  session: AuthedSession,
  method: string,
  url: string,
  payload?: unknown,
  options: { csrf?: boolean } = {},
): Promise<Injected> {
  const hasBody = method === 'POST' || method === 'PUT' || method === 'PATCH';
  const response = await app.inject({
    method,
    url,
    ...(hasBody && payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
    headers: authHeaders(session, options),
  });
  const raw = response.body;
  return {
    statusCode: response.statusCode,
    body: raw === '' ? {} : (JSON.parse(raw) as Record<string, unknown>),
  };
}

function expectError(injected: Injected, status: number, code: string): void {
  expect(injected.statusCode, JSON.stringify(injected.body)).toBe(status);
  const error = (injected.body as { error?: { code?: string; message?: string } }).error;
  expect(error?.code, JSON.stringify(injected.body)).toBe(code);
  expect(error?.message ?? '').not.toBe('');
}

/** A second authenticated user cookie signed with the test session secret. */
async function openSignedSession(app: TestApp['app'], userId: string): Promise<AuthedSession> {
  const expEpoch = Math.floor((Date.now() + 60 * 60 * 1000) / 1000);
  const cookie = `${SESSION_COOKIE}=${createSessionValue(SESSION_SECRET, userId, expEpoch)}`;
  const response = await app.inject({
    method: 'GET',
    url: '/api/v1/auth/session',
    headers: { cookie },
  });
  expect(response.statusCode).toBe(200);
  const body = response.json() as { userId: string; csrfToken: string };
  expect(body.userId).toBe(userId);
  const cookies = [
    cookie,
    ...response.cookies.map((entry) => `${entry.name}=${entry.value}`),
  ].join('; ');
  return {
    jar: { header: () => cookies, absorb: () => undefined } as never,
    userId,
    csrfToken: body.csrfToken,
  };
}

/** Ask every ControlMaster socket in a data dir to exit (test isolation). */
async function closeControlMasters(dataDir: string): Promise<void> {
  const cmDir = path.join(dataDir, 'cm');
  if (!fs.existsSync(cmDir)) return;
  for (const entry of fs.readdirSync(cmDir)) {
    await execFileAsync('ssh', [
      '-o',
      `ControlPath=${path.join(cmDir, entry)}`,
      '-O',
      'exit',
      `${os.userInfo().username}@127.0.0.1`,
    ]).catch(() => undefined);
  }
}

/** A localhost port that is currently closed (connection refused). */
function unusedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function makeRepo(dir: string): Promise<void> {
  await execFileAsync('git', ['init'], { cwd: dir });
  await execFileAsync(
    'git',
    ['-c', 'user.email=workdeck@test', '-c', 'user.name=Workdeck Test', 'commit', '--allow-empty', '-m', 'initial'],
    { cwd: dir },
  );
}

describe('G3 host connections against a real sshd', () => {
  describe('plain-key harness: lifecycle, browse, projects, status, host keys', () => {
    let harness: SshdHarness;
    let test: TestApp;
    let session: AuthedSession;
    let restoreConfig: () => void;

    let treeRoot: string;
    let repoDir: string;
    let plainDir: string;

    let draft: DraftResponse;
    let hostFingerprint: string;
    let realHostKeyBlob: string;
    let sshHostId: string;

    async function createDraft(authKind: string): Promise<DraftResponse> {
      const { statusCode, body } = await inject(test.app, session, 'POST', '/api/v1/host-connections', {
        kind: 'ssh',
        hostname: harness.hostname,
        port: harness.port,
        username: harness.username,
        authKind,
      });
      expect(statusCode, JSON.stringify(body)).toBe(200);
      return body as unknown as DraftResponse;
    }

    async function answer(
      connectionId: string,
      challengeId: string,
      payload: Record<string, unknown>,
    ): Promise<Injected> {
      return inject(
        test.app,
        session,
        'POST',
        `/api/v1/host-connections/${connectionId}/challenges/${challengeId}`,
        payload,
      );
    }

    beforeAll(async () => {
      harness = await startSshd({ authorize: ['plain'] });
      restoreConfig = harness.activateClientConfig();
      test = await buildApp({ dataDir: harness.dataDir, statusTtlMs: 200 });
      session = await openSession(test.app);
      hostFingerprint = await harness.hostKeyFingerprint();
      realHostKeyBlob = fs.readFileSync(`${harness.hostKeyPath}.pub`, 'utf8').trim().split(/\s+/)[1]!;
    });

    afterAll(async () => {
      await closeControlMasters(harness.dataDir).catch(() => undefined);
      await test.app.close();
      restoreConfig();
      await harness.stop();
      if (treeRoot !== undefined) {
        fs.chmodSync(path.join(treeRoot, 'locked'), 0o755);
        cleanupTestDir(treeRoot);
      }
      if (repoDir !== undefined) cleanupTestDir(repoDir);
      if (plainDir !== undefined) cleanupTestDir(plainDir);
      cleanupTestDir(test.dir);
    });

    it('presents the scanned fingerprint and grants nothing before trust', async () => {
      draft = await createDraft('key');
      expect(draft.state).toBe('challenges');
      expect(draft.kind).toBe('ssh');
      expect(draft.challenges).toHaveLength(1);
      const challenge = draft.challenges![0]!;
      expect(challenge.kind).toBe('host_key_fingerprint');
      // The presented fingerprint equals `ssh-keygen -lf` of the harness
      // host key — the scan is real, never fabricated.
      expect(challenge.fingerprint).toBe(hostFingerprint);
      expect(challenge.keyType).toBe('ssh-ed25519');

      // BEFORE trust: the managed known_hosts is empty and no connect
      // attempt has been made (nothing auto-added).
      expect(harness.knownHosts()).toBe('');

      // Connect attempts on a non-ready draft are refused honestly.
      const listing = await inject(
        test.app,
        session,
        'GET',
        `/api/v1/host-connections/${draft.connectionId}/directories?path=/`,
      );
      expectError(listing, 422, 'VALIDATION_ERROR');

      const tooEarlyProject = await inject(test.app, session, 'POST', '/api/v1/projects', {
        name: 'TooEarly',
        connectionId: draft.connectionId,
        rootPath: '/',
      });
      expectError(tooEarlyProject, 409, 'VALIDATION_ERROR');

      // Still nothing trusted.
      expect(harness.knownHosts()).toBe('');
    });

    it('accepts the fingerprint, writes known_hosts and reaches ready over BatchMode', async () => {
      const accepted = await answer(draft.connectionId, draft.challenges![0]!.challengeId, {
        accepted: true,
      });
      expect(accepted.statusCode).toBe(200);
      const body = accepted.body as unknown as DraftResponse;
      expect(body.state).toBe('ready');
      expect(body.host?.kind).toBe('ssh');
      expect(body.host?.connection).toBe('connected');
      sshHostId = body.host!.id;

      // The scanned key is now the trust entry.
      const knownHosts = harness.knownHosts();
      expect(knownHosts).toContain(`[${harness.hostname}]:${harness.port} ssh-ed25519`);
      expect(knownHosts).toContain(realHostKeyBlob);

      // The persisted hosts row: kind ssh, NULL credential ref (the OS ssh
      // config/agent is the credential source), trusted key = fingerprint.
      const database = createDatabase(test.dbPath);
      const row = database.sqlite
        .prepare('SELECT * FROM hosts WHERE kind = ?')
        .get('ssh') as {
        id: string;
        hostname: string;
        port: number;
        username: string;
        auth_kind: string;
        credential_ref: string | null;
        trusted_host_key_ref: string;
        workdeck_access_enabled: number;
        workdeck_access_generation: number;
      };
      database.sqlite.close();
      expect(row.id).toBe(sshHostId);
      expect(row.hostname).toBe(harness.hostname);
      expect(row.port).toBe(harness.port);
      expect(row.username).toBe(harness.username);
      expect(row.auth_kind).toBe('key');
      expect(row.credential_ref).toBeNull();
      expect(row.trusted_host_key_ref).toBe(hostFingerprint);
      expect(row.workdeck_access_enabled).toBe(1);
      expect(row.workdeck_access_generation).toBe(0);
    });

    it('treats answered challenges as one-use', async () => {
      const replay = await answer(draft.connectionId, draft.challenges![0]!.challengeId, {
        accepted: true,
      });
      expectError(replay, 409, 'VALIDATION_ERROR');
    });

    it('browses and probes the remote tree over the transport', async () => {
      // Remote tree (the sshd logs in as the current user, so this local
      // setup IS the remote filesystem, reached through the transport).
      treeRoot = makeTempDir('wd-remote-tree-');
      const treeReal = path.join(treeRoot, 'real-target');
      fs.mkdirSync(treeReal);
      for (const name of ['zeta', 'alpha', 'beta']) fs.mkdirSync(path.join(treeRoot, name));
      fs.mkdirSync(path.join(treeRoot, 'locked'), { mode: 0o000 });
      fs.writeFileSync(path.join(treeRoot, 'notes.txt'), 'a file, not a directory');
      fs.symlinkSync(treeReal, path.join(treeRoot, 'link-to-real'));

      // A symlinked path into the tree proves remote canonicalization.
      const outer = makeTempDir('wd-remote-outer-');
      const outerLink = path.join(outer, 'link-to-tree');
      fs.symlinkSync(treeRoot, outerLink);

      repoDir = makeTempDir('wd-remote-repo-');
      await makeRepo(repoDir);
      const repoOuter = makeTempDir('wd-remote-repolink-');
      const repoLink = path.join(repoOuter, 'link-to-repo');
      fs.symlinkSync(repoDir, repoLink);
      plainDir = makeTempDir('wd-remote-plain-');

      const listingResponse = await inject(
        test.app,
        session,
        'GET',
        `/api/v1/host-connections/${draft.connectionId}/directories?path=${encodeURIComponent(outerLink)}`,
      );
      expect(listingResponse.statusCode).toBe(200);
      const listing = listingResponse.body as unknown as Listing;
      // Canonicalized remotely (realpath via the runner).
      expect(listing.canonicalPath).toBe(await fs.promises.realpath(treeRoot));
      expect(listing.parentPath).toBe(path.dirname(listing.canonicalPath));
      expect(listing.homePath).toBe(os.homedir());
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

      // `~` resolves against the target's $HOME (probed once per draft).
      const homeResponse = await inject(
        test.app,
        session,
        'GET',
        `/api/v1/host-connections/${draft.connectionId}/directories?path=${encodeURIComponent('~')}`,
      );
      expect(homeResponse.statusCode).toBe(200);
      const homeListing = homeResponse.body as unknown as Listing;
      expect(homeListing.canonicalPath).toBe(await fs.promises.realpath(os.homedir()));
      expect(homeListing.homePath).toBe(os.homedir());

      // Probe: repo (through a symlink — canonical), inaccessible, plain.
      const repoProbe = await inject(
        test.app,
        session,
        'POST',
        `/api/v1/host-connections/${draft.connectionId}/probe-directory`,
        { path: repoLink },
      );
      expect(repoProbe.statusCode).toBe(200);
      const repoBody = repoProbe.body as unknown as {
        canonicalPath: string;
        accessible: boolean;
        git: { available: boolean; isRepo: boolean; currentBranch: string | null; head: string | null };
      };
      expect(repoBody.canonicalPath).toBe(await fs.promises.realpath(repoDir));
      expect(repoBody.accessible).toBe(true);
      expect(repoBody.git.available).toBe(true);
      expect(repoBody.git.isRepo).toBe(true);
      expect(repoBody.git.currentBranch).toBeTypeOf('string');
      expect(repoBody.git.head).toMatch(/^[0-9a-f]{40}$/);

      const lockedProbe = await inject(
        test.app,
        session,
        'POST',
        `/api/v1/host-connections/${draft.connectionId}/probe-directory`,
        { path: path.join(treeRoot, 'locked') },
      );
      expect(lockedProbe.statusCode).toBe(200);
      expect((lockedProbe.body as unknown as { accessible: boolean }).accessible).toBe(false);

      const plainProbe = await inject(
        test.app,
        session,
        'POST',
        `/api/v1/host-connections/${draft.connectionId}/probe-directory`,
        { path: plainDir },
      );
      expect(plainProbe.statusCode).toBe(200);
      const plainBody = plainProbe.body as unknown as { accessible: boolean; git: { isRepo: boolean } };
      expect(plainBody.accessible).toBe(true);
      expect(plainBody.git.isRepo).toBe(false);

      cleanupTestDir(outer);
      cleanupTestDir(repoOuter);
    });

    it('creates a project through the ssh draft with remote rootPath validation', async () => {
      // Missing and non-directory roots are rejected by the TARGET.
      const missing = await inject(test.app, session, 'POST', '/api/v1/projects', {
        name: 'Ghost',
        connectionId: draft.connectionId,
        rootPath: path.join(plainDir, 'does-not-exist'),
      });
      expectError(missing, 400, 'INVALID_PATH');

      const fileRoot = await inject(test.app, session, 'POST', '/api/v1/projects', {
        name: 'FileRoot',
        connectionId: draft.connectionId,
        rootPath: path.join(treeRoot, 'notes.txt'),
      });
      expectError(fileRoot, 400, 'INVALID_PATH');

      // Symlinked root resolves to the realpath ON THE TARGET, and the
      // git probe runs target-side.
      const created = await inject(test.app, session, 'POST', '/api/v1/projects', {
        name: 'Remote Repo',
        connectionId: draft.connectionId,
        rootPath: repoDir,
      });
      expect(created.statusCode).toBe(201);
      const project = created.body as unknown as {
        id: string;
        rootPath: string;
        host: { id: string; kind: string; connection: string };
        git: { available: boolean; isRepo: boolean; currentBranch: string | null; head: string | null };
      };
      expect(project.rootPath).toBe(await fs.promises.realpath(repoDir));
      expect(project.host.kind).toBe('ssh');
      expect(project.host.id).toBe(sshHostId);
      expect(project.git.available).toBe(true);
      expect(project.git.isRepo).toBe(true);
      expect(project.git.head).toMatch(/^[0-9a-f]{40}$/);

      // And it is listed with its ssh host + target-side git probe.
      const listResponse = await inject(
        test.app,
        session,
        'GET',
        '/api/v1/projects?q=remote%20repo',
      );
      expect(listResponse.statusCode).toBe(200);
      const projects = listResponse.body as unknown as Array<{
        name: string;
        host: { kind: string };
        git: { isRepo: boolean };
      }>;
      const found = projects.find((p) => p.name === 'Remote Repo');
      expect(found).toBeDefined();
      expect(found!.host.kind).toBe('ssh');
      expect(found!.git.isRepo).toBe(true);
    });

    it('lists persisted hosts with a REAL probed status and browses the row', async () => {
      const hostsResponse = await inject(test.app, session, 'GET', '/api/v1/hosts');
      expect(hostsResponse.statusCode).toBe(200);
      const hosts = hostsResponse.body as unknown as Array<{
        id: string;
        kind: string;
        hostname?: string;
        port?: number;
        connection: string;
      }>;
      expect(hosts.find((host) => host.kind === 'local')?.connection).toBe('connected');
      const ssh = hosts.find((host) => host.id === sshHostId);
      expect(ssh?.kind).toBe('ssh');
      expect(ssh?.hostname).toBe(harness.hostname);
      expect(ssh?.port).toBe(harness.port);
      // Real probe, never a fake green.
      expect(ssh?.connection).toBe('connected');

      // Directories + probe on the persisted row (BatchMode transport).
      const listingResponse = await inject(
        test.app,
        session,
        'GET',
        `/api/v1/hosts/${sshHostId}/directories?path=${encodeURIComponent(treeRoot)}`,
      );
      expect(listingResponse.statusCode).toBe(200);
      const listing = listingResponse.body as unknown as Listing;
      expect(listing.canonicalPath).toBe(await fs.promises.realpath(treeRoot));
      expect(listing.entries.map((entry) => entry.name)).toContain('alpha');

      const probeResponse = await inject(
        test.app,
        session,
        'POST',
        `/api/v1/hosts/${sshHostId}/probe-directory`,
        { path: repoDir },
      );
      expect(probeResponse.statusCode).toBe(200);
      const probe = probeResponse.body as unknown as { git: { isRepo: boolean; head: string | null } };
      expect(probe.git.isRepo).toBe(true);
      expect(probe.git.head).toMatch(/^[0-9a-f]{40}$/);
    });

    it('reports disconnected and an honest re-auth error when key auth fails', async () => {
      // Close any multiplexed master so the status is a REAL fresh probe.
      await closeControlMasters(harness.dataDir);
      // The sshd stops accepting our key: every fresh auth fails.
      harness.setAuthorized([]);
      // Let the (short-TTL in this suite) status cache go stale.
      await new Promise((resolve) => setTimeout(resolve, 300));

      const hostsResponse = await inject(test.app, session, 'GET', '/api/v1/hosts');
      expect(hostsResponse.statusCode).toBe(200);
      const hosts = hostsResponse.body as unknown as Array<{ id: string; connection: string }>;
      expect(hosts.find((host) => host.id === sshHostId)?.connection).toBe('disconnected');

      const listing = await inject(
        test.app,
        session,
        'GET',
        `/api/v1/hosts/${sshHostId}/directories?path=/`,
      );
      expectError(listing, 502, 'SSH_AUTH_FAILED');
      expect(
        ((listing.body as unknown as { error: { message: string } }).error.message),
      ).toContain('draft');

      harness.setAuthorized(['plain']);
    });

    it('refuses a changed host key until it is explicitly re-accepted', async () => {
      // Tamper: replace the trusted entry with a different (rogue) key so
      // ssh itself reports HOST IDENTIFICATION HAS CHANGED.
      const rogueDir = makeTempDir('wd-rogue-');
      try {
        const rogueKey = path.join(rogueDir, 'rogue_ed25519');
        await execFileAsync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', rogueKey, '-q']);
        const rogueBlob = fs.readFileSync(`${rogueKey}.pub`, 'utf8').trim().split(/\s+/)[1]!;
        const rogueLine = `[${harness.hostname}]:${harness.port} ssh-ed25519 ${rogueBlob}`;
        fs.writeFileSync(path.join(harness.dataDir, 'known_hosts'), `${rogueLine}\n`, 'utf8');

        // Persisted-host browse: honest 502 SSH_HOST_KEY_CHANGED.
        const persisted = await inject(
          test.app,
          session,
          'GET',
          `/api/v1/hosts/${sshHostId}/directories?path=/`,
        );
        expectError(persisted, 502, 'SSH_HOST_KEY_CHANGED');

        // New draft: the challenge shows the server's REAL fingerprint.
        const changed = await createDraft('key');
        expect(changed.challenges![0]!.fingerprint).toBe(hostFingerprint);

        // Accepting it does NOT silently replace the rogue entry: ssh
        // refuses, mapped to 502 SSH_HOST_KEY_CHANGED with the explicit
        // host_key_changed challenge in the details.
        const accept = await answer(changed.connectionId, changed.challenges![0]!.challengeId, {
          accepted: true,
        });
        expectError(accept, 502, 'SSH_HOST_KEY_CHANGED');
        const details = (
          accept.body as unknown as {
            error: { details: { connectionId: string; challenge: Challenge } };
          }
        ).error.details;
        expect(details.connectionId).toBe(changed.connectionId);
        expect(details.challenge.kind).toBe('host_key_changed');
        expect(details.challenge.fingerprint).toBe(hostFingerprint);

        // NO auto-trust happened: the rogue entry is still the only one.
        expect(harness.knownHosts()).toContain(rogueBlob);
        expect(harness.knownHosts()).not.toContain(realHostKeyBlob);

        // The draft is not usable meanwhile (honest non-ready answer).
        const projectAttempt = await inject(test.app, session, 'POST', '/api/v1/projects', {
          name: 'Never',
          connectionId: changed.connectionId,
          rootPath: plainDir,
        });
        expectError(projectAttempt, 409, 'VALIDATION_ERROR');

        // Accept the changed key through the SAME challenge endpoint.
        const reaccept = await answer(changed.connectionId, details.challenge.challengeId, {
          accepted: true,
        });
        expect(reaccept.statusCode).toBe(200);
        const reacceptBody = reaccept.body as unknown as DraftResponse;
        expect(reacceptBody.state).toBe('ready');
        expect(reacceptBody.host?.connection).toBe('connected');

        // The rogue entry is GONE; the real key is the trusted entry now.
        const knownHosts = harness.knownHosts();
        expect(knownHosts).not.toContain(rogueBlob);
        expect(knownHosts).toContain(realHostKeyBlob);

        // And the target is browsable again through the draft.
        const listing = await inject(
          test.app,
          session,
          'GET',
          `/api/v1/host-connections/${changed.connectionId}/directories?path=${encodeURIComponent(treeRoot)}`,
        );
        expect(listing.statusCode).toBe(200);
        expect((listing.body as unknown as Listing).canonicalPath).toBe(
          await fs.promises.realpath(treeRoot),
        );
      } finally {
        cleanupTestDir(rogueDir);
      }
    });

    it('fails the draft on fingerprint rejection and keeps nothing trusted', async () => {
      const before = harness.knownHosts();
      const rejected = await createDraft('key');
      const rejection = await answer(rejected.connectionId, rejected.challenges![0]!.challengeId, {
        accepted: false,
      });
      expectError(rejection, 403, 'HOST_KEY_REJECTED');

      // Nothing was added to known_hosts by the rejected draft.
      expect(harness.knownHosts()).toBe(before);

      // The draft is failed: browse → 422, further answers → 409.
      const listing = await inject(
        test.app,
        session,
        'GET',
        `/api/v1/host-connections/${rejected.connectionId}/directories?path=/`,
      );
      expectError(listing, 422, 'VALIDATION_ERROR');
      const again = await answer(rejected.connectionId, rejected.challenges![0]!.challengeId, {
        accepted: true,
      });
      expectError(again, 409, 'VALIDATION_ERROR');
    });

    it('cancels a draft with DELETE (204) and forgets it', async () => {
      const cancelled = await createDraft('key');
      const del = await inject(
        test.app,
        session,
        'DELETE',
        `/api/v1/host-connections/${cancelled.connectionId}`,
      );
      expect(del.statusCode).toBe(204);

      const listing = await inject(
        test.app,
        session,
        'GET',
        `/api/v1/host-connections/${cancelled.connectionId}/directories?path=/`,
      );
      expectError(listing, 404, 'VALIDATION_ERROR');

      const delAgain = await inject(
        test.app,
        session,
        'DELETE',
        `/api/v1/host-connections/${cancelled.connectionId}`,
      );
      expectError(delAgain, 404, 'VALIDATION_ERROR');
    });

    it('requires auth and CSRF on every new endpoint', async () => {
      // 401 without a session.
      const noSession: AuthedSession = {
        // A jar that carries no cookies at all.
        jar: {
          header: () => '',
          absorb: () => undefined,
        } as never,
        userId: '',
        csrfToken: '',
      };
      expectError(
        await inject(test.app, noSession, 'POST', '/api/v1/host-connections', { kind: 'local' }),
        401,
        'AUTH_REQUIRED',
      );
      expectError(
        await inject(
          test.app,
          noSession,
          'GET',
          `/api/v1/host-connections/${draft.connectionId}/directories?path=/`,
        ),
        401,
        'AUTH_REQUIRED',
      );
      expectError(
        await inject(
          test.app,
          noSession,
          'POST',
          `/api/v1/host-connections/${draft.connectionId}/probe-directory`,
          { path: '/' },
        ),
        401,
        'AUTH_REQUIRED',
      );
      expectError(
        await inject(
          test.app,
          noSession,
          'DELETE',
          `/api/v1/host-connections/${draft.connectionId}`,
        ),
        401,
        'AUTH_REQUIRED',
      );

      // 403 with a session but a wrong CSRF token on mutations.
      const noTokenSession: AuthedSession = {
        jar: session.jar,
        userId: session.userId,
        csrfToken: 'not-the-token',
      };
      expectError(
        await inject(test.app, noTokenSession, 'POST', '/api/v1/host-connections', { kind: 'local' }),
        403,
        'FORBIDDEN',
      );
      expectError(
        await inject(
          test.app,
          noTokenSession,
          'POST',
          `/api/v1/host-connections/${draft.connectionId}/challenges/00000000-0000-0000-0000-000000000000`,
          { accepted: true },
        ),
        403,
        'FORBIDDEN',
      );
      expectError(
        await inject(
          test.app,
          noTokenSession,
          'DELETE',
          `/api/v1/host-connections/${draft.connectionId}`,
        ),
        403,
        'FORBIDDEN',
      );
    });

    it('reconnects a trusted ssh host in place after auth/control loss', async () => {
      const hostsBefore = (await inject(test.app, session, 'GET', '/api/v1/hosts'))
        .body as unknown as Array<{ id: string; kind: string }>;
      const beforeIds = hostsBefore.map((host) => host.id).sort();
      const projectsBefore = (await inject(test.app, session, 'GET', '/api/v1/projects'))
        .body as unknown as Array<{ id: string; name: string; host: { id: string } }>;
      const remoteBefore = projectsBefore.find((project) => project.name === 'Remote Repo');
      expect(remoteBefore).toBeDefined();

      // Control + auth loss: close the multiplexed master and remove the key.
      await closeControlMasters(harness.dataDir);
      harness.setAuthorized([]);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const disconnected = (await inject(test.app, session, 'GET', '/api/v1/hosts'))
        .body as unknown as Array<{ id: string; connection: string }>;
      expect(disconnected.find((host) => host.id === sshHostId)?.connection).toBe('disconnected');
      const disconnect = await inject(
        test.app,
        session,
        'POST',
        `/api/v1/hosts/${sshHostId}/disconnect`,
      );
      expect(disconnect.statusCode).toBe(204);

      // A failed reconnect is honest and leaves the existing row intact.
      try {
        const failed = await inject(test.app, session, 'POST', `/api/v1/hosts/${sshHostId}/reconnect`);
        expectError(failed, 502, 'SSH_AUTH_FAILED');
        {
          const db = createDatabase(test.dbPath);
          const rows = db.sqlite
            .prepare(
              'SELECT id, hostname, port, username, auth_kind, credential_ref, trusted_host_key_ref, workdeck_access_enabled, workdeck_access_generation FROM hosts WHERE id = ?',
            )
            .all(sshHostId) as Array<Record<string, unknown>>;
          db.sqlite.close();
          expect(rows).toHaveLength(1);
          expect(rows[0]!['hostname']).toBe(harness.hostname);
          expect(rows[0]!['port']).toBe(harness.port);
          expect(rows[0]!['credential_ref']).toBeNull();
          expect(rows[0]!['trusted_host_key_ref']).toBe(hostFingerprint);
          expect(rows[0]!['workdeck_access_enabled']).toBe(0);
          expect(rows[0]!['workdeck_access_generation']).toBe(1);
        }
      } finally {
        harness.setAuthorized(['plain']);
      }

      // Retry with a fresh reconnect draft after auth is restored.
      const reconnect = await inject(
        test.app,
        session,
        'POST',
        `/api/v1/hosts/${sshHostId}/reconnect`,
      );
      expect(reconnect.statusCode, JSON.stringify(reconnect.body)).toBe(200);
      const snapshot = reconnect.body as unknown as DraftResponse;
      expect(snapshot.state).toBe('ready');
      expect(snapshot.host?.id).toBe(sshHostId);
      expect(snapshot.host?.kind).toBe('ssh');
      expect(snapshot.host?.connection).toBe('connected');

      // Same row, no duplicate, identity + project associations preserved.
      const db = createDatabase(test.dbPath);
      const rows = db.sqlite
        .prepare(
          'SELECT id, label, hostname, port, username, auth_kind, credential_ref, trusted_host_key_ref, workdeck_access_enabled, workdeck_access_generation FROM hosts',
        )
        .all() as Array<Record<string, unknown>>;
      const projects = db.sqlite
        .prepare('SELECT id, host_id, name FROM projects')
        .all() as Array<Record<string, unknown>>;
      db.sqlite.close();
      expect(rows).toHaveLength(hostsBefore.length);
      expect(rows.map((row) => row['id']).sort()).toEqual(beforeIds);
      const hostRow = rows.find((row) => row['id'] === sshHostId)!;
      expect(hostRow['hostname']).toBe(harness.hostname);
      expect(hostRow['port']).toBe(harness.port);
      expect(hostRow['username']).toBe(harness.username);
      expect(hostRow['auth_kind']).toBe('key');
      expect(hostRow['credential_ref']).toBeNull();
      expect(hostRow['trusted_host_key_ref']).toBe(hostFingerprint);
      expect(hostRow['workdeck_access_enabled']).toBe(1);
      expect(hostRow['workdeck_access_generation']).toBe(1);
      const remoteAfter = projects.find((project) => project['name'] === 'Remote Repo')!;
      expect(remoteAfter['id']).toBe(remoteBefore!.id);
      expect(remoteAfter['host_id']).toBe(sshHostId);

      const hostsAfter = (await inject(test.app, session, 'GET', '/api/v1/hosts'))
        .body as unknown as Array<{ id: string; connection: string }>;
      expect(hostsAfter.map((host) => host.id).sort()).toEqual(beforeIds);
      expect(hostsAfter.find((host) => host.id === sshHostId)?.connection).toBe('connected');
      expect(harness.knownHosts()).toContain(realHostKeyBlob);
    });

    it('skips keyscan when persisted and managed trust match', async () => {
      const scanBlocker = makeTempDir('wd-reconnect-no-scan-');
      const oldPath = process.env['PATH'] ?? '';
      try {
        fs.writeFileSync(
          path.join(scanBlocker, 'ssh-keyscan'),
          '#!/bin/sh\nexit 99\n',
          { mode: 0o755 },
        );
        fs.chmodSync(path.join(scanBlocker, 'ssh-keyscan'), 0o755);
        process.env['PATH'] = `${scanBlocker}${path.delimiter}${oldPath}`;

        const reconnect = await inject(
          test.app,
          session,
          'POST',
          `/api/v1/hosts/${sshHostId}/reconnect`,
        );
        expect(reconnect.statusCode, JSON.stringify(reconnect.body)).toBe(200);
        const snapshot = reconnect.body as unknown as DraftResponse;
        expect(snapshot.state).toBe('ready');
        expect(snapshot.challenges).toBeUndefined();
        expect(snapshot.host?.id).toBe(sshHostId);
      } finally {
        process.env['PATH'] = oldPath;
        cleanupTestDir(scanBlocker);
      }
    });

    it('requires explicit host_key_changed acceptance on reconnect and rejection keeps trust untouched', async () => {
      const rogueDir = makeTempDir('wd-reconnect-rogue-');
      const db = createDatabase(test.dbPath);
      try {
        const rogueKey = path.join(rogueDir, 'rogue_ed25519');
        await execFileAsync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', rogueKey, '-q']);
        const rogueBlob = fs.readFileSync(`${rogueKey}.pub`, 'utf8').trim().split(/\s+/)[1]!;
        const rogueLine = `[${harness.hostname}]:${harness.port} ssh-ed25519 ${rogueBlob}`;
        fs.writeFileSync(path.join(harness.dataDir, 'known_hosts'), `${rogueLine}\n`, 'utf8');
        db.sqlite
          .prepare('UPDATE hosts SET trusted_host_key_ref = ? WHERE id = ?')
          .run('SHA256:old-trusted-key', sshHostId);

        const first = await inject(test.app, session, 'POST', `/api/v1/hosts/${sshHostId}/reconnect`);
        expect(first.statusCode, JSON.stringify(first.body)).toBe(200);
        const firstBody = first.body as unknown as DraftResponse;
        expect(firstBody.state).toBe('challenges');
        expect(firstBody.challenges).toHaveLength(1);
        expect(firstBody.challenges![0]!.kind).toBe('host_key_changed');
        expect(firstBody.challenges![0]!.fingerprint).toBe(hostFingerprint);
        // Nothing auto-trusted/connected before explicit acceptance.
        expect(harness.knownHosts()).toContain(rogueBlob);
        expect(harness.knownHosts()).not.toContain(realHostKeyBlob);
        expect(
          (
            db.sqlite
              .prepare('SELECT trusted_host_key_ref FROM hosts WHERE id = ?')
              .get(sshHostId) as { trusted_host_key_ref: string }
          ).trusted_host_key_ref,
        ).toBe('SHA256:old-trusted-key');

        const rejected = await answer(
          firstBody.connectionId,
          firstBody.challenges![0]!.challengeId,
          { accepted: false },
        );
        expectError(rejected, 403, 'HOST_KEY_REJECTED');
        expect(harness.knownHosts()).toContain(rogueBlob);
        expect(harness.knownHosts()).not.toContain(realHostKeyBlob);
        expect(
          (
            db.sqlite
              .prepare('SELECT trusted_host_key_ref FROM hosts WHERE id = ?')
              .get(sshHostId) as { trusted_host_key_ref: string }
          ).trusted_host_key_ref,
        ).toBe('SHA256:old-trusted-key');

        // Explicit acceptance replaces the entry and updates the exact row.
        const second = await inject(test.app, session, 'POST', `/api/v1/hosts/${sshHostId}/reconnect`);
        expect(second.statusCode).toBe(200);
        const secondBody = second.body as unknown as DraftResponse;
        expect(secondBody.challenges![0]!.kind).toBe('host_key_changed');
        const accepted = await answer(
          secondBody.connectionId,
          secondBody.challenges![0]!.challengeId,
          { accepted: true },
        );
        expect(accepted.statusCode, JSON.stringify(accepted.body)).toBe(200);
        const ready = accepted.body as unknown as DraftResponse;
        expect(ready.state).toBe('ready');
        expect(ready.host?.id).toBe(sshHostId);
        expect(ready.host?.connection).toBe('connected');
        expect(harness.knownHosts()).toContain(realHostKeyBlob);
        expect(harness.knownHosts()).not.toContain(rogueBlob);
        expect(
          (
            db.sqlite
              .prepare('SELECT trusted_host_key_ref FROM hosts WHERE id = ?')
              .get(sshHostId) as { trusted_host_key_ref: string }
          ).trusted_host_key_ref,
        ).toBe(hostFingerprint);
      } finally {
        db.sqlite
          .prepare('UPDATE hosts SET trusted_host_key_ref = ? WHERE id = ?')
          .run(hostFingerprint, sshHostId);
        db.sqlite.close();
        cleanupTestDir(rogueDir);
      }
    });

    it('requires an explicit host_key_fingerprint challenge when no managed trust exists', async () => {
      const db = createDatabase(test.dbPath);
      try {
        fs.rmSync(path.join(harness.dataDir, 'known_hosts'), { force: true });
        db.sqlite
          .prepare('UPDATE hosts SET trusted_host_key_ref = ? WHERE id = ?')
          .run(hostFingerprint, sshHostId);

        const response = await inject(test.app, session, 'POST', `/api/v1/hosts/${sshHostId}/reconnect`);
        expect(response.statusCode, JSON.stringify(response.body)).toBe(200);
        const body = response.body as unknown as DraftResponse;
        expect(body.state).toBe('challenges');
        expect(body.challenges).toHaveLength(1);
        expect(body.challenges![0]!.kind).toBe('host_key_fingerprint');
        expect(body.challenges![0]!.fingerprint).toBe(hostFingerprint);
        // Nothing auto-trusted before acceptance.
        expect(harness.knownHosts()).toBe('');
        expect(
          (
            db.sqlite
              .prepare('SELECT trusted_host_key_ref FROM hosts WHERE id = ?')
              .get(sshHostId) as { trusted_host_key_ref: string | null }
          ).trusted_host_key_ref,
        ).toBe(hostFingerprint);

        const accepted = await answer(body.connectionId, body.challenges![0]!.challengeId, {
          accepted: true,
        });
        expect(accepted.statusCode, JSON.stringify(accepted.body)).toBe(200);
        const ready = accepted.body as unknown as DraftResponse;
        expect(ready.state).toBe('ready');
        expect(ready.host?.id).toBe(sshHostId);
        expect(harness.knownHosts()).toContain(realHostKeyBlob);
        expect(
          (
            db.sqlite
              .prepare('SELECT trusted_host_key_ref FROM hosts WHERE id = ?')
              .get(sshHostId) as { trusted_host_key_ref: string }
          ).trusted_host_key_ref,
        ).toBe(hostFingerprint);
      } finally {
        db.sqlite.close();
      }
    });

    it('binds reconnect drafts to the authenticated user and keeps challenges one-use', async () => {
      const rogueDir = makeTempDir('wd-reconnect-own-');
      const db = createDatabase(test.dbPath);
      try {
        const rogueKey = path.join(rogueDir, 'rogue_ed25519');
        await execFileAsync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', rogueKey, '-q']);
        const rogueBlob = fs.readFileSync(`${rogueKey}.pub`, 'utf8').trim().split(/\s+/)[1]!;
        fs.writeFileSync(
          path.join(harness.dataDir, 'known_hosts'),
          `[${harness.hostname}]:${harness.port} ssh-ed25519 ${rogueBlob}\n`,
          'utf8',
        );
        db.sqlite
          .prepare('UPDATE hosts SET trusted_host_key_ref = ? WHERE id = ?')
          .run('SHA256:old-trusted-key', sshHostId);

        const created = await inject(test.app, session, 'POST', `/api/v1/hosts/${sshHostId}/reconnect`);
        expect(created.statusCode, JSON.stringify(created.body)).toBe(200);
        const createdBody = created.body as unknown as DraftResponse;
        const challenge = createdBody.challenges![0]!;
        expect(challenge.kind).toBe('host_key_changed');

        const other = await openSignedSession(test.app, `other-user-${crypto.randomUUID()}`);
        expectError(
          await inject(
            test.app,
            other,
            'POST',
            `/api/v1/host-connections/${createdBody.connectionId}/challenges/${challenge.challengeId}`,
            { accepted: true },
          ),
          404,
          'VALIDATION_ERROR',
        );
        expectError(
          await inject(
            test.app,
            other,
            'DELETE',
            `/api/v1/host-connections/${createdBody.connectionId}`,
          ),
          404,
          'VALIDATION_ERROR',
        );
        expectError(
          await inject(
            test.app,
            other,
            'GET',
            `/api/v1/host-connections/${createdBody.connectionId}/directories?path=/`,
          ),
          404,
          'VALIDATION_ERROR',
        );

        const accepted = await answer(
          createdBody.connectionId,
          challenge.challengeId,
          { accepted: true },
        );
        expect(accepted.statusCode, JSON.stringify(accepted.body)).toBe(200);
        expect((accepted.body as unknown as DraftResponse).state).toBe('ready');
        const replay = await answer(
          createdBody.connectionId,
          challenge.challengeId,
          { accepted: true },
        );
        expectError(replay, 409, 'VALIDATION_ERROR');
      } finally {
        db.sqlite
          .prepare('UPDATE hosts SET trusted_host_key_ref = ? WHERE id = ?')
          .run(hostFingerprint, sshHostId);
        db.sqlite.close();
        cleanupTestDir(rogueDir);
      }
    });

    it('expires a reconnect draft after its TTL', async () => {
      const shortApp = await buildApp({ dataDir: harness.dataDir, draftTtlMs: 1500 });
      try {
        const shortSession = await openSession(shortApp.app);
        const db = createDatabase(shortApp.dbPath);
        const hostId = `short-reconnect-${crypto.randomUUID()}`;
        const now = new Date().toISOString();
        db.sqlite
          .prepare(
            `INSERT INTO hosts
               (id, kind, label, hostname, port, username, auth_kind, credential_ref,
                trusted_host_key_ref, created_at, updated_at)
             VALUES (?, 'ssh', ?, ?, ?, ?, 'key', NULL, ?, ?, ?)`,
          )
          .run(
            hostId,
            `${harness.username}@${harness.hostname}:${harness.port}`,
            harness.hostname,
            harness.port,
            harness.username,
            hostFingerprint,
            now,
            now,
          );
        db.sqlite.close();

        const reconnect = await inject(
          shortApp.app,
          shortSession,
          'POST',
          `/api/v1/hosts/${hostId}/reconnect`,
        );
        expect(reconnect.statusCode, JSON.stringify(reconnect.body)).toBe(200);
        const snapshot = reconnect.body as unknown as DraftResponse;
        expect(snapshot.state).toBe('ready');
        const connectionId = snapshot.connectionId;

        await new Promise((resolve) => setTimeout(resolve, 1900));
        expectError(
          await inject(
            shortApp.app,
            shortSession,
            'GET',
            `/api/v1/host-connections/${connectionId}/directories?path=/`,
          ),
          404,
          'VALIDATION_ERROR',
        );
        expectError(
          await inject(shortApp.app, shortSession, 'POST', '/api/v1/projects', {
            name: 'ExpiredReconnect',
            connectionId,
            rootPath: '/',
          }),
          400,
          'VALIDATION_ERROR',
        );
        expectError(
          await inject(shortApp.app, shortSession, 'DELETE', `/api/v1/host-connections/${connectionId}`),
          404,
          'VALIDATION_ERROR',
        );
      } finally {
        await shortApp.app.close();
        cleanupTestDir(shortApp.dir);
      }
    });
  });

  describe('passphrase harness: ephemeral key_passphrase challenge', () => {
    let harness: SshdHarness;
    let test: TestApp;
    let session: AuthedSession;
    let restoreConfig: () => void;
    let treeRoot: string;
    let passphraseHostId: string;

    async function createDraft(authKind: string): Promise<DraftResponse> {
      const { statusCode, body } = await inject(test.app, session, 'POST', '/api/v1/host-connections', {
        kind: 'ssh',
        hostname: harness.hostname,
        port: harness.port,
        username: harness.username,
        authKind,
      });
      expect(statusCode, JSON.stringify(body)).toBe(200);
      return body as unknown as DraftResponse;
    }

    async function answer(
      connectionId: string,
      challengeId: string,
      payload: Record<string, unknown>,
    ): Promise<Injected> {
      return inject(
        test.app,
        session,
        'POST',
        `/api/v1/host-connections/${connectionId}/challenges/${challengeId}`,
        payload,
      );
    }

    beforeAll(async () => {
      harness = await startSshd({ authorize: ['passphrase'] });
      restoreConfig = harness.activateClientConfig();
      test = await buildApp({ dataDir: harness.dataDir, statusTtlMs: 200 });
      session = await openSession(test.app);
      treeRoot = makeTempDir('wd-pass-tree-');
      fs.mkdirSync(path.join(treeRoot, 'inner'));
    });

    afterAll(async () => {
      await closeControlMasters(harness.dataDir).catch(() => undefined);
      await test.app.close();
      restoreConfig();
      await harness.stop();
      cleanupTestDir(treeRoot);
      cleanupTestDir(test.dir);
    });

    it('walks the real interactive passphrase flow to ready', async () => {
      const draft = await createDraft('key');
      expect(draft.state).toBe('challenges');

      // Fingerprint challenge first (same explicit trust path).
      expect(draft.challenges![0]!.kind).toBe('host_key_fingerprint');
      expect(draft.challenges![0]!.fingerprint).toBe(await harness.hostKeyFingerprint());

      // Accept → BatchMode cannot decrypt an encrypted key → the real ssh
      // prompt becomes a key_passphrase challenge.
      const afterAccept = await answer(draft.connectionId, draft.challenges![0]!.challengeId, {
        accepted: true,
      });
      expect(afterAccept.statusCode).toBe(200);
      const afterAcceptBody = afterAccept.body as unknown as DraftResponse;
      expect(afterAcceptBody.state).toBe('challenges');
      expect(afterAcceptBody.challenges).toHaveLength(1);
      const passphraseChallenge = afterAcceptBody.challenges![0]!;
      expect(passphraseChallenge.kind).toBe('key_passphrase');
      expect(passphraseChallenge.prompt).toContain('Enter passphrase');

      // A WRONG passphrase makes ssh re-prompt: a fresh one-use challenge.
      const wrong = await answer(draft.connectionId, passphraseChallenge.challengeId, {
        accepted: true,
        value: 'definitely-the-wrong-passphrase',
      });
      expect(wrong.statusCode).toBe(200);
      const wrongBody = wrong.body as unknown as DraftResponse;
      expect(wrongBody.state).toBe('challenges');
      expect(wrongBody.challenges).toHaveLength(1);
      const retryChallenge = wrongBody.challenges![0]!;
      expect(retryChallenge.kind).toBe('key_passphrase');
      expect(retryChallenge.challengeId).not.toBe(passphraseChallenge.challengeId);

      // The correct passphrase completes the session → ready.
      const ready = await answer(draft.connectionId, retryChallenge.challengeId, {
        accepted: true,
        value: harness.passphrase,
      });
      expect(ready.statusCode).toBe(200);
      const readyBody = ready.body as unknown as DraftResponse;
      expect(readyBody.state).toBe('ready');
      expect(readyBody.host?.kind).toBe('ssh');
      expect(readyBody.host?.connection).toBe('connected');
      passphraseHostId = readyBody.host!.id;

      // The credential is NEVER persisted: scan the whole database (and
      // its journal files) for both attempted values.
      const dbFiles = [test.dbPath, `${test.dbPath}-wal`, `${test.dbPath}-shm`].filter((file) =>
        fs.existsSync(file),
      );
      expect(dbFiles.length).toBeGreaterThan(0);
      for (const file of dbFiles) {
        const bytes = fs.readFileSync(file).toString('latin1');
        expect(bytes).not.toContain(harness.passphrase);
        expect(bytes).not.toContain('definitely-the-wrong-passphrase');
      }

      // Browse rides the authenticated ControlMaster session.
      const listing = await inject(
        test.app,
        session,
        'GET',
        `/api/v1/host-connections/${draft.connectionId}/directories?path=${encodeURIComponent(treeRoot)}`,
      );
      expect(listing.statusCode).toBe(200);
      const listingBody = listing.body as unknown as Listing;
      expect(listingBody.canonicalPath).toBe(await fs.promises.realpath(treeRoot));
      expect(listingBody.entries.map((entry) => entry.name)).toEqual(['inner']);
    });

    it('reconnects the trusted passphrase host via ephemeral challenge without persisting secrets', async () => {
      await closeControlMasters(harness.dataDir);
      const dbBefore = createDatabase(test.dbPath);
      const rowBefore = dbBefore.sqlite
        .prepare(
          'SELECT id, hostname, port, username, auth_kind, credential_ref, trusted_host_key_ref, updated_at FROM hosts WHERE id = ?',
        )
        .get(passphraseHostId) as Record<string, unknown>;
      dbBefore.sqlite.close();

      const first = await inject(
        test.app,
        session,
        'POST',
        `/api/v1/hosts/${passphraseHostId}/reconnect`,
      );
      expect(first.statusCode, JSON.stringify(first.body)).toBe(200);
      const firstBody = first.body as unknown as DraftResponse;
      expect(firstBody.state).toBe('challenges');
      expect(firstBody.challenges).toHaveLength(1);
      expect(firstBody.challenges![0]!.kind).toBe('key_passphrase');

      const wrong = await answer(
        firstBody.connectionId,
        firstBody.challenges![0]!.challengeId,
        { accepted: true, value: 'wrong-reconnect-passphrase-42' },
      );
      expect(wrong.statusCode, JSON.stringify(wrong.body)).toBe(200);
      const wrongBody = wrong.body as unknown as DraftResponse;
      expect(wrongBody.state).toBe('challenges');
      expect(wrongBody.challenges).toHaveLength(1);
      expect(wrongBody.challenges![0]!.kind).toBe('key_passphrase');
      expect(wrongBody.challenges![0]!.challengeId).not.toBe(firstBody.challenges![0]!.challengeId);

      // Cancel/delete: trust stays unchanged and access remains fenced off.
      const cancelled = await inject(
        test.app,
        session,
        'DELETE',
        `/api/v1/host-connections/${firstBody.connectionId}`,
      );
      expect(cancelled.statusCode).toBe(204);
      const dbAfterCancel = createDatabase(test.dbPath);
      const rowAfterCancel = dbAfterCancel.sqlite
        .prepare(
          'SELECT id, hostname, port, username, auth_kind, credential_ref, trusted_host_key_ref, workdeck_access_enabled, workdeck_access_generation FROM hosts WHERE id = ?',
        )
        .get(passphraseHostId) as Record<string, unknown>;
      dbAfterCancel.sqlite.close();
      expect(rowAfterCancel).toMatchObject({
        id: rowBefore['id'],
        hostname: rowBefore['hostname'],
        port: rowBefore['port'],
        username: rowBefore['username'],
        auth_kind: rowBefore['auth_kind'],
        credential_ref: rowBefore['credential_ref'],
        trusted_host_key_ref: rowBefore['trusted_host_key_ref'],
        workdeck_access_enabled: 0,
        workdeck_access_generation: 1,
      });

      // Retry a fresh reconnect draft with the real passphrase.
      const second = await inject(
        test.app,
        session,
        'POST',
        `/api/v1/hosts/${passphraseHostId}/reconnect`,
      );
      expect(second.statusCode, JSON.stringify(second.body)).toBe(200);
      const secondBody = second.body as unknown as DraftResponse;
      expect(secondBody.state).toBe('challenges');
      expect(secondBody.challenges![0]!.kind).toBe('key_passphrase');
      const ready = await answer(
        secondBody.connectionId,
        secondBody.challenges![0]!.challengeId,
        { accepted: true, value: harness.passphrase },
      );
      expect(ready.statusCode, JSON.stringify(ready.body)).toBe(200);
      const readyBody = ready.body as unknown as DraftResponse;
      expect(readyBody.state).toBe('ready');
      expect(readyBody.host?.id).toBe(passphraseHostId);
      expect(readyBody.host?.connection).toBe('connected');

      const dbAfter = createDatabase(test.dbPath);
      const rows = dbAfter.sqlite
        .prepare('SELECT id, username, auth_kind, credential_ref, trusted_host_key_ref FROM hosts')
        .all() as Array<Record<string, unknown>>;
      dbAfter.sqlite.close();
      expect(rows.filter((row) => row['id'] === passphraseHostId)).toHaveLength(1);
      const rowAfter = rows.find((row) => row['id'] === passphraseHostId)!;
      expect(rowAfter['auth_kind']).toBe('key');
      expect(rowAfter['credential_ref']).toBeNull();
      expect(rowAfter['trusted_host_key_ref']).toBe(await harness.hostKeyFingerprint());

      // Neither the wrong nor the real secret ever reached DB/WAL/shm.
      const dbFiles = [test.dbPath, `${test.dbPath}-wal`, `${test.dbPath}-shm`].filter((file) =>
        fs.existsSync(file),
      );
      for (const file of dbFiles) {
        const bytes = fs.readFileSync(file).toString('latin1');
        expect(bytes).not.toContain(harness.passphrase);
        expect(bytes).not.toContain('wrong-reconnect-passphrase-42');
      }
    });
  });


  describe('reconnect invalidates cached host status across lifecycle', () => {
    let harness: SshdHarness;
    let test: TestApp;
    let session: AuthedSession;
    let restoreConfig: () => void;
    let hostId: string;

    beforeAll(async () => {
      harness = await startSshd({ authorize: ['plain'] });
      restoreConfig = harness.activateClientConfig();
      test = await buildApp({ dataDir: harness.dataDir, statusTtlMs: 60_000 });
      session = await openSession(test.app);
      const draft = await inject(test.app, session, 'POST', '/api/v1/host-connections', {
        kind: 'ssh',
        hostname: harness.hostname,
        port: harness.port,
        username: harness.username,
        authKind: 'key',
      });
      expect(draft.statusCode, JSON.stringify(draft.body)).toBe(200);
      const draftBody = draft.body as unknown as DraftResponse;
      const accepted = await inject(
        test.app,
        session,
        'POST',
        `/api/v1/host-connections/${draftBody.connectionId}/challenges/${draftBody.challenges![0]!.challengeId}`,
        { accepted: true },
      );
      expect(accepted.statusCode, JSON.stringify(accepted.body)).toBe(200);
      hostId = (accepted.body as unknown as DraftResponse).host!.id;
    });

    afterAll(async () => {
      await closeControlMasters(harness.dataDir).catch(() => undefined);
      await test.app.close();
      restoreConfig();
      await harness.stop();
      cleanupTestDir(test.dir);
    });

    async function statusOfHost(): Promise<string> {
      const response = await inject(test.app, session, 'GET', '/api/v1/hosts');
      expect(response.statusCode).toBe(200);
      const hosts = response.body as unknown as Array<{ id: string; connection: string }>;
      return hosts.find((host) => host.id === hostId)?.connection ?? 'missing';
    }

    it('clears the 60s cached status on reconnect start, explicit accept/finalize and auth failure', async () => {
      const fingerprint = await harness.hostKeyFingerprint();
      expect(await statusOfHost()).toBe('connected');
      await closeControlMasters(harness.dataDir);

      const rogueDir = makeTempDir('wd-status-rogue-');
      try {
        const rogueKey = path.join(rogueDir, 'rogue_ed25519');
        await execFileAsync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', rogueKey, '-q']);
        const rogueBlob = fs.readFileSync(`${rogueKey}.pub`, 'utf8').trim().split(/\s+/)[1]!;
        fs.writeFileSync(
          path.join(harness.dataDir, 'known_hosts'),
          `[${harness.hostname}]:${harness.port} ssh-ed25519 ${rogueBlob}\n`,
          'utf8',
        );

        // Reconnect START invalidates the cached connected status before any
        // challenge is answered; the next probe reports the real changed-key state.
        const changed = await inject(test.app, session, 'POST', `/api/v1/hosts/${hostId}/reconnect`);
        expect(changed.statusCode, JSON.stringify(changed.body)).toBe(200);
        const changedBody = changed.body as unknown as DraftResponse;
        expect(changedBody.challenges![0]!.kind).toBe('host_key_changed');
        expect(await statusOfHost()).toBe('disconnected');

        // Explicit accept + finalize invalidates the disconnected cache.
        const accepted = await inject(
          test.app,
          session,
          'POST',
          `/api/v1/host-connections/${changedBody.connectionId}/challenges/${changedBody.challenges![0]!.challengeId}`,
          { accepted: true },
        );
        expect(accepted.statusCode, JSON.stringify(accepted.body)).toBe(200);
        expect((accepted.body as unknown as DraftResponse).state).toBe('ready');
        expect(await statusOfHost()).toBe('connected');

        // Auth failure invalidates the freshly cached connected status.
        await closeControlMasters(harness.dataDir);
        harness.setAuthorized([]);
        const failed = await inject(test.app, session, 'POST', `/api/v1/hosts/${hostId}/reconnect`);
        expectError(failed, 502, 'SSH_AUTH_FAILED');
        expect(await statusOfHost()).toBe('disconnected');

        // Sanity: trusted fingerprint stayed the real one through the cycle.
        const db = createDatabase(test.dbPath);
        const row = db.sqlite
          .prepare('SELECT trusted_host_key_ref FROM hosts WHERE id = ?')
          .get(hostId) as { trusted_host_key_ref: string };
        db.sqlite.close();
        expect(row.trusted_host_key_ref).toBe(fingerprint);
      } finally {
        cleanupTestDir(rogueDir);
      }
    });
  });

  describe('PATCH target edits, stale reconnect drafts and real-sshd recovery', () => {
    let harness: SshdHarness;
    let test: TestApp;
    let session: AuthedSession;
    let restoreConfig: () => void;
    let hostFingerprint: string;
    let realHostKeyBlob: string;
    let repoDir: string;

    beforeAll(async () => {
      harness = await startSshd({ authorize: ['plain'] });
      restoreConfig = harness.activateClientConfig();
      test = await buildApp({ dataDir: harness.dataDir, statusTtlMs: 60_000 });
      session = await openSession(test.app);
      hostFingerprint = await harness.hostKeyFingerprint();
      realHostKeyBlob = fs.readFileSync(`${harness.hostKeyPath}.pub`, 'utf8').trim().split(/\s+/)[1]!;
      repoDir = makeTempDir('wd-patch-repo-');
      await makeRepo(repoDir);
    });

    afterAll(async () => {
      await closeControlMasters(harness.dataDir).catch(() => undefined);
      await test.app.close();
      restoreConfig();
      await harness.stop();
      cleanupTestDir(repoDir);
      cleanupTestDir(test.dir);
    });

    async function createTrustedHost(): Promise<{ hostId: string; connectionId: string }> {
      const draft = await inject(test.app, session, 'POST', '/api/v1/host-connections', {
        kind: 'ssh',
        hostname: harness.hostname,
        port: harness.port,
        username: harness.username,
        authKind: 'key',
      });
      expect(draft.statusCode, JSON.stringify(draft.body)).toBe(200);
      const draftBody = draft.body as unknown as DraftResponse;
      const accepted = await inject(
        test.app,
        session,
        'POST',
        `/api/v1/host-connections/${draftBody.connectionId}/challenges/${draftBody.challenges![0]!.challengeId}`,
        { accepted: true },
      );
      expect(accepted.statusCode, JSON.stringify(accepted.body)).toBe(200);
      const ready = accepted.body as unknown as DraftResponse;
      expect(ready.state).toBe('ready');
      return { hostId: ready.host!.id, connectionId: draftBody.connectionId };
    }

    it('updates the exact row in place, resets trust, cancels stale drafts and invalidates cached status', async () => {
      const { hostId, connectionId } = await createTrustedHost();

      // A real project derived through the ready draft + a bound terminal row.
      const createdProject = await inject(test.app, session, 'POST', '/api/v1/projects', {
        name: 'Target edit project',
        connectionId,
        rootPath: repoDir,
      });
      expect(createdProject.statusCode, JSON.stringify(createdProject.body)).toBe(201);
      const projectId = (createdProject.body as unknown as { id: string }).id;
      const terminalId = `patch-bound-terminal-${crypto.randomUUID()}`;
      const now = new Date().toISOString();
      const dbBefore = createDatabase(test.dbPath);
      try {
        dbBefore.sqlite
          .prepare(
            `INSERT INTO terminals
               (id, project_id, name, directory_mode, cwd, runtime, tmux_session_name,
                desired_state, lifecycle, created_at, updated_at)
             VALUES (?, ?, 'Bound remote terminal', 'root', ?, 'shell', ?, 'running', 'active', ?, ?)`,
          )
          .run(terminalId, projectId, repoDir, `wd-t-${terminalId}`, now, now);
      } finally {
        dbBefore.sqlite.close();
      }

      // Warm the 60s status + home caches.
      const connected = await inject(test.app, session, 'GET', '/api/v1/hosts');
      const hostsBefore = connected.body as unknown as Array<{ id: string; connection: string; authKind?: string }>;
      expect(hostsBefore.find((host) => host.id === hostId)?.connection).toBe('connected');
      expect(hostsBefore.find((host) => host.id === hostId)?.authKind).toBe('key');
      const homeListing = await inject(
        test.app,
        session,
        'GET',
        `/api/v1/hosts/${hostId}/directories?path=${encodeURIComponent('~')}`,
      );
      expect(homeListing.statusCode, JSON.stringify(homeListing.body)).toBe(200);

      // One ready draft + one explicit fingerprint-challenge draft bound to
      // this host, both must become unusable after PATCH.
      const oldReady = await inject(test.app, session, 'POST', `/api/v1/hosts/${hostId}/reconnect`);
      expect(oldReady.statusCode, JSON.stringify(oldReady.body)).toBe(200);
      const oldReadyBody = oldReady.body as unknown as DraftResponse;
      expect(oldReadyBody.state).toBe('ready');

      const dbChallenge = createDatabase(test.dbPath);
      try {
        dbChallenge.sqlite
          .prepare('UPDATE hosts SET trusted_host_key_ref = NULL WHERE id = ?')
          .run(hostId);
      } finally {
        dbChallenge.sqlite.close();
      }
      const oldChallenge = await inject(test.app, session, 'POST', `/api/v1/hosts/${hostId}/reconnect`);
      expect(oldChallenge.statusCode, JSON.stringify(oldChallenge.body)).toBe(200);
      const oldChallengeBody = oldChallenge.body as unknown as DraftResponse;
      expect(oldChallengeBody.state).toBe('challenges');
      const challenge = oldChallengeBody.challenges![0]!;
      expect(challenge.kind).toBe('host_key_fingerprint');

      const knownHostsBefore = harness.knownHosts();
      expect(knownHostsBefore).toContain(realHostKeyBlob);
      const markerFile = path.join(harness.dataDir, 'host-file-marker.txt');
      fs.writeFileSync(markerFile, 'do not touch\n', 'utf8');

      const closedPort = await unusedPort();
      const patched = await inject(test.app, session, 'PATCH', `/api/v1/hosts/${hostId}`, {
        port: closedPort,
      });
      expect(patched.statusCode, JSON.stringify(patched.body)).toBe(200);
      const dto = patched.body as unknown as Record<string, unknown>;
      expect(dto['id']).toBe(hostId);
      expect(dto['port']).toBe(closedPort);
      expect(dto['hostname']).toBe(harness.hostname);
      expect(dto['username']).toBe(harness.username);
      expect(dto['authKind']).toBe('key');
      expect(dto['label']).toBe(`${harness.username}@${harness.hostname}:${closedPort}`);
      expect(dto['connection']).toBe('unknown');

      // Exact row updated; trust + credential refs reset; references intact.
      const dbAfter = createDatabase(test.dbPath);
      try {
        const row = dbAfter.sqlite
          .prepare(
            `SELECT id, kind, hostname, port, username, auth_kind, label,
                    credential_ref, trusted_host_key_ref
             FROM hosts WHERE id = ?`,
          )
          .get(hostId) as Record<string, unknown>;
        expect(row['id']).toBe(hostId);
        expect(row['kind']).toBe('ssh');
        expect(row['hostname']).toBe(harness.hostname);
        expect(row['port']).toBe(closedPort);
        expect(row['username']).toBe(harness.username);
        expect(row['auth_kind']).toBe('key');
        expect(row['label']).toBe(`${harness.username}@${harness.hostname}:${closedPort}`);
        expect(row['credential_ref']).toBeNull();
        expect(row['trusted_host_key_ref']).toBeNull();
        expect(
          dbAfter.sqlite.prepare('SELECT host_id FROM projects WHERE id = ?').get(projectId),
        ).toEqual({ host_id: hostId });
        expect(
          dbAfter.sqlite
            .prepare('SELECT project_id, desired_state FROM terminals WHERE id = ?')
            .get(terminalId),
        ).toEqual({ project_id: projectId, desired_state: 'running' });
      } finally {
        dbAfter.sqlite.close();
      }

      // Managed known_hosts + unrelated host files untouched.
      expect(harness.knownHosts()).toBe(knownHostsBefore);
      expect(fs.readFileSync(markerFile, 'utf8')).toBe('do not touch\n');

      // Both old drafts are cancelled: browse/project-create/challenge answer
      // cannot use the old target.
      expectError(
        await inject(
          test.app,
          session,
          'GET',
          `/api/v1/host-connections/${oldReadyBody.connectionId}/directories?path=/`,
        ),
        404,
        'VALIDATION_ERROR',
      );
      expectError(
        await inject(test.app, session, 'POST', '/api/v1/projects', {
          name: 'Stale draft project',
          connectionId: oldReadyBody.connectionId,
          rootPath: repoDir,
        }),
        400,
        'VALIDATION_ERROR',
      );
      expectError(
        await inject(
          test.app,
          session,
          'POST',
          `/api/v1/host-connections/${oldChallengeBody.connectionId}/challenges/${challenge.challengeId}`,
          { accepted: true },
        ),
        404,
        'VALIDATION_ERROR',
      );

      // The 60s connected status cache was invalidated: the next GET probes
      // the edited (closed) port and never serves the previous connected.
      const afterPatchHosts = await inject(test.app, session, 'GET', '/api/v1/hosts');
      const afterPatchList = afterPatchHosts.body as unknown as Array<{
        id: string;
        connection: string;
      }>;
      expect(afterPatchList.find((host) => host.id === hostId)?.connection).not.toBe('connected');

      // PATCH back to the real reachable sshd: reconnect must show an explicit
      // fingerprint challenge even though the same key is in known_hosts.
      const restored = await inject(test.app, session, 'PATCH', `/api/v1/hosts/${hostId}`, {
        port: harness.port,
      });
      expect(restored.statusCode, JSON.stringify(restored.body)).toBe(200);
      expect((restored.body as { connection: string }).connection).toBe('unknown');
      const knownHostsAfterPatch = harness.knownHosts();

      const reconnect = await inject(
        test.app,
        session,
        'POST',
        `/api/v1/hosts/${hostId}/reconnect`,
      );
      expect(reconnect.statusCode, JSON.stringify(reconnect.body)).toBe(200);
      const reconnectBody = reconnect.body as unknown as DraftResponse;
      expect(reconnectBody.state).toBe('challenges');
      expect(reconnectBody.challenges![0]!.kind).toBe('host_key_fingerprint');
      expect(reconnectBody.challenges![0]!.fingerprint).toBe(hostFingerprint);
      // Nothing auto-trusted before explicit acceptance.
      expect(harness.knownHosts()).toBe(knownHostsAfterPatch);

      const accepted = await inject(
        test.app,
        session,
        'POST',
        `/api/v1/host-connections/${reconnectBody.connectionId}/challenges/${reconnectBody.challenges![0]!.challengeId}`,
        { accepted: true },
      );
      expect(accepted.statusCode, JSON.stringify(accepted.body)).toBe(200);
      const ready = accepted.body as unknown as DraftResponse;
      expect(ready.state).toBe('ready');
      expect(ready.host?.id).toBe(hostId);
      expect(ready.host?.connection).toBe('connected');
      expect(ready.host?.authKind).toBe('key');

      const dbFinal = createDatabase(test.dbPath);
      try {
        const row = dbFinal.sqlite
          .prepare(
            'SELECT hostname, port, username, auth_kind, credential_ref, trusted_host_key_ref FROM hosts WHERE id = ?',
          )
          .get(hostId) as Record<string, unknown>;
        expect(row).toEqual({
          hostname: harness.hostname,
          port: harness.port,
          username: harness.username,
          auth_kind: 'key',
          credential_ref: null,
          trusted_host_key_ref: hostFingerprint,
        });
        expect(
          dbFinal.sqlite.prepare('SELECT host_id FROM projects WHERE id = ?').get(projectId),
        ).toEqual({ host_id: hostId });
        expect(
          dbFinal.sqlite
            .prepare('SELECT project_id, tmux_session_name FROM terminals WHERE id = ?')
            .get(terminalId),
        ).toEqual({ project_id: projectId, tmux_session_name: `wd-t-${terminalId}` });
      } finally {
        dbFinal.sqlite.close();
      }

      const projectsAfter = await inject(test.app, session, 'GET', `/api/v1/projects/${projectId}`);
      expect(projectsAfter.statusCode, JSON.stringify(projectsAfter.body)).toBe(200);
      const projectDto = (projectsAfter.body as unknown as {
        project: {
          host: { id: string; kind: string; connection: string; authKind?: string };
        };
      }).project;
      expect(projectDto.host.id).toBe(hostId);
      expect(projectDto.host.kind).toBe('ssh');
      expect(projectDto.host.connection).toBe('connected');
      expect(projectDto.host.authKind).toBe('key');
    });

    it('cannot reuse an old authenticated ControlMaster after PATCH changes authKind', async () => {
      const { hostId } = await createTrustedHost();
      const oldTarget = {
        kind: 'ssh' as const,
        hostname: harness.hostname,
        port: harness.port,
        username: harness.username,
        authKind: 'key',
      };
      const oldPath = controlPathFor(harness.dataDir, oldTarget);

      // Warm/probe through the real key-authenticated master.
      const connected = await inject(test.app, session, 'GET', '/api/v1/hosts');
      expect(
        (connected.body as unknown as Array<{ id: string; connection: string }>).find(
          (host) => host.id === hostId,
        )?.connection,
      ).toBe('connected');
      expect(fs.existsSync(oldPath)).toBe(true);

      const patched = await inject(test.app, session, 'PATCH', `/api/v1/hosts/${hostId}`, {
        authKind: 'password',
      });
      expect(patched.statusCode, JSON.stringify(patched.body)).toBe(200);
      expect((patched.body as { authKind: string }).authKind).toBe('password');
      expect((patched.body as { connection: string }).connection).toBe('unknown');

      const newTarget = { ...oldTarget, authKind: 'password' };
      const newPath = controlPathFor(harness.dataDir, newTarget);
      expect(newPath).not.toBe(oldPath);
      // Old master socket was closed/removed and can no longer be used.
      expect(fs.existsSync(oldPath)).toBe(false);

      try {
        // Existing authenticated master (if it were reused) would still work
        // after authorized_keys is emptied; fresh auth cannot.
        harness.setAuthorized([]);
        const reconnect = await inject(
          test.app,
          session,
          'POST',
          `/api/v1/hosts/${hostId}/reconnect`,
        );
        expect(reconnect.statusCode, JSON.stringify(reconnect.body)).toBe(200);
        const body = reconnect.body as unknown as DraftResponse;
        expect(body.state).toBe('challenges');
        expect(body.challenges![0]!.kind).toBe('host_key_fingerprint');
        const accepted = await inject(
          test.app,
          session,
          'POST',
          `/api/v1/host-connections/${body.connectionId}/challenges/${body.challenges![0]!.challengeId}`,
          { accepted: true },
        );
        // Password-auth interactive session cannot reuse the old key master;
        // the harness offers no password auth, so auth fails honestly.
        expectError(accepted, 502, 'SSH_AUTH_FAILED');
      } finally {
        harness.setAuthorized(['plain']);
      }
    });

    it('recovers a project bound to an unreachable target via PATCH + explicit challenge and attaches a new terminal', async () => {
      // Fresh app/DB/data dir: no other SSH row already uses the harness
      // hostname+port (which PATCH correctly rejects as a duplicate) and no
      // pre-existing managed known_hosts trust entry.
      const recoveryDataDir = path.join(test.dir, 'recovery-data');
      fs.mkdirSync(recoveryDataDir, { recursive: true });
      const previousSecret = process.env['WORKDECK_SESSION_SECRET'];
      const previousDbPath = process.env['WORKDECK_DB_PATH'];
      process.env['WORKDECK_SESSION_SECRET'] = SESSION_SECRET;
      const recoveryApp = await buildApp({ dataDir: recoveryDataDir, statusTtlMs: 60_000 });
      process.env['WORKDECK_DB_PATH'] = recoveryApp.dbPath;
      try {
        const recoverySession = await openSession(recoveryApp.app);
        const closedPort = await unusedPort();
        const hostId = `recover-host-${crypto.randomUUID()}`;
        const projectId = `recover-project-${crypto.randomUUID()}`;
        const staleTerminalId = `recover-stale-terminal-${crypto.randomUUID()}`;
        const now = new Date().toISOString();
        const db = createDatabase(recoveryApp.dbPath);
        try {
          db.sqlite
            .prepare(
              `INSERT INTO hosts
                 (id, kind, label, hostname, port, username, auth_kind,
                  credential_ref, trusted_host_key_ref, created_at, updated_at)
               VALUES (?, 'ssh', ?, '127.0.0.1', ?, ?, 'key', 'old-cred', 'SHA256:old-key', ?, ?)`,
            )
            .run(
              hostId,
              `${harness.username}@127.0.0.1:${closedPort}`,
              closedPort,
              harness.username,
              now,
              now,
            );
          db.sqlite
            .prepare(
              `INSERT INTO projects
                 (id, host_id, name, root_path, canonical_repo_id, tmux_namespace,
                  selected_terminal_id, lifecycle, created_at, updated_at, last_opened_at)
               VALUES (?, ?, 'Recovered remote project', ?, NULL, ?, NULL, 'active', ?, ?, NULL)`,
            )
            .run(projectId, hostId, repoDir, `wd-${projectId}`, now, now);
          db.sqlite
            .prepare(
              `INSERT INTO terminals
                 (id, project_id, name, directory_mode, cwd, runtime, tmux_session_name,
                  desired_state, lifecycle, created_at, updated_at)
               VALUES (?, ?, 'Old remote session', 'root', ?, 'shell', ?, 'running', 'active', ?, ?)`,
            )
            .run(
              staleTerminalId,
              projectId,
              repoDir,
              `wd-t-${staleTerminalId}`,
              now,
              now,
            );
        } finally {
          db.sqlite.close();
        }

        const knownHostsPath = path.join(recoveryDataDir, 'known_hosts');

        // Warm status cache against the unreachable target.
        const before = await inject(
          recoveryApp.app,
          recoverySession,
          'GET',
          '/api/v1/hosts',
        );
        const beforeHost = (before.body as unknown as Array<{ id: string; connection: string }>).find(
          (host) => host.id === hostId,
        );
        expect(beforeHost).toBeDefined();
        expect(beforeHost!.connection).not.toBe('connected');

        const patched = await inject(
          recoveryApp.app,
          recoverySession,
          'PATCH',
          `/api/v1/hosts/${hostId}`,
          {
            hostname: harness.hostname,
            port: harness.port,
            username: harness.username,
            authKind: 'key',
          },
        );
        expect(patched.statusCode, JSON.stringify(patched.body)).toBe(200);
        const dto = patched.body as unknown as Record<string, unknown>;
        expect(dto['id']).toBe(hostId);
        expect(dto['hostname']).toBe(harness.hostname);
        expect(dto['port']).toBe(harness.port);
        expect(dto['authKind']).toBe('key');
        expect(dto['connection']).toBe('unknown');
        expect(dto['label']).toBe(
          `${harness.username}@${harness.hostname}:${String(harness.port)}`,
        );
        // Editing never touches the managed known_hosts file.
        expect(fs.existsSync(knownHostsPath)).toBe(false);

        // Reconnect still requires an explicit fingerprint challenge: no
        // implicit trust from the stored row or previous target.
        const reconnect = await inject(
          recoveryApp.app,
          recoverySession,
          'POST',
          `/api/v1/hosts/${hostId}/reconnect`,
        );
        expect(reconnect.statusCode, JSON.stringify(reconnect.body)).toBe(200);
        const body = reconnect.body as unknown as DraftResponse;
        expect(body.state).toBe('challenges');
        expect(body.challenges![0]!.kind).toBe('host_key_fingerprint');
        expect(body.challenges![0]!.fingerprint).toBe(hostFingerprint);
        expect(fs.existsSync(knownHostsPath)).toBe(false);

        const accepted = await inject(
          recoveryApp.app,
          recoverySession,
          'POST',
          `/api/v1/host-connections/${body.connectionId}/challenges/${body.challenges![0]!.challengeId}`,
          { accepted: true },
        );
        expect(accepted.statusCode, JSON.stringify(accepted.body)).toBe(200);
        const ready = accepted.body as unknown as DraftResponse;
        expect(ready.state).toBe('ready');
        expect(ready.host?.id).toBe(hostId);
        expect(ready.host?.connection).toBe('connected');
        expect(fs.readFileSync(knownHostsPath, 'utf8')).toContain(realHostKeyBlob);

        // Project keeps its host id and now reaches the recovered target.
        const projectResponse = await inject(
          recoveryApp.app,
          recoverySession,
          'GET',
          `/api/v1/projects/${projectId}`,
        );
        expect(projectResponse.statusCode, JSON.stringify(projectResponse.body)).toBe(200);
        const project = (projectResponse.body as unknown as {
          project: {
            name: string;
            rootPath: string;
            host: { id: string; kind: string; connection: string; authKind?: string };
          };
        }).project;
        expect(project.name).toBe('Recovered remote project');
        expect(project.rootPath).toBe(repoDir);
        expect(project.host.id).toBe(hostId);
        expect(project.host.kind).toBe('ssh');
        expect(project.host.connection).toBe('connected');
        expect(project.host.authKind).toBe('key');

        const hostsResponse = await inject(
          recoveryApp.app,
          recoverySession,
          'GET',
          '/api/v1/hosts',
        );
        const listed = (hostsResponse.body as unknown as Array<{
          id: string;
          connection: string;
          authKind?: string;
        }>).find((host) => host.id === hostId);
        expect(listed?.connection).toBe('connected');
        expect(listed?.authKind).toBe('key');

        // The old/unknown tmux session is not claimed as running.
        const staleTerminal = await inject(
          recoveryApp.app,
          recoverySession,
          'GET',
          `/api/v1/projects/${projectId}/terminals/${staleTerminalId}`,
        );
        expect(staleTerminal.statusCode, JSON.stringify(staleTerminal.body)).toBe(200);
        expect((staleTerminal.body as { process: string }).process).not.toBe('running');

        // A new terminal on the recovered target can be created and attached.
        const createdTerminal = await inject(
          recoveryApp.app,
          recoverySession,
          'POST',
          `/api/v1/projects/${projectId}/terminals`,
          { name: 'Recovered shell', directory: { mode: 'root' }, launch: { runtime: 'shell' } },
        );
        expect(createdTerminal.statusCode, JSON.stringify(createdTerminal.body)).toBe(202);
        const operation = createdTerminal.body as unknown as {
          state: string;
          result?: { id: string };
        };
        expect(operation.state).toBe('succeeded');
        const newTerminalId = operation.result!.id;

        const ticket = await inject(
          recoveryApp.app,
          recoverySession,
          'POST',
          `/api/v1/projects/${projectId}/terminals/${newTerminalId}/attach-ticket`,
          { cols: 80, rows: 24, mode: 'write', takeover: true },
        );
        expect(ticket.statusCode, JSON.stringify(ticket.body)).toBe(200);
        expect((ticket.body as { ticket: string }).ticket).toBeTypeOf('string');
      } finally {
        await recoveryApp.app.close();
        if (previousSecret === undefined) delete process.env['WORKDECK_SESSION_SECRET'];
        else process.env['WORKDECK_SESSION_SECRET'] = previousSecret;
        if (previousDbPath === undefined) delete process.env['WORKDECK_DB_PATH'];
        else process.env['WORKDECK_DB_PATH'] = previousDbPath;
        cleanupTestDir(recoveryApp.dir);
        cleanupTestDir(recoveryDataDir);
      }
    }, 90_000);
  });

  describe('no-credential harness: password-kind draft, honest failure', () => {
    // This sshd authorizes nothing and offers no password auth; the sandbox
    // client config carries no identity. A password-kind draft therefore can
    // never see a password prompt or succeed: the honest outcome of the
    // real interactive attempt is 502 SSH_AUTH_FAILED.
    let harness: SshdHarness;
    let test: TestApp;
    let session: AuthedSession;
    let restoreConfig: () => void;

    beforeAll(async () => {
      harness = await startSshd({ authorize: [] });
      restoreConfig = harness.activateClientConfig();
      test = await buildApp({ dataDir: harness.dataDir, statusTtlMs: 200 });
      session = await openSession(test.app);
    });

    afterAll(async () => {
      await closeControlMasters(harness.dataDir).catch(() => undefined);
      await test.app.close();
      restoreConfig();
      await harness.stop();
      cleanupTestDir(test.dir);
    });

    it('answers a password-kind draft honestly when no auth path exists', async () => {
      const response = await inject(test.app, session, 'POST', '/api/v1/host-connections', {
        kind: 'ssh',
        hostname: harness.hostname,
        port: harness.port,
        username: harness.username,
        authKind: 'password',
      });
      expect(response.statusCode).toBe(200);
      const draft = response.body as unknown as DraftResponse;
      expect(draft.state).toBe('challenges');

      // The trust challenge still works (keyscan needs no auth).
      expect(draft.challenges![0]!.kind).toBe('host_key_fingerprint');
      expect(draft.challenges![0]!.fingerprint).toBe(await harness.hostKeyFingerprint());

      const accept = await inject(
        test.app,
        session,
        'POST',
        `/api/v1/host-connections/${draft.connectionId}/challenges/${draft.challenges![0]!.challengeId}`,
        { accepted: true },
      );
      expectError(accept, 502, 'SSH_AUTH_FAILED');
    });
  });
});
