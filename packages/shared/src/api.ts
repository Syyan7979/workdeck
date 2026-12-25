/**
 * Zod schemas and inferred types for the Workdeck REST contract
 * (docs/API-CONTRACTS.md). JSON keys are camelCase, times are UTC ISO 8601,
 * IDs are opaque strings. Validation only — no behavior, no mock data.
 */
import { z } from 'zod';
import { FONT_SIZES } from './constants.js';
import {
  ARTIFACT_AVAILABILITIES,
  ARTIFACT_SOURCES,
  ATTACH_MODES,
  CONNECTION_STATES,
  DIRECTORY_MODES,
  HOST_KINDS,
  OPERATION_STATES,
  PROCESS_STATES,
  RUNTIME_ACTIVITIES,
  RUNTIMES,
  TRANSPORT_STATES,
} from './domain.js';

/** Opaque server-assigned identifier (UUID-shaped, never interpreted client-side). */
const Id = z.string().min(1);

/** UTC ISO 8601 timestamp (`YYYY-MM-DDTHH:mm:ss.sssZ`). */
export const IsoDateTime = z.iso.datetime();

/** A count reported by the server (never negative). */
const Count = z.number().int().nonnegative();

/** One of the baseline font sizes (10/12/14/16/18/20/22). */
export const FontPx = z.union(
  FONT_SIZES.map((px) => z.literal(px)) as unknown as [
    z.ZodLiteral<10>,
    z.ZodLiteral<12>,
    z.ZodLiteral<14>,
    z.ZodLiteral<16>,
    z.ZodLiteral<18>,
    z.ZodLiteral<20>,
    z.ZodLiteral<22>,
  ],
);
export type FontPxValue = z.infer<typeof FontPx>;

// ---------------------------------------------------------------------------
// Resource shapes
// ---------------------------------------------------------------------------

/** Supported SSH authentication sources (a source, never a stored secret). */
export const HOST_AUTH_KINDS = ['config', 'key', 'agent', 'password'] as const;
export type HostAuthKind = (typeof HOST_AUTH_KINDS)[number];

/** Safe ssh target identity patterns shared by drafts, reconnect and edits. */
export const SSH_HOSTNAME_PATTERN = /^[A-Za-z0-9._:-]+$/;
export const SSH_USERNAME_PATTERN = /^[A-Za-z0-9._-]+$/;

export const HostSchema = z.object({
  id: Id,
  kind: z.enum(HOST_KINDS),
  label: z.string().min(1),
  hostname: z.string().min(1).optional(),
  port: z.number().int().positive().optional(),
  username: z.string().min(1).optional(),
  authKind: z.enum(HOST_AUTH_KINDS).optional(),
  connection: z.enum(CONNECTION_STATES),
  workdeckAccessEnabled: z.boolean(),
});
export type Host = z.infer<typeof HostSchema>;

export const GitInfoSchema = z.object({
  available: z.boolean(),
  isRepo: z.boolean(),
  currentBranch: z.string().min(1).nullable(),
  head: z.string().min(1).nullable(),
  worktreeEnabled: z.boolean(),
  reason: z.string().optional(),
});
export type GitInfo = z.infer<typeof GitInfoSchema>;

export const ProjectSchema = z.object({
  id: Id,
  name: z.string().min(1),
  host: HostSchema,
  rootPath: z.string().min(1),
  git: GitInfoSchema,
  selectedTerminalId: Id.nullable(),
  terminalCount: Count,
  unreadCount: Count,
  workingCount: Count,
  attentionCount: Count,
  lastOpenedAt: IsoDateTime.nullable(),
});
export type Project = z.infer<typeof ProjectSchema>;

export const TerminalSchema = z.object({
  id: Id,
  projectId: Id,
  name: z.string().min(1),
  directoryMode: z.enum(DIRECTORY_MODES),
  cwd: z.string().min(1),
  branch: z.string().min(1).nullable(),
  baseRef: z.string().min(1).nullable(),
  runtime: z.enum(RUNTIMES),
  startupCommand: z.string().nullable().optional(),
  fontPx: FontPx,
  transport: z.enum(TRANSPORT_STATES),
  process: z.enum(PROCESS_STATES),
  activity: z.enum(RUNTIME_ACTIVITIES),
  unreadCount: Count,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type Terminal = z.infer<typeof TerminalSchema>;

export const ActivitySchema = z.object({
  id: Id,
  projectId: Id,
  terminalId: Id.nullable(),
  terminalName: z.string().min(1).nullable(),
  branch: z.string().min(1).nullable(),
  kind: z.string().min(1),
  title: z.string().min(1),
  detail: z.string().optional(),
  observedAt: IsoDateTime,
  readAt: IsoDateTime.nullable(),
});
export type Activity = z.infer<typeof ActivitySchema>;

export const RUNTIME_ACTIVITY_EVENT_TYPES = [
  'turn_started',
  'turn_completed',
  'needs_input',
  'permission_requested',
  'runtime_error',
  'attention',
] as const;
export const RuntimeActivityEventSchema = z.object({
  schemaVersion: z.literal(1),
  eventId: z.string().min(1).max(256),
  eventType: z.enum(RUNTIME_ACTIVITY_EVENT_TYPES),
  occurredAt: IsoDateTime,
  runtimeSessionId: z.string().min(1).max(256),
  parentSessionId: z.string().min(1).max(256).nullable().optional(),
  sourceEvent: z.string().min(1).max(256),
  title: z.string().min(1).max(256),
  detail: z.string().max(4000).optional(),
});
export type RuntimeActivityEvent = z.infer<typeof RuntimeActivityEventSchema>;

export const ActivityListSchema = z.object({
  items: z.array(ActivitySchema),
  nextCursor: z.string().nullable(),
  unreadCount: Count,
});
export const MarkActivityReadAllSchema = z.object({ through: IsoDateTime });

export const ArtifactSchema = z.object({
  id: Id,
  projectId: Id,
  terminalId: Id.nullable(),
  terminalName: z.string().min(1).nullable(),
  name: z.string().min(1),
  path: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  mime: z.string().min(1).optional(),
  source: z.enum(ARTIFACT_SOURCES),
  registeredAt: IsoDateTime,
  modifiedAt: IsoDateTime.optional(),
  sha256: z.string().min(1).optional(),
  availability: z.enum(ARTIFACT_AVAILABILITIES),
});
export type Artifact = z.infer<typeof ArtifactSchema>;

export const ArtifactRootSchema = z.object({
  id: Id,
  projectId: Id,
  terminalId: Id.nullable(),
  path: z.string().min(1),
  discoveryEnabled: z.boolean(),
});
export type ArtifactRoot = z.infer<typeof ArtifactRootSchema>;

export const ErrorObjectSchema = z.object({
  code: z.string().min(1),
  message: z.string(),
  field: z.string().optional(),
  retryable: z.boolean(),
  requestId: z.string().min(1),
  details: z.unknown().optional(),
});
export type ErrorObject = z.infer<typeof ErrorObjectSchema>;

export const ErrorBodySchema = z.object({
  error: ErrorObjectSchema,
});
export type ErrorBody = z.infer<typeof ErrorBodySchema>;

export const OperationSchema = z.object({
  id: Id,
  state: z.enum(OPERATION_STATES),
  result: z.unknown().optional(),
  error: ErrorObjectSchema.optional(),
});
export type Operation = z.infer<typeof OperationSchema>;

// ---------------------------------------------------------------------------
// Request bodies
// ---------------------------------------------------------------------------

/** POST /projects */
export const CreateProjectBodySchema = z.object({
  name: z.string().min(1),
  connectionId: Id,
  rootPath: z.string().min(1),
});
export type CreateProjectBody = z.infer<typeof CreateProjectBodySchema>;

/**
 * PATCH /hosts/:id — edit the persisted SSH target in place. Strict: unknown
 * keys are rejected and at least one editable field is required. Secrets are
 * never accepted (authKind is only the selected credential source).
 */
export const HostPatchBodySchema = z
  .object({
    hostname: z.string().min(1).regex(SSH_HOSTNAME_PATTERN).optional(),
    port: z.number().int().min(1).max(65535).optional(),
    username: z.string().min(1).regex(SSH_USERNAME_PATTERN).optional(),
    authKind: z.enum(HOST_AUTH_KINDS).optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one host field is required.',
  });
export type HostPatchBody = z.infer<typeof HostPatchBodySchema>;

/** Directory selection half of POST /projects/:id/terminals. */
export const CreateTerminalDirectorySchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('root') }),
  z.object({
    mode: z.literal('auto'),
    branch: z.string().min(1),
    baseRef: z.string().min(1).optional(),
    planId: Id,
  }),
  z.object({ mode: z.literal('custom'), path: z.string().min(1) }),
]);
export type CreateTerminalDirectory = z.infer<typeof CreateTerminalDirectorySchema>;

/** Launch half of POST /projects/:id/terminals. */
export const CreateTerminalLaunchSchema = z.discriminatedUnion('runtime', [
  z.object({ runtime: z.literal('shell') }),
  z.object({ runtime: z.literal('claude') }),
  z.object({ runtime: z.literal('opencode') }),
  z.object({ runtime: z.literal('custom'), command: z.string().min(1) }),
]);
export type CreateTerminalLaunch = z.infer<typeof CreateTerminalLaunchSchema>;

/** POST /projects/:id/terminals */
export const CreateTerminalBodySchema = z.object({
  name: z.string().min(1),
  directory: CreateTerminalDirectorySchema,
  launch: CreateTerminalLaunchSchema,
});
export type CreateTerminalBody = z.infer<typeof CreateTerminalBodySchema>;

/** PATCH /projects/:id */
export const PatchProjectBodySchema = z.object({
  name: z.string().min(1).optional(),
  selectedTerminalId: Id.nullable().optional(),
});
export type PatchProjectBody = z.infer<typeof PatchProjectBodySchema>;

/** PATCH /projects/:id/terminals/:tid */
export const PatchTerminalBodySchema = z.object({
  name: z.string().min(1).optional(),
  fontPx: FontPx.optional(),
});
export type PatchTerminalBody = z.infer<typeof PatchTerminalBodySchema>;

/** POST /projects/:id/worktree-plan */
export const WorktreePlanBodySchema = z.object({
  name: z.string().min(1),
  branch: z.string().min(1),
  baseRef: z.string().min(1).optional(),
});
export type WorktreePlanBody = z.infer<typeof WorktreePlanBodySchema>;

/**
 * POST /projects/:id/terminals/:tid/attach-ticket.
 * Sane bounded grid per the contract: 1–500 columns/rows.
 */
export const AttachTicketBodySchema = z.object({
  cols: z.number().int().min(1).max(500),
  rows: z.number().int().min(1).max(500),
  mode: z.enum(ATTACH_MODES),
  takeover: z.boolean().optional(),
});
export type AttachTicketBody = z.infer<typeof AttachTicketBodySchema>;

/** POST .../stop, .../restart and DELETE bodies requiring explicit confirmation. */
export const ConfirmedBodySchema = z.object({ confirmed: z.literal(true) });
export type ConfirmedBody = z.infer<typeof ConfirmedBodySchema>;

/** PATCH /preferences (optimistic `version` required). */
export const PreferencesPatchSchema = z.object({
  sounds: z.boolean().optional(),
  pushEnabled: z.boolean().optional(),
  version: z.number().int().nonnegative(),
});
export type PreferencesPatch = z.infer<typeof PreferencesPatchSchema>;

/** POST /push/subscriptions — browser PushSubscriptionJSON-compatible body. */
export const PushSubscriptionBodySchema = z.object({
  endpoint: z.url(),
  expirationTime: z.number().nullable().optional(),
  keys: z.record(z.string(), z.string()),
});
export type PushSubscriptionBody = z.infer<typeof PushSubscriptionBodySchema>;

/** A stored active push subscription (never includes endpoint keys). */
export const PushSubscriptionRecordSchema = z.object({
  id: Id,
  endpoint: z.url(),
  createdAt: IsoDateTime,
});
export type PushSubscriptionRecord = z.infer<typeof PushSubscriptionRecordSchema>;

/** GET /push/subscriptions and POST /push/subscriptions responses. */
export const PushSubscriptionListSchema = z.object({
  items: z.array(PushSubscriptionRecordSchema),
});
export type PushSubscriptionList = z.infer<typeof PushSubscriptionListSchema>;

export const PushSubscriptionResponseSchema = PushSubscriptionRecordSchema;
export type PushSubscriptionResponse = z.infer<typeof PushSubscriptionResponseSchema>;

/** GET /push/public-key response — configured VAPID public key. */
export const PushPublicKeySchema = z.object({
  publicKey: z.string().min(1),
});
export type PushPublicKey = z.infer<typeof PushPublicKeySchema>;

/** POST /projects/:id/artifact-roots */
export const ArtifactRootCreateBodySchema = z.object({
  terminalId: Id.nullable().optional(),
  path: z.string().min(1),
  discoveryEnabled: z.boolean(),
});
export type ArtifactRootCreateBody = z.infer<typeof ArtifactRootCreateBodySchema>;

/** PATCH /projects/:id/artifact-roots/:rootId */
export const ArtifactRootPatchBodySchema = z.object({
  discoveryEnabled: z.boolean().optional(),
  path: z.string().min(1).optional(),
});
export type ArtifactRootPatchBody = z.infer<typeof ArtifactRootPatchBodySchema>;

/**
 * POST /projects/:id/artifacts/download-zip.
 * Batch bounds: at least one artifact, at most 100.
 */
export const DownloadZipBodySchema = z.object({
  artifactIds: z.array(Id).min(1).max(100),
});
export type DownloadZipBody = z.infer<typeof DownloadZipBodySchema>;

/** GET /projects/:id/artifacts response. */
export const ArtifactListSchema = z.object({
  items: z.array(ArtifactSchema),
  nextCursor: z.string().nullable(),
  totalCount: Count,
  countsByTerminal: z.record(z.string(), Count),
  projectOnlyCount: Count,
});
export type ArtifactList = z.infer<typeof ArtifactListSchema>;

/** Bounded inert text preview (Markdown/text/JSON rendered by the client as text). */
export const ArtifactTextPreviewSchema = z.object({
  kind: z.literal('text'),
  text: z.string(),
  truncated: z.boolean(),
});
export type ArtifactTextPreview = z.infer<typeof ArtifactTextPreviewSchema>;

export const ArtifactZipEntrySchema = z.object({
  name: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  compressedBytes: z.number().int().nonnegative().optional(),
});
export type ArtifactZipEntry = z.infer<typeof ArtifactZipEntrySchema>;

/** Archive metadata preview read from the central directory without extraction. */
export const ArtifactZipEntriesPreviewSchema = z.object({
  kind: z.literal('zip_entries'),
  entries: z.array(ArtifactZipEntrySchema),
  truncated: z.boolean(),
});
export type ArtifactZipEntriesPreview = z.infer<typeof ArtifactZipEntriesPreviewSchema>;

/** Metadata-only fallback for unsupported/active/oversized previews. */
export const ArtifactUnsupportedPreviewSchema = z.object({
  kind: z.literal('unsupported'),
  mime: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
});
export type ArtifactUnsupportedPreview = z.infer<typeof ArtifactUnsupportedPreviewSchema>;

/** JSON preview responses from GET .../artifacts/:artifactId/preview. */
export const ArtifactPreviewSchema = z.discriminatedUnion('kind', [
  ArtifactTextPreviewSchema,
  ArtifactZipEntriesPreviewSchema,
  ArtifactUnsupportedPreviewSchema,
]);
export type ArtifactPreview = z.infer<typeof ArtifactPreviewSchema>;

/** POST /projects/:id/artifacts/refresh. */
export const ArtifactRefreshBodySchema = z.object({
  rootIds: z.array(Id).min(1).max(100).optional(),
});
export type ArtifactRefreshBody = z.infer<typeof ArtifactRefreshBodySchema>;

/** POST /terminal-artifacts/register request body. */
export const ArtifactRegisterBodySchema = z.object({
  paths: z.array(z.string().min(1)).min(1).max(100),
  cwd: z.string().min(1),
  registrationId: z.string().min(1).max(256),
});
export type ArtifactRegisterBody = z.infer<typeof ArtifactRegisterBodySchema>;

export const ArtifactRegisterFailureSchema = z.object({
  path: z.string(),
  code: z.string().min(1),
  message: z.string().min(1),
});
export type ArtifactRegisterFailure = z.infer<typeof ArtifactRegisterFailureSchema>;

export const ArtifactRegisterResponseSchema = z.object({
  items: z.array(ArtifactSchema),
  failures: z.array(ArtifactRegisterFailureSchema),
});
export type ArtifactRegisterResponse = z.infer<typeof ArtifactRegisterResponseSchema>;
