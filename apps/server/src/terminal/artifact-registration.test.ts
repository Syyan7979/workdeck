import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { LightMyRequestResponse } from 'fastify';
import type { ArtifactList, Operation, Project, Terminal } from '@workdeck/shared';
import {
  authHeaders,
  buildApp,
  cleanupTestDir,
  openSession,
  makeTempDir,
  type AuthedSession,
  type TestApp,
} from '../ssh-harness/http.js';
import { ArtifactRegistrationBridge, type ArtifactContextLaunch } from './artifact-registration.js';

const CLI_PATH = path.resolve(import.meta.dirname, '../../../../scripts/workdeck.mjs');
const cleanupDirs: string[] = [];
const cleanupApps: Array<() => Promise<void>> = [];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function inject(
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

interface Fixture {
  test: TestApp;
  session: AuthedSession;
  projectId: string;
  terminalId: string;
  secondTerminalId: string;
  root: string;
  outside: string;
}

async function createFixture(): Promise<Fixture> {
  const test = await buildApp();
  cleanupApps.push(async () => {
    await test.app.close();
    cleanupTestDir(test.dir);
  });
  const session = await openSession(test.app);
  const hosts = await inject(test, session, 'GET', '/api/v1/hosts');
  expect(hosts.statusCode).toBe(200);
  const localHost = (hosts.json() as Array<{ id: string; kind: string }>).find(
    (entry) => entry.kind === 'local',
  );
  expect(localHost).toBeDefined();
  const rootBase = makeTempDir('workdeck-bridge-root-');
  cleanupDirs.push(rootBase);
  const root = path.join(rootBase, 'project é space');
  fs.mkdirSync(root);
  const outside = makeTempDir('workdeck-bridge-outside-');
  cleanupDirs.push(outside);

  const projectResponse = await inject(test, session, 'POST', '/api/v1/projects', {
    name: 'Bridge Artifacts',
    connectionId: localHost!.id,
    rootPath: root,
  });
  expect(projectResponse.statusCode, projectResponse.body).toBe(201);
  const project = projectResponse.json() as Project;
  const terminalResponse = await inject(test, session, 'POST', `/api/v1/projects/${project.id}/terminals`, {
    name: 'Worker',
    directory: { mode: 'root' },
    launch: { runtime: 'shell' },
  });
  expect(terminalResponse.statusCode, terminalResponse.body).toBe(202);
  const terminal = (terminalResponse.json() as Operation).result as Terminal;
  const secondResponse = await inject(test, session, 'POST', `/api/v1/projects/${project.id}/terminals`, {
    name: 'Other Terminal Sharing Root',
    directory: { mode: 'root' },
    launch: { runtime: 'shell' },
  });
  expect(secondResponse.statusCode, secondResponse.body).toBe(202);
  const secondTerminal = (secondResponse.json() as Operation).result as Terminal;
  return {
    test,
    session,
    projectId: project.id,
    terminalId: terminal.id,
    secondTerminalId: secondTerminal.id,
    root,
    outside,
  };
}

function runCli(
  args: string[],
  options: { cwd: string; contextPath: string | undefined },
): Promise<{ code: number; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (options.contextPath === undefined) delete env['WORKDECK_ARTIFACT_CONTEXT'];
  else env['WORKDECK_ARTIFACT_CONTEXT'] = options.contextPath;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: options.cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code: typeof code === 'number' ? code : 1, stdout, stderr });
    });
  });
}

async function waitForJson(filePath: string, timeoutMs = 5_000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      if (Date.now() >= deadline) throw new Error(`timed out waiting for response ${filePath}`);
      await sleep(15);
    }
  }
}

function writeSpoolRequest(spool: string, name: string, contents: string): void {
  const filePath = path.join(spool, name);
  const tempPath = path.join(spool, `.tmp-${randomUUID()}`);
  fs.writeFileSync(tempPath, contents, { mode: 0o600 });
  fs.renameSync(tempPath, filePath);
}

async function prepareBridgeContext(fixture: Fixture): Promise<{
  bridge: ArtifactRegistrationBridge;
  launch: ArtifactContextLaunch;
  context: {
    token: string;
    requestSpool: string;
    responseSpool: string;
  };
}> {
  const bridge = new ArtifactRegistrationBridge(fixture.test.dataDir, 20);
  bridge.setServices(fixture.test.app.artifactRegistration, fixture.test.app.artifactRegistry);
  cleanupApps.push(async () => {
    await bridge.dispose();
  });
  const host = { kind: 'local' as const, hostname: null, port: null, username: null };
  const launch = await bridge.prepare(host, fixture.projectId, {
    id: fixture.terminalId,
    cwd: fixture.root,
    runtime: 'shell',
  });
  expect(launch).not.toBeNull();
  bridge.started(launch!);
  const context = JSON.parse(fs.readFileSync(launch!.contextFile, 'utf8')) as {
    token: string;
    requestSpool: string;
    responseSpool: string;
  };
  return { bridge, launch: launch!, context };
}

afterEach(async () => {
  for (const close of cleanupApps.splice(0).reverse()) await close();
  for (const directory of cleanupDirs.splice(0)) cleanupTestDir(directory);
});

describe('artifact registration bridge and real registry', () => {
  it('registers CLI batches with scoped terminal attribution, idempotent retry, private context and one activity', async () => {
    const fixture = await createFixture();
    const { launch, context } = await prepareBridgeContext(fixture);
    expect(fs.statSync(launch.contextFile).mode & 0o777).toBe(0o600);
    expect(fs.statSync(launch.rootDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(launch.binDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(launch.requestSpool).mode & 0o777).toBe(0o700);
    expect(fs.statSync(launch.responseSpool).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(launch.binDir, 'workdeck')).mode & 0o777).toBe(0o755);
    expect(context.token.length).toBeGreaterThan(20);
    expect(context.token).not.toBe('');
    const parsed = JSON.parse(fs.readFileSync(launch.contextFile, 'utf8')) as Record<string, unknown>;
    expect(parsed['projectId']).toBe(fixture.projectId);
    expect(parsed['terminalId']).toBe(fixture.terminalId);
    expect(typeof parsed['hostId']).toBe('string');
    expect(parsed['x']).toBeUndefined();
    const validated = fixture.test.app.artifactRegistration.validateToken(context.token);
    expect(validated?.terminalId).toBe(fixture.terminalId);
    expect(validated?.projectId).toBe(fixture.projectId);

    const workingDir = path.join(fixture.root, 'sub dir ✓ space');
    fs.mkdirSync(workingDir);
    const fileName = 'HANDOFF é space.md';
    const filePath = path.join(workingDir, fileName);
    fs.writeFileSync(filePath, '# Handoff\n\nÉlan preserved ✓\n');

    const args = [
      'artifact',
      'add',
      '--registration-id',
      'bridge-retry-1',
      `./${fileName}`,
    ];
    const first = await runCli(args, { cwd: workingDir, contextPath: launch.contextFile });
    expect(first.code, `${first.stdout}\n${first.stderr}`).toBe(0);
    expect(first.stderr).toBe('');
    expect(first.stdout).toContain(`registered: ${fileName}`);
    expect(`${first.stdout}\n${first.stderr}`).not.toContain(context.token);
    expect(fs.readdirSync(launch.requestSpool)).toEqual([]);
    expect(fs.readdirSync(launch.responseSpool)).toEqual([]);

    const listResponse = await inject(
      fixture.test,
      fixture.session,
      'GET',
      `/api/v1/projects/${fixture.projectId}/artifacts`,
    );
    expect(listResponse.statusCode, listResponse.body).toBe(200);
    const list = listResponse.json() as ArtifactList;
    expect(list.totalCount).toBe(1);
    const item = list.items[0]!;
    expect(item.name).toBe(fileName);
    expect(item.path).toBe(fs.realpathSync(filePath));
    expect(item.terminalId).toBe(fixture.terminalId);
    expect(item.source).toBe('registered');
    expect(item.sha256).toBe(createHash('sha256').update(fs.readFileSync(filePath)).digest('hex'));

    const activityResponse = await inject(
      fixture.test,
      fixture.session,
      'GET',
      `/api/v1/projects/${fixture.projectId}/activity`,
    );
    expect(activityResponse.statusCode, activityResponse.body).toBe(200);
    const activities = (activityResponse.json() as {
      items: Array<{ kind: string; title: string; terminalId: string | null; detail?: string }>;
    }).items.filter((entry) => entry.kind === 'artifacts_available');
    expect(activities).toHaveLength(1);
    expect(activities[0]?.title).toBe('Artifacts available');
    expect(activities[0]?.terminalId).toBe(fixture.terminalId);
    expect(activities[0]?.detail).toContain('1 artifact');

    // Idempotent retry with the same registration id returns the same row
    // and does not create another artifact or activity event.
    const retry = await runCli(args, { cwd: workingDir, contextPath: launch.contextFile });
    expect(retry.code, `${retry.stdout}\n${retry.stderr}`).toBe(0);
    const listRetry = (
      await inject(fixture.test, fixture.session, 'GET', `/api/v1/projects/${fixture.projectId}/artifacts`)
    ).json() as ArtifactList;
    expect(listRetry.totalCount).toBe(1);
    expect(listRetry.items[0]?.id).toBe(item.id);
    const activityRetryResponse = await inject(
      fixture.test,
      fixture.session,
      'GET',
      `/api/v1/projects/${fixture.projectId}/activity`,
    );
    const activitiesRetry = (activityRetryResponse.json() as {
      items: Array<{ kind: string }>;
    }).items.filter((entry) => entry.kind === 'artifacts_available');
    expect(activitiesRetry).toHaveLength(1);
  }, 30_000);

  it('rejects bad tokens, stale generations, scope mismatches, rejected paths and malformed/oversized requests honestly', async () => {
    const fixture = await createFixture();
    const { bridge, launch, context } = await prepareBridgeContext(fixture);
    expect(bridge.enabled).toBe(true);
    const goodPath = path.join(fixture.root, 'good file ✓.md');
    fs.writeFileSync(goodPath, '# ok');
    fs.writeFileSync(path.join(fixture.outside, 'outside.txt'), 'outside secret');
    fs.symlinkSync(path.join(fixture.outside, 'outside.txt'), path.join(fixture.root, 'escape.txt'));
    fs.mkdirSync(path.join(fixture.root, 'directory'));

    // Bad token through the real CLI: structured 401, nonzero exit, no leak.
    const badContextPath = path.join(fixture.test.dir, 'bad-context.json');
    fs.writeFileSync(
      badContextPath,
      JSON.stringify({
        schemaVersion: 1,
        projectId: fixture.projectId,
        terminalId: fixture.terminalId,
        hostId: 'local-invalid',
        token: 'not-a-real-token',
        requestSpool: context.requestSpool,
        responseSpool: context.responseSpool,
      }),
      { mode: 0o600 },
    );
    const badResult = await runCli(['artifact', 'add', `./${path.basename(goodPath)}`], {
      cwd: fixture.root,
      contextPath: badContextPath,
    });
    expect(badResult.code).not.toBe(0);
    expect(badResult.stderr).toContain('AUTH_REQUIRED');
    expect(`${badResult.stdout}\n${badResult.stderr}`).not.toContain('not-a-real-token');
    expect(`${badResult.stdout}\n${badResult.stderr}`).not.toContain(context.token);

    // Scope mismatch: a valid token for another terminal in the same shared
    // root must not authorize this spool.
    const otherToken = fixture.test.app.artifactRegistration.issueToken({
      terminalId: fixture.secondTerminalId,
      projectId: fixture.projectId,
    }).token;
    writeSpoolRequest(
      launch.requestSpool,
      'scope-mismatch.json',
      JSON.stringify({
        token: otherToken,
        body: {
          paths: ['./good file ✓.md'],
          cwd: fixture.root,
          registrationId: 'scope-mismatch',
        },
      }),
    );
    const mismatchResponse = await waitForJson(
      path.join(launch.responseSpool, 'scope-mismatch.json'),
    );
    expect(mismatchResponse['status']).toBe(403);
    expect((mismatchResponse['error'] as { code: string }).code).toBe('FORBIDDEN');

    // Rejected paths through the CLI: good file succeeds, missing/traversal/
    // symlink/outside/directory paths are reported as real failures.
    const outsideRel = `../${path.basename(fixture.outside)}/outside.txt`;
    const rejected = await runCli(
      [
        'artifact',
        'add',
        './good file ✓.md',
        './missing.txt',
        outsideRel,
        './escape.txt',
        path.join(fixture.outside, 'outside.txt'),
        './directory',
      ],
      { cwd: fixture.root, contextPath: launch.contextFile },
    );
    expect(rejected.code).not.toBe(0);
    expect(rejected.stdout).toContain('registered: good file ✓.md');
    expect(rejected.stdout).toContain('failed: ./missing.txt: INVALID_PATH');
    expect(rejected.stdout).toContain('failed: ./escape.txt: ARTIFACT_PATH_DENIED');
    expect(rejected.stdout).toContain('ARTIFACT_PATH_DENIED');
    expect(rejected.stdout).toContain('failed: ./directory: INVALID_PATH');
    expect(`${rejected.stdout}\n${rejected.stderr}`).not.toContain(context.token);
    const list = (
      await inject(fixture.test, fixture.session, 'GET', `/api/v1/projects/${fixture.projectId}/artifacts`)
    ).json() as ArtifactList;
    expect(list.items.map((item) => item.name)).toEqual(['good file ✓.md']);
    expect(list.items[0]?.terminalId).toBe(fixture.terminalId);

    // Malformed JSON request gets a structured validation error and is
    // acknowledged after the response is durable.
    writeSpoolRequest(launch.requestSpool, 'malformed-1.json', '{not-json');
    const malformed = await waitForJson(path.join(launch.responseSpool, 'malformed-1.json'));
    expect(malformed['status']).toBe(400);
    expect((malformed['error'] as { code: string; message: string }).code).toBe('VALIDATION_ERROR');
    expect(JSON.stringify(malformed)).not.toContain(context.token);
    expect(fs.existsSync(path.join(launch.requestSpool, 'malformed-1.json'))).toBe(false);

    // Oversized request is bounded and rejected honestly.
    fs.writeFileSync(
      path.join(launch.requestSpool, 'oversized-1.json'),
      JSON.stringify({ token: context.token, body: {}, padding: 'x'.repeat(200 * 1024) }),
      { mode: 0o600 },
    );
    const oversized = await waitForJson(path.join(launch.responseSpool, 'oversized-1.json'));
    expect(oversized['status']).toBe(413);
    expect((oversized['error'] as { code: string }).code).toBe('VALIDATION_ERROR');
    expect(fs.existsSync(path.join(launch.requestSpool, 'oversized-1.json'))).toBe(false);

    // Stale/revoked generation token: the active spool rejects it honestly.
    fixture.test.app.artifactRegistration.revokeToken(context.token);
    const stale = await runCli(['artifact', 'add', './good file ✓.md'], {
      cwd: fixture.root,
      contextPath: launch.contextFile,
    });
    expect(stale.code).not.toBe(0);
    expect(stale.stderr).toContain('AUTH_REQUIRED');
    expect(`${stale.stdout}\n${stale.stderr}`).not.toContain(context.token);
    await bridge.revoke(fixture.terminalId);
  }, 30_000);
});
