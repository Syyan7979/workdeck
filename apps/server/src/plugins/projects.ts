/**
 * G2+G3 projects REST: create on the local host or (G3) through a ready
 * ssh host-connection draft — rootPath is validated ON THE TARGET (exists,
 * directory, realpath-canonical; remote targets via the TargetRunner) —
 * then list with optional search, fetch a project with its terminals,
 * patch (name/selection), open (stamps last_opened_at) and confirmed
 * delete.
 *
 * `DELETE /projects/:id?confirmedStop=true` follows the reference contract:
 * when any of the project's terminals has a LIVE tmux session and the flag
 * is absent the answer is 409 TERMINAL_ACTIVE; with confirmation each
 * managed session is killed (only Workdeck's own `wd-<projectId>` socket,
 * one `wd-t-<terminalId>` session per terminal) and the project's metadata
 * rows are deleted — NEVER any files, never another project's records.
 * The whole delete is an idempotent 202 Operation (replay returns the same
 * operation even after the rows are gone).
 */
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { and, asc, desc, eq } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import {
  activity as activityTable,
  artifactRoots as artifactRootsTable,
  artifacts as artifactsTable,
  hosts as hostsTable,
  projects as projectsTable,
  terminals as terminalsTable,
} from '@workdeck/database';
import {
  CreateProjectBodySchema,
  ERROR_CODES,
  PatchProjectBodySchema,
  TMUX_SOCKET_PREFIX,
  WORKDECK_API_VERSION,
  type GitInfo,
  type Project,
  type Terminal,
} from '@workdeck/shared';
import type { Host as HostRow, Project as ProjectRow, Terminal as TerminalRow } from '@workdeck/database';
import { AppError } from '../errors.js';
import type { ServerDatabase } from '../db.js';
import { performIdempotentOperation } from '../operation-runner.js';
import { toHostDTO, toProjectDTO, toTerminalDTO, type ProjectCounts } from '../serialize.js';
import { forgetProcessState } from '../terminal/observe.js';
import { TmuxManager } from '../terminal/manager.js';
import type { HostConnectionStore } from '../target/connection-drafts.js';
import { checkTargetDirectory, expandHomeWith } from '../target/fsops.js';
import { probeGitOnTarget } from '../target/git.js';
import { HostStatusCache, toSshHostDTO } from '../target/status.js';
import { targetHostOf } from '../target/runner.js';
import { inspectGit } from './git.js';
import { requireAuth } from './auth.js';

/** Zod issue path → safe `field` for the error body. */
function validationField(issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey> }>): string | undefined {
  const first = issues[0];
  if (first === undefined) return undefined;
  return first.path.map(String).join('.') || undefined;
}

// ---------------------------------------------------------------------------
// Real, cheap git probe (backend host) — the local special case of the
// target-side probe in src/target/git.ts; ssh hosts go through the runner.
// ---------------------------------------------------------------------------

const LOCAL_TARGET = { kind: 'local', hostname: null, port: null, username: null } as const;

export function probeGit(root: string): Promise<GitInfo> {
  return probeGitOnTarget(LOCAL_TARGET, '', root);
}

// ---------------------------------------------------------------------------
// Counts (real queries; no placeholder numbers)
// ---------------------------------------------------------------------------

function projectCountsOf(database: ServerDatabase, projectId: string): ProjectCounts {
  const { sqlite } = database;
  const count = (sql: string, ...args: string[]): number =>
    (sqlite.prepare(sql).get(...args) as { c: number }).c;
  return {
    terminalCount: count(
      `SELECT COUNT(*) AS c FROM terminals WHERE project_id = ?`,
      projectId,
    ),
    unreadCount: count(
      `SELECT COUNT(*) AS c FROM activity WHERE project_id = ? AND read_at IS NULL`,
      projectId,
    ),
    workingCount: count(
      `SELECT COUNT(*) AS c FROM activity WHERE project_id = ? AND read_at IS NULL AND kind = 'working'`,
      projectId,
    ),
    attentionCount: count(
      `SELECT COUNT(*) AS c FROM activity WHERE project_id = ? AND read_at IS NULL AND kind = 'attention'`,
      projectId,
    ),
  };
}

function terminalsOf(database: ServerDatabase, projectId: string): Terminal[] {
  const rows = database.db
    .select()
    .from(terminalsTable)
    .where(eq(terminalsTable.projectId, projectId))
    .orderBy(asc(terminalsTable.createdAt))
    .all();
  return rows.map((row) => toTerminalDTO(row, { unreadCount: terminalUnread(database, row.id) }));
}

function terminalUnread(database: ServerDatabase, terminalId: string): number {
  return (
    database.sqlite
      .prepare(`SELECT COUNT(*) AS c FROM activity WHERE terminal_id = ? AND read_at IS NULL`)
      .get(terminalId) as { c: number }
  ).c;
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export interface ProjectsPluginOptions extends ServerDatabase {
  /** Shared tmux session manager used by the confirmed project delete. */
  manager: TmuxManager;
  /** Draft host-connections (project create via a ready draft). */
  drafts: HostConnectionStore;
  /** Live per-host connection status (ssh host DTOs in listings). */
  hostStatus: HostStatusCache;
  /** Workdeck data dir (managed known_hosts lives there). */
  dataDir: string;
}

export const projectsPlugin: FastifyPluginAsync<ProjectsPluginOptions> = async (fastify, options) => {
  const apiPrefix = `/api/${WORKDECK_API_VERSION}`;

  function hostRowFor(project: ProjectRow): HostRow {
    if (project.hostId === options.localHost.id) return options.localHost;
    const row = options.db.select().from(hostsTable).where(eq(hostsTable.id, project.hostId)).get();
    if (row === undefined) {
      throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'The host row of this project is missing.');
    }
    return row;
  }

  /** Host label for the search filter (local row label or stored ssh label). */
  function hostLabelOf(project: ProjectRow): string {
    if (project.hostId === options.localHost.id) return options.localHost.label;
    return options.db
      .select({ label: hostsTable.label })
      .from(hostsTable)
      .where(eq(hostsTable.id, project.hostId))
      .get()?.label ?? '';
  }

  /** Project row → DTO with live target-side git probe and real counts. */
  async function toProjectDTOFull(row: ProjectRow): Promise<Project> {
    const hostRow = hostRowFor(row);
    const host =
      hostRow.kind === 'local'
        ? toHostDTO(hostRow, 'connected')
        : toSshHostDTO(hostRow, await options.hostStatus.statusOf(hostRow, options.dataDir));
    if (hostRow.kind === 'ssh' && !hostRow.workdeckAccessEnabled) {
      host.workdeckAccessEnabled = false;
    }
    const state =
      hostRow.kind === 'ssh' && !hostRow.workdeckAccessEnabled
        ? null
        : await inspectGit(targetHostOf(hostRow), options.dataDir, row.rootPath);
    const worktreeEnabled = state !== null && state.available && state.isRepo && state.head !== null;
    const git: GitInfo =
      state === null
        ? {
            available: false,
            isRepo: false,
            currentBranch: null,
            head: null,
            worktreeEnabled: false,
            reason: 'Workdeck access to the host is disabled.',
          }
        : {
            available: state.available,
            isRepo: state.isRepo,
            currentBranch: state.currentBranch,
            head: state.head,
            worktreeEnabled,
            ...(!state.available
              ? { reason: 'Git is not installed on the target.' }
              : !state.isRepo
                ? { reason: 'The session directory is not a Git repository.' }
                : state.head === null
                  ? { reason: 'The repository has no commit yet (unborn HEAD).' }
                  : {}),
          };
    return toProjectDTO(row, host, git, projectCountsOf(options, row.id));
  }

  function findProject(id: string): ProjectRow {
    const row = options.db.select().from(projectsTable).where(eq(projectsTable.id, id)).get();
    if (row === undefined) {
      throw new AppError(ERROR_CODES.PROJECT_NOT_FOUND, 'Project not found.');
    }
    return row;
  }

  fastify.post(`${apiPrefix}/projects`, { preHandler: requireAuth }, async (request, reply) => {
    const parsed = CreateProjectBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid project request body.', {
        field: validationField(parsed.error.issues),
        details: parsed.error.flatten().fieldErrors,
      });
    }

    const { name, connectionId, rootPath } = parsed.data;

    // The project's host: the local row (unchanged G2 behavior when
    // connectionId is the local host id) or a READY draft's host — the
    // local row for a local draft, the created ssh row for an ssh draft.
    let hostRow: HostRow = options.localHost;
    if (connectionId !== options.localHost.id) {
      const ready = options.drafts.getReadyDraft(request.user ?? '', connectionId);
      if (ready === null) {
        const draftState = options.drafts.findDraftState(request.user ?? '', connectionId);
        if (draftState !== null) {
          throw new AppError(
            ERROR_CODES.VALIDATION_ERROR,
            'Host connection draft is not ready; answer its pending challenges first.',
            { field: 'connectionId', status: 409 },
          );
        }
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          'connectionId must be the local host or a ready host-connection draft.',
          { field: 'connectionId' },
        );
      }
      hostRow = ready.hostRow;
    }

    // rootPath is validated ON THE TARGET: absolute (or `~`-expanded
    // against the target home), an existing directory, realpath-canonical.
    const home =
      hostRow.kind === 'local'
        ? os.homedir()
        : await options.hostStatus.homeOf(hostRow, options.dataDir);
    const requested = expandHomeWith(rootPath.trim(), home);
    if (!path.isAbsolute(requested)) {
      throw new AppError(ERROR_CODES.INVALID_PATH, 'rootPath must be an absolute path.', {
        field: 'rootPath',
      });
    }
    const check = await checkTargetDirectory(targetHostOf(hostRow), options.dataDir, requested);
    if (!check.exists) {
      throw new AppError(ERROR_CODES.INVALID_PATH, 'rootPath does not exist on the host.', {
        field: 'rootPath',
      });
    }
    if (!check.isDirectory) {
      throw new AppError(ERROR_CODES.INVALID_PATH, 'rootPath is not a directory.', {
        field: 'rootPath',
      });
    }
    if (check.canonicalPath === null) {
      throw new AppError(ERROR_CODES.INVALID_PATH, 'rootPath cannot be resolved on the host.', {
        field: 'rootPath',
      });
    }
    const canonicalRoot = check.canonicalPath;

    const now = new Date().toISOString();
    const id = randomUUID();
    options.db
      .insert(projectsTable)
      .values({
        id,
        hostId: hostRow.id,
        name,
        rootPath: canonicalRoot,
        tmuxNamespace: `${TMUX_SOCKET_PREFIX}${id}`,
        lifecycle: 'active',
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const row = options.db.select().from(projectsTable).where(eq(projectsTable.id, id)).get();
    if (row === undefined) {
      throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Project could not be persisted.');
    }
    const project = await toProjectDTOFull(row);
    // Two-device sync: publish safe changed fields (no host paths) on the
    // shared SSE stream so remote clients refetch the authoritative Project.
    fastify.activityPublisher.publishEvent('project.updated', id, {
      id,
      name: project.name,
      selectedTerminalId: project.selectedTerminalId,
      created: true,
    });
    reply.code(201);
    return project;
  });

  fastify.get(`${apiPrefix}/projects`, { preHandler: requireAuth }, async (request) => {
    const query = request.query as { q?: string };
    const q = typeof query.q === 'string' ? query.q.trim().toLowerCase() : '';
    let rows = options.db.select().from(projectsTable).orderBy(desc(projectsTable.createdAt)).all();
    if (q !== '') {
      const matches = (value: string | null | undefined): boolean =>
        value !== null && value !== undefined && value.toLowerCase().includes(q);
      rows = rows.filter(
        (row) => matches(row.name) || matches(row.rootPath) || matches(hostLabelOf(row)),
      );
    }
    return Promise.all(rows.map((row) => toProjectDTOFull(row)));
  });

  fastify.get(
    `${apiPrefix}/projects/:id`,
    { preHandler: requireAuth },
    async (request): Promise<{ project: Project; terminals: Terminal[] }> => {
      const { id } = request.params as { id: string };
      const row = findProject(id);
      return { project: await toProjectDTOFull(row), terminals: terminalsOf(options, id) };
    },
  );

  // -------------------------------------------------------------------------
  // PATCH /projects/:id — name and persisted terminal selection
  // -------------------------------------------------------------------------

  fastify.patch(
    `${apiPrefix}/projects/:id`,
    { preHandler: requireAuth },
    async (request): Promise<Project> => {
      const { id } = request.params as { id: string };
      findProject(id);

      const parsed = PatchProjectBodySchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid project patch body.', {
          field: validationField(parsed.error.issues),
          details: parsed.error.flatten().fieldErrors,
        });
      }
      const body = parsed.data;

      // selectedTerminalId must be a terminal of THIS project (or null).
      if (body.selectedTerminalId !== undefined && body.selectedTerminalId !== null) {
        const scoped = options.db
          .select({ id: terminalsTable.id })
          .from(terminalsTable)
          .where(
            and(eq(terminalsTable.id, body.selectedTerminalId), eq(terminalsTable.projectId, id)),
          )
          .get();
        if (scoped === undefined) {
          throw new AppError(
            ERROR_CODES.TERMINAL_NOT_FOUND,
            'selectedTerminalId is not a terminal of this project.',
            { field: 'selectedTerminalId' },
          );
        }
      }

      const now = new Date().toISOString();
      options.db
        .update(projectsTable)
        .set({
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.selectedTerminalId !== undefined
            ? { selectedTerminalId: body.selectedTerminalId }
            : {}),
          updatedAt: now,
        })
        .where(eq(projectsTable.id, id))
        .run();
      const project = await toProjectDTOFull(findProject(id));
      // Two-device sync: remote selection/name changes refetch the authoritative
      // Project; publish only safe changed fields (never host paths).
      fastify.activityPublisher.publishEvent('project.updated', id, {
        id,
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.selectedTerminalId !== undefined
          ? { selectedTerminalId: body.selectedTerminalId }
          : {}),
        updatedAt: now,
      });
      return project;
    },
  );

  // -------------------------------------------------------------------------
  // POST /projects/:id/open — stamps last_opened_at, returns the open shape
  // -------------------------------------------------------------------------

  fastify.post(
    `${apiPrefix}/projects/:id/open`,
    { preHandler: requireAuth },
    async (request): Promise<{ project: Project; terminals: Terminal[] }> => {
      const { id } = request.params as { id: string };
      findProject(id);
      const now = new Date().toISOString();
      options.db
        .update(projectsTable)
        .set({ lastOpenedAt: now })
        .where(eq(projectsTable.id, id))
        .run();
      // Same {project, terminals} shape as GET /projects/:id.
      return {
        project: await toProjectDTOFull(findProject(id)),
        terminals: terminalsOf(options, id),
      };
    },
  );

  // -------------------------------------------------------------------------
  // DELETE /projects/:id?confirmedStop=true — confirmed, idempotent 202
  // -------------------------------------------------------------------------

  fastify.delete(`${apiPrefix}/projects/:id`, { preHandler: requireAuth }, async (
    request,
    reply,
  ) => {
    const { id } = request.params as { id: string };
    const query = request.query as { confirmedStop?: string | string[] };
    const rawFlag = Array.isArray(query.confirmedStop) ? query.confirmedStop[0] : query.confirmedStop;
    const confirmedStop = rawFlag === 'true';

    const terminalRows: TerminalRow[] = [];
    return performIdempotentOperation(options, request, reply, {
      operationType: 'delete_project',
      fingerprintInput: { action: 'delete_project', projectId: id, confirmedStop },
      projectId: id,
      hostEffect: async () => {
        const project = findProject(id);
        const hostRow = options.db.select().from(hostsTable).where(eq(hostsTable.id, project.hostId)).get();
        if (!hostRow) throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Project host not found.');
        const host = targetHostOf(hostRow);
        terminalRows.push(
          ...options.db.select().from(terminalsTable).where(eq(terminalsTable.projectId, id)).all(),
        );
        // Live check first: ANY live session without explicit confirmation
        // is 409 TERMINAL_ACTIVE — the client must confirm the stop.
        for (const terminal of terminalRows) {
          const hasSession = host.kind === 'ssh'
            ? await options.manager.remoteHasSession(host, id, terminal.id)
            : await options.manager.hasSession(id, terminal.id);
          if (hasSession) {
            if (!confirmedStop) {
              throw new AppError(
                ERROR_CODES.TERMINAL_ACTIVE,
                'Project has a terminal with a live session; pass confirmedStop=true to stop and delete it.',
              );
            }
          }
        }
        // Confirmation (or nothing live): kill each managed session —
        // only Workdeck's own `wd-<projectId>` socket, the session named
        // per terminal; other tmux servers are never touched.
        for (const terminal of terminalRows) {
          if (host.kind === 'ssh') await options.manager.killRemoteSession(host, id, terminal.id);
          else await options.manager.killSession(id, terminal.id);
        }
      },
      commit: () => {
        // Metadata rows ONLY — never any files, never another project.
        options.db.delete(terminalsTable).where(eq(terminalsTable.projectId, id)).run();
        options.db.delete(activityTable).where(eq(activityTable.projectId, id)).run();
        // G4A registry tables reference projects by FK; they are empty in
        // G2 but must not block the delete when they gain rows later.
        options.db.delete(artifactRootsTable).where(eq(artifactRootsTable.projectId, id)).run();
        options.db.delete(artifactsTable).where(eq(artifactsTable.projectId, id)).run();
        options.db.delete(projectsTable).where(eq(projectsTable.id, id)).run();
        for (const terminal of terminalRows) {
          forgetProcessState(terminal.id);
          fastify.artifactRegistration.revokeTerminal(terminal.id);
        }
      },
    });
  });
};
