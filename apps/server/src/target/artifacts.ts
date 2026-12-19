/**
 * Artifact target filesystem helpers — the safe local/SSH seam for stat,
 * canonicalization, bounded directory scanning, bounded range reads and
 * streamed file bytes.
 *
 * LOCAL: node fs (lstat/realpath/access/readdir/streams) with no shell.
 * SSH: fixed POSIX sh scripts invoked through the strict-target runner argv
 * (`sshTargetArgs`: managed known_hosts, StrictHostKeyChecking=yes, every
 * dynamic value quoted positional argument) with raw binary stdout handled
 * separately from bounded UTF-8 stderr.
 */
import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '../errors.js';
import {
  classifySshFailure,
  type TargetHost,
} from './runner.js';
import {
  captureTargetOutput,
  readableFromProcess,
  spawnTargetProcess,
  type CaptureTargetResult,
  type TargetProcessOptions,
  type TargetProcessResult,
} from './stream.js';

export interface TargetPathProbe {
  exists: boolean;
  isFile: boolean;
  isDirectory: boolean;
  isSymlink: boolean;
  realPath: string | null;
  sizeBytes: number;
  modifiedAt: string | null;
  mode: number;
  readable: boolean;
  denied: boolean;
}

export interface ScannedTargetFile {
  canonicalPath: string;
  name: string;
  sizeBytes: number;
  modifiedAt: string;
  mode: number;
}

export interface TargetScanLimits {
  maxDepth: number;
  maxFiles: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxBytes?: number;
}

export interface TargetScanResult {
  exists: boolean;
  entries: ScannedTargetFile[];
}

export interface TargetFileStream {
  stream: import('node:stream').Readable;
  abort(): void;
  /** Resolves with the ssh process result; null for local streams. */
  completion: Promise<TargetProcessResult | null>;
}

function emptyProbe(denied = false): TargetPathProbe {
  return {
    exists: false,
    isFile: false,
    isDirectory: false,
    isSymlink: false,
    realPath: null,
    sizeBytes: 0,
    modifiedAt: null,
    mode: 0,
    readable: false,
    denied,
  };
}

/** Map an ssh process failure onto a safe contract AppError (no raw stderr). */
export function targetFailureError(result: Pick<TargetProcessResult, 'code' | 'stderr' | 'timedOut' | 'aborted' | 'spawnError'>): AppError {
  if (result.spawnError !== undefined) {
    return new AppError('TRANSPORT_UNAVAILABLE', 'The transport required to reach the target is not available.');
  }
  if (result.timedOut || result.code === 124) {
    return new AppError('HOST_UNREACHABLE', 'The target host did not respond in time.');
  }
  if (result.code === 127) {
    return new AppError('TRANSPORT_UNAVAILABLE', 'The target is missing a required command.');
  }
  const failure = classifySshFailure({ code: result.code, stderr: result.stderr });
  switch (failure) {
    case 'host_key_changed':
      return new AppError(
        'SSH_HOST_KEY_CHANGED',
        'The host key presented by the target differs from the trusted entry; it must be re-accepted explicitly.',
      );
    case 'host_key_untrusted':
      return new AppError(
        'HOST_KEY_REJECTED',
        'The host key of this target is not trusted; complete a host-connection draft to trust it explicitly.',
      );
    case 'auth':
      return new AppError(
        'SSH_AUTH_FAILED',
        'SSH authentication failed; this host requires an interactive credential.',
      );
    case 'unreachable':
    case 'timeout':
    case 'unknown':
    default:
      return new AppError('HOST_UNREACHABLE', 'The target host is unreachable or the connection timed out.');
  }
}

function assertTargetSuccess(result: CaptureTargetResult): void {
  if (result.spawnError !== undefined || result.code !== 0 || result.timedOut || result.aborted) {
    throw targetFailureError(result);
  }
}

function localError(error: unknown): NodeJS.ErrnoException {
  return error as NodeJS.ErrnoException;
}

// ---------------------------------------------------------------------------
// Stat / canonicalization
// ---------------------------------------------------------------------------

const PROBE_SCRIPT = [
  'p="$1"',
  'if [ -L "$p" ]; then printf "symlink=1\\n"; else printf "symlink=0\\n"; fi',
  'if [ -e "$p" ]; then printf "exists=1\\n"; else printf "exists=0\\n"; exit 0; fi',
  'if [ -d "$p" ]; then printf "dir=1\\n"; else printf "dir=0\\n"; fi',
  'if [ -f "$p" ]; then printf "file=1\\n"; else printf "file=0\\n"; fi',
  'rp=$(realpath "$p" 2>/dev/null) || rp=""',
  'printf "real=%s\\n" "$rp"',
  'if [ -n "$rp" ] && [ -e "$rp" ]; then',
  '  if [ -r "$rp" ]; then printf "readable=1\\n"; else printf "readable=0\\n"; fi',
  '  info=$(stat -c "%s\t%Y\t%a" "$rp" 2>/dev/null) || info=""',
  '  if [ -n "$info" ]; then printf "stat=%s\\n" "$info"; fi',
  'fi',
].join('\n');

async function probeLocal(candidate: string): Promise<TargetPathProbe> {
  let lst: fsSync.Stats;
  try {
    lst = await fs.lstat(candidate);
  } catch (error) {
    const code = localError(error).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return emptyProbe(false);
    if (code === 'EACCES' || code === 'EPERM') return { ...emptyProbe(true), exists: true };
    return emptyProbe(false);
  }
  if (!lst.isSymbolicLink() && !lst.isFile() && !lst.isDirectory()) {
    // Device/socket/fifo etc. still exist but are not allowed regular files.
    return {
      exists: true,
      isFile: false,
      isDirectory: false,
      isSymlink: false,
      realPath: null,
      sizeBytes: 0,
      modifiedAt: null,
      mode: lst.mode & 0o777,
      readable: false,
      denied: true,
    };
  }

  let realPath: string;
  try {
    realPath = await fs.realpath(candidate);
  } catch (error) {
    const code = localError(error).code;
    if (code === 'EACCES' || code === 'EPERM') {
      return {
        exists: true,
        isFile: false,
        isDirectory: false,
        isSymlink: lst.isSymbolicLink(),
        realPath: null,
        sizeBytes: 0,
        modifiedAt: null,
        mode: lst.mode & 0o777,
        readable: false,
        denied: true,
      };
    }
    // Broken symlink or vanished entry.
    return {
      exists: false,
      isFile: false,
      isDirectory: false,
      isSymlink: lst.isSymbolicLink(),
      realPath: null,
      sizeBytes: 0,
      modifiedAt: null,
      mode: lst.mode & 0o777,
      readable: false,
      denied: false,
    };
  }

  let stat: fsSync.Stats;
  try {
    stat = await fs.stat(realPath);
  } catch (error) {
    const code = localError(error).code;
    if (code === 'EACCES' || code === 'EPERM') {
      return {
        exists: true,
        isFile: false,
        isDirectory: false,
        isSymlink: lst.isSymbolicLink(),
        realPath,
        sizeBytes: 0,
        modifiedAt: null,
        mode: lst.mode & 0o777,
        readable: false,
        denied: true,
      };
    }
    return { ...emptyProbe(false), isSymlink: lst.isSymbolicLink() };
  }

  let readable = true;
  try {
    await fs.access(realPath, fsConstants.R_OK);
  } catch {
    readable = false;
  }
  return {
    exists: true,
    isFile: stat.isFile(),
    isDirectory: stat.isDirectory(),
    isSymlink: lst.isSymbolicLink(),
    realPath,
    sizeBytes: stat.size,
    modifiedAt: stat.mtime.toISOString(),
    mode: stat.mode & 0o777,
    readable,
    denied: false,
  };
}

function parseProbeOutput(stdout: string): TargetPathProbe {
  const values = new Map<string, string>();
  for (const line of stdout.split('\n')) {
    const index = line.indexOf('=');
    if (index <= 0) continue;
    values.set(line.slice(0, index), line.slice(index + 1));
  }
  const exists = values.get('exists') === '1';
  if (!exists) return emptyProbe(false);
  const symlink = values.get('symlink') === '1';
  const isDirectory = values.get('dir') === '1';
  const isFile = values.get('file') === '1';
  const rawReal = values.get('real');
  const realPath = rawReal !== undefined && rawReal !== '' ? rawReal : null;
  const readable = values.get('readable') === '1';
  let sizeBytes = 0;
  let modifiedAt: string | null = null;
  let mode = 0;
  const stat = values.get('stat');
  if (stat !== undefined) {
    const parts = stat.split('\t');
    const size = Number(parts[0]);
    const mtime = Number(parts[1]);
    const modeValue = Number.parseInt(parts[2] ?? '0', 8);
    if (Number.isFinite(size) && size >= 0) sizeBytes = size;
    if (Number.isFinite(mtime)) modifiedAt = new Date(mtime * 1000).toISOString();
    if (Number.isFinite(modeValue)) mode = modeValue;
  }
  return {
    exists: true,
    isFile,
    isDirectory,
    isSymlink: symlink,
    realPath,
    sizeBytes,
    modifiedAt,
    mode,
    readable,
    denied: !readable && realPath !== null,
  };
}

/** Target-side lstat/realpath/stat/readability probe for one path. */
export async function probeTargetPath(
  host: TargetHost,
  dataDir: string,
  candidate: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<TargetPathProbe> {
  if (host.kind === 'local') return probeLocal(candidate);
  const result = await captureTargetOutput(host, ['sh', '-c', PROBE_SCRIPT, 'workdeck', candidate], {
    dataDir,
    maxBytes: 16 * 1024,
    timeoutMs: options.timeoutMs ?? 20_000,
    control: true,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
  assertTargetSuccess(result);
  return parseProbeOutput(result.stdout.toString('utf8'));
}

// ---------------------------------------------------------------------------
// Bounded directory scan (only regular files inside the canonical root)
// ---------------------------------------------------------------------------

const LOCAL_SCAN_DEFAULT_TIMEOUT_MS = 15_000;

async function scanLocal(
  rootCanonical: string,
  limits: TargetScanLimits,
): Promise<TargetScanResult> {
  let rootStat: fsSync.Stats;
  try {
    rootStat = await fs.stat(rootCanonical);
  } catch (error) {
    const code = localError(error).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { exists: false, entries: [] };
    if (code === 'EACCES' || code === 'EPERM') {
      throw new AppError('ARTIFACT_PATH_DENIED', 'Artifact root is not readable on the target.');
    }
    throw new AppError('ARTIFACT_UNAVAILABLE', 'Artifact root could not be read on the target.');
  }
  if (!rootStat.isDirectory()) {
    throw new AppError('INVALID_PATH', 'Artifact root is not a directory on the target.');
  }
  try {
    await fs.access(rootCanonical, fsConstants.R_OK);
  } catch {
    throw new AppError('ARTIFACT_PATH_DENIED', 'Artifact root is not readable on the target.');
  }

  const entries: ScannedTargetFile[] = [];
  const deadline = Date.now() + (limits.timeoutMs ?? LOCAL_SCAN_DEFAULT_TIMEOUT_MS);
  const isAborted = (): boolean => limits.signal !== undefined && limits.signal.aborted;
  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootCanonical, depth: 0 }];
  while (stack.length > 0 && entries.length < limits.maxFiles) {
    if (Date.now() > deadline || isAborted()) break;
    const current = stack.pop();
    if (current === undefined) break;
    let dirents: fsSync.Dirent[];
    try {
      dirents = await fs.readdir(current.dir, { withFileTypes: true });
    } catch (error) {
      const code = localError(error).code;
      if (current.dir === rootCanonical || (code !== 'EACCES' && code !== 'EPERM')) {
        if (current.dir === rootCanonical) {
          throw new AppError('ARTIFACT_PATH_DENIED', 'Artifact root is not readable on the target.');
        }
      }
      continue;
    }
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const dirent of dirents) {
      if (entries.length >= limits.maxFiles) break;
      if (Date.now() > deadline || isAborted()) break;
      // Never follow symlinks during discovery: a link can escape the root.
      if (dirent.isSymbolicLink()) continue;
      const entryPath = path.join(current.dir, dirent.name);
      let lst: fsSync.Stats;
      try {
        lst = await fs.lstat(entryPath);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        if (current.depth + 1 < limits.maxDepth) {
          stack.push({ dir: entryPath, depth: current.depth + 1 });
        }
        continue;
      }
      if (!lst.isFile()) continue;
      let realPath: string;
      try {
        realPath = await fs.realpath(entryPath);
      } catch {
        continue;
      }
      if (realPath !== entryPath) continue;
      if (!(realPath === rootCanonical || realPath.startsWith(`${rootCanonical}/`))) continue;
      entries.push({
        canonicalPath: realPath,
        name: path.posix.basename(realPath),
        sizeBytes: lst.size,
        modifiedAt: lst.mtime.toISOString(),
        mode: lst.mode & 0o777,
      });
    }
  }
  return { exists: true, entries };
}

const SCAN_SCRIPT = [
  'p="$1"; depth="$2"; maxcount="$3"',
  '[ -d "$p" ] || exit 3',
  '[ -r "$p" ] || exit 6',
  'find "$p" -mindepth 1 -maxdepth "$depth" -type f -print 2>/dev/null | head -n $((maxcount + 1)) | while IFS= read -r f; do',
  '  [ -L "$f" ] && continue',
  '  rp=$(realpath "$f" 2>/dev/null) || continue',
  '  if [ "$p" = "/" ]; then',
  '    case "$rp" in /*) ;; *) continue ;; esac',
  '  else',
  '    case "$rp" in "$p"/*) ;; *) continue ;; esac',
  '  fi',
  '  info=$(stat -c "%s\t%Y\t%a" "$rp" 2>/dev/null) || continue',
  '  printf "%s\t%s\n" "$info" "$rp"',
  'done',
].join('\n');

function parseRemoteScan(stdout: string, maxFiles: number): ScannedTargetFile[] {
  const entries: ScannedTargetFile[] = [];
  for (const line of stdout.split('\n')) {
    if (line === '') continue;
    const parts: string[] = [];
    let start = 0;
    for (let index = 0; index < 3; index += 1) {
      const tab = line.indexOf('\t', start);
      if (tab < 0) break;
      parts.push(line.slice(start, tab));
      start = tab + 1;
    }
    parts.push(line.slice(start));
    if (parts.length < 4) continue;
    const [sizeRaw, mtimeRaw, modeRaw, canonicalPath] = parts as [string, string, string, string];
    const size = Number(sizeRaw);
    const mtime = Number(mtimeRaw);
    const mode = Number.parseInt(modeRaw, 8);
    if (!Number.isFinite(size) || size < 0 || !Number.isFinite(mtime) || canonicalPath === '') continue;
    entries.push({
      canonicalPath,
      name: path.posix.basename(canonicalPath),
      sizeBytes: size,
      modifiedAt: new Date(mtime * 1000).toISOString(),
      mode: Number.isFinite(mode) ? mode : 0,
    });
    if (entries.length >= maxFiles) break;
  }
  return entries;
}

/**
 * Scan a canonical artifact root for regular files only. Depth, file count,
 * time and total output are all bounded; symlinks are never followed and a
 * canonical path must remain inside the root.
 */
export async function scanTargetDirectory(
  host: TargetHost,
  dataDir: string,
  rootCanonical: string,
  limits: TargetScanLimits,
): Promise<TargetScanResult> {
  if (host.kind === 'local') return scanLocal(rootCanonical, limits);
  const result = await captureTargetOutput(
    host,
    ['sh', '-c', SCAN_SCRIPT, 'workdeck', rootCanonical, String(limits.maxDepth), String(limits.maxFiles)],
    {
      dataDir,
      maxBytes: limits.maxBytes ?? 8 * 1024 * 1024,
      timeoutMs: limits.timeoutMs ?? 20_000,
      control: true,
      ...(limits.signal !== undefined ? { signal: limits.signal } : {}),
    },
  );
  if (result.spawnError !== undefined || result.timedOut || result.aborted || result.code === 124 || result.code === 255 || result.code === 127) {
    throw targetFailureError(result);
  }
  if (result.code === 3) return { exists: false, entries: [] };
  if (result.code === 6) {
    throw new AppError('ARTIFACT_PATH_DENIED', 'Artifact root is not readable on the target.');
  }
  if (result.code !== 0) {
    throw new AppError('ARTIFACT_UNAVAILABLE', 'Artifact root could not be scanned on the target.');
  }
  return {
    exists: true,
    entries: parseRemoteScan(result.stdout.toString('utf8'), limits.maxFiles),
  };
}

// ---------------------------------------------------------------------------
// Bounded range read (previews: head bytes, ZIP central directory)
// ---------------------------------------------------------------------------

const RANGE_SCRIPT = 'exec dd if="$1" iflag=skip_bytes,count_bytes skip="$2" count="$3" status=none';

async function readLocalRange(filePath: string, offset: number, length: number): Promise<Buffer> {
  if (length === 0) return Buffer.alloc(0);
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(filePath, 'r');
  } catch (error) {
    const code = localError(error).code;
    if (code === 'EACCES' || code === 'EPERM') {
      throw new AppError('ARTIFACT_PATH_DENIED', 'Artifact is not readable on the target.');
    }
    throw new AppError('ARTIFACT_UNAVAILABLE', 'Artifact is no longer available on the target.');
  }
  try {
    const buffer = Buffer.allocUnsafe(length);
    let total = 0;
    while (total < length) {
      const { bytesRead } = await handle.read(buffer, total, length - total, offset + total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    return total === length ? buffer : buffer.subarray(0, total);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Read at most `length` bytes at `offset` (bounded by the caller). */
export async function readTargetRange(
  host: TargetHost,
  dataDir: string,
  filePath: string,
  offset: number,
  length: number,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Buffer> {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
    throw new Error('Invalid range.');
  }
  if (host.kind === 'local') return readLocalRange(filePath, offset, length);
  if (length === 0) return Buffer.alloc(0);
  const result = await captureTargetOutput(
    host,
    ['sh', '-c', RANGE_SCRIPT, 'workdeck', filePath, String(offset), String(length)],
    {
      dataDir,
      maxBytes: length,
      timeoutMs: options.timeoutMs ?? 20_000,
      control: true,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    },
  );
  if (result.spawnError !== undefined || result.timedOut || result.aborted || result.code === 124 || result.code === 255 || result.code === 127) {
    throw targetFailureError(result);
  }
  if (result.code !== 0) {
    throw new AppError('ARTIFACT_UNAVAILABLE', 'Artifact is no longer available on the target.');
  }
  return result.stdout;
}

// ---------------------------------------------------------------------------
// Streaming file bytes (downloads, archive entries, hashing)
// ---------------------------------------------------------------------------

export interface TargetFileStreamOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Data dir used for ssh transport; defaults to the caller-provided path. */
}

function streamErrorFor(result: TargetProcessResult): Error {
  const appError = targetFailureError(result);
  const error = new Error(appError.message) as Error & { code?: string };
  error.name = 'TargetStreamError';
  error.code = appError.code;
  return error;
}

/**
 * Open a stream of the exact target file bytes. Local uses fs streams; ssh
 * uses a quoted `cat -- "$1"` script over the strict runner argv. The stream
 * errors (never silently truncates) when the remote process fails, times
 * out or is aborted.
 */
export async function openTargetFileStream(
  host: TargetHost,
  dataDir: string,
  filePath: string,
  options: TargetFileStreamOptions = {},
): Promise<TargetFileStream> {
  if (host.kind === 'local') {
    const stream = fsSync.createReadStream(filePath, { flags: 'r' });
    const completion = new Promise<TargetProcessResult | null>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        resolve(null);
      };
      stream.once('end', done);
      stream.once('close', done);
      stream.once('error', done);
    });
    return {
      stream,
      abort: () => {
        stream.destroy();
      },
      completion,
    };
  }

  const processOptions: TargetProcessOptions = {
    dataDir,
    timeoutMs: options.timeoutMs ?? 5 * 60_000,
    control: true,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  };
  const handle = spawnTargetProcess(host, ['sh', '-c', 'exec cat -- "$1"', 'workdeck', filePath], processOptions);
  const stream = readableFromProcess(handle, streamErrorFor);
  return {
    stream,
    abort: handle.abort,
    completion: handle.result,
  };
}

/** Streamed SHA-256 of a target file without buffering the file in memory. */
export async function hashTargetFile(
  host: TargetHost,
  dataDir: string,
  filePath: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<string> {
  if (host.kind === 'local') {
    const hash = createHash('sha256');
    await new Promise<void>((resolve, reject) => {
      const stream = fsSync.createReadStream(filePath, { flags: 'r' });
      stream.on('data', (chunk: Buffer) => hash.update(chunk));
      stream.on('error', reject);
      stream.on('end', resolve);
    });
    return hash.digest('hex');
  }
  const opened = await openTargetFileStream(host, dataDir, filePath, options);
  const hash = createHash('sha256');
  try {
    for await (const chunk of opened.stream) {
      hash.update(chunk as Buffer);
    }
  } catch (error) {
    opened.abort();
    const code = (error as { code?: string }).code;
    if (code === 'ARTIFACT_PATH_DENIED' || code === 'ARTIFACT_UNAVAILABLE' || code === 'SSH_AUTH_FAILED' || code === 'SSH_HOST_KEY_CHANGED' || code === 'HOST_KEY_REJECTED' || code === 'HOST_UNREACHABLE' || code === 'TRANSPORT_UNAVAILABLE') {
      throw new AppError(code, (error as Error).message);
    }
    throw new AppError('ARTIFACT_UNAVAILABLE', 'Artifact could not be read on the target.');
  }
  const completed = await opened.completion;
  if (completed !== null && completed.code !== 0) throw streamErrorFor(completed);
  return hash.digest('hex');
}
