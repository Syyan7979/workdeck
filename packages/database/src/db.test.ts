import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { openSqlite } from './db.js';

describe('sqlite connection factory', () => {
  it('applies foreign_keys and busy_timeout pragmas to an in-memory database', () => {
    const sqlite = openSqlite(':memory:');
    // SQLite keeps journal_mode "memory" for :memory: databases by design, so
    // the WAL assertion runs against a file-backed database below.
    expect(String(sqlite.pragma('journal_mode', { simple: true }))).toBe('memory');
    expect(sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(sqlite.pragma('busy_timeout', { simple: true })).toBe(5000);
    sqlite.close();
  });

  it('applies WAL journaling to a file-backed database', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdeck-db-'));
    const sqlite = openSqlite(path.join(dir, 'workdeck.sqlite'));
    expect(String(sqlite.pragma('journal_mode', { simple: true }))).toBe('wal');
    expect(sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(sqlite.pragma('busy_timeout', { simple: true })).toBe(5000);
    sqlite.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
