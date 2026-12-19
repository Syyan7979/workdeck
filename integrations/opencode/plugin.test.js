import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import WorkdeckActivityPlugin from './plugin.js';

/* global process */
test('OpenCode maps verified foreground fixtures and suppresses child/unknown sessions', async () => {
  const spool = await mkdtemp('/tmp/opencode/workdeck-opencode-fixture-');
  const previous = process.env.WORKDECK_EVENT_SPOOL;
  process.env.WORKDECK_EVENT_SPOOL = spool;
  try {
    let parentID = null;
    const plugin = await WorkdeckActivityPlugin({
      client: { session: { get: async () => ({ data: { parentID } }) } },
    });
    const emit = async (type, properties) => plugin.event({ event: { type, properties } });

    await emit('session.execution.started', { sessionID: 'foreground' });
    await emit('session.execution.succeeded', { sessionID: 'foreground' });
    await emit('session.execution.failed', { sessionID: 'foreground' });
    await emit('permission.asked', { sessionID: 'foreground' });
    parentID = 'parent';
    await emit('session.execution.succeeded', { sessionID: 'subagent' });
    parentID = undefined;
    await emit('session.execution.succeeded', { sessionID: 'unknown-scope' });
    await emit('session.execution.failed', { sessionID: 17 });
    await emit('session.needs_input', { sessionID: 'foreground' });

    const names = await readdir(spool);
    assert.equal(names.length, 4);
    const events = await Promise.all(names.map(async (name) =>
      JSON.parse(await readFile(path.join(spool, name), 'utf8'))));
    assert.deepEqual(events.map((event) => event.eventType).sort(), [
      'permission_requested', 'runtime_error', 'turn_completed', 'turn_started',
    ]);
    assert.ok(events.every((event) => event.runtimeSessionId === 'foreground'));
  } finally {
    if (previous === undefined) delete process.env.WORKDECK_EVENT_SPOOL;
    else process.env.WORKDECK_EVENT_SPOOL = previous;
    await rm(spool, { recursive: true, force: true });
  }
});
