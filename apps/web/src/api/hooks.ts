/**
 * Typed TanStack Query layer over src/api/client.ts (G2).
 *
 * Server state lives here (query keys, caching, invalidation); UI state
 * lives in src/store/ui.ts. Every response is validated with the shared
 * Zod schemas from @workdeck/shared; response shapes without a shared
 * schema (directory listings, probes, preferences) get local ones with
 * the same rules. Endpoints added in G2 are coded exactly against the
 * contract in design/reference/v1.1/docs/API-CONTRACTS.md.
 */
import * as React from 'react';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import { z } from 'zod';
import {
  ConfirmedBodySchema,
  ActivitySchema,
  ArtifactSchema,
  CreateProjectBodySchema,
  DownloadZipBodySchema,
  OperationSchema,
  PatchProjectBodySchema,
  PatchTerminalBodySchema,
  PreferencesPatchSchema,
  ProjectSchema,
  TerminalSchema,
  type ArtifactRoot,
  type ArtifactRootCreateBody,
  type ArtifactRootPatchBody,
  type CreateProjectBody,
  type CreateTerminalBody,
  type Operation,
  type PatchProjectBody,
  type PatchTerminalBody,
  type PreferencesPatch,
  type Project,
  type PushSubscriptionBody,
  type Terminal,
  type Activity,
  SseEventSchema,
} from '@workdeck/shared';
import {
  ApiError,
  apiFetch,
  apiFetchBlobResponse,
  awaitOperation,
  createArtifactRoot as createArtifactRootRequest,
  createPushSubscription as createPushSubscriptionRequest,
  createTerminal as createTerminalRequest,
  deleteArtifactRoot as deleteArtifactRootRequest,
  deletePushSubscription as deletePushSubscriptionRequest,
  extractTerminal,
  fetchProjectDetail,
  fetchPushPublicKey,
  fetchSession,
  filenameFromContentDisposition,
  listArtifactRoots,
  listHosts,
  listPushSubscriptions,
  patchArtifactRoot as patchArtifactRootRequest,
  refreshArtifacts as refreshArtifactsRequest,
  saveBlobFile,
  type SessionResponse,
} from './client';
import { createHostConnection, answerHostChallenge, deleteHostConnection, browseHostDraft, probeHostDraft, fetchBranches, planWorktree, reconnectHost, disconnectHost, updateHost } from './client';
import type { HostTargetPatch } from './client';
import {
  installNotificationSoundUnlock,
  playNotificationSound,
} from '../notifications/sound';

export const useCreateHostConnection = () => useMutation({ mutationFn: createHostConnection });
export const useAnswerHostChallenge = () => useMutation({ mutationFn: ({ id, challengeId, accepted, value }: { id:string; challengeId:string; accepted:boolean; value?:string }) => answerHostChallenge(id, challengeId, { accepted, ...(value === undefined ? {} : { value }) }) });
export const useDeleteHostConnection = () => useMutation({ mutationFn: deleteHostConnection });
export const useDraftDirectories = (id: string | null, path: string, enabled: boolean) => useQuery({ queryKey: ['host-draft', id, 'directories', path], queryFn: () => browseHostDraft(id as string, path), enabled: enabled && id !== null && path.length > 0 });
export const useDraftProbe = (id: string | null, path: string, enabled: boolean) => useQuery({ queryKey: ['host-draft', id, 'probe', path], queryFn: () => probeHostDraft(id as string, path), enabled: enabled && id !== null && path.length > 0 });
export const useGitBranches = (projectId: string, query: string) => useQuery({ queryKey: ['projects', projectId, 'branches', query], queryFn: () => fetchBranches(projectId, query) });
export const useWorktreePlan = () => useMutation({ mutationFn: ({ projectId, body }: { projectId:string; body:{name:string;branch:string;baseRef?:string} }) => planWorktree(projectId, body) });

// ---------------------------------------------------------------------------
// Response shapes without a shared schema
// ---------------------------------------------------------------------------

/** One directory row from GET /hosts/:id/directories. */
export interface DirectoryEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  accessible: boolean;
}

const DirectoryListingSchema = z.object({
  canonicalPath: z.string().min(1),
  parentPath: z.string(),
  homePath: z.string().min(1),
  entries: z.array(
    z.object({
      name: z.string().min(1),
      path: z.string().min(1),
      isDirectory: z.boolean(),
      accessible: z.boolean(),
    }),
  ),
  nextCursor: z.string().optional(),
});

const DirectoryProbeSchema = z.object({
  canonicalPath: z.string().min(1),
  accessible: z.boolean(),
  git: z.object({
    available: z.boolean(),
    isRepo: z.boolean(),
    currentBranch: z.string().nullable().optional(),
    head: z.string().nullable().optional(),
  }),
});

const PreferencesSchema = z.object({
  sounds: z.boolean(),
  pushEnabled: z.boolean(),
  version: z.number().int().nonnegative(),
});

/** GET /hosts/:id/directories?path=… (directories only, paginated). */
export type DirectoryListing = z.infer<typeof DirectoryListingSchema>;

/** POST /hosts/:id/probe-directory — real target-side observation. */
export type DirectoryProbe = z.infer<typeof DirectoryProbeSchema>;

/** GET/PATCH /preferences — persisted per user, optimistic `version`. */
export type Preferences = z.infer<typeof PreferencesSchema>;

/** GET /projects/:id and POST /projects/:id/open — Project + Terminal[]. */
export interface ProjectDetail {
  project: Project;
  terminals: Terminal[];
}

// ---------------------------------------------------------------------------
// Query key factories (round-2 views import these; keep the shape stable)
// ---------------------------------------------------------------------------

export const sessionKey = ['session'] as const;

export const hostKeys = {
  all: ['hosts'] as const,
  directories: (hostId: string, path: string) => [...hostKeys.all, hostId, 'directories', path] as const,
  probe: (hostId: string, path: string) => [...hostKeys.all, hostId, 'probe', path] as const,
};

export const projectKeys = {
  all: ['projects'] as const,
  /** No argument matches every list variant regardless of the search term. */
  list: (query?: string) => [...projectKeys.all, 'list', query ?? ''] as const,
  detail: (projectId: string) => [...projectKeys.all, 'detail', projectId] as const,
};

/**
 * After an SSH host reconnects, refresh the authoritative host list and the
 * affected project detail/list once. Never invalidate every project-scoped
 * query (artifact/directory hooks) — that caused the earlier refetch storm.
 */
function invalidateHostReconnectQueries(
  queryClient: ReturnType<typeof useQueryClient>,
  projectId?: string,
): void {
  void queryClient.invalidateQueries({ queryKey: hostKeys.all });
  if (projectId === undefined) {
    // Only detail queries, never the whole ['projects'] prefix: artifact
    // queries are keyed under ['projects', id, 'artifacts'].
    void queryClient.invalidateQueries({
      predicate: (query) =>
        query.queryKey[0] === projectKeys.all[0] && query.queryKey[1] === 'detail',
    });
  } else {
    void queryClient.invalidateQueries({ queryKey: projectKeys.detail(projectId) });
  }
  void queryClient.invalidateQueries({ queryKey: projectKeys.list() });
}

/**
 * POST /hosts/:id/reconnect. A reconnect draft is only a host-status change
 * once it reaches `ready`; challenge states do not invalidate anything.
 */
export function useReconnectHost() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (variables: string | { hostId: string }) =>
      reconnectHost(typeof variables === 'string' ? variables : variables.hostId),
    onSuccess: (draft) => {
      if (draft.state === 'ready') {
        invalidateHostReconnectQueries(queryClient);
      }
    },
  });
}

/** Disconnect Workdeck access and refresh authoritative host/project state. */
export function useDisconnectHost() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ hostId }: { hostId: string }) => disconnectHost(hostId),
    onSuccess: () => invalidateHostReconnectQueries(queryClient),
  });
}

/**
 * PATCH /hosts/:id — edit an SSH target. On success refresh the authoritative
 * host list and affected project detail/list once, without touching artifact
 * or directory queries (same targeted invalidation as reconnect).
 */
export function useUpdateHostTarget() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ hostId, patch }: { hostId: string; patch: HostTargetPatch }) =>
      updateHost(hostId, patch),
    onSuccess: () => {
      invalidateHostReconnectQueries(queryClient);
    },
  });
}

/** Refresh hosts + one project's detail/list after an explicit reconnect. */
export function useInvalidateAfterReconnect() {
  const queryClient = useQueryClient();
  return React.useCallback(
    (projectId: string) => {
      invalidateHostReconnectQueries(queryClient, projectId);
    },
    [queryClient],
  );
}

// ---------------------------------------------------------------------------
// Artifacts (G4A fixed backend contract)
// ---------------------------------------------------------------------------

/** Artifact record: shared fields plus the optional branch snapshot. */
const ArtifactRecordSchema = ArtifactSchema.extend({
  branch: z.string().nullable().optional(),
});

export type ArtifactItem = z.infer<typeof ArtifactRecordSchema>;

const ArtifactListPageSchema = z.object({
  items: z.array(ArtifactRecordSchema),
  nextCursor: z.string().nullable(),
  totalCount: z.number().int().nonnegative(),
  countsByTerminal: z.record(z.string(), z.number().int().nonnegative()),
  projectOnlyCount: z.number().int().nonnegative(),
});

export interface ArtifactListPage {
  items: ArtifactItem[];
  nextCursor: string | null;
  totalCount: number;
  countsByTerminal: Record<string, number>;
  projectOnlyCount: number;
}

export interface ArtifactListFilters {
  terminalId?: string;
  type?: string;
  q?: string;
  limit?: number;
}

export const artifactKeys = {
  all: ['artifacts'] as const,
  /** Prefix matching every list/detail/preview query for a project. */
  project: (projectId: string) => ['projects', projectId, 'artifacts'] as const,
  list: (projectId: string, filters: ArtifactListFilters = {}) =>
    [
      ...artifactKeys.project(projectId),
      'list',
      filters.terminalId ?? 'all',
      filters.type ?? 'all',
      filters.q ?? '',
      filters.limit ?? 0,
    ] as const,
  detail: (projectId: string, artifactId: string) =>
    [...artifactKeys.project(projectId), 'detail', artifactId] as const,
  preview: (projectId: string, artifactId: string) =>
    [...artifactKeys.project(projectId), 'preview', artifactId] as const,
  roots: (projectId: string) => [...artifactKeys.project(projectId), 'roots'] as const,
};

function artifactListPath(
  projectId: string,
  filters: ArtifactListFilters,
  cursor: string | null,
): string {
  const params = new URLSearchParams();
  if (filters.terminalId !== undefined && filters.terminalId !== '' && filters.terminalId !== 'all') {
    params.set('terminalId', filters.terminalId);
  }
  if (filters.type !== undefined && filters.type !== '' && filters.type !== 'all') {
    params.set('type', filters.type);
  }
  if (filters.q !== undefined && filters.q.length > 0) {
    params.set('q', filters.q);
  }
  if (filters.limit !== undefined) {
    params.set('limit', String(filters.limit));
  }
  if (cursor !== null && cursor.length > 0) {
    params.set('cursor', cursor);
  }
  const query = params.toString();
  return `/projects/${encodeURIComponent(projectId)}/artifacts${query.length > 0 ? `?${query}` : ''}`;
}

/**
 * Fetch enough pages to fill the drawer. The endpoint may page by default,
 * so follow nextCursor until exhausted (loop-guarded against a stuck cursor).
 */
export async function fetchArtifacts(
  projectId: string,
  filters: ArtifactListFilters = {},
  signal?: AbortSignal,
): Promise<ArtifactListPage> {
  const items: ArtifactItem[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  for (;;) {
    const raw = await apiFetch<unknown>(
      artifactListPath(projectId, filters, cursor),
      signal === undefined ? {} : { signal },
    );
    const page = ArtifactListPageSchema.parse(raw);
    items.push(...page.items);
    if (page.nextCursor === null || page.nextCursor.length === 0) {
      return {
        items,
        nextCursor: null,
        totalCount: page.totalCount,
        countsByTerminal: page.countsByTerminal,
        projectOnlyCount: page.projectOnlyCount,
      };
    }
    if (seenCursors.has(page.nextCursor) || seenCursors.size >= 1000) {
      throw new ApiError(0, 'ARTIFACT_PAGINATION', 'Artifact list pagination did not advance.');
    }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

export function useArtifacts(
  projectId: string | null,
  filters: ArtifactListFilters = {},
  enabled = true,
) {
  return useQuery({
    queryKey: artifactKeys.list(projectId ?? '', filters),
    queryFn: ({ signal }) => fetchArtifacts(projectId as string, filters, signal),
    enabled: projectId !== null && enabled,
  });
}

export async function fetchArtifact(projectId: string, artifactId: string): Promise<ArtifactItem> {
  const raw = await apiFetch<unknown>(
    `/projects/${encodeURIComponent(projectId)}/artifacts/${encodeURIComponent(artifactId)}`,
  );
  return ArtifactRecordSchema.parse(raw);
}

export function useArtifact(projectId: string | null, artifactId: string | null) {
  return useQuery({
    queryKey: artifactKeys.detail(projectId ?? '', artifactId ?? ''),
    queryFn: () => fetchArtifact(projectId as string, artifactId as string),
    enabled: projectId !== null && artifactId !== null,
  });
}

export interface ArtifactPreviewEntry {
  name: string;
  sizeBytes: number;
  compressedBytes?: number;
}

export type ArtifactPreview =
  | { kind: 'text'; text: string; truncated: boolean }
  | { kind: 'zip_entries'; entries: ArtifactPreviewEntry[]; truncated: boolean }
  | {
      kind: 'unsupported';
      mime: string;
      sizeBytes: number;
      reason: 'unsupported' | 'too_large';
      message?: string;
    }
  | { kind: 'image'; blob: Blob; mime: string };

const ArtifactPreviewEntrySchema = z.object({
  name: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  compressedBytes: z.number().int().nonnegative().optional(),
});

const ArtifactPreviewJsonSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('text'),
    text: z.string(),
    truncated: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('zip_entries'),
    entries: z.array(ArtifactPreviewEntrySchema),
    truncated: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('unsupported'),
    mime: z.string(),
    sizeBytes: z.number().int().nonnegative(),
  }),
]);

const SAFE_RASTER_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/**
 * GET /projects/:id/artifacts/:artifactId/preview. JSON previews stay inert;
 * only the approved raster image content types are returned as blobs.
 * 422/413 preview refusals map to an unsupported fallback with metadata.
 */
export async function fetchArtifactPreview(
  projectId: string,
  artifactId: string,
): Promise<ArtifactPreview> {
  try {
    const result = await apiFetchBlobResponse(
      `/projects/${encodeURIComponent(projectId)}/artifacts/${encodeURIComponent(artifactId)}/preview`,
    );
    if (result === null) {
      throw new ApiError(204, 'ARTIFACT_PREVIEW_EMPTY', 'Preview response was empty.');
    }
    const contentType = result.contentType.split(';')[0]?.trim().toLowerCase() ?? '';
    if (SAFE_RASTER_TYPES.has(contentType)) {
      return { kind: 'image', blob: result.blob, mime: contentType };
    }
    if (contentType === '' || contentType === 'application/json' || contentType.endsWith('+json')) {
      const text = await result.blob.text();
      let raw: unknown;
      try {
        raw = JSON.parse(text) as unknown;
      } catch {
        throw new ApiError(502, 'ARTIFACT_PREVIEW_INVALID', 'Preview response was not valid JSON.');
      }
      const parsed = ArtifactPreviewJsonSchema.safeParse(raw);
      if (!parsed.success) {
        throw new ApiError(502, 'ARTIFACT_PREVIEW_INVALID', 'Preview response did not match the contract.');
      }
      if (parsed.data.kind === 'text') {
        return { kind: 'text', text: parsed.data.text, truncated: parsed.data.truncated ?? false };
      }
      if (parsed.data.kind === 'zip_entries') {
        return {
          kind: 'zip_entries',
          entries: parsed.data.entries.map((entry) =>
            entry.compressedBytes === undefined
              ? { name: entry.name, sizeBytes: entry.sizeBytes }
              : { name: entry.name, sizeBytes: entry.sizeBytes, compressedBytes: entry.compressedBytes },
          ),
          truncated: parsed.data.truncated ?? false,
        };
      }
      return {
        kind: 'unsupported',
        mime: parsed.data.mime,
        sizeBytes: parsed.data.sizeBytes,
        reason: 'unsupported',
      };
    }
    // Any other content type (including HTML/SVG) is never rendered actively.
    return {
      kind: 'unsupported',
      mime: contentType,
      sizeBytes: result.blob.size,
      reason: 'unsupported',
    };
  } catch (error) {
    if (
      error instanceof ApiError &&
      (error.status === 422 ||
        error.status === 413 ||
        error.code === 'ARTIFACT_PREVIEW_UNSUPPORTED' ||
        error.code === 'ARTIFACT_TOO_LARGE')
    ) {
      const tooLarge = error.status === 413 || error.code === 'ARTIFACT_TOO_LARGE';
      return {
        kind: 'unsupported',
        mime: '',
        sizeBytes: 0,
        reason: tooLarge ? 'too_large' : 'unsupported',
        message: error.message,
      };
    }
    throw error;
  }
}

export function useArtifactPreview(projectId: string | null, artifactId: string | null) {
  return useQuery({
    queryKey: artifactKeys.preview(projectId ?? '', artifactId ?? ''),
    queryFn: () => fetchArtifactPreview(projectId as string, artifactId as string),
    enabled: projectId !== null && artifactId !== null,
  });
}

/** POST /projects/:id/artifacts/download-zip then real object-URL download. */
export async function downloadArtifactsZip(
  projectId: string,
  artifactIds: string[],
  fallbackFilename?: string,
): Promise<void> {
  if (artifactIds.length === 0) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Select at least one artifact.');
  }
  const body = DownloadZipBodySchema.parse({ artifactIds });
  const result = await apiFetchBlobResponse(
    `/projects/${encodeURIComponent(projectId)}/artifacts/download-zip`,
    { method: 'POST', body },
  );
  if (result === null) {
    throw new ApiError(204, 'ARTIFACT_ZIP_EMPTY', 'The server returned no ZIP file.');
  }
  const requested = fallbackFilename === undefined || fallbackFilename.length === 0
    ? 'artifacts.zip'
    : fallbackFilename;
  const filename = filenameFromContentDisposition(result.contentDisposition) ?? requested;
  saveBlobFile(result.blob, filename);
}

export function useDownloadArtifactsZip() {
  return useMutation({
    mutationFn: ({
      projectId,
      artifactIds,
      fallbackFilename,
    }: {
      projectId: string;
      artifactIds: string[];
      fallbackFilename?: string;
    }) => downloadArtifactsZip(projectId, artifactIds, fallbackFilename),
  });
}

export interface ArtifactRootCreateVars {
  projectId: string;
  body: ArtifactRootCreateBody;
}

export interface ArtifactRootPatchVars {
  projectId: string;
  rootId: string;
  body: ArtifactRootPatchBody;
}

export function useArtifactRoots(projectId: string | null) {
  return useQuery({
    queryKey: artifactKeys.roots(projectId ?? ''),
    queryFn: () => listArtifactRoots(projectId as string),
    enabled: projectId !== null,
  });
}

function invalidateArtifactRoots(
  queryClient: ReturnType<typeof useQueryClient>,
  projectId: string,
): void {
  void queryClient.invalidateQueries({ queryKey: artifactKeys.roots(projectId) });
}

export function useCreateArtifactRoot() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ projectId, body }: ArtifactRootCreateVars) =>
      createArtifactRootRequest(projectId, body),
    onSuccess: (_root: ArtifactRoot, { projectId }: ArtifactRootCreateVars) => {
      invalidateArtifactRoots(queryClient, projectId);
    },
  });
}

export function useUpdateArtifactRoot() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ projectId, rootId, body }: ArtifactRootPatchVars) =>
      patchArtifactRootRequest(projectId, rootId, body),
    onSuccess: (_root: ArtifactRoot, { projectId }: ArtifactRootPatchVars) => {
      invalidateArtifactRoots(queryClient, projectId);
    },
  });
}

export function useDeleteArtifactRoot() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ projectId, rootId }: { projectId: string; rootId: string }) =>
      deleteArtifactRootRequest(projectId, rootId),
    onSuccess: (_result: void, { projectId }: { projectId: string; rootId: string }) => {
      invalidateArtifactRoots(queryClient, projectId);
    },
  });
}

export function useRefreshArtifacts() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ projectId, rootIds }: { projectId: string; rootIds?: string[] }) =>
      refreshArtifactsRequest(projectId, rootIds),
    onSuccess: (_operation: Operation, { projectId }: { projectId: string; rootIds?: string[] }) => {
      invalidateArtifactRoots(queryClient, projectId);
      void queryClient.invalidateQueries({ queryKey: artifactKeys.project(projectId) });
      void queryClient.invalidateQueries({ queryKey: projectKeys.detail(projectId) });
    },
  });
}

export const preferencesKey = ['preferences'] as const;

export interface ActivityPage {
  items: Activity[];
  nextCursor: string | null;
  unreadCount: number;
}

const ActivityPageSchema = z.object({
  items: ActivitySchema.array(),
  nextCursor: z.string().nullable(),
  unreadCount: z.number().int().nonnegative(),
});

export const activityKey = (projectId: string, unread: boolean) =>
  ['projects', projectId, 'activity', unread] as const;

export async function fetchActivity(
  projectId: string,
  unread = false,
  signal?: AbortSignal,
  cursor?: string | null,
): Promise<ActivityPage> {
  const params = new URLSearchParams({ unread: String(unread), limit: '50' });
  if (cursor) params.set('cursor', cursor);
  const body = await apiFetch<unknown>(
    `/projects/${encodeURIComponent(projectId)}/activity?${params.toString()}`,
    signal === undefined ? {} : { signal },
  );
  return ActivityPageSchema.parse(body);
}

export function useActivity(projectId: string | null, unread: boolean) {
  return useInfiniteQuery({
    queryKey: activityKey(projectId ?? '', unread),
    queryFn: ({ signal, pageParam }) => fetchActivity(projectId as string, unread, signal, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: projectId !== null,
  });
}

type ActivityCache = InfiniteData<ActivityPage, string | null>;

export function useMarkActivityRead() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ projectId, eventId }: { projectId: string; eventId: string }) => {
      const body = await apiFetch<unknown>(
        `/projects/${encodeURIComponent(projectId)}/activity/${encodeURIComponent(eventId)}`,
        { method: 'PATCH', body: { read: true } },
      );
      return ActivitySchema.safeParse(body).data ?? null;
    },
    onSuccess: (activity, { projectId, eventId }) => {
      for (const unread of [true, false]) {
        queryClient.setQueryData<ActivityCache>(activityKey(projectId, unread), (previous) => {
          if (previous === undefined) return previous;
          const old = previous.pages.flatMap((page) => page.items).find((item) => item.id === eventId);
          const updated = activity ?? (old === undefined ? null : { ...old, readAt: new Date().toISOString() });
          if (updated === null) return previous;
          const wasUnread = old?.readAt === null;
          return {
            ...previous,
            pages: previous.pages.map((page) => ({
              ...page,
              items: page.items.map((item) => item.id === eventId ? updated : item)
                .filter((item) => !unread || item.readAt === null),
              unreadCount: Math.max(0, page.unreadCount - (wasUnread ? 1 : 0)),
            })),
          };
        });
      }
      void queryClient.invalidateQueries({ queryKey: projectKeys.detail(projectId) });
      if (activity === null) {
        void queryClient.invalidateQueries({ queryKey: ['projects', projectId, 'activity'] });
      }
    },
  });
}

export function useMarkAllActivityRead() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ projectId, through }: { projectId: string; through: string }) =>
      apiFetch<{ unreadCount: number }>(
        `/projects/${encodeURIComponent(projectId)}/activity/read-all`,
        { method: 'POST', body: { through } },
      ),
    onSuccess: (_result, { projectId }) => {
      void queryClient.invalidateQueries({ queryKey: ['projects', projectId, 'activity'] });
      void queryClient.invalidateQueries({ queryKey: projectKeys.detail(projectId) });
    },
  });
}

/**
 * Keep cached project unread counts in sync with activity SSE events without
 * refetching full project detail/list payloads (which caused 429 storms).
 */
function updateCachedProjectUnreadCount(
  queryClient: ReturnType<typeof useQueryClient>,
  projectId: string,
  update: (current: number) => number,
): void {
  queryClient.setQueryData<ProjectDetail>(projectKeys.detail(projectId), (previous) => {
    if (previous === undefined) return previous;
    const nextUnread = Math.max(0, update(previous.project.unreadCount));
    if (nextUnread === previous.project.unreadCount) return previous;
    return { ...previous, project: { ...previous.project, unreadCount: nextUnread } };
  });
  queryClient.setQueriesData<Project[]>({ queryKey: projectKeys.list() }, (previous) => {
    if (previous === undefined) return previous;
    let changed = false;
    const next = previous.map((project) => {
      if (project.id !== projectId) return project;
      const nextUnread = Math.max(0, update(project.unreadCount));
      if (nextUnread === project.unreadCount) return project;
      changed = true;
      return { ...project, unreadCount: nextUnread };
    });
    return changed ? next : previous;
  });
}

/** Coalesce bursts of SSE-driven invalidations into one refetch per window. */
const SSE_INVALIDATION_COALESCE_MS = 50;

/**
 * Keep activity metadata live; EventSource uses same-origin cookies by default.
 * A new activity.created event plays the in-app sound only when the caller
 * passes the current `sounds` preference as enabled (foreground/audio checks
 * live in the sound helper). Initial history/resync never plays a sound.
 * Activity events patch activity/unread caches directly instead of refetching
 * the project detail and list; project/terminal/resync invalidations coalesce
 * per project so a burst cannot fan out multiple refetches.
 */
export function useActivityEvents(
  projectId: string | null,
  enabled: boolean,
  soundsEnabled = false,
) {
  const queryClient = useQueryClient();
  const soundsRef = React.useRef(soundsEnabled);
  soundsRef.current = soundsEnabled;
  React.useEffect(() => {
    installNotificationSoundUnlock();
    if (projectId === null || !enabled) return;
    const source = new EventSource('/api/v1/events', { withCredentials: true });
    let projectInvalidationTimer: ReturnType<typeof setTimeout> | null = null;
    let artifactInvalidationTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleProjectInvalidation = () => {
      if (projectInvalidationTimer !== null) return;
      projectInvalidationTimer = setTimeout(() => {
        projectInvalidationTimer = null;
        void queryClient.invalidateQueries({ queryKey: projectKeys.detail(projectId) });
        void queryClient.invalidateQueries({ queryKey: projectKeys.list() });
      }, SSE_INVALIDATION_COALESCE_MS);
    };
    const scheduleArtifactInvalidation = () => {
      if (artifactInvalidationTimer !== null) return;
      artifactInvalidationTimer = setTimeout(() => {
        artifactInvalidationTimer = null;
        void queryClient.invalidateQueries({ queryKey: artifactKeys.project(projectId) });
      }, SSE_INVALIDATION_COALESCE_MS);
    };
    const handleMessage = (message: MessageEvent<string>) => {
      let raw: unknown;
      try { raw = JSON.parse(message.data) as unknown; } catch { raw = undefined; }
      if (message.type === 'resync_required' || message.data === 'resync_required' ||
        (typeof raw === 'object' && raw !== null && 'type' in raw && raw.type === 'resync_required')) {
        void queryClient.invalidateQueries({ queryKey: ['projects', projectId, 'activity'] });
        scheduleProjectInvalidation();
        scheduleArtifactInvalidation();
        return;
      }
      const parsed = SseEventSchema.safeParse(raw);
      if (!parsed.success || parsed.data.projectId !== projectId) return;
      if (
        parsed.data.type === 'artifact.created' ||
        parsed.data.type === 'artifact.updated' ||
        parsed.data.type === 'artifact.availability' ||
        parsed.data.type === 'artifact.counts'
      ) {
        scheduleArtifactInvalidation();
        return;
      }
      if (parsed.data.type === 'project.updated' || parsed.data.type === 'terminal.updated') {
        // Two-device resume/sync: remote selection, name, unread counts or
        // terminal metadata/status changes refetch the authoritative project
        // detail (Terminal[] included) and the project list summaries. Bursts
        // of events coalesce into a single detail/list refetch.
        scheduleProjectInvalidation();
        return;
      }
      if (parsed.data.type === 'activity.read') {
        const readActivity = ActivitySchema.safeParse(parsed.data.payload);
        if (!readActivity.success || readActivity.data.projectId !== projectId) {
          void queryClient.invalidateQueries({ queryKey: ['projects', projectId, 'activity'] });
          return;
        }
        const cachedAll = queryClient.getQueryData<ActivityCache>(activityKey(projectId, false));
        const cachedUnread = queryClient.getQueryData<ActivityCache>(activityKey(projectId, true));
        const knownItem =
          cachedAll?.pages.flatMap((page) => page.items).find((item) => item.id === readActivity.data.id) ??
          cachedUnread?.pages.flatMap((page) => page.items).find((item) => item.id === readActivity.data.id);
        const wasUnread = knownItem?.readAt === null;
        for (const unreadOnly of [false, true]) {
          queryClient.setQueryData<ActivityCache>(activityKey(projectId, unreadOnly), (previous) => {
            if (previous === undefined) return previous;
            const itemWasUnread = previous.pages.some((page) => page.items.some((item) => item.id === readActivity.data.id && item.readAt === null));
            return {
              ...previous,
              pages: previous.pages.map((page) => ({
                ...page,
                items: page.items.map((item) => item.id === readActivity.data.id ? readActivity.data : item)
                  .filter((item) => !unreadOnly || item.readAt === null),
                unreadCount: Math.max(0, page.unreadCount - (itemWasUnread ? 1 : 0)),
              })),
            };
          });
        }
        if (wasUnread) {
          updateCachedProjectUnreadCount(queryClient, projectId, (current) => current - 1);
        }
        return;
      }
      if (parsed.data.type !== 'activity.created') return;
      const activity = ActivitySchema.safeParse(parsed.data.payload);
      if (!activity.success || activity.data.projectId !== projectId) return;
      const allPage = queryClient.getQueryData<ActivityCache>(activityKey(projectId, false));
      const unreadPage = queryClient.getQueryData<ActivityCache>(activityKey(projectId, true));
      const wasPresent =
        (allPage?.pages.some((page) => page.items.some((item) => item.id === activity.data.id)) ?? false) ||
        (unreadPage?.pages.some((page) => page.items.some((item) => item.id === activity.data.id)) ?? false);
      for (const unreadOnly of [false, true]) {
        queryClient.setQueryData<ActivityCache>(activityKey(projectId, unreadOnly), (previous) => {
          if (previous === undefined) return previous;
          const alreadyPresent = previous.pages.some((page) => page.items.some((item) => item.id === activity.data.id));
          const pages = previous.pages.map((page, index) => {
            const items = index === 0 && (!unreadOnly || activity.data.readAt === null)
              ? [activity.data, ...page.items]
              : page.items;
            return {
              ...page,
              items: items.filter((item, itemIndex) => items.findIndex((candidate) => candidate.id === item.id) === itemIndex),
              unreadCount: page.unreadCount + (index === 0 && activity.data.readAt === null && !alreadyPresent ? 1 : 0),
            };
          });
          return {
            ...previous,
            pages,
          };
        });
      }
      if (activity.data.readAt === null && !wasPresent) {
        updateCachedProjectUnreadCount(queryClient, projectId, (current) => current + 1);
      }
      if (soundsRef.current && activity.data.readAt === null && !wasPresent) {
        void playNotificationSound();
      }
      if (activity.data.kind === 'artifacts_available') {
        scheduleArtifactInvalidation();
      }
    };
    source.onmessage = handleMessage;
    source.addEventListener('activity.created', (message) => handleMessage(message as MessageEvent<string>));
    source.addEventListener('activity.read', (message) => handleMessage(message as MessageEvent<string>));
    source.addEventListener('artifact.created', (message) => handleMessage(message as MessageEvent<string>));
    source.addEventListener('artifact.updated', (message) => handleMessage(message as MessageEvent<string>));
    source.addEventListener('artifact.availability', (message) => handleMessage(message as MessageEvent<string>));
    source.addEventListener('artifact.counts', (message) => handleMessage(message as MessageEvent<string>));
    source.addEventListener('project.updated', (message) => handleMessage(message as MessageEvent<string>));
    source.addEventListener('terminal.updated', (message) => handleMessage(message as MessageEvent<string>));
    source.addEventListener('resync_required', (message) => handleMessage(message as MessageEvent<string>));
    return () => {
      if (projectInvalidationTimer !== null) clearTimeout(projectInvalidationTimer);
      if (artifactInvalidationTimer !== null) clearTimeout(artifactInvalidationTimer);
      source.close();
    };
  }, [enabled, projectId, queryClient]);
}

/** True when a mutation failed because the preferences version went stale. */
export function isVersionConflict(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'VERSION_CONFLICT';
}

// ---------------------------------------------------------------------------
// Typed endpoint helpers (no behavior beyond the contract)
// ---------------------------------------------------------------------------

export function fetchProjects(query?: string, signal?: AbortSignal): Promise<Project[]> {
  const path =
    query !== undefined && query.length > 0 ? `/projects?q=${encodeURIComponent(query)}` : '/projects';
  return apiFetch<unknown>(path, signal === undefined ? {} : { signal }).then((body) =>
    ProjectSchema.array().parse(body),
  );
}

/**
 * POST /projects — 201 Project, or 202 Operation whose `result` carries the
 * eventual Project. Polling uses the client's awaitOperation.
 */
export async function createProject(body: CreateProjectBody): Promise<Project> {
  const raw = await apiFetch<unknown>('/projects', {
    method: 'POST',
    body: CreateProjectBodySchema.parse(body),
    headers: { 'idempotency-key': crypto.randomUUID() },
  });
  const operation = OperationSchema.safeParse(raw);
  if (operation.success) {
    const finished = await awaitOperation(operation.data.id);
    const result = finished.result as Record<string, unknown> | null;
    const candidate =
      result !== null && typeof result === 'object' && 'project' in result ? result['project'] : result;
    return ProjectSchema.parse(candidate);
  }
  return ProjectSchema.parse(raw);
}

function parseProjectDetail(body: Record<string, unknown>): ProjectDetail {
  const project = ProjectSchema.parse('project' in body ? body['project'] : body);
  const terminals = TerminalSchema.array().parse('terminals' in body ? body['terminals'] : []);
  return { project, terminals };
}

/** POST /projects/:id/open — resumes the workspace, updates lastOpenedAt. */
export async function openProject(projectId: string): Promise<ProjectDetail> {
  const body = await apiFetch<Record<string, unknown>>(`/projects/${encodeURIComponent(projectId)}/open`, {
    method: 'POST',
  });
  return parseProjectDetail(body ?? {});
}

/** PATCH /projects/:id {name?, selectedTerminalId?} → Project. */
export function patchProject(projectId: string, body: PatchProjectBody): Promise<Project> {
  return apiFetch<unknown>(`/projects/${encodeURIComponent(projectId)}`, {
    method: 'PATCH',
    body: PatchProjectBodySchema.parse(body),
  }).then((body) => ProjectSchema.parse(body));
}

/**
 * DELETE /projects/:id?confirmedStop=true → 202 Operation. The query flag is
 * the explicit confirmation; without it the server answers 409 while a
 * terminal is active.
 */
export function deleteProject(projectId: string, confirmedStop: boolean): Promise<Operation> {
  const suffix = confirmedStop ? '?confirmedStop=true' : '';
  return apiFetch<unknown>(`/projects/${encodeURIComponent(projectId)}${suffix}`, {
    method: 'DELETE',
  }).then((body) => OperationSchema.parse(body));
}

export function fetchDirectories(hostId: string, path: string): Promise<DirectoryListing> {
  return apiFetch<unknown>(
    `/hosts/${encodeURIComponent(hostId)}/directories?path=${encodeURIComponent(path)}`,
  ).then((body) => DirectoryListingSchema.parse(body));
}

export function probeDirectory(hostId: string, path: string): Promise<DirectoryProbe> {
  return apiFetch<unknown>(`/hosts/${encodeURIComponent(hostId)}/probe-directory`, {
    method: 'POST',
    body: { path },
  }).then((body) => DirectoryProbeSchema.parse(body));
}

/** PATCH /projects/:id/terminals/:tid {name?, fontPx?} → Terminal. */
export function patchTerminal(
  projectId: string,
  terminalId: string,
  body: PatchTerminalBody,
): Promise<Terminal> {
  return apiFetch<unknown>(
    `/projects/${encodeURIComponent(projectId)}/terminals/${encodeURIComponent(terminalId)}`,
    { method: 'PATCH', body: PatchTerminalBodySchema.parse(body) },
  ).then((body) => TerminalSchema.parse(body));
}

/** POST …/stop or …/restart with {confirmed:true} → 202 Operation. */
async function confirmedTerminalAction(
  projectId: string,
  terminalId: string,
  action: 'stop' | 'restart',
): Promise<Operation> {
  return apiFetch<unknown>(
    `/projects/${encodeURIComponent(projectId)}/terminals/${encodeURIComponent(terminalId)}/${action}`,
    {
      method: 'POST',
      body: ConfirmedBodySchema.parse({ confirmed: true }),
      // The contract requires Idempotency-Key on create and restart.
      headers: action === 'restart' ? { 'idempotency-key': crypto.randomUUID() } : {},
    },
  ).then((body) => OperationSchema.parse(body));
}

export function stopTerminal(projectId: string, terminalId: string): Promise<Operation> {
  return confirmedTerminalAction(projectId, terminalId, 'stop');
}

export function restartTerminal(projectId: string, terminalId: string): Promise<Operation> {
  return confirmedTerminalAction(projectId, terminalId, 'restart');
}

/** DELETE …/terminals/:tid?confirmedStop=true → 202 Operation. */
export function deleteTerminal(projectId: string, terminalId: string): Promise<Operation> {
  return apiFetch<unknown>(
    `/projects/${encodeURIComponent(projectId)}/terminals/${encodeURIComponent(terminalId)}?confirmedStop=true`,
    { method: 'DELETE' },
  ).then((body) => OperationSchema.parse(body));
}

export function fetchPreferences(): Promise<Preferences> {
  return apiFetch<unknown>('/preferences').then((body) => PreferencesSchema.parse(body));
}

/** PATCH /preferences {sounds?, pushEnabled?, version} → authoritative state. */
export function patchPreferences(body: PreferencesPatch): Promise<Preferences> {
  return apiFetch<unknown>('/preferences', {
    method: 'PATCH',
    body: PreferencesPatchSchema.parse(body),
  }).then((body) => PreferencesSchema.parse(body));
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/** GET /auth/session — null when unauthenticated (never triggers the redirect). */
export function useSession() {
  return useQuery({ queryKey: sessionKey, queryFn: fetchSession, staleTime: Infinity });
}

export function useHosts() {
  return useQuery({ queryKey: hostKeys.all, queryFn: () => listHosts() });
}

export function useProjects(query?: string) {
  return useQuery({
    queryKey: projectKeys.list(query),
    queryFn: ({ signal }) => fetchProjects(query, signal),
  });
}

/** GET /projects/:id → {project, terminals}; disabled until an id exists. */
export function useProject(projectId: string | null) {
  return useQuery({
    queryKey: projectKeys.detail(projectId ?? ''),
    queryFn: ({ signal }) => fetchProjectDetail(projectId as string, signal),
    enabled: projectId !== null,
  });
}

export function useDirectories(hostId: string | null, path: string, enabled: boolean) {
  return useQuery({
    queryKey: hostKeys.directories(hostId ?? '', path),
    queryFn: () => fetchDirectories(hostId as string, path),
    enabled: enabled && hostId !== null && path.length > 0,
  });
}

export function useProbeDirectory(hostId: string | null, path: string, enabled: boolean) {
  return useQuery({
    queryKey: hostKeys.probe(hostId ?? '', path),
    queryFn: () => probeDirectory(hostId as string, path),
    enabled: enabled && hostId !== null && path.length > 0,
  });
}

export function usePreferences() {
  return useQuery({ queryKey: preferencesKey, queryFn: fetchPreferences });
}

// ---------------------------------------------------------------------------
// Mutations — project mutations invalidate the lists and the project;
// terminal mutations invalidate the project's terminals
// ---------------------------------------------------------------------------

export function useCreateProject() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: createProject,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: projectKeys.all });
    },
  });
}

export function useOpenProject() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (projectId: string) => openProject(projectId),
    onSuccess: (detail: ProjectDetail) => {
      queryClient.setQueryData(projectKeys.detail(detail.project.id), detail);
      // Detail comes from the open response; refresh only list summaries.
      void queryClient.invalidateQueries({ queryKey: projectKeys.list() });
    },
  });
}

export function useUpdateProject() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ projectId, body }: { projectId: string; body: PatchProjectBody }) =>
      patchProject(projectId, body),
    onSuccess: (project: Project) => {
      queryClient.setQueryData(projectKeys.detail(project.id), (previous: ProjectDetail | undefined) =>
        previous === undefined ? previous : { project, terminals: previous.terminals },
      );
      // The PATCH response already updated the detail cache; refresh only
      // list summaries instead of invalidating every project-scoped query.
      void queryClient.invalidateQueries({ queryKey: projectKeys.list() });
    },
  });
}

/** Polls the 202 Operation so the caller can show real progress, not fake done. */
export function useDeleteProject(confirmedStop: boolean) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (projectId: string) => {
      const operation = await deleteProject(projectId, confirmedStop);
      return awaitOperation(operation.id);
    },
    onSuccess: (_operation: Operation, projectId: string) => {
      queryClient.removeQueries({ queryKey: projectKeys.detail(projectId) });
      void queryClient.invalidateQueries({ queryKey: projectKeys.all });
    },
  });
}

export interface CreateTerminalVars {
  projectId: string;
  body: CreateTerminalBody;
}

export function useCreateTerminal() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ projectId, body }: CreateTerminalVars) => {
      const operation = await createTerminalRequest(projectId, body);
      const finished = await awaitOperation(operation.id, { timeoutMs: 60_000 });
      return extractTerminal(finished.result);
    },
    onSuccess: (terminal: Terminal) => {
      // Append the created terminal to cached detail immediately; the
      // selection PATCH response and coalesced SSE events keep it current
      // without a duplicate detail refetch from this mutation.
      queryClient.setQueryData<ProjectDetail>(projectKeys.detail(terminal.projectId), (previous) => {
        if (previous === undefined) return previous;
        const exists = previous.terminals.some((candidate) => candidate.id === terminal.id);
        const terminals = exists
          ? previous.terminals.map((candidate) => (candidate.id === terminal.id ? terminal : candidate))
          : [...previous.terminals, terminal];
        return { ...previous, terminals };
      });
      void queryClient.invalidateQueries({ queryKey: projectKeys.list() });
    },
  });
}

export interface TerminalVars {
  projectId: string;
  terminalId: string;
}

function useInvalidateProjectTerminals() {
  const queryClient = useQueryClient();
  return (projectId: string) => {
    void queryClient.invalidateQueries({ queryKey: projectKeys.detail(projectId) });
    void queryClient.invalidateQueries({ queryKey: projectKeys.list() });
  };
}

export function useUpdateTerminal() {
  const invalidate = useInvalidateProjectTerminals();
  return useMutation({
    mutationFn: ({ projectId, terminalId, body }: TerminalVars & { body: PatchTerminalBody }) =>
      patchTerminal(projectId, terminalId, body),
    onSuccess: (terminal: Terminal) => {
      invalidate(terminal.projectId);
    },
  });
}

export function useStopTerminal() {
  const invalidate = useInvalidateProjectTerminals();
  return useMutation({
    mutationFn: async ({ projectId, terminalId }: TerminalVars) => {
      const operation = await stopTerminal(projectId, terminalId);
      return awaitOperation(operation.id);
    },
    onSuccess: (_operation: Operation, vars: TerminalVars) => {
      invalidate(vars.projectId);
    },
  });
}

export function useRestartTerminal() {
  const invalidate = useInvalidateProjectTerminals();
  return useMutation({
    mutationFn: async ({ projectId, terminalId }: TerminalVars) => {
      const operation = await restartTerminal(projectId, terminalId);
      return awaitOperation(operation.id);
    },
    onSuccess: (_operation: Operation, vars: TerminalVars) => {
      invalidate(vars.projectId);
    },
  });
}

export function useDeleteTerminal() {
  const invalidate = useInvalidateProjectTerminals();
  return useMutation({
    mutationFn: async ({ projectId, terminalId }: TerminalVars) => {
      const operation = await deleteTerminal(projectId, terminalId);
      return awaitOperation(operation.id);
    },
    onSuccess: (_operation: Operation, vars: TerminalVars) => {
      invalidate(vars.projectId);
    },
  });
}

export function useUpdatePreferences() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: patchPreferences,
    onSuccess: (preferences: Preferences) => {
      queryClient.setQueryData(preferencesKey, preferences);
    },
    onError: (error: unknown) => {
      // VERSION_CONFLICT (and any other server failure): drop optimistic
      // assumptions and refetch the authoritative settings + version.
      if (error instanceof ApiError) {
        void queryClient.invalidateQueries({ queryKey: preferencesKey });
      }
    },
  });
}

export const pushKeys = {
  publicKey: ['push', 'public-key'] as const,
  subscriptions: ['push', 'subscriptions'] as const,
};

export function usePushPublicKey(enabled = true) {
  return useQuery({
    queryKey: pushKeys.publicKey,
    queryFn: fetchPushPublicKey,
    enabled,
  });
}

export function usePushSubscriptions(enabled = true) {
  return useQuery({
    queryKey: pushKeys.subscriptions,
    queryFn: listPushSubscriptions,
    enabled,
  });
}

export function useCreatePushSubscription() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: PushSubscriptionBody) => createPushSubscriptionRequest(body),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: pushKeys.subscriptions });
    },
  });
}

export function useDeletePushSubscription() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => deletePushSubscriptionRequest(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: pushKeys.subscriptions });
    },
  });
}

export type { SessionResponse };
