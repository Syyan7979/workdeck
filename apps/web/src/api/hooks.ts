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
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import {
  ConfirmedBodySchema,
  ActivitySchema,
  CreateProjectBodySchema,
  OperationSchema,
  PatchProjectBodySchema,
  PatchTerminalBodySchema,
  PreferencesPatchSchema,
  ProjectSchema,
  TerminalSchema,
  type CreateProjectBody,
  type CreateTerminalBody,
  type Operation,
  type PatchProjectBody,
  type PatchTerminalBody,
  type PreferencesPatch,
  type Project,
  type Terminal,
  type Activity,
  SseEventSchema,
} from '@workdeck/shared';
import {
  ApiError,
  apiFetch,
  awaitOperation,
  createTerminal as createTerminalRequest,
  extractTerminal,
  fetchProjectDetail,
  fetchSession,
  listHosts,
  type SessionResponse,
} from './client';
import { createHostConnection, answerHostChallenge, deleteHostConnection, browseHostDraft, probeHostDraft, fetchBranches, planWorktree } from './client';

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

export async function fetchActivity(projectId: string, unread = false): Promise<ActivityPage> {
  const body = await apiFetch<unknown>(
    `/projects/${encodeURIComponent(projectId)}/activity?unread=${unread}&limit=50`,
  );
  return ActivityPageSchema.parse(body);
}

export function useActivity(projectId: string | null, unread: boolean) {
  return useQuery({
    queryKey: activityKey(projectId ?? '', unread),
    queryFn: () => fetchActivity(projectId as string, unread),
    enabled: projectId !== null,
  });
}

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
        queryClient.setQueryData<ActivityPage>(activityKey(projectId, unread), (previous) => {
          if (previous === undefined) return previous;
          const old = previous.items.find((item) => item.id === eventId);
          const updated = activity ?? (old === undefined ? null : { ...old, readAt: new Date().toISOString() });
          if (updated === null) return previous;
          const wasUnread = old?.readAt === null;
          return {
            ...previous,
            items: previous.items.map((item) => item.id === eventId ? updated : item)
              .filter((item) => !unread || item.readAt === null),
            unreadCount: Math.max(0, previous.unreadCount - (wasUnread ? 1 : 0)),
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

/** Keep activity metadata live; EventSource uses same-origin cookies by default. */
export function useActivityEvents(projectId: string | null, enabled: boolean) {
  const queryClient = useQueryClient();
  React.useEffect(() => {
    if (projectId === null || !enabled) return;
    const source = new EventSource('/api/v1/events', { withCredentials: true });
    const handleMessage = (message: MessageEvent<string>) => {
      let raw: unknown;
      try { raw = JSON.parse(message.data) as unknown; } catch { raw = undefined; }
      if (message.type === 'resync_required' || message.data === 'resync_required' ||
        (typeof raw === 'object' && raw !== null && 'type' in raw && raw.type === 'resync_required')) {
        void queryClient.invalidateQueries({ queryKey: ['projects', projectId, 'activity'] });
        void queryClient.invalidateQueries({ queryKey: projectKeys.detail(projectId) });
        return;
      }
      const parsed = SseEventSchema.safeParse(raw);
      if (!parsed.success || parsed.data.projectId !== projectId) return;
      if (parsed.data.type === 'activity.read') {
        const readActivity = ActivitySchema.safeParse(parsed.data.payload);
        if (!readActivity.success || readActivity.data.projectId !== projectId) {
          void queryClient.invalidateQueries({ queryKey: ['projects', projectId, 'activity'] });
          return;
        }
        for (const unreadOnly of [false, true]) {
          queryClient.setQueryData<ActivityPage>(activityKey(projectId, unreadOnly), (previous) => {
            if (previous === undefined) return previous;
            const wasUnread = previous.items.some((item) => item.id === readActivity.data.id && item.readAt === null);
            return {
              ...previous,
              items: previous.items.map((item) => item.id === readActivity.data.id ? readActivity.data : item)
                .filter((item) => !unreadOnly || item.readAt === null),
              unreadCount: Math.max(0, previous.unreadCount - (wasUnread ? 1 : 0)),
            };
          });
        }
        void queryClient.invalidateQueries({ queryKey: projectKeys.detail(projectId) });
        return;
      }
      if (parsed.data.type !== 'activity.created') return;
      const activity = ActivitySchema.safeParse(parsed.data.payload);
      if (!activity.success || activity.data.projectId !== projectId) return;
      for (const unreadOnly of [false, true]) {
        queryClient.setQueryData<ActivityPage>(activityKey(projectId, unreadOnly), (previous) => {
          if (previous === undefined) return previous;
          const alreadyPresent = previous.items.some((item) => item.id === activity.data.id);
          const items = unreadOnly
            ? activity.data.readAt === null ? [activity.data, ...previous.items] : previous.items
            : [activity.data, ...previous.items];
          return {
            ...previous,
            items: items.filter((item, index) => items.findIndex((candidate) => candidate.id === item.id) === index),
            unreadCount: previous.unreadCount + (activity.data.readAt === null && !alreadyPresent ? 1 : 0),
          };
        });
      }
      void queryClient.invalidateQueries({ queryKey: projectKeys.detail(projectId) });
      void queryClient.invalidateQueries({ queryKey: projectKeys.list() });
    };
    source.onmessage = handleMessage;
    source.addEventListener('activity.created', (message) => handleMessage(message as MessageEvent<string>));
    source.addEventListener('activity.read', (message) => handleMessage(message as MessageEvent<string>));
    source.addEventListener('resync_required', (message) => handleMessage(message as MessageEvent<string>));
    return () => source.close();
  }, [enabled, projectId, queryClient]);
}

/** True when a mutation failed because the preferences version went stale. */
export function isVersionConflict(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'VERSION_CONFLICT';
}

// ---------------------------------------------------------------------------
// Typed endpoint helpers (no behavior beyond the contract)
// ---------------------------------------------------------------------------

export function fetchProjects(query?: string): Promise<Project[]> {
  const path =
    query !== undefined && query.length > 0 ? `/projects?q=${encodeURIComponent(query)}` : '/projects';
  return apiFetch<unknown>(path).then((body) => ProjectSchema.array().parse(body));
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
  return useQuery({ queryKey: projectKeys.list(query), queryFn: () => fetchProjects(query) });
}

/** GET /projects/:id → {project, terminals}; disabled until an id exists. */
export function useProject(projectId: string | null) {
  return useQuery({
    queryKey: projectKeys.detail(projectId ?? ''),
    queryFn: () => fetchProjectDetail(projectId as string),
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
      void queryClient.invalidateQueries({ queryKey: projectKeys.all });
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
      void queryClient.invalidateQueries({ queryKey: projectKeys.all });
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
      void queryClient.invalidateQueries({ queryKey: projectKeys.detail(terminal.projectId) });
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

export type { SessionResponse };
