/**
 * Short-lived attach tickets (POST /api/v1/projects/:id/terminals/:tid/
 * attach-ticket) — the bridge between the authenticated REST API and the
 * /terminal-stream WSS byte relay.
 *
 * A ticket is 32 bytes of randomness (hex), stored in memory only:
 * single-use, 60s TTL, bound to userId + projectId + terminalId + mode +
 * cols/rows. It never appears in a URL; the client sends it as the first
 * WS control frame.
 */
import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  AttachTicketBodySchema,
  ERROR_CODES,
  WORKDECK_API_VERSION,
  type AttachTicketBody,
  type Runtime,
} from '@workdeck/shared';
import type { ServerDatabase } from '../db.js';
import { AppError, appErrorResponseBody, isAppError } from './errors.js';
import { verifySession } from './session-check.js';
import { targetHostOf, type TargetHost } from '../target/runner.js';

/**
 * The parallel auth task's hook contract: `requireAuth(request, reply):
 * Promise<void>`, replying 401 itself on failure. It is imported
 * dynamically so this module stays loadable (and typecheckable) until
 * that plugin lands; when the export is missing the route fails closed
 * with 500 instead of issuing unauthorized tickets.
 */
export type RequireAuth = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

let requireAuthHook: RequireAuth | undefined;
let requireAuthResolved = false;

async function resolveRequireAuth(): Promise<RequireAuth | undefined> {
  if (requireAuthResolved) return requireAuthHook;
  const authModule = (await import('../plugins/auth.js')) as { requireAuth?: RequireAuth };
  requireAuthHook =
    typeof authModule.requireAuth === 'function' ? authModule.requireAuth : undefined;
  requireAuthResolved = true;
  return requireAuthHook;
}

// Ticket store -----------------------------------------------------------------

export interface AttachTicketRecord {
  readonly ticket: string;
  readonly userId: string;
  readonly projectId: string;
  readonly terminalId: string;
  readonly cwd: string;
  readonly runtime?: Runtime;
  readonly startupCommand?: string | null;
  readonly host?: TargetHost;
  readonly hostId?: string;
  readonly workdeckAccessGeneration?: number;
  readonly mode: AttachTicketBody['mode'];
  readonly takeover: boolean;
  readonly cols: number;
  readonly rows: number;
  readonly expiresAtMs: number;
}

/** 60s ticket lifetime per docs/API-CONTRACTS.md (short-lived, one-use). */
export const ATTACH_TICKET_TTL_MS = 60_000;

const tickets = new Map<string, AttachTicketRecord>();

function sweepExpired(nowMs: number): void {
  for (const [ticket, record] of tickets) {
    if (record.expiresAtMs <= nowMs) tickets.delete(ticket);
  }
}

/** Mint a single-use ticket bound to the attaching user and terminal. */
export function issueAttachTicket(
  input: Omit<AttachTicketRecord, 'ticket' | 'expiresAtMs'>,
  ttlMs: number = ATTACH_TICKET_TTL_MS,
): { ticket: string; expiresAtMs: number } {
  const nowMs = Date.now();
  sweepExpired(nowMs);
  const ticket = randomBytes(32).toString('hex');
  const expiresAtMs = nowMs + ttlMs;
  tickets.set(ticket, { ...input, ticket, expiresAtMs });
  return { ticket, expiresAtMs };
}

/**
 * Redeem a ticket for `userId`: it must exist, be unexpired, unused and
 * bound to this user. Successful or not, the ticket is consumed.
 */
export function consumeAttachTicket(ticket: string, userId: string): AttachTicketRecord | null {
  const record = tickets.get(ticket);
  tickets.delete(ticket);
  if (record === undefined) return null;
  if (record.userId !== userId) return null;
  if (record.expiresAtMs <= Date.now()) return null;
  return record;
}

// Database access -------------------------------------------------------------

/** Terminal row fields the ticket needs (cwd is re-used by the stream). */
interface TerminalRow {
  id: string;
  project_id: string;
  cwd: string;
  runtime: Runtime;
  startup_command: string | null;
  kind: string;
  hostname: string | null;
  port: number | null;
  username: string | null;
  authKind: string | null;
  desired_state: string;
  host?: TargetHost;
  hostId: string;
  workdeckAccessEnabled: boolean;
  workdeckAccessGeneration: number;
}

/**
 * Per-ID authorization: the project must exist and the terminal must belong
 * to it. Queried directly through @workdeck/database's sqlite handle (plain
 * prepared statements — no ORM dependency in this module).
 */
function loadTerminal(database: ServerDatabase, projectId: string, terminalId: string): TerminalRow {
  const { sqlite } = database;
  const project = sqlite.prepare('SELECT id, host_id FROM projects WHERE id = ?').get(projectId) as
    { id: string; host_id: string } | undefined;
  if (project === undefined) {
    throw new AppError(ERROR_CODES.PROJECT_NOT_FOUND, 'project not found');
  }
  const terminal = sqlite.prepare(
     `SELECT t.id, t.project_id, t.cwd, t.runtime, t.startup_command, t.desired_state,
            h.id AS hostId, h.workdeck_access_enabled AS workdeckAccessEnabled,
            h.workdeck_access_generation AS workdeckAccessGeneration,
            h.kind, h.hostname, h.port, h.username, h.auth_kind AS authKind
       FROM terminals t JOIN hosts h ON h.id = ? WHERE t.id = ?`,
  ).get(project.host_id, terminalId) as TerminalRow | undefined;
  if (terminal === undefined || terminal.project_id !== projectId) {
    throw new AppError(ERROR_CODES.TERMINAL_NOT_FOUND, 'terminal not found');
  }
  return { ...terminal, host: targetHostOf(terminal) };
}

/** Recheck persisted intent at ticket redemption; tickets can outlive Stop. */
export function assertTerminalAttachable(database: ServerDatabase, projectId: string, terminalId: string): void {
  const terminal = loadTerminal(database, projectId, terminalId);
  if (terminal.host?.kind === 'ssh' && !terminal.workdeckAccessEnabled) {
    throw new AppError(ERROR_CODES.HOST_ACCESS_DISABLED, 'Workdeck access is disabled for this host.');
  }
  if (terminal.desired_state === 'stopped') {
    throw new AppError(ERROR_CODES.TERMINAL_STOPPED, 'Terminal is stopped.');
  }
}

export function assertHostAccessCurrent(
  database: Pick<ServerDatabase, 'sqlite'>,
  record: AttachTicketRecord,
): void {
  if (record.host?.kind !== 'ssh') return;
  if (record.hostId === undefined || record.workdeckAccessGeneration === undefined) {
    throw new AppError(ERROR_CODES.HOST_ACCESS_DISABLED, 'SSH attach ticket is missing host access binding.');
  }
  const row = database.sqlite.prepare(
    'SELECT workdeck_access_enabled AS enabled, workdeck_access_generation AS generation FROM hosts WHERE id = ?',
  ).get(record.hostId) as { enabled: boolean; generation: number } | undefined;
  if (
    row === undefined ||
    !row.enabled ||
    row.generation !== record.workdeckAccessGeneration
  ) {
    throw new AppError(ERROR_CODES.HOST_ACCESS_DISABLED, 'Workdeck access is disabled for this host.');
  }
}

// Route registration -----------------------------------------------------------

export async function registerAttachTicketRoute(app: FastifyInstance, db: ServerDatabase): Promise<void> {
  app.post(
    `/api/${WORKDECK_API_VERSION}/projects/:id/terminals/:tid/attach-ticket`,
    async (request, reply) => {
      try {
        const requireAuth = await resolveRequireAuth();
        if (requireAuth === undefined) {
          reply
            .code(500)
            .send(appErrorResponseBody(ERROR_CODES.INTERNAL_ERROR, 'authentication unavailable'));
          return;
        }
        await requireAuth(request, reply);
        if (reply.sent) return;

        // The authenticated user id comes from the same stateless session
        // cookie requireAuth validated (single-user G1 contract).
        const session = verifySession(request);
        if (session === null) {
          reply
            .code(401)
            .send(appErrorResponseBody(ERROR_CODES.AUTH_REQUIRED, 'authentication required'));
          return;
        }

        const params = request.params as { id: string; tid: string };
        const parsedBody = AttachTicketBodySchema.safeParse(request.body);
        if (!parsedBody.success) {
          reply
            .code(400)
            .send(
              appErrorResponseBody(ERROR_CODES.VALIDATION_ERROR, 'invalid attach-ticket request'),
            );
          return;
        }
        const body = parsedBody.data;

        const terminal = loadTerminal(db, params.id, params.tid);
        if (terminal.host?.kind === 'ssh' && !terminal.workdeckAccessEnabled) {
          throw new AppError(ERROR_CODES.HOST_ACCESS_DISABLED, 'Workdeck access is disabled for this host.');
        }
        if (terminal.desired_state === 'stopped') {
          throw new AppError(ERROR_CODES.TERMINAL_STOPPED, 'Terminal is stopped.');
        }

        const { ticket, expiresAtMs } = issueAttachTicket({
          userId: session.userId,
          projectId: params.id,
          terminalId: params.tid,
          cwd: terminal.cwd,
          runtime: terminal.runtime,
          startupCommand: terminal.startup_command,
          host: terminal.host!,
          hostId: terminal.hostId,
          workdeckAccessGeneration: terminal.workdeckAccessGeneration,
          mode: body.mode,
          takeover: body.takeover === true,
          cols: body.cols,
          rows: body.rows,
        });

        reply.code(200).send({
          ticket,
          expiresAt: new Date(expiresAtMs).toISOString(),
          wsUrl: '/terminal-stream',
        });
      } catch (error) {
        if (isAppError(error)) {
          reply.code(error.httpStatus).send(appErrorResponseBody(error.code, error.message));
          return;
        }
        throw error;
      }
    },
  );
}
