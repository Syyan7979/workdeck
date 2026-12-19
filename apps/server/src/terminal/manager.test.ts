import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { tmuxSessionName, tmuxSocketName, TmuxManager } from './manager.js';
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

  afterEach(() => {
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
  });

  it('creates a real tmux session and is idempotent', async () => {
    const terminalId = `term-${randomUUID()}`;
    await manager.ensureSession({ id: projectId }, { id: terminalId, cwd: dataDir }, 80, 24);

    expect(await listSessions()).toEqual([tmuxSessionName(terminalId)]);
    expect(await manager.hasSession(projectId, terminalId)).toBe(true);
    expect(await manager.sessionList(projectId)).toEqual([tmuxSessionName(terminalId)]);

    // Second call must not duplicate the shell.
    await manager.ensureSession({ id: projectId }, { id: terminalId, cwd: dataDir }, 100, 30);
    expect(await listSessions()).toEqual([tmuxSessionName(terminalId)]);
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
