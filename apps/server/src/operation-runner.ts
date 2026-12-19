/**
 * Idempotent 202 Operation runner for the G2 lifecycle endpoints
 * (terminal stop/restart/delete, project delete).
 *
 * Semantics match the G1 create flow: the Idempotency-Key header (or a
 * generated key) is looked up in `operations` BEFORE any resource lookup, so
 * a replay of an already-applied delete still returns the same operation.
 * Same key + same fingerprint → replay; same key + different fingerprint →
 * 409 IDEMPOTENCY_CONFLICT. The host effect (tmux) runs first; the DB
 * effect and the operation row are then written in ONE transaction. A
 * concurrent identical request that wins the UNIQUE race is replayed.
 */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { operations as operationsTable } from '@workdeck/database';
import { ERROR_CODES, type Operation } from '@workdeck/shared';
import { AppError } from './errors.js';
import type { ServerDatabase } from './db.js';
import { fingerprintOf, IDEMPOTENCY_KEY_HEADER, readIdempotencyKey } from './idempotency.js';
import { toOperationDTO } from './serialize.js';
import { loadTerminalDTO } from './plugins/operations.js';

export interface IdempotentOperationPlan {
  /** Discriminator stored on the operation row and checked on replay. */
  operationType: string;
  /** Canonical-JSON value hashed into the request fingerprint. */
  fingerprintInput: unknown;
  /** Project the operation is scoped to (resultRef stays pollable). */
  projectId: string | null;
  /** Terminal id the result envelope re-reads live (when applicable). */
  resultRef?: string | null;
  /**
   * Real host effect (tmux kill/ensure) plus per-ID authorization, run
   * after the replay check and before the transaction. Throwing here (404,
   * 409 TERMINAL_ACTIVE, …) leaves no operation row, so the client can
   * legitimately retry with different flags.
   */
  hostEffect?: () => Promise<void>;
  /** DB effect run inside the same transaction as the operation row insert. */
  commit?: (now: string) => void;
}

/** Replay: re-read the operation and its live terminal result. */
function operationEnvelope(database: ServerDatabase, operationId: string): Operation {
  const row = database.db
    .select()
    .from(operationsTable)
    .where(eq(operationsTable.id, operationId))
    .get();
  if (row === undefined) {
    throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Operation could not be read back.');
  }
  return toOperationDTO(row, loadTerminalDTO(database, row.resultRef));
}

export async function performIdempotentOperation(
  database: ServerDatabase,
  request: FastifyRequest,
  reply: FastifyReply,
  plan: IdempotentOperationPlan,
): Promise<Operation> {
  const idempotencyKey = readIdempotencyKey(request.headers[IDEMPOTENCY_KEY_HEADER]);
  const fingerprint = fingerprintOf(plan.fingerprintInput);

  const existing = database.db
    .select()
    .from(operationsTable)
    .where(eq(operationsTable.idempotencyKey, idempotencyKey))
    .get();
  if (existing !== undefined) {
    if (existing.operationType !== plan.operationType || existing.requestFingerprint !== fingerprint) {
      throw new AppError(
        ERROR_CODES.IDEMPOTENCY_CONFLICT,
        'This idempotency key was already used for a different request.',
      );
    }
    reply.code(202);
    return operationEnvelope(database, existing.id);
  }

  // Real host effect (kill/ensure + authorization) before the DB writes.
  if (plan.hostEffect !== undefined) {
    await plan.hostEffect();
  }

  const now = new Date().toISOString();
  const operationId = randomUUID();
  try {
    database.sqlite.transaction(() => {
      if (plan.commit !== undefined) plan.commit(now);
      database.db
        .insert(operationsTable)
        .values({
          id: operationId,
          projectId: plan.projectId,
          idempotencyKey,
          operationType: plan.operationType,
          requestFingerprint: fingerprint,
          state: 'succeeded',
          resultRef: plan.resultRef ?? null,
          createdAt: now,
          updatedAt: now,
        })
        .run();
    })();
  } catch (error) {
    // A concurrent identical request won the UNIQUE race: replay it.
    if (/operations\.idempotency_key/.test(String((error as Error).message))) {
      const raced = database.db
        .select()
        .from(operationsTable)
        .where(eq(operationsTable.idempotencyKey, idempotencyKey))
        .get();
      if (
        raced !== undefined &&
        raced.operationType === plan.operationType &&
        raced.requestFingerprint === fingerprint
      ) {
        reply.code(202);
        return operationEnvelope(database, raced.id);
      }
    }
    throw error;
  }

  reply.code(202);
  return operationEnvelope(database, operationId);
}
