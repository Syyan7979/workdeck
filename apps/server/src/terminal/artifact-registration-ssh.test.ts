import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '@workdeck/database';
import type { LightMyRequestResponse } from 'fastify';
import type { ArtifactList, Operation, Project, Terminal } from '@workdeck/shared';
import { startSshd, type SshdHarness } from '../ssh-harness/sshd.js';
import {
  authHeaders,
  buildApp,
  cleanupTestDir,
  makeTempDir,
  openSession,
  type AuthedSession,
  type TestApp,
} from '../ssh-harness/http.js';
import { runTarget, type TargetHost } from '../target/runner.js';
import { tmuxSessionName, tmuxSocketName, TmuxManager } from './manager.js';

const execFileAsync = promisify(execFile);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sq(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

async function closeControlMasters(dataDir: string): Promise<void> {
  const cmDir = path.join(dataDir, 'cm');
  if (!fs.existsSync(cmDir)) return;
  for (const entry of fs.readdirSync(cmDir)) {
    await execFileAsync('ssh', [
      '-o',
      `ControlPath=${path.join(cmDir, entry)}`,
      '-O',
      'exit',
      `${os.userInfo().username}@127.0.0.1`,
    ]).catch(() => undefined);
  }
}

async function waitForResult(
  filePath: string,
  timeoutMs = 25_000,
): Promise<{ status: number; output: string }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (fs.existsSync(filePath)) {
      const output = fs.readFileSync(filePath, 'utf8');
      const match = /EXIT:(\d+)\s*$/.exec(output);
      if (match !== null) return { status: Number(match[1]), output };
    }
    if (Date.now() >= deadline) {
      const partial = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
      throw new Error(`timed out waiting for remote shell result: ${partial}`);
    }
    await sleep(25);
  }
}

interface DraftResponse {
  connectionId: string;
  state: string;
  challenges?: Array<{ challengeId: string; kind: string }>;
}

describe('artifact CLI context over a real sshd target', () => {
  let harness: SshdHarness;
  let restoreConfig: () => void;
  let test: TestApp;
  let session: AuthedSession;
  let projectId: string;
  let terminalId: string;
  let remoteRoot: string;
  let host: TargetHost;

  async function inject(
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

  beforeAll(async () => {
    harness = await startSshd({ authorize: ['plain'] });
    restoreConfig = harness.activateClientConfig();
    test = await buildApp({ dataDir: harness.dataDir, statusTtlMs: 200 });
    session = await openSession(test.app);

    const draftResponse = await inject('POST', '/api/v1/host-connections', {
      kind: 'ssh',
      hostname: harness.hostname,
      port: harness.port,
      username: harness.username,
      authKind: 'key',
    });
    expect(draftResponse.statusCode, draftResponse.body).toBe(200);
    const draft = draftResponse.json() as DraftResponse;
    expect(draft.state).toBe('challenges');
    const challenge = draft.challenges?.[0];
    expect(challenge?.kind).toBe('host_key_fingerprint');
    const accepted = await inject(
      'POST',
      `/api/v1/host-connections/${draft.connectionId}/challenges/${challenge!.challengeId}`,
      { accepted: true },
    );
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect((accepted.json() as DraftResponse).state).toBe('ready');

    remoteRoot = makeTempDir('workdeck-art-ssh-cli-root-');
    const projectResponse = await inject('POST', '/api/v1/projects', {
      name: 'Remote CLI Artifacts',
      connectionId: draft.connectionId,
      rootPath: remoteRoot,
    });
    expect(projectResponse.statusCode, projectResponse.body).toBe(201);
    const project = projectResponse.json() as Project;
    expect(project.host.kind).toBe('ssh');
    projectId = project.id;

    const terminalResponse = await inject('POST', `/api/v1/projects/${projectId}/terminals`, {
      name: 'Remote Shell',
      directory: { mode: 'root' },
      launch: { runtime: 'shell' },
    });
    expect(terminalResponse.statusCode, terminalResponse.body).toBe(202);
    terminalId = ((terminalResponse.json() as Operation).result as Terminal).id;
    host = {
      kind: 'ssh',
      hostname: harness.hostname,
      port: harness.port,
      username: harness.username,
    };
  }, 60_000);

  afterAll(async () => {
    await closeControlMasters(harness.dataDir).catch(() => undefined);
    await test.app.close();
    restoreConfig();
    await harness.stop();
    if (remoteRoot !== undefined) cleanupTestDir(remoteRoot);
    cleanupTestDir(test.dir);
  });

  it('deploys the remote context/CLI, polls the spool over strict SSH without a PTY, registers a real file and cleans up only owned paths', async () => {
    const manager = new TmuxManager(harness.dataDir);
    manager.setRuntimeActivity(test.app.runtimeActivity);
    manager.setArtifactRegistration(test.app.artifactRegistration, test.app.artifactRegistry);
    let ownedRemoteProjectDir: string | null = null;
    let remoteHome = '';
    try {
      const homeResult = await runTarget(host, ['printenv', 'HOME'], {
        dataDir: harness.dataDir,
        timeoutMs: 10_000,
      });
      expect(homeResult.code).toBe(0);
      remoteHome = homeResult.stdout.trim();
      expect(remoteHome.startsWith('/')).toBe(true);
      ownedRemoteProjectDir = path.posix.join(
        remoteHome,
        '.workdeck',
        'artifact-context',
        projectId,
      );

      await manager.ensureRemoteSession(
        host,
        projectId,
        { id: terminalId, cwd: remoteRoot, runtime: 'shell' },
        80,
        24,
      );

      const remoteSession = tmuxSessionName(terminalId);
      const remoteSocket = tmuxSocketName(projectId);
      const socketArgs = [
        'env',
        'LC_ALL=C.UTF-8',
        'LANG=C.UTF-8',
        'tmux',
        '-L',
        remoteSocket,
        '-f',
        '/dev/null',
      ];
      const listResult = await runTarget(host, [...socketArgs, 'list-sessions', '-F', '#{session_name}'], {
        dataDir: harness.dataDir,
      });
      expect(listResult.code, listResult.stderr).toBe(0);
      expect(listResult.stdout.trim()).toBe(remoteSession);

      const remoteTerminalBase = path.posix.join(ownedRemoteProjectDir, terminalId);
      expect(fs.existsSync(remoteTerminalBase)).toBe(true);
      const generations = fs.readdirSync(remoteTerminalBase);
      expect(generations).toHaveLength(1);
      const genDir = path.join(remoteTerminalBase, generations[0]!);
      const contextPath = path.join(genDir, 'context.json');
      const firstContext = JSON.parse(fs.readFileSync(contextPath, 'utf8')) as {
        projectId: string;
        terminalId: string;
        hostId: string;
        token: string;
        requestSpool: string;
        responseSpool: string;
      };
      expect(firstContext.projectId).toBe(projectId);
      expect(firstContext.terminalId).toBe(terminalId);
      expect(fs.statSync(contextPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(genDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(genDir, 'bin')).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(genDir, 'bin', 'workdeck')).mode & 0o777).toBe(0o755);
      expect(fs.statSync(firstContext.requestSpool).mode & 0o777).toBe(0o700);
      expect(fs.statSync(firstContext.responseSpool).mode & 0o777).toBe(0o700);
      expect(test.app.artifactRegistration.validateToken(firstContext.token)?.terminalId).toBe(
        terminalId,
      );

      const startCommand = await runTarget(
        host,
        [
          ...socketArgs,
          'display-message',
          '-p',
          '-t',
          remoteSession,
          '#{pane_start_command}',
        ],
        { dataDir: harness.dataDir },
      );
      expect(startCommand.code).toBe(0);
      expect(startCommand.stdout).toContain('WORKDECK_ARTIFACT_CONTEXT=');
      expect(startCommand.stdout).toContain(contextPath);
      expect(startCommand.stdout).not.toContain(firstContext.token);
      const ps = await execFileAsync('ps', ['-eo', 'args'], { encoding: 'utf8' });
      expect(ps.stdout).not.toContain(firstContext.token);

      const remoteWorkingDir = path.join(remoteRoot, 'work dir é space');
      fs.mkdirSync(remoteWorkingDir);
      const fileName = 'remote report ✓ space.md';
      const filePath = path.join(remoteWorkingDir, fileName);
      fs.writeFileSync(filePath, '# Remote CLI Handoff\n\nUnicode ✓\n');
      const resultPath = path.join(remoteRoot, `remote-cli-result-${randomUUID()}.txt`);
      const command = `cd ${sq(remoteWorkingDir)} && workdeck artifact add ${sq(`./${fileName}`)} > ${sq(resultPath)} 2>&1; printf 'EXIT:%s\\n' "$?" >> ${sq(resultPath)}`;
      const sent = await runTarget(
        host,
        [...socketArgs, 'send-keys', '-t', remoteSession, '-l', command],
        { dataDir: harness.dataDir },
      );
      expect(sent.code, sent.stderr).toBe(0);
      const entered = await runTarget(
        host,
        [...socketArgs, 'send-keys', '-t', remoteSession, 'Enter'],
        { dataDir: harness.dataDir },
      );
      expect(entered.code, entered.stderr).toBe(0);

      const result = await waitForResult(resultPath);
      const pane =
        result.status === 0
          ? null
          : await runTarget(
              host,
              [...socketArgs, 'capture-pane', '-p', '-t', remoteSession],
              { dataDir: harness.dataDir },
            );
      expect(result.status, `${JSON.stringify(result.output)}\nPANE:\n${pane?.stdout ?? ''}`).toBe(0);
      expect(result.output).toContain(`registered: ${fileName}`);
      expect(result.output).not.toContain(firstContext.token);
      expect(fs.readdirSync(firstContext.requestSpool)).toEqual([]);
      expect(fs.readdirSync(firstContext.responseSpool)).toEqual([]);

      const list = (
        await inject('GET', `/api/v1/projects/${projectId}/artifacts`)
      ).json() as ArtifactList;
      expect(list.totalCount).toBe(1);
      const item = list.items[0]!;
      expect(item.name).toBe(fileName);
      expect(item.path).toBe(fs.realpathSync(filePath));
      expect(item.terminalId).toBe(terminalId);
      expect(item.source).toBe('registered');
      expect(item.sha256).toBe(
        createHash('sha256').update(fs.readFileSync(filePath)).digest('hex'),
      );
      const activityResponse = await inject('GET', `/api/v1/projects/${projectId}/activity`);
      const artifactEvents = (activityResponse.json() as {
        items: Array<{ kind: string; terminalId: string | null; title: string }>;
      }).items.filter((entry) => entry.kind === 'artifacts_available');
      expect(artifactEvents).toHaveLength(1);
      expect(artifactEvents[0]?.terminalId).toBe(terminalId);
      expect(artifactEvents[0]?.title).toBe('Artifacts available');

      // Decoy user file in the terminal's Workdeck-owned context parent must
      // survive every cleanup path (only the generation dir is removed).
      const remoteDecoy = path.join(remoteTerminalBase, 'keep-remote-user.txt');
      fs.writeFileSync(remoteDecoy, 'remote user content');

      await manager.killRemoteSession(host, projectId, terminalId);
      expect(fs.existsSync(genDir)).toBe(false);
      expect(test.app.artifactRegistration.validateToken(firstContext.token)).toBeNull();
      expect(fs.existsSync(remoteDecoy)).toBe(true);
      const hasSessionAfterStop = await runTarget(
        host,
        [...socketArgs, 'has-session', '-t', remoteSession],
        { dataDir: harness.dataDir },
      );
      expect(hasSessionAfterStop.code).not.toBe(0);
      await expect(manager.killRemoteSession(host, projectId, terminalId)).resolves.toBeUndefined();
      await expect(
        manager.killRemoteSession({ ...host, port: 1 }, projectId, terminalId),
      ).rejects.toMatchObject({ code: 'TMUX_UNAVAILABLE' });

      await manager.ensureRemoteSession(
        host,
        projectId,
        { id: terminalId, cwd: remoteRoot, runtime: 'shell' },
        80,
        24,
      );
      const nextGenerations = fs
        .readdirSync(remoteTerminalBase)
        .filter((name) => name !== 'keep-remote-user.txt');
      expect(nextGenerations).toHaveLength(1);
      const secondGen = nextGenerations[0]!;
      expect(secondGen).not.toBe(generations[0]);
      const secondContext = JSON.parse(
        fs.readFileSync(path.join(remoteTerminalBase, secondGen, 'context.json'), 'utf8'),
      ) as { token: string };
      expect(secondContext.token).not.toBe(firstContext.token);
      expect(test.app.artifactRegistration.validateToken(secondContext.token)?.terminalId).toBe(
        terminalId,
      );
      expect(fs.existsSync(remoteDecoy)).toBe(true);

      const fixtureDb = createDatabase(test.dbPath);
      try {
        fixtureDb.sqlite
          .prepare('UPDATE hosts SET port = 1 WHERE id = (SELECT host_id FROM projects WHERE id = ?)')
          .run(projectId);
        const failedDelete = await inject(
          'DELETE',
          `/api/v1/projects/${projectId}/terminals/${terminalId}?confirmedStop=true`,
        );
        // ECONNREFUSED is a genuine transport failure; runTarget leaves its
        // non-numeric errno intact, and the API reports it as INTERNAL_ERROR.
        expect(failedDelete.statusCode).not.toBe(202);
        expect(failedDelete.json()).toMatchObject({ error: { code: 'INTERNAL_ERROR' } });
        expect(
          fixtureDb.sqlite.prepare('SELECT id FROM terminals WHERE id = ?').get(terminalId),
        ).toBeDefined();

        fixtureDb.sqlite
          .prepare('UPDATE hosts SET port = ? WHERE id = (SELECT host_id FROM projects WHERE id = ?)')
          .run(harness.port, projectId);
        await runTarget(
          host,
          [...socketArgs, 'kill-session', '-t', remoteSession],
          { dataDir: harness.dataDir },
        ).catch(() => undefined);
        const absentDelete = await inject(
          'DELETE',
          `/api/v1/projects/${projectId}/terminals/${terminalId}?confirmedStop=true`,
        );
        expect(absentDelete.statusCode, absentDelete.body).toBe(202);
        expect((absentDelete.json() as Operation).state).toBe('succeeded');
        expect(
          fixtureDb.sqlite.prepare('SELECT id FROM terminals WHERE id = ?').get(terminalId),
        ).toBeUndefined();
      } finally {
        fixtureDb.sqlite.close();
      }

      await manager.dispose();
      expect(fs.existsSync(path.join(remoteTerminalBase, secondGen))).toBe(false);
      expect(test.app.artifactRegistration.validateToken(secondContext.token)).toBeNull();
      expect(fs.existsSync(remoteDecoy)).toBe(true);
    } finally {
      await manager.dispose().catch(() => undefined);
      await runTarget(
        host,
        [
          'env',
          'LC_ALL=C.UTF-8',
          'LANG=C.UTF-8',
          'tmux',
          '-L',
          tmuxSocketName(projectId),
          '-f',
          '/dev/null',
          'kill-server',
        ],
        { dataDir: harness.dataDir },
      ).catch(() => undefined);
      if (
        ownedRemoteProjectDir !== null &&
        remoteHome !== '' &&
        ownedRemoteProjectDir.startsWith(`${remoteHome}/.workdeck/artifact-context/`)
      ) {
        fs.rmSync(ownedRemoteProjectDir, { recursive: true, force: true });
      }
    }
  }, 90_000);
});
