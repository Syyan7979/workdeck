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
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '@workdeck/database';
import { startSshd, type SshdHarness } from './sshd.js';
import {
  authHeaders,
  buildApp,
  cleanupTestDir,
  makeTempDir,
  openSession,
  type AuthedSession,
  type TestApp,
} from './http.js';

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
  host?: { id: string; kind: string; label: string; connection: string };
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
    ...(hasBody ? { payload: payload as Record<string, unknown> } : {}),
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
      };
      database.sqlite.close();
      expect(row.id).toBe(sshHostId);
      expect(row.hostname).toBe(harness.hostname);
      expect(row.port).toBe(harness.port);
      expect(row.username).toBe(harness.username);
      expect(row.auth_kind).toBe('key');
      expect(row.credential_ref).toBeNull();
      expect(row.trusted_host_key_ref).toBe(hostFingerprint);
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
  });

  describe('passphrase harness: ephemeral key_passphrase challenge', () => {
    let harness: SshdHarness;
    let test: TestApp;
    let session: AuthedSession;
    let restoreConfig: () => void;
    let treeRoot: string;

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
