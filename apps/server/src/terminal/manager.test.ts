import { execFile } from 'node:child_process';
import { spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loginShellCommand, tmuxSessionName, tmuxSocketName, TmuxManager } from './manager.js';
import { shSingleQuote } from '../target/runner.js';
const execFileAsync = promisify(execFile);

function confPathFor(dataDir: string): string {
  return path.join(dataDir, 'tmux.conf');
}

/**
 * Real tmux, real processes, no mocks. Every test uses a throwaway data dir
 * and a throwaway tmux socket namespace; the afterEach kill-server only
 * ever targets sockets Workdeck itself created (`-L wd-<projectId>`).
 */
describe('TmuxManager', () => {
  let dataDir: string;
  let tmuxTmpDir: string;
  let manager: TmuxManager;
  const projectId = `proj-${randomUUID()}`;

  beforeAll(() => {
    fs.mkdirSync('/tmp/opencode', { recursive: true });
    tmuxTmpDir = fs.mkdtempSync(path.join('/tmp/opencode', 'wd-tmux-tmp-'));
    // Isolate the created sockets: tmux places -L sockets in TMUX_TMPDIR.
    process.env['TMUX_TMPDIR'] = tmuxTmpDir;
  });

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join('/tmp/opencode', 'wd-tmux-data-'));
    manager = new TmuxManager(dataDir);
  });

  afterEach(async () => {
    await manager.dispose();
    // Kill only the tmux server Workdeck created for this project's socket.
    execFile(
      'tmux',
      ['-L', tmuxSocketName(projectId), '-f', confPathFor(manager.dataDir), 'kill-server'],
      () => {},
    );
  });

  /** Independent verification, not via the manager under test. */
  function listSessionsDirect(callback: (err: Error | null, sessions: string[]) => void): void {
    execFile(
      'tmux',
      [
        '-L',
        tmuxSocketName(projectId),
        '-f',
        confPathFor(manager.dataDir),
        'list-sessions',
        '-F',
        '#{session_name}',
      ],
      { encoding: 'utf8' },
      (error, stdout) => {
        if (error !== null) {
          callback(null, []);
          return;
        }
        callback(
          null,
          stdout.split('\n').filter((line) => line !== ''),
        );
      },
    );
  }

  function listSessions(): Promise<string[]> {
    return new Promise((resolve, reject) => {
      listSessionsDirect((error, sessions) => {
        if (error !== null) reject(error);
        else resolve(sessions);
      });
    });
  }

  it('writes Workdeck’s dedicated tmux config on first use', async () => {
    const terminalId = `term-${randomUUID()}`;
    await manager.ensureSession({ id: projectId }, { id: terminalId, cwd: dataDir }, 80, 24);
    const conf = fs.readFileSync(path.join(dataDir, 'tmux.conf'), 'utf8');
    expect(conf).toContain('set -g status off');
    expect(conf).toContain('set -g remain-on-exit on');
    expect(conf).toContain('set -g escape-time 10');
    expect(conf).toContain('set -g default-terminal "xterm-256color"');
    expect(conf).toContain('set -s set-clipboard external');
    expect(conf).toContain('set-window-option -g allow-passthrough on');
  });

  it('creates a real tmux session and is idempotent', async () => {
    const terminalId = `term-${randomUUID()}`;
    await manager.ensureSession({ id: projectId }, { id: terminalId, cwd: dataDir }, 80, 24);

    expect(await listSessions()).toEqual([tmuxSessionName(terminalId)]);
    const optionArgs = ['-L', tmuxSocketName(projectId), '-f', confPathFor(manager.dataDir)];
    const windowOption = async () => (await execFileAsync('tmux', [
      ...optionArgs, 'show-options', '-w', '-v', '-t', tmuxSessionName(terminalId), 'allow-passthrough',
    ], { encoding: 'utf8' })).stdout.trim();
    expect(await windowOption()).toBe('on');
    const globalWindowOption = await execFileAsync('tmux', [
      ...optionArgs, 'show-options', '-w', '-g', '-v', 'allow-passthrough',
    ], { encoding: 'utf8' });
    expect(globalWindowOption.stdout.trim()).toBe('on');
    const clipboardOption = await execFileAsync('tmux', [
      ...optionArgs, 'show-options', '-s', '-v', 'set-clipboard',
    ], { encoding: 'utf8' });
    expect(clipboardOption.stdout.trim()).toBe('external');
    expect(await manager.hasSession(projectId, terminalId)).toBe(true);
    expect(await manager.sessionList(projectId)).toEqual([tmuxSessionName(terminalId)]);

    // Second call must not duplicate the shell.
    await execFileAsync('tmux', [
      ...optionArgs, 'set-window-option', '-t', tmuxSessionName(terminalId), 'allow-passthrough', 'off',
    ]);
    await manager.ensureSession({ id: projectId }, { id: terminalId, cwd: dataDir }, 100, 30);
    expect(await listSessions()).toEqual([tmuxSessionName(terminalId)]);
    expect(await windowOption()).toBe('on');
  });

  it('invokes the configured login shell interactively and safely quotes its path', () => {
    const shellPath = path.join(dataDir, "account's-shell");
    const argsPath = path.join(dataDir, 'login-shell-args');
    fs.writeFileSync(
      shellPath,
      `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(argsPath)}\n`,
      { mode: 0o700 },
    );

    const result = spawnSync('/bin/sh', ['-c', loginShellCommand(shellPath)], {
      encoding: 'utf8',
    });

    expect(result.status).toBe(0);
    expect(fs.readFileSync(argsPath, 'utf8')).toBe('-l\n-i\n');
  });

  it('loads the configured shell login startup file', () => {
    const startupMarker = path.join(dataDir, 'login-startup-loaded');
    fs.writeFileSync(
      path.join(dataDir, '.bash_profile'),
      `printf loaded > ${JSON.stringify(startupMarker)}\n`,
    );

    const result = spawnSync('/bin/sh', ['-c', loginShellCommand('/bin/bash')], {
      encoding: 'utf8',
      env: { ...process.env, HOME: dataDir },
      input: 'exit\n',
    });

    expect(result.status).toBe(0);
    expect(fs.readFileSync(startupMarker, 'utf8')).toBe('loaded');
  });

  it('runs a runtime command in login-only PATH and preserves quoted runtime arguments', () => {
    const loginBin = path.join(dataDir, 'login-bin');
    const runtimeResult = path.join(dataDir, 'runtime-login-result');
    fs.mkdirSync(loginBin);
    fs.writeFileSync(
      path.join(loginBin, 'runtime-login-probe'),
      `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(runtimeResult)}\n`,
      { mode: 0o700 },
    );
    fs.writeFileSync(
      path.join(dataDir, '.bash_profile'),
      `export PATH=${shSingleQuote(loginBin)}:"$PATH"\n`,
    );

    const runtimeCommand = `runtime-login-probe ${shSingleQuote("arg with spaces 'quoted'")}`;
    const result = spawnSync('/bin/sh', ['-c', loginShellCommand('/bin/bash', runtimeCommand)], {
      encoding: 'utf8',
      env: { ...process.env, HOME: dataDir, PATH: '/usr/bin:/bin' },
      input: 'exit\n',
    });

    expect(result.status).toBe(0);
    expect(fs.readFileSync(runtimeResult, 'utf8')).toBe("arg with spaces 'quoted'\n");
  });

  it('runs custom startup code once and leaves an interactive shell after it exits', async () => {
    const terminalId = `term-${randomUUID()}`;
    await manager.ensureSession(
      { id: projectId },
      {
        id: terminalId,
        cwd: dataDir,
        runtime: 'custom',
        startupCommand: `printf '%s\\n' 'wd-custom-runtime-marker'`,
      },
      80,
      24,
    );
    const args = ['-L', tmuxSocketName(projectId), '-f', confPathFor(manager.dataDir), 'capture-pane', '-p', '-t', tmuxSessionName(terminalId)];
    let capture = '';
    const deadline = Date.now() + 5_000;
    while (!capture.includes('wd-custom-runtime-marker')) {
      const result = await execFileAsync('tmux', args, { encoding: 'utf8' });
      capture = result.stdout;
      if (Date.now() >= deadline) throw new Error(`custom command did not run: ${capture}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const pane = await execFileAsync(
      'tmux',
      ['-L', tmuxSocketName(projectId), '-f', confPathFor(manager.dataDir), 'display-message', '-p', '-t', tmuxSessionName(terminalId), '#{pane_dead}'],
      { encoding: 'utf8' },
    );
    expect(pane.stdout.trim()).toBe('0');
  });

  it('revokes an exited Claude generation while tmux shell survives, then restarts with a fresh generation', async () => {
    const terminalId = `term-${randomUUID()}`;
    const fakeBin = path.join(dataDir, '.opencode', 'bin');
    const argFile = path.join(dataDir, 'claude-args');
    fs.mkdirSync(fakeBin, { recursive: true });
    const claude = path.join(fakeBin, 'claude');
    fs.writeFileSync(claude, '#!/bin/sh\nprintf "%s\\n" "$@" > "$WORKDECK_TEST_ARGS"\nexit 7\n', { mode: 0o700 });
    const previousPath = process.env['PATH'];
    const previousHome = process.env['HOME'];
    const previousArgs = process.env['WORKDECK_TEST_ARGS'];
    process.env['HOME'] = dataDir;
    process.env['PATH'] = `${fakeBin}:${previousPath ?? ''}`;
    process.env['WORKDECK_TEST_ARGS'] = argFile;
    const registered: Array<{ generation: string; terminalId: string }> = [];
    const revoked: Array<{ generation: string; terminalId: string }> = [];
    manager.setRuntimeActivity({
      registerInstance: (instance) => registered.push(instance),
      revokeInstance: (instance) => revoked.push(instance),
      ingest: async () => true,
    });
    try {
      await manager.ensureSession({ id: projectId }, { id: terminalId, cwd: dataDir, runtime: 'claude' }, 80, 24);
      const deadline = Date.now() + 5_000;
      while (!fs.existsSync(argFile) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
      expect(fs.existsSync(argFile)).toBe(true);
      const args = fs.readFileSync(argFile, 'utf8').trim().split('\n');
      expect(args[0]).toBe('--settings');
      const settings = JSON.parse(fs.readFileSync(args[1]!, 'utf8')) as {
        hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
      };
      expect(Object.keys(settings.hooks)).toEqual(['Stop', 'StopFailure', 'Notification']);
      expect(settings.hooks.Stop?.[0]?.hooks[0]?.command).toContain('WORKDECK_EVENT_SPOOL=');
      expect(registered).toHaveLength(1);
      const generation = registered[0]!.generation;
      const spool = path.join(dataDir, 'runtime-activity', projectId, terminalId, generation, 'spool');
      const exitRecord = path.join(spool, 'runtime-exit');
      const exitDeadline = Date.now() + 5_000;
      while (!fs.existsSync(exitRecord) && Date.now() < exitDeadline) await new Promise((resolve) => setTimeout(resolve, 25));
      expect(fs.readFileSync(exitRecord, 'utf8').trim().split('\n')).toEqual([terminalId, generation, '7']);
      expect(await manager.hasSession(projectId, terminalId)).toBe(true);

      const revokeDeadline = Date.now() + 5_000;
      while (revoked.length === 0 && Date.now() < revokeDeadline) await new Promise((resolve) => setTimeout(resolve, 25));
      expect(revoked).toEqual([{ terminalId, generation }]);
      expect(await manager.hasSession(projectId, terminalId)).toBe(true);

      await manager.restartSession(
        { id: projectId }, { id: terminalId, cwd: dataDir, runtime: 'claude' }, 80, 24,
      );
      expect(registered).toHaveLength(2);
      expect(registered[1]!.generation).not.toBe(generation);
      const secondDeadline = Date.now() + 5_000;
      while (revoked.length < 2 && Date.now() < secondDeadline) await new Promise((resolve) => setTimeout(resolve, 25));
      expect(revoked).toEqual([
        { terminalId, generation },
        { terminalId, generation: registered[1]!.generation },
      ]);
    } finally {
      if (previousPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = previousPath;
      if (previousHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = previousHome;
      if (previousArgs === undefined) delete process.env['WORKDECK_TEST_ARGS'];
      else process.env['WORKDECK_TEST_ARGS'] = previousArgs;
    }
  }, 20_000);

  it('reports no session when none was created', async () => {
    const terminalId = `term-${randomUUID()}`;
    expect(await manager.hasSession(projectId, terminalId)).toBe(false);
    expect(await manager.sessionList(projectId)).toEqual([]);
  });

  it('rejects a missing cwd with DIRECTORY_NOT_FOUND', async () => {
    const terminalId = `term-${randomUUID()}`;
    const missing = path.join(dataDir, 'does-not-exist');
    await expect(
      manager.ensureSession({ id: projectId }, { id: terminalId, cwd: missing }, 80, 24),
    ).rejects.toMatchObject({ code: 'DIRECTORY_NOT_FOUND' });
    expect(await manager.hasSession(projectId, terminalId)).toBe(false);
  });

  it('rejects out-of-range grids with VALIDATION_ERROR', async () => {
    const terminalId = `term-${randomUUID()}`;
    await expect(
      manager.ensureSession({ id: projectId }, { id: terminalId, cwd: dataDir }, 0, 24),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(
      manager.ensureSession({ id: projectId }, { id: terminalId, cwd: dataDir }, 80, 501),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });
});
