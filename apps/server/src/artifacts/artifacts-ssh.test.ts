import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startSshd, type SshdHarness } from '../ssh-harness/sshd.js';
import {
  authHeaders,
  buildApp,
  cleanupTestDir,
  expectErrorBody,
  makeTempDir,
  openSession,
  type AuthedSession,
  type TestApp,
} from '../ssh-harness/http.js';
import type { Artifact, ArtifactList, ArtifactRoot, Operation, Project, Terminal } from '@workdeck/shared';

const execFileAsync = promisify(execFile);

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

interface Challenge {
  challengeId: string;
  kind: string;
}

interface DraftResponse {
  connectionId: string;
  state: string;
  challenges?: Challenge[];
  host?: { id: string };
}

async function makeZipFile(targetZip: string, files: Array<{ name: string; content: string }>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(path.dirname(targetZip), 'zip-src-'));
  const names: string[] = [];
  for (const file of files) {
    const filePath = path.join(dir, file.name);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, file.content);
    names.push(path.relative(dir, filePath));
  }
  await execFileAsync('zip', ['-q', '-r', targetZip, ...names], { cwd: dir });
  fs.rmSync(dir, { recursive: true, force: true });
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

describe('G4A artifacts over a real sshd target', () => {
  let harness: SshdHarness;
  let restoreConfig: () => void;
  let test: TestApp;
  let session: AuthedSession;
  let projectId: string;
  let terminalId: string;
  let token: string;
  let remoteRoot: string;
  let outsideRoot: string;
  let harnessStopped = false;

  async function inject(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    url: string,
    payload?: unknown,
    extraHeaders: Record<string, string> = {},
  ): Promise<import('fastify').LightMyRequestResponse> {
    return test.app.inject({
      method,
      url,
      headers: { ...authHeaders(session), ...extraHeaders },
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

    remoteRoot = makeTempDir('workdeck-art-ssh-root-');
    outsideRoot = makeTempDir('workdeck-art-ssh-out-');
    fs.writeFileSync(path.join(outsideRoot, 'secret.txt'), 'remote outside secret');
    fs.writeFileSync(path.join(remoteRoot, 'handoff é space.md'), '# Remote Handoff\n\nUnicode ✓\n');
    fs.writeFileSync(path.join(remoteRoot, 'image.png'), PNG_BYTES);
    await makeZipFile(path.join(remoteRoot, 'bundle.zip'), [
      { name: 'remote.txt', content: 'remote zip content' },
      { name: 'dir/remote.json', content: '{"remote":true}' },
    ]);
    const discoveredDir = path.join(remoteRoot, 'discovered');
    fs.mkdirSync(discoveredDir);
    fs.writeFileSync(path.join(discoveredDir, 'notes.txt'), 'remote discovered');
    const unreadable = path.join(remoteRoot, 'unreadable.txt');
    fs.writeFileSync(unreadable, 'secret');
    fs.chmodSync(unreadable, 0o000);
    fs.symlinkSync(path.join(outsideRoot, 'secret.txt'), path.join(remoteRoot, 'escape.txt'));

    const projectResponse = await inject('POST', '/api/v1/projects', {
      name: 'Remote Artifacts',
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
    const operation = terminalResponse.json() as Operation;
    terminalId = (operation.result as Terminal).id;

    token = test.app.artifactRegistration.issueToken({ projectId, terminalId }).token;
  });

  afterAll(async () => {
    if (!harnessStopped) await closeControlMasters(harness.dataDir).catch(() => undefined);
    await test.app.close();
    restoreConfig();
    if (!harnessStopped) await harness.stop();
    if (remoteRoot !== undefined) {
      try {
        fs.chmodSync(path.join(remoteRoot, 'unreadable.txt'), 0o644);
      } catch {
        // already cleaned
      }
      cleanupTestDir(remoteRoot);
    }
    if (outsideRoot !== undefined) cleanupTestDir(outsideRoot);
    cleanupTestDir(test.dir);
  });

  it('registers remote files with token scope, streams bytes/previews/ZIPs, and validates remote roots/policies', async () => {
    const reg = await test.app.inject({
      method: 'POST',
      url: '/api/v1/terminal-artifacts/register',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        paths: [
          './handoff é space.md',
          './image.png',
          './bundle.zip',
          './missing.txt',
          './escape.txt',
          '../outside.txt',
          './unreadable.txt',
        ],
        cwd: remoteRoot,
        registrationId: 'remote-reg-1',
      },
    });
    expect(reg.statusCode, reg.body).toBe(200);
    const regBody = reg.json() as {
      items: Artifact[];
      failures: Array<{ path: string; code: string }>;
    };
    expect(regBody.items.map((item) => item.name).sort()).toEqual([
      'bundle.zip',
      'handoff é space.md',
      'image.png',
    ]);
    const byName = new Map(regBody.items.map((item) => [item.name, item]));
    const md = byName.get('handoff é space.md')!;
    expect(md.terminalId).toBe(terminalId);
    expect(md.source).toBe('registered');
    expect(md.path).toBe(fs.realpathSync(path.join(remoteRoot, 'handoff é space.md')));
    const mdPath = path.join(remoteRoot, 'handoff é space.md');
    expect(md.sha256).toBe(createHash('sha256').update(fs.readFileSync(mdPath)).digest('hex'));
    const failures = new Map(regBody.failures.map((failure) => [failure.path, failure.code]));
    expect(failures.get('./missing.txt')).toBe('INVALID_PATH');
    expect(failures.get('./escape.txt')).toBe('ARTIFACT_PATH_DENIED');
    expect(failures.get('../outside.txt')).toBe('ARTIFACT_PATH_DENIED');
    expect(failures.get('./unreadable.txt')).toBe('ARTIFACT_PATH_DENIED');

    // Download exact remote bytes with safe attachment headers.
    const download = await inject(
      'GET',
      `/api/v1/projects/${projectId}/artifacts/${md.id}/download`,
    );
    expect(download.statusCode, download.body).toBe(200);
    expect(download.rawPayload.equals(fs.readFileSync(mdPath))).toBe(true);
    expect(download.headers['x-content-type-options']).toBe('nosniff');
    expect(String(download.headers['content-disposition'])).toContain('attachment;');

    // Remote text, ZIP metadata and raster previews.
    const textPreview = await inject(
      'GET',
      `/api/v1/projects/${projectId}/artifacts/${md.id}/preview`,
    );
    expect(textPreview.statusCode, textPreview.body).toBe(200);
    expect(textPreview.json()).toEqual({
      kind: 'text',
      text: fs.readFileSync(mdPath, 'utf8'),
      truncated: false,
    });
    const zipPreview = await inject(
      'GET',
      `/api/v1/projects/${projectId}/artifacts/${byName.get('bundle.zip')!.id}/preview`,
    );
    expect(zipPreview.statusCode, zipPreview.body).toBe(200);
    const zipBody = zipPreview.json() as {
      kind: string;
      entries: Array<{ name: string; sizeBytes: number }>;
      truncated: boolean;
    };
    expect(zipBody.kind).toBe('zip_entries');
    expect(zipBody.entries.map((entry) => entry.name).sort()).toEqual(['dir/remote.json', 'remote.txt']);
    const imagePreview = await inject(
      'GET',
      `/api/v1/projects/${projectId}/artifacts/${byName.get('image.png')!.id}/preview`,
    );
    expect(imagePreview.statusCode, imagePreview.body).toBe(200);
    expect(imagePreview.headers['content-type']).toBe('image/png');
    expect(imagePreview.rawPayload.equals(PNG_BYTES)).toBe(true);

    // Remote streamed bulk ZIP.
    const zipResponse = await inject('POST', `/api/v1/projects/${projectId}/artifacts/download-zip`, {
      artifactIds: [md.id, byName.get('image.png')!.id, byName.get('bundle.zip')!.id],
    });
    expect(zipResponse.statusCode, zipResponse.body).toBe(200);
    expect(zipResponse.headers['content-type']).toBe('application/zip');
    const zipFile = path.join(remoteRoot, 'remote-download.zip');
    fs.writeFileSync(zipFile, zipResponse.rawPayload);
    const integrity = await execFileAsync('unzip', ['-t', zipFile]);
    expect(integrity.stdout).toContain('No errors detected');
    const extracted = path.join(remoteRoot, 'remote-extracted');
    fs.mkdirSync(extracted);
    await execFileAsync('unzip', ['-q', zipFile, '-d', extracted]);
    expect(
      fs.readFileSync(path.join(extracted, 'Remote Shell', 'handoff é space.md'), 'utf8'),
    ).toBe(fs.readFileSync(mdPath, 'utf8'));
    expect(
      fs.readFileSync(path.join(extracted, 'Remote Shell', 'image.png')).equals(PNG_BYTES),
    ).toBe(true);

    // Remote root validation (terminal-relative path) + bounded discovery.
    const rootResponse = await inject('POST', `/api/v1/projects/${projectId}/artifact-roots`, {
      terminalId,
      path: 'discovered',
      discoveryEnabled: true,
    });
    expect(rootResponse.statusCode, rootResponse.body).toBe(201);
    const root = rootResponse.json() as ArtifactRoot;
    expect(root.path).toBe(fs.realpathSync(path.join(remoteRoot, 'discovered')));
    const refresh = await inject('POST', `/api/v1/projects/${projectId}/artifacts/refresh`, {});
    expect(refresh.statusCode, refresh.body).toBe(202);
    expect((refresh.json() as Operation).state).toBe('succeeded');
    const list = (await inject('GET', `/api/v1/projects/${projectId}/artifacts`)).json() as ArtifactList;
    const discovered = list.items.find((item) => item.name === 'notes.txt');
    expect(discovered?.source).toBe('discovered');
    expect(discovered?.terminalId).toBe(terminalId);
    expect(list.totalCount).toBe(4);

    // Remote missing file is marked truthfully and rejects download.
    fs.rmSync(path.join(remoteRoot, 'discovered', 'notes.txt'));
    const missingDownload = await inject(
      'GET',
      `/api/v1/projects/${projectId}/artifacts/${discovered!.id}/download`,
    );
    expectErrorBody(missingDownload, 503, 'ARTIFACT_UNAVAILABLE');
    const missingProbe = await inject(
      'GET',
      `/api/v1/projects/${projectId}/artifacts/${discovered!.id}`,
    );
    expect((missingProbe.json() as Artifact).availability).toBe('missing');

    // Remote symlink swap is rejected at access time; secret bytes never leak.
    fs.rmSync(mdPath);
    fs.symlinkSync(path.join(outsideRoot, 'secret.txt'), mdPath);
    const swapped = await inject('GET', `/api/v1/projects/${projectId}/artifacts/${md.id}/download`);
    expectErrorBody(swapped, 403, 'ARTIFACT_PATH_DENIED');
    expect(swapped.body).not.toContain('remote outside secret');
  });

  it('reports unreachable remote truthfully without fake success and cleans up only owned resources', async () => {
    // Remove the swapped symlink so the only failure is the stopped host.
    fs.rmSync(path.join(remoteRoot, 'handoff é space.md'));
    fs.writeFileSync(path.join(remoteRoot, 'handoff é space.md'), '# Restored for error test\n');
    const list = (await inject('GET', `/api/v1/projects/${projectId}/artifacts`)).json() as ArtifactList;
    const md = list.items.find((item) => item.name === 'handoff é space.md')!;

    await closeControlMasters(harness.dataDir).catch(() => undefined);
    await harness.stop();
    harnessStopped = true;

    const probe = await inject('GET', `/api/v1/projects/${projectId}/artifacts/${md.id}`);
    // A fresh probe cannot reach the host: availability reports unreachable honestly (no fake metadata).
    expect(probe.statusCode, probe.body).toBe(200);
    expect((probe.json() as Artifact).availability).toBe('unreachable');

    const download = await inject('GET', `/api/v1/projects/${projectId}/artifacts/${md.id}/download`);
    expect(download.statusCode).toBe(503);
    const errorBody = download.json() as { error: { code: string; message: string } };
    expect(errorBody.error.code).toBe('ARTIFACT_UNAVAILABLE');
    expect(errorBody.error.message.toLowerCase()).not.toContain('ssh:');
    expect(errorBody.error.message).not.toContain(harness.sandboxDir);

    const preview = await inject('GET', `/api/v1/projects/${projectId}/artifacts/${md.id}/preview`);
    expectErrorBody(preview, 503, 'ARTIFACT_UNAVAILABLE');
    // The list endpoint is metadata-only: it keeps serving the last known
    // truthful observations without contacting the dead host.
    const staleList = await inject('GET', `/api/v1/projects/${projectId}/artifacts`);
    expect(staleList.statusCode, staleList.body).toBe(200);
    const listItem = ((staleList.json() as ArtifactList).items as Artifact[]).find((item) => item.id === md.id);
    expect(listItem).toBeDefined();
    // The last live observation (the unreachable probe above) is retained truthfully.
    expect(listItem?.availability).toBe('unreachable');
    // Bulk ZIP over an unreachable target fails truthfully before any bytes.
    const zipAttempt = await inject('POST', `/api/v1/projects/${projectId}/artifacts/download-zip`, {
      artifactIds: [md.id],
    });
    expectErrorBody(zipAttempt, 503, 'ARTIFACT_UNAVAILABLE');
    expect((zipAttempt.json() as { error: { message: string } }).error.message).not.toContain(harness.sandboxDir);
    expect((zipAttempt.json() as { error: { message: string } }).error.message.toLowerCase()).not.toContain('ssh:');
    const refresh = await inject('POST', `/api/v1/projects/${projectId}/artifacts/refresh`, {});
    expect(refresh.statusCode).toBe(503);
    expect((refresh.json() as { error: { code: string } }).error.code).toBe('ARTIFACT_UNAVAILABLE');
    const rootAttempt = await inject('POST', `/api/v1/projects/${projectId}/artifact-roots`, {
      path: remoteRoot,
      discoveryEnabled: true,
    });
    expect(rootAttempt.statusCode).toBe(503);
    expect((rootAttempt.json() as { error: { code: string } }).error.code).toBe('HOST_UNREACHABLE');
    const registerAttempt = await test.app.inject({
      method: 'POST',
      url: '/api/v1/terminal-artifacts/register',
      headers: { authorization: `Bearer ${token}` },
      payload: { paths: ['./handoff é space.md'], cwd: remoteRoot, registrationId: 'remote-unreachable' },
    });
    expect(registerAttempt.statusCode).toBe(503);
    expect((registerAttempt.json() as { error: { code: string } }).error.code).toBe('ARTIFACT_UNAVAILABLE');
  });
});
