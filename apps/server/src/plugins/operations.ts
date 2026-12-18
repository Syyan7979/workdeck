/**
 * G1 operations: `GET /api/v1/operations/:id` — polling endpoint for the
 * 202 Operation envelope returned by create endpoints (reference contract:
 * a succeeded operation carries the created resource in `result`).
 *
 * G1 create_terminal is synchronous, so operations are recorded as
 * 'succeeded' at creation; `result` is re-read live from the database so
 * polled state is fresh, never a stale snapshot. Failed operations carry the
 * stored safe error. Unknown ids → 404 OPERATION_NOT_FOUND.
 */
import { eq } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { operations as operationsTable, terminals as terminalsTable } from '@workdeck/database';
import { ERROR_CODES, WORKDECK_API_VERSION, type Operation, type Terminal } from '@workdeck/shared';
import { AppError } from '../errors.js';
import type { ServerDatabase } from '../db.js';
import { toOperationDTO, toTerminalDTO } from '../serialize.js';
import { requireAuth } from './auth.js';

/** Live terminal DTO by id, or undefined when the row is gone. */
export function loadTerminalDTO(database: ServerDatabase, terminalId: string | null): Terminal | undefined {
  if (terminalId === null) return undefined;
  const row = database.db
    .select()
    .from(terminalsTable)
    .where(eq(terminalsTable.id, terminalId))
    .get();
  if (row === undefined) return undefined;
  const unreadCount = (
    database.sqlite
      .prepare(`SELECT COUNT(*) AS c FROM activity WHERE terminal_id = ? AND read_at IS NULL`)
      .get(row.id) as { c: number }
  ).c;
  return toTerminalDTO(row, { unreadCount });
}

export const operationsPlugin: FastifyPluginAsync<ServerDatabase> = async (fastify, options) => {
  fastify.get(
    `/api/${WORKDECK_API_VERSION}/operations/:id`,
    { preHandler: requireAuth },
    async (request): Promise<Operation> => {
      const { id } = request.params as { id: string };
      const row = options.db.select().from(operationsTable).where(eq(operationsTable.id, id)).get();
      if (row === undefined) {
        throw new AppError(ERROR_CODES.OPERATION_NOT_FOUND, 'Operation not found.');
      }
      return toOperationDTO(row, loadTerminalDTO(options, row.resultRef));
    },
  );
};
