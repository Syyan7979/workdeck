/**
 * WSS control frames for the terminal byte stream (docs/API-CONTRACTS.md
 * "Terminal byte stream"). JSON control frames are distinct from raw binary
 * terminal bytes; unknown `type` values are rejected by the discriminated
 * unions on both directions.
 */
import { z } from 'zod';
import { TerminalSchema } from './api.js';

/** Bounded grid for resize frames (mirrors attach-ticket bounds). */
const Cols = z.number().int().min(1).max(500);
const Rows = z.number().int().min(1).max(500);

// Client -> server control frames -------------------------------------------

export const AttachFrameSchema = z.object({
  type: z.literal('attach'),
  /** Short-lived one-use ticket from POST .../attach-ticket. */
  ticket: z.string().min(1),
});
export type AttachFrame = z.infer<typeof AttachFrameSchema>;

export const ResizeFrameSchema = z.object({
  type: z.literal('resize'),
  cols: Cols,
  rows: Rows,
});
export type ResizeFrame = z.infer<typeof ResizeFrameSchema>;

export const DetachFrameSchema = z.object({ type: z.literal('detach') });
export type DetachFrame = z.infer<typeof DetachFrameSchema>;

export const PingFrameSchema = z.object({ type: z.literal('ping') });
export type PingFrame = z.infer<typeof PingFrameSchema>;

/** Every JSON control frame a client may send. */
export const WsClientFrameSchema = z.discriminatedUnion('type', [
  AttachFrameSchema,
  ResizeFrameSchema,
  DetachFrameSchema,
  PingFrameSchema,
]);
export type WsClientFrame = z.infer<typeof WsClientFrameSchema>;

// Server -> client control frames -------------------------------------------

export const ReadyFrameSchema = z.object({
  type: z.literal('ready'),
  terminalId: z.string().min(1),
  writer: z.boolean(),
  resync: z.literal('redraw'),
});
export type ReadyFrame = z.infer<typeof ReadyFrameSchema>;

export const StateFrameSchema = z.object({
  type: z.literal('state'),
  terminal: TerminalSchema,
});
export type StateFrame = z.infer<typeof StateFrameSchema>;

export const WriterRevokedFrameSchema = z.object({ type: z.literal('writer-revoked') });
export type WriterRevokedFrame = z.infer<typeof WriterRevokedFrameSchema>;

export const ErrorFrameSchema = z.object({
  type: z.literal('error'),
  code: z.string().min(1),
  message: z.string(),
});
export type ErrorFrame = z.infer<typeof ErrorFrameSchema>;

export const PongFrameSchema = z.object({ type: z.literal('pong') });
export type PongFrame = z.infer<typeof PongFrameSchema>;

/** Every JSON control frame the server may send. */
export const WsServerFrameSchema = z.discriminatedUnion('type', [
  ReadyFrameSchema,
  StateFrameSchema,
  WriterRevokedFrameSchema,
  ErrorFrameSchema,
  PongFrameSchema,
]);
export type WsServerFrame = z.infer<typeof WsServerFrameSchema>;
