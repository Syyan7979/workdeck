import { randomUUID } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

/* global process, AbortController */
const mapping = {
  'session.execution.started': ['turn_started', 'Turn started'],
  'session.execution.succeeded': ['turn_completed', 'Turn completed'],
  'session.execution.failed': ['runtime_error', 'Runtime reported an error'],
  'session.execution.interrupted': ['attention', 'Runtime interrupted'],
  'permission.asked': ['permission_requested', 'Permission requested'],
};

const eventTypes = Object.keys(mapping);

async function spoolEvent(ctx, spool, event) {
  if (!event || typeof event.type !== 'string' || !Object.hasOwn(mapping, event.type)) return;
  const mapped = mapping[event.type];
  const properties = event.properties;
  if (!properties || typeof properties !== 'object') return;
  const sessionId = properties.sessionID;
  if (typeof sessionId !== 'string' || sessionId.length === 0) return;

  // Events do not uniformly include ancestry. Query documented session
  // metadata and fail closed for child/unknown scope. In V2, root sessions
  // omit parentID; child sessions include their parent's ID.
  try {
    const response = await ctx.session.get({ sessionID: sessionId });
    const session = response?.data ?? response;
    if (!session || typeof session !== 'object' || session.id !== sessionId) return;
    if (session.parentID !== undefined && session.parentID !== null) return;
  } catch {
    return;
  }

  const result = {
    schemaVersion: 1,
    eventId: randomUUID(),
    eventType: mapped[0],
    occurredAt: new Date().toISOString(),
    runtimeSessionId: sessionId,
    sourceEvent: event.type,
    title: mapped[1],
  };
  try {
    await mkdir(spool, { recursive: true, mode: 0o700 });
    const target = path.join(spool, `${result.eventId}.json`);
    const temporary = `${target}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(result), { mode: 0o600, flag: 'wx' });
    await rename(temporary, target);
  } catch {
    // Adapter errors must not break the runtime.
  }
}

export default {
  id: 'workdeck-activity',
  setup(ctx) {
    const spool = process.env.WORKDECK_EVENT_SPOOL;
    if (!spool || !path.isAbsolute(spool)) return;

    const controller = new AbortController();
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: eventTypes,
          signal: controller.signal,
        })) {
          await spoolEvent(ctx, spool, event);
        }
      } catch {
        // Adapter errors must not break the runtime.
      }
    })();
    return () => controller.abort();
  },
};
