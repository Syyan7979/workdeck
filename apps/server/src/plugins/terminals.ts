/**
 * G1 terminal REST (metadata only — no process spawning here).
 *
 * `POST /api/v1/projects/:id/terminals` follows the reference contract:
 * it validates the body (G1 accepts ONLY
 * `{name, directory:{mode:'root'}, launch:{runtime:'shell'}}` — anything
 * else is an honest 422 VALIDATION_ERROR, never a fake success), then
 * creates the terminal row and its operation record in ONE SQLite
 * transaction and answers **202** with the shared Operation envelope
 * `{id, state, result}` where `result` is the created Terminal DTO.
 * Creation is synchronous in G1, so the operation is recorded 'succeeded'
 * immediately; the tmux session itself is created lazily on first attach
 * by the terminal manager (separate module, the agreed G1 seam).
 *
 * Idempotency-Key header (reference contract): the operations.idempotency_key
 * UNIQUE constraint backs replay — same key + same request fingerprint
 * returns the same operation with no new terminal; same key + different
 * fingerprint is 409 IDEMPOTENCY_CONFLICT. Without a key one is generated.
 *
 * `GET /api/v1/projects/:id/terminals/:tid` returns the terminal scoped to
 * the project: a terminal of another project is TERMINAL_NOT_FOUND here.
 */
import { createHash, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { operations as operationsTable, projects as projectsTable, terminals as terminalsTable } from '@workdeck/database';
import {
  CreateTerminalBodySchema,
  ERROR_CODES,
  TMUX_SESSION_PREFIX,
  WORKDECK_API_VERSION,
  type CreateTerminalBody,
  type Operation,
  type Terminal,
} from '@workdeck/shared';
import { AppError } from '../errors.js';
import type { ServerDatabase } from '../db.js';
import { toOperationDTO } from '../serialize.js';
import { requireAuth } from './auth.js';
import { loadTerminalDTO } from './operations.js';

/** Zod issue path → safe `field` for the error body. */
function validationField(issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey> }>): string | undefined {
  const first = issues[0];
  if (first === undefined) return undefined;
  return first.path.map(String).join('.') || undefined;
}

const G1_UNSUPPORTED_STATUS = 422; // VALIDATION_ERROR at 422: honest absence
const CREATE_TERMINAL_OPERATION_TYPE = 'create_terminal';
const IDEMPOTENCY_KEY_HEADER = 'idempotency-key';

/** Deterministic JSON serialization: recursively sorted object keys. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([keyA], [keyB]) => (keyA < keyB ? -1 : keyA > keyB ? 1 : 0))
    .map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`);
  return `{${entries.join(',')}}`;
}

/** sha256 of the canonicalized validated request, scoped to the project. */
function requestFingerprint(projectId: string, body: CreateTerminalBody): string {
  return createHash('sha256')
    .update(canonicalJson({ projectId, body }))
    .digest('hex');
}

function readIdempotencyKey(headerValue: string | string[] | undefined): string {
  const key = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  return typeof key === 'string' && key.length > 0 ? key : randomUUID();
}

export const terminalsPlugin: FastifyPluginAsync<ServerDatabase> = async (fastify, options) => {
  const apiPrefix = `/api/${WORKDECK_API_VERSION}`;

  function requireProject(projectId: string) {
    const project = options.db
      .select()
      .from(projectsTable)
      .where(eq(projectsTable.id, projectId))
      .get();
    if (project === undefined) {
      throw new AppError(ERROR_CODES.PROJECT_NOT_FOUND, 'Project not found.');
    }
    return project;
  }

  function findOperationByIdempotencyKey(key: string) {
    return options.db
      .select()
      .from(operationsTable)
      .where(eq(operationsTable.idempotencyKey, key))
      .get();
  }

  /** Replay: the identical request already produced this operation. */
  function operationEnvelope(operationId: string): Operation {
    const row = options.db
      .select()
      .from(operationsTable)
      .where(eq(operationsTable.id, operationId))
      .get();
    if (row === undefined) {
      throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Operation could not be read back.');
    }
    return toOperationDTO(row, loadTerminalDTO(options, row.resultRef));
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

      const idempotencyKey = readIdempotencyKey(request.headers[IDEMPOTENCY_KEY_HEADER]);
      const fingerprint = requestFingerprint(project.id, body);

      // Idempotent replay: same key + same request → the SAME operation,
      // never a second terminal.
      const existing = findOperationByIdempotencyKey(idempotencyKey);
      if (existing !== undefined) {
        if (
          existing.operationType !== CREATE_TERMINAL_OPERATION_TYPE ||
          existing.requestFingerprint !== fingerprint
        ) {
          throw new AppError(
            ERROR_CODES.IDEMPOTENCY_CONFLICT,
            'This idempotency key was already used for a different request.',
          );
        }
        reply.code(202);
        return operationEnvelope(existing.id);
      }

      // One transaction: terminal inventory + completed operation record.
      const now = new Date().toISOString();
      const terminalId = randomUUID();
      const operationId = randomUUID();
      try {
        options.sqlite.transaction(() => {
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
          options.db
            .insert(operationsTable)
            .values({
              id: operationId,
              projectId: project.id,
              idempotencyKey,
              operationType: CREATE_TERMINAL_OPERATION_TYPE,
              requestFingerprint: fingerprint,
              state: 'succeeded',
              resultRef: terminalId,
              createdAt: now,
              updatedAt: now,
            })
            .run();
        })();
      } catch (error) {
        // A concurrent identical request won the UNIQUE race: replay it.
        if (/operations\.idempotency_key/.test(String((error as Error).message))) {
          const raced = findOperationByIdempotencyKey(idempotencyKey);
          if (
            raced !== undefined &&
            raced.operationType === CREATE_TERMINAL_OPERATION_TYPE &&
            raced.requestFingerprint === fingerprint
          ) {
            reply.code(202);
            return operationEnvelope(raced.id);
          }
        }
        throw error;
      }

      reply.code(202);
      return operationEnvelope(operationId);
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
      const terminal = loadTerminalDTO(options, row.id);
      if (terminal === undefined) {
        throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Terminal could not be read back.');
      }
      return terminal;
    },
  );
};
