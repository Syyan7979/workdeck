import { describe, expect, it } from 'vitest';
import { SSE_EVENT_TYPES, SseEventSchema } from './sse.js';

describe('SSE event envelope', () => {
  it('accepts a terminal.updated event with projectId and payload', () => {
    const event = {
      id: 'evt-42',
      type: 'terminal.updated',
      projectId: 'project-1',
      occurredAt: '2026-12-19T07:10:00Z',
      payload: { terminalId: 'terminal-1', process: 'running' },
    };
    expect(SseEventSchema.parse(event)).toEqual(event);
  });

  it('accepts every declared event type', () => {
    for (const type of SSE_EVENT_TYPES) {
      const result = SseEventSchema.safeParse({
        id: `evt-${type}`,
        type,
        projectId: 'project-1',
        occurredAt: '2026-12-19T07:10:00Z',
        payload: {},
      });
      expect(result.success, `type ${type} should parse`).toBe(true);
    }
  });

  it('accepts project-scoped events without projectId and null payloads', () => {
    const event = {
      id: 'evt-43',
      type: 'activity.created',
      occurredAt: '2026-12-19T07:11:00Z',
      payload: null,
    };
    expect(SseEventSchema.parse(event)).toEqual(event);
  });

  it('rejects unknown event types', () => {
    expect(
      SseEventSchema.safeParse({ id: 'evt-1', type: 'terminal.bytes', occurredAt: '2026-12-19T07:10:00Z', payload: {} })
        .success,
    ).toBe(false);
    expect(
      SseEventSchema.safeParse({ id: 'evt-1', type: 'project.deleted', occurredAt: '2026-12-19T07:10:00Z', payload: {} })
        .success,
    ).toBe(false);
  });

  it('rejects an empty id and a malformed occurredAt', () => {
    expect(
      SseEventSchema.safeParse({ id: '', type: 'host.updated', occurredAt: '2026-12-19T07:10:00Z', payload: {} })
        .success,
    ).toBe(false);
    expect(
      SseEventSchema.safeParse({ id: 'evt-1', type: 'host.updated', occurredAt: '07:10', payload: {} }).success,
    ).toBe(false);
  });
});
