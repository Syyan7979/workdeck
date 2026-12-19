/**
 * G6 ops integration tests: backup-workdeck.mjs and restore-workdeck.mjs
 * against a real WAL-mode SQLite database. Runs the scripts as real child
 * processes; requires `packages/database/dist` (pnpm build).
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import test from 'node:test';
import { createDatabase } from '@workdeck/database';

const ROOT = path.resolve(import.meta.dirname, '..');
const BACKUP_SCRIPT = path.join(ROOT, 'scripts/backup-workdeck.mjs');
const RESTORE_SCRIPT = path.join(ROOT, 'scripts/restore-workdeck.mjs');
const MIGRATIONS_FOLDER = path.join(ROOT, 'packages/database/migrations');

function runScript(script, args, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  delete env['WORKDECK_DB_PATH'];
  delete env['WORKDECK_DATA_DIR'];
  return spawnSync(process.execPath, [script, ...args], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
  });
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'workdeck-ops-test-'));
}

function createSourceDb(dbPath) {
  const { sqlite } = createDatabase(dbPath);
  sqlite.exec(`
    CREATE TABLE ops_probe (id INTEGER PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO ops_probe (value) VALUES ('one'), ('two');
  `);
  // Leave data in the WAL (no explicit checkpoint): the backup must copy
  // committed WAL content without touching the -wal/-shm files itself.
  return sqlite;
}

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function knownMigrationCount() {
  const journal = JSON.parse(
    fs.readFileSync(path.join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8'),
  );
  return journal.entries.length;
}

test('backup produces a verified single-file backup + checksum sidecar while the source is live', () => {
  const dir = makeTempDir();
  try {
    const dbPath = path.join(dir, 'workdeck.sqlite');
    const sqlite = createSourceDb(dbPath);
    assert.equal(String(sqlite.pragma('journal_mode', { simple: true })), 'wal');

    // The source connection stays OPEN (a live server) with a populated -wal.
    const outDir = path.join(dir, 'backups');
    fs.mkdirSync(outDir);
    const result = runScript(BACKUP_SCRIPT, ['--db', dbPath, '--out', outDir]);
    assert.equal(result.status, 0, `stderr: ${result.stderr}`);
    assert.match(result.stdout, /backup complete/);
    assert.match(result.stdout, /sha256: {2}[0-9a-f]{64}/);

    const backupPath = fs
      .readdirSync(outDir)
      .filter((name) => name.endsWith('.sqlite'))
      .at(0);
    assert.ok(backupPath, 'timestamped backup file created');
    const backupFile = path.join(outDir, backupPath);

    // Single clean file: no -wal/-shm next to the backup.
    assert.ok(!fs.existsSync(`${backupFile}-wal`), 'no stale -wal next to backup');
    assert.ok(!fs.existsSync(`${backupFile}-shm`), 'no stale -shm next to backup');

    // Sidecar is sha256sum-compatible and matches the file.
    const sidecar = fs.readFileSync(`${backupFile}.sha256`, 'utf8');
    assert.match(sidecar, new RegExp(`^${sha256(backupFile)} {2}${path.basename(backupFile)}\\n$`));

    // The copy contains the committed WAL rows.
    const { sqlite: check } = createDatabase(backupFile);
    try {
      assert.equal(check.prepare('SELECT COUNT(*) c FROM ops_probe').get().c, 2);
      assert.equal(String(check.pragma('quick_check', { simple: true })), 'ok');
    } finally {
      check.close();
    }
    // The live source is untouched and still open.
    assert.equal(sqlite.prepare('SELECT COUNT(*) c FROM ops_probe').get().c, 2);
    sqlite.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('backup refuses to overwrite an existing file without --force and honors --force', () => {
  const dir = makeTempDir();
  try {
    const dbPath = path.join(dir, 'workdeck.sqlite');
    const sqlite = createSourceDb(dbPath);
    sqlite.close();
    const out = path.join(dir, 'b.sqlite');

    assert.equal(runScript(BACKUP_SCRIPT, ['--db', dbPath, '--out', out]).status, 0);

    const refuse = runScript(BACKUP_SCRIPT, ['--db', dbPath, '--out', out]);
    assert.notEqual(refuse.status, 0);
    assert.match(refuse.stderr, /--force/);

    assert.equal(runScript(BACKUP_SCRIPT, ['--db', dbPath, '--out', out, '--force']).status, 0);
    // Byte-identical output is NOT guaranteed (SQLite header change counters
    // differ per run); the guarantee is a valid, equivalent database.
    const { sqlite: check } = createDatabase(out);
    try {
      assert.equal(String(check.pragma('quick_check', { simple: true })), 'ok');
      assert.equal(check.prepare('SELECT COUNT(*) c FROM ops_probe').get().c, 2);
    } finally {
      check.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('backup fails honestly for a missing source db and a missing target directory', () => {
  const dir = makeTempDir();
  try {
    const dbPath = path.join(dir, 'workdeck.sqlite');
    const sqlite = createSourceDb(dbPath);
    sqlite.close();

    const missingDb = runScript(BACKUP_SCRIPT, ['--db', path.join(dir, 'nope.sqlite'), '--out', dir]);
    assert.notEqual(missingDb.status, 0);
    assert.match(missingDb.stderr, /source database not found/);

    const missingDir = runScript(BACKUP_SCRIPT, [
      '--db', path.join(dir, 'workdeck.sqlite'),
      '--out', path.join(dir, 'missing-dir', 'b.sqlite'),
    ]);
    assert.notEqual(missingDir.status, 0);
    assert.match(missingDir.stderr, /target directory does not exist/);
    assert.ok(!fs.existsSync(path.join(dir, 'missing-dir')), 'nothing created implicitly');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restore → migrations applied, integrity ok, WAL sidecars removed', () => {
  const dir = makeTempDir();
  try {
    const dbPath = path.join(dir, 'workdeck.sqlite');
    const sqlite = createSourceDb(dbPath);
    sqlite.close();
    const backupFile = path.join(dir, 'backup.sqlite');
    assert.equal(runScript(BACKUP_SCRIPT, ['--db', dbPath, '--out', backupFile]).status, 0);

    const target = path.join(dir, 'restored.sqlite');
    // Stale sidecars from an older (removed) database must not survive.
    fs.writeFileSync(`${target}-wal`, 'stale wal');
    fs.writeFileSync(`${target}-shm`, 'stale shm');

    const result = runScript(RESTORE_SCRIPT, ['--backup', backupFile, '--db', target]);
    assert.equal(result.status, 0, `stderr: ${result.stderr}`);
    assert.match(result.stdout, /restore complete/);

    assert.ok(fs.existsSync(target));
    assert.ok(!fs.existsSync(`${target}-wal`), 'stale -wal removed');
    assert.ok(!fs.existsSync(`${target}-shm`), 'stale -shm removed');

    // Migrations: every Drizzle journal entry applied, integrity clean.
    const { sqlite: check } = createDatabase(target);
    try {
      const applied = check.prepare('SELECT COUNT(*) c FROM __drizzle_migrations').get().c;
      assert.equal(applied, knownMigrationCount());
      assert.equal(String(check.pragma('quick_check', { simple: true })), 'ok');
      assert.deepEqual(check.pragma('foreign_key_check'), []);
      assert.equal(check.prepare('SELECT COUNT(*) c FROM ops_probe').get().c, 2);
    } finally {
      check.close();
    }
    // No staging leftovers.
    assert.deepEqual(
      fs.readdirSync(dir).filter((name) => name.includes('staging')),
      [],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restore refuses an in-place restore without --replace and preserves the target', () => {
  const dir = makeTempDir();
  try {
    const dbPath = path.join(dir, 'workdeck.sqlite');
    const sqlite = createSourceDb(dbPath);
    sqlite.close();
    const backupFile = path.join(dir, 'backup.sqlite');
    assert.equal(runScript(BACKUP_SCRIPT, ['--db', dbPath, '--out', backupFile]).status, 0);

    const target = path.join(dir, 'target.sqlite');
    fs.writeFileSync(target, 'existing database placeholder');
    const before = sha256(target);

    const refuse = runScript(RESTORE_SCRIPT, ['--backup', backupFile, '--db', target]);
    assert.notEqual(refuse.status, 0);
    assert.match(refuse.stderr, /refusing an unsafe in-place restore/);
    assert.equal(sha256(target), before, 'target untouched');

    const replaced = runScript(RESTORE_SCRIPT, ['--backup', backupFile, '--db', target, '--replace']);
    assert.equal(replaced.status, 0, `stderr: ${replaced.stderr}`);
    assert.notEqual(sha256(target), before, 'target replaced');
    const { sqlite: check } = createDatabase(target);
    try {
      assert.equal(check.prepare('SELECT COUNT(*) c FROM ops_probe').get().c, 2);
    } finally {
      check.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restore rejects a tampered backup via checksum mismatch and never touches the target', () => {
  const dir = makeTempDir();
  try {
    const dbPath = path.join(dir, 'workdeck.sqlite');
    const sqlite = createSourceDb(dbPath);
    sqlite.close();
    const backupFile = path.join(dir, 'backup.sqlite');
    assert.equal(runScript(BACKUP_SCRIPT, ['--db', dbPath, '--out', backupFile]).status, 0);

    fs.appendFileSync(backupFile, 'tampered');
    const target = path.join(dir, 'target.sqlite');
    const result = runScript(RESTORE_SCRIPT, ['--backup', backupFile, '--db', target]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /checksum mismatch/);
    assert.ok(!fs.existsSync(target), 'no target written');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restore rejects a corrupt backup even when its checksum sidecar matches', () => {
  const dir = makeTempDir();
  try {
    const corrupt = path.join(dir, 'corrupt.sqlite');
    fs.writeFileSync(corrupt, 'this is definitely not a sqlite database'.repeat(100));
    fs.writeFileSync(
      `${corrupt}.sha256`,
      `${sha256(corrupt)}  ${path.basename(corrupt)}\n`,
    );

    const target = path.join(dir, 'target.sqlite');
    const result = runScript(RESTORE_SCRIPT, ['--backup', corrupt, '--db', target]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /not a valid Workdeck database|corrupt/i);
    assert.ok(!fs.existsSync(target), 'no target written');
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes('staging')), [], 'no staging leftovers');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restore requires --skip-checksum when the sidecar is missing and succeeds with it', () => {
  const dir = makeTempDir();
  try {
    const dbPath = path.join(dir, 'workdeck.sqlite');
    const sqlite = createSourceDb(dbPath);
    sqlite.close();
    const backupFile = path.join(dir, 'backup.sqlite');
    assert.equal(runScript(BACKUP_SCRIPT, ['--db', dbPath, '--out', backupFile]).status, 0);
    fs.rmSync(`${backupFile}.sha256`);

    const target = path.join(dir, 'target.sqlite');
    const refuse = runScript(RESTORE_SCRIPT, ['--backup', backupFile, '--db', target]);
    assert.notEqual(refuse.status, 0);
    assert.match(refuse.stderr, /checksum sidecar not found/);
    assert.ok(!fs.existsSync(target));

    const ok = runScript(RESTORE_SCRIPT, ['--backup', backupFile, '--db', target, '--skip-checksum']);
    assert.equal(ok.status, 0, `stderr: ${ok.stderr}`);
    assert.match(ok.stdout, /checksum: skipped/);
    assert.ok(fs.existsSync(target));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restore --dry-run validates the backup and leaves the filesystem untouched', () => {
  const dir = makeTempDir();
  try {
    const dbPath = path.join(dir, 'workdeck.sqlite');
    const sqlite = createSourceDb(dbPath);
    sqlite.close();
    const backupFile = path.join(dir, 'backup.sqlite');
    assert.equal(runScript(BACKUP_SCRIPT, ['--db', dbPath, '--out', backupFile]).status, 0);

    const target = path.join(dir, 'target.sqlite');
    const result = runScript(RESTORE_SCRIPT, ['--backup', backupFile, '--db', target, '--dry-run']);
    assert.equal(result.status, 0, `stderr: ${result.stderr}`);
    assert.match(result.stdout, /dry run: validation passed/);
    assert.ok(!fs.existsSync(target), 'no target created on dry run');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restore refuses a backup path pointing at the target itself', () => {
  const dir = makeTempDir();
  try {
    const target = path.join(dir, 'same.sqlite');
    const result = runScript(RESTORE_SCRIPT, ['--backup', target, '--db', target]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /target is the backup file itself/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
