import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import type { LightMyRequestResponse } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import {
  INITIAL_PASSWORD,
  SESSION_SECRET,
  authHeaders,
  cleanupTestDir,
  expectErrorBody,
  makeTempDir,
  openSession,
  type AuthedSession,
} from '../ssh-harness/http.js';
import {
  ZIP_MAX_CENTRAL_DIRECTORY_BYTES,
  ZIP_MAX_ENTRIES,
  readZipCentralDirectory,
} from './preview.js';
import type {
  Artifact,
  ArtifactList,
  ArtifactRoot,
  Operation,
  Project,
  Terminal,
} from '@workdeck/shared';

const execFileAsync = promisify(execFile);

interface Ctx {
  app: FastifyInstance;
  dir: string;
  dataDir: string;
  dbPath: string;
  session: AuthedSession;
}

const contexts: Ctx[] = [];

async function buildCtx(options: {
  artifactPollMs?: number;
  artifactLimits?: Record<string, number>;
} = {}): Promise<Ctx> {
  const dir = makeTempDir('workdeck-artifacts-test-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dir, 'workdeck.sqlite');
  const app = await createApp({
    logger: false,
    dbPath,
    dataDir,
    sessionSecret: SESSION_SECRET,
    initialPassword: INITIAL_PASSWORD,
    rateLimitMax: 100_000,
    artifactPollMs: options.artifactPollMs ?? 0,
    ...(options.artifactLimits !== undefined ? { artifactLimits: options.artifactLimits } : {}),
  });
  const session = await openSession(app);
  const ctx: Ctx = { app, dir, dataDir, dbPath, session };
  contexts.push(ctx);
  return ctx;
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) {
    if (ctx.app.server.listening) {
      ctx.app.server.closeAllConnections();
    }
    await ctx.app.close();
    cleanupTestDir(ctx.dir);
  }
});

async function inject(
  ctx: Ctx,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<LightMyRequestResponse> {
  const hasBody = method !== 'GET';
  const response = await ctx.app.inject({
    method,
    url,
    headers: { ...authHeaders(ctx.session), ...extraHeaders },
    ...(hasBody && payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
  });
  return response;
}

async function createProject(ctx: Ctx, rootPath: string, name = 'Artifacts Test'): Promise<Project> {
  const hosts = await inject(ctx, 'GET', '/api/v1/hosts');
  expect(hosts.statusCode).toBe(200);
  const host = (hosts.json() as Array<{ id: string; kind: string }>).find((entry) => entry.kind === 'local');
  expect(host).toBeDefined();
  const response = await inject(ctx, 'POST', '/api/v1/projects', {
    name,
    connectionId: host!.id,
    rootPath,
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json() as Project;
}

async function createTerminal(ctx: Ctx, projectId: string, name: string): Promise<Terminal> {
  const response = await inject(ctx, 'POST', `/api/v1/projects/${projectId}/terminals`, {
    name,
    directory: { mode: 'root' },
    launch: { runtime: 'shell' },
  });
  expect(response.statusCode, response.body).toBe(202);
  const operation = response.json() as Operation;
  return operation.result as Terminal;
}

function issueToken(ctx: Ctx, projectId: string, terminalId: string): string {
  const issued = ctx.app.artifactRegistration.issueToken({ projectId, terminalId });
  return issued.token;
}

async function register(
  ctx: Ctx,
  token: string | null,
  body: { paths: string[]; cwd: string; registrationId: string },
): Promise<LightMyRequestResponse> {
  return ctx.app.inject({
    method: 'POST',
    url: '/api/v1/terminal-artifacts/register',
    headers: token === null ? {} : { authorization: `Bearer ${token}` },
    payload: body,
  });
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

async function makeZipFile(targetZip: string, files: Array<{ name: string; content: string | Buffer }>): Promise<void> {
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

function zipEntriesFromBytes(bytes: Buffer): Promise<Array<{ name: string; sizeBytes: number }>> {
  return readZipCentralDirectory(bytes.length, async (offset, length) =>
    bytes.subarray(offset, offset + length),
  ).then((result) => result.entries);
}

interface SyntheticZipEntry {
  name: string;
  uncompressedSize?: number;
  compressedSize?: number;
  extra?: Buffer;
  localHeaderOffset?: number;
}

interface SyntheticZipOptions {
  prefixBytes?: number;
  payloadBytes?: number;
  overrides?: Partial<{
    diskNumber: number;
    centralStartDisk: number;
    entriesOnDisk: number;
    totalEntries: number;
    centralSize: number;
    centralOffset: number;
  }>;
}

/** Build a ZIP whose only meaningful part is its bounded central directory. */
function buildZipWithCentral(
  entries: SyntheticZipEntry[],
  options: SyntheticZipOptions = {},
): Buffer {
  const prefixBytes = options.prefixBytes ?? 0;
  const prefix = Buffer.alloc(prefixBytes);
  if (options.payloadBytes !== undefined && prefixBytes > 0) {
    const payloadBytes = Math.min(options.payloadBytes, prefixBytes);
    for (let index = 0; index < payloadBytes; index += 1) {
      prefix[index] = (index * 31 + 7) % 251;
    }
  }
  const records = entries.map((entry) => {
    const name = Buffer.from(entry.name, 'utf8');
    const extra = entry.extra ?? Buffer.alloc(0);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(20, 4);
    record.writeUInt16LE(20, 6);
    record.writeUInt16LE(0, 8);
    record.writeUInt16LE(0, 10);
    record.writeUInt16LE(0, 12);
    record.writeUInt16LE(0, 14);
    record.writeUInt32LE(0, 16);
    record.writeUInt32LE(entry.compressedSize ?? 0, 20);
    record.writeUInt32LE(entry.uncompressedSize ?? 0, 24);
    record.writeUInt16LE(name.length, 28);
    record.writeUInt16LE(extra.length, 30);
    record.writeUInt16LE(0, 32);
    record.writeUInt16LE(0, 34);
    record.writeUInt16LE(0, 36);
    record.writeUInt32LE(0, 38);
    record.writeUInt32LE(entry.localHeaderOffset ?? 0, 42);
    return Buffer.concat([record, name, extra]);
  });
  const central = Buffer.concat(records);
  const values = {
    diskNumber: 0,
    centralStartDisk: 0,
    entriesOnDisk: entries.length,
    totalEntries: entries.length,
    centralSize: central.length,
    centralOffset: prefix.length,
    ...(options.overrides ?? {}),
  };
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(values.diskNumber, 4);
  eocd.writeUInt16LE(values.centralStartDisk, 6);
  eocd.writeUInt16LE(values.entriesOnDisk, 8);
  eocd.writeUInt16LE(values.totalEntries, 10);
  eocd.writeUInt32LE(values.centralSize, 12);
  eocd.writeUInt32LE(values.centralOffset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([prefix, central, eocd]);
}

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

describe('ZIP preview metadata bounds', () => {
  it('caps entry count, bounds metadata reads and handles huge declared sizes without reading entry data', async () => {
    const entries = Array.from({ length: ZIP_MAX_ENTRIES + 75 }, (_, index) => ({
      name: `item-${String(index).padStart(3, '0')}.txt`,
      uncompressedSize: 10,
      compressedSize: 5,
    }));
    const payloadBytes = 16 * 1024;
    const zip = buildZipWithCentral(entries, { prefixBytes: 256 * 1024, payloadBytes });
    const reads: Array<{ offset: number; length: number }> = [];
    const started = Date.now();
    const result = await readZipCentralDirectory(zip.length, async (offset, length) => {
      reads.push({ offset, length });
      expect(offset).toBeGreaterThanOrEqual(0);
      expect(offset + length).toBeLessThanOrEqual(zip.length);
      expect(length).toBeLessThanOrEqual(
        Math.max(ZIP_MAX_CENTRAL_DIRECTORY_BYTES, 65_557),
      );
      return zip.subarray(offset, offset + length);
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result.entries).toHaveLength(ZIP_MAX_ENTRIES);
    expect(result.truncated).toBe(true);
    expect(result.entries[0]?.name).toBe('item-000.txt');
    expect(result.entries[ZIP_MAX_ENTRIES - 1]?.name).toBe(
      `item-${String(ZIP_MAX_ENTRIES - 1).padStart(3, '0')}.txt`,
    );
    expect(reads.length).toBeLessThanOrEqual(2);
    // Only EOCD tail + central directory bytes are read; the declared entry
    // data region is never touched or decompressed.
    expect(reads.every((read) => read.offset >= payloadBytes)).toBe(true);

    const huge = buildZipWithCentral(
      [{ name: 'bomb.bin', uncompressedSize: 0xfffffff0, compressedSize: 16 }],
      { prefixBytes: 128 * 1024, payloadBytes: 1024 },
    );
    const hugeReads: Array<{ offset: number; length: number }> = [];
    const hugeResult = await readZipCentralDirectory(huge.length, async (offset, length) => {
      hugeReads.push({ offset, length });
      return huge.subarray(offset, offset + length);
    });
    expect(hugeResult.entries).toEqual([
      { name: 'bomb.bin', sizeBytes: 0xfffffff0, compressedBytes: 16 },
    ]);
    expect(hugeReads.every((read) => read.offset >= 1024)).toBe(true);
  });

  it('returns honest errors for malformed, invalid-offset, unsafe ZIP64 and timed-out metadata', async () => {
    const malformed = buildZipWithCentral([{ name: 'a.txt' }]);
    malformed.writeUInt32LE(0xdeadbeef, 0);
    await expect(
      readZipCentralDirectory(malformed.length, async (offset, length) =>
        malformed.subarray(offset, offset + length),
      ),
    ).rejects.toMatchObject({ code: 'ARTIFACT_PREVIEW_UNSUPPORTED' });

    await expect(
      readZipCentralDirectory(64, async () => Buffer.alloc(64)),
    ).rejects.toMatchObject({ code: 'ARTIFACT_PREVIEW_UNSUPPORTED' });

    const invalidOffset = buildZipWithCentral([{ name: 'bad.txt' }], {
      overrides: { centralOffset: 999_999 },
    });
    await expect(
      readZipCentralDirectory(invalidOffset.length, async (offset, length) =>
        invalidOffset.subarray(offset, offset + length),
      ),
    ).rejects.toMatchObject({ code: 'ARTIFACT_PREVIEW_UNSUPPORTED' });

    const unsafeExtra = Buffer.alloc(20);
    unsafeExtra.writeUInt16LE(0x0001, 0);
    unsafeExtra.writeUInt16LE(16, 2);
    unsafeExtra.writeBigUInt64LE(0xffffffffffffffffn, 4);
    unsafeExtra.writeBigUInt64LE(0xffffffffffffffffn, 12);
    const unsafeZip64 = buildZipWithCentral([
      {
        name: 'huge.bin',
        uncompressedSize: 0xffffffff,
        compressedSize: 0xffffffff,
        extra: unsafeExtra,
      },
    ]);
    await expect(
      readZipCentralDirectory(unsafeZip64.length, async (offset, length) =>
        unsafeZip64.subarray(offset, offset + length),
      ),
    ).rejects.toMatchObject({ code: 'ARTIFACT_PREVIEW_UNSUPPORTED' });

    const timeoutZip = buildZipWithCentral([{ name: 'slow.txt' }]);
    const started = Date.now();
    await expect(
      readZipCentralDirectory(
        timeoutZip.length,
        () => new Promise<Buffer>(() => undefined),
        { timeoutMs: 25 },
      ),
    ).rejects.toMatchObject({ code: 'ARTIFACT_PREVIEW_UNSUPPORTED' });
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe('artifact roots and discovery', () => {
  it('validates root paths, supports terminal-relative roots, and deletion never removes host files', async () => {
    const ctx = await buildCtx();
    const root = makeTempDir('workdeck-art-root-');
    try {
      const project = await createProject(ctx, root);
      const terminal = await createTerminal(ctx, project.id, 'Roots');
      const inside = path.join(root, 'artifacts é space');
      fs.mkdirSync(inside);
      const keepFile = path.join(inside, 'keep.txt');
      fs.writeFileSync(keepFile, 'host data must survive');

      const anonymous = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/projects/${project.id}/artifact-roots`,
      });
      expectErrorBody(anonymous, 401, 'AUTH_REQUIRED');

      const missing = await inject(ctx, 'POST', `/api/v1/projects/${project.id}/artifact-roots`, {
        path: path.join(root, 'missing'),
        discoveryEnabled: true,
      });
      expectErrorBody(missing, 400, 'INVALID_PATH');

      const notDir = await inject(ctx, 'POST', `/api/v1/projects/${project.id}/artifact-roots`, {
        path: keepFile,
        discoveryEnabled: true,
      });
      expectErrorBody(notDir, 400, 'INVALID_PATH');

      const traversal = await inject(ctx, 'POST', `/api/v1/projects/${project.id}/artifact-roots`, {
        path: `${root}/../${path.basename(root)}/artifacts é space`,
        discoveryEnabled: true,
      });
      expectErrorBody(traversal, 400, 'INVALID_PATH');

      const linkDir = path.join(root, 'link-to-outside');
      const outside = makeTempDir('workdeck-art-outside-');
      try {
        fs.symlinkSync(outside, linkDir);
        const symlinkRoot = await inject(ctx, 'POST', `/api/v1/projects/${project.id}/artifact-roots`, {
          path: linkDir,
          discoveryEnabled: true,
        });
        expect(symlinkRoot.statusCode).toBe(403);
        expect((symlinkRoot.json() as { error: { code: string } }).error.code).toBe('PATH_POLICY');
      } finally {
        cleanupTestDir(outside);
      }

      const created = await inject(ctx, 'POST', `/api/v1/projects/${project.id}/artifact-roots`, {
        path: inside,
        discoveryEnabled: true,
      });
      expect(created.statusCode, created.body).toBe(201);
      const rootDto = created.json() as ArtifactRoot;
      expect(rootDto.path).toBe(fs.realpathSync(inside));
      expect(rootDto.terminalId).toBeNull();
      expect(rootDto.discoveryEnabled).toBe(true);

      const terminalDir = path.join(root, 'handoffs');
      fs.mkdirSync(terminalDir);
      const relative = await inject(ctx, 'POST', `/api/v1/projects/${project.id}/artifact-roots`, {
        terminalId: terminal.id,
        path: 'handoffs',
        discoveryEnabled: false,
      });
      expect(relative.statusCode, relative.body).toBe(201);
      const relativeDto = relative.json() as ArtifactRoot;
      expect(relativeDto.path).toBe(fs.realpathSync(terminalDir));
      expect(relativeDto.terminalId).toBe(terminal.id);
      expect(relativeDto.discoveryEnabled).toBe(false);

      const patched = await inject(
        ctx,
        'PATCH',
        `/api/v1/projects/${project.id}/artifact-roots/${rootDto.id}`,
        { discoveryEnabled: false, path: terminalDir },
      );
      expect(patched.statusCode, patched.body).toBe(200);
      expect((patched.json() as ArtifactRoot).path).toBe(fs.realpathSync(terminalDir));
      expect((patched.json() as ArtifactRoot).discoveryEnabled).toBe(false);

      const listed = await inject(ctx, 'GET', `/api/v1/projects/${project.id}/artifact-roots`);
      expect(listed.statusCode).toBe(200);
      expect((listed.json() as ArtifactRoot[]).length).toBe(2);

      const deleted = await inject(ctx, 'DELETE', `/api/v1/projects/${project.id}/artifact-roots/${rootDto.id}`);
      expect(deleted.statusCode).toBe(204);
      expect(fs.existsSync(keepFile)).toBe(true);
      expect(fs.readFileSync(keepFile, 'utf8')).toBe('host data must survive');
      const after = await inject(ctx, 'GET', `/api/v1/projects/${project.id}/artifact-roots`);
      expect((after.json() as ArtifactRoot[]).map((entry) => entry.id)).not.toContain(rootDto.id);
    } finally {
      cleanupTestDir(root);
    }
  });

  it('discovers bounded regular files with truthful attribution, dedupes and marks missing without deleting metadata', async () => {
    const ctx = await buildCtx();
    const root = makeTempDir('workdeck-art-disc-');
    const outside = makeTempDir('workdeck-art-disc-out-');
    try {
      fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside secret');
      const project = await createProject(ctx, root);
      const terminal = await createTerminal(ctx, project.id, 'Dedicated');
      const shared = path.join(root, 'shared');
      const dedicated = path.join(root, 'dedicated');
      fs.mkdirSync(path.join(shared, 'nested'), { recursive: true });
      fs.mkdirSync(dedicated);
      fs.writeFileSync(path.join(shared, 'a file.txt'), 'alpha');
      fs.writeFileSync(path.join(shared, 'nested', 'report.json'), '{"ok":true}');
      fs.writeFileSync(path.join(dedicated, 'notes.md'), '# Notes');
      const deep = path.join(shared, '1', '2', '3', '4', '5', '6', '7');
      fs.mkdirSync(deep, { recursive: true });
      fs.writeFileSync(path.join(deep, 'too-deep.txt'), 'deep');
      fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(shared, 'escape.txt'));
      fs.symlinkSync(outside, path.join(shared, 'escape-dir'));

      const sharedRoot = await inject(ctx, 'POST', `/api/v1/projects/${project.id}/artifact-roots`, {
        path: shared,
        discoveryEnabled: true,
      });
      expect(sharedRoot.statusCode, sharedRoot.body).toBe(201);
      const dedicatedRoot = await inject(ctx, 'POST', `/api/v1/projects/${project.id}/artifact-roots`, {
        terminalId: terminal.id,
        path: dedicated,
        discoveryEnabled: true,
      });
      expect(dedicatedRoot.statusCode, dedicatedRoot.body).toBe(201);
      // Overlapping project-level config of the same dedicated directory is
      // deduped by canonical host+path and keeps the aggressive attribution.
      const overlapRoot = await inject(ctx, 'POST', `/api/v1/projects/${project.id}/artifact-roots`, {
        path: dedicated,
        discoveryEnabled: true,
      });
      expect(overlapRoot.statusCode, overlapRoot.body).toBe(201);

      const refresh = await inject(ctx, 'POST', `/api/v1/projects/${project.id}/artifacts/refresh`, {});
      expect(refresh.statusCode, refresh.body).toBe(202);
      const operation = refresh.json() as Operation;
      expect(operation.state).toBe('succeeded');
      const polled = await inject(ctx, 'GET', `/api/v1/operations/${operation.id}`);
      expect(polled.statusCode).toBe(200);
      expect((polled.json() as Operation).state).toBe('succeeded');

      const listResponse = await inject(ctx, 'GET', `/api/v1/projects/${project.id}/artifacts`);
      expect(listResponse.statusCode, listResponse.body).toBe(200);
      const list = listResponse.json() as ArtifactList;
      expect(list.items.map((item) => item.name).sort()).toEqual(['a file.txt', 'notes.md', 'report.json']);
      const byName = new Map(list.items.map((item) => [item.name, item]));
      expect(byName.get('a file.txt')?.terminalId).toBeNull();
      expect(byName.get('a file.txt')?.terminalName).toBeNull();
      expect(byName.get('a file.txt')?.source).toBe('discovered');
      expect(byName.get('notes.md')?.terminalId).toBe(terminal.id);
      expect(byName.get('notes.md')?.terminalName).toBe('Dedicated');
      expect(byName.get('notes.md')?.source).toBe('discovered');
      expect(list.countsByTerminal[terminal.id]).toBe(1);
      expect(list.countsByTerminal).toHaveProperty(terminal.id, 1);
      expect(list.projectOnlyCount).toBe(2);
      expect(list.totalCount).toBe(3);

      const activity = await inject(ctx, 'GET', `/api/v1/projects/${project.id}/activity`);
      expect(activity.statusCode).toBe(200);
      const activityItems = activity.json().items as Array<{
        kind: string;
        title: string;
        terminalId: string | null;
        detail?: string;
      }>;
      const artifactEvents = activityItems.filter((item) => item.kind === 'artifacts_available');
      expect(artifactEvents).toHaveLength(1);
      expect(artifactEvents[0]?.title).toBe('Artifacts available');
      expect(artifactEvents[0]?.terminalId).toBeNull();
      expect(artifactEvents[0]?.detail).toContain('3 artifacts');

      // A repeat refresh discovers nothing new and suppresses duplicate activity.
      const repeat = await inject(ctx, 'POST', `/api/v1/projects/${project.id}/artifacts/refresh`, {});
      expect(repeat.statusCode).toBe(202);
      const activityRepeat = await inject(ctx, 'GET', `/api/v1/projects/${project.id}/activity`);
      expect(
        (activityRepeat.json().items as Array<{ kind: string }>).filter((item) => item.kind === 'artifacts_available'),
      ).toHaveLength(1);

      // Deleting a discovered file marks metadata missing; the row stays.
      fs.rmSync(path.join(shared, 'a file.txt'));
      const missingRefresh = await inject(ctx, 'POST', `/api/v1/projects/${project.id}/artifacts/refresh`, {});
      expect(missingRefresh.statusCode).toBe(202);
      const missingList = (await inject(ctx, 'GET', `/api/v1/projects/${project.id}/artifacts`)).json() as ArtifactList;
      const missingItem = missingList.items.find((item) => item.name === 'a file.txt');
      expect(missingItem?.availability).toBe('missing');
      expect(missingList.totalCount).toBe(3);

      // Changed discovered file updates its metadata on refresh.
      const changedPath = path.join(shared, 'nested', 'report.json');
      fs.writeFileSync(changedPath, '{"ok":true,"changed":true}');
      await inject(ctx, 'POST', `/api/v1/projects/${project.id}/artifacts/refresh`, {});
      const changedList = (await inject(ctx, 'GET', `/api/v1/projects/${project.id}/artifacts`)).json() as ArtifactList;
      const changedItem = changedList.items.find((item) => item.name === 'report.json');
      expect(changedItem?.availability).toBe('available');
      expect(changedItem?.sizeBytes).toBe(fs.statSync(changedPath).size);

      // Explicit registration upgrades the same canonical row instead of duplicating.
      const token = issueToken(ctx, project.id, terminal.id);
      const registered = await register(ctx, token, {
        paths: ['./dedicated/notes.md'],
        cwd: root,
        registrationId: 'upgrade-discovered',
      });
      expect(registered.statusCode, registered.body).toBe(200);
      const upgraded = (registered.json() as { items: Artifact[] }).items[0]!;
      expect(upgraded.id).toBe(byName.get('notes.md')?.id);
      expect(upgraded.source).toBe('registered');
      const deduped = (await inject(ctx, 'GET', `/api/v1/projects/${project.id}/artifacts`)).json() as ArtifactList;
      expect(deduped.items.filter((item) => item.name === 'notes.md')).toHaveLength(1);
      expect(deduped.items.find((item) => item.name === 'notes.md')?.source).toBe('registered');
    } finally {
      cleanupTestDir(root);
      cleanupTestDir(outside);
    }
  });

  it('runs bounded periodic discovery polling and handles refresh root validation', async () => {
    const ctx = await buildCtx({ artifactPollMs: 100 });
    const root = makeTempDir('workdeck-art-poll-');
    try {
      const project = await createProject(ctx, root);
      const files = path.join(root, 'files');
      fs.mkdirSync(files);
      const created = await inject(ctx, 'POST', `/api/v1/projects/${project.id}/artifact-roots`, {
        path: files,
        discoveryEnabled: true,
      });
      expect(created.statusCode, created.body).toBe(201);
      fs.writeFileSync(path.join(files, 'polled.txt'), 'poll me');
      const deadline = Date.now() + 4_000;
      let found = false;
      while (Date.now() < deadline) {
        const list = (await inject(ctx, 'GET', `/api/v1/projects/${project.id}/artifacts`)).json() as ArtifactList;
        if (list.items.some((item) => item.name === 'polled.txt')) {
          found = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(found).toBe(true);
      const unknownRoot = await inject(ctx, 'POST', `/api/v1/projects/${project.id}/artifacts/refresh`, {
        rootIds: ['missing-root'],
      });
      expectErrorBody(unknownRoot, 400, 'VALIDATION_ERROR');
    } finally {
      cleanupTestDir(root);
    }
  });
});

describe('scoped CLI registration, downloads, previews, ZIP and activity', () => {
  it('registers real files with scoped tokens, preserves Unicode/spaces and reports failures honestly', async () => {
    const ctx = await buildCtx();
    const root = makeTempDir('workdeck-art-reg-');
    const outside = makeTempDir('workdeck-art-reg-out-');
    try {
      fs.writeFileSync(path.join(outside, 'outside.txt'), 'outside');
      const project = await createProject(ctx, root);
      const terminal = await createTerminal(ctx, project.id, 'Worker');
      const markdown = path.join(root, 'HANDOFF é space.md');
      const data = path.join(root, 'data.json');
      fs.writeFileSync(markdown, '# Handoff\n\nÉlan preserved ✓\n');
      fs.writeFileSync(data, '{"value":42}\n');
      const linkOut = path.join(root, 'escape.txt');
      fs.symlinkSync(path.join(outside, 'outside.txt'), linkOut);
      const directory = path.join(root, 'directory');
      fs.mkdirSync(directory);
      const unreadable = path.join(root, 'unreadable.txt');
      fs.writeFileSync(unreadable, 'hidden');
      fs.chmodSync(unreadable, 0o000);

      const token = issueToken(ctx, project.id, terminal.id);
      expect(token.length).toBeGreaterThan(20);

      // Token scope is derived from the persisted terminal; mismatched claims fail.
      expect(() =>
        ctx.app.artifactRegistration.issueToken({
          terminalId: terminal.id,
          projectId: 'other-project',
        }),
      ).toThrow();
      const badToken = await register(ctx, 'not-a-real-token', {
        paths: [markdown],
        cwd: root,
        registrationId: 'bad-token',
      });
      expectErrorBody(badToken, 401, 'AUTH_REQUIRED');
      const missingToken = await register(ctx, null, {
        paths: [markdown],
        cwd: root,
        registrationId: 'missing-token',
      });
      expectErrorBody(missingToken, 401, 'AUTH_REQUIRED');

      const response = await register(ctx, token, {
        paths: [
          './HANDOFF é space.md',
          './data.json',
          './missing.txt',
          '../outside.txt',
          './escape.txt',
          './directory',
          './unreadable.txt',
        ],
        cwd: root,
        registrationId: 'registration-1',
      });
      expect(response.statusCode, response.body).toBe(200);
      const body = response.json() as {
        items: Artifact[];
        failures: Array<{ path: string; code: string; message: string }>;
      };
      expect(body.items.map((item) => item.name).sort()).toEqual(['HANDOFF é space.md', 'data.json']);
      expect(body.items.every((item) => item.terminalId === terminal.id)).toBe(true);
      expect(body.items.every((item) => item.terminalName === 'Worker')).toBe(true);
      expect(body.items.every((item) => item.source === 'registered')).toBe(true);
      const md = body.items.find((item) => item.name === 'HANDOFF é space.md')!;
      expect(md.path).toBe(fs.realpathSync(markdown));
      expect(md.sizeBytes).toBe(fs.statSync(markdown).size);
      expect(md.sha256).toBe(sha256File(markdown));
      expect(md.availability).toBe('available');
      expect(md.mime).toBe('text/markdown');
      const failures = new Map(body.failures.map((failure) => [failure.path, failure]));
      expect(failures.get('./missing.txt')?.code).toBe('INVALID_PATH');
      expect(failures.get('../outside.txt')?.code).toBe('ARTIFACT_PATH_DENIED');
      expect(failures.get('./escape.txt')?.code).toBe('ARTIFACT_PATH_DENIED');
      expect(failures.get('./directory')?.code).toBe('INVALID_PATH');
      expect(failures.get('./unreadable.txt')?.code).toBe('ARTIFACT_PATH_DENIED');

      const activityBefore = await inject(ctx, 'GET', `/api/v1/projects/${project.id}/activity`);
      const artifactActivities = (activityBefore.json().items as Array<{
        kind: string;
        title: string;
        terminalId: string | null;
        detail?: string;
      }>).filter((item) => item.kind === 'artifacts_available');
      expect(artifactActivities).toHaveLength(1);
      expect(artifactActivities[0]?.title).toBe('Artifacts available');
      expect(artifactActivities[0]?.terminalId).toBe(terminal.id);
      expect(artifactActivities[0]?.detail).toContain('2 artifacts');

      // Idempotent retry returns the same items and does not add another event.
      const retry = await register(ctx, token, {
        paths: [
          './HANDOFF é space.md',
          './data.json',
          './missing.txt',
          '../outside.txt',
          './escape.txt',
          './directory',
          './unreadable.txt',
        ],
        cwd: root,
        registrationId: 'registration-1',
      });
      expect(retry.statusCode, retry.body).toBe(200);
      const retryBody = retry.json() as { items: Artifact[] };
      expect(retryBody.items.map((item) => item.id).sort()).toEqual(body.items.map((item) => item.id).sort());
      const activityAfter = await inject(ctx, 'GET', `/api/v1/projects/${project.id}/activity`);
      expect(
        (activityAfter.json().items as Array<{ kind: string }>).filter((item) => item.kind === 'artifacts_available'),
      ).toHaveLength(1);

      // Reusing registrationId for a different request is a conflict.
      const conflict = await register(ctx, token, {
        paths: ['./data.json'],
        cwd: root,
        registrationId: 'registration-1',
      });
      expectErrorBody(conflict, 409, 'IDEMPOTENCY_CONFLICT');

      // cwd outside the allowed policy is rejected honestly.
      const badCwd = await register(ctx, token, {
        paths: [path.join(outside, 'outside.txt')],
        cwd: outside,
        registrationId: 'bad-cwd',
      });
      expect(badCwd.statusCode).toBe(403);
      expect((badCwd.json() as { error: { code: string } }).error.code).toBe('ARTIFACT_PATH_DENIED');

      fs.chmodSync(unreadable, 0o644);
    } finally {
      cleanupTestDir(root);
      cleanupTestDir(outside);
    }
  });

  it('supports search/filter/counts/cursor and fresh availability transitions with changed/missing/denied errors', async () => {
    const ctx = await buildCtx();
    const root = makeTempDir('workdeck-art-list-');
    try {
      const project = await createProject(ctx, root);
      const terminalA = await createTerminal(ctx, project.id, 'Alpha');
      const terminalB = await createTerminal(ctx, project.id, 'Beta');
      const tokenA = issueToken(ctx, project.id, terminalA.id);
      const tokenB = issueToken(ctx, project.id, terminalB.id);
      fs.mkdirSync(path.join(root, 'shared'));
      const sharedFile = path.join(root, 'shared', 'shared.txt');
      fs.writeFileSync(sharedFile, 'shared content');
      const rootCreated = await inject(ctx, 'POST', `/api/v1/projects/${project.id}/artifact-roots`, {
        path: path.join(root, 'shared'),
        discoveryEnabled: true,
      });
      expect(rootCreated.statusCode, rootCreated.body).toBe(201);
      await inject(ctx, 'POST', `/api/v1/projects/${project.id}/artifacts/refresh`, {});

      const fileA1 = path.join(root, 'alpha-one.md');
      const fileA2 = path.join(root, 'alpha-two.png');
      const fileB = path.join(root, 'beta-three.zip');
      fs.writeFileSync(fileA1, '# Alpha One');
      fs.writeFileSync(fileA2, PNG_BYTES);
      fs.writeFileSync(fileB, 'not really a zip yet');
      const regA = await register(ctx, tokenA, {
        paths: ['alpha-one.md', 'alpha-two.png'],
        cwd: root,
        registrationId: 'list-a',
      });
      expect(regA.statusCode, regA.body).toBe(200);
      const regB = await register(ctx, tokenB, {
        paths: ['beta-three.zip'],
        cwd: root,
        registrationId: 'list-b',
      });
      expect(regB.statusCode, regB.body).toBe(200);

      const all = await inject(ctx, 'GET', `/api/v1/projects/${project.id}/artifacts`);
      expect(all.statusCode, all.body).toBe(200);
      const allList = all.json() as ArtifactList;
      expect(allList.totalCount).toBe(4);
      expect(allList.items).toHaveLength(4);
      expect(allList.countsByTerminal[terminalA.id]).toBe(2);
      expect(allList.countsByTerminal[terminalB.id]).toBe(1);
      expect(allList.projectOnlyCount).toBe(1);

      const byType = (await inject(ctx, 'GET', `/api/v1/projects/${project.id}/artifacts?type=md`)).json() as ArtifactList;
      expect(byType.items.map((item) => item.name)).toEqual(['alpha-one.md']);
      expect(byType.totalCount).toBe(1);
      expect(byType.countsByTerminal[terminalA.id]).toBe(1);
      expect(byType.countsByTerminal[terminalB.id]).toBe(0);
      expect(byType.projectOnlyCount).toBe(0);

      const byTerminal = (await inject(
        ctx,
        'GET',
        `/api/v1/projects/${project.id}/artifacts?terminalId=${terminalA.id}`,
      )).json() as ArtifactList;
      expect(byTerminal.items).toHaveLength(2);
      expect(byTerminal.totalCount).toBe(2);
      expect(byTerminal.items.every((item) => item.terminalId === terminalA.id)).toBe(true);

      const allScope = (await inject(
        ctx,
        'GET',
        `/api/v1/projects/${project.id}/artifacts?terminalId=all&type=all`,
      )).json() as ArtifactList;
      expect(allScope.items).toHaveLength(4);

      const searchByTerminal = (await inject(
        ctx,
        'GET',
        `/api/v1/projects/${project.id}/artifacts?q=beta`,
      )).json() as ArtifactList;
      expect(searchByTerminal.items.map((item) => item.name)).toEqual(['beta-three.zip']);

      const searchByPath = (await inject(
        ctx,
        'GET',
        `/api/v1/projects/${project.id}/artifacts?q=shared`,
      )).json() as ArtifactList;
      expect(searchByPath.items.map((item) => item.name)).toEqual(['shared.txt']);

      const page1 = (await inject(
        ctx,
        'GET',
        `/api/v1/projects/${project.id}/artifacts?limit=2`,
      )).json() as ArtifactList;
      expect(page1.items).toHaveLength(2);
      expect(page1.totalCount).toBe(4);
      expect(page1.nextCursor).toBeTypeOf('string');
      const page2 = (await inject(
        ctx,
        'GET',
        `/api/v1/projects/${project.id}/artifacts?limit=2&cursor=${encodeURIComponent(page1.nextCursor!)}`,
      )).json() as ArtifactList;
      expect(page2.items).toHaveLength(2);
      expect(page2.nextCursor).toBeNull();
      const seenIds = new Set([...page1.items, ...page2.items].map((item) => item.id));
      expect(seenIds.size).toBe(4);

      const badCursor = await inject(ctx, 'GET', `/api/v1/projects/${project.id}/artifacts?cursor=not-valid`);
      expectErrorBody(badCursor, 400, 'VALIDATION_ERROR');
      const badLimit = await inject(ctx, 'GET', `/api/v1/projects/${project.id}/artifacts?limit=201`);
      expectErrorBody(badLimit, 400, 'VALIDATION_ERROR');
      const badType = await inject(ctx, 'GET', `/api/v1/projects/${project.id}/artifacts?type=..%2Fmd`);
      expectErrorBody(badType, 400, 'VALIDATION_ERROR');

      const crossProject = await createProject(ctx, root, 'Other');
      const crossGet = await inject(
        ctx,
        'GET',
        `/api/v1/projects/${crossProject.id}/artifacts/${allList.items[0]!.id}`,
      );
      expectErrorBody(crossGet, 404, 'ARTIFACT_NOT_FOUND');
      const crossTerminal = await inject(
        ctx,
        'GET',
        `/api/v1/projects/${crossProject.id}/artifacts?terminalId=${terminalA.id}`,
      );
      expectErrorBody(crossTerminal, 404, 'TERMINAL_NOT_FOUND');

      // Modified file: fresh probe marks changed and download requires re-registration.
      fs.writeFileSync(fileA1, '# Alpha One changed!');
      const changedProbe = await inject(ctx, 'GET', `/api/v1/projects/${project.id}/artifacts/${bodyItemId(regA)}`);
      expect(changedProbe.statusCode, changedProbe.body).toBe(200);
      expect((changedProbe.json() as Artifact).availability).toBe('changed');
      const changedDownload = await inject(
        ctx,
        'GET',
        `/api/v1/projects/${project.id}/artifacts/${bodyItemId(regA)}/download`,
      );
      expectErrorBody(changedDownload, 409, 'ARTIFACT_CHANGED');
      const reReg = await register(ctx, tokenA, {
        paths: ['alpha-one.md'],
        cwd: root,
        registrationId: 'list-a-re-register',
      });
      expect(reReg.statusCode, reReg.body).toBe(200);
      expect((reReg.json() as { items: Artifact[] }).items[0]?.sha256).toBe(sha256File(fileA1));

      // Missing file and unreadable file are truthful states/errors.
      fs.rmSync(path.join(root, 'alpha-two.png'));
      const missingProbe = await inject(ctx, 'GET', `/api/v1/projects/${project.id}/artifacts/${bodyItemId(regA, 1)}`);
      expect((missingProbe.json() as Artifact).availability).toBe('missing');
      const missingDownload = await inject(
        ctx,
        'GET',
        `/api/v1/projects/${project.id}/artifacts/${bodyItemId(regA, 1)}/download`,
      );
      expectErrorBody(missingDownload, 503, 'ARTIFACT_UNAVAILABLE');
      fs.chmodSync(fileB, 0o000);
      const deniedProbe = await inject(ctx, 'GET', `/api/v1/projects/${project.id}/artifacts/${bodyItemId(regB)}`);
      expect((deniedProbe.json() as Artifact).availability).toBe('denied');
      const deniedDownload = await inject(
        ctx,
        'GET',
        `/api/v1/projects/${project.id}/artifacts/${bodyItemId(regB)}/download`,
      );
      expectErrorBody(deniedDownload, 403, 'ARTIFACT_PATH_DENIED');
      fs.chmodSync(fileB, 0o644);
    } finally {
      cleanupTestDir(root);
    }
  });

  it('streams exact download bytes with safe headers, previews inert content, and blocks symlink swaps', async () => {
    const ctx = await buildCtx();
    const root = makeTempDir('workdeck-art-dl-');
    const outside = makeTempDir('workdeck-art-dl-out-');
    try {
      const project = await createProject(ctx, root);
      const terminal = await createTerminal(ctx, project.id, 'Downloader');
      const token = issueToken(ctx, project.id, terminal.id);
      const binary = path.join(root, 'blob é.bin');
      const binaryBytes = Buffer.from([0, 1, 2, 3, 255, 254, 10, 13, 42]);
      fs.writeFileSync(binary, binaryBytes);
      const html = path.join(root, 'evil.html');
      fs.writeFileSync(html, '<!doctype html><script>alert(1)</script>');
      const markdown = path.join(root, 'notes.md');
      fs.writeFileSync(markdown, '# Notes\n\n**inert** text');
      const json = path.join(root, 'small.json');
      fs.writeFileSync(json, '{"safe":true}');
      const bigText = path.join(root, 'big.txt');
      fs.writeFileSync(bigText, 'a'.repeat(70 * 1024));
      const zipPath = path.join(root, 'bundle.zip');
      await makeZipFile(zipPath, [
        { name: 'inside.txt', content: 'hello zip' },
        { name: 'nested/data.json', content: '{"zip":true}' },
      ]);
      const imagePath = path.join(root, 'pixel.png');
      fs.writeFileSync(imagePath, PNG_BYTES);
      const spoofPath = path.join(root, 'spoof.png');
      fs.writeFileSync(spoofPath, '<html><script>alert(1)</script></html>');
      const svgPath = path.join(root, 'vector.svg');
      fs.writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
      const execPath = path.join(root, 'run.txt');
      fs.writeFileSync(execPath, '#!/bin/sh\necho hi\n');
      fs.chmodSync(execPath, 0o755);
      const secretOutside = path.join(outside, 'secret.txt');
      fs.writeFileSync(secretOutside, 'top secret outside');

      const registration = await register(ctx, token, {
        paths: [
          'blob é.bin',
          'evil.html',
          'notes.md',
          'small.json',
          'big.txt',
          'bundle.zip',
          'pixel.png',
          'spoof.png',
          'vector.svg',
          'run.txt',
        ],
        cwd: root,
        registrationId: 'download-preview',
      });
      expect(registration.statusCode, registration.body).toBe(200);
      const items = (registration.json() as { items: Artifact[] }).items;
      const idByName = new Map(items.map((item) => [item.name, item.id]));

      // Anonymous download/preview denied.
      const anonDownload = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/projects/${project.id}/artifacts/${idByName.get('blob é.bin')}/download`,
      });
      expectErrorBody(anonDownload, 401, 'AUTH_REQUIRED');

      const download = await inject(
        ctx,
        'GET',
        `/api/v1/projects/${project.id}/artifacts/${idByName.get('blob é.bin')}/download`,
      );
      expect(download.statusCode, download.body).toBe(200);
      expect(download.rawPayload.equals(binaryBytes)).toBe(true);
      expect(download.headers['x-content-type-options']).toBe('nosniff');
      const disposition = String(download.headers['content-disposition'] ?? '');
      expect(disposition.startsWith('attachment;')).toBe(true);
      expect(disposition).toContain('filename*=UTF-8');
      expect(disposition).not.toContain('\n');
      expect(Number(download.headers['content-length'])).toBe(binaryBytes.length);

      // Untrusted HTML is always an attachment with a safe non-active type.
      const htmlDownload = await inject(
        ctx,
        'GET',
        `/api/v1/projects/${project.id}/artifacts/${idByName.get('evil.html')}/download`,
      );
      expect(htmlDownload.statusCode).toBe(200);
      expect(String(htmlDownload.headers['content-disposition'])).toContain('attachment;');
      expect(htmlDownload.headers['x-content-type-options']).toBe('nosniff');
      expect(htmlDownload.headers['content-type']).toBe('application/octet-stream');

      // Previews: inert text / JSON, zip entries, raster image, unsupported.
      const textPreview = await inject(
        ctx,
        'GET',
        `/api/v1/projects/${project.id}/artifacts/${idByName.get('notes.md')}/preview`,
      );
      expect(textPreview.statusCode, textPreview.body).toBe(200);
      expect(textPreview.json()).toEqual({ kind: 'text', text: '# Notes\n\n**inert** text', truncated: false });
      expect(textPreview.headers['x-content-type-options']).toBe('nosniff');
      const jsonPreview = await inject(
        ctx,
        'GET',
        `/api/v1/projects/${project.id}/artifacts/${idByName.get('small.json')}/preview`,
      );
      expect(jsonPreview.json()).toEqual({ kind: 'text', text: '{"safe":true}', truncated: false });
      const bigPreview = await inject(
        ctx,
        'GET',
        `/api/v1/projects/${project.id}/artifacts/${idByName.get('big.txt')}/preview`,
      );
      expect(bigPreview.json()).toMatchObject({ kind: 'text', truncated: true });
      expect((bigPreview.json() as { text: string }).text.length).toBeLessThanOrEqual(64 * 1024);

      const zipPreview = await inject(
        ctx,
        'GET',
        `/api/v1/projects/${project.id}/artifacts/${idByName.get('bundle.zip')}/preview`,
      );
      expect(zipPreview.statusCode, zipPreview.body).toBe(200);
      const zipBody = zipPreview.json() as {
        kind: string;
        entries: Array<{ name: string; sizeBytes: number; compressedBytes?: number }>;
        truncated: boolean;
      };
      expect(zipBody.kind).toBe('zip_entries');
      expect(zipBody.truncated).toBe(false);
      expect(zipBody.entries.map((entry) => entry.name).sort()).toEqual(['inside.txt', 'nested/data.json']);
      expect(zipBody.entries.find((entry) => entry.name === 'inside.txt')?.sizeBytes).toBe(9);

      const imagePreview = await inject(
        ctx,
        'GET',
        `/api/v1/projects/${project.id}/artifacts/${idByName.get('pixel.png')}/preview`,
      );
      expect(imagePreview.statusCode, imagePreview.body).toBe(200);
      expect(imagePreview.headers['content-type']).toBe('image/png');
      expect(imagePreview.headers['x-content-type-options']).toBe('nosniff');
      expect(imagePreview.rawPayload.equals(PNG_BYTES)).toBe(true);

      for (const unsupported of ['evil.html', 'vector.svg', 'spoof.png', 'run.txt']) {
        const preview = await inject(
          ctx,
          'GET',
          `/api/v1/projects/${project.id}/artifacts/${idByName.get(unsupported)}/preview`,
        );
        expect(preview.statusCode, preview.body).toBe(200);
        const body = preview.json() as { kind: string; mime: string; sizeBytes: number };
        expect(body.kind).toBe('unsupported');
        expect(preview.headers['content-type']).toContain('application/json');
        expect(preview.headers['x-content-type-options']).toBe('nosniff');
        expect(preview.body).not.toContain('<script>');
        expect(preview.body).not.toContain('<svg');
      }

      // Symlink swap: access-time realpath validation rejects the escape and
      // never serves the outside bytes.
      fs.rmSync(binary);
      fs.symlinkSync(secretOutside, binary);
      const swapped = await inject(
        ctx,
        'GET',
        `/api/v1/projects/${project.id}/artifacts/${idByName.get('blob é.bin')}/download`,
      );
      expectErrorBody(swapped, 403, 'ARTIFACT_PATH_DENIED');
      expect(swapped.body).not.toContain('top secret');
      const swappedProbe = await inject(
        ctx,
        'GET',
        `/api/v1/projects/${project.id}/artifacts/${idByName.get('blob é.bin')}`,
      );
      expect((swappedProbe.json() as Artifact).availability).toBe('denied');
    } finally {
      cleanupTestDir(root);
      cleanupTestDir(outside);
    }
  });

  it('bounds malformed and large-entry-count ZIP previews through the API without extracting', async () => {
    const ctx = await buildCtx();
    const root = makeTempDir('workdeck-art-zip-bounds-api-');
    try {
      const project = await createProject(ctx, root);
      const terminal = await createTerminal(ctx, project.id, 'Preview');
      const token = issueToken(ctx, project.id, terminal.id);
      const manyEntries = Array.from({ length: ZIP_MAX_ENTRIES + 60 }, (_, index) => ({
        name: `item-${String(index).padStart(3, '0')}.txt`,
        uncompressedSize: 10,
        compressedSize: 5,
      }));
      const manyZip = buildZipWithCentral(manyEntries, {
        prefixBytes: 256 * 1024,
        payloadBytes: 16 * 1024,
      });
      const hugeZip = buildZipWithCentral(
        [{ name: 'bomb.bin', uncompressedSize: 0xfffffff0, compressedSize: 16 }],
        { prefixBytes: 128 * 1024, payloadBytes: 1024 },
      );
      const brokenZip = buildZipWithCentral([{ name: 'a.txt' }]);
      brokenZip.writeUInt32LE(0xdeadbeef, 0);
      const noEocdZip = Buffer.alloc(100, 0);
      fs.writeFileSync(path.join(root, 'many.zip'), manyZip);
      fs.writeFileSync(path.join(root, 'huge.zip'), hugeZip);
      fs.writeFileSync(path.join(root, 'broken.zip'), brokenZip);
      fs.writeFileSync(path.join(root, 'no-eocd.zip'), noEocdZip);
      const registration = await register(ctx, token, {
        paths: ['many.zip', 'huge.zip', 'broken.zip', 'no-eocd.zip'],
        cwd: root,
        registrationId: 'zip-preview-bounds',
      });
      expect(registration.statusCode, registration.body).toBe(200);
      const items = (registration.json() as { items: Artifact[] }).items;
      const idByName = new Map(items.map((item) => [item.name, item.id]));

      const started = Date.now();
      const manyPreview = await inject(
        ctx,
        'GET',
        `/api/v1/projects/${project.id}/artifacts/${idByName.get('many.zip')}/preview`,
      );
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(manyPreview.statusCode, manyPreview.body).toBe(200);
      const manyBody = manyPreview.json() as {
        kind: string;
        entries: Array<{ name: string; sizeBytes: number }>;
        truncated: boolean;
      };
      expect(manyBody.kind).toBe('zip_entries');
      expect(manyBody.entries).toHaveLength(ZIP_MAX_ENTRIES);
      expect(manyBody.truncated).toBe(true);
      expect(manyBody.entries[0]?.name).toBe('item-000.txt');
      expect(manyPreview.body.length).toBeLessThan(200_000);

      const hugePreview = await inject(
        ctx,
        'GET',
        `/api/v1/projects/${project.id}/artifacts/${idByName.get('huge.zip')}/preview`,
      );
      expect(hugePreview.statusCode, hugePreview.body).toBe(200);
      const hugeBody = hugePreview.json() as {
        kind: string;
        entries: Array<{ name: string; sizeBytes: number; compressedBytes?: number }>;
        truncated: boolean;
      };
      expect(hugeBody).toEqual({
        kind: 'zip_entries',
        entries: [{ name: 'bomb.bin', sizeBytes: 0xfffffff0, compressedBytes: 16 }],
        truncated: false,
      });

      for (const invalid of ['broken.zip', 'no-eocd.zip']) {
        const preview = await inject(
          ctx,
          'GET',
          `/api/v1/projects/${project.id}/artifacts/${idByName.get(invalid)}/preview`,
        );
        expectErrorBody(preview, 422, 'ARTIFACT_PREVIEW_UNSUPPORTED');
      }
    } finally {
      cleanupTestDir(root);
    }
  });

  it('streams a substantial download over a real socket with exact hash and multiple chunks', async () => {
    const ctx = await buildCtx();
    const root = makeTempDir('workdeck-art-large-stream-');
    try {
      const project = await createProject(ctx, root);
      const terminal = await createTerminal(ctx, project.id, 'Streamer');
      const token = issueToken(ctx, project.id, terminal.id);
      const bytes = randomBytes(8 * 1024 * 1024);
      const expectedHash = createHash('sha256').update(bytes).digest('hex');
      fs.writeFileSync(path.join(root, 'large.bin'), bytes);
      const registration = await register(ctx, token, {
        paths: ['large.bin'],
        cwd: root,
        registrationId: 'large-stream',
      });
      expect(registration.statusCode, registration.body).toBe(200);
      const item = (registration.json() as { items: Artifact[] }).items[0]!;
      const address = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
      const response = await fetch(
        `${address}/api/v1/projects/${project.id}/artifacts/${item.id}/download`,
        { headers: authHeaders(ctx.session) },
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('content-length')).toBe(String(bytes.length));
      const reader = response.body!.getReader();
      const hash = createHash('sha256');
      let total = 0;
      let chunkCount = 0;
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (chunk.value !== undefined) {
          chunkCount += 1;
          total += chunk.value.length;
          hash.update(chunk.value);
        }
      }
      expect(total).toBe(bytes.length);
      expect(chunkCount).toBeGreaterThan(1);
      expect(hash.digest('hex')).toBe(expectedHash);
    } finally {
      cleanupTestDir(root);
    }
  }, 30_000);

  it('handles client-aborted download and ZIP transfers without unhandled rejection or server crash', async () => {
    const ctx = await buildCtx();
    const root = makeTempDir('workdeck-art-abort-');
    try {
      const project = await createProject(ctx, root);
      const terminal = await createTerminal(ctx, project.id, 'Streamer');
      const token = issueToken(ctx, project.id, terminal.id);
      const bytes = randomBytes(16 * 1024 * 1024);
      fs.writeFileSync(path.join(root, 'large.bin'), bytes);
      fs.writeFileSync(path.join(root, 'small.txt'), 'after aborts');
      const registration = await register(ctx, token, {
        paths: ['large.bin', 'small.txt'],
        cwd: root,
        registrationId: 'abort-stream',
      });
      expect(registration.statusCode, registration.body).toBe(200);
      const items = (registration.json() as { items: Artifact[] }).items;
      const byName = new Map(items.map((item) => [item.name, item.id]));
      const address = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        const downloadController = new AbortController();
        const downloadResponse = await fetch(
          `${address}/api/v1/projects/${project.id}/artifacts/${byName.get('large.bin')}/download`,
          { headers: authHeaders(ctx.session), signal: downloadController.signal },
        );
        expect(downloadResponse.status).toBe(200);
        const downloadReader = downloadResponse.body!.getReader();
        const firstDownloadChunk = await downloadReader.read();
        expect(firstDownloadChunk.done).toBe(false);
        expect(firstDownloadChunk.value?.length).toBeGreaterThan(0);
        downloadController.abort();
        await downloadReader.cancel().catch(() => undefined);

        const zipController = new AbortController();
        const zipResponse = await fetch(
          `${address}/api/v1/projects/${project.id}/artifacts/download-zip`,
          {
            method: 'POST',
            headers: {
              ...authHeaders(ctx.session),
              'content-type': 'application/json',
            },
            body: JSON.stringify({ artifactIds: [byName.get('large.bin')] }),
            signal: zipController.signal,
          },
        );
        expect(zipResponse.status).toBe(200);
        const zipReader = zipResponse.body!.getReader();
        const firstZipChunk = await zipReader.read();
        expect(firstZipChunk.done).toBe(false);
        expect(firstZipChunk.value?.length).toBeGreaterThan(0);
        zipController.abort();
        await zipReader.cancel().catch(() => undefined);

        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(unhandled).toEqual([]);

        const list = await inject(ctx, 'GET', `/api/v1/projects/${project.id}/artifacts`);
        expect(list.statusCode, list.body).toBe(200);
        const smallZip = await inject(
          ctx,
          'POST',
          `/api/v1/projects/${project.id}/artifacts/download-zip`,
          { artifactIds: [byName.get('small.txt')] },
        );
        expect(smallZip.statusCode, smallZip.body).toBe(200);
        expect((await zipEntriesFromBytes(smallZip.rawPayload)).map((entry) => entry.name)).toEqual([
          'Streamer/small.txt',
        ]);
        const smallDownload = await fetch(
          `${address}/api/v1/projects/${project.id}/artifacts/${byName.get('small.txt')}/download`,
          { headers: authHeaders(ctx.session) },
        );
        expect(smallDownload.status).toBe(200);
        expect(await smallDownload.text()).toBe('after aborts');
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    } finally {
      cleanupTestDir(root);
    }
  }, 30_000);

  it('streams collision-safe ZIPs with valid CRC, validates every item before responding, and enforces limits', async () => {
    const ctx = await buildCtx({ artifactLimits: { zipMaxTotalBytes: 200_000 } });
    const root = makeTempDir('workdeck-art-zip-');
    try {
      const project = await createProject(ctx, root);
      const terminalA = await createTerminal(ctx, project.id, 'Terminal A');
      const terminalB = await createTerminal(ctx, project.id, 'Terminal B');
      const tokenA = issueToken(ctx, project.id, terminalA.id);
      const tokenB = issueToken(ctx, project.id, terminalB.id);
      fs.mkdirSync(path.join(root, 'dir1'));
      fs.mkdirSync(path.join(root, 'dir2'));
      const same1 = path.join(root, 'dir1', 'same.txt');
      const same2 = path.join(root, 'dir2', 'same.txt');
      const second = path.join(root, 'dir2', 'report.md');
      fs.writeFileSync(same1, 'first same content');
      fs.writeFileSync(same2, 'second same content');
      fs.writeFileSync(second, '# Second\n');
      const regA = await register(ctx, tokenA, {
        paths: ['dir1/same.txt', 'dir2/same.txt'],
        cwd: root,
        registrationId: 'zip-a',
      });
      expect(regA.statusCode, regA.body).toBe(200);
      const itemsA = (regA.json() as { items: Artifact[] }).items;
      const regB = await register(ctx, tokenB, {
        paths: ['dir2/report.md'],
        cwd: root,
        registrationId: 'zip-b',
      });
      expect(regB.statusCode, regB.body).toBe(200);
      const itemB = (regB.json() as { items: Artifact[] }).items[0]!;

      // Empty and oversized batches are rejected by the shared schema.
      const empty = await inject(ctx, 'POST', `/api/v1/projects/${project.id}/artifacts/download-zip`, {
        artifactIds: [],
      });
      expectErrorBody(empty, 400, 'VALIDATION_ERROR');
      const tooMany = await inject(ctx, 'POST', `/api/v1/projects/${project.id}/artifacts/download-zip`, {
        artifactIds: Array.from({ length: 101 }, (_, index) => `a-${index}`),
      });
      expectErrorBody(tooMany, 400, 'VALIDATION_ERROR');
      const anonZip = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/projects/${project.id}/artifacts/download-zip`,
        payload: { artifactIds: itemsA.map((item) => item.id) },
      });
      expectErrorBody(anonZip, 401, 'AUTH_REQUIRED');

      const zipResponse = await inject(ctx, 'POST', `/api/v1/projects/${project.id}/artifacts/download-zip`, {
        artifactIds: itemsA.map((item) => item.id),
      });
      expect(zipResponse.statusCode, zipResponse.body).toBe(200);
      expect(zipResponse.headers['content-type']).toBe('application/zip');
      expect(String(zipResponse.headers['content-disposition'])).toContain('attachment;');
      expect(zipResponse.headers['x-content-type-options']).toBe('nosniff');
      const zipBytes = zipResponse.rawPayload;
      const entries = await zipEntriesFromBytes(zipBytes);
      const names = entries.map((entry) => entry.name);
      expect(names).toEqual(['Terminal A/same.txt', 'Terminal A/same (2).txt']);
      expect(names.every((name) => !name.startsWith('/') && !name.split('/').includes('..'))).toBe(true);
      const zipFile = path.join(root, 'downloaded.zip');
      fs.writeFileSync(zipFile, zipBytes);
      const test = await execFileAsync('unzip', ['-t', zipFile]);
      expect(test.stdout).toContain('No errors detected');
      const extracted = path.join(root, 'extracted');
      fs.mkdirSync(extracted);
      await execFileAsync('unzip', ['-q', zipFile, '-d', extracted]);
      expect(fs.readFileSync(path.join(extracted, 'Terminal A', 'same.txt'), 'utf8')).toBe('first same content');
      expect(fs.readFileSync(path.join(extracted, 'Terminal A', 'same (2).txt'), 'utf8')).toBe('second same content');

      // Cross-project IDs are indistinguishable from missing ones.
      const otherProject = await createProject(ctx, root, 'Other Zip');
      const crossZip = await inject(ctx, 'POST', `/api/v1/projects/${otherProject.id}/artifacts/download-zip`, {
        artifactIds: [itemB.id],
      });
      expectErrorBody(crossZip, 404, 'ARTIFACT_NOT_FOUND');

      // Unavailable item is rejected before the ZIP response starts (JSON error).
      fs.rmSync(second);
      const unavailable = await inject(ctx, 'POST', `/api/v1/projects/${project.id}/artifacts/download-zip`, {
        artifactIds: [itemsA[0]!.id, itemB.id],
      });
      expectErrorBody(unavailable, 503, 'ARTIFACT_UNAVAILABLE');
      expect(unavailable.headers['content-type']).toContain('application/json');

      // Restore then exercise the total size bound before starting the archive.
      fs.writeFileSync(second, '# Second\n');
      const large = path.join(root, 'large.bin');
      fs.writeFileSync(large, Buffer.alloc(250_000, 7));
      const regLarge = await register(ctx, tokenB, {
        paths: ['large.bin'],
        cwd: root,
        registrationId: 'zip-large',
      });
      expect(regLarge.statusCode, regLarge.body).toBe(200);
      const largeItem = (regLarge.json() as { items: Artifact[] }).items[0]!;
      const tooLarge = await inject(ctx, 'POST', `/api/v1/projects/${project.id}/artifacts/download-zip`, {
        artifactIds: [largeItem.id],
      });
      expectErrorBody(tooLarge, 413, 'ARTIFACT_TOO_LARGE');
    } finally {
      cleanupTestDir(root);
    }
  });

  it('publishes artifact SSE events and a deduplicated activity event distinct from runtime activity', async () => {
    const ctx = await buildCtx();
    const root = makeTempDir('workdeck-art-sse-');
    try {
      const project = await createProject(ctx, root);
      const terminal = await createTerminal(ctx, project.id, 'SSE');
      const token = issueToken(ctx, project.id, terminal.id);
      fs.writeFileSync(path.join(root, 'one.txt'), 'one');
      fs.writeFileSync(path.join(root, 'two.txt'), 'two');
      const reg = await register(ctx, token, {
        paths: ['one.txt', 'two.txt'],
        cwd: root,
        registrationId: 'sse-reg',
      });
      expect(reg.statusCode, reg.body).toBe(200);
      const items = (reg.json() as { items: Artifact[] }).items;
      expect(items).toHaveLength(2);

      const address = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
      const controller = new AbortController();
      const response = await fetch(`${address}/api/v1/events`, {
        headers: { cookie: ctx.session.jar.header(), 'last-event-id': '0' },
        signal: controller.signal,
      });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let text = '';
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const chunk = await Promise.race([
          reader.read(),
          new Promise<{ done: true; value: undefined }>((resolve) =>
            setTimeout(() => resolve({ done: true, value: undefined }), 250),
          ),
        ]);
        if (chunk.value !== undefined) text += decoder.decode(chunk.value, { stream: true });
        if (
          text.includes('event: artifact.created') &&
          text.includes('event: artifact.counts') &&
          text.includes('event: activity.created') &&
          text.includes('"kind":"artifacts_available"')
        ) {
          break;
        }
        if (chunk.done) break;
      }
      controller.abort();
      await reader.cancel().catch(() => undefined);
      expect(text).toContain('event: artifact.created');
      expect(text).toContain('event: artifact.counts');
      expect(text).toContain('event: activity.created');
      expect(text).toContain('"kind":"artifacts_available"');
      expect(text).toContain('"terminalId":"' + terminal.id + '"');
      expect(text).toContain('"projectId":"' + project.id + '"');
      // No shell bytes or absolute host paths in SSE payloads.
      expect(text).not.toContain(root);

      // Fresh availability event on change.
      fs.rmSync(path.join(root, 'one.txt'));
      const probe = await inject(ctx, 'GET', `/api/v1/projects/${project.id}/artifacts/${items[0]!.id}`);
      expect((probe.json() as Artifact).availability).toBe('missing');
      const controller2 = new AbortController();
      const response2 = await fetch(`${address}/api/v1/events`, {
        headers: { cookie: ctx.session.jar.header(), 'last-event-id': '0' },
        signal: controller2.signal,
      });
      const reader2 = response2.body!.getReader();
      let text2 = '';
      const deadline2 = Date.now() + 5_000;
      while (Date.now() < deadline2) {
        const chunk = await Promise.race([
          reader2.read(),
          new Promise<{ done: true; value: undefined }>((resolve) =>
            setTimeout(() => resolve({ done: true, value: undefined }), 250),
          ),
        ]);
        if (chunk.value !== undefined) text2 += decoder.decode(chunk.value, { stream: true });
        if (text2.includes('event: artifact.availability')) break;
        if (chunk.done) break;
      }
      controller2.abort();
      await reader2.cancel().catch(() => undefined);
      expect(text2).toContain('event: artifact.availability');
      expect(text2).toContain(`"artifactIds":["${items[0]!.id}"]`);
    } finally {
      cleanupTestDir(root);
    }
  });
});

describe('terminal and project artifact lifecycle', () => {
  it('updates terminalNameSnapshot on rename and preserves project-level artifacts with removed association on delete without deleting files', async () => {
    const ctx = await buildCtx();
    const root = makeTempDir('workdeck-art-term-');
    try {
      const project = await createProject(ctx, root);
      const terminal = await createTerminal(ctx, project.id, 'Original');
      const token = issueToken(ctx, project.id, terminal.id);
      const filePath = path.join(root, 'keep.md');
      fs.writeFileSync(filePath, '# keep');
      const rootDir = path.join(root, 'terminal-root');
      fs.mkdirSync(rootDir);
      const rootCreated = await inject(ctx, 'POST', `/api/v1/projects/${project.id}/artifact-roots`, {
        terminalId: terminal.id,
        path: rootDir,
        discoveryEnabled: true,
      });
      expect(rootCreated.statusCode, rootCreated.body).toBe(201);
      const registered = await register(ctx, token, {
        paths: ['keep.md'],
        cwd: root,
        registrationId: 'lifecycle',
      });
      expect(registered.statusCode, registered.body).toBe(200);
      const artifact = (registered.json() as { items: Artifact[] }).items[0]!;

      const renamed = await inject(ctx, 'PATCH', `/api/v1/projects/${project.id}/terminals/${terminal.id}`, {
        name: 'Renamed',
      });
      expect(renamed.statusCode, renamed.body).toBe(200);
      const afterRename = await inject(ctx, 'GET', `/api/v1/projects/${project.id}/artifacts/${artifact.id}`);
      expect((afterRename.json() as Artifact).terminalName).toBe('Renamed');
      expect((afterRename.json() as Artifact).path).toBe(fs.realpathSync(filePath));

      const deleted = await inject(
        ctx,
        'DELETE',
        `/api/v1/projects/${project.id}/terminals/${terminal.id}?confirmedStop=true`,
      );
      expect(deleted.statusCode, deleted.body).toBe(202);
      const afterDelete = await inject(ctx, 'GET', `/api/v1/projects/${project.id}/artifacts/${artifact.id}`);
      expect(afterDelete.statusCode, afterDelete.body).toBe(200);
      const preserved = afterDelete.json() as Artifact;
      expect(preserved.terminalId).toBeNull();
      expect(preserved.terminalName).toBe('Renamed');
      expect(preserved.path).toBe(fs.realpathSync(filePath));
      expect(preserved.availability).toBe('available');
      expect(fs.readFileSync(filePath, 'utf8')).toBe('# keep');
      const roots = (await inject(ctx, 'GET', `/api/v1/projects/${project.id}/artifact-roots`)).json() as ArtifactRoot[];
      expect(roots.find((entry) => entry.id === (rootCreated.json() as ArtifactRoot).id)?.terminalId).toBeNull();

      // The deleted terminal's scoped token is stale/invalid.
      const stale = await register(ctx, token, {
        paths: ['keep.md'],
        cwd: root,
        registrationId: 'stale-registration',
      });
      expectErrorBody(stale, 401, 'AUTH_REQUIRED');

      // Project removal deletes metadata only, never the host file.
      const projectDeleted = await inject(
        ctx,
        'DELETE',
        `/api/v1/projects/${project.id}?confirmedStop=true`,
      );
      expect(projectDeleted.statusCode, projectDeleted.body).toBe(202);
      expect(fs.readFileSync(filePath, 'utf8')).toBe('# keep');
      const listAfter = await inject(ctx, 'GET', `/api/v1/projects/${project.id}/artifacts`);
      expectErrorBody(listAfter, 404, 'PROJECT_NOT_FOUND');
    } finally {
      cleanupTestDir(root);
    }
  });
});

function bodyItemId(response: LightMyRequestResponse, index = 0): string {
  const body = response.json() as { items: Artifact[] };
  const item = body.items[index];
  if (item === undefined) throw new Error('expected registered item');
  return item.id;
}
