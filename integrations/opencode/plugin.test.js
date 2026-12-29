import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import WorkdeckActivityPlugin from './plugin.js';

/* global process */
test('OpenCode V2 definition maps verified foreground events and suppresses child/unknown sessions', async () => {
  const spool = await mkdtemp('/tmp/opencode/workdeck-opencode-fixture-');
  const previous = process.env.WORKDECK_EVENT_SPOOL;
  process.env.WORKDECK_EVENT_SPOOL = spool;
  try {
    const fixtures = [
      { type: 'session.execution.started', properties: { sessionID: 'foreground' } },
      { type: 'session.execution.succeeded', properties: { sessionID: 'foreground' } },
      { type: 'session.execution.failed', properties: { sessionID: 'foreground' } },
      { type: 'session.execution.interrupted', properties: { sessionID: 'foreground' } },
      { type: 'permission.asked', properties: { sessionID: 'foreground' } },
      { type: 'session.execution.succeeded', properties: { sessionID: 'subagent' } },
      { type: 'session.execution.succeeded', properties: { sessionID: 'unknown-scope' } },
      { type: 'session.execution.failed', properties: { sessionID: 17 } },
      { type: 'session.idle', properties: { sessionID: 'foreground' } },
    ];
    let subscribedTypes;
    let subscriptionSignal;
    let finishStream;
    const streamFinished = new Promise((resolve) => {
      finishStream = resolve;
    });
    const cleanup = WorkdeckActivityPlugin.setup({
      event: {
        subscribe: ({ types, signal }) => {
          subscribedTypes = types;
          subscriptionSignal = signal;
          return (async function* () {
            try {
              yield* fixtures;
            } finally {
              finishStream();
            }
          })();
        },
      },
      session: {
        get: async ({ sessionID }) => {
          if (sessionID === 'unknown-scope') throw new Error('session not found');
          if (sessionID === 'subagent') {
            return { data: { id: sessionID, parentID: 'parent' } };
          }
          return { data: { id: sessionID } };
        },
      },
    });
    await streamFinished;

    const names = await readdir(spool);
    assert.equal(WorkdeckActivityPlugin.id, 'workdeck-activity');
    assert.equal(typeof WorkdeckActivityPlugin.setup, 'function');
    assert.deepEqual(subscribedTypes, [
      'session.execution.started',
      'session.execution.succeeded',
      'session.execution.failed',
      'session.execution.interrupted',
      'permission.asked',
    ]);
    assert.equal(names.length, 5);
    const storedEvents = await Promise.all(names.map(async (name) =>
      JSON.parse(await readFile(path.join(spool, name), 'utf8'))));
    assert.deepEqual(storedEvents.map((event) => event.eventType).sort(), [
      'attention', 'permission_requested', 'runtime_error', 'turn_completed', 'turn_started',
    ]);
    assert.ok(storedEvents.every((event) => event.runtimeSessionId === 'foreground'));
    cleanup();
    assert.equal(subscriptionSignal.aborted, true);
  } finally {
    if (previous === undefined) delete process.env.WORKDECK_EVENT_SPOOL;
    else process.env.WORKDECK_EVENT_SPOOL = previous;
    await rm(spool, { recursive: true, force: true });
  }
});

test('OpenCode skips activity subscription without an absolute spool path', () => {
  const previous = process.env.WORKDECK_EVENT_SPOOL;
  process.env.WORKDECK_EVENT_SPOOL = 'relative-spool';
  try {
    let subscribed = false;
    const result = WorkdeckActivityPlugin.setup({
      event: {
        subscribe: () => {
          subscribed = true;
          return [];
        },
      },
    });
    assert.equal(result, undefined);
    assert.equal(subscribed, false);
  } finally {
    if (previous === undefined) delete process.env.WORKDECK_EVENT_SPOOL;
    else process.env.WORKDECK_EVENT_SPOOL = previous;
  }
});
