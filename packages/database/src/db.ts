import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';

export type WorkdeckSqlite = Database.Database;

export interface WorkdeckDatabase {
  db: BetterSQLite3Database<Record<string, never>>;
  sqlite: WorkdeckSqlite;
}

const DEFAULT_DB_FILENAME = 'workdeck.sqlite';

/**
 * Resolve the SQLite database path: explicit argument first, then
 * WORKDECK_DB_PATH, then ${WORKDECK_DATA_DIR}/workdeck.sqlite (data dir
 * defaults to ./data, matching .env.example).
 */
export function resolveDbPath(explicit?: string): string {
  if (explicit !== undefined) return explicit;
  const fromEnv = process.env['WORKDECK_DB_PATH'];
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  const dataDir = process.env['WORKDECK_DATA_DIR'] ?? './data';
  return path.join(dataDir, DEFAULT_DB_FILENAME);
}

/**
 * Open a better-sqlite3 connection with the pragmas mandated by
 * docs/ARCHITECTURE.md: WAL journaling, enforced foreign keys and a busy
 * timeout so concurrent writers wait instead of failing immediately.
 */
export function openSqlite(dbPath: string): WorkdeckSqlite {
  const sqlite = new Database(dbPath);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('busy_timeout = 5000');
  return sqlite;
}

/** Open the connection wrapped in Drizzle ORM; parent directory is created. */
export function createDatabase(dbPath = resolveDbPath()): WorkdeckDatabase {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }
  const sqlite = openSqlite(dbPath);
  return { db: drizzle(sqlite), sqlite };
}
