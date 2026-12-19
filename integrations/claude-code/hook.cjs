#!/usr/bin/env node
'use strict';

/* global process, require */
/* eslint-disable @typescript-eslint/no-require-imports */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const spool = process.env.WORKDECK_EVENT_SPOOL;
if (!spool || !path.isAbsolute(spool)) process.exit(0);

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  input += chunk;
  if (input.length > 1024 * 1024) process.exit(0);
});
process.stdin.on('end', () => {
  let payload;
  try {
    payload = JSON.parse(input);
  } catch {
    return;
  }
  if (!payload || typeof payload !== 'object' || typeof payload.session_id !== 'string' ||
      !payload.session_id || typeof payload.hook_event_name !== 'string' ||
      payload.agent_id != null || payload.parent_session_id != null) return;

  const mapping = {
    Stop: ['turn_completed', 'Turn completed'],
    StopFailure: ['runtime_error', 'Runtime reported an error'],
  };
  let mapped = mapping[payload.hook_event_name];
  if (payload.hook_event_name === 'Notification') {
    if (payload.notification_type === 'permission_prompt') mapped = ['permission_requested', 'Permission requested'];
    else if (payload.notification_type === 'agent_needs_input') mapped = ['needs_input', 'Runtime needs input'];
  }
  if (!mapped) return;

  const event = {
    schemaVersion: 1,
    eventId: crypto.randomUUID(),
    eventType: mapped[0],
    occurredAt: new Date().toISOString(),
    runtimeSessionId: payload.session_id,
    sourceEvent: payload.hook_event_name,
    title: mapped[1],
  };
  if (typeof payload.message === 'string' && payload.message.length > 0) {
    event.detail = payload.message.slice(0, 2000);
  }
  try {
    fs.mkdirSync(spool, { recursive: true, mode: 0o700 });
    const file = path.join(spool, `${event.eventId}.json`);
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(event), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } catch {
    // Hook failures must not interfere with Claude Code.
  }
});
