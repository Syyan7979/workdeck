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
  return ['tmux', '-L', tmuxSocketName(projectId), '-f', '/dev/null', ...args];
}

/** Workdeck's dedicated tmux config (applies only to Workdeck `-L` servers). */
const TMUX_CONF = [
  'set -g status off',
  'set -g remain-on-exit on',
  'set -g escape-time 10',
  'set -g default-terminal "xterm-256color"',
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
 * tmux evaluates its shell-command once through the target's shell. Runtime
 * CLIs return to Workdeck's default shell when they exit; custom commands are
 * intentionally user-authored shell code and are run once as such.
 */
function runtimeCommand(terminal: TmuxTerminalRef, shellPath: string, launch?: RuntimeLaunch | null): string | undefined {
  const shell = shSingleQuote(shellPath);
  switch (terminal.runtime ?? 'shell') {
    case 'shell':
      return undefined;
    case 'claude':
      return launch?.command ?? `claude; exec ${shell}`;
    case 'opencode':
      return launch?.command ?? `opencode; exec ${shell}`;
    case 'custom':
      if (terminal.startupCommand === undefined || terminal.startupCommand === null || terminal.startupCommand === '') {
        throw new AppError('VALIDATION_ERROR', 'custom runtime requires a startup command');
      }
      return `${terminal.startupCommand}; exec ${shell}`;
  }
}

function launchArgs(terminal: TmuxTerminalRef, shellPath: string, launch?: RuntimeLaunch | null): string[] {
  const command = runtimeCommand(terminal, shellPath, launch);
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

  constructor(readonly dataDir: string) {
    this.confPath = path.join(dataDir, 'tmux.conf');
    this.runtimeActivity = new RuntimeActivityBridge(dataDir);
  }

  setRuntimeActivity(service: RuntimeActivityService): void {
    this.runtimeActivity.setService(service);
  }

  async dispose(): Promise<void> {
    await this.runtimeActivity.dispose();
  }

  /** Remote tmux commands always use the project's isolated server/socket. */
  async remoteCommand(host: TmuxHost, projectId: string, args: string[]): Promise<void> {
    const result = await runTarget(host, remoteArgs(projectId, ...args), {
      dataDir: this.dataDir,
      timeoutMs: 20_000,
    });
    if (result.code !== 0) {
      if (/Permission denied|Authentication failed/i.test(result.stderr)) {
        throw new AppError('SSH_AUTH_FAILED', 'SSH authentication failed; configure a key or agent.');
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
    if (await this.remoteHasSession(host, projectId, terminal.id)) return;
    const runtime = terminal.runtime === 'claude' || terminal.runtime === 'opencode' ? terminal.runtime : null;
    if (runtime !== null) {
      const check = await runTarget(host, ['sh', '-c', 'command -v "$1" >/dev/null 2>&1', 'workdeck', runtime], {
        dataDir: this.dataDir, timeoutMs: 10_000,
      });
      if (check.code !== 0) throw new AppError('RUNTIME_NOT_FOUND', `Runtime '${runtime}' is not installed on the target.`);
    }
    const shellPath = terminal.runtime === undefined || terminal.runtime === 'shell'
      ? '/bin/bash'
      : await this.remoteShell(host);
    const launch = await this.runtimeActivity.prepare(host, projectId, terminal, shellPath);
    const startupArgs =
      terminal.runtime === undefined || terminal.runtime === 'shell'
        ? []
        : launchArgs(terminal, shellPath, launch);
    try {
      await this.remoteCommand(host, projectId, ['new-session', '-d', '-s', tmuxSessionName(terminal.id), '-c', terminal.cwd, '-x', String(cols), '-y', String(rows), ...startupArgs]);
    } catch (error) {
      if (launch !== null) await this.runtimeActivity.discard(host, launch.spool);
      throw error;
    }
    if (launch !== null) this.runtimeActivity.started(host, projectId, terminal, launch);
    // This isolated server has no user config; turn off Workdeck's status line.
    await this.remoteCommand(host, projectId, ['set-option', '-g', 'status', 'off']);
    await this.remoteCommand(host, projectId, ['set-option', '-g', 'default-terminal', 'xterm-256color']);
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
    await this.remoteCommand(host, projectId, ['kill-session', '-t', tmuxSessionName(terminalId)]);
    await this.runtimeActivity.revoke(terminalId);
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
    await execTmux(tmuxSocketName(projectId), this.confPath, [
      'kill-session',
      '-t',
      tmuxSessionName(terminalId),
    ]);
    await this.runtimeActivity.revoke(terminalId);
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
    if (await this.hasSession(project.id, terminal.id)) return;

    const runtime = terminal.runtime === 'claude' || terminal.runtime === 'opencode' ? terminal.runtime : null;
    if (runtime !== null) {
      const check = await runTarget({ kind: 'local', hostname: null, port: null, username: null }, [
        'sh', '-c', 'command -v "$1" >/dev/null 2>&1', 'workdeck', runtime,
      ], { dataDir: this.dataDir, timeoutMs: 10_000 });
      if (check.code !== 0) throw new AppError('RUNTIME_NOT_FOUND', `Runtime '${runtime}' is not installed.`);
    }
    const host: TargetHost = { kind: 'local', hostname: null, port: null, username: null };
    const shellPath = defaultShell();
    const launch = await this.runtimeActivity.prepare(host, project.id, terminal, shellPath);
    const startupArgs = launchArgs(terminal, shellPath, launch);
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
        if (launch !== null) await this.runtimeActivity.discard(host, launch.spool);
        return;
      }
      if (launch !== null) await this.runtimeActivity.discard(host, launch.spool);
      throw new AppError('TMUX_UNAVAILABLE', 'failed to create tmux session');
    }
    if (launch !== null) this.runtimeActivity.started(host, project.id, terminal, launch);
  }
}
