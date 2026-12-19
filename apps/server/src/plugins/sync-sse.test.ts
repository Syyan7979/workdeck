/**
 * Real two-device SSE sync tests: a listening Fastify instance, two
 * authenticated sessions, and real /events streams. Device 1 mutates project
 * and terminal state through REST; device 2 receives the server-published
 * project.updated / terminal.updated events (safe DTO payloads, project
 * scoping, server-ordered ids) and Last-Event-ID replay works. No fake events.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { SseEventSchema, type Host, type Operation, type Project, type SseEvent, type Terminal } from '@workdeck/shared';
import { createApp } from '../app.js';
import { tmuxSocketName } from '../terminal/manager.js';

const execFileAsync = promisify(execFile);
const root = '/tmp/opencode';
fs.mkdirSync(root, { recursive: true });
const TMUX_TMP = fs.mkdtempSync(path.join(root, 'wd-sync-tmux-'));
process.env['TMUX_TMPDIR'] = TMUX_TMP;

const dirs: string[] = [];
const apps: FastifyInstance[] = [];
const tmuxServers: Array<{ dataDir: string; projectId: string }> = [];

interface DeviceSession {
  cookie: string;
  csrf: string;
}

async function loginDevice(app: FastifyInstance, password: string): Promise<DeviceSession> {
  const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { password } });
  expect(login.statusCode).toBe(200);
  const loginCookie = login.cookies.map((entry) => `${entry.name}=${entry.value}`).join('; ');
  const session = await app.inject({
    method: 'GET',
    url: '/api/v1/auth/session',
    headers: { cookie: loginCookie },
  });
  expect(session.statusCode).toBe(200);
  const cookies = new Map<string, string>();
  for (const entry of [...login.cookies, ...session.cookies]) cookies.set(entry.name, entry.value);
  return {
    cookie: [...cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; '),
    csrf: session.json<{ csrfToken: string }>().csrfToken,
  };
}

interface SseCollector {
  events: SseEvent[];
  waitFor(predicate: (event: SseEvent) => boolean, timeoutMs?: number): Promise<SseEvent>;
  close(): Promise<void>;
}

/** Opens a real SSE fetch and parses complete `data:` blocks as they arrive. */
async function openSse(
  address: string,
  cookie: string,
  lastEventId?: string,
): Promise<SseCollector> {
  const controller = new AbortController();
  const response = await fetch(`${address}/api/v1/events`, {
    headers: {
      cookie,
      ...(lastEventId === undefined ? {} : { 'last-event-id': lastEventId }),
    },
    signal: controller.signal,
  });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const events: SseEvent[] = [];
  let buffer = '';
  let finished = false;
  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (;;) {
          const boundary = buffer.indexOf('\n\n');
          if (boundary < 0) break;
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const dataLines = block
            .split('\n')
            .filter((line) => line.startsWith('data: '))
            .map((line) => line.slice('data: '.length));
          if (dataLines.length === 0) continue;
          const raw = JSON.parse(dataLines.join('\n')) as unknown;
          events.push(SseEventSchema.parse(raw));
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      finished = true;
    }
  })();
  return {
    events,
    async waitFor(predicate, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const found = events.find(predicate);
        if (found !== undefined) return found;
        if (Date.now() >= deadline) {
          throw new Error(
            `Timed out waiting for SSE event (finished=${finished}); saw ${JSON.stringify(events)}`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
    async close() {
      controller.abort();
      await reader.cancel().catch(() => {});
      await pump.catch(() => {});
    },
  };
}

afterEach(async () => {
  for (const { dataDir, projectId } of tmuxServers.splice(0)) {
    await execFileAsync('tmux', [
      '-L',
      tmuxSocketName(projectId),
      '-f',
      path.join(dataDir, 'tmux.conf'),
      'kill-server',
    ]).catch(() => {});
  }
  await Promise.all(apps.splice(0).map((app) => app.close()));
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
}, 30_000);

describe('two-device project/terminal SSE sync', () => {
  it('publishes project.updated and terminal.updated over real SSE with scoping and replay', async () => {
    const dir = fs.mkdtempSync(path.join(root, 'workdeck-sync-'));
    dirs.push(dir);
    const dataDir = path.join(dir, 'data');
    const workDir = path.join(dir, 'work');
    const otherWorkDir = path.join(dir, 'work-other');
    fs.mkdirSync(workDir);
    fs.mkdirSync(otherWorkDir);
    const app = await createApp({
      logger: false,
      dbPath: path.join(dir, 'db.sqlite'),
      dataDir,
      sessionSecret: 'sync-test-secret',
      initialPassword: 'password',
      rateLimitMax: 1000,
    });
    apps.push(app);
    const device1 = await loginDevice(app, 'password');
    const device2 = await loginDevice(app, 'password');
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const live = await openSse(address, device2.cookie);
    try {
      const device1Headers = { cookie: device1.cookie, 'x-csrf-token': device1.csrf };

      const hostsResponse = await app.inject({
        method: 'GET',
        url: '/api/v1/hosts',
        headers: { cookie: device1.cookie },
      });
      expect(hostsResponse.statusCode).toBe(200);
      const localHost = (hostsResponse.json() as Host[]).find((host) => host.kind === 'local');
      expect(localHost).toBeDefined();

      // Device 1 creates a project; device 2's live stream sees project.updated.
      const createProject = await app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        headers: device1Headers,
        payload: { name: 'Sync Project', connectionId: localHost!.id, rootPath: workDir },
      });
      expect(createProject.statusCode).toBe(201);
      const project = createProject.json() as Project;
      const createdProjectEvent = await live.waitFor(
        (event) =>
          event.type === 'project.updated' &&
          event.projectId === project.id &&
          (event.payload as { id?: string }).id === project.id,
      );
      expect(createdProjectEvent.payload).toMatchObject({ id: project.id, name: 'Sync Project' });

      // Device 1 creates a terminal; the event carries the safe Terminal DTO.
      const createTerminal = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${project.id}/terminals`,
        headers: { ...device1Headers, 'idempotency-key': 'sync-create-terminal' },
        payload: {
          name: 'Main shell',
          directory: { mode: 'root' },
          launch: { runtime: 'shell' },
        },
      });
      expect(createTerminal.statusCode).toBe(202);
      const terminal = (createTerminal.json() as Operation).result as Terminal;
      const createdTerminalEvent = await live.waitFor(
        (event) =>
          event.type === 'terminal.updated' &&
          event.projectId === project.id &&
          (event.payload as { id?: string }).id === terminal.id &&
          (event.payload as { name?: string }).name === 'Main shell',
      );
      expect(createdTerminalEvent.payload).toMatchObject({
        id: terminal.id,
        projectId: project.id,
        name: 'Main shell',
        runtime: 'shell',
      });
      expect(JSON.stringify(live.events)).not.toContain(workDir);
      expect(JSON.stringify(live.events)).not.toContain(otherWorkDir);

      // Device 1 renames and selects the terminal; device 2 sees the project DTO.
      const patchProject = await app.inject({
        method: 'PATCH',
        url: `/api/v1/projects/${project.id}`,
        headers: device1Headers,
        payload: { name: 'Synced Name', selectedTerminalId: terminal.id },
      });
      expect(patchProject.statusCode).toBe(200);
      const projectUpdatedEvent = await live.waitFor(
        (event) =>
          event.type === 'project.updated' &&
          event.projectId === project.id &&
          (event.payload as { name?: string }).name === 'Synced Name',
      );
      expect(projectUpdatedEvent.payload).toMatchObject({
        id: project.id,
        name: 'Synced Name',
        selectedTerminalId: terminal.id,
      });

      // Device 1 renames the terminal; device 2 sees terminal.updated.
      const renameTerminal = await app.inject({
        method: 'PATCH',
        url: `/api/v1/projects/${project.id}/terminals/${terminal.id}`,
        headers: device1Headers,
        payload: { name: 'Renamed remotely' },
      });
      expect(renameTerminal.statusCode).toBe(200);
      const renamedEvent = await live.waitFor(
        (event) =>
          event.type === 'terminal.updated' &&
          event.projectId === project.id &&
          (event.payload as { id?: string }).id === terminal.id &&
          (event.payload as { name?: string }).name === 'Renamed remotely',
      );
      expect(renamedEvent.payload).toMatchObject({
        id: terminal.id,
        projectId: project.id,
        name: 'Renamed remotely',
        runtime: 'shell',
      });

      // Stop publishes the stopped terminal state.
      const stop = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${project.id}/terminals/${terminal.id}/stop`,
        headers: { ...device1Headers, 'idempotency-key': 'sync-stop-terminal' },
        payload: { confirmed: true },
      });
      expect(stop.statusCode).toBe(202);
      const stoppedEvent = await live.waitFor(
        (event) =>
          event.type === 'terminal.updated' &&
          event.projectId === project.id &&
          (event.payload as { id?: string }).id === terminal.id &&
          (event.payload as { process?: string }).process === 'stopped',
      );
      expect(stoppedEvent.payload).toMatchObject({
        id: terminal.id,
        projectId: project.id,
        name: 'Renamed remotely',
        process: 'stopped',
      });

      // Restart publishes the running terminal state.
      const restart = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${project.id}/terminals/${terminal.id}/restart`,
        headers: { ...device1Headers, 'idempotency-key': 'sync-restart-terminal' },
        payload: { confirmed: true },
      });
      expect(restart.statusCode).toBe(202);
      tmuxServers.push({ dataDir, projectId: project.id });
      const restartedEvent = await live.waitFor(
        (event) =>
          event.type === 'terminal.updated' &&
          event.projectId === project.id &&
          (event.payload as { id?: string }).id === terminal.id &&
          (event.payload as { process?: string }).process === 'running',
      );
      expect(restartedEvent.payload).toMatchObject({
        id: terminal.id,
        projectId: project.id,
        process: 'running',
      });

      // A second project's events stay scoped to that project id.
      const createOther = await app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        headers: device1Headers,
        payload: { name: 'Other Project', connectionId: localHost!.id, rootPath: otherWorkDir },
      });
      expect(createOther.statusCode).toBe(201);
      const otherProject = createOther.json() as Project;
      const otherEvent = await live.waitFor(
        (event) =>
          event.type === 'project.updated' &&
          event.projectId === otherProject.id &&
          (event.payload as { id?: string }).id === otherProject.id,
      );
      expect((otherEvent.payload as { id?: string }).id).toBe(otherProject.id);
      expect(otherEvent.projectId).not.toBe(project.id);

      // Delete publishes terminal.updated (deleted) and project.updated when
      // the deleted terminal was the persisted project selection.
      const remove = await app.inject({
        method: 'DELETE',
        url: `/api/v1/projects/${project.id}/terminals/${terminal.id}?confirmedStop=true`,
        headers: { ...device1Headers, 'idempotency-key': 'sync-delete-terminal' },
      });
      expect(remove.statusCode).toBe(202);
      const deletedEvent = await live.waitFor(
        (event) =>
          event.type === 'terminal.updated' &&
          event.projectId === project.id &&
          (event.payload as { id?: string }).id === terminal.id &&
          (event.payload as { deleted?: boolean }).deleted === true,
      );
      expect(deletedEvent.payload).toMatchObject({
        id: terminal.id,
        projectId: project.id,
        deleted: true,
      });
      const selectionClearedEvent = await live.waitFor(
        (event) =>
          event.type === 'project.updated' &&
          event.projectId === project.id &&
          (event.payload as { selectedTerminalId?: string | null }).selectedTerminalId === null,
      );
      expect(selectionClearedEvent.payload).toMatchObject({
        id: project.id,
        selectedTerminalId: null,
      });

      // Server-ordered ids across the live stream, and no project mismatch
      // between terminal payloads and their SSE envelope scope.
      const ids = live.events.map((event) => Number(event.id));
      expect(ids.every((id) => Number.isSafeInteger(id) && id > 0)).toBe(true);
      expect(ids.every((id, index) => index === 0 || id > ids[index - 1]!)).toBe(true);
      for (const event of live.events) {
        if (event.type === 'terminal.updated') {
          expect((event.payload as { projectId?: string }).projectId).toBe(event.projectId);
        }
      }

      // Last-Event-ID replay from the start re-emits the same project/terminal
      // events with their original server-ordered ids.
      const replay = await openSse(address, device2.cookie, '0');
      try {
        const replayedProject = await replay.waitFor(
          (event) =>
            event.type === 'project.updated' &&
            event.projectId === project.id &&
            (event.payload as { name?: string }).name === 'Synced Name',
        );
        expect(replayedProject.id).toBe(projectUpdatedEvent.id);
        const replayedDelete = await replay.waitFor(
          (event) =>
            event.type === 'terminal.updated' &&
            event.projectId === project.id &&
            (event.payload as { id?: string }).id === terminal.id &&
            (event.payload as { deleted?: boolean }).deleted === true,
        );
        expect(replayedDelete.id).toBe(deletedEvent.id);
      } finally {
        await replay.close();
      }
    } finally {
      await live.close();
    }
  }, 30_000);
});
