import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { AddressInfo } from 'node:net';
import type { LightMyRequestResponse } from 'fastify';
import { openSqlite } from '@workdeck/database';
import type { ArtifactList, Operation, Project, Terminal } from '@workdeck/shared';
import {
  authHeaders,
  buildApp,
  cleanupTestDir,
  makeTempDir,
  openSession,
  SESSION_SECRET,
  type AuthedSession,
  type TestApp,
} from '../ssh-harness/http.js';
import { tmuxSessionName, tmuxSocketName, TmuxManager } from './manager.js';

const execFileAsync = promisify(execFile);

const TEMP_TMUX = fs.mkdtempSync('/tmp/opencode/wd-mgr-artifacts-tmux-');
process.env['TMUX_TMPDIR'] = TEMP_TMUX;
const previousSessionSecret = process.env['WORKDECK_SESSION_SECRET'];
const previousDbPath = process.env['WORKDECK_DB_PATH'];
const previousDataDir = process.env['WORKDECK_DATA_DIR'];
process.env['WORKDECK_SESSION_SECRET'] = SESSION_SECRET;

afterAll(() => {
  if (previousSessionSecret === undefined) delete process.env['WORKDECK_SESSION_SECRET'];
  else process.env['WORKDECK_SESSION_SECRET'] = previousSessionSecret;
  fs.rmSync(TEMP_TMUX, { recursive: true, force: true });
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sq(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

interface Fixture {
  test: TestApp;
  session: AuthedSession;
  projectId: string;
  terminalId: string;
  root: string;
  rootBase: string;
  cleanup(): Promise<void>;
}

async function inject(
  test: TestApp,
  session: AuthedSession,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: unknown,
): Promise<LightMyRequestResponse> {
  return test.app.inject({
    method,
    url,
    headers: authHeaders(session),
    ...(method !== 'GET' && payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
  });
}

function tmuxArgs(projectId: string, dataDir: string, ...args: string[]): string[] {
  return ['-L', tmuxSocketName(projectId), '-f', path.join(dataDir, 'tmux.conf'), ...args];
}

async function tmuxOutput(
  projectId: string,
  dataDir: string,
  ...args: string[]
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync('tmux', tmuxArgs(projectId, dataDir, ...args), {
      encoding: 'utf8',
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: unknown; stdout?: string; stderr?: string };
    return {
      code: typeof failure.code === 'number' ? failure.code : 1,
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? '',
    };
  }
}

async function killTmuxServer(projectId: string, dataDir: string): Promise<void> {
  await tmuxOutput(projectId, dataDir, 'kill-server');
}

async function sendShellCommand(
  projectId: string,
  dataDir: string,
  terminalId: string,
  command: string,
): Promise<void> {
  const target = tmuxSessionName(terminalId);
  await execFileAsync(
    'tmux',
    tmuxArgs(projectId, dataDir, 'send-keys', '-t', target, '-l', command),
    { encoding: 'utf8' },
  );
  await execFileAsync(
    'tmux',
    tmuxArgs(projectId, dataDir, 'send-keys', '-t', target, 'Enter'),
    { encoding: 'utf8' },
  );
}

async function waitForFile(filePath: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(filePath)) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${filePath}`);
    await sleep(25);
  }
}

async function waitForResult(
  filePath: string,
  timeoutMs = 20_000,
): Promise<{ status: number; output: string }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (fs.existsSync(filePath)) {
      const output = fs.readFileSync(filePath, 'utf8');
      const match = /EXIT:(\d+)\s*$/.exec(output);
      if (match !== null) {
        return { status: Number(match[1]), output };
      }
    }
    if (Date.now() >= deadline) {
      const partial = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
      throw new Error(`timed out waiting for shell result: ${partial}`);
    }
    await sleep(25);
  }
}

function terminalContextBase(dataDir: string, projectId: string, terminalId: string): string {
  return path.join(dataDir, 'artifact-context', projectId, terminalId);
}

function readContext(genDir: string): {
  projectId: string;
  terminalId: string;
  hostId: string;
  token: string;
  requestSpool: string;
  responseSpool: string;
} {
  return JSON.parse(fs.readFileSync(path.join(genDir, 'context.json'), 'utf8')) as {
    projectId: string;
    terminalId: string;
    hostId: string;
    token: string;
    requestSpool: string;
    responseSpool: string;
  };
}

async function createFixture(): Promise<Fixture> {
  const test = await buildApp();
  const session = await openSession(test.app);
  const hosts = await inject(test, session, 'GET', '/api/v1/hosts');
  expect(hosts.statusCode).toBe(200);
  const localHost = (hosts.json() as Array<{ id: string; kind: string }>).find(
    (entry) => entry.kind === 'local',
  );
  expect(localHost).toBeDefined();
  const rootBase = makeTempDir('workdeck-mgr-root-');
  const root = path.join(rootBase, 'root é space');
  fs.mkdirSync(root);
  const projectResponse = await inject(test, session, 'POST', '/api/v1/projects', {
    name: 'Manager Artifact Test',
    connectionId: localHost!.id,
    rootPath: root,
  });
  expect(projectResponse.statusCode, projectResponse.body).toBe(201);
  const project = projectResponse.json() as Project;
  const terminalResponse = await inject(test, session, 'POST', `/api/v1/projects/${project.id}/terminals`, {
    name: 'Shell Terminal',
    directory: { mode: 'root' },
    launch: { runtime: 'shell' },
  });
  expect(terminalResponse.statusCode, terminalResponse.body).toBe(202);
  const terminal = (terminalResponse.json() as Operation).result as Terminal;
  return {
    test,
    session,
    projectId: project.id,
    terminalId: terminal.id,
    root,
    rootBase,
    cleanup: async () => {
      await killTmuxServer(project.id, test.dataDir).catch(() => undefined);
      await test.app.close();
      cleanupTestDir(test.dir);
      cleanupTestDir(rootBase);
    },
  };
}

function insertRuntimeTerminal(
  test: TestApp,
  projectId: string,
  root: string,
  runtime: string,
  startupCommand: string | null,
): string {
  const terminalId = `term-${randomUUID()}`;
  const sqlite = openSqlite(test.dbPath);
  try {
    const now = new Date().toISOString();
    sqlite
      .prepare(
        `INSERT INTO terminals
          (id, project_id, name, directory_mode, cwd, runtime, startup_command, tmux_session_name, desired_state, lifecycle, created_at, updated_at)
          VALUES (?, ?, ?, 'root', ?, ?, ?, ?, 'running', 'active', ?, ?)`,
      )
      .run(
        terminalId,
        projectId,
        `${runtime} terminal`,
        root,
        runtime,
        startupCommand,
        tmuxSessionName(terminalId),
        now,
        now,
      );
  } finally {
    sqlite.close();
  }
  return terminalId;
}

function wiredManager(test: TestApp): TmuxManager {
  const manager = new TmuxManager(test.dataDir);
  manager.setRuntimeActivity(test.app.runtimeActivity);
  manager.setArtifactRegistration(test.app.artifactRegistration, test.app.artifactRegistry);
  return manager;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  if (previousDbPath === undefined) delete process.env['WORKDECK_DB_PATH'];
  else process.env['WORKDECK_DB_PATH'] = previousDbPath;
  if (previousDataDir === undefined) delete process.env['WORKDECK_DATA_DIR'];
  else process.env['WORKDECK_DATA_DIR'] = previousDataDir;
});

describe('TmuxManager artifact context injection (real tmux)', () => {
  it('launches the shell with workdeck on PATH and registers a real file through the CLI preserving spaces/Unicode', async () => {
    const fixture = await createFixture();
    cleanups.push(fixture.cleanup);
    const manager = wiredManager(fixture.test);
    cleanups.push(async () => {
      await manager.dispose();
    });
    await manager.ensureSession(
      { id: fixture.projectId },
      { id: fixture.terminalId, cwd: fixture.root, runtime: 'shell' },
      80,
      24,
    );

    const terminalBase = terminalContextBase(
      fixture.test.dataDir,
      fixture.projectId,
      fixture.terminalId,
    );
    const generations = fs.readdirSync(terminalBase);
    expect(generations).toHaveLength(1);
    const genDir = path.join(terminalBase, generations[0]!);
    const context = readContext(genDir);
    const contextPath = path.join(genDir, 'context.json');
    expect(context.projectId).toBe(fixture.projectId);
    expect(context.terminalId).toBe(fixture.terminalId);
    expect(context.token.length).toBeGreaterThan(20);
    expect(fs.statSync(contextPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(genDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(genDir, 'bin')).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(genDir, 'bin', 'workdeck')).mode & 0o777).toBe(0o755);
    expect(fs.statSync(path.join(genDir, 'requests')).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(genDir, 'responses')).mode & 0o777).toBe(0o700);
    const validated = fixture.test.app.artifactRegistration.validateToken(context.token);
    expect(validated?.terminalId).toBe(fixture.terminalId);
    expect(validated?.projectId).toBe(fixture.projectId);

    // The token is never in the session launch command or process argv.
    const startCommand = await tmuxOutput(
      fixture.projectId,
      fixture.test.dataDir,
      'display-message',
      '-p',
      '-t',
      tmuxSessionName(fixture.terminalId),
      '#{pane_start_command}',
    );
    expect(startCommand.code).toBe(0);
    expect(startCommand.stdout).toContain('WORKDECK_ARTIFACT_CONTEXT=');
    expect(startCommand.stdout).toContain(contextPath);
    expect(startCommand.stdout).not.toContain(context.token);
    const ps = await execFileAsync('ps', ['-eo', 'args'], { encoding: 'utf8' });
    expect(ps.stdout).not.toContain(context.token);

    const envProbe = path.join(fixture.root, `env-probe-${randomUUID()}.txt`);
    await sendShellCommand(
      fixture.projectId,
      fixture.test.dataDir,
      fixture.terminalId,
      `printf 'CTX:%s\\nBIN:%s\\n' "$WORKDECK_ARTIFACT_CONTEXT" "$(command -v workdeck)" > ${sq(envProbe)}`,
    );
    await waitForFile(envProbe);
    const envOutput = fs.readFileSync(envProbe, 'utf8');
    expect(envOutput).toBe(
      `CTX:${contextPath}\nBIN:${path.join(genDir, 'bin', 'workdeck')}\n`,
    );
    expect(envOutput).not.toContain(context.token);

    const workingDir = path.join(fixture.root, 'cwd ✓ space');
    fs.mkdirSync(workingDir);
    const fileName = 'HANDOFF é space.md';
    const filePath = path.join(workingDir, fileName);
    fs.writeFileSync(filePath, '# Handoff\n\nUnicode ✓\n');
    const childEnv = { PATH: '/usr/bin:/bin' };
    const childResult = await execFileAsync(
      process.execPath,
      [path.join(genDir, 'bin', 'workdeck'), 'artifact', 'add', `./${fileName}`],
      { cwd: workingDir, env: childEnv, timeout: 15_000 },
    );
    expect(childResult.stdout).toContain(`registered: ${fileName}`);
    expect(childResult.stdout).not.toContain(context.token);
    const resultPath = path.join(fixture.root, `cli-result-${randomUUID()}.txt`);
    await sendShellCommand(
      fixture.projectId,
      fixture.test.dataDir,
      fixture.terminalId,
      `cd ${sq(workingDir)} && workdeck artifact add ${sq(`./${fileName}`)} > ${sq(resultPath)} 2>&1; printf 'EXIT:%s\\n' "$?" >> ${sq(resultPath)}`,
    );
    const result = await waitForResult(resultPath);
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain(`registered: ${fileName}`);
    expect(result.output).not.toContain(context.token);
    expect(fs.readdirSync(context.requestSpool)).toEqual([]);
    expect(fs.readdirSync(context.responseSpool)).toEqual([]);

    const list = (
      await inject(
        fixture.test,
        fixture.session,
        'GET',
        `/api/v1/projects/${fixture.projectId}/artifacts`,
      )
    ).json() as ArtifactList;
    expect(list.totalCount).toBe(1);
    const item = list.items[0]!;
    expect(item.name).toBe(fileName);
    expect(item.path).toBe(fs.realpathSync(filePath));
    expect(item.terminalId).toBe(fixture.terminalId);
    expect(item.source).toBe('registered');
    const activityResponse = await inject(
      fixture.test,
      fixture.session,
      'GET',
      `/api/v1/projects/${fixture.projectId}/activity`,
    );
    const artifactEvents = (activityResponse.json() as {
      items: Array<{ kind: string; terminalId: string | null; title: string }>;
    }).items.filter((entry) => entry.kind === 'artifacts_available');
    expect(artifactEvents).toHaveLength(2);
    expect(artifactEvents[0]?.terminalId).toBe(fixture.terminalId);
    expect(artifactEvents[0]?.title).toBe('Artifacts available');
  }, 30_000);

  it('restart creates a new generation and revokes the old one while stop/dispose remove only owned contexts', async () => {
    const fixture = await createFixture();
    cleanups.push(fixture.cleanup);
    const manager = wiredManager(fixture.test);
    cleanups.push(async () => {
      await manager.dispose();
    });
    const terminalRef = { id: fixture.terminalId, cwd: fixture.root, runtime: 'shell' as const };
    await manager.ensureSession({ id: fixture.projectId }, terminalRef, 80, 24);
    const terminalBase = terminalContextBase(
      fixture.test.dataDir,
      fixture.projectId,
      fixture.terminalId,
    );
    const firstGenerations = fs.readdirSync(terminalBase);
    expect(firstGenerations).toHaveLength(1);
    const firstGen = firstGenerations[0]!;
    const firstContext = readContext(path.join(terminalBase, firstGen));
    const decoy = path.join(terminalBase, 'keep-user-file.txt');
    fs.writeFileSync(decoy, 'user-owned content that must survive');
    const outsideDecoy = path.join(fixture.root, 'keep-in-project.txt');
    fs.writeFileSync(outsideDecoy, 'project content');

    await manager.restartSession({ id: fixture.projectId }, terminalRef, 80, 24);
    expect(fs.existsSync(path.join(terminalBase, firstGen))).toBe(false);
    expect(fixture.test.app.artifactRegistration.validateToken(firstContext.token)).toBeNull();
    const secondGenerations = fs.readdirSync(terminalBase).filter((name) => name !== 'keep-user-file.txt');
    expect(secondGenerations).toHaveLength(1);
    expect(secondGenerations[0]).not.toBe(firstGen);
    const secondGen = secondGenerations[0]!;
    const secondContext = readContext(path.join(terminalBase, secondGen));
    expect(secondContext.token).not.toBe(firstContext.token);
    expect(fixture.test.app.artifactRegistration.validateToken(secondContext.token)?.terminalId).toBe(
      fixture.terminalId,
    );
    expect(fs.readFileSync(decoy, 'utf8')).toBe('user-owned content that must survive');

    await manager.killSession(fixture.projectId, fixture.terminalId);
    expect(fs.existsSync(path.join(terminalBase, secondGen))).toBe(false);
    expect(fixture.test.app.artifactRegistration.validateToken(secondContext.token)).toBeNull();
    expect(fs.existsSync(decoy)).toBe(true);

    await manager.ensureSession({ id: fixture.projectId }, terminalRef, 80, 24);
    const thirdGenerations = fs.readdirSync(terminalBase).filter((name) => name !== 'keep-user-file.txt');
    expect(thirdGenerations).toHaveLength(1);
    const thirdGen = thirdGenerations[0]!;
    const thirdContext = readContext(path.join(terminalBase, thirdGen));
    expect(thirdContext.token).not.toBe(secondContext.token);
    await manager.dispose();
    expect(fs.existsSync(path.join(terminalBase, thirdGen))).toBe(false);
    expect(fixture.test.app.artifactRegistration.validateToken(thirdContext.token)).toBeNull();
    expect(fs.existsSync(decoy)).toBe(true);
    expect(fs.readFileSync(decoy, 'utf8')).toBe('user-owned content that must survive');
    expect(fs.readFileSync(outsideDecoy, 'utf8')).toBe('project content');
  }, 30_000);

  it('injects context for custom launches and returns to an interactive shell with the context intact', async () => {
    const fixture = await createFixture();
    cleanups.push(fixture.cleanup);
    const manager = wiredManager(fixture.test);
    cleanups.push(async () => {
      await manager.dispose();
    });
    const marker = path.join(fixture.root, `custom-marker-${randomUUID()}.txt`);
    const terminalId = insertRuntimeTerminal(
      fixture.test,
      fixture.projectId,
      fixture.root,
      'custom',
      `printf 'CTX:%s\\nBIN:%s\\n' "$WORKDECK_ARTIFACT_CONTEXT" "$(command -v workdeck)" > ${sq(marker)}`,
    );
    await manager.ensureSession(
      { id: fixture.projectId },
      { id: terminalId, cwd: fixture.root, runtime: 'custom', startupCommand: `printf 'CTX:%s\\nBIN:%s\\n' "$WORKDECK_ARTIFACT_CONTEXT" "$(command -v workdeck)" > ${sq(marker)}` },
      80,
      24,
    );
    await waitForFile(marker);
    const terminalBase = terminalContextBase(fixture.test.dataDir, fixture.projectId, terminalId);
    const genDir = path.join(terminalBase, fs.readdirSync(terminalBase)[0]!);
    const context = readContext(genDir);
    expect(fs.readFileSync(marker, 'utf8')).toBe(
      `CTX:${path.join(genDir, 'context.json')}\nBIN:${path.join(genDir, 'bin', 'workdeck')}\n`,
    );

    const afterMarker = path.join(fixture.root, `custom-after-${randomUUID()}.txt`);
    await sendShellCommand(
      fixture.projectId,
      fixture.test.dataDir,
      terminalId,
      `printf 'AFTER:%s:%s\\n' "$WORKDECK_ARTIFACT_CONTEXT" "$(command -v workdeck)" > ${sq(afterMarker)}`,
    );
    await waitForFile(afterMarker);
    expect(fs.readFileSync(afterMarker, 'utf8')).toBe(
      `AFTER:${path.join(genDir, 'context.json')}:${path.join(genDir, 'bin', 'workdeck')}\n`,
    );
    expect(fs.readFileSync(afterMarker, 'utf8')).not.toContain(context.token);
    expect(fixture.test.app.artifactRegistration.validateToken(context.token)?.terminalId).toBe(terminalId);
  }, 30_000);

  it('keeps the artifact context after a Claude/OpenCode runtime exits and the shell remains', async () => {
    const fixture = await createFixture();
    cleanups.push(fixture.cleanup);
    const manager = wiredManager(fixture.test);
    cleanups.push(async () => {
      await manager.dispose();
    });
    const fakeHome = path.join(fixture.rootBase, 'fake-runtime-home');
    const fakeBin = path.join(fakeHome, '.opencode', 'bin');
    fs.mkdirSync(fakeBin, { recursive: true });
    const previousHome = process.env['HOME'];
    const previousShell = process.env['SHELL'];
    try {
      // Runtime launch deliberately prioritizes ~/.opencode/bin. Put fakes
      // there so a real installed CLI cannot shadow them during this test.
      // Use a deterministic shell: this test covers context handoff, not the
      // host user's shell startup configuration.
      process.env['HOME'] = fakeHome;
      process.env['SHELL'] = '/bin/bash';
      for (const runtime of ['claude', 'opencode'] as const) {
        const scriptPath = path.join(fakeBin, runtime);
        const marker = path.join(fixture.root, `${runtime}-marker-${randomUUID()}.txt`);
        fs.writeFileSync(
          scriptPath,
          `#!/bin/sh\nprintf 'CTX:%s\\nBIN:%s\\n' "$WORKDECK_ARTIFACT_CONTEXT" "$(command -v workdeck)" > ${sq(marker)}\nexit 0\n`,
          { mode: 0o755 },
        );
        const terminalId = insertRuntimeTerminal(fixture.test, fixture.projectId, fixture.root, runtime, null);
        await manager.ensureSession(
          { id: fixture.projectId },
          { id: terminalId, cwd: fixture.root, runtime },
          80,
          24,
        );
        await waitForFile(marker);
        const terminalBase = terminalContextBase(fixture.test.dataDir, fixture.projectId, terminalId);
        expect(fs.readdirSync(terminalBase)).toHaveLength(1);
        const genDir = path.join(terminalBase, fs.readdirSync(terminalBase)[0]!);
        const context = readContext(genDir);
        expect(fs.readFileSync(marker, 'utf8')).toBe(
          `CTX:${path.join(genDir, 'context.json')}\nBIN:${path.join(genDir, 'bin', 'workdeck')}\n`,
        );
        expect(fs.readFileSync(marker, 'utf8')).not.toContain(context.token);

        // Wait for runtime activity revocation; artifact context remains because the shell survives.
        const runtimeGenerationBase = path.join(
          fixture.test.dataDir,
          'runtime-activity',
          fixture.projectId,
          terminalId,
        );
        const deadline = Date.now() + 8_000;
        while (
          fs.existsSync(runtimeGenerationBase) &&
          fs.readdirSync(runtimeGenerationBase).length > 0 &&
          Date.now() < deadline
        ) {
          await sleep(50);
        }
        expect(await manager.hasSession(fixture.projectId, terminalId)).toBe(true);
        expect(fs.existsSync(path.join(genDir, 'context.json'))).toBe(true);
        expect(fixture.test.app.artifactRegistration.validateToken(context.token)?.terminalId).toBe(terminalId);

        const afterMarker = path.join(fixture.root, `${runtime}-after-${randomUUID()}.txt`);
        await sendShellCommand(
          fixture.projectId,
          fixture.test.dataDir,
          terminalId,
          `printf 'AFTER:%s\\n' "$WORKDECK_ARTIFACT_CONTEXT" > ${sq(afterMarker)}`,
        );
        await waitForFile(afterMarker);
        expect(fs.readFileSync(afterMarker, 'utf8')).toBe(`AFTER:${path.join(genDir, 'context.json')}\n`);
      }
    } finally {
      if (previousHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = previousHome;
      if (previousShell === undefined) delete process.env['SHELL'];
      else process.env['SHELL'] = previousShell;
    }
  }, 45_000);

  it('keeps the artifact context across a real browser WebSocket detach and revokes on stop', async () => {
    const fixture = await createFixture();
    cleanups.push(fixture.cleanup);
    process.env['WORKDECK_DB_PATH'] = fixture.test.dbPath;
    process.env['WORKDECK_DATA_DIR'] = fixture.test.dataDir;
    const address = await fixture.test.app.listen({ host: '127.0.0.1', port: 0 });
    void address;
    const port = (fixture.test.app.server.address() as AddressInfo).port;
    const wsUrl = `ws://127.0.0.1:${port}/terminal-stream`;
    const openSocket = async (ticket: string): Promise<{ socket: WebSocket; close(): Promise<void> }> => {
      const socket = new WebSocket(wsUrl, {
        headers: { cookie: fixture.session.jar.header() },
        origin: `http://127.0.0.1:${port}`,
      });
      await new Promise<void>((resolve, reject) => {
        socket.once('open', () => resolve());
        socket.once('error', (error) => reject(error));
      });
      socket.send(JSON.stringify({ type: 'attach', ticket }));
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out waiting for WS ready')), 10_000);
        socket.on('message', (data: Buffer, isBinary: boolean) => {
          if (isBinary) return;
          try {
            const frame = JSON.parse(data.toString('utf8')) as { type?: string };
            if (frame.type === 'ready') {
              clearTimeout(timer);
              resolve();
            }
          } catch {
            // ignore malformed frame
          }
        });
      });
      return {
        socket,
        close: () => new Promise<void>((resolve) => {
          if (socket.readyState === WebSocket.CLOSED) {
            resolve();
            return;
          }
          socket.once('close', () => resolve());
          socket.close(1000, 'test detach');
        }),
      };
    };
    const issueTicket = async (): Promise<string> => {
      const response = await inject(
        fixture.test,
        fixture.session,
        'POST',
        `/api/v1/projects/${fixture.projectId}/terminals/${fixture.terminalId}/attach-ticket`,
        { cols: 80, rows: 24, mode: 'write' },
      );
      expect(response.statusCode, response.body).toBe(200);
      return (response.json() as { ticket: string }).ticket;
    };

    const first = await openSocket(await issueTicket());
    const terminalBase = terminalContextBase(
      fixture.test.dataDir,
      fixture.projectId,
      fixture.terminalId,
    );
    const firstGenerations = fs.readdirSync(terminalBase);
    expect(firstGenerations).toHaveLength(1);
    const firstGen = firstGenerations[0]!;
    const firstContext = readContext(path.join(terminalBase, firstGen));
    expect(fixture.test.app.artifactRegistration.validateToken(firstContext.token)?.terminalId).toBe(
      fixture.terminalId,
    );
    await first.close();
    await sleep(200);
    expect(fs.existsSync(path.join(terminalBase, firstGen, 'context.json'))).toBe(true);
    expect(fixture.test.app.artifactRegistration.validateToken(firstContext.token)?.terminalId).toBe(
      fixture.terminalId,
    );
    expect(
      (await tmuxOutput(fixture.projectId, fixture.test.dataDir, 'has-session', '-t', tmuxSessionName(fixture.terminalId))).code,
    ).toBe(0);

    const second = await openSocket(await issueTicket());
    expect(fs.readdirSync(terminalBase)).toEqual([firstGen]);
    expect(fixture.test.app.artifactRegistration.validateToken(firstContext.token)?.terminalId).toBe(
      fixture.terminalId,
    );
    await second.close();

    const stopResponse = await inject(
      fixture.test,
      fixture.session,
      'POST',
      `/api/v1/projects/${fixture.projectId}/terminals/${fixture.terminalId}/stop`,
      { confirmed: true },
    );
    expect(stopResponse.statusCode, stopResponse.body).toBe(202);
    expect(fs.existsSync(path.join(terminalBase, firstGen))).toBe(false);
    expect(fixture.test.app.artifactRegistration.validateToken(firstContext.token)).toBeNull();
  }, 45_000);
});
