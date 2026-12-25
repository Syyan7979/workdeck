/**
 * PATCH /api/v1/hosts/:id — persisted SSH target edit (focus, no sshd):
 * auth/CSRF, strict validation, local/missing/duplicate errors, exact row
 * update preserving references, trust reset, known_hosts/file untouched and
 * no secret persistence.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '@workdeck/database';
import {
  authHeaders,
  buildApp,
  cleanupTestDir,
  makeTempDir,
  openSession,
  type AuthedSession,
  type TestApp,
} from '../ssh-harness/http.js';

interface Injected {
  statusCode: number;
  body: Record<string, unknown>;
}

describe('PATCH /hosts/:id and host disconnect (no ssh needed)', () => {
  let test: TestApp;
  let session: AuthedSession;
  let rootDir: string;

  beforeAll(async () => {
    test = await buildApp({ statusTtlMs: 60_000 });
    session = await openSession(test.app);
    rootDir = makeTempDir('wd-host-patch-');
  });

  afterAll(async () => {
    await test.app.close();
    cleanupTestDir(rootDir);
    cleanupTestDir(test.dir);
  });

  async function inject(
    method: string,
    url: string,
    payload?: unknown,
    opts: { session?: AuthedSession | null; csrf?: boolean } = {},
  ): Promise<Injected> {
    const targetSession = opts.session === undefined ? session : opts.session;
    const headers =
      targetSession === null
        ? {}
        : authHeaders(targetSession, opts.csrf === undefined ? {} : { csrf: opts.csrf });
    const response = await test.app.inject({
      method,
      url,
      ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
      headers,
    });
    const raw = response.body;
    return {
      statusCode: response.statusCode,
      body: raw === '' ? {} : (JSON.parse(raw) as Record<string, unknown>),
    };
  }

  function expectError(injected: Injected, status: number, code: string): void {
    expect(injected.statusCode, JSON.stringify(injected.body)).toBe(status);
    expect(
      (injected.body as { error?: { code?: string } }).error?.code,
      JSON.stringify(injected.body),
    ).toBe(code);
  }

  function insertSshHost(values: {
    id: string;
    hostname: string;
    port: number;
    username: string;
    authKind?: string | null;
    credentialRef?: string | null;
    trustedHostKeyRef?: string | null;
  }): void {
    const now = new Date().toISOString();
    const db = createDatabase(test.dbPath);
    try {
      db.sqlite
        .prepare(
          `INSERT INTO hosts
             (id, kind, label, hostname, port, username, auth_kind,
              credential_ref, trusted_host_key_ref, created_at, updated_at)
           VALUES (?, 'ssh', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          values.id,
          `${values.username}@${values.hostname}${values.port === 22 ? '' : `:${String(values.port)}`}`,
          values.hostname,
          values.port,
          values.username,
          values.authKind ?? 'key',
          values.credentialRef ?? null,
          values.trustedHostKeyRef ?? null,
          now,
          now,
        );
    } finally {
      db.sqlite.close();
    }
  }

  it('requires auth and CSRF', async () => {
    const local = (await inject('GET', '/api/v1/hosts')).body as unknown as Array<{
      id: string;
      kind: string;
      authKind?: string;
    }>;
    const localHost = local.find((host) => host.kind === 'local')!;
    expect(localHost.authKind).toBeUndefined();

    expectError(
      await inject('PATCH', `/api/v1/hosts/${localHost.id}`, { username: 'x' }, { session: null }),
      401,
      'AUTH_REQUIRED',
    );
    expectError(
      await inject(
        'PATCH',
        `/api/v1/hosts/${localHost.id}`,
        { username: 'x' },
        { csrf: false },
      ),
      403,
      'FORBIDDEN',
    );
  });

  it('disconnect is idempotent, fences access once, and returns 204', async () => {
    const hostId = `disconnect-${crypto.randomUUID()}`;
    insertSshHost({ id: hostId, hostname: 'disconnect.example', port: 22, username: 'user' });
    const first = await inject('POST', `/api/v1/hosts/${hostId}/disconnect`);
    expect(first.statusCode).toBe(204);
    const second = await inject('POST', `/api/v1/hosts/${hostId}/disconnect`);
    expect(second.statusCode).toBe(204);
    const db = createDatabase(test.dbPath);
    try {
      const row = db.sqlite
        .prepare('SELECT workdeck_access_enabled, workdeck_access_generation FROM hosts WHERE id = ?')
        .get(hostId) as { workdeck_access_enabled: number; workdeck_access_generation: number };
      expect(row).toEqual({ workdeck_access_enabled: 0, workdeck_access_generation: 1 });
    } finally {
      db.sqlite.close();
    }
    const list = (await inject('GET', '/api/v1/hosts')).body as unknown as Array<{
      id: string;
      connection: string;
      workdeckAccessEnabled: boolean;
    }>;
    expect(list.find((host) => host.id === hostId)).toMatchObject({
      connection: 'disconnected',
      workdeckAccessEnabled: false,
    });
  });

  it('rejects missing hosts (404), local hosts (422) and invalid/empty/unknown-key bodies', async () => {
    expectError(
      await inject('PATCH', '/api/v1/hosts/00000000-0000-0000-0000-000000000000', {
        username: 'x',
      }),
      404,
      'VALIDATION_ERROR',
    );

    const local = (await inject('GET', '/api/v1/hosts')).body as unknown as Array<{
      id: string;
      kind: string;
    }>;
    const localId = local.find((host) => host.kind === 'local')!.id;
    expectError(
      await inject('PATCH', `/api/v1/hosts/${localId}`, { username: 'x' }),
      422,
      'VALIDATION_ERROR',
    );

    const hostId = `patch-validation-${crypto.randomUUID()}`;
    insertSshHost({ id: hostId, hostname: 'old.example', port: 22, username: 'olduser' });

    const invalidBodies: Array<[unknown, string | undefined]> = [
      [{}, undefined],
      [undefined, undefined],
      [{ hostname: '' }, 'hostname'],
      [{ hostname: 'bad host' }, 'hostname'],
      [{ hostname: 'good.example', password: 'secret' }, undefined],
      [{ username: 'bad user' }, 'username'],
      [{ port: 0 }, 'port'],
      [{ port: 65536 }, 'port'],
      [{ port: 1.5 }, 'port'],
      [{ port: '22' }, 'port'],
      [{ authKind: 'token' }, 'authKind'],
    ];
    for (const [payload, field] of invalidBodies) {
      const rejected = await inject('PATCH', `/api/v1/hosts/${hostId}`, payload);
      expectError(rejected, 400, 'VALIDATION_ERROR');
      const error = (rejected.body as { error?: { field?: string } }).error;
      if (field !== undefined) expect(error?.field).toBe(field);
    }

    // Nothing changed by rejected patches, and no submitted secret was stored.
    const db = createDatabase(test.dbPath);
    try {
      const row = db.sqlite
        .prepare(
          'SELECT hostname, port, username, auth_kind, credential_ref, trusted_host_key_ref, label FROM hosts WHERE id = ?',
        )
        .get(hostId) as Record<string, unknown>;
      expect(row['hostname']).toBe('old.example');
      expect(row['port']).toBe(22);
      expect(row['username']).toBe('olduser');
      expect(row['auth_kind']).toBe('key');
      expect(row['credential_ref']).toBeNull();
      expect(row['trusted_host_key_ref']).toBeNull();
      expect(row['label']).toBe('olduser@old.example');
    } finally {
      db.sqlite.close();
    }
    const dbFiles = [test.dbPath, `${test.dbPath}-wal`, `${test.dbPath}-shm`].filter((file) =>
      fs.existsSync(file),
    );
    for (const file of dbFiles) {
      expect(fs.readFileSync(file).toString('latin1')).not.toContain('secret');
    }
  });

  it('rejects a duplicate (hostname, port) SSH row with 409 and creates nothing', async () => {
    const firstId = `patch-dup-a-${crypto.randomUUID()}`;
    const secondId = `patch-dup-b-${crypto.randomUUID()}`;
    insertSshHost({ id: firstId, hostname: 'dup-a.example', port: 2201, username: 'ua' });
    insertSshHost({ id: secondId, hostname: 'dup-b.example', port: 2202, username: 'ub' });

    const countDb = createDatabase(test.dbPath);
    const beforeCount = (
      countDb.sqlite.prepare("SELECT COUNT(*) AS c FROM hosts WHERE kind = 'ssh'").get() as {
        c: number;
      }
    ).c;
    countDb.sqlite.close();

    const conflict = await inject('PATCH', `/api/v1/hosts/${secondId}`, {
      hostname: 'dup-a.example',
      port: 2201,
    });
    expectError(conflict, 409, 'VALIDATION_ERROR');

    const db = createDatabase(test.dbPath);
    try {
      expect(
        (db.sqlite.prepare("SELECT COUNT(*) AS c FROM hosts WHERE kind = 'ssh'").get() as { c: number }).c,
      ).toBe(beforeCount);
      const second = db.sqlite
        .prepare('SELECT hostname, port, username FROM hosts WHERE id = ?')
        .get(secondId) as Record<string, unknown>;
      expect(second['hostname']).toBe('dup-b.example');
      expect(second['port']).toBe(2202);
      expect(second['username']).toBe('ub');
    } finally {
      db.sqlite.close();
    }

    // Patching the same row to its own target is not a duplicate.
    const self = await inject('PATCH', `/api/v1/hosts/${secondId}`, {
      hostname: 'dup-b.example',
      port: 2202,
      username: 'ub2',
    });
    expect(self.statusCode, JSON.stringify(self.body)).toBe(200);
    expect((self.body as { username?: string }).username).toBe('ub2');
  });

  it('updates the exact row in place, resets trust/credential refs, preserves references and leaves files untouched', async () => {
    const hostId = `patch-row-${crypto.randomUUID()}`;
    const projectId = `patch-project-${crypto.randomUUID()}`;
    const terminalId = `patch-terminal-${crypto.randomUUID()}`;
    const worktreeId = `patch-worktree-${crypto.randomUUID()}`;
    const artifactRootId = `patch-root-${crypto.randomUUID()}`;
    const artifactId = `patch-artifact-${crypto.randomUUID()}`;
    insertSshHost({
      id: hostId,
      hostname: 'old.example',
      port: 2200,
      username: 'olduser',
      authKind: 'key',
      credentialRef: 'old-credential-ref',
      trustedHostKeyRef: 'SHA256:old-trusted-key',
    });

    const db = createDatabase(test.dbPath);
    try {
      const now = new Date().toISOString();
      db.sqlite
        .prepare(
          `INSERT INTO projects
             (id, host_id, name, root_path, canonical_repo_id, tmux_namespace,
              selected_terminal_id, lifecycle, created_at, updated_at, last_opened_at)
           VALUES (?, ?, 'Bound project', ?, NULL, ?, NULL, 'active', ?, ?, NULL)`,
        )
        .run(projectId, hostId, rootDir, `wd-${projectId}`, now, now);
      db.sqlite
        .prepare(
          `INSERT INTO terminals
             (id, project_id, name, directory_mode, cwd, runtime, tmux_session_name,
              desired_state, lifecycle, created_at, updated_at)
           VALUES (?, ?, 'Bound terminal', 'root', ?, 'shell', ?, 'running', 'active', ?, ?)`,
        )
        .run(terminalId, projectId, rootDir, `wd-t-${terminalId}`, now, now);
      db.sqlite
        .prepare(
          `INSERT INTO worktrees
             (id, host_id, repo_common_dir, path, branch_ref, created_by_workdeck, created_at)
           VALUES (?, ?, ?, ?, NULL, 1, ?)`,
        )
        .run(worktreeId, hostId, path.join(rootDir, '.git'), path.join(rootDir, 'wt'), now);
      db.sqlite
        .prepare(
          `INSERT INTO artifact_roots
             (id, project_id, terminal_id, host_id, canonical_path, discovery_enabled, created_at)
           VALUES (?, ?, NULL, ?, ?, 1, ?)`,
        )
        .run(artifactRootId, projectId, hostId, path.join(rootDir, 'out'), now);
      db.sqlite
        .prepare(
          `INSERT INTO artifacts
             (id, project_id, terminal_id, host_id, canonical_path, display_name, size_bytes,
              source, registered_at, availability)
           VALUES (?, ?, NULL, ?, ?, 'report.txt', 12, 'registered', ?, 'available')`,
        )
        .run(artifactId, projectId, hostId, path.join(rootDir, 'out', 'report.txt'), now);
    } finally {
      db.sqlite.close();
    }

    // Managed known_hosts + an unrelated host file must stay byte-identical.
    const knownHostsPath = path.join(test.dataDir, 'known_hosts');
    const knownHostsBefore = 'old.example ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMANAGEDKEY\n';
    fs.writeFileSync(knownHostsPath, knownHostsBefore, 'utf8');
    const hostFile = path.join(test.dataDir, 'host-notes.txt');
    fs.writeFileSync(hostFile, 'untouched host file\n', 'utf8');

    const patched = await inject('PATCH', `/api/v1/hosts/${hostId}`, {
      hostname: 'new.example',
      port: 2222,
      username: 'newuser',
      authKind: 'agent',
    });
    expect(patched.statusCode, JSON.stringify(patched.body)).toBe(200);
    const dto = patched.body as unknown as Record<string, unknown>;
    expect(dto['id']).toBe(hostId);
    expect(dto['kind']).toBe('ssh');
    expect(dto['label']).toBe('newuser@new.example:2222');
    expect(dto['hostname']).toBe('new.example');
    expect(dto['port']).toBe(2222);
    expect(dto['username']).toBe('newuser');
    expect(dto['authKind']).toBe('agent');
    // Never probed in the PATCH response: honest unknown, never connected.
    expect(dto['connection']).toBe('unknown');

    // Recompute label: port 22 omits the suffix deterministically.
    const port22 = await inject('PATCH', `/api/v1/hosts/${hostId}`, { port: 22 });
    expect(port22.statusCode, JSON.stringify(port22.body)).toBe(200);
    expect((port22.body as { label: string }).label).toBe('newuser@new.example');
    expect((port22.body as { connection: string }).connection).toBe('unknown');

    const dbAfter = createDatabase(test.dbPath);
    try {
      const row = dbAfter.sqlite
        .prepare(
          `SELECT id, kind, label, hostname, port, username, auth_kind,
                  credential_ref, trusted_host_key_ref, created_at, updated_at
           FROM hosts WHERE id = ?`,
        )
        .get(hostId) as Record<string, unknown>;
      expect(row['id']).toBe(hostId);
      expect(row['kind']).toBe('ssh');
      expect(row['label']).toBe('newuser@new.example');
      expect(row['hostname']).toBe('new.example');
      expect(row['port']).toBe(22);
      expect(row['username']).toBe('newuser');
      expect(row['auth_kind']).toBe('agent');
      expect(row['credential_ref']).toBeNull();
      expect(row['trusted_host_key_ref']).toBeNull();
      expect(row['updated_at']).not.toBe(row['created_at']);

      expect(
        dbAfter.sqlite
          .prepare('SELECT host_id, root_path, name, tmux_namespace FROM projects WHERE id = ?')
          .get(projectId),
      ).toEqual({
        host_id: hostId,
        root_path: rootDir,
        name: 'Bound project',
        tmux_namespace: `wd-${projectId}`,
      });
      expect(
        dbAfter.sqlite
          .prepare(
            'SELECT project_id, name, tmux_session_name, desired_state, lifecycle FROM terminals WHERE id = ?',
          )
          .get(terminalId),
      ).toEqual({
        project_id: projectId,
        name: 'Bound terminal',
        tmux_session_name: `wd-t-${terminalId}`,
        desired_state: 'running',
        lifecycle: 'active',
      });
      expect(
        dbAfter.sqlite
          .prepare('SELECT host_id, repo_common_dir, path FROM worktrees WHERE id = ?')
          .get(worktreeId),
      ).toEqual({
        host_id: hostId,
        repo_common_dir: path.join(rootDir, '.git'),
        path: path.join(rootDir, 'wt'),
      });
      expect(
        dbAfter.sqlite
          .prepare('SELECT host_id, project_id, canonical_path FROM artifact_roots WHERE id = ?')
          .get(artifactRootId),
      ).toEqual({
        host_id: hostId,
        project_id: projectId,
        canonical_path: path.join(rootDir, 'out'),
      });
      expect(
        dbAfter.sqlite
          .prepare('SELECT host_id, project_id, canonical_path FROM artifacts WHERE id = ?')
          .get(artifactId),
      ).toEqual({
        host_id: hostId,
        project_id: projectId,
        canonical_path: path.join(rootDir, 'out', 'report.txt'),
      });
      // No duplicate created.
      expect(
        (
          dbAfter.sqlite
            .prepare("SELECT COUNT(*) AS c FROM hosts WHERE kind = 'ssh' AND hostname = 'new.example' AND port = 22")
            .get() as { c: number }
        ).c,
      ).toBe(1);
    } finally {
      dbAfter.sqlite.close();
    }

    // Managed known_hosts and host files are untouched by the edit.
    expect(fs.readFileSync(knownHostsPath, 'utf8')).toBe(knownHostsBefore);
    expect(fs.readFileSync(hostFile, 'utf8')).toBe('untouched host file\n');
  });
});
