import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { LightMyRequestResponse } from 'fastify';
import { openSqlite, type WorkdeckSqlite } from '@workdeck/database';
import { createApp } from '../app.js';
import {
  assertHostAccessCurrent,
  ATTACH_TICKET_TTL_MS,
  consumeAttachTicket,
  issueAttachTicket,
} from './attachments.js';
import { controlPathFor, sshTargetArgs } from '../target/runner.js';

/**
 * Merged-app harness: the real auth plugin (src/plugins/auth.js) now owns
 * sessions and the central CSRF hook, so this suite logs in exactly like
 * the production client — POST /auth/login, then GET /auth/session for
 * the double-submit token — instead of mocking the auth seam. The schema
 * comes from createApp's migration bootstrap; only fixture rows are
 * inserted directly (the REST CRUD routes have their own suite).
 */
const SECRET = 'wd-test-session-secret';
const INITIAL_PASSWORD = 'wd-attach-ticket-test-password';
/** Ticket-store unit tests: any stable user id works (no HTTP involved). */
const USER = 'user-1';

interface AuthedSession {
  cookieHeader: string;
  userId: string;
  csrfToken: string;
}

function absorbCookies(response: LightMyRequestResponse, jar: Map<string, string>): void {
  for (const cookie of response.cookies) {
    jar.set(cookie.name, cookie.value);
  }
}

function cookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
}

/** Real login flow: session cookie + CSRF double-submit token. */
async function login(app: FastifyInstance): Promise<AuthedSession> {
  const loginResponse = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { password: INITIAL_PASSWORD },
  });
  expect(loginResponse.statusCode).toBe(200);
  const jar = new Map<string, string>();
  absorbCookies(loginResponse, jar);
  const sessionResponse = await app.inject({
    method: 'GET',
    url: '/api/v1/auth/session',
    headers: { cookie: cookieHeader(jar) },
  });
  expect(sessionResponse.statusCode).toBe(200);
  absorbCookies(sessionResponse, jar);
  const body = sessionResponse.json() as { userId: string; csrfToken: string };
  return { cookieHeader: cookieHeader(jar), userId: body.userId, csrfToken: body.csrfToken };
}

function insertRow(sqlite: WorkdeckSqlite, table: string, row: Record<string, string>): void {
  const columns = Object.keys(row);
  const placeholders = columns.map(() => '?').join(', ');
  sqlite
    .prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`)
    .run(...columns.map((column) => row[column] ?? null));
}

describe('POST /api/v1/projects/:id/terminals/:tid/attach-ticket', () => {
  let app: FastifyInstance;
  let sqlite: WorkdeckSqlite;
  let session: AuthedSession;
  let projectId: string;
  let terminalId: string;
  let cwd: string;
  let sshProjectId: string;
  let sshTerminalId: string;
  let sshHostId: string;

  beforeAll(async () => {
    const tempDir = fs.mkdtempSync(path.join('/tmp/opencode', 'wd-attach-'));
    cwd = fs.mkdtempSync(path.join(tempDir, 'cwd-'));
    process.env['WORKDECK_SESSION_SECRET'] = SECRET;
    process.env['WORKDECK_DATA_DIR'] = tempDir;
    const dbPath = path.join(tempDir, 'workdeck.sqlite');
    process.env['WORKDECK_DB_PATH'] = dbPath;

    // The merged createApp applies migrations and ensures the local host
    // row at boot; fixtures are inserted on a second sqlite handle after.
    app = await createApp({
      logger: false,
      dbPath,
      sessionSecret: SECRET,
      initialPassword: INITIAL_PASSWORD,
    });
    await app.ready();

    sqlite = openSqlite(dbPath);
    const host = sqlite.prepare('SELECT id FROM hosts').get() as { id: string } | undefined;
    if (host === undefined) {
      throw new Error('expected createApp to ensure the local host row');
    }
    const now = new Date().toISOString();
    sshHostId = `host-${randomUUID()}`;
    sshProjectId = `proj-${randomUUID()}`;
    sshTerminalId = `term-${randomUUID()}`;
    insertRow(sqlite, 'hosts', {
      id: sshHostId,
      kind: 'ssh',
      label: 'password SSH fixture',
      hostname: 'ssh.example.test',
      port: '2222',
      username: 'fixture-user',
      auth_kind: 'password',
      created_at: now,
      updated_at: now,
    });
    insertRow(sqlite, 'projects', {
      id: sshProjectId,
      host_id: sshHostId,
      name: 'SSH fixture project',
      root_path: cwd,
      tmux_namespace: `wd-${sshProjectId}`,
      created_at: now,
      updated_at: now,
    });
    insertRow(sqlite, 'terminals', {
      id: sshTerminalId,
      project_id: sshProjectId,
      name: 'SSH fixture terminal',
      directory_mode: 'root',
      cwd,
      runtime: 'shell',
      tmux_session_name: `wd-t-${sshTerminalId}`,
      desired_state: 'running',
      lifecycle: 'active',
      created_at: now,
      updated_at: now,
    });
    projectId = `proj-${randomUUID()}`;
    terminalId = `term-${randomUUID()}`;
    const otherProjectId = `proj-${randomUUID()}`;
    for (const id of [projectId, otherProjectId]) {
      insertRow(sqlite, 'projects', {
        id,
        host_id: host.id,
        name: 'fixture project',
        root_path: cwd,
        tmux_namespace: `wd-${id}`,
        created_at: now,
        updated_at: now,
      });
    }
    insertRow(sqlite, 'terminals', {
      id: terminalId,
      project_id: projectId,
      name: 'fixture terminal',
      directory_mode: 'root',
      cwd,
      runtime: 'shell',
      tmux_session_name: `wd-t-${terminalId}`,
      desired_state: 'running',
      lifecycle: 'active',
      created_at: now,
      updated_at: now,
    });
    insertRow(sqlite, 'terminals', {
      id: 'term-foreign',
      project_id: otherProjectId,
      name: 'foreign terminal',
      directory_mode: 'root',
      cwd,
      runtime: 'shell',
      tmux_session_name: 'wd-t-term-foreign',
      desired_state: 'running',
      lifecycle: 'active',
      created_at: now,
      updated_at: now,
    });

    session = await login(app);
  });

  /** Authenticated request headers: session cookie + CSRF token. */
  function authed(): Record<string, string> {
    return { cookie: session.cookieHeader, 'x-csrf-token': session.csrfToken };
  }

  it('requires a session (401 AUTH_REQUIRED without a cookie)', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/terminals/${terminalId}/attach-ticket`,
      payload: { cols: 80, rows: 24, mode: 'write' },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe('AUTH_REQUIRED');
  });

  it('issues a single-use ticket for a valid session, project and terminal', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/terminals/${terminalId}/attach-ticket`,
      headers: authed(),
      payload: { cols: 120, rows: 32, mode: 'write', takeover: true },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { ticket: string; expiresAt: string; wsUrl: string };
    expect(body.ticket).toMatch(/^[0-9a-f]{64}$/);
    expect(new Date(body.expiresAt).getTime()).toBeGreaterThan(Date.now());
    expect(body.wsUrl).toBe('/terminal-stream');
  });

  it('rejects ticket issuance once a terminal is stopped', async () => {
    sqlite.prepare("UPDATE terminals SET desired_state = 'stopped' WHERE id = ?").run(terminalId);
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/terminals/${terminalId}/attach-ticket`,
      headers: authed(),
      payload: { cols: 80, rows: 24, mode: 'write' },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toMatchObject({
      code: 'TERMINAL_STOPPED',
      message: 'Terminal is stopped.',
    });
    sqlite.prepare("UPDATE terminals SET desired_state = 'running' WHERE id = ?").run(terminalId);
  });

  it('omits auth kind from local attach hosts', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/terminals/${terminalId}/attach-ticket`,
      headers: authed(),
      payload: { cols: 80, rows: 24, mode: 'write' },
    });
    expect(response.statusCode).toBe(200);
    const { ticket } = response.json() as { ticket: string };
    const record = consumeAttachTicket(ticket, session.userId);
    expect(record?.host).toMatchObject({ kind: 'local' });
    expect(record?.host).not.toHaveProperty('authKind');
  });

  it('propagates saved SSH auth kind into attach and password runner identity', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${sshProjectId}/terminals/${sshTerminalId}/attach-ticket`,
      headers: authed(),
      payload: { cols: 80, rows: 24, mode: 'write' },
    });
    expect(response.statusCode).toBe(200);
    const { ticket } = response.json() as { ticket: string };
    const record = consumeAttachTicket(ticket, session.userId);
    expect(record?.host).toEqual({
      kind: 'ssh',
      hostId: sshHostId,
      hostname: 'ssh.example.test',
      port: 2222,
      username: 'fixture-user',
      authKind: 'password',
      workdeckAccessEnabled: true,
      workdeckAccessGeneration: 0,
    });
    const host = record!.host!;
    const args = sshTargetArgs(host, ['true'], {
      dataDir: '/tmp/opencode/attach-test',
      control: true,
    });
    expect(args).toContain('PreferredAuthentications=password');
    expect(args).toContain('PubkeyAuthentication=no');
    expect(args).toContain(`ControlPath=${controlPathFor('/tmp/opencode/attach-test', host)}`);
    expect(controlPathFor('/tmp/opencode/attach-test', host)).not.toBe(
      controlPathFor('/tmp/opencode/attach-test', { ...host, authKind: null }),
    );
  });

  it('blocks disabled SSH ticket issuance and binds enabled tickets to the host generation', async () => {
    const hostRow = sqlite.prepare('SELECT host_id FROM projects WHERE id = ?')
      .get(sshProjectId) as { host_id: string };
    sqlite.prepare('UPDATE hosts SET workdeck_access_enabled = 0 WHERE id = ?').run(hostRow.host_id);
    const denied = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${sshProjectId}/terminals/${sshTerminalId}/attach-ticket`,
      headers: authed(),
      payload: { cols: 80, rows: 24, mode: 'write' },
    });
    expect(denied.statusCode).toBe(409);
    expect(denied.json().error.code).toBe('HOST_ACCESS_DISABLED');

    sqlite.prepare('UPDATE hosts SET workdeck_access_enabled = 1, workdeck_access_generation = 4 WHERE id = ?')
      .run(hostRow.host_id);
    const allowed = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${sshProjectId}/terminals/${sshTerminalId}/attach-ticket`,
      headers: authed(),
      payload: { cols: 80, rows: 24, mode: 'write' },
    });
    expect(allowed.statusCode).toBe(200);
    const record = consumeAttachTicket((allowed.json() as { ticket: string }).ticket, session.userId);
    expect(record).toMatchObject({ hostId: hostRow.host_id, workdeckAccessGeneration: 4 });
  });

  it('rejects a ticket minted before disable/re-enable with a changed host generation', async () => {
    const hostRow = sqlite.prepare('SELECT host_id FROM projects WHERE id = ?')
      .get(sshProjectId) as { host_id: string };
    sqlite.prepare('UPDATE hosts SET workdeck_access_enabled = 1, workdeck_access_generation = 9 WHERE id = ?')
      .run(hostRow.host_id);
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${sshProjectId}/terminals/${sshTerminalId}/attach-ticket`,
      headers: authed(),
      payload: { cols: 80, rows: 24, mode: 'write' },
    });
    expect(response.statusCode).toBe(200);
    const record = consumeAttachTicket((response.json() as { ticket: string }).ticket, session.userId)!;

    sqlite.prepare('UPDATE hosts SET workdeck_access_enabled = 0, workdeck_access_generation = 10 WHERE id = ?')
      .run(hostRow.host_id);
    sqlite.prepare('UPDATE hosts SET workdeck_access_enabled = 1, workdeck_access_generation = 10 WHERE id = ?')
      .run(hostRow.host_id);
    expect(() => assertHostAccessCurrent({ sqlite }, record)).toThrow(
      expect.objectContaining({ code: 'HOST_ACCESS_DISABLED' }),
    );
  });

  it('rejects unknown projects and terminals per-ID', async () => {
    const url = (pid: string, tid: string): string =>
      `/api/v1/projects/${pid}/terminals/${tid}/attach-ticket`;
    const base = {
      headers: authed(),
      payload: { cols: 80, rows: 24, mode: 'observe' },
    };

    expect(
      (await app.inject({ method: 'POST', url: url('proj-missing', terminalId), ...base })).json()
        .error.code,
    ).toBe('PROJECT_NOT_FOUND');
    expect(
      (await app.inject({ method: 'POST', url: url(projectId, 'term-missing'), ...base })).json()
        .error.code,
    ).toBe('TERMINAL_NOT_FOUND');
    // A terminal id from another project must not authorize that project.
    const foreign = await app.inject({
      method: 'POST',
      url: url(projectId, 'term-foreign'),
      ...base,
    });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json().error.code).toBe('TERMINAL_NOT_FOUND');
  });

  it('validates the request body (400 VALIDATION_ERROR)', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/terminals/${terminalId}/attach-ticket`,
      headers: authed(),
      payload: { cols: 80, rows: 24, mode: 'bogus' },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('VALIDATION_ERROR');
  });
});

describe('ticket store', () => {
  const binding = {
    userId: USER,
    projectId: 'p1',
    terminalId: 't1',
    cwd: '/tmp',
    mode: 'write' as const,
    takeover: false,
    cols: 80,
    rows: 24,
  };

  it('is single-use: a redeemed ticket cannot be redeemed again', () => {
    const { ticket } = issueAttachTicket(binding);
    expect(consumeAttachTicket(ticket, USER)).not.toBeNull();
    expect(consumeAttachTicket(ticket, USER)).toBeNull();
  });

  it('fails closed for an SSH ticket missing its persisted host binding', () => {
    const sshRecord = {
      ...binding,
      host: { kind: 'ssh' as const, hostname: 'host.example', port: 22, username: 'user' },
    };
    const { ticket } = issueAttachTicket(sshRecord);
    const record = consumeAttachTicket(ticket, USER)!;
    expect(() => assertHostAccessCurrent({ sqlite: {} as WorkdeckSqlite }, record)).toThrow(
      expect.objectContaining({ code: 'HOST_ACCESS_DISABLED' }),
    );
  });

  it('expires after its TTL', async () => {
    const { ticket } = issueAttachTicket(binding, 25);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(consumeAttachTicket(ticket, USER)).toBeNull();
  });

  it('is bound to the issuing user', () => {
    const { ticket } = issueAttachTicket(binding);
    expect(consumeAttachTicket(ticket, 'user-other')).toBeNull();
    // consumed by the failed attempt
    expect(consumeAttachTicket(ticket, USER)).toBeNull();
  });

  it('defaults to the 60s contract TTL', () => {
    const { expiresAtMs } = issueAttachTicket(binding);
    const remaining = expiresAtMs - Date.now();
    expect(remaining).toBeGreaterThan(55_000);
    expect(remaining).toBeLessThanOrEqual(ATTACH_TICKET_TTL_MS);
  });

  it('sweeps expired tickets so the store cannot grow unbounded', async () => {
    issueAttachTicket(binding, 25);
    await new Promise((resolve) => setTimeout(resolve, 60));
    const { ticket } = issueAttachTicket(binding);
    expect(consumeAttachTicket(ticket, USER)).not.toBeNull();
  });
});
