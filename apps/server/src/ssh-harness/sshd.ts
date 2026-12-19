/**
 * Real-sshd test harness — genuine end-to-end SSH with zero fakery.
 *
 * Spawns the system `/usr/sbin/sshd` (verified to exist; if it is missing
 * the caller must report a blocker, never fake) on a free localhost port
 * with:
 * - a freshly generated ed25519 host key (`ssh-keygen`),
 * - a temp `authorized_keys` containing freshly generated client keypairs,
 * - `StrictModes no`, `UsePAM no`, `PasswordAuthentication no`, key auth
 *   enabled.
 *
 * Two client keypairs are generated: one WITHOUT a passphrase and one WITH
 * — the passphrase one exercises the real ephemeral `key_passphrase`
 * challenge flow against the real sshd.
 *
 * The ssh CLIENT side is isolated through `WORKDECK_SSH_CONFIG`: the runner
 * accepts an optional real ssh config file override for sandboxed
 * environments (unset in production, where the user's OS ssh config/agent
 * is the credential source). The generated config points `Host 127.0.0.1`
 * at the harness identities with `IdentitiesOnly yes`.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const SSHD_BINARY = '/usr/sbin/sshd';
export const HARNESS_PASSPHRASE = 'harness-top-secret-passphrase-7f3a';

export type HarnessAuth = 'plain' | 'passphrase';

export interface HarnessKey {
  privatePath: string;
  publicPath: string;
  /** The key's `SHA256:…` fingerprint as printed by `ssh-keygen -lf`. */
  fingerprint(): Promise<string>;
}

export interface SshdHarness {
  port: number;
  hostname: string;
  username: string;
  /** Workdeck data dir for the app under test (known_hosts lives here). */
  dataDir: string;
  sandboxDir: string;
  hostKeyPath: string;
  authorizedKeysPath: string;
  sshConfigPath: string;
  passphrase: string;
  keys: Record<HarnessAuth, HarnessKey>;
  /** `SHA256:…` fingerprint of the harness host key (via ssh-keygen -lf). */
  hostKeyFingerprint(): Promise<string>;
  /** Contents of the managed known_hosts file (may not exist yet). */
  knownHosts(): string;
  /** Tail of the sshd stderr log (diagnostics for test failures). */
  logTail(lines: number): string;
  /** Rewrite authorized_keys (auth-failure scenarios), then restore. */
  setAuthorized(keys: HarnessAuth[]): void;
  /** Point WORKDECK_SSH_CONFIG at the sandbox config; returns restore(). */
  activateClientConfig(): () => void;
  stop(): Promise<void>;
}

export interface StartSshdOptions {
  /** Which freshly generated client keys the sshd will accept. */
  authorize: HarnessAuth[];
}

/** Verify the real sshd binary exists — a missing binary is a blocker. */
export function assertSshdAvailable(): void {
  if (!fs.existsSync(SSHD_BINARY)) {
    throw new Error(
      `Real sshd harness requires ${SSHD_BINARY}, which is not installed; cannot fake SSH.`,
    );
  }
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join('/tmp/opencode', prefix));
}

async function keygen(args: string[]): Promise<void> {
  await execFileAsync('ssh-keygen', args, { windowsHide: true });
}

async function fingerprintOf(keyPath: string): Promise<string> {
  const { stdout } = await execFileAsync('ssh-keygen', ['-lf', keyPath]);
  const fields = stdout.trim().split(/\s+/);
  const fingerprint = fields[1];
  if (fingerprint === undefined || !fingerprint.startsWith('SHA256:')) {
    throw new Error(`Could not read fingerprint of ${keyPath}: ${stdout.trim()}`);
  }
  return fingerprint;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function waitForPort(port: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = (): void => {
      const socket = net.connect({ port, host: '127.0.0.1' });
      socket.once('connect', () => {
        socket.destroy();
        resolve();
      });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() > deadline) {
          reject(new Error(`sshd did not accept connections on port ${port}`));
          return;
        }
        setTimeout(attempt, 100);
      });
    };
    attempt();
  });
}

function signalProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

async function stopChild(child: ChildProcess): Promise<void> {
  const exited =
    child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise<void>((resolve) => child.once('exit', () => resolve()));
  signalProcessGroup(child, 'SIGTERM');
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    exited,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 2_000);
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (child.exitCode === null && child.signalCode === null) signalProcessGroup(child, 'SIGKILL');
  // Reap the direct child before removing files it may still be using.
  await exited;
  // sshd can fork connection handlers; they share the harness-only process group.
  signalProcessGroup(child, 'SIGKILL');
}

/** Start a genuine sshd. Rejects (never fakes) if it cannot run. */
export async function startSshd(options: StartSshdOptions): Promise<SshdHarness> {
  assertSshdAvailable();

  const sandboxDir = makeTempDir('workdeck-sshd-');
  const dataDir = makeTempDir('workdeck-sshd-data-');
  const hostKeyPath = path.join(sandboxDir, 'host_ed25519');
  const plainPrivate = path.join(sandboxDir, 'id_plain');
  const passphrasePrivate = path.join(sandboxDir, 'id_passphrase');
  const authorizedKeysPath = path.join(sandboxDir, 'authorized_keys');

  let child: ChildProcess | undefined;
  try {
  await keygen(['-t', 'ed25519', '-N', '', '-f', hostKeyPath, '-q', '-C', 'workdeck-harness-host']);
  await keygen(['-t', 'ed25519', '-N', '', '-f', plainPrivate, '-q', '-C', 'workdeck-plain']);
  await keygen([
    '-t',
    'ed25519',
    '-N',
    HARNESS_PASSPHRASE,
    '-f',
    passphrasePrivate,
    '-q',
    '-C',
    'workdeck-passphrase',
  ]);

  const plainKey: HarnessKey = {
    privatePath: plainPrivate,
    publicPath: `${plainPrivate}.pub`,
    fingerprint: () => fingerprintOf(plainPrivate),
  };
  const passphraseKey: HarnessKey = {
    privatePath: passphrasePrivate,
    publicPath: `${passphrasePrivate}.pub`,
    fingerprint: () => fingerprintOf(passphrasePrivate),
  };

  const writeAuthorized = (keys: HarnessAuth[]): void => {
    const lines = keys.map(
      (key) => `${fs.readFileSync((key === 'plain' ? plainKey : passphraseKey).publicPath, 'utf8').trim()}\n`,
    );
    fs.writeFileSync(authorizedKeysPath, lines.join(''), 'utf8');
  };
  writeAuthorized(options.authorize);

  const configPath = path.join(sandboxDir, 'sshd_config');
  fs.writeFileSync(
    configPath,
    [
      `PidFile ${path.join(sandboxDir, 'sshd.pid')}`,
      'ListenAddress 127.0.0.1',
      `HostKey ${hostKeyPath}`,
      `AuthorizedKeysFile ${authorizedKeysPath}`,
      'StrictModes no',
      'UsePAM no',
      'PasswordAuthentication no',
      'KbdInteractiveAuthentication no',
      'PubkeyAuthentication yes',
      // The auth-failure scenarios intentionally fail auth repeatedly from
      // one address; OpenSSH's per-source penalty would then refuse every
      // later connection (including keyscans) for ~15s.
      'PerSourcePenalties no',
      'LogLevel VERBOSE',
      '',
    ].join('\n'),
    'utf8',
  );

  const port = await freePort();
  child = spawn(SSHD_BINARY, [
    '-D',
    '-e',
    '-f',
    configPath,
    '-p',
    String(port),
  ], { detached: true });
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });

  try {
    await waitForPort(port, 10_000);
  } catch (error) {
    await stopChild(child);
    throw new Error(`sshd failed to start: ${(error as Error).message}\nsshd stderr:\n${stderr}`, {
      cause: error,
    });
  }

  const username = os.userInfo().username;
  const sshConfigPath = path.join(sandboxDir, 'ssh_client_config');
  const identityLines = options.authorize.map(
    (key) =>
      `  IdentityFile ${key === 'plain' ? plainPrivate : passphrasePrivate}`,
  );
  fs.writeFileSync(
    sshConfigPath,
    [`Host 127.0.0.1`, `  User ${username}`, ...identityLines, '  IdentitiesOnly yes', ''].join(
      '\n',
    ),
    'utf8',
  );

  const knownHostsFile = (): string => {
    try {
      return fs.readFileSync(path.join(dataDir, 'known_hosts'), 'utf8');
    } catch {
      return '';
    }
  };

  return {
    port,
    hostname: '127.0.0.1',
    username,
    dataDir,
    sandboxDir,
    hostKeyPath,
    authorizedKeysPath,
    sshConfigPath,
    passphrase: HARNESS_PASSPHRASE,
    keys: { plain: plainKey, passphrase: passphraseKey },
    hostKeyFingerprint: () => fingerprintOf(hostKeyPath),
    knownHosts: knownHostsFile,
    logTail: (lines: number): string =>
      stderr.trim().split('\n').slice(-lines).join('\n'),
    setAuthorized: writeAuthorized,
    activateClientConfig(): () => void {
      const previous = process.env['WORKDECK_SSH_CONFIG'];
      process.env['WORKDECK_SSH_CONFIG'] = sshConfigPath;
      return () => {
        if (previous === undefined) delete process.env['WORKDECK_SSH_CONFIG'];
        else process.env['WORKDECK_SSH_CONFIG'] = previous;
      };
    },
    stop: async (): Promise<void> => {
      try {
        await stopChild(child!);
      } finally {
        fs.rmSync(sandboxDir, { recursive: true, force: true });
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    },
  };
  } catch (error) {
    if (child) await stopChild(child);
    fs.rmSync(sandboxDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    throw error;
  }
}
