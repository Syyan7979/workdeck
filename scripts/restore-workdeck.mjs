#!/usr/bin/env node
/**
 * Workdeck SQLite restore (G6 ops) — validated, atomic, honest.
 *
 * Restores a backup produced by scripts/backup-workdeck.mjs into a target
 * database path:
 *
 *   1. verifies the SHA-256 sidecar (`--skip-checksum` opts out);
 *   2. copies the backup to a staging file in the target directory;
 *   3. opens the staging copy, applies every pending Drizzle migration from
 *      packages/database/migrations and runs PRAGMA quick_check plus
 *      PRAGMA foreign_key_check;
 *   4. removes stale target `-wal`/`-shm` sidecars and atomically renames
 *      the validated staging file over the target.
 *
 * The target is only replaced after every check passes. An existing target
 * requires an explicit `--replace`; a corrupt backup aborts before the
 * target is touched. Run this with the Workdeck service STOPPED — the
 * script cannot detect a running server. Requires `pnpm build` first.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pipeline } from 'node:stream/promises';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { createDatabase, resolveDbPath } from '@workdeck/database';

// scripts/ → ../packages/database/migrations (same folder the server boots with).
const MIGRATIONS_FOLDER = path.resolve(import.meta.dirname, '../packages/database/migrations');

const USAGE = `Usage: restore-workdeck.mjs --backup <file> [options]

Restore a Workdeck backup into a target database, with validation.

Options:
  --backup <file>     Backup file from backup-workdeck.mjs (required)
  --db <path>         Target database (default: WORKDECK_DB_PATH, then
                      \${WORKDECK_DATA_DIR:-./data}/workdeck.sqlite)
  --replace           Allow replacing an existing target database
  --skip-checksum     Proceed when the <backup>.sha256 sidecar is missing
  --dry-run           Validate only; never touch the target
  -h, --help          Show this help

The service must be stopped before a real restore. Restoring onto the live
database file without --replace is refused. Stale target -wal/-shm files are
removed as part of the atomic swap.
`;

class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
  }
}

function writeOut(text) {
  process.stdout.write(text);
}

function writeErr(text) {
  process.stderr.write(text);
}

function parseArgs(argv) {
  const options = {
    backup: undefined,
    db: undefined,
    replace: false,
    skipChecksum: false,
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new CliError(`${arg} requires a value.`, 2);
      }
      i += 1;
      return value;
    };
    if (arg === '--backup') options.backup = next();
    else if (arg === '--db') options.db = next();
    else if (arg === '--replace') options.replace = true;
    else if (arg === '--skip-checksum') options.skipChecksum = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '-h' || arg === '--help') options.help = true;
    else throw new CliError(`Unknown option: ${arg}`, 2);
  }
  return options;
}

async function sha256File(file) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

/** Verify <backup>.sha256 if present; require --skip-checksum otherwise. */
async function verifyChecksumSidecar(backupPath, skipChecksum) {
  const sidecarPath = `${backupPath}.sha256`;
  if (!fs.existsSync(sidecarPath)) {
    if (skipChecksum) return 'skipped (sidecar missing, --skip-checksum)';
    throw new CliError(`checksum sidecar not found: ${sidecarPath} (pass --skip-checksum to proceed anyway)`);
  }
  const expected = fs.readFileSync(sidecarPath, 'utf8').trim().split(/\s+/)[0]?.toLowerCase();
  if (expected === undefined || !/^[0-9a-f]{64}$/.test(expected)) {
    throw new CliError(`checksum sidecar is malformed: ${sidecarPath}`);
  }
  const actual = await sha256File(backupPath);
  if (actual !== expected) {
    throw new CliError(
      `checksum mismatch for ${backupPath}\n  sidecar says: ${expected}\n  actual:      ${actual}`,
    );
  }
  return `ok (${expected})`;
}

function readMigrationCount() {
  const journalPath = path.join(MIGRATIONS_FOLDER, 'meta', '_journal.json');
  if (!fs.existsSync(MIGRATIONS_FOLDER) || !fs.existsSync(journalPath)) {
    throw new CliError(`migrations folder not found: ${MIGRATIONS_FOLDER} (run from a full checkout)`);
  }
  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  if (!Array.isArray(journal.entries)) {
    throw new CliError(`migration journal is malformed: ${journalPath}`);
  }
  return journal.entries.length;
}

/**
 * Open the staging copy, apply migrations, run integrity checks.
 * Returns a human-readable migration report.
 */
function validateStaging(stagingPath, knownMigrations) {
  const { db, sqlite } = createDatabase(stagingPath);
  try {
    migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
    const quick = String(sqlite.pragma('quick_check', { simple: true }));
    if (quick !== 'ok') {
      throw new Error(`integrity quick_check failed: ${quick}`);
    }
    const violations = sqlite.pragma('foreign_key_check');
    if (Array.isArray(violations) && violations.length > 0) {
      throw new Error(`foreign_key_check reported ${violations.length} violation(s)`);
    }
    const applied = sqlite.prepare('SELECT COUNT(*) AS count FROM __drizzle_migrations').get();
    const appliedCount = Number(applied?.count ?? 0);
    if (appliedCount < knownMigrations) {
      throw new Error(
        `only ${appliedCount} of ${knownMigrations} migrations are applied after running the migrator`,
      );
    }
    return `ok (${appliedCount}/${knownMigrations} applied)`;
  } finally {
    sqlite.close();
  }
}

function removeStaging(stagingPath) {
  fs.rmSync(stagingPath, { force: true });
  fs.rmSync(`${stagingPath}-wal`, { force: true });
  fs.rmSync(`${stagingPath}-shm`, { force: true });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    writeOut(USAGE);
    return 0;
  }
  if (options.backup === undefined) {
    throw new CliError('--backup <file> is required.', 2);
  }
  const backupPath = path.resolve(options.backup);
  const targetPath = path.resolve(options.db ?? resolveDbPath());
  if (targetPath === backupPath) {
    throw new CliError('target is the backup file itself; refusing.');
  }
  const backupStat = fs.statSync(backupPath, { throwIfNoEntry: false });
  if (backupStat === undefined || !backupStat.isFile() || backupStat.size === 0) {
    throw new CliError(`backup file not found or empty: ${backupPath}`);
  }

  const targetExists = fs.statSync(targetPath, { throwIfNoEntry: false }) !== undefined;
  if (targetExists && !options.replace) {
    throw new CliError(
      `target database already exists: ${targetPath}\n` +
        'refusing an unsafe in-place restore; stop the service and pass --replace.',
    );
  }
  if (targetExists && !options.dryRun) {
    writeOut(`note: --replace given; the existing target will be replaced atomically.\n`);
  }

  const checksumReport = await verifyChecksumSidecar(backupPath, options.skipChecksum);
  writeOut(`[1/4] checksum: ${checksumReport}\n`);

  const knownMigrations = readMigrationCount();
  const stagingDir = options.dryRun
    ? fs.mkdtempSync(path.join(os.tmpdir(), 'workdeck-restore-'))
    : path.dirname(targetPath);
  if (!options.dryRun) {
    fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
  }
  const stagingPath = path.join(
    stagingDir,
    `.${path.basename(targetPath)}.restore-staging-${process.pid}-${Math.random().toString(16).slice(2, 10)}.sqlite`,
  );

  let migrationReport;
  try {
    fs.copyFileSync(backupPath, stagingPath);
    writeOut(`[2/4] staged copy: ${stagingPath}\n`);
    try {
      migrationReport = validateStaging(stagingPath, knownMigrations);
    } catch (error) {
      throw new CliError(
        `backup is not a valid Workdeck database (corrupt or foreign file): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    writeOut(`[3/4] migrations + integrity: ${migrationReport}\n`);
    if (options.dryRun) {
      writeOut('[4/4] dry run: validation passed; target untouched.\n');
      return 0;
    }

    // Remove stale WAL sidecars of the OLD target before the swap: a stale
    // -wal next to the new main file would corrupt it on next open.
    for (const stale of [`${targetPath}-wal`, `${targetPath}-shm`]) {
      if (fs.existsSync(stale)) {
        fs.rmSync(stale, { force: true });
        writeOut(`      removed stale sidecar: ${stale}\n`);
      }
    }
    // A clean close checkpoints and removes the staging -wal; remove any
    // leftovers defensively so the rename moves a single file.
    removeStagingSidecarsOnly(stagingPath);
    fs.renameSync(stagingPath, targetPath);
    fs.chmodSync(targetPath, 0o600);
  } finally {
    if (options.dryRun) {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    } else {
      removeStaging(stagingPath);
    }
  }

  const digest = await sha256File(targetPath);
  const size = fs.statSync(targetPath).size;
  writeOut(
    [
      '[4/4] restore complete',
      `  target:  ${targetPath}`,
      `  backup:  ${backupPath}`,
      `  sha256:  ${digest}`,
      `  size:    ${size} bytes`,
      'next: start the service and verify login + terminal list.',
    ].join('\n'),
  );
  writeOut('\n');
  return 0;
}

function removeStagingSidecarsOnly(stagingPath) {
  fs.rmSync(`${stagingPath}-wal`, { force: true });
  fs.rmSync(`${stagingPath}-shm`, { force: true });
}

try {
  process.exitCode = await main();
} catch (error) {
  if (error instanceof CliError) {
    if (error.exitCode === 2) writeOut(USAGE);
    writeErr(`error: ${error.message}\n`);
    process.exitCode = error.exitCode;
  } else {
    writeErr(`error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exitCode = 1;
  }
}
