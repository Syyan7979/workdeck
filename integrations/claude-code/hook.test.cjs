'use strict';

/* global __dirname, process, require */
/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const hook = path.join(__dirname, 'hook.cjs');

function invoke(payload) {
  const root = '/tmp/opencode';
  fs.mkdirSync(root, { recursive: true });
  const spool = fs.mkdtempSync(path.join(root, 'workdeck-claude-hook-'));
  try {
    const result = spawnSync(process.execPath, [hook], {
      input: JSON.stringify(payload),
      env: { ...process.env, WORKDECK_EVENT_SPOOL: spool },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0);
    return fs.readdirSync(spool).filter((name) => name.endsWith('.json'))
      .map((name) => JSON.parse(fs.readFileSync(path.join(spool, name), 'utf8')));
  } finally {
    fs.rmSync(spool, { recursive: true, force: true });
  }
}

test('Claude foreground Stop is normalized as completion', () => {
  const events = invoke({ hook_event_name: 'Stop', session_id: 'session-1' });
  assert.equal(events.length, 1);
  assert.equal(events[0].eventType, 'turn_completed');
  assert.equal(events[0].runtimeSessionId, 'session-1');
});

test('Claude agent hooks and unknown notifications do not create events', () => {
  assert.deepEqual(invoke({ hook_event_name: 'Stop', session_id: 'session-1', agent_id: 'agent-1' }), []);
  assert.deepEqual(invoke({ hook_event_name: 'Notification', session_id: 'session-1', notification_type: 'other' }), []);
  assert.deepEqual(invoke({ hook_event_name: 'Stop', session_id: 17 }), []);
});

test('Claude StopFailure and supported notifications map to their conservative event types', () => {
  assert.equal(invoke({ hook_event_name: 'StopFailure', session_id: 'session-1' })[0].eventType, 'runtime_error');
  assert.equal(invoke({
    hook_event_name: 'Notification', session_id: 'session-1', notification_type: 'permission_prompt',
  })[0].eventType, 'permission_requested');
  assert.equal(invoke({
    hook_event_name: 'Notification', session_id: 'session-1', notification_type: 'agent_needs_input',
  })[0].eventType, 'needs_input');
});
