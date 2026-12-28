import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createDatabase, hosts, projects, terminals } from '@workdeck/database';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { startReplayHandoff } from './activity-sse-handoff.js';
import type { RuntimeActivityEvent } from '@workdeck/shared';
import type { SseEvent } from '@workdeck/shared';

const root = '/tmp/opencode';
fs.mkdirSync(root, { recursive: true });
const dirs: string[] = [];
const apps: FastifyInstance[] = [];

describe('SSE replay handoff', () => {
  it('buffers a publication during replay and delivers it once in server order', () => {
    const first: SseEvent = { id: '1', type: 'activity.created', projectId: 'project', occurredAt: '2026-01-01T00:00:00.000Z', payload: { event: 'first' } };
    const second: SseEvent = { id: '2', type: 'activity.created', projectId: 'project', occurredAt: '2026-01-01T00:00:01.000Z', payload: { event: 'second' } };
    const history = [first];
    const listeners = new Set<(event: SseEvent) => void>();
    let latestId = 1;
    let publishedDuringReplay = false;
    const received: SseEvent[] = [];
    const unsubscribe = startReplayHandoff({
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      snapshot: () => ({ events: history.slice(), latestId }),
      lastEventId: '0',
      emit(event) {
        received.push(event);
        if (event.id === '1' && !publishedDuringReplay) {
          publishedDuringReplay = true;
          latestId = 2;
          history.push(second);
          for (const listener of listeners) listener(second);
        }
      },
      resyncEvent: () => ({ id: String(++latestId), type: 'resync_required', occurredAt: '2026-01-01T00:00:02.000Z', payload: {} }),
    });

    expect(received.map((event) => event.id)).toEqual(['1', '2']);
    expect(new Set(received.map((event) => event.id)).size).toBe(2);
    unsubscribe();
    expect(listeners.size).toBe(0);
  });
});

async function setup(): Promise<{ app: FastifyInstance; projectId: string; terminalId: string; cookie: string; csrf: string }> {
  const dir = fs.mkdtempSync(path.join(root, 'workdeck-activity-'));
  dirs.push(dir);
  const dbPath = path.join(dir, 'db.sqlite');
  const app = await createApp({ logger: false, dbPath, sessionSecret: 'activity-test-secret', initialPassword: 'password' });
  apps.push(app);
  const database = createDatabase(dbPath);
  const host = database.db.select().from(hosts).get()!;
  const projectId = randomUUID();
  const terminalId = randomUUID();
  const now = new Date().toISOString();
  database.db.insert(projects).values({
    id: projectId, hostId: host.id, name: 'activity test', rootPath: dir, canonicalRepoId: null,
    tmuxNamespace: `wd-${projectId}`, selectedTerminalId: null, lifecycle: 'active', createdAt: now,
    updatedAt: now, lastOpenedAt: null,
  }).run();
  database.db.insert(terminals).values({
    id: terminalId, projectId, name: 'claude', directoryMode: 'root', cwd: dir, worktreeId: null, branch: null,
    baseRef: null, runtime: 'claude', startupCommand: null, tmuxSessionName: `wd-t-${terminalId}`,
    fontPx: 14, desiredState: 'stopped', lifecycle: 'stopped', createdAt: now, updatedAt: now, exitedAt: null,
  }).run();
  database.sqlite.close();
  const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { password: 'password' } });
  const cookie = login.cookies.map((entry) => `${entry.name}=${entry.value}`).join('; ');
  const session = await app.inject({ method: 'GET', url: '/api/v1/auth/session', headers: { cookie } });
  const allCookies = [...login.cookies, ...session.cookies].map((entry) => `${entry.name}=${entry.value}`).join('; ');
  return { app, projectId, terminalId, cookie: allCookies, csrf: session.json<{ csrfToken: string }>().csrfToken };
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('activity API and normalized ingestion', () => {
  it('deduplicates by generation/event id, rejects stale and nested events, and paginates/read-clears through cutoff', async () => {
    const { app, projectId, terminalId, cookie, csrf } = await setup();
    const generation = 'generation-a';
    app.runtimeActivity.registerInstance({ projectId, terminalId, runtime: 'claude', generation });
    const event = (eventId: string, occurredAt: string, eventType: RuntimeActivityEvent['eventType'] = 'attention'): RuntimeActivityEvent => ({
      schemaVersion: 1, eventId, eventType, occurredAt, runtimeSessionId: 'session', sourceEvent: 'test', title: eventId,
    });
    expect(await app.runtimeActivity.ingest({ terminalId, generation, event: event('a', '2026-01-01T00:00:00.000Z') })).toBe(true);
    expect(await app.runtimeActivity.ingest({ terminalId, generation, event: event('a', '2026-01-01T00:00:00.000Z') })).toBe(false);
    expect(await app.runtimeActivity.ingest({
      terminalId, generation, event: { ...event('child', '2026-01-01T00:00:01.000Z'), parentSessionId: 'parent' },
    })).toBe(false);
    expect(await app.runtimeActivity.ingest({ terminalId, generation: 'stale', event: event('b', '2026-01-01T00:00:02.000Z') })).toBe(false);
    expect(await app.runtimeActivity.ingest({ terminalId, generation, event: event('c', '2026-01-01T00:00:03.000Z') })).toBe(true);

    const url = `/api/v1/projects/${projectId}/activity?limit=1`;
    const headers = { cookie };
    const first = await app.inject({ method: 'GET', url, headers });
    expect(first.statusCode).toBe(200);
    expect(first.json().items).toHaveLength(1);
    expect(first.json().unreadCount).toBe(2);
    const second = await app.inject({ method: 'GET', url: `${url}&cursor=${first.json().nextCursor}`, headers });
    expect(second.json().items[0].title).toBe('a');
    const readAll = await app.inject({
      method: 'POST', url: `/api/v1/projects/${projectId}/activity/read-all`,
      headers: { cookie, 'x-csrf-token': csrf }, payload: { through: '2026-01-01T00:00:01.000Z' },
    });
    expect(readAll.statusCode).toBe(200);
    const unread = await app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/activity?unread=true`, headers });
    expect(unread.json().items.map((item: { title: string }) => item.title)).toEqual(['c']);
    const readItems = await app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/activity?unread=false`, headers });
    expect(readItems.json().items.map((item: { title: string }) => item.title)).toEqual(['c', 'a']);
    const allItems = await app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/activity`, headers });
    expect(allItems.json().items.map((item: { title: string }) => item.title)).toEqual(['c', 'a']);
    const unreadItem = unread.json().items[0] as { id: string };
    const markRead = await app.inject({
      method: 'PATCH', url: `/api/v1/projects/${projectId}/activity/${unreadItem.id}`,
      headers: { cookie, 'x-csrf-token': csrf }, payload: { read: true },
    });
    expect(markRead.statusCode).toBe(200);
    expect(markRead.json().readAt).toBeTypeOf('string');
    const unreadAfterRead = await app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/activity?unread=true`, headers });
    expect(unreadAfterRead.json().unreadCount).toBe(0);
    const malformedRead = await app.inject({
      method: 'PATCH', url: `/api/v1/projects/${projectId}/activity/${unreadItem.id}`,
      headers: { cookie, 'x-csrf-token': csrf }, payload: { read: false },
    });
    expect(malformedRead.statusCode).toBe(400);
    const invalid = await app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/activity?unread=yes`, headers });
    expect(invalid.statusCode).toBe(400);
    const anonymous = await app.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/activity` });
    expect(anonymous.statusCode).toBe(401);
    const anonymousEvents = await app.inject({ method: 'GET', url: '/api/v1/events' });
    expect(anonymousEvents.statusCode).toBe(401);
  });

  it('replays scoped activity and requests resync for malformed Last-Event-ID', async () => {
    const { app, projectId, terminalId, cookie } = await setup();
    app.runtimeActivity.registerInstance({ projectId, terminalId, runtime: 'claude', generation: 'g' });
    await app.runtimeActivity.ingest({
      terminalId, generation: 'g', event: {
        schemaVersion: 1, eventId: 'replay', eventType: 'attention', occurredAt: new Date().toISOString(),
        runtimeSessionId: 's', sourceEvent: 'bell', title: 'Attention',
      },
    });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const replay = await fetch(`${address}/api/v1/events`, { headers: { cookie, 'last-event-id': '0' } });
    expect(replay.status).toBe(200);
    const reader = replay.body!.getReader();
    const replayText = new TextDecoder().decode((await reader.read()).value);
    expect(replayText).toContain('event: activity.created');
    expect(replayText).toContain(`"projectId":"${projectId}"`);
    await reader.cancel();

    const resync = await fetch(`${address}/api/v1/events`, { headers: { cookie, 'last-event-id': 'not-a-cursor' } });
    const resyncReader = resync.body!.getReader();
    const resyncText = new TextDecoder().decode((await resyncReader.read()).value);
    expect(resyncText).toContain('event: resync_required');
    await resyncReader.cancel();
  });
});
