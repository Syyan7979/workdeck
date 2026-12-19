import { randomUUID } from 'node:crypto';
import { and, desc, eq, isNotNull, isNull, lte } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import fp from 'fastify-plugin';
import {
  ActivityListSchema,
  IsoDateTime,
  MarkActivityReadAllSchema,
  RuntimeActivityEventSchema,
  WORKDECK_API_VERSION,
  type Activity,
  type RuntimeActivityEvent,
  type SseEvent,
} from '@workdeck/shared';
import { activity as activityTable, projects as projectsTable, terminals as terminalsTable } from '@workdeck/database';
import type { ServerDatabase } from '../db.js';
import { AppError } from '../errors.js';
import { requireAuth } from './auth.js';
import { startReplayHandoff } from './activity-sse-handoff.js';
import type { PushService } from './push.js';

export interface RuntimeActivityInstance {
  projectId: string;
  terminalId: string;
  runtime: 'claude' | 'opencode';
  generation: string;
}
export interface RuntimeActivityService {
  registerInstance(instance: RuntimeActivityInstance): void;
  ingest(input: { terminalId: string; generation: string; event: RuntimeActivityEvent }): Promise<boolean>;
  revokeInstance(input: { terminalId: string; generation: string }): void;
}

export interface PublishActivityInput {
  projectId: string;
  terminalId: string | null;
  kind: string;
  title: string;
  detail?: string;
  observedAt?: string;
  source: string;
  dedupeKey: string;
  stateSnapshot?: string | null;
}

/** Generic event/activity publisher exposed to other domain plugins (artifacts). */
export interface ActivityPublisherService {
  publishEvent(type: SseEvent['type'], projectId: string, payload: unknown): void;
  publishActivity(input: PublishActivityInput): Activity | null;
}

declare module 'fastify' {
  interface FastifyInstance {
    runtimeActivity: RuntimeActivityService;
    activityPublisher: ActivityPublisherService;
  }
}

interface Options extends ServerDatabase {
  /**
   * Whether the deployment trusts its reverse proxy (WORKDECK_TRUST_PROXY).
   * When true, Fastify derives request.protocol from X-Forwarded-Proto and
   * request.host from X-Forwarded-Host (only from trusted proxy addresses),
   * so the same-origin check below also accepts the public https origin
   * through the tailnet front. When false (default), forwarded headers stay
   * ignored and the check is exactly the direct-Host comparison.
   */
  trustProxy?: boolean | undefined;
}
const PREFIX = `/api/${WORKDECK_API_VERSION}`;
const HISTORY_LIMIT = 500;

function badRequest(message: string): never {
  throw new AppError('VALIDATION_ERROR', message);
}

/** Push delivery observes persisted activity only; failures never affect persistence/SSE. */
function triggerPush(app: { pushService?: PushService }, activity: Activity): void {
  try {
    app.pushService?.notifyActivity(activity);
  } catch {
    // Push is best-effort side effect; ingestion and SSE must still succeed.
  }
}

function activityDto(database: ServerDatabase, row: typeof activityTable.$inferSelect): Activity {
  const terminal = row.terminalId === null ? undefined : database.db
    .select({ name: terminalsTable.name, branch: terminalsTable.branch })
    .from(terminalsTable).where(and(eq(terminalsTable.id, row.terminalId), eq(terminalsTable.projectId, row.projectId))).get();
  return {
    id: row.id, projectId: row.projectId, terminalId: terminal === undefined ? null : row.terminalId,
    terminalName: terminal?.name ?? null, branch: terminal?.branch ?? null, kind: row.kind,
    title: row.title, ...(row.detail === null ? {} : { detail: row.detail }),
    observedAt: row.observedAt, readAt: row.readAt,
  };
}

const plugin: FastifyPluginAsync<Options> = async (app, database) => {
  let sequence = 0;
  const history: SseEvent[] = [];
  const listeners = new Set<(event: SseEvent) => void>();
  const instances = new Map<string, RuntimeActivityInstance>();
  const publish = (type: SseEvent['type'], projectId: string, payload: unknown): void => {
    const event: SseEvent = { id: String(++sequence), type, projectId, occurredAt: new Date().toISOString(), payload };
    history.push(event);
    if (history.length > HISTORY_LIMIT) history.shift();
    for (const listener of listeners) listener(event);
  };

  const runtimeActivity: RuntimeActivityService = {
    registerInstance(instance) {
      const terminal = database.db.select().from(terminalsTable).where(and(
        eq(terminalsTable.id, instance.terminalId), eq(terminalsTable.projectId, instance.projectId),
        eq(terminalsTable.runtime, instance.runtime),
      )).get();
      if (terminal === undefined) throw new Error('Runtime activity instance does not match a persisted runtime terminal.');
      instances.set(instance.terminalId, instance);
    },
    async ingest({ terminalId, generation, event: untrusted }) {
      const parsed = RuntimeActivityEventSchema.safeParse(untrusted);
      if (!parsed.success) return false;
      const event = parsed.data;
      const instance = instances.get(terminalId);
      if (!instance || instance.generation !== generation || event.parentSessionId != null) return false;
      const terminal = database.db.select().from(terminalsTable).where(and(
        eq(terminalsTable.id, terminalId), eq(terminalsTable.projectId, instance.projectId),
        eq(terminalsTable.runtime, instance.runtime),
      )).get();
      if (terminal === undefined) return false;
      const id = randomUUID();
      const row = {
        id, projectId: instance.projectId, terminalId, kind: event.eventType,
        title: event.title, detail: event.detail ?? null, observedAt: event.occurredAt,
        readAt: null, source: instance.runtime, dedupeKey: `${generation}:${event.eventId}`,
        stateSnapshot: null,
      };
      const result = database.db.insert(activityTable).values(row).onConflictDoNothing().run();
      if (result.changes === 0) return false;
      const saved = database.db.select().from(activityTable).where(eq(activityTable.id, id)).get();
      if (saved) {
        const dto = activityDto(database, saved);
        publish('activity.created', instance.projectId, dto);
        triggerPush(app, dto);
      }
      return true;
    },
    revokeInstance({ terminalId, generation }) {
      if (instances.get(terminalId)?.generation === generation) instances.delete(terminalId);
    },
  };
  app.decorate('runtimeActivity', runtimeActivity);

  const activityPublisher: ActivityPublisherService = {
    publishEvent(type, projectId, payload) {
      publish(type, projectId, payload);
    },
    publishActivity(input) {
      const id = randomUUID();
      const observedAt = input.observedAt ?? new Date().toISOString();
      const row = {
        id,
        projectId: input.projectId,
        terminalId: input.terminalId,
        kind: input.kind,
        title: input.title,
        detail: input.detail ?? null,
        observedAt,
        readAt: null,
        source: input.source,
        dedupeKey: input.dedupeKey,
        stateSnapshot: input.stateSnapshot ?? null,
      };
      const result = database.db.insert(activityTable).values(row).onConflictDoNothing().run();
      if (result.changes === 0) return null;
      const saved = database.db.select().from(activityTable).where(eq(activityTable.id, id)).get();
      if (saved === undefined) return null;
      const dto = activityDto(database, saved);
      publish('activity.created', input.projectId, dto);
      triggerPush(app, dto);
      return dto;
    },
  };
  app.decorate('activityPublisher', activityPublisher);

  app.get(`${PREFIX}/projects/:projectId/activity`, { preHandler: requireAuth }, async (request) => {
    const { projectId } = request.params as { projectId: string };
    const project = database.db.select({ id: projectsTable.id }).from(projectsTable).where(eq(projectsTable.id, projectId)).get();
    if (!project) throw new AppError('PROJECT_NOT_FOUND', 'Project not found.');
    const query = request.query as Record<string, unknown>;
    let unread: boolean | undefined;
    if (query['unread'] !== undefined) {
      if (query['unread'] !== 'true' && query['unread'] !== 'false') badRequest('unread must be true or false.');
      unread = query['unread'] === 'true';
    }
    const limitRaw = query['limit'] === undefined ? '50' : query['limit'];
    if (typeof limitRaw !== 'string' || !/^\d+$/.test(limitRaw)) badRequest('limit must be an integer.');
    const limit = Number(limitRaw);
    if (limit < 1 || limit > 100) badRequest('limit must be between 1 and 100.');
    let cursor: { observedAt: string; id: string } | undefined;
    if (query['cursor'] !== undefined) {
      if (typeof query['cursor'] !== 'string') badRequest('Invalid cursor.');
      try {
        const decoded = JSON.parse(Buffer.from(query['cursor'], 'base64url').toString()) as { observedAt?: unknown; id?: unknown };
        if (typeof decoded.observedAt !== 'string' || !IsoDateTime.safeParse(decoded.observedAt).success || typeof decoded.id !== 'string') badRequest('Invalid cursor.');
        cursor = { observedAt: decoded.observedAt, id: decoded.id };
      } catch { badRequest('Invalid cursor.'); }
    }
    const conditions = [eq(activityTable.projectId, projectId)];
    if (unread === true) conditions.push(isNull(activityTable.readAt));
    if (unread === false) conditions.push(isNotNull(activityTable.readAt));
    if (cursor) conditions.push(lte(activityTable.observedAt, cursor.observedAt));
    const rows = database.db.select().from(activityTable).where(and(...conditions))
      .orderBy(desc(activityTable.observedAt), desc(activityTable.id)).all()
      .filter((row) => !cursor || row.observedAt < cursor.observedAt || (row.observedAt === cursor.observedAt && row.id < cursor.id))
      .slice(0, limit + 1);
    const more = rows.length > limit;
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const unreadCount = database.sqlite.prepare('SELECT COUNT(*) AS count FROM activity WHERE project_id = ? AND read_at IS NULL').get(projectId) as { count: number };
    const response = {
      items: page.map((row) => activityDto(database, row)),
      nextCursor: more && last ? Buffer.from(JSON.stringify({ observedAt: last.observedAt, id: last.id })).toString('base64url') : null,
      unreadCount: unreadCount.count,
    };
    return ActivityListSchema.parse(response);
  });

  app.patch(`${PREFIX}/projects/:projectId/activity/:eventId`, { preHandler: requireAuth }, async (request) => {
    const { projectId, eventId } = request.params as { projectId: string; eventId: string };
    const row = database.db.select().from(activityTable).where(and(eq(activityTable.id, eventId), eq(activityTable.projectId, projectId))).get();
    if (!row) throw new AppError('ACTIVITY_NOT_FOUND', 'Activity not found.');
    if (typeof request.body !== 'object' || request.body === null || (request.body as { read?: unknown }).read !== true) badRequest('read must be true.');
    const readAt = row.readAt ?? new Date().toISOString();
    database.db.update(activityTable).set({ readAt }).where(and(eq(activityTable.id, eventId), eq(activityTable.projectId, projectId))).run();
    const saved = { ...row, readAt };
    const dto = activityDto(database, saved);
    publish('activity.read', projectId, dto);
    return dto;
  });

  app.post(`${PREFIX}/projects/:projectId/activity/read-all`, { preHandler: requireAuth }, async (request) => {
    const { projectId } = request.params as { projectId: string };
    if (!database.db.select({ id: projectsTable.id }).from(projectsTable).where(eq(projectsTable.id, projectId)).get()) throw new AppError('PROJECT_NOT_FOUND', 'Project not found.');
    const parsed = MarkActivityReadAllSchema.safeParse(request.body);
    if (!parsed.success) badRequest('through must be an ISO datetime.');
    const now = new Date().toISOString();
    database.db.update(activityTable).set({ readAt: now }).where(and(eq(activityTable.projectId, projectId), isNull(activityTable.readAt), lte(activityTable.observedAt, parsed.data.through))).run();
    const count = database.sqlite.prepare('SELECT COUNT(*) AS count FROM activity WHERE project_id = ? AND read_at IS NULL').get(projectId) as { count: number };
    publish('activity.read', projectId, { through: parsed.data.through, unreadCount: count.count });
    return { unreadCount: count.count };
  });

  app.get(`${PREFIX}/events`, { preHandler: requireAuth }, async (request, reply) => {
    const origin = request.headers.origin;
    if (origin !== undefined) {
      let originValue: string;
      try { originValue = new URL(origin).origin; } catch { throw new AppError('FORBIDDEN', 'Same-origin event stream required.'); }
      // Same-origin: the browser origin must match the host the request was
      // addressed to. Behind a trusted reverse proxy, Fastify resolves
      // request.protocol from X-Forwarded-Proto and request.host from
      // X-Forwarded-Host, so the public https origin through the tailnet
      // front is accepted too; without trust those forwarded headers are
      // ignored and only the direct Host header can match, exactly as with
      // direct serving.
      const allowedOrigins = new Set<string>();
      const hostHeader = request.headers.host;
      if (typeof hostHeader === 'string') allowedOrigins.add(`${request.protocol}://${hostHeader}`);
      if (database.trustProxy === true) allowedOrigins.add(`${request.protocol}://${request.host}`);
      if (!allowedOrigins.has(originValue)) throw new AppError('FORBIDDEN', 'Same-origin event stream required.');
    }
    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    // Establish the stream immediately so clients (EventSource/fetch) resolve
    // before the first event is published.
    reply.raw.flushHeaders();
    const write = (entry: SseEvent): void => {
      reply.raw.write(`id: ${entry.id}\nevent: ${entry.type}\ndata: ${JSON.stringify(entry)}\n\n`);
    };
    const rawLastId = request.headers['last-event-id'];
    const unsubscribe = startReplayHandoff({
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      snapshot: () => ({ events: history.slice(), latestId: sequence }),
      lastEventId: rawLastId === undefined ? undefined : typeof rawLastId === 'string' ? rawLastId : '',
      emit: write,
      resyncEvent: () => ({
        id: String(++sequence), type: 'resync_required', occurredAt: new Date().toISOString(), payload: {},
      }),
    });
    reply.raw.on('close', unsubscribe);
  });
};

export const activityPlugin = fp(plugin, { name: 'workdeck-activity' });
