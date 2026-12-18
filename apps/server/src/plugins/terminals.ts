/**
 * G1 terminal REST (metadata only — no process spawning here).
 *
 * `POST /api/v1/projects/:id/terminals` accepts ONLY
 * `{name, directory:{mode:'root'}, launch:{runtime:'shell'}}`. Every other
 * directory mode or runtime is an honest 422 VALIDATION_ERROR stating the
 * capability is not supported in this gate — never a fake success. The row is
 * created with desired_state 'running'; the terminal manager (separate
 * module) creates the tmux session lazily on first attach, which is the
 * agreed G1 seam.
 *
 * `GET /api/v1/projects/:id/terminals/:tid` returns the terminal scoped to
 * the project: a terminal of another project is TERMINAL_NOT_FOUND here.
 */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { projects as projectsTable, terminals as terminalsTable } from '@workdeck/database';
import {
  CreateTerminalBodySchema,
  ERROR_CODES,
  TMUX_SESSION_PREFIX,
  WORKDECK_API_VERSION,
  type Terminal,
} from '@workdeck/shared';
import { AppError } from '../errors.js';
import type { ServerDatabase } from '../db.js';
import { toTerminalDTO } from '../serialize.js';
import { requireAuth } from './auth.js';

/** Zod issue path → safe `field` for the error body. */
function validationField(issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey> }>): string | undefined {
  const first = issues[0];
  if (first === undefined) return undefined;
  return first.path.map(String).join('.') || undefined;
}

const G1_UNSUPPORTED_STATUS = 422; // VALIDATION_ERROR at 422: honest absence

export const terminalsPlugin: FastifyPluginAsync<ServerDatabase> = async (fastify, options) => {
  const apiPrefix = `/api/${WORKDECK_API_VERSION}`;

  function requireProject(id: string) {
    const project = options.db.select().from(projectsTable).where(eq(projectsTable.id, id)).get();
    if (project === undefined) {
      throw new AppError(ERROR_CODES.PROJECT_NOT_FOUND, 'Project not found.');
    }
    return project;
  }

  function terminalUnread(terminalId: string): number {
    return (
      options.sqlite
        .prepare(`SELECT COUNT(*) AS c FROM activity WHERE terminal_id = ? AND read_at IS NULL`)
        .get(terminalId) as { c: number }
    ).c;
  }

  fastify.post(
    `${apiPrefix}/projects/:id/terminals`,
    { preHandler: requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const project = requireProject(id);

      const parsed = CreateTerminalBodySchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid terminal request body.', {
          field: validationField(parsed.error.issues),
          details: parsed.error.flatten().fieldErrors,
        });
      }
      const body = parsed.data;

      // G1 scope: root-directory shell terminals only. Anything else is an
      // explicit, honest rejection — no partial simulation.
      if (body.directory.mode !== 'root') {
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          `Directory mode '${body.directory.mode}' is not supported in this gate; only {"mode":"root"} is available.`,
          { field: 'directory.mode', status: G1_UNSUPPORTED_STATUS },
        );
      }
      if (body.launch.runtime !== 'shell') {
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          `Runtime '${body.launch.runtime}' is not supported in this gate; only the shell runtime is available.`,
          { field: 'launch.runtime', status: G1_UNSUPPORTED_STATUS },
        );
      }

      const now = new Date().toISOString();
      const terminalId = randomUUID();
      options.db
        .insert(terminalsTable)
        .values({
          id: terminalId,
          projectId: project.id,
          name: body.name,
          directoryMode: 'root',
          cwd: project.rootPath,
          branch: null,
          baseRef: null,
          runtime: 'shell',
          tmuxSessionName: `${TMUX_SESSION_PREFIX}${terminalId}`,
          fontPx: 14,
          desiredState: 'running',
          lifecycle: 'active',
          createdAt: now,
          updatedAt: now,
        })
        .run();

      const row = options.db
        .select()
        .from(terminalsTable)
        .where(eq(terminalsTable.id, terminalId))
        .get();
      if (row === undefined) {
        throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Terminal could not be persisted.');
      }
      reply.code(201);
      return toTerminalDTO(row, { unreadCount: terminalUnread(row.id) });
    },
  );

  fastify.get(
    `${apiPrefix}/projects/:id/terminals/:tid`,
    { preHandler: requireAuth },
    async (request): Promise<Terminal> => {
      const { id, tid } = request.params as { id: string; tid: string };
      requireProject(id);
      const row = options.db
        .select()
        .from(terminalsTable)
        .where(eq(terminalsTable.id, tid))
        .get();
      if (row === undefined || row.projectId !== id) {
        // A terminal of another project is indistinguishable from a missing
        // one — TERMINAL_NOT_FOUND, no cross-project probing.
        throw new AppError(ERROR_CODES.TERMINAL_NOT_FOUND, 'Terminal not found.');
      }
      return toTerminalDTO(row, { unreadCount: terminalUnread(row.id) });
    },
  );
};
