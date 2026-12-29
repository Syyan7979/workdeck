import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '@workdeck/database';
import { startSshd, type SshdHarness } from '../ssh-harness/sshd.js';
import { authHeaders, buildApp, cleanupTestDir, openSession, type AuthedSession, type TestApp } from '../ssh-harness/http.js';
import { SESSION_SECRET } from '../ssh-harness/http.js';
import { tmuxSessionName, tmuxSocketName } from './manager.js';
import { RuntimeActivityBridge } from './runtime-activity.js';
import { runTarget, type TargetHost } from '../target/runner.js';

const execFileAsync = promisify(execFile);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function unusedPort(): Promise<number> {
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

describe('real SSH terminal stream', () => {
  let harness: SshdHarness;
  let restore: () => void;
  let test: TestApp;
  let session: AuthedSession;
  let hostId: string;
  let projectId: string;
  let terminalId: string;
  const isolatedProject = `remote-isolated-${crypto.randomUUID()}`;
  const isolatedSession = `wd-t-${crypto.randomUUID()}`;
  let cwd: string;
  let wsUrl: string;
  let database: ReturnType<typeof createDatabase>;
  const sockets: WebSocket[] = [];
  let previousSecret: string | undefined;
  let previousDbPath: string | undefined;

  async function closeControlMasters(): Promise<void> {
    const cmDir = path.join(harness.dataDir, 'cm');
    if (!fs.existsSync(cmDir)) return;
    for (const entry of fs.readdirSync(cmDir)) {
      await execFileAsync('ssh', [
        '-o',
        `ControlPath=${path.join(cmDir, entry)}`,
        '-O',
        'exit',
        `${harness.username}@${harness.hostname}`,
      ]).catch(() => undefined);
    }
  }

  beforeAll(async () => {
    harness = await startSshd({ authorize: ['plain'] });
    restore = harness.activateClientConfig();
    previousSecret = process.env['WORKDECK_SESSION_SECRET'];
    process.env['WORKDECK_SESSION_SECRET'] = SESSION_SECRET;
    test = await buildApp({ dataDir: harness.dataDir });
    previousDbPath = process.env['WORKDECK_DB_PATH'];
    process.env['WORKDECK_DB_PATH'] = test.dbPath;
    session = await openSession(test.app);
    const address = await test.app.listen({ host: '127.0.0.1', port: 0 });
    wsUrl = `ws://127.0.0.1:${(test.app.server.address() as AddressInfo).port}/terminal-stream`;
    const draft = await test.app.inject({
      method: 'POST', url: '/api/v1/host-connections',
      headers: authHeaders(session),
      payload: { kind: 'ssh', hostname: harness.hostname, port: harness.port, username: harness.username, authKind: 'key' },
    });
    expect(draft.statusCode).toBe(200);
    const d = draft.json() as { connectionId: string; challenges: Array<{ challengeId: string }> };
    const accepted = await test.app.inject({
      method: 'POST', url: `/api/v1/host-connections/${d.connectionId}/challenges/${d.challenges[0]!.challengeId}`,
      headers: authHeaders(session), payload: { accepted: true },
    });
    expect(accepted.statusCode).toBe(200);
    hostId = (accepted.json() as { host: { id: string } }).host.id;
    cwd = fs.mkdtempSync('/tmp/opencode/wd-remote-attach-cwd-');
    database = createDatabase(test.dbPath);
    const now = new Date().toISOString();
    projectId = 'remote-project-' + crypto.randomUUID();
    terminalId = 'remote-terminal-' + crypto.randomUUID();
    database.sqlite.prepare(`INSERT INTO projects
      (id, host_id, name, root_path, tmux_namespace, created_at, updated_at)
      VALUES (?, ?, 'remote', ?, ?, ?, ?)`).run(projectId, hostId, cwd, tmuxSocketName(projectId), now, now);
    database.sqlite.prepare(`INSERT INTO terminals
      (id, project_id, name, directory_mode, cwd, runtime, startup_command, tmux_session_name, desired_state, lifecycle, created_at, updated_at)
      VALUES (?, ?, 'remote terminal', 'root', ?, 'custom', ?, ?, 'running', 'active', ?, ?)`)
      .run(terminalId, projectId, cwd, `printf '%s\\n' 'wd-remote-custom-marker'`, tmuxSessionName(terminalId), now, now);
    await execFileAsync('ssh', ['-p', String(harness.port), '-o', `UserKnownHostsFile=${path.join(harness.dataDir, 'known_hosts')}`, '-o', 'StrictHostKeyChecking=yes', '-o', 'BatchMode=yes', '-i', harness.keys.plain.privatePath, `${harness.username}@${harness.hostname}`, '--', `tmux -L '${tmuxSocketName(isolatedProject)}' -f /dev/null new-session -d -s '${isolatedSession}' -c '${cwd}' /bin/sh`]);
    void address;
  }, 60_000);

  afterAll(async () => {
    for (const socket of sockets) if (socket.readyState === WebSocket.OPEN) socket.close();
    await sleep(250);
    if (database) {
      await execFileAsync('ssh', ['-p', String(harness.port), '-o', `UserKnownHostsFile=${path.join(harness.dataDir, 'known_hosts')}`, '-o', 'StrictHostKeyChecking=yes', '-o', 'BatchMode=yes', '-i', harness.keys.plain.privatePath, `${harness.username}@${harness.hostname}`, '--', `tmux -L '${tmuxSocketName(projectId)}' -f /dev/null kill-session -t '${tmuxSessionName(terminalId)}'`]).catch(() => undefined);
      await execFileAsync('ssh', ['-p', String(harness.port), '-o', `UserKnownHostsFile=${path.join(harness.dataDir, 'known_hosts')}`, '-o', 'StrictHostKeyChecking=yes', '-o', 'BatchMode=yes', '-i', harness.keys.plain.privatePath, `${harness.username}@${harness.hostname}`, '--', `tmux -L '${tmuxSocketName(isolatedProject)}' -f /dev/null kill-session -t '${isolatedSession}'`]).catch(() => undefined);
      database.sqlite.close();
    }
    await test.app.close();
    restore();
    if (previousSecret === undefined) delete process.env['WORKDECK_SESSION_SECRET'];
    else process.env['WORKDECK_SESSION_SECRET'] = previousSecret;
    if (previousDbPath === undefined) delete process.env['WORKDECK_DB_PATH'];
    else process.env['WORKDECK_DB_PATH'] = previousDbPath;
    await harness.stop();
    cleanupTestDir(cwd);
    cleanupTestDir(test.dir);
  });

  async function ticket(
    mode: 'write' | 'observe' = 'write',
    takeover = false,
    targetTerminalId = terminalId,
  ): Promise<string> {
    const response = await test.app.inject({
      method: 'POST', url: `/api/v1/projects/${projectId}/terminals/${targetTerminalId}/attach-ticket`,
      headers: authHeaders(session), payload: { cols: 80, rows: 24, mode, takeover },
    });
    expect(response.statusCode, response.body).toBe(200);
    return (response.json() as { ticket: string }).ticket;
  }

  async function connect(
    token: string,
    origin: string | null | undefined = wsUrl.replace(/^ws/, 'http').replace(/\/terminal-stream$/, ''),
    cookie = session.jar.header(),
  ) {
    const socket = new WebSocket(wsUrl, { headers: cookie ? { cookie } : {}, ...(origin ? { origin } : {}) });
    sockets.push(socket);
    const frames: Array<Record<string, unknown>> = [];
    const output: Buffer[] = [];
    socket.on('message', (data: Buffer, binary: boolean) => binary ? output.push(Buffer.from(data)) : frames.push(JSON.parse(data.toString()) as Record<string, unknown>));
    await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
    socket.send(JSON.stringify({ type: 'attach', ticket: token }));
    const until = async (predicate: () => boolean | Promise<boolean>) => {
      const deadline = Date.now() + 15_000;
      for (;;) {
        if (await predicate()) return;
        if (Date.now() >= deadline) throw new Error(`timeout; frames=${JSON.stringify(frames)}`);
        await sleep(20);
      }
    };
    return { socket, frames, output, until };
  }

  it('trusts the real host key, relays over ssh PTY, resizes, retains and reattaches with writer takeover', async () => {
    const trusted = harness.knownHosts();
    expect(trusted).toContain(`[${harness.hostname}]:${harness.port}`);
    const first = await connect(await ticket());
    await first.until(() => first.frames.some((f) => f.type === 'ready'));
    await first.until(() => Buffer.concat(first.output).includes(Buffer.from('wd-remote-custom-marker')));
    const remoteTmux = (socket: string, ...args: string[]) =>
      execFileAsync('ssh', [
        '-p', String(harness.port), '-o', `UserKnownHostsFile=${path.join(harness.dataDir, 'known_hosts')}`,
        '-o', 'StrictHostKeyChecking=yes', '-o', 'BatchMode=yes', '-i', harness.keys.plain.privatePath,
        `${harness.username}@${harness.hostname}`, '--',
        `tmux -L '${socket}' -f /dev/null ${args.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(' ')}`,
      ]);
    const remoteWindowOption = await remoteTmux(
      tmuxSocketName(projectId), 'show-options', '-w', '-v', '-t', tmuxSessionName(terminalId), 'allow-passthrough',
    );
    expect(remoteWindowOption.stdout.trim()).toBe('on');
    const remoteGlobalWindowOption = await remoteTmux(
      tmuxSocketName(projectId), 'show-options', '-w', '-g', '-v', 'allow-passthrough',
    );
    expect(remoteGlobalWindowOption.stdout.trim()).toBe('on');
    const remoteClipboardOption = await remoteTmux(
      tmuxSocketName(projectId), 'show-options', '-s', '-v', 'set-clipboard',
    );
    expect(remoteClipboardOption.stdout.trim()).toBe('external');
    const isolatedWindowOption = await remoteTmux(
      tmuxSocketName(isolatedProject), 'show-options', '-w', '-v', '-t', isolatedSession, 'allow-passthrough',
    );
    expect(isolatedWindowOption.stdout.trim()).not.toBe('on');
    first.socket.send(Buffer.from('echo after-custom\n'));
    await first.until(() => Buffer.concat(first.output).includes(Buffer.from('after-custom')));
    first.socket.send(Buffer.from('printf "remote-attach-echo\\n"\n'));
    await first.until(() => Buffer.concat(first.output).includes(Buffer.from('remote-attach-echo')));
    first.socket.send(JSON.stringify({ type: 'resize', cols: 103, rows: 31 }));
    await first.until(async () => {
      const { stdout } = await execFileAsync('ssh', ['-p', String(harness.port), '-o', `UserKnownHostsFile=${path.join(harness.dataDir, 'known_hosts')}`, '-o', 'StrictHostKeyChecking=yes', '-o', 'BatchMode=yes', '-i', harness.keys.plain.privatePath, `${harness.username}@${harness.hostname}`, '--', `tmux -L '${tmuxSocketName(projectId)}' -f /dev/null display-message -p -t '${tmuxSessionName(terminalId)}' '#{window_width}x#{window_height}'`]);
      return stdout.trim() === '103x31';
    });
    first.socket.close();
    await new Promise<void>((resolve) => first.socket.once('close', () => resolve()));
    const list = await execFileAsync('ssh', ['-p', String(harness.port), '-o', `UserKnownHostsFile=${path.join(harness.dataDir, 'known_hosts')}`, '-o', 'StrictHostKeyChecking=yes', '-o', 'BatchMode=yes', '-i', harness.keys.plain.privatePath, `${harness.username}@${harness.hostname}`, '--', `tmux -L '${tmuxSocketName(projectId)}' -f /dev/null list-sessions -F '#{session_name}'`]);
    expect(list.stdout.trim()).toBe(tmuxSessionName(terminalId));
    const isolated = await execFileAsync('ssh', ['-p', String(harness.port), '-o', `UserKnownHostsFile=${path.join(harness.dataDir, 'known_hosts')}`, '-o', 'StrictHostKeyChecking=yes', '-o', 'BatchMode=yes', '-i', harness.keys.plain.privatePath, `${harness.username}@${harness.hostname}`, '--', `tmux -L '${tmuxSocketName(isolatedProject)}' -f /dev/null list-sessions -F '#{session_name}'`]);
    expect(isolated.stdout.trim()).toBe(isolatedSession);
    await remoteTmux(
      tmuxSocketName(projectId), 'set-window-option', '-t', tmuxSessionName(terminalId), 'allow-passthrough', 'off',
    );
    const second = await connect(await ticket());
    await second.until(() => second.frames.some((f) => f.type === 'ready'));
    const restoredRemoteWindowOption = await remoteTmux(
      tmuxSocketName(projectId), 'show-options', '-w', '-v', '-t', tmuxSessionName(terminalId), 'allow-passthrough',
    );
    expect(restoredRemoteWindowOption.stdout.trim()).toBe('on');
    const takeover = await connect(await ticket('write', true));
    await takeover.until(() => takeover.frames.some((f) => f.type === 'ready'));
    await second.until(() => second.frames.some((f) => f.type === 'writer-revoked'));
    second.socket.send(Buffer.from('printf "REVOKED-REMOTE\\n"\n'));
    takeover.socket.send(Buffer.from('printf "takeover-remote\\n"\n'));
    await takeover.until(() => Buffer.concat(takeover.output).includes(Buffer.from('takeover-remote')));
    expect(Buffer.concat(takeover.output).includes(Buffer.from('REVOKED-REMOTE'))).toBe(false);
    const unauth = await connect(await ticket(), undefined, '');
    const code = await new Promise<number>((resolve) => unauth.socket.once('close', (n) => resolve(n)));
    expect(code).toBe(1008);
    const crossOrigin = await connect(await ticket(), 'http://evil.invalid');
    expect(await new Promise<number>((resolve) => crossOrigin.socket.once('close', (n) => resolve(n)))).toBe(1008);
  }, 90_000);

  it('polls and acknowledges a real-SSH runtime spool after the browser PTY detaches', async () => {
    const browser = await connect(await ticket('write', true));
    await browser.until(() => browser.frames.some((frame) => frame.type === 'ready'));
    const detached = new Promise<void>((resolve) => browser.socket.once('close', () => resolve()));
    browser.socket.close();
    await detached;
    const bridge = new RuntimeActivityBridge(harness.dataDir);
    const host: TargetHost = {
      kind: 'ssh', hostname: harness.hostname, port: harness.port, username: harness.username,
    };
    const activityTerminalId = `activity-${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    database.sqlite.prepare(`INSERT INTO terminals
      (id, project_id, name, directory_mode, cwd, runtime, startup_command, tmux_session_name, desired_state, lifecycle, created_at, updated_at)
      VALUES (?, ?, 'activity terminal', 'root', ?, 'claude', NULL, ?, 'running', 'active', ?, ?)`)
      .run(activityTerminalId, projectId, cwd, tmuxSessionName(activityTerminalId), now, now);
    const service = test.app.runtimeActivity;
    bridge.setService(service);
    const terminal = { id: activityTerminalId, cwd, runtime: 'claude' as const };
    let launch: Awaited<ReturnType<typeof bridge.prepare>> = null;
    try {
      launch = await bridge.prepare(host, projectId, terminal, '/bin/bash');
      expect(launch).not.toBeNull();
      expect(launch!.command).toContain('--plugin-dir');
      expect(launch!.command).toContain('--append-system-prompt-file');
      const remoteSkill = await runTarget(host, [
        'cat', '--', `${path.posix.dirname(launch!.spool)}/plugin/skills/workdeck-artifact/SKILL.md`,
      ], { dataDir: harness.dataDir });
      expect(remoteSkill.stdout).toContain('workdeck artifact add <path...>');
      const remoteInstructions = await runTarget(host, [
        'cat', '--', `${path.posix.dirname(launch!.spool)}/artifact-instructions.md`,
      ], { dataDir: harness.dataDir });
      expect(remoteInstructions.stdout).toContain('intentional final deliverable files or ZIPs');
      bridge.started(host, projectId, terminal, launch!);
      const event = {
        schemaVersion: 1 as const,
        eventId: crypto.randomUUID(),
        eventType: 'needs_input' as const,
        occurredAt: new Date().toISOString(),
        runtimeSessionId: 'ssh-runtime-session',
        sourceEvent: 'Notification',
        title: 'Runtime needs input',
      };
      const encoded = Buffer.from(JSON.stringify(event)).toString('base64');
      const write = await runTarget(host, [
        'sh', '-c', 'umask 077; printf %s "$1" | base64 -d > "$2"',
        'workdeck-test', encoded, `${launch!.spool}/${event.eventId}.json`,
      ], { dataDir: harness.dataDir });
      expect(write.code).toBe(0);
      // No PTY/browser connection is involved here: the manager-owned poller
      // observes the persistent remote spool independently of stream attach.
      await bridge.pollOnce();
      const stored = database.sqlite.prepare('SELECT kind FROM activity WHERE terminal_id = ?')
        .all(terminal.id) as Array<{ kind: string }>;
      expect(stored).toEqual([{ kind: 'needs_input' }]);
      const opencodeTerminal = { id: `${activityTerminalId}-opencode`, cwd, runtime: 'opencode' as const };
      const opencodeLaunch = await bridge.prepare(host, projectId, opencodeTerminal, '/bin/bash');
      expect(opencodeLaunch?.command).toContain('unset OPENCODE_CONFIG_DIR;');
      expect(opencodeLaunch?.command).toContain('OPENCODE_CONFIG=');
      expect(opencodeLaunch?.command).not.toContain('OPENCODE_CONFIG_DIR=');
      expect(opencodeLaunch?.command).toContain('opencode --standalone');
      const remoteConfig = await runTarget(host, [
        'cat', '--', `${path.posix.dirname(opencodeLaunch!.spool)}/config/opencode.json`,
      ], { dataDir: harness.dataDir });
      const config = JSON.parse(remoteConfig.stdout) as { plugins: string[]; instructions: string[]; skills: string[] };
      const remotePluginDirectory =
        `${path.posix.dirname(opencodeLaunch!.spool)}/config/plugins/workdeck-activity`;
      expect(config.plugins).toEqual([remotePluginDirectory]);
      const remoteOpenCodePlugin = await runTarget(host, [
        'cat', '--', `${remotePluginDirectory}/server.js`,
      ], { dataDir: harness.dataDir });
      expect(remoteOpenCodePlugin.stdout).toContain("id: 'workdeck-activity'");
      expect(remoteOpenCodePlugin.stdout).toContain('setup(ctx)');
      expect(remoteOpenCodePlugin.stdout).toContain('ctx.event.subscribe');
      expect(config.instructions).toEqual([`${path.posix.dirname(opencodeLaunch!.spool)}/artifact-instructions.md`]);
      expect(config.skills).toEqual([`${path.posix.dirname(opencodeLaunch!.spool)}/config/skills`]);
      const remoteOpenCodeSkill = await runTarget(host, [
        'cat', '--', `${path.posix.dirname(opencodeLaunch!.spool)}/config/skills/workdeck-artifact/SKILL.md`,
      ], { dataDir: harness.dataDir });
      expect(remoteOpenCodeSkill.stdout).toContain('workdeck artifact add <path...>');
      await bridge.discard(host, opencodeLaunch!.spool);
      const remains = await runTarget(host, ['test', '-e', `${launch!.spool}/${event.eventId}.json`], {
        dataDir: harness.dataDir,
      });
      expect(remains.code).not.toBe(0);
    } finally {
      await bridge.dispose();
      if (launch) {
        const generationDir = path.dirname(launch.spool);
        const remains = await runTarget(host, ['test', '-e', generationDir], { dataDir: harness.dataDir });
        expect(remains.code).not.toBe(0);
      }
    }
  }, 90_000);

  it('reconnects the existing host after control/auth loss and reattaches the retained remote tmux session', async () => {
    const hostCountBefore = (
      database.sqlite.prepare('SELECT COUNT(*) AS c FROM hosts').get() as { c: number }
    ).c;
    const projectBefore = database.sqlite
      .prepare('SELECT id, host_id, name, root_path, tmux_namespace FROM projects WHERE id = ?')
      .get(projectId) as Record<string, unknown>;
    const terminalBefore = database.sqlite
      .prepare(
        'SELECT id, project_id, tmux_session_name, desired_state, lifecycle FROM terminals WHERE id = ?',
      )
      .get(terminalId) as Record<string, unknown>;

    // Simulate control + credential loss: close masters and remove the key.
    await closeControlMasters();
    harness.setAuthorized([]);
    const failed = await test.app.inject({
      method: 'POST',
      url: `/api/v1/hosts/${hostId}/reconnect`,
      headers: authHeaders(session),
    });
    expect(failed.statusCode, failed.body).toBe(502);
    expect((failed.json() as { error: { code: string } }).error.code).toBe('SSH_AUTH_FAILED');

    // Restore auth and reconnect the same persisted host row.
    harness.setAuthorized(['plain']);
    const reconnected = await test.app.inject({
      method: 'POST',
      url: `/api/v1/hosts/${hostId}/reconnect`,
      headers: authHeaders(session),
    });
    expect(reconnected.statusCode, reconnected.body).toBe(200);
    const body = reconnected.json() as {
      connectionId: string;
      state: string;
      host: { id: string; connection: string };
    };
    expect(body.state).toBe('ready');
    expect(body.host.id).toBe(hostId);
    expect(body.host.connection).toBe('connected');

    // No duplicate rows; project/terminal associations unchanged.
    expect(
      (
        database.sqlite.prepare('SELECT COUNT(*) AS c FROM hosts').get() as { c: number }
      ).c,
    ).toBe(hostCountBefore);
    expect(
      database.sqlite
        .prepare('SELECT id, host_id, name, root_path, tmux_namespace FROM projects WHERE id = ?')
        .get(projectId) as Record<string, unknown>,
    ).toEqual(projectBefore);
    expect(
      database.sqlite
        .prepare(
          'SELECT id, project_id, tmux_session_name, desired_state, lifecycle FROM terminals WHERE id = ?',
        )
        .get(terminalId) as Record<string, unknown>,
    ).toEqual(terminalBefore);

    // The status is immediately truthful after reconnect (no stale cache).
    const hostsResponse = await test.app.inject({
      method: 'GET',
      url: '/api/v1/hosts',
      headers: { cookie: session.jar.header() },
    });
    expect(hostsResponse.statusCode).toBe(200);
    const listed = hostsResponse.json() as Array<{ id: string; connection: string }>;
    expect(listed.find((host) => host.id === hostId)?.connection).toBe('connected');

    // The original remote tmux session survived reconnect.
    const list = await execFileAsync('ssh', [
      '-p', String(harness.port),
      '-o', `UserKnownHostsFile=${path.join(harness.dataDir, 'known_hosts')}`,
      '-o', 'StrictHostKeyChecking=yes',
      '-o', 'BatchMode=yes',
      '-i', harness.keys.plain.privatePath,
      `${harness.username}@${harness.hostname}`,
      '--',
      `tmux -L '${tmuxSocketName(projectId)}' -f /dev/null list-sessions -F '#{session_name}'`,
    ]);
    expect(list.stdout.trim()).toBe(tmuxSessionName(terminalId));

    // Existing project/terminal rows attach through the normal ticket + WSS flow.
    const attached = await connect(await ticket('write', true));
    await attached.until(() => attached.frames.some((frame) => frame.type === 'ready'));
    attached.socket.send(Buffer.from('printf "after-reconnect-ok\\n"\n'));
    await attached.until(() =>
      Buffer.concat(attached.output).includes(Buffer.from('after-reconnect-ok')),
    );
    attached.socket.close();
  }, 90_000);

  it('recovers an unreachable SSH target via PATCH + challenge and attaches a new terminal over WSS', async () => {
    const closedPort = await unusedPort();
    const patchWrong = await test.app.inject({
      method: 'PATCH',
      url: `/api/v1/hosts/${hostId}`,
      headers: authHeaders(session),
      payload: { port: closedPort },
    });
    expect(patchWrong.statusCode, patchWrong.body).toBe(200);
    expect((patchWrong.json() as { connection: string }).connection).toBe('unknown');

    const patchRight = await test.app.inject({
      method: 'PATCH',
      url: `/api/v1/hosts/${hostId}`,
      headers: authHeaders(session),
      payload: {
        hostname: harness.hostname,
        port: harness.port,
        username: harness.username,
        authKind: 'key',
      },
    });
    expect(patchRight.statusCode, patchRight.body).toBe(200);
    const patchedHost = patchRight.json() as {
      id: string;
      connection: string;
      authKind?: string;
      label: string;
    };
    expect(patchedHost.id).toBe(hostId);
    expect(patchedHost.connection).toBe('unknown');
    expect(patchedHost.authKind).toBe('key');
    expect(patchedHost.label).toBe(
      `${harness.username}@${harness.hostname}:${String(harness.port)}`,
    );

    // Trust was reset by PATCH: reconnect must present an explicit challenge
    // even for the same host key already present in known_hosts.
    const reconnect = await test.app.inject({
      method: 'POST',
      url: `/api/v1/hosts/${hostId}/reconnect`,
      headers: authHeaders(session),
    });
    expect(reconnect.statusCode, reconnect.body).toBe(200);
    const reconnectBody = reconnect.json() as {
      connectionId: string;
      state: string;
      challenges?: Array<{ challengeId: string; kind: string; fingerprint?: string }>;
    };
    expect(reconnectBody.state).toBe('challenges');
    expect(reconnectBody.challenges?.[0]?.kind).toBe('host_key_fingerprint');
    expect(reconnectBody.challenges?.[0]?.fingerprint).toBe(await harness.hostKeyFingerprint());
    const accepted = await test.app.inject({
      method: 'POST',
      url: `/api/v1/host-connections/${reconnectBody.connectionId}/challenges/${reconnectBody.challenges![0]!.challengeId}`,
      headers: authHeaders(session),
      payload: { accepted: true },
    });
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect((accepted.json() as { state: string }).state).toBe('ready');

    const projectResponse = await test.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}`,
      headers: { cookie: session.jar.header() },
    });
    expect(projectResponse.statusCode, projectResponse.body).toBe(200);
    const project = projectResponse.json() as {
      project: { id: string; host: { id: string; connection: string; authKind?: string } };
    };
    expect(project.project.id).toBe(projectId);
    expect(project.project.host.id).toBe(hostId);
    expect(project.project.host.connection).toBe('connected');
    expect(project.project.host.authKind).toBe('key');

    const created = await test.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/terminals`,
      headers: authHeaders(session),
      payload: { name: 'Recovered shell', directory: { mode: 'root' }, launch: { runtime: 'shell' } },
    });
    expect(created.statusCode, created.body).toBe(202);
    const operation = created.json() as { state: string; result?: { id: string } };
    expect(operation.state).toBe('succeeded');
    const newTerminalId = operation.result!.id;

    const attached = await connect(await ticket('write', false, newTerminalId));
    try {
      await attached.until(() => attached.frames.some((frame) => frame.type === 'ready'));
      attached.socket.send(Buffer.from('printf "recovered-attach-ok\\n"\n'));
      await attached.until(() =>
        Buffer.concat(attached.output).includes(Buffer.from('recovered-attach-ok')),
      );
    } finally {
      attached.socket.close();
      await new Promise<void>((resolve) => {
        if (attached.socket.readyState === WebSocket.CLOSED) resolve();
        else attached.socket.once('close', () => resolve());
      });
      await execFileAsync('ssh', [
        '-p', String(harness.port),
        '-o', `UserKnownHostsFile=${path.join(harness.dataDir, 'known_hosts')}`,
        '-o', 'StrictHostKeyChecking=yes',
        '-o', 'BatchMode=yes',
        '-i', harness.keys.plain.privatePath,
        `${harness.username}@${harness.hostname}`,
        '--',
        `tmux -L '${tmuxSocketName(projectId)}' -f /dev/null kill-session -t '${tmuxSessionName(newTerminalId)}'`,
      ]).catch(() => undefined);
    }
  }, 90_000);

});
