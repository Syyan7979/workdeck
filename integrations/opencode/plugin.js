import { randomUUID } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

/* global process */
const mapping = {
  'session.execution.started': ['turn_started', 'Turn started'],
  'session.execution.succeeded': ['turn_completed', 'Turn completed'],
  'session.execution.failed': ['runtime_error', 'Runtime reported an error'],
  'session.execution.interrupted': ['attention', 'Runtime interrupted'],
  'session.idle': ['attention', 'Runtime idle'],
  'permission.asked': ['permission_requested', 'Permission requested'],
};

export default async function WorkdeckActivityPlugin({ client }) {
  const spool = process.env.WORKDECK_EVENT_SPOOL;
  if (!spool || !path.isAbsolute(spool)) return {};
  return {
    event: async ({ event }) => {
      if (!event || typeof event.type !== 'string') return;
      const mapped = mapping[event.type];
      if (!mapped) return;
      const properties = event.properties;
      if (!properties || typeof properties !== 'object') return;
      const sessionId = properties.sessionID;
      if (typeof sessionId !== 'string' || sessionId.length === 0) return;
      // Events do not uniformly include ancestry. Query documented session
      // metadata and fail closed for child/unknown scope.
      try {
        const response = await client.session.get({ path: { id: sessionId } });
        const session = response?.data;
        if (!session || !Object.hasOwn(session, 'parentID') || session.parentID !== null) return;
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
    },
  };
}
