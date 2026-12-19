/**
 * G2 projects REST: create on the local host, list with optional search,
 * fetch a project with its terminals, patch (name/selection), open
 * (stamps last_opened_at) and confirmed delete.
 *
 * Creation validates with the @workdeck/shared `CreateProjectBody` schema,
 * requires an absolute `rootPath` that exists as a directory on the backend
 * host and stores its fs.realpath (no symlink games). The git probe is real
 * and cheap: two `git -C <root> rev-parse` calls, best-effort; a missing git
 * binary is reported as `git.available=false`, never as an error.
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
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { and, asc, desc, eq } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import {
  activity as activityTable,
  artifactRoots as artifactRootsTable,
  artifacts as artifactsTable,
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
import type { Project as ProjectRow, Terminal as TerminalRow } from '@workdeck/database';
import { AppError } from '../errors.js';
import type { ServerDatabase } from '../db.js';
import { performIdempotentOperation } from '../operation-runner.js';
import { toHostDTO, toProjectDTO, toTerminalDTO, type ProjectCounts } from '../serialize.js';
import { forgetProcessState } from '../terminal/observe.js';
import { TmuxManager } from '../terminal/manager.js';
import { requireAuth } from './auth.js';

const execFileAsync = promisify(execFile);

/** Zod issue path → safe `field` for the error body. */
function validationField(issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey> }>): string | undefined {
  const first = issues[0];
  if (first === undefined) return undefined;
  return first.path.map(String).join('.') || undefined;
}

// ---------------------------------------------------------------------------
// Real, cheap git probe (backend host)
// ---------------------------------------------------------------------------

async function execGit(root: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', root, ...args], {
    timeout: 5000,
    maxBuffer: 64 * 1024,
  });
  return stdout.trim();
}

export async function probeGit(root: string): Promise<GitInfo> {
  const git: GitInfo = {
    available: false,
    isRepo: false,
    currentBranch: null,
    head: null,
    worktreeEnabled: false,
    reason: 'worktree support arrives in G3',
  };

  let insideWorkTree: string;
  try {
    insideWorkTree = await execGit(root, ['rev-parse', '--is-inside-work-tree']);
  } catch (error) {
    // ENOENT → git binary absent (available=false); any other failure means
    // git is present but the probe failed (not a repo, permissions, …).
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      git.available = true;
    }
    return git;
  }

  git.available = true;
  if (insideWorkTree !== 'true') return git;
  git.isRepo = true;

  try {
    const branch = await execGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
    git.currentBranch = branch === '' || branch === 'HEAD' ? null : branch;
  } catch {
    // Detached or unborn HEAD: observed as null, never fabricated.
  }
  try {
    git.head = await execGit(root, ['rev-parse', '--verify', 'HEAD']);
  } catch {
    git.head = null; // unborn HEAD
  }
  return git;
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
}

export const projectsPlugin: FastifyPluginAsync<ProjectsPluginOptions> = async (fastify, options) => {
  const apiPrefix = `/api/${WORKDECK_API_VERSION}`;
  const hostDTO = toHostDTO(options.localHost, 'connected');

  /** Project row → DTO with live git probe and real counts. */
  async function toProjectDTOFull(row: ProjectRow): Promise<Project> {
    const git = await probeGit(row.rootPath);
    return toProjectDTO(row, hostDTO, git, projectCountsOf(options, row.id));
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
    if (connectionId !== options.localHost.id) {
      // G1 supports the local host only — honest absence, no fake SSH.
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'Only the local host connection is supported in this release.',
        { field: 'connectionId' },
      );
    }
    if (!path.isAbsolute(rootPath)) {
      throw new AppError(ERROR_CODES.INVALID_PATH, 'rootPath must be an absolute path.', {
        field: 'rootPath',
      });
    }
    let stat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      stat = await fs.stat(rootPath);
    } catch {
      throw new AppError(ERROR_CODES.INVALID_PATH, 'rootPath does not exist on the host.', {
        field: 'rootPath',
      });
    }
    if (!stat.isDirectory()) {
      throw new AppError(ERROR_CODES.INVALID_PATH, 'rootPath is not a directory.', {
        field: 'rootPath',
      });
    }
    let canonicalRoot: string;
    try {
      canonicalRoot = await fs.realpath(rootPath);
    } catch {
      throw new AppError(ERROR_CODES.INVALID_PATH, 'rootPath cannot be resolved on the host.', {
        field: 'rootPath',
      });
    }

    const now = new Date().toISOString();
    const id = randomUUID();
    options.db
      .insert(projectsTable)
      .values({
        id,
        hostId: options.localHost.id,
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
    reply.code(201);
    return toProjectDTOFull(row);
  });

  fastify.get(`${apiPrefix}/projects`, { preHandler: requireAuth }, async (request) => {
    const query = request.query as { q?: string };
    const q = typeof query.q === 'string' ? query.q.trim().toLowerCase() : '';
    let rows = options.db.select().from(projectsTable).orderBy(desc(projectsTable.createdAt)).all();
    if (q !== '') {
      const matches = (value: string | null | undefined): boolean =>
        value !== null && value !== undefined && value.toLowerCase().includes(q);
      rows = rows.filter(
        (row) => matches(row.name) || matches(row.rootPath) || matches(options.localHost.label),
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
      return toProjectDTOFull(findProject(id));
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
        findProject(id);
        terminalRows.push(
          ...options.db.select().from(terminalsTable).where(eq(terminalsTable.projectId, id)).all(),
        );
        // Live check first: ANY live session without explicit confirmation
        // is 409 TERMINAL_ACTIVE — the client must confirm the stop.
        for (const terminal of terminalRows) {
          if (await options.manager.hasSession(id, terminal.id)) {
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
          await options.manager.killSession(id, terminal.id);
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
        }
      },
    });
  });
};
