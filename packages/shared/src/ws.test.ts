import { describe, expect, it } from 'vitest';
import { WsClientFrameSchema, WsServerFrameSchema } from './ws.js';
import type { Terminal } from './api.js';

/** Valid terminal fixture shared by the state-frame checks (test data only). */
const terminal: Terminal = {
  id: 'terminal-1',
  projectId: 'project-1',
  name: 'Props',
  directoryMode: 'auto',
  cwd: '/srv/app-worktrees/props',
  branch: 'workdeck/props',
  baseRef: 'refs/heads/main',
  runtime: 'opencode',
  fontPx: 14,
  transport: 'connected',
  process: 'running',
  activity: 'working',
  unreadCount: 0,
  createdAt: '2026-12-19T07:00:00Z',
  updatedAt: '2026-12-19T07:01:00Z',
};

describe('client -> server control frames', () => {
  it('accepts attach with a ticket', () => {
    const frame = { type: 'attach' as const, ticket: 'ticket-abc' };
    expect(WsClientFrameSchema.parse(frame)).toEqual(frame);
  });

  it('rejects attach without a ticket', () => {
    expect(WsClientFrameSchema.safeParse({ type: 'attach' }).success).toBe(false);
    expect(WsClientFrameSchema.safeParse({ type: 'attach', ticket: '' }).success).toBe(false);
  });

  it('accepts resize within the 1..500 bounds', () => {
    expect(WsClientFrameSchema.parse({ type: 'resize', cols: 120, rows: 32 })).toEqual({
      type: 'resize',
      cols: 120,
      rows: 32,
    });
    expect(WsClientFrameSchema.safeParse({ type: 'resize', cols: 1, rows: 1 }).success).toBe(true);
    expect(WsClientFrameSchema.safeParse({ type: 'resize', cols: 500, rows: 500 }).success).toBe(true);
  });

  it('rejects resize outside the bounds or non-integer', () => {
    for (const bad of [
      { cols: 0, rows: 32 },
      { cols: 120, rows: 0 },
      { cols: 501, rows: 32 },
      { cols: 120, rows: 501 },
      { cols: 120.5, rows: 32 },
    ]) {
      expect(WsClientFrameSchema.safeParse({ type: 'resize', ...bad }).success).toBe(false);
    }
  });

  it('accepts detach and ping', () => {
    expect(WsClientFrameSchema.parse({ type: 'detach' })).toEqual({ type: 'detach' });
    expect(WsClientFrameSchema.parse({ type: 'ping' })).toEqual({ type: 'ping' });
  });

  it('rejects unknown frame types', () => {
    expect(WsClientFrameSchema.safeParse({ type: 'kill' }).success).toBe(false);
    expect(WsClientFrameSchema.safeParse({ type: 'ready' }).success).toBe(false);
    expect(WsClientFrameSchema.safeParse({}).success).toBe(false);
    expect(WsClientFrameSchema.safeParse('detach').success).toBe(false);
  });
});

describe('server -> client control frames', () => {
  it('accepts ready with writer flag and redraw resync', () => {
    const frame = { type: 'ready' as const, terminalId: 'terminal-1', writer: true, resync: 'redraw' as const };
    expect(WsServerFrameSchema.parse(frame)).toEqual(frame);
  });

  it('rejects ready with a non-redraw resync or missing terminalId', () => {
    expect(
      WsServerFrameSchema.safeParse({ type: 'ready', terminalId: 'terminal-1', writer: true, resync: 'partial' })
        .success,
    ).toBe(false);
    expect(WsServerFrameSchema.safeParse({ type: 'ready', writer: false, resync: 'redraw' }).success).toBe(false);
  });

  it('accepts state frames carrying a full terminal', () => {
    const frame = { type: 'state' as const, terminal };
    expect(WsServerFrameSchema.parse(frame)).toEqual(frame);
  });

  it('rejects state frames with an invalid terminal', () => {
    expect(WsServerFrameSchema.safeParse({ type: 'state', terminal: { ...terminal, fontPx: 11 } }).success).toBe(
      false,
    );
    expect(WsServerFrameSchema.safeParse({ type: 'state', terminal: { id: 'terminal-1' } }).success).toBe(false);
  });

  it('accepts writer-revoked, error and pong', () => {
    expect(WsServerFrameSchema.parse({ type: 'writer-revoked' })).toEqual({ type: 'writer-revoked' });
    expect(WsServerFrameSchema.parse({ type: 'error', code: 'WRITER_CONFLICT', message: 'taken over' })).toEqual({
      type: 'error',
      code: 'WRITER_CONFLICT',
      message: 'taken over',
    });
    expect(WsServerFrameSchema.parse({ type: 'pong' })).toEqual({ type: 'pong' });
  });

  it('rejects error frames without code or message', () => {
    expect(WsServerFrameSchema.safeParse({ type: 'error', message: 'x' }).success).toBe(false);
    expect(WsServerFrameSchema.safeParse({ type: 'error', code: 'INTERNAL_ERROR' }).success).toBe(false);
  });

  it('rejects unknown server frame types', () => {
    expect(WsServerFrameSchema.safeParse({ type: 'attach' }).success).toBe(false);
    expect(WsServerFrameSchema.safeParse({ type: 'restarted' }).success).toBe(false);
    expect(WsServerFrameSchema.safeParse(null).success).toBe(false);
  });
});
