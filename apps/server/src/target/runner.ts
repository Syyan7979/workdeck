/**
 * TargetRunner — the one seam every feature that runs a command "on a host"
 * goes through (docs/ARCHITECTURE.md § Security).
 *
 * LOCAL host: `execFile` with an explicit argv — never a shell string.
 * SSH host: `ssh -p <port> -o UserKnownHostsFile=<DATA_DIR>/known_hosts -o
 * StrictHostKeyChecking=yes -o ConnectTimeout=10 -o BatchMode=yes
 * <user>@<host> -- <safely-quoted remote command>` — the remote command is
 * built from an explicit argv where EVERY argument is single-quote escaped
 * for the remote shell (see `buildRemoteCommand`); untrusted values are
 * never string-interpolated.
 *
 * Trust model: `StrictHostKeyChecking=yes` always (never `no`, never
 * `accept-new`); the managed `<WORKDECK_DATA_DIR>/known_hosts` file is the
 * only trust store and first-connect trust happens exclusively through the
 * explicit fingerprint challenge flow (src/target/connection-drafts.ts).
 *
 * `opts.control` rides the per-identity OpenSSH ControlMaster socket under
 * `<DATA_DIR>/cm/` (ControlPersist) so a session authenticated through an
 * interactive challenge keeps working non-interactively for its lifetime.
 * Non-interactive contexts always use `BatchMode=yes` (config/agent/key
 * auth); interactive prompt watching is src/target/interactive.ts.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { ERROR_CODES, SSH_HOSTNAME_PATTERN, SSH_USERNAME_PATTERN } from '@workdeck/shared';
import { AppError } from '../errors.js';
import { resolveDataDir } from '../terminal/manager.js';

export { SSH_HOSTNAME_PATTERN, SSH_USERNAME_PATTERN };

const execFileAsync = promisify(execFile);

/**
 * A host to run a command on. `Host` rows from the database satisfy this
 * structurally; `kind` is narrowed at the plugin boundary where rows are
 * loaded.
 */
export interface TargetHost {
  kind: 'local' | 'ssh';
  /** Present only for a persisted database host; drafts are deliberately exempt. */
  hostId?: string;
  workdeckAccessEnabled?: boolean;
  workdeckAccessGeneration?: number;
  hostname: string | null;
  port: number | null;
  username: string | null;
  /** Credential source of an ssh target (part of the control-master identity). */
  authKind?: string | null;
}

/**
 * Narrow a database host row (whose `kind` column is a checked string)
 * onto the TargetHost union. Anything but local/ssh is a validation
 * failure — never guessed.
 */
export function targetHostOf(row: {
  id?: string;
  hostId?: string;
  kind: string;
  hostname: string | null;
  port: number | null;
  username: string | null;
  authKind?: string | null;
  workdeckAccessEnabled?: boolean | number;
  workdeckAccessGeneration?: number;
}): TargetHost {
  if (row.kind !== 'local' && row.kind !== 'ssh') {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Unknown host kind.');
  }
  const host: TargetHost = {
    kind: row.kind,
    hostname: row.hostname,
    port: row.port,
    username: row.username,
  };
  const hostId = row.hostId ?? row.id;
  if (hostId !== undefined) host.hostId = hostId;
  if (row.workdeckAccessEnabled !== undefined) {
    host.workdeckAccessEnabled = row.workdeckAccessEnabled === true || row.workdeckAccessEnabled === 1;
  }
  if (row.workdeckAccessGeneration !== undefined) {
    host.workdeckAccessGeneration = row.workdeckAccessGeneration;
  }
  if (row.kind === 'ssh' && row.authKind != null) host.authKind = row.authKind;
  return host;
}

export interface RunTargetOptions {
  /** Working directory (LOCAL only; remote cwd is part of the argv). */
  cwd?: string;
  /** Kill the command after this long; default 30s. */
  timeoutMs?: number;
  /** Extra environment for the child (LOCAL only). */
  env?: NodeJS.ProcessEnv;
  /** Output cap per stream; default 8 MiB. */
  maxBufferBytes?: number;
  /**
   * Workdeck data dir (known_hosts + control sockets). Defaults to
   * WORKDECK_DATA_DIR; the app passes its own resolved dir explicitly.
   */
  dataDir?: string;
  /**
   * Ride/create the per-identity ControlMaster socket. Set for browse/probe
   * traffic so interactive-established (password/passphrase) sessions keep
   * working under BatchMode; plain key/agent/config auth also works.
   */
  control?: boolean;
}

export interface RunTargetResult {
  /** Process exit code (124 = our timeout marker, 255 = ssh-level failure). */
  code: number;
  stdout: string;
  stderr: string;
}

export const DEFAULT_TARGET_TIMEOUT_MS = 30_000;
export const DEFAULT_TARGET_MAX_BUFFER = 8 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Remote command quoting — POSIX single-quote escaping, nothing else.
// ---------------------------------------------------------------------------

/** Single-quote a value for a POSIX shell: `'` → `'\''`, wrapped in `'...'`. */
export function shSingleQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * Build the fixed remote command string from an explicit argv. Every
 * argument — including the script passed to `sh -c` — is single-quoted by
 * the same escaper, so no untrusted value can break out of its argument.
 */
export function buildRemoteCommand(argv: string[]): string {
  return argv.map(shSingleQuote).join(' ');
}

// ---------------------------------------------------------------------------
// Paths: managed known_hosts + control sockets
// ---------------------------------------------------------------------------

/** The managed trust store — the ONLY known_hosts the runner consults. */
export function knownHostsPath(dataDir: string): string {
  return path.join(dataDir, 'known_hosts');
}

export function controlDir(dataDir: string): string {
  return path.join(dataDir, 'cm');
}

/**
 * Deterministic control socket path for one ssh target identity. The
 * credential source (authKind) is part of the identity so changing how a
 * host authenticates can never reconnect through an old ControlMaster.
 */
export function controlPathFor(dataDir: string, host: TargetHost): string {
  const identity = `${host.username ?? ''}@${host.hostname ?? ''}:${host.port ?? 22}|${host.authKind ?? ''}`;
  const digest = createHash('sha256').update(identity).digest('hex').slice(0, 16);
  return path.join(controlDir(dataDir), `cm-${digest}`);
}

/**
 * Safely ask a live ControlMaster for `host` to exit, then remove its socket
 * so the old authenticated transport can never be reused after a target edit.
 * A missing/stale socket is a no-op; failures never become API errors.
 */
export async function closeControlMaster(dataDir: string, host: TargetHost): Promise<void> {
  if (host.kind !== 'ssh') return;
  const socket = controlPathFor(dataDir, host);
  if (fs.existsSync(socket)) {
    try {
      await execFileAsync(
        'ssh',
        ['-o', `ControlPath=${socket}`, '-O', 'exit', 'workdeck@127.0.0.1'],
        { timeout: 3_000, windowsHide: true },
      );
    } catch {
      // No live master (or it already exited): the socket is unusable either way.
    }
    try {
      fs.rmSync(socket, { force: true });
    } catch {
      // Best effort: the identity/generation path change still prevents reuse.
    }
  }
}

/**
 * Optional ssh config override for sandboxed environments
 * (WORKDECK_SSH_CONFIG). Unset in production, where the user's own OS ssh
 * config/agent is the credential source per the architecture rules; when
 * set it names a real ssh config file — never a fake credential.
 */
export function sshConfigFileOverride(): string | null {
  const value = process.env['WORKDECK_SSH_CONFIG'];
  return value !== undefined && value.trim() !== '' ? value : null;
}

/**
 * The exact ssh argument vector for a remote command. Exposed so the
 * interactive challenge flow can spawn the same transport without
 * BatchMode (prompt watching) and so later gates can reuse it verbatim.
 */
export function sshTargetArgs(
  host: TargetHost,
  remoteArgv: string[],
  options: {
    dataDir?: string;
    /** BatchMode=yes (default) suppresses every interactive prompt. */
    batch?: boolean;
    /** Add ControlMaster=auto + ControlPersist (10 min). */
    control?: boolean;
  } = {},
): string[] {
  if (host.hostId !== undefined && host.workdeckAccessEnabled !== true) {
    throw new AppError(
      ERROR_CODES.HOST_ACCESS_DISABLED,
      'Workdeck access to this host is disabled; explicitly connect before using it.',
      { status: 409 },
    );
  }
  if (host.kind !== 'ssh' || host.hostname === null) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'A ssh target requires a hostname.');
  }
  const dataDir = options.dataDir ?? resolveDataDir();
  if (options.control === true) {
    // The multiplexing socket dir must exist before ssh binds into it.
    fs.mkdirSync(controlDir(dataDir), { recursive: true });
  }
  const args: string[] = ['ssh'];
  if (host.port !== null && host.port !== 22) args.push('-p', String(host.port));
  const configOverride = sshConfigFileOverride();
  if (configOverride !== null) args.push('-F', configOverride);
  args.push(
    '-o',
    `UserKnownHostsFile=${knownHostsPath(dataDir)}`,
    '-o',
    'GlobalKnownHostsFile=/dev/null',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'ConnectTimeout=10',
    '-o',
    `ControlPath=${controlPathFor(dataDir, host)}`,
  );
  if (options.control === true) args.push('-o', 'ControlMaster=auto', '-o', 'ControlPersist=600');
  if (host.authKind === 'password') {
    // Password drafts must reach the server's password prompt even when the
    // user's ssh config prefers public-key or keyboard-interactive auth.
    args.push('-o', 'PreferredAuthentications=password', '-o', 'PubkeyAuthentication=no');
  }
  if (options.batch !== false) args.push('-o', 'BatchMode=yes');
  args.push(`${host.username ?? ''}@${host.hostname}`, '--', buildRemoteCommand(remoteArgv));
  return args;
}

// ---------------------------------------------------------------------------
// runTarget
// ---------------------------------------------------------------------------

/**
 * Run `argv` on `host` and return its exit code and captured output. A
 * command that runs and exits nonzero RESOLVES with that code; only spawn
 * failures (binary missing) reject (Node ENOENT error).
 */
export async function runTarget(
  host: TargetHost,
  argv: string[],
  options: RunTargetOptions = {},
): Promise<RunTargetResult> {
  if (argv.length === 0 || typeof argv[0] !== 'string' || argv[0] === '') {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'argv must be a non-empty explicit vector.');
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TARGET_TIMEOUT_MS;
  const maxBuffer = options.maxBufferBytes ?? DEFAULT_TARGET_MAX_BUFFER;
  const runArgs =
    host.kind === 'ssh' ? sshTargetArgs(host, argv, options).slice(1) : argv.slice(1);
  const binary = host.kind === 'ssh' ? 'ssh' : argv[0];

  try {
    const { stdout, stderr } = await execFileAsync(binary, runArgs, {
      ...(host.kind === 'local' ? { cwd: options.cwd, env: options.env } : {}),
      timeout: timeoutMs,
      maxBuffer,
      windowsHide: true,
      encoding: 'utf8',
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const err = error as NodeJS.ErrnoException & {
      code?: unknown;
      killed?: boolean;
      stdout?: string;
      stderr?: string;
    };
    // Binary missing: reject with the original error so callers can decide
    // (e.g. the git probe reports available=false instead of an API error).
    if (err.code === 'ENOENT') throw error;
    if (typeof err.code === 'number') {
      return { code: err.code, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
    }
    if (err.killed === true) {
      // Our timeout fired before the command finished.
      return { code: 124, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// ssh failure classification
// ---------------------------------------------------------------------------

export type SshFailureKind =
  | 'auth'
  | 'host_key_changed'
  | 'host_key_untrusted'
  | 'unreachable'
  | 'timeout'
  | 'unknown';

/**
 * Classify a failed ssh invocation from its exit code and stderr. The
 * host-key-changed marker is matched exactly and explicitly — a changed key
 * is NEVER silently accepted (the caller must surface it as a challenge).
 * A plain "Host key verification failed" means the target was never
 * trusted through the fingerprint flow (there is no auto-trust, ever).
 */
export function classifySshFailure(result: Pick<RunTargetResult, 'code' | 'stderr'>): SshFailureKind {
  if (result.code === 124) return 'timeout';
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED/.test(result.stderr)) return 'host_key_changed';
  if (
    /Permission denied|Authentications that can continue|Too many authentication failures/.test(
      result.stderr,
    )
  ) {
    return 'auth';
  }
  if (/Host key verification failed/.test(result.stderr)) return 'host_key_untrusted';
  if (
    /Connection refused|timed out|No route to host|Network is unreachable|Could not resolve hostname|Connection closed by remote host|Connection reset/i.test(
      result.stderr,
    )
  ) {
    return 'unreachable';
  }
  return 'unknown';
}
