/**
 * tmux session manager — one isolated tmux server per project
 * (`tmux -L wd-<projectId>`), one session per terminal (`wd-t-<terminalId>`).
 *
 * Every tmux invocation uses explicit argv: `tmux -L <socket> -f
 * <WORKDECK_DATA_DIR>/tmux.conf <args>` — never a shell string. The `-f`
 * config is Workdeck's own and only ever applies to these `-L` servers;
 * the user's default tmux server and config are never touched.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { TMUX_SESSION_PREFIX, TMUX_SOCKET_PREFIX, type Runtime } from '@workdeck/shared';
import { AppError } from './errors.js';
import { runTarget, shSingleQuote, type TargetHost } from '../target/runner.js';
import { RuntimeActivityBridge, type RuntimeLaunch } from './runtime-activity.js';
import { runtimeLookupScript, runtimePathExport } from '../target/runtime-path.js';
import {
  ArtifactRegistrationBridge,
  type ArtifactContextLaunch,
  type ArtifactRegistryRegistration,
} from './artifact-registration.js';
import type { ArtifactRegistrationService } from '../artifacts/auth.js';
import type { RuntimeActivityService } from '../plugins/activity.js';

/** Minimal project reference needed to address a project's tmux server. */
export interface TmuxProjectRef {
  readonly id: string;
}

/** Minimal terminal reference needed to address (and create) its session. */
export interface TmuxTerminalRef {
  readonly id: string;
  readonly cwd: string;
  readonly runtime?: Runtime;
  readonly startupCommand?: string | null;
}

export type TmuxHost = TargetHost;

function remoteArgs(projectId: string, ...args: string[]): string[] {
  // Match the local session's UTF-8 fallback so remote tmux/shell handling
  // preserves Unicode paths and command input.
  return [
    'env',
    'LC_ALL=C.UTF-8',
    'LANG=C.UTF-8',
    'tmux',
    '-L',
    tmuxSocketName(projectId),
    '-f',
    '/dev/null',
    ...args,
  ];
}

/** Workdeck's dedicated tmux config (applies only to Workdeck `-L` servers). */
const TMUX_CONF = [
  'set -g status off',
  'set -g remain-on-exit on',
  'set -g escape-time 10',
  'set -g default-terminal "xterm-256color"',
  'set -s set-clipboard external',
  'set-window-option -g allow-passthrough on',
].join('\n');

/** Socket name for a project's isolated tmux server. */
export function tmuxSocketName(projectId: string): string {
  return `${TMUX_SOCKET_PREFIX}${projectId}`;
}

/** Session name for a terminal inside its project's tmux server. */
export function tmuxSessionName(terminalId: string): string {
  return `${TMUX_SESSION_PREFIX}${terminalId}`;
}

/** Resolve WORKDECK_DATA_DIR (default ./data, matching .env.example). */
export function resolveDataDir(): string {
  const fromEnv = process.env['WORKDECK_DATA_DIR'];
  return fromEnv !== undefined && fromEnv !== '' ? fromEnv : './data';
}

interface TmuxResult {
  /** 0 on success, the process exit code otherwise. */
  code: number;
  stdout: string;
  stderr: string;
}

function execTmux(
  socket: string,
  confPath: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): Promise<TmuxResult> {
  return new Promise((resolve, reject) => {
    execFile(
      'tmux',
      ['-L', socket, '-f', confPath, ...args],
      { encoding: 'utf8', windowsHide: true, env },
      (error, stdout, stderr) => {
        if (error !== null && typeof error.code !== 'number') {
          // Spawn failure (e.g. ENOENT): tmux itself is unavailable.
          reject(new AppError('TMUX_UNAVAILABLE', 'tmux is not available'));
          return;
        }
        resolve({ code: error === null ? 0 : (error.code as number), stdout, stderr });
      },
    );
  });
}

/** The user's default shell, with a safe fallback. */
function defaultShell(): string {
  const shell = process.env['SHELL'];
  if (shell !== undefined && shell !== '' && fs.existsSync(shell)) return shell;
  return '/bin/bash';
}

/**
 * Artifact context environment is exported in the shell command run by tmux
 * so both the launched runtime/custom command and the interactive fallback
 * shell inherit it. Only non-secret paths enter the environment/argv; the
 * scoped token stays inside the private 0600 context file.
 */
function artifactEnvironmentPrefix(launch: ArtifactContextLaunch | null): string {
  if (launch === null) return '';
  return `export WORKDECK_ARTIFACT_CONTEXT=${shSingleQuote(launch.contextFile)}; export PATH=${shSingleQuote(launch.binDir)}:"$PATH"; `;
}

function artifactCliPath(launch: ArtifactContextLaunch): string {
  return launch.host.kind === 'local'
    ? path.join(launch.binDir, 'workdeck')
    : path.posix.join(launch.binDir, 'workdeck');
}

/** Start the configured shell with its login environment, optionally running a command in it. */
export function loginShellCommand(shellPath: string, command?: string): string {
  const shell = `exec ${shSingleQuote(shellPath)} -l -i`;
  return command === undefined ? shell : `${shell} -c ${shSingleQuote(command)}`;
}

/**
 * tmux evaluates its shell-command once through the target's shell. Runtime
 * CLIs return to Workdeck's default shell when they exit; custom commands are
 * intentionally user-authored shell code and are run once as such.
 */
function runtimeCommand(
  terminal: TmuxTerminalRef,
  shellPath: string,
  launch?: RuntimeLaunch | null,
  artifactLaunch?: ArtifactContextLaunch | null,
  loginShell = false,
): string | undefined {
  const shell = loginShell ? loginShellCommand(shellPath) : `exec ${shSingleQuote(shellPath)}`;
  const prefix = artifactEnvironmentPrefix(artifactLaunch ?? null);
  switch (terminal.runtime ?? 'shell') {
    case 'shell':
      if (artifactLaunch === undefined || artifactLaunch === null) return undefined;
      return `${prefix}${shell}`;
    case 'claude': {
      const command = `${runtimePathExport()}${launch?.command ?? `claude; ${shell}`}`;
      return `${prefix}${loginShell && launch !== null && launch !== undefined ? loginShellCommand(shellPath, command) : command}`;
    }
    case 'opencode': {
      const command = `${runtimePathExport()}${launch?.command ?? `opencode; ${shell}`}`;
      return `${prefix}${loginShell && launch !== null && launch !== undefined ? loginShellCommand(shellPath, command) : command}`;
    }
    case 'custom': {
      if (terminal.startupCommand === undefined || terminal.startupCommand === null || terminal.startupCommand === '') {
        throw new AppError('VALIDATION_ERROR', 'custom runtime requires a startup command');
      }
      const command = `${terminal.startupCommand}; ${shell}`;
      return `${prefix}${loginShell ? loginShellCommand(shellPath, command) : command}`;
    }
  }
}

function launchArgs(
  terminal: TmuxTerminalRef,
  shellPath: string,
  launch?: RuntimeLaunch | null,
  artifactLaunch?: ArtifactContextLaunch | null,
  loginShell = false,
): string[] {
  const command = runtimeCommand(terminal, shellPath, launch, artifactLaunch, loginShell);
  return command === undefined ? [] : [command];
}

/** UTF-8 capable environment for the session's shell. */
function sessionEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, TERM: 'xterm-256color' };
  if (!env['LC_ALL'] && !env['LANG']) env['LC_ALL'] = 'C.UTF-8';
  return env;
}

/** tmux stderr when no server is running for the requested socket. */
function isNoServer(stderr: string): boolean {
  return /no server running|error connecting to/i.test(stderr);
}

export class TmuxManager {
  private readonly confPath: string;
  private readonly runtimeActivity: RuntimeActivityBridge;
  private readonly artifactRegistration: ArtifactRegistrationBridge;

  constructor(readonly dataDir: string) {
    this.confPath = path.join(dataDir, 'tmux.conf');
    this.runtimeActivity = new RuntimeActivityBridge(dataDir);
    this.artifactRegistration = new ArtifactRegistrationBridge(dataDir);
  }

  setRuntimeActivity(service: RuntimeActivityService): void {
    this.runtimeActivity.setService(service);
  }

  setArtifactRegistration(
    registration: ArtifactRegistrationService,
    registry: ArtifactRegistryRegistration,
  ): void {
    this.artifactRegistration.setServices(registration, registry);
  }

  async dispose(): Promise<void> {
    await Promise.all([this.runtimeActivity.dispose(), this.artifactRegistration.dispose()]);
  }

  /** Remote tmux commands always use the project's isolated server/socket. */
  async remoteCommand(
    host: TmuxHost,
    projectId: string,
    args: string[],
    options: { allowMissingSession?: boolean } = {},
  ): Promise<void> {
    const result = await runTarget(host, remoteArgs(projectId, ...args), {
      dataDir: this.dataDir,
      timeoutMs: 20_000,
    });
    if (result.code !== 0) {
      if (/Permission denied|Authentication failed/i.test(result.stderr)) {
        throw new AppError('SSH_AUTH_FAILED', 'SSH authentication failed; configure a key or agent.');
      }
      if (
        options.allowMissingSession === true &&
        result.code !== 255 &&
        result.code !== 124 &&
        /(?:^|\n)(?:can't find session:|session not found\b|no server running\b)/i.test(result.stderr)
      ) {
        return;
      }
      throw new AppError('TMUX_UNAVAILABLE', 'remote tmux command failed');
    }
  }

  async remoteHasSession(host: TmuxHost, projectId: string, terminalId: string): Promise<boolean> {
    const result = await runTarget(host, remoteArgs(projectId, 'has-session', '-t', tmuxSessionName(terminalId)), {
      dataDir: this.dataDir, timeoutMs: 20_000,
    });
    return result.code === 0;
  }

  /** Resolve an executable shell path on the SSH target, never on Workdeck. */
  private async remoteShell(host: TmuxHost): Promise<string> {
    const probe = await runTarget(host, ['printenv', 'SHELL'], {
      dataDir: this.dataDir,
      timeoutMs: 10_000,
    });
    const candidate = probe.code === 0 ? probe.stdout.trim() : '';
    if (candidate.startsWith('/') && !/[\0\r\n]/.test(candidate)) {
      const executable = await runTarget(host, ['test', '-x', candidate], {
        dataDir: this.dataDir,
        timeoutMs: 10_000,
      });
      if (executable.code === 0) return candidate;
    }
    return '/bin/bash';
  }

  async ensureRemoteSession(host: TmuxHost, projectId: string, terminal: TmuxTerminalRef, cols: number, rows: number): Promise<void> {
    if (await this.remoteHasSession(host, projectId, terminal.id)) {
      await this.remoteCommand(host, projectId, ['set-option', '-s', 'set-clipboard', 'external']);
      await this.remoteCommand(host, projectId, ['set-window-option', '-g', 'allow-passthrough', 'on']);
      await this.remoteCommand(host, projectId, [
        'set-window-option', '-t', tmuxSessionName(terminal.id), 'allow-passthrough', 'on',
      ]);
      return;
    }
    const runtime = terminal.runtime === 'claude' || terminal.runtime === 'opencode' ? terminal.runtime : null;
    if (runtime !== null) {
      const check = await runTarget(host, ['sh', '-c', runtimeLookupScript(), 'workdeck', runtime], {
        dataDir: this.dataDir, timeoutMs: 10_000,
      });
      if (check.code !== 0) throw new AppError('RUNTIME_NOT_FOUND', `Runtime '${runtime}' is not installed on the target.`);
    }
    const plainShell = terminal.runtime === undefined || terminal.runtime === 'shell';
    let runtimeLaunch: RuntimeLaunch | null = null;
    let artifactLaunch: ArtifactContextLaunch | null = null;
    let sessionCreated = false;
    const cleanupPrepared = async (): Promise<void> => {
      const artifact = artifactLaunch;
      artifactLaunch = null;
      if (artifact !== null) await this.artifactRegistration.discard(artifact).catch(() => undefined);
      const launch = runtimeLaunch;
      runtimeLaunch = null;
      if (launch !== null) await this.runtimeActivity.discard(host, launch.spool).catch(() => undefined);
    };
    try {
      if (plainShell) {
        artifactLaunch = await this.artifactRegistration.prepare(host, projectId, terminal);
        const shellPath = await this.remoteShell(host);
        const startupArgs = launchArgs(terminal, shellPath, null, artifactLaunch, true);
        await this.remoteCommand(host, projectId, [
          'new-session', '-d', '-s', tmuxSessionName(terminal.id), '-c', terminal.cwd,
          '-x', String(cols), '-y', String(rows), ...(startupArgs.length > 0 ? startupArgs : [loginShellCommand(shellPath)]),
        ]);
      } else {
        const shellPath = await this.remoteShell(host);
        artifactLaunch = await this.artifactRegistration.prepare(host, projectId, terminal);
        runtimeLaunch = await this.runtimeActivity.prepare(
          host, projectId, terminal, shellPath, artifactLaunch === null
            ? undefined
            : shSingleQuote(artifactCliPath(artifactLaunch)),
        );
        const startupArgs = launchArgs(terminal, shellPath, runtimeLaunch, artifactLaunch, true);
        await this.remoteCommand(host, projectId, [
          'new-session', '-d', '-s', tmuxSessionName(terminal.id), '-c', terminal.cwd,
          '-x', String(cols), '-y', String(rows), ...startupArgs,
        ]);
      }
      sessionCreated = true;
    } catch (error) {
      if (!sessionCreated) await cleanupPrepared();
      throw error;
    }
    if (runtimeLaunch !== null) this.runtimeActivity.started(host, projectId, terminal, runtimeLaunch);
    if (artifactLaunch !== null) this.artifactRegistration.started(artifactLaunch);
    // This isolated server has no user config; turn off Workdeck's status line.
    await this.remoteCommand(host, projectId, ['set-option', '-g', 'status', 'off']);
    await this.remoteCommand(host, projectId, ['set-option', '-g', 'default-terminal', 'xterm-256color']);
    await this.remoteCommand(host, projectId, ['set-option', '-s', 'set-clipboard', 'external']);
    await this.remoteCommand(host, projectId, ['set-window-option', '-g', 'allow-passthrough', 'on']);
    await this.remoteCommand(host, projectId, [
      'set-window-option', '-t', tmuxSessionName(terminal.id), 'allow-passthrough', 'on',
    ]);
  }

  async restartRemoteSession(
    host: TmuxHost,
    projectId: string,
    terminal: TmuxTerminalRef,
    cols: number,
    rows: number,
  ): Promise<void> {
    if (await this.remoteHasSession(host, projectId, terminal.id)) {
      await this.killRemoteSession(host, projectId, terminal.id);
    }
    await this.ensureRemoteSession(host, projectId, terminal, cols, rows);
  }

  async restartSession(
    project: TmuxProjectRef,
    terminal: TmuxTerminalRef,
    cols: number,
    rows: number,
  ): Promise<void> {
    if (await this.hasSession(project.id, terminal.id)) {
      await this.killSession(project.id, terminal.id);
    }
    await this.ensureSession(project, terminal, cols, rows);
  }

  async killRemoteSession(host: TmuxHost, projectId: string, terminalId: string): Promise<void> {
    let commandFailed = false;
    let commandError: unknown;
    try {
      await this.remoteCommand(
        host,
        projectId,
        ['kill-session', '-t', tmuxSessionName(terminalId)],
        { allowMissingSession: true },
      );
    } catch (error) {
      commandFailed = true;
      commandError = error;
    }
    const outcomes = await Promise.allSettled([
      this.runtimeActivity.revoke(terminalId),
      this.artifactRegistration.revoke(terminalId),
    ]);
    if (commandFailed) throw commandError;
    const rejected = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
    if (rejected !== undefined) throw rejected.reason;
  }

  async remoteSessionList(host: TmuxHost, projectId: string): Promise<string[]> {
    const result = await runTarget(host, remoteArgs(projectId, 'list-sessions', '-F', '#{session_name}'), {
      dataDir: this.dataDir, timeoutMs: 20_000,
    });
    if (result.code !== 0) return [];
    return result.stdout.split('\n').filter(Boolean);
  }

  /** argv prefix shared by every Workdeck tmux invocation. */
  private baseArgs(projectId: string): string[] {
    return ['-L', tmuxSocketName(projectId), '-f', this.confPath];
  }

  /** Explicit argv for `tmux attach` against a terminal's session. */
  attachArgs(projectId: string, terminalId: string): string[] {
    return [...this.baseArgs(projectId), 'attach', '-t', tmuxSessionName(terminalId)];
  }

  /** Create the data dir and Workdeck's own tmux config if missing. */
  private ensureConf(): void {
    fs.mkdirSync(this.dataDir, { recursive: true });
    if (!fs.existsSync(this.confPath)) {
      fs.writeFileSync(this.confPath, `${TMUX_CONF}\n`, { mode: 0o600 });
    }
  }

  /** Does the terminal's session exist in the project's tmux server? */
  async hasSession(projectId: string, terminalId: string): Promise<boolean> {
    const result = await execTmux(tmuxSocketName(projectId), this.confPath, [
      'has-session',
      '-t',
      tmuxSessionName(terminalId),
    ]);
    return result.code === 0;
  }

  /**
   * Kill exactly this terminal's session in the project's own tmux server
   * (`-L wd-<projectId>`, session `wd-t-<terminalId>`). Never touches any
   * other session or the user's default server; killing an already-dead
   * session (no server / no session for the socket) is a quiet no-op.
   */
  async killSession(projectId: string, terminalId: string): Promise<void> {
    // A non-zero exit here means the session was already gone; the result
    // is intentionally ignored. A spawn failure (tmux missing) still rejects
    // with TMUX_UNAVAILABLE — honest, not a silent success.
    let commandFailed = false;
    let commandError: unknown;
    try {
      await execTmux(tmuxSocketName(projectId), this.confPath, [
        'kill-session',
        '-t',
        tmuxSessionName(terminalId),
      ]);
    } catch (error) {
      commandFailed = true;
      commandError = error;
    }
    const outcomes = await Promise.allSettled([
      this.runtimeActivity.revoke(terminalId),
      this.artifactRegistration.revoke(terminalId),
    ]);
    if (commandFailed) throw commandError;
    const rejected = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
    if (rejected !== undefined) throw rejected.reason;
  }

  /**
   * Session names currently live in the project's tmux server (for
   * reconcile). Empty when no server is running for the socket.
   */
  async sessionList(projectId: string): Promise<string[]> {
    const result = await execTmux(tmuxSocketName(projectId), this.confPath, [
      'list-sessions',
      '-F',
      '#{session_name}',
    ]);
    if (result.code === 0) {
      return result.stdout.split('\n').filter((line) => line !== '');
    }
    if (isNoServer(result.stderr)) return [];
    throw new AppError('TMUX_UNAVAILABLE', 'failed to list tmux sessions');
  }

  /**
   * Idempotently make sure the terminal's session exists, creating it with
   * the resolved cwd and initial grid if missing. A repeat call never
   * duplicates the shell: existence is probed first and a lost creation
   * race is detected instead of producing a second session.
   */
  async ensureSession(
    project: TmuxProjectRef,
    terminal: TmuxTerminalRef,
    cols: number,
    rows: number,
  ): Promise<void> {
    if (!Number.isInteger(cols) || cols < 1 || cols > 500) {
      throw new AppError('VALIDATION_ERROR', 'terminal columns out of range');
    }
    if (!Number.isInteger(rows) || rows < 1 || rows > 500) {
      throw new AppError('VALIDATION_ERROR', 'terminal rows out of range');
    }
    if (terminal.cwd === '') {
      throw new AppError('DIRECTORY_NOT_FOUND', 'terminal working directory is empty');
    }
    let isDirectory: boolean;
    try {
      isDirectory = fs.statSync(terminal.cwd).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) {
      throw new AppError('DIRECTORY_NOT_FOUND', 'terminal working directory does not exist');
    }

    this.ensureConf();
    await execTmux(tmuxSocketName(project.id), this.confPath, [
      'set-option', '-s', 'set-clipboard', 'external',
    ]);
    await execTmux(tmuxSocketName(project.id), this.confPath, [
      'set-window-option', '-g', 'allow-passthrough', 'on',
    ]);
    if (await this.hasSession(project.id, terminal.id)) {
      await execTmux(tmuxSocketName(project.id), this.confPath, [
        'set-window-option', '-t', tmuxSessionName(terminal.id), 'allow-passthrough', 'on',
      ]);
      return;
    }

    const runtime = terminal.runtime === 'claude' || terminal.runtime === 'opencode' ? terminal.runtime : null;
    if (runtime !== null) {
      const check = await runTarget({ kind: 'local', hostname: null, port: null, username: null }, [
        'sh', '-c', runtimeLookupScript(), 'workdeck', runtime,
      ], { dataDir: this.dataDir, timeoutMs: 10_000 });
      if (check.code !== 0) throw new AppError('RUNTIME_NOT_FOUND', `Runtime '${runtime}' is not installed.`);
    }
    const host: TargetHost = { kind: 'local', hostname: null, port: null, username: null };
    const shellPath = defaultShell();
    let runtimeLaunch: RuntimeLaunch | null = null;
    let artifactLaunch: ArtifactContextLaunch | null = null;
    let sessionCreated = false;
    const cleanupPrepared = async (): Promise<void> => {
      const artifact = artifactLaunch;
      artifactLaunch = null;
      if (artifact !== null) await this.artifactRegistration.discard(artifact).catch(() => undefined);
      const launch = runtimeLaunch;
      runtimeLaunch = null;
      if (launch !== null) await this.runtimeActivity.discard(host, launch.spool).catch(() => undefined);
    };
    try {
      artifactLaunch = await this.artifactRegistration.prepare(host, project.id, terminal);
      runtimeLaunch = await this.runtimeActivity.prepare(
        host, project.id, terminal, shellPath, artifactLaunch === null
          ? undefined
          : shSingleQuote(artifactCliPath(artifactLaunch)),
      );
      const startupArgs = launchArgs(terminal, shellPath, runtimeLaunch, artifactLaunch);
      const result = await execTmux(
        tmuxSocketName(project.id),
        this.confPath,
        [
          'new-session',
          '-d',
          '-s',
          tmuxSessionName(terminal.id),
          '-c',
          terminal.cwd,
          '-x',
          String(cols),
          '-y',
          String(rows),
          ...(startupArgs.length > 0 ? startupArgs : [defaultShell()]),
        ],
        sessionEnv(),
      );
      if (result.code !== 0) {
        // A concurrent creator may have won the check-then-create race; the
        // session existing now still means success.
        if (await this.hasSession(project.id, terminal.id)) {
          await cleanupPrepared();
          return;
        }
        throw new AppError('TMUX_UNAVAILABLE', 'failed to create tmux session');
      }
      sessionCreated = true;
    } catch (error) {
      if (!sessionCreated) await cleanupPrepared();
      throw error;
    }
    if (runtimeLaunch !== null) this.runtimeActivity.started(host, project.id, terminal, runtimeLaunch);
    if (artifactLaunch !== null) this.artifactRegistration.started(artifactLaunch);
    await execTmux(tmuxSocketName(project.id), this.confPath, [
      'set-window-option', '-t', tmuxSessionName(terminal.id), 'allow-passthrough', 'on',
    ]);
  }
}
