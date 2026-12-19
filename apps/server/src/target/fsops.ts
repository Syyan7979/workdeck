/**
 * Target filesystem operations: the directories-only browser and the
 * pre-creation probe, working identically on the LOCAL host and on SSH
 * targets through the TargetRunner.
 *
 * LOCAL: node fs — stat/realpath/readdir/access, exactly the G2 semantics.
 * SSH: fixed POSIX sh scripts (docs/ARCHITECTURE.md § Credentials — a safe
 * fixed-script protocol) where every dynamic value is passed as a quoted
 * positional argument; exit codes map to the same API errors as the local
 * path and stdout is a simple line protocol.
 *
 * `~` is expanded against the TARGET's home (probed via `$HOME` once and
 * cached by the caller — see HostStatusCache.homeOf and the draft store).
 */
import fs from 'node:fs/promises';
import { constants as fsConstants, type Dirent } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ERROR_CODES } from '@workdeck/shared';
import { AppError } from '../errors.js';
import { runTarget, type RunTargetResult, type TargetHost } from './runner.js';

export interface TargetDirectoryEntry {
  name: string;
  path: string;
  isDirectory: true;
  accessible: boolean;
}

export interface TargetDirectoryListing {
  canonicalPath: string;
  parentPath: string;
  homePath: string;
  entries: TargetDirectoryEntry[];
}

export interface TargetProbe {
  canonicalPath: string;
  accessible: boolean;
}

/** exists/directory/canonical answer used by the project-create validation. */
export interface TargetDirectoryCheck {
  exists: boolean;
  isDirectory: boolean;
  /** realpath result, or null when the path cannot be resolved. */
  canonicalPath: string | null;
}

// ---------------------------------------------------------------------------
// Home resolution + expansion
// ---------------------------------------------------------------------------

/** Expand `~` / `~/rest` against the target home; anything else unchanged. */
export function expandHomeWith(input: string, home: string): string {
  if (input === '~') return home;
  if (input.startsWith('~/')) return path.posix.join(home, input.slice(2));
  return input;
}

/** Probe the target's `$HOME` (one fixed script, no shell interpolation). */
export async function resolveTargetHome(host: TargetHost, dataDir: string): Promise<string> {
  if (host.kind === 'local') return os.homedir();
  const result = await sshRun(host, dataDir, ['sh', '-c', 'printf %s "$HOME"']);
  const home = result.stdout;
  if (home === '' || home.includes('\n')) {
    throw new AppError(
      ERROR_CODES.TRANSPORT_UNAVAILABLE,
      'Could not determine the home directory on the target.',
    );
  }
  return home;
}

// ---------------------------------------------------------------------------
// ssh plumbing
// ---------------------------------------------------------------------------

/** Map a failed remote script run onto honest contract errors. */
function sshErrorFor(result: RunTargetResult): AppError {
  if (result.stderr.includes('REMOTE HOST IDENTIFICATION HAS CHANGED')) {
    return new AppError(
      ERROR_CODES.SSH_HOST_KEY_CHANGED,
      'The host key presented by the target differs from the trusted entry; it must be re-accepted explicitly.',
    );
  }
  if (/Host key verification failed/.test(result.stderr)) {
    return new AppError(
      ERROR_CODES.HOST_KEY_REJECTED,
      'The host key of this target is not trusted; complete a host-connection draft to trust it explicitly.',
    );
  }
  if (/Permission denied|Authentications that can continue/.test(result.stderr)) {
    return new AppError(
      ERROR_CODES.SSH_AUTH_FAILED,
      'SSH authentication failed; this host requires an interactive credential — start a new host-connection draft to re-authenticate.',
    );
  }
  if (result.code === 127 || /command not found/.test(result.stderr)) {
    return new AppError(
      ERROR_CODES.TRANSPORT_UNAVAILABLE,
      'The target is missing a required tool (sh, find or realpath).',
    );
  }
  return new AppError(
    ERROR_CODES.HOST_UNREACHABLE,
    'The target host is unreachable or the connection timed out.',
  );
}

async function sshRun(
  host: TargetHost,
  dataDir: string,
  remoteArgv: string[],
): Promise<RunTargetResult> {
  const result = await runTarget(host, remoteArgv, { dataDir, control: true, timeoutMs: 20_000 });
  if (result.code === 0) return result;
  if (result.code === 255 || result.code === 124) throw sshErrorFor(result);
  return result; // script exit codes are handled by the caller
}

// Fixed scripts. The dynamic path is always a quoted positional ($1), never
// interpolated into the script text.
const LIST_SCRIPT = [
  'p="$1"',
  '[ -e "$p" ] || exit 3',
  '[ -d "$p" ] || exit 4',
  'c=$(realpath "$p") || exit 5',
  '[ -r "$c" ] || exit 6',
  "printf '%s\\n' \"$c\"",
  'find "$c" -mindepth 1 -maxdepth 1 -xtype d 2>/dev/null | while IFS= read -r e; do',
  "if [ -r \"$e\" ]; then printf 'R\\t%s\\n' \"$e\"; else printf 'N\\t%s\\n' \"$e\"; fi",
  'done',
].join('\n');

const PROBE_SCRIPT = [
  'p="$1"',
  'if [ -d "$p" ] && [ -r "$p" ]; then',
  'c=$(realpath "$p") && { printf "Y\\n%s\\n" "$c"; exit 0; }',
  'fi',
  'c=$(realpath -m "$p" 2>/dev/null) || c="$p"',
  'printf "N\\n%s\\n" "$c"',
].join('\n');

const CHECK_SCRIPT = [
  'p="$1"',
  '[ -e "$p" ] || exit 3',
  '[ -d "$p" ] || exit 4',
  'c=$(realpath "$p") || exit 5',
  "printf '%s\\n' \"$c\"",
].join('\n');

// ---------------------------------------------------------------------------
// Directory listing
// ---------------------------------------------------------------------------

async function listLocal(requested: string, home: string): Promise<TargetDirectoryListing> {
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(requested);
  } catch {
    throw new AppError(ERROR_CODES.DIRECTORY_NOT_FOUND, 'path does not exist on the host.', {
      field: 'path',
    });
  }
  if (!stat.isDirectory()) {
    throw new AppError(ERROR_CODES.INVALID_PATH, 'path is not a directory.', { field: 'path' });
  }
  const canonicalPath = await fs.realpath(requested); // stat succeeded ⇒ realpath resolves

  let dirents: Dirent[];
  try {
    dirents = await fs.readdir(canonicalPath, { withFileTypes: true });
  } catch {
    throw new AppError(ERROR_CODES.INVALID_PATH, 'directory is not readable.', { field: 'path' });
  }

  const entries: TargetDirectoryEntry[] = [];
  for (const dirent of dirents) {
    const entryPath = path.join(canonicalPath, dirent.name);
    let isDirectory: boolean;
    try {
      // Follows symlinks: a link to a directory is a browsable entry.
      isDirectory = (await fs.stat(entryPath)).isDirectory();
    } catch {
      // Broken symlink or unreadable target: not a browsable directory.
      continue;
    }
    if (!isDirectory) continue;
    let accessible = true;
    try {
      await fs.access(entryPath, fsConstants.R_OK);
    } catch {
      // Inaccessible entries are flagged, never fatal for the listing.
      accessible = false;
    }
    entries.push({ name: dirent.name, path: entryPath, isDirectory: true, accessible });
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  return {
    canonicalPath,
    parentPath: path.dirname(canonicalPath),
    homePath: home,
    entries,
  };
}

function parseListOutput(stdout: string): { canonicalPath: string; entries: TargetDirectoryEntry[] } {
  const lines = stdout.split('\n');
  const canonicalPath = (lines.shift() ?? '').trim();
  if (canonicalPath === '') {
    throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Unexpected listing response from the target.');
  }
  const entries: TargetDirectoryEntry[] = [];
  for (const line of lines) {
    if (line === '') continue;
    const accessible = line.startsWith('R\t');
    if (!accessible && !line.startsWith('N\t')) continue;
    const entryPath = line.slice(2);
    if (entryPath === '') continue;
    entries.push({
      name: path.posix.basename(entryPath),
      path: entryPath,
      isDirectory: true,
      accessible,
    });
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { canonicalPath, entries };
}

/**
 * Directories-only listing of `rawPath` (already home-expanded and checked
 * absolute by the caller). Unreadable subdirectories are flagged
 * `accessible:false`; the listing itself is realpath-canonicalized and
 * sorted by name.
 */
export async function listTargetDirectories(
  host: TargetHost,
  dataDir: string,
  home: string,
  rawPath: string,
): Promise<TargetDirectoryListing> {
  if (host.kind === 'local') return listLocal(rawPath, home);

  const result = await sshRun(host, dataDir, ['sh', '-c', LIST_SCRIPT, 'wd', rawPath]);
  if (result.code === 3) {
    throw new AppError(ERROR_CODES.DIRECTORY_NOT_FOUND, 'path does not exist on the host.', {
      field: 'path',
    });
  }
  if (result.code === 4) {
    throw new AppError(ERROR_CODES.INVALID_PATH, 'path is not a directory.', { field: 'path' });
  }
  if (result.code === 5) {
    throw new AppError(ERROR_CODES.INVALID_PATH, 'path cannot be resolved on the host.', {
      field: 'path',
    });
  }
  if (result.code !== 0) {
    // 6 = not readable (same honest error as the local branch).
    throw new AppError(ERROR_CODES.INVALID_PATH, 'directory is not readable.', { field: 'path' });
  }
  const { canonicalPath, entries } = parseListOutput(result.stdout);
  return {
    canonicalPath,
    parentPath: path.posix.dirname(canonicalPath),
    homePath: home,
    entries,
  };
}

// ---------------------------------------------------------------------------
// Pre-creation probe
// ---------------------------------------------------------------------------

async function probeLocal(requested: string): Promise<TargetProbe> {
  let accessible = false;
  let canonicalPath = path.resolve(requested);
  try {
    const stat = await fs.stat(requested);
    if (stat.isDirectory()) {
      await fs.access(requested, fsConstants.R_OK);
      canonicalPath = await fs.realpath(requested);
      accessible = true;
    }
  } catch {
    accessible = false;
  }
  return { canonicalPath, accessible };
}

/**
 * Canonical path + accessibility of `rawPath` (already home-expanded and
 * checked absolute). Inaccessible targets are reported honestly
 * (`accessible:false` with a best-effort canonical form), never as errors.
 */
export async function probeTargetDirectory(
  host: TargetHost,
  dataDir: string,
  rawPath: string,
): Promise<TargetProbe> {
  if (host.kind === 'local') return probeLocal(rawPath);

  const result = await sshRun(host, dataDir, ['sh', '-c', PROBE_SCRIPT, 'wd', rawPath]);
  if (result.code !== 0) throw sshErrorFor(result);
  const lines = result.stdout.split('\n');
  const flag = lines[0] ?? '';
  const canonicalPath = (lines[1] ?? '').trim();
  if ((flag !== 'Y' && flag !== 'N') || canonicalPath === '') {
    throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Unexpected probe response from the target.');
  }
  return { canonicalPath, accessible: flag === 'Y' };
}

// ---------------------------------------------------------------------------
// Project-root validation (exists / is a directory / realpath-canonical)
// ---------------------------------------------------------------------------

async function checkLocal(requested: string): Promise<TargetDirectoryCheck> {
  try {
    const stat = await fs.stat(requested);
    if (!stat.isDirectory()) return { exists: true, isDirectory: false, canonicalPath: null };
    return { exists: true, isDirectory: true, canonicalPath: await fs.realpath(requested) };
  } catch {
    return { exists: false, isDirectory: false, canonicalPath: null };
  }
}

/**
 * Validate a project root ON THE TARGET: exists, is a directory, and its
 * realpath-canonical form. Callers map the three failure shapes onto their
 * own contract messages (projects.ts).
 */
export async function checkTargetDirectory(
  host: TargetHost,
  dataDir: string,
  requested: string,
): Promise<TargetDirectoryCheck> {
  if (host.kind === 'local') return checkLocal(requested);

  const result = await sshRun(host, dataDir, ['sh', '-c', CHECK_SCRIPT, 'wd', requested]);
  if (result.code === 3) return { exists: false, isDirectory: false, canonicalPath: null };
  if (result.code === 4) return { exists: true, isDirectory: false, canonicalPath: null };
  if (result.code !== 0) return { exists: true, isDirectory: true, canonicalPath: null };
  const canonicalPath = result.stdout.trim();
  if (canonicalPath === '') {
    return { exists: true, isDirectory: true, canonicalPath: null };
  }
  return { exists: true, isDirectory: true, canonicalPath };
}
