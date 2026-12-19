/**
 * G4A artifact REST API: scoped registry, configured discovery roots,
 * bounded inert previews, authenticated local/SSH direct downloads and
 * streamed archive generation (archiver 8.0.0), plus scoped CLI registration
 * and artifact activity/SSE publication.
 */
import { Readable } from 'node:stream';
import type { FastifyPluginAsync } from 'fastify';
import fp from 'fastify-plugin';
import {
  ArtifactRefreshBodySchema,
  ArtifactRegisterBodySchema,
  ArtifactRootCreateBodySchema,
  ArtifactRootPatchBodySchema,
  DownloadZipBodySchema,
  IsoDateTime,
  WORKDECK_API_VERSION,
  type ArtifactPreview,
} from '@workdeck/shared';
import { ZipArchive } from 'archiver';
import type { ServerDatabase } from '../db.js';
import { AppError } from '../errors.js';
import { requireAuth } from './auth.js';
import type { HostStatusCache } from '../target/status.js';
import type { TargetFileStream } from '../target/artifacts.js';
import {
  ArtifactRegistryService,
  artifactTransportError,
  isTransportAppError,
  type ArtifactLimits,
  type ArtifactListFilter,
} from '../artifacts/registry.js';
import { contentDispositionAttachment } from '../artifacts/preview.js';
import {
  createArtifactRegistrationService,
  readArtifactRegistrationToken,
} from '../artifacts/auth.js';
import { ArtifactDiscoveryScheduler } from '../artifacts/scheduler.js';

export interface ArtifactsPluginOptions extends ServerDatabase {
  dataDir: string;
  hostStatus?: HostStatusCache;
  limits?: Partial<ArtifactLimits>;
  pollMs?: number;
}

const PREFIX = `/api/${WORKDECK_API_VERSION}`;
const DEFAULT_POLL_MS = 30_000;

function validationField(issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey> }>): string | undefined {
  const first = issues[0];
  if (first === undefined) return undefined;
  return first.path.map(String).join('.') || undefined;
}

function singleQuery(
  value: unknown,
  field: string,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string') return value;
  throw new AppError('VALIDATION_ERROR', `${field} must be a single string.`, { field });
}

function parseListFilter(query: Record<string, unknown>): ArtifactListFilter {
  const limitRaw = singleQuery(query['limit'], 'limit');
  let limit = 100;
  if (limitRaw !== undefined) {
    if (!/^\d+$/.test(limitRaw)) {
      throw new AppError('VALIDATION_ERROR', 'limit must be an integer.', { field: 'limit' });
    }
    limit = Number(limitRaw);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new AppError('VALIDATION_ERROR', 'limit must be between 1 and 200.', { field: 'limit' });
    }
  }
  const terminalRaw = singleQuery(query['terminalId'], 'terminalId');
  const terminalId =
    terminalRaw === undefined || terminalRaw === '' || terminalRaw === 'all' ? null : terminalRaw;
  const typeRaw = singleQuery(query['type'], 'type');
  let type: string | null = null;
  if (typeRaw !== undefined) {
    const normalized = typeRaw.trim().toLowerCase();
    if (normalized !== '' && normalized !== 'all') {
      if (!/^[a-z0-9]+$/.test(normalized)) {
        throw new AppError('VALIDATION_ERROR', 'type must be a lowercase extension value or all.', {
          field: 'type',
        });
      }
      type = normalized;
    }
  }
  const q = (singleQuery(query['q'], 'q') ?? '').trim();
  const cursorRaw = singleQuery(query['cursor'], 'cursor');
  let cursor: ArtifactListFilter['cursor'] = null;
  if (cursorRaw !== undefined && cursorRaw !== '') {
    try {
      const decoded = JSON.parse(Buffer.from(cursorRaw, 'base64url').toString('utf8')) as {
        registeredAt?: unknown;
        id?: unknown;
      };
      if (
        typeof decoded.registeredAt !== 'string' ||
        !IsoDateTime.safeParse(decoded.registeredAt).success ||
        typeof decoded.id !== 'string' ||
        decoded.id === ''
      ) {
        throw new Error('invalid cursor');
      }
      cursor = { registeredAt: decoded.registeredAt, id: decoded.id };
    } catch {
      throw new AppError('VALIDATION_ERROR', 'Invalid cursor.', { field: 'cursor' });
    }
  }
  return { terminalId, type, q, cursor, limit };
}

function parsePollMs(option: number | undefined): number {
  if (option !== undefined) return option;
  const raw = process.env['WORKDECK_ARTIFACT_POLL_MS'];
  if (raw !== undefined && /^\d+$/.test(raw)) return Number(raw);
  return DEFAULT_POLL_MS;
}

class Semaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  constructor(private readonly max: number) {}

  async acquire(): Promise<() => void> {
    if (this.active < this.max) {
      this.active += 1;
      return this.release();
    }
    await new Promise<void>((resolve) => {
      this.queue.push(resolve);
    });
    this.active += 1;
    return this.release();
  }

  private release(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      const next = this.queue.shift();
      if (next !== undefined) next();
    };
  }
}

const plugin: FastifyPluginAsync<ArtifactsPluginOptions> = async (fastify, options) => {
  const registration = createArtifactRegistrationService(options);
  fastify.decorate('artifactRegistration', registration);

  const serviceOptions: {
    database: ServerDatabase;
    publisher: typeof fastify.activityPublisher;
    dataDir: string;
    hostStatus?: HostStatusCache;
    limits?: Partial<ArtifactLimits>;
  } = {
    database: options,
    publisher: fastify.activityPublisher,
    dataDir: options.dataDir,
  };
  if (options.hostStatus !== undefined) serviceOptions.hostStatus = options.hostStatus;
  if (options.limits !== undefined) serviceOptions.limits = options.limits;
  const service = new ArtifactRegistryService(serviceOptions);
  fastify.decorate('artifactRegistry', service);

  const scheduler = new ArtifactDiscoveryScheduler({
    service,
    intervalMs: parsePollMs(options.pollMs),
  });
  scheduler.start();
  fastify.addHook('onClose', async () => {
    await scheduler.dispose();
  });

  // -------------------------------------------------------------------------
  // List, fresh probe and preview/download routes
  // -------------------------------------------------------------------------

  fastify.get(`${PREFIX}/projects/:projectId/artifacts`, { preHandler: requireAuth }, async (request) => {
    const { projectId } = request.params as { projectId: string };
    const query = request.query as Record<string, unknown>;
    return service.listArtifacts(projectId, parseListFilter(query));
  });

  fastify.get(
    `${PREFIX}/projects/:projectId/artifacts/:artifactId`,
    { preHandler: requireAuth },
    async (request) => {
      const { projectId, artifactId } = request.params as { projectId: string; artifactId: string };
      const response = await service.getArtifactFresh(projectId, artifactId);
      return response;
    },
  );

  fastify.get(
    `${PREFIX}/projects/:projectId/artifacts/:artifactId/preview`,
    { preHandler: requireAuth },
    async (request, reply) => {
      const { projectId, artifactId } = request.params as { projectId: string; artifactId: string };
      let payload: Awaited<ReturnType<ArtifactRegistryService['previewArtifact']>>;
      try {
        payload = await service.previewArtifact(projectId, artifactId);
      } catch (error) {
        if (isTransportAppError(error)) throw artifactTransportError(error);
        throw error;
      }
      reply.header('x-content-type-options', 'nosniff');
      reply.header('cache-control', 'private, no-store');
      if (payload.body.kind === 'image') {
        reply.header('content-type', payload.body.mime);
        reply.header('content-length', String(payload.body.bytes.length));
        return reply.send(payload.body.bytes);
      }
      return payload.body satisfies ArtifactPreview;
    },
  );

  fastify.get(
    `${PREFIX}/projects/:projectId/artifacts/:artifactId/download`,
    { preHandler: requireAuth },
    async (request, reply) => {
      const { projectId, artifactId } = request.params as { projectId: string; artifactId: string };
      const access = await service.accessArtifact(projectId, artifactId);
      const opened = await service.openDownloadStream(access);
      const abort = (): void => {
        opened.abort();
      };
      request.raw.once('aborted', abort);
      reply.raw.once('close', abort);
      reply.raw.once('finish', () => {
        // Normal completion: nothing left to abort; releasing listeners is
        // harmless and the stream is already closed.
      });
      opened.stream.once('error', () => {
        opened.abort();
        if (!reply.raw.destroyed) reply.raw.destroy();
      });
      reply.headers(service.downloadHeaders(access.row, access.probe.sizeBytes));
      return reply.send(opened.stream);
    },
  );

  // -------------------------------------------------------------------------
  // Bulk ZIP: validate everything before headers, then stream from archiver
  // -------------------------------------------------------------------------

  fastify.post(
    `${PREFIX}/projects/:projectId/artifacts/download-zip`,
    { preHandler: requireAuth },
    async (request, reply) => {
      const { projectId } = request.params as { projectId: string };
      const parsed = DownloadZipBodySchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError('VALIDATION_ERROR', 'Invalid artifact ZIP request body.', {
          field: validationField(parsed.error.issues),
          details: parsed.error.flatten().fieldErrors,
        });
      }
      let selection: Awaited<ReturnType<ArtifactRegistryService['validateZipSelection']>>;
      try {
        selection = await service.validateZipSelection(projectId, parsed.data.artifactIds);
      } catch (error) {
        if (isTransportAppError(error)) throw artifactTransportError(error);
        throw error;
      }

      // Validation is complete: start the streamed response now.
      reply.hijack();
      reply.raw.writeHead(200, {
        'content-type': 'application/zip',
        'content-disposition': contentDispositionAttachment('artifacts.zip'),
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, no-store',
      });

      const archive = new ZipArchive({ zlib: { level: 6 } });
      const activeStreams = new Set<TargetFileStream>();
      const semaphore = new Semaphore(Math.max(1, service.limits.zipMaxConcurrency));
      let failed = false;
      let transferAborted = false;
      let timer: NodeJS.Timeout | undefined;

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        for (const handle of activeStreams) handle.abort();
        activeStreams.clear();
      };
      const fail = (error: Error): void => {
        if (failed) return;
        failed = true;
        transferAborted = true;
        cleanup();
        try {
          archive.abort();
        } catch {
          // already destroyed
        }
        if (!reply.raw.destroyed) reply.raw.destroy(error);
      };

      archive.on('warning', (warning) => fail(warning));
      archive.on('error', (error) => fail(error));
      archive.pipe(reply.raw);

      timer = setTimeout(() => {
        fail(new Error('Archive transfer timed out.'));
      }, service.limits.zipTimeoutMs);
      timer.unref();

      reply.raw.once('close', () => {
        if (!reply.raw.writableEnded) {
          failed = true;
          transferAborted = true;
          cleanup();
          try {
            archive.abort();
          } catch {
            // already destroyed
          }
        } else {
          cleanup();
        }
      });

      for (let index = 0; index < selection.rows.length; index += 1) {
        const row = selection.rows[index]!;
        const entryName = selection.entryNames[index]!;
        const lazyStream = Readable.from(
          (async function* (): AsyncGenerator<Buffer> {
            const release = await semaphore.acquire();
            let handle: TargetFileStream | null = null;
            try {
              if (transferAborted) throw new Error('Archive transfer was aborted.');
              handle = await service.openZipEntryStream(selection.host, row.canonicalPath);
              if (transferAborted) throw new Error('Archive transfer was aborted.');
              activeStreams.add(handle);
              for await (const chunk of handle.stream) {
                if (transferAborted) throw new Error('Archive transfer was aborted.');
                yield chunk as Buffer;
              }
              const result = await handle.completion;
              if (result !== null && (result.code !== 0 || result.timedOut || result.aborted)) {
                throw new Error('Artifact source transfer failed.');
              }
            } catch (error) {
              handle?.abort();
              throw error instanceof Error ? error : new Error('Artifact source transfer failed.');
            } finally {
              if (handle !== null) {
                activeStreams.delete(handle);
                handle.abort();
              }
              release();
            }
          })(),
          { objectMode: false },
        );
        lazyStream.on('error', (error) => fail(error));
        archive.append(lazyStream, {
          name: entryName,
          date: new Date(row.modifiedAt ?? row.registeredAt),
          mode: 0o644,
        });
      }

      void archive
        .finalize()
        .then(() => {
          if (!failed) cleanup();
        })
        .catch((error: unknown) => {
          fail(error instanceof Error ? error : new Error('Archive generation failed.'));
        });
    },
  );

  // -------------------------------------------------------------------------
  // Artifact roots (metadata-only CRUD; never deletes host files)
  // -------------------------------------------------------------------------

  fastify.get(`${PREFIX}/projects/:projectId/artifact-roots`, { preHandler: requireAuth }, async (request) => {
    const { projectId } = request.params as { projectId: string };
    return service.listRoots(projectId);
  });

  fastify.post(`${PREFIX}/projects/:projectId/artifact-roots`, { preHandler: requireAuth }, async (request, reply) => {
    const { projectId } = request.params as { projectId: string };
    const parsed = ArtifactRootCreateBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('VALIDATION_ERROR', 'Invalid artifact root request body.', {
        field: validationField(parsed.error.issues),
        details: parsed.error.flatten().fieldErrors,
      });
    }
    const root = await service.createRoot(projectId, parsed.data);
    reply.code(201);
    return root;
  });

  fastify.patch(
    `${PREFIX}/projects/:projectId/artifact-roots/:rootId`,
    { preHandler: requireAuth },
    async (request) => {
      const { projectId, rootId } = request.params as { projectId: string; rootId: string };
      const parsed = ArtifactRootPatchBodySchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError('VALIDATION_ERROR', 'Invalid artifact root patch body.', {
          field: validationField(parsed.error.issues),
          details: parsed.error.flatten().fieldErrors,
        });
      }
      return service.patchRoot(projectId, rootId, parsed.data);
    },
  );

  fastify.delete(
    `${PREFIX}/projects/:projectId/artifact-roots/:rootId`,
    { preHandler: requireAuth },
    async (request, reply) => {
      const { projectId, rootId } = request.params as { projectId: string; rootId: string };
      service.deleteRoot(projectId, rootId);
      reply.code(204).send();
    },
  );

  // -------------------------------------------------------------------------
  // Refresh / bounded discovery operation
  // -------------------------------------------------------------------------

  fastify.post(
    `${PREFIX}/projects/:projectId/artifacts/refresh`,
    { preHandler: requireAuth },
    async (request, reply) => {
      const { projectId } = request.params as { projectId: string };
      const parsed = ArtifactRefreshBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        throw new AppError('VALIDATION_ERROR', 'Invalid artifact refresh request body.', {
          field: validationField(parsed.error.issues),
          details: parsed.error.flatten().fieldErrors,
        });
      }
      try {
        const operation = await service.refreshOperation(projectId, parsed.data.rootIds);
        reply.code(202);
        return operation;
      } catch (error) {
        if (isTransportAppError(error)) throw artifactTransportError(error);
        throw error;
      }
    },
  );

  // -------------------------------------------------------------------------
  // Scoped CLI registration (token auth; no browser session/CSRF reliance)
  // -------------------------------------------------------------------------

  fastify.post(`${PREFIX}/terminal-artifacts/register`, async (request) => {
    const token = readArtifactRegistrationToken(request.headers as Record<string, string | string[] | undefined>);
    const context = token === null ? null : registration.validateToken(token);
    if (context === null) {
      throw new AppError('AUTH_REQUIRED', 'A valid terminal registration authorization is required.');
    }
    const parsed = ArtifactRegisterBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('VALIDATION_ERROR', 'Invalid artifact registration request body.', {
        field: validationField(parsed.error.issues),
        details: parsed.error.flatten().fieldErrors,
      });
    }
    const response = await service.registerArtifacts(context, parsed.data);
    return response;
  });
};

declare module 'fastify' {
  interface FastifyInstance {
    artifactRegistry: ArtifactRegistryService;
  }
}

export const artifactsPlugin: FastifyPluginAsync<ArtifactsPluginOptions> = fp(plugin, {
  name: 'workdeck-artifacts',
});
