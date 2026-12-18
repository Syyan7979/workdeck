/**
 * Public surface of @workdeck/database: the Drizzle schema (source of truth
 * for migrations), inferred row types and the better-sqlite3 connection
 * factory used by the server at bootstrap.
 */
export * from './db.js';
export * from './schema.js';
export * from './schema-types.js';
