/**
 * Fetch wrapper for the Workdeck REST API under /api/v1
 * (design/reference/v1.1/docs/API-CONTRACTS.md "Auth and host browsing").
 *
 * Same-origin credentials on every call; the CSRF token from
 * GET /auth/session is replayed as the `x-csrf-token` header on all
 * state-changing requests. A 401 anywhere else routes the app to /login.
 */
import {
  ArtifactRefreshBodySchema,
  ArtifactRootCreateBodySchema,
  ArtifactRootPatchBodySchema,
  ArtifactRootSchema,
  CreateProjectBodySchema,
  CreateTerminalBodySchema,
  ErrorBodySchema,
  HostSchema,
  OperationSchema,
  ProjectSchema,
  PushSubscriptionBodySchema,
  TerminalSchema,
  AttachTicketBodySchema,
  type ArtifactRoot,
  type ArtifactRootCreateBody,
  type ArtifactRootPatchBody,
  type CreateProjectBody,
  type CreateTerminalBody,
  type Host,
  type Operation,
  type Project,
  type PushSubscriptionBody,
  type Terminal,
} from '@workdeck/shared';
import { z } from 'zod';
import { buildLoginRedirect } from '../auth/returnTo';

const API_BASE = '/api/v1';

export type HostAuthKind = 'config' | 'key' | 'agent' | 'password';
export type HostTargetPatch = {
  hostname?: string;
  port?: number;
  username?: string;
  authKind?: HostAuthKind;
};
export type HostWithTarget = Host & { authKind?: HostAuthKind | undefined };

const HostTargetPatchSchema = z
  .object({
    hostname: z.string().trim().min(1).optional(),
    port: z.number().int().min(1).max(65535).optional(),
    username: z.string().trim().min(1).optional(),
    authKind: z.enum(['config', 'key', 'agent', 'password']).optional(),
  })
  .strict();
const HostWithTargetSchema = HostSchema.extend({
  authKind: z.enum(['config', 'key', 'agent', 'password']).optional(),
});

export type HostChallenge = { challengeId: string; kind: 'host_key_fingerprint' | 'host_key_changed' | 'key_passphrase' | 'password'; fingerprint?: string; keyType?: string; prompt?: string };
export type HostConnectionDraft = { connectionId: string; kind: 'local' | 'ssh'; state: 'ready' | 'challenges' | 'failed' | 'error'; challenges?: HostChallenge[]; host?: Host; message?: string };
export type WorktreePlan = { planId: string; expiresAt: string; action: 'create' | 'reuse'; canonicalPath: string; branch: string; baseCommit: string; existingBranch: boolean; warning?: string };
export type DraftDirectoryListing = { canonicalPath: string; parentPath: string; homePath: string; entries: {name:string;path:string;isDirectory:boolean;accessible:boolean}[]; nextCursor?: string };
export type DraftDirectoryProbe = { canonicalPath: string; accessible: boolean; git: { available:boolean; isRepo:boolean; currentBranch?:string|null; head?:string|null } };

/** Typed API failure: safe server message, never raw stderr. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly requestId: string | undefined;
  readonly field: string | undefined;
  /** Safe server-provided error details (validated by callers before use). */
  readonly details: unknown;

  constructor(
    status: number,
    code: string,
    message: string,
    details: { retryable?: boolean; requestId?: string | undefined; field?: string | undefined; details?: unknown } = {},
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryable = details.retryable ?? false;
    this.requestId = details.requestId;
    this.field = details.field;
    this.details = details.details;
  }
}

/** GET /auth/session response (401 when there is no session). */
export interface SessionResponse {
  userId: string;
  csrfToken: string;
}

let csrfToken: string | null = null;

/** Route taken on any 401 outside the session probe; replaceable in tests. */
let unauthorizedHandler: () => void = () => {
  // Preserve the exact path + query so a login-return/deep link survives
  // session expiry (`RequireAuth` uses the same redirect builder).
  window.location.assign(
    buildLoginRedirect(`${window.location.pathname}${window.location.search}`),
  );
};

export function setUnauthorizedHandler(handler: () => void): void {
  unauthorizedHandler = handler;
}

export interface ApiFetchOptions {
  method?: string;
  /** JSON request body; sends `content-type: application/json`. */
  body?: unknown;
  headers?: Record<string, string>;
  /**
   * Set false to observe a 401 instead of routing to /login (used by the
   * session probe and the login form itself).
   */
  redirectOn401?: boolean;
  /** Lets TanStack Query cancel superseded refetches in flight. */
  signal?: AbortSignal;
}

async function toApiError(response: Response): Promise<ApiError> {
  let code = 'HTTP_ERROR';
  let message = `Request failed (${response.status}).`;
  let retryable = false;
  let requestId: string | undefined;
  let field: string | undefined;
  let details: unknown;
  try {
    const body = ErrorBodySchema.parse(await response.json());
    code = body.error.code;
    message = body.error.message;
    retryable = body.error.retryable;
    requestId = body.error.requestId;
    field = body.error.field;
    details = body.error.details;
  } catch {
    // Non-JSON or malformed error body: fall back to the generic message.
  }
  return new ApiError(response.status, code, message, { retryable, requestId, field, details });
}

function isCsrfFailure(error: ApiError): boolean {
  return (
    error.status === 403 &&
    error.code === 'FORBIDDEN' &&
    error.message.toLowerCase().includes('csrf')
  );
}

/** Shared authenticated request path: credentials, JSON body and CSRF. */
async function performApiRequest(path: string, options: ApiFetchOptions): Promise<Response> {
  const method = options.method ?? 'GET';
  const isMutation = method !== 'GET' && method !== 'HEAD';
  for (let attempt = 0; ; attempt += 1) {
    const headers: Record<string, string> = { ...options.headers };
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    if (csrfToken !== null && isMutation) {
      headers['x-csrf-token'] = csrfToken;
    }

    const response = await window.fetch(`${API_BASE}${path}`, {
      method,
      headers,
      credentials: 'same-origin',
      body: options.body !== undefined ? JSON.stringify(options.body) : null,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });

    if (response.status === 401) {
      csrfToken = null;
      if (options.redirectOn401 !== false) {
        unauthorizedHandler();
      }
      throw await toApiError(response);
    }
    if (!response.ok) {
      const error = await toApiError(response);
      if (attempt === 0 && isMutation && isCsrfFailure(error)) {
        try {
          const session = await fetchSession();
          if (session !== null) {
            continue;
          }
        } catch {
          // Session refresh failed; surface the original CSRF error.
        }
      }
      throw error;
    }
    return response;
  }
}

/**
 * Authenticated same-origin request. Throws ApiError on any failure;
 * a 401 (by default) routes the app to /login.
 */
export async function apiFetch<T>(path: string, options: ApiFetchOptions = {}): Promise<T> {
  const response = await performApiRequest(path, options);
  if (response.status === 204) {
    return undefined as T;
  }
  const text = await response.text();
  return (text.length > 0 ? (JSON.parse(text) as T) : (undefined as T));
}

/** Binary response metadata for previews and authenticated downloads. */
export interface BlobFetchResult {
  blob: Blob;
  contentType: string;
  contentDisposition: string | null;
}

/**
 * Authenticated binary request (same CSRF/401 rules as apiFetch).
 * 204 No Content returns null so callers never save an empty fake file.
 */
export async function apiFetchBlobResponse(
  path: string,
  options: ApiFetchOptions = {},
): Promise<BlobFetchResult | null> {
  const response = await performApiRequest(path, options);
  if (response.status === 204) {
    return null;
  }
  const blob = await response.blob();
  return {
    blob,
    contentType: response.headers.get('content-type') ?? '',
    contentDisposition: response.headers.get('content-disposition'),
  };
}

/** Convenience wrapper returning only the binary body (null on 204). */
export async function apiFetchBlob(
  path: string,
  options: ApiFetchOptions = {},
): Promise<Blob | null> {
  const result = await apiFetchBlobResponse(path, options);
  return result === null ? null : result.blob;
}

/** Extract a safe filename suggestion from a Content-Disposition header. */
export function filenameFromContentDisposition(header: string | null): string | null {
  if (header === null) {
    return null;
  }
  const extended = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (extended?.[1] !== undefined) {
    try {
      const decoded = decodeURIComponent(extended[1].trim());
      if (decoded.length > 0) {
        return decoded;
      }
    } catch {
      // Fall through to the plain filename parameter.
    }
  }
  const quoted = /filename="([^"]+)"/i.exec(header);
  if (quoted?.[1] !== undefined && quoted[1].length > 0) {
    return quoted[1];
  }
  const plain = /filename=([^;]+)/i.exec(header);
  if (plain?.[1] !== undefined) {
    const value = plain[1].trim().replace(/^"|"$/g, '');
    if (value.length > 0) {
      return value;
    }
  }
  return null;
}

/**
 * Save a received Blob through a real object-URL anchor download. Callers
 * only invoke this after a successful authenticated response.
 */
export function saveBlobFile(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 3000);
}

/** Authenticated streamed attachment URL for native anchor navigation. */
export function artifactDownloadUrl(projectId: string, artifactId: string): string {
  return `${API_BASE}/projects/${encodeURIComponent(projectId)}/artifacts/${encodeURIComponent(artifactId)}/download`;
}

/** GET /projects/:id/artifact-roots — configured discovery roots. */
export function listArtifactRoots(projectId: string): Promise<ArtifactRoot[]> {
  return apiFetch<unknown>(
    `/projects/${encodeURIComponent(projectId)}/artifact-roots`,
  ).then((body) => ArtifactRootSchema.array().parse(body));
}

/** POST /projects/:id/artifact-roots — validated on the target host. */
export function createArtifactRoot(
  projectId: string,
  body: ArtifactRootCreateBody,
): Promise<ArtifactRoot> {
  return apiFetch<unknown>(`/projects/${encodeURIComponent(projectId)}/artifact-roots`, {
    method: 'POST',
    body: ArtifactRootCreateBodySchema.parse(body),
  }).then((root) => ArtifactRootSchema.parse(root));
}

/** PATCH /projects/:id/artifact-roots/:rootId — metadata/config only. */
export function patchArtifactRoot(
  projectId: string,
  rootId: string,
  body: ArtifactRootPatchBody,
): Promise<ArtifactRoot> {
  return apiFetch<unknown>(
    `/projects/${encodeURIComponent(projectId)}/artifact-roots/${encodeURIComponent(rootId)}`,
    { method: 'PATCH', body: ArtifactRootPatchBodySchema.parse(body) },
  ).then((root) => ArtifactRootSchema.parse(root));
}

/** DELETE /projects/:id/artifact-roots/:rootId — 204, never deletes host files. */
export function deleteArtifactRoot(projectId: string, rootId: string): Promise<void> {
  return apiFetch<void>(
    `/projects/${encodeURIComponent(projectId)}/artifact-roots/${encodeURIComponent(rootId)}`,
    { method: 'DELETE' },
  );
}

/** POST /projects/:id/artifacts/refresh — 202 Operation for bounded discovery. */
export function refreshArtifacts(projectId: string, rootIds?: string[]): Promise<Operation> {
  const body = ArtifactRefreshBodySchema.parse(rootIds === undefined ? {} : { rootIds });
  return apiFetch<unknown>(`/projects/${encodeURIComponent(projectId)}/artifacts/refresh`, {
    method: 'POST',
    body,
  }).then((operation) => OperationSchema.parse(operation));
}

let sessionInFlight: Promise<SessionResponse | null> | null = null;

async function requestSession(): Promise<SessionResponse | null> {
  try {
    const session = await apiFetch<SessionResponse>('/auth/session', { redirectOn401: false });
    csrfToken = session.csrfToken;
    return session;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      return null;
    }
    throw error;
  }
}

/**
 * Probe the session (GET /auth/session). Returns null when unauthenticated —
 * without triggering the /login redirect, so route guards can navigate
 * themselves. Concurrent callers share one in-flight request so they cannot
 * race separate `_csrf` secrets/tokens.
 */
export function fetchSession(): Promise<SessionResponse | null> {
  if (sessionInFlight !== null) {
    return sessionInFlight;
  }
  const request = requestSession().finally(() => {
    if (sessionInFlight === request) {
      sessionInFlight = null;
    }
  });
  sessionInFlight = request;
  return request;
}

/** POST /auth/login with the single-user password; stores the CSRF token. */
export async function login(password: string): Promise<void> {
  await apiFetch('/auth/login', { method: 'POST', body: { password }, redirectOn401: false });
  const session = await fetchSession();
  if (session === null) {
    throw new ApiError(401, 'AUTH_REQUIRED', 'Sign-in succeeded but no session was established.');
  }
}

/** An Operation finished in state `failed`; carries the safe error object. */
export class OperationError extends Error {
  constructor(readonly operation: Operation) {
    super(operation.error?.message ?? `Operation ${operation.id} failed.`);
    this.name = 'OperationError';
  }
}

/**
 * Poll GET /operations/:id (202 returns an eventual resource in `result`)
 * until it succeeds or fails. REST remains the source of truth — never
 * infer state from socket closes.
 */
export async function awaitOperation(
  operationId: string,
  options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<Operation> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const intervalMs = options.intervalMs ?? 300;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const operation = OperationSchema.parse(await apiFetch<unknown>(`/operations/${operationId}`));
    if (operation.state === 'succeeded') {
      return operation;
    }
    if (operation.state === 'failed') {
      throw new OperationError(operation);
    }
    if (Date.now() >= deadline) {
      throw new ApiError(0, 'OPERATION_TIMEOUT', `Operation ${operationId} did not finish in time.`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

// ---------------------------------------------------------------------------
// Typed endpoint helpers (no behavior beyond the contract)
// ---------------------------------------------------------------------------

export function listHosts(): Promise<Host[]> {
  return apiFetch<unknown>('/hosts').then((body) => HostSchema.array().parse(body));
}

export function listProjects(): Promise<Project[]> {
  return apiFetch<unknown>('/projects').then((body) => ProjectSchema.array().parse(body));
}

export function createProject(body: CreateProjectBody): Promise<Project> {
  return apiFetch<unknown>('/projects', {
    method: 'POST',
    body: CreateProjectBodySchema.parse(body),
    headers: { 'idempotency-key': crypto.randomUUID() },
  }).then((body) => ProjectSchema.parse(body));
}

/** GET /projects/:id — "Project + Terminal[]". */
export async function fetchProjectDetail(
  projectId: string,
  signal?: AbortSignal,
): Promise<{ project: Project; terminals: Terminal[] }> {
  const body =
    (await apiFetch<Record<string, unknown>>(`/projects/${projectId}`, signal === undefined ? {} : { signal })) ?? {};
  const projectRaw = ('project' in body ? body['project'] : body) as Record<string, unknown>;
  const project = ProjectSchema.parse(projectRaw);
  const terminalsRaw = 'terminals' in body ? body['terminals'] : [];
  const terminals = TerminalSchema.array().parse(terminalsRaw);
  return { project, terminals };
}

/** POST /projects/:id/terminals — 202 Operation. */
export async function createTerminal(
  projectId: string,
  body: CreateTerminalBody,
): Promise<Operation> {
  const operation = await apiFetch<unknown>(`/projects/${projectId}/terminals`, {
    method: 'POST',
    body: CreateTerminalBodySchema.parse(body),
    headers: { 'idempotency-key': crypto.randomUUID() },
  });
  return OperationSchema.parse(operation);
}

export function createHostConnection(body: { kind: 'local' | 'ssh'; hostname?: string; port?: number; username?: string; authKind?: 'config' | 'key' | 'agent' | 'password' }): Promise<HostConnectionDraft> {
  return apiFetch('/host-connections', { method: 'POST', body });
}
export function answerHostChallenge(id: string, challengeId: string, body: { accepted: boolean; value?: string }): Promise<HostConnectionDraft> {
  return apiFetch(`/host-connections/${encodeURIComponent(id)}/challenges/${encodeURIComponent(challengeId)}`, { method: 'POST', body });
}
export function deleteHostConnection(id: string): Promise<void> {
  return apiFetch(`/host-connections/${encodeURIComponent(id)}`, { method: 'DELETE' });
}
/** POST /hosts/:id/reconnect — re-authenticate an existing SSH host via a fresh draft. */
export function reconnectHost(hostId: string): Promise<HostConnectionDraft> {
  return apiFetch(`/hosts/${encodeURIComponent(hostId)}/reconnect`, { method: 'POST' });
}
/** POST /hosts/:id/disconnect — closes Workdeck attachments without stopping remote tmux. */
export function disconnectHost(hostId: string): Promise<void> {
  return apiFetch(`/hosts/${encodeURIComponent(hostId)}/disconnect`, { method: 'POST' });
}
/**
 * PATCH /hosts/:id — edit an SSH host target (never credentials). Only the
 * allowed target fields are forwarded; secrets are rejected/omitted and the
 * server resets trust so the next reconnect must verify a fresh fingerprint.
 */
export async function updateHost(hostId: string, patch: HostTargetPatch): Promise<HostWithTarget> {
  if (hostId.trim().length === 0) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'A host id is required.');
  }
  let parsed: z.infer<typeof HostTargetPatchSchema>;
  try {
    parsed = HostTargetPatchSchema.parse(patch);
  } catch {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      'Enter a valid SSH target: hostname, username, port 1-65535 and authentication method only.',
    );
  }
  const body: HostTargetPatch = {};
  if (parsed.hostname !== undefined) body.hostname = parsed.hostname;
  if (parsed.port !== undefined) body.port = parsed.port;
  if (parsed.username !== undefined) body.username = parsed.username;
  if (parsed.authKind !== undefined) body.authKind = parsed.authKind;
  if (Object.keys(body).length === 0) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Provide at least one SSH target field to update.');
  }
  const response = await apiFetch<unknown>(`/hosts/${encodeURIComponent(hostId)}`, {
    method: 'PATCH',
    body,
  });
  const result = HostWithTargetSchema.safeParse(response);
  if (!result.success) {
    throw new ApiError(502, 'INVALID_RESPONSE', 'The server returned an invalid host target.');
  }
  return result.data;
}
export function browseHostDraft(id: string, path: string): Promise<DraftDirectoryListing> {
  return apiFetch(`/host-connections/${encodeURIComponent(id)}/directories?path=${encodeURIComponent(path)}`);
}
export function probeHostDraft(id: string, path: string): Promise<DraftDirectoryProbe> {
  return apiFetch(`/host-connections/${encodeURIComponent(id)}/probe-directory`, { method: 'POST', body: { path } });
}
export function planWorktree(projectId: string, body: { name: string; branch: string; baseRef?: string }): Promise<WorktreePlan> {
  return apiFetch(`/projects/${encodeURIComponent(projectId)}/worktree-plan`, { method: 'POST', body });
}
export function fetchBranches(projectId: string, query = ''): Promise<{ currentBranch: string | null; head: string | null; branches: { ref: string; label: string; kind: string; commit: string }[]; worktreeEnabled: boolean; reason?: string }> {
  return apiFetch(`/projects/${encodeURIComponent(projectId)}/git/branches?q=${encodeURIComponent(query)}`);
}

/**
 * Extract the created Terminal from a succeeded operation result. The
 * contract says 202s "return eventual resource in result"; accept both a
 * bare Terminal and a wrapped {terminal} shape.
 */
export function extractTerminal(operationResult: unknown): Terminal {
  const candidate =
    operationResult !== null &&
    typeof operationResult === 'object' &&
    'terminal' in (operationResult as Record<string, unknown>)
      ? (operationResult as Record<string, unknown>)['terminal']
      : operationResult;
  return TerminalSchema.parse(candidate);
}

export interface AttachTicketResponse {
  ticket: string;
  expiresAt: string;
  wsUrl: string;
}

// ---------------------------------------------------------------------------
// Web Push preferences/subscriptions (G5 backend contract)
// ---------------------------------------------------------------------------

const PushPublicKeySchema = z.object({ publicKey: z.string().min(1) });

const PushSubscriptionRecordSchema = z.object({
  id: z.string().min(1),
  endpoint: z.url(),
  createdAt: z.string().min(1),
});

const PushSubscriptionListSchema = z.object({
  items: z.array(PushSubscriptionRecordSchema),
});

export type PushSubscriptionRecord = z.infer<typeof PushSubscriptionRecordSchema>;

function parsePushResponse<T>(schema: z.ZodType<T>, body: unknown, message: string): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    // Never embed the raw response/endpoint/keys in an error message.
    throw new ApiError(502, 'INVALID_RESPONSE', message);
  }
  return parsed.data;
}

/** GET /push/public-key → VAPID public key; 503 PUSH_NOT_CONFIGURED when absent. */
export async function fetchPushPublicKey(): Promise<string> {
  const body = await apiFetch<unknown>('/push/public-key');
  return parsePushResponse(
    PushPublicKeySchema,
    body,
    'The server returned an invalid push public key.',
  ).publicKey;
}

/** GET /push/subscriptions → active subscriptions owned by the session user. */
export async function listPushSubscriptions(): Promise<PushSubscriptionRecord[]> {
  const body = await apiFetch<unknown>('/push/subscriptions');
  return parsePushResponse(
    PushSubscriptionListSchema,
    body,
    'The server returned an invalid push subscription list.',
  ).items;
}

/** POST /push/subscriptions — browser PushSubscriptionJSON-compatible body. */
export async function createPushSubscription(
  body: PushSubscriptionBody,
): Promise<PushSubscriptionRecord> {
  const parsedBody = PushSubscriptionBodySchema.safeParse(body);
  if (!parsedBody.success) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'The browser push subscription is invalid.');
  }
  const response = await apiFetch<unknown>('/push/subscriptions', {
    method: 'POST',
    body: parsedBody.data,
  });
  return parsePushResponse(
    PushSubscriptionRecordSchema,
    response,
    'The server returned an invalid push subscription.',
  );
}

/** DELETE /push/subscriptions/:id → 204 (own subscriptions only). */
export async function deletePushSubscription(id: string): Promise<void> {
  await apiFetch<void>(`/push/subscriptions/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/** POST /projects/:id/terminals/:tid/attach-ticket — one-use, short-lived. */
export async function requestAttachTicket(
  projectId: string,
  terminalId: string,
  body: { cols: number; rows: number; mode: 'write' | 'observe'; takeover?: boolean },
): Promise<AttachTicketResponse> {
  const response = await apiFetch<unknown>(`/projects/${projectId}/terminals/${terminalId}/attach-ticket`, {
    method: 'POST',
    body: AttachTicketBodySchema.parse(body),
  });
  const ticket = (response ?? {}) as Record<string, unknown>;
  return {
    ticket: String(ticket['ticket']),
    expiresAt: String(ticket['expiresAt']),
    wsUrl: String(ticket['wsUrl']),
  };
}
