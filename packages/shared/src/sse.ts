/**
 * SSE event envelope for GET /events (docs/API-CONTRACTS.md
 * "Activity and preferences"). Events carry metadata only — no terminal byte
 * data. The event id is a server-ordered opaque cursor, never a timestamp.
 */
import { z } from 'zod';
import { IsoDateTime } from './api.js';

/** Every SSE event type the server streams (v1 + v1.1 artifacts). */
export const SSE_EVENT_TYPES = [
  'project.updated',
  'terminal.updated',
  'activity.created',
  'activity.read',
  'operation.updated',
  'host.updated',
  'artifact.created',
  'artifact.updated',
  'artifact.availability',
  'artifact.counts',
  'resync_required',
] as const;
export type SseEventType = (typeof SSE_EVENT_TYPES)[number];

export const SseEventTypeSchema = z.enum(SSE_EVENT_TYPES);

/**
 * Envelope shared by all SSE events. `projectId` is present when relevant;
 * `payload` shape varies by `type` and is intentionally open.
 */
export const SseEventSchema = z.object({
  /** Server-ordered opaque cursor (Last-Event-ID replay bound). */
  id: z.string().min(1),
  type: SseEventTypeSchema,
  projectId: z.string().min(1).optional(),
  occurredAt: IsoDateTime,
  payload: z.unknown(),
});
export type SseEvent = z.infer<typeof SseEventSchema>;

/**
 * Safe artifact SSE payload for artifact.created / artifact.updated /
 * artifact.availability / artifact.counts (project scope travels in the
 * SSE envelope). No host paths, secrets or file bytes are included.
 */
export const ArtifactSsePayloadSchema = z.object({
  artifactIds: z.array(z.string().min(1)).optional(),
  count: z.number().int().nonnegative().optional(),
  terminalId: z.string().min(1).nullable().optional(),
});
export type ArtifactSsePayload = z.infer<typeof ArtifactSsePayloadSchema>;
