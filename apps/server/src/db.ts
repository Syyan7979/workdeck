/**
 * Server-side database bootstrap.
 *
 * At boot: apply every Drizzle migration from packages/database/migrations
 * (0000 initial schema, 0001 app_config, …) with the better-sqlite3
 * migrator, then make sure the persistent `local` host row exists — a fixed
 * UUID generated once and read back on every subsequent start.
 */
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import {
  createDatabase,
  hosts as hostsTable,
  resolveDbPath,
  type Host as HostRow,
  type WorkdeckDatabase,
} from '@workdeck/database';

/** Opened database plus the ensured local host row. */
export interface ServerDatabase extends WorkdeckDatabase {
  localHost: HostRow;
  /** Backend host label/id derived from the ensured row. */
  localHostSummary: { id: string; label: string; kind: 'local' };
}

// apps/server/src → ../../../packages/database/migrations (same in dist/).
const MIGRATIONS_FOLDER = path.resolve(import.meta.dirname, '../../../packages/database/migrations');

export const LOCAL_HOST_LABEL = 'Local machine';

/**
 * Read-or-create the persistent local host row: one row, kind `local`,
 * label `Local machine`, with a UUID generated exactly once and stored.
 */
function ensureLocalHost(database: WorkdeckDatabase): HostRow {
  const existing = database.db
    .select()
    .from(hostsTable)
    .where(eq(hostsTable.kind, 'local'))
    .orderBy(hostsTable.createdAt)
    .get();
  if (existing !== undefined && existing.kind === 'local') {
    return existing;
  }

  const now = new Date().toISOString();
  const row: HostRow = {
    id: randomUUID(),
    kind: 'local',
    label: LOCAL_HOST_LABEL,
    hostname: os.hostname(),
    port: null,
    username: null,
    authKind: null,
    credentialRef: null,
    trustedHostKeyRef: null,
    workdeckAccessEnabled: true,
    workdeckAccessGeneration: 0,
    createdAt: now,
    updatedAt: now,
  };
  database.db.insert(hostsTable).values(row).run();
  return row;
}

/**
 * Open the SQLite database (WORKDECK_DB_PATH, default
 * `${WORKDECK_DATA_DIR}/workdeck.sqlite`), apply all pending migrations and
 * ensure the local host row exists. Called once per process at startup.
 */
export function bootstrapDatabase(dbPath: string = resolveDbPath()): ServerDatabase {
  const database = createDatabase(dbPath);
  migrate(database.db, { migrationsFolder: MIGRATIONS_FOLDER });
  const localHost = ensureLocalHost(database);
  return {
    ...database,
    localHost,
    localHostSummary: { id: localHost.id, label: localHost.label, kind: 'local' },
  };
}
