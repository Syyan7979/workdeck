#!/usr/bin/env node
/**
 * Workdeck SQLite online backup (G6 ops).
 *
 * Uses better-sqlite3 13.2.0's `.backup()` (the SQLite online backup API)
 * through the existing `@workdeck/database` connection factory, so the
 * running server does NOT need to be stopped and `-wal`/`-shm` files are
 * never copied manually. The result is one clean database file plus a
 * SHA-256 sidecar (`<backup>.sha256`, `sha256sum -c` compatible).
 *
 * The backup file itself is verified (integrity + foreign keys) before the
 * script reports success; a failure removes the partial output and exits
 * non-zero. Requires a built checkout: `pnpm build` first
 * (`packages/database/dist` must exist).
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { pipeline } from 'node:stream/promises';
import { createDatabase, resolveDbPath } from '@workdeck/database';

const USAGE = `Usage: backup-workdeck.mjs [options]

Online (WAL-safe) SQLite backup of a Workdeck database. The server may keep
running; the copy uses the SQLite backup API, never raw -wal/-shm copies.

Options:
  --db <path>      Source database (default: WORKDECK_DB_PATH, then
                   \${WORKDECK_DATA_DIR:-./data}/workdeck.sqlite)
  --out <path>     Backup file, or an existing directory to receive a
                   timestamped file (default:
                   <db dir>/backups/workdeck-backup-<UTC stamp>.sqlite)
  --force          Overwrite an existing backup file
  -h, --help       Show this help

Output: <out>.sqlite plus <out>.sha256 (sidecar: "<hex>  <filename>").
The target directory must already exist; nothing is created implicitly.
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
  const options = { db: undefined, out: undefined, force: false, help: false };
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
    if (arg === '--db') options.db = next();
    else if (arg === '--out') options.out = next();
    else if (arg === '--force') options.force = true;
    else if (arg === '-h' || arg === '--help') options.help = true;
    else throw new CliError(`Unknown option: ${arg}`, 2);
  }
  return options;
}

function utcStamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/** Streaming SHA-256 of a file (databases can be large). */
async function sha256File(file) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

/** Require that a directory exists and is writable. */
function validateTargetDir(dir) {
  let stat;
  try {
    stat = fs.statSync(dir);
  } catch {
    throw new CliError(`target directory does not exist: ${dir} (create it first, e.g. mkdir -p ${dir})`);
  }
  if (!stat.isDirectory()) {
    throw new CliError(`target is not a directory: ${dir}`);
  }
  try {
    fs.accessSync(dir, fs.constants.W_OK);
  } catch {
    throw new CliError(`target directory is not writable: ${dir}`);
  }
}

/** Resolve --out (file path, existing directory, or default) to a file path. */
function resolveOutPath(options, dbPath) {
  const defaultName = `workdeck-backup-${utcStamp()}.sqlite`;
  if (options.out === undefined) {
    return path.join(path.dirname(path.resolve(dbPath)), 'backups', defaultName);
  }
  const stat = fs.statSync(options.out, { throwIfNoEntry: false });
  if (stat !== undefined && stat.isDirectory()) {
    return path.join(options.out, defaultName);
  }
  return options.out;
}

/** Open a fresh connection to the copy and run integrity + FK checks. */
function verifyBackup(outPath) {
  const { sqlite } = createDatabase(outPath);
  try {
    const quick = String(sqlite.pragma('quick_check', { simple: true }));
    if (quick !== 'ok') {
      throw new Error(`integrity quick_check failed: ${quick}`);
    }
    const violations = sqlite.pragma('foreign_key_check');
    if (Array.isArray(violations) && violations.length > 0) {
      throw new Error(`foreign_key_check reported ${violations.length} violation(s)`);
    }
  } finally {
    sqlite.close();
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    writeOut(USAGE);
    return 0;
  }

  const dbPath = options.db ?? resolveDbPath();
  const dbStat = fs.statSync(dbPath, { throwIfNoEntry: false });
  if (dbStat === undefined || !dbStat.isFile()) {
    throw new CliError(`source database not found: ${dbPath} (pass --db <path>)`);
  }

  const outPath = path.resolve(resolveOutPath(options, dbPath));
  const outDir = path.dirname(outPath);
  validateTargetDir(outDir);
  if (fs.existsSync(outPath) && !options.force) {
    throw new CliError(`backup file already exists: ${outPath} (pass --force to overwrite)`);
  }
  if (outPath === path.resolve(dbPath)) {
    throw new CliError('backup target is the live database file; refusing.');
  }

  const sidecarPath = `${outPath}.sha256`;
  const started = performance.now();

  // Online backup: the SQLite backup API copies committed pages from the
  // live WAL-mode source; concurrent server writes are safe (the copy
  // restarts a page cycle if the source changes mid-copy).
  const { sqlite } = createDatabase(dbPath);
  try {
    await sqlite.backup(outPath);
  } catch (error) {
    sqlite.close();
    fs.rmSync(outPath, { force: true });
    fs.rmSync(sidecarPath, { force: true });
    throw new CliError(`backup failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  sqlite.close();

  try {
    verifyBackup(outPath);
  } catch (error) {
    fs.rmSync(outPath, { force: true });
    fs.rmSync(sidecarPath, { force: true });
    throw new CliError(
      `backup verification failed, partial output removed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // Checksum sidecar, written atomically after verification.
  const digest = await sha256File(outPath);
  const tmpSidecar = `${sidecarPath}.tmp`;
  fs.writeFileSync(tmpSidecar, `${digest}  ${path.basename(outPath)}\n`, { mode: 0o600 });
  fs.renameSync(tmpSidecar, sidecarPath);

  const elapsed = ((performance.now() - started) / 1000).toFixed(1);
  const size = fs.statSync(outPath).size;
  writeOut(
    [
      'backup complete',
      `  source:  ${dbPath}`,
      `  backup:  ${outPath}`,
      `  sha256:  ${digest}`,
      `  sidecar: ${sidecarPath}`,
      `  size:    ${size} bytes`,
      `  elapsed: ${elapsed}s`,
    ].join('\n'),
  );
  writeOut('\n');
  return 0;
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
