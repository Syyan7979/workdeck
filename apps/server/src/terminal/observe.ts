/**
 * Observed terminal process state (G2 lifecycle).
 *
 * The DB stores *intent* (`desired_state`); the tmux host holds *reality*.
 * This module caches what the backend actually observed about a terminal's
 * tmux session:
 *
 * - create leaves no observation yet → the DTO reports `starting` (the
 *   session is created lazily on first attach, the agreed G1 seam);
 * - attach/ensureSession/restart note `running`; stop notes `stopped`;
 * - boot reconcile probes `hasSession` for every desired-running terminal
 *   and records running|stopped from REALITY — never from the DB.
 *
 * Transport stays `unknown` until a byte-stream attachment exists (the G1
 * WSS relay owns that observation). A missing tmux binary records
 * `unknown` rather than guessing between running and stopped.
 */
import { eq } from 'drizzle-orm';
import { terminals as terminalsTable, type Terminal as TerminalRow } from '@workdeck/database';
import type { ProcessState } from '@workdeck/shared';
import type { ServerDatabase } from '../db.js';
import type { TmuxManager } from './manager.js';

/** terminalId → last backend observation of its tmux session. */
const observedProcess = new Map<string, ProcessState>();

/** Record what the backend observed; return whether the observation changed. */
export function noteProcessState(terminalId: string, state: ProcessState): boolean {
  const changed = observedProcess.get(terminalId) !== state;
  observedProcess.set(terminalId, state);
  return changed;
}

/** Drop the observation for a removed terminal. */
export function forgetProcessState(terminalId: string): void {
  observedProcess.delete(terminalId);
}

/**
 * DTO process state for a terminal row: recorded intent `stopped` wins (the
 * user explicitly stopped it); otherwise the last real observation, with
 * `starting` as the honest pre-attach default.
 */
export function processStateForRow(row: TerminalRow): ProcessState {
  if (row.desiredState === 'stopped') return 'stopped';
  return observedProcess.get(row.id) ?? 'starting';
}

/**
 * Boot reconcile (createApp startup, after migrations): for every terminal
 * whose desired state is `running`, probe the project's own tmux server and
 * record the REAL process state — the DB is never assumed to reflect the
 * host. One `tmux has-session` per desired-running terminal, none at all
 * when there are none; sessions are never spawned or killed here.
 */
export async function reconcileTerminalProcesses(
  database: ServerDatabase,
  manager: TmuxManager,
): Promise<void> {
  const rows = database.db
    .select({ id: terminalsTable.id, projectId: terminalsTable.projectId })
    .from(terminalsTable)
    .where(eq(terminalsTable.desiredState, 'running'))
    .all();
  for (const row of rows) {
    let state: ProcessState;
    try {
      state = (await manager.hasSession(row.projectId, row.id)) ? 'running' : 'stopped';
    } catch {
      // tmux itself is unavailable: neither running nor stopped is honest.
      state = 'unknown';
    }
    observedProcess.set(row.id, state);
  }
}
