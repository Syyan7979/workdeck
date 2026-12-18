/**
 * Domain string-union enums shared by client and server.
 *
 * Each enum exists as a readonly const array (runtime values, usable with
 * `z.enum`) plus the inferred TypeScript union type. Values come from
 * docs/API-CONTRACTS.md; they are observations, never commands.
 */

/** Where a project's target host lives. */
export const HOST_KINDS = ['local', 'ssh'] as const;
export type HostKind = (typeof HOST_KINDS)[number];

/** Live connectivity observation for a host. */
export const CONNECTION_STATES = ['connected', 'disconnected', 'unknown'] as const;
export type ConnectionState = (typeof CONNECTION_STATES)[number];

/** How a terminal's working directory was chosen. */
export const DIRECTORY_MODES = ['root', 'auto', 'custom'] as const;
export type DirectoryMode = (typeof DIRECTORY_MODES)[number];

/** What runs inside a terminal session. */
export const RUNTIMES = ['shell', 'claude', 'opencode', 'custom'] as const;
export type Runtime = (typeof RUNTIMES)[number];

/** Byte-stream transport health for a terminal attachment. */
export const TRANSPORT_STATES = ['connected', 'disconnected', 'unknown'] as const;
export type TransportState = (typeof TRANSPORT_STATES)[number];

/** Observed process lifecycle of a terminal. */
export const PROCESS_STATES = ['starting', 'running', 'stopped', 'error', 'unknown'] as const;
export type ProcessState = (typeof PROCESS_STATES)[number];

/** Normalized runtime activity signal (never fabricated progress). */
export const RUNTIME_ACTIVITIES = [
  'idle',
  'working',
  'turn_complete',
  'needs_input',
  'permission_required',
  'unknown',
] as const;
export type RuntimeActivity = (typeof RUNTIME_ACTIVITIES)[number];

/** Async operation progress states. */
export const OPERATION_STATES = ['pending', 'running', 'succeeded', 'failed'] as const;
export type OperationState = (typeof OPERATION_STATES)[number];

/** How an artifact entered the registry. */
export const ARTIFACT_SOURCES = ['registered', 'discovered'] as const;
export type ArtifactSource = (typeof ARTIFACT_SOURCES)[number];

/** Fresh target-side availability observation for an artifact. */
export const ARTIFACT_AVAILABILITIES = [
  'available',
  'missing',
  'changed',
  'unreachable',
  'denied',
] as const;
export type ArtifactAvailability = (typeof ARTIFACT_AVAILABILITIES)[number];

/** WSS attach authorization mode. */
export const ATTACH_MODES = ['write', 'observe'] as const;
export type AttachMode = (typeof ATTACH_MODES)[number];
