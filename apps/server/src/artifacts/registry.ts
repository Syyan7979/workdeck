/**
 * Artifact registry service: SQLite metadata, root CRUD, discovery, scoped
 * CLI registration, previews and authenticated streaming helpers.
 *
 * Truth rules: artifact bytes never enter SQLite or memory-buffered arrays;
 * metadata is produced from real target probes/scans; availability states
 * (available/changed/missing/denied/unreachable) are updated from live
 * observations and never fabricated. Root deletion and terminal deletion are
 * metadata-only — host files are never removed.
 *
 * Retention policy: artifact rows are never pruned. Their availability
 * metadata is the truthful record of what was observed on the host; deleting
 * rows would fabricate history. The only artifact-owned metadata that is
 * safe to bound is the CLI registration idempotency records in app_config
 * (pruned after a configurable retention window; a late replay of a pruned
 * registrationId simply revalidates and re-registers the same canonical
 * paths). Stream targets (download, ZIP entries) and registration hashes
 * are revalidated against a fresh probe right before/after the byte
 * operation so a symlink swap in the probe→open window is rejected instead
 * of streamed or recorded.
 */
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import {
  appConfig as appConfigTable,
  artifactRoots as artifactRootsTable,
  artifacts as artifactsTable,
  hosts as hostsTable,
  operations as operationsTable,
  projects as projectsTable,
  terminals as terminalsTable,
  type Artifact as ArtifactRow,
  type ArtifactRoot as ArtifactRootRow,
  type Host as HostRow,
  type Project as ProjectRow,
  type Terminal as TerminalRow,
} from '@workdeck/database';
import {
  ArtifactListSchema,
  ArtifactRegisterResponseSchema,
  type Artifact as ArtifactDTO,
  type ArtifactAvailability,
  type ArtifactList,
  type ArtifactPreview,
  type ArtifactRegisterBody,
  type ArtifactRegisterFailure,
  type ArtifactRegisterResponse,
  type ArtifactRoot as ArtifactRootDTO,
  type ArtifactRootCreateBody,
  type ArtifactRootPatchBody,
  type Operation,
  type SseEvent,
} from '@workdeck/shared';
import type { ServerDatabase } from '../db.js';
import { AppError } from '../errors.js';
import { fingerprintOf } from '../idempotency.js';
import { toOperationDTO } from '../serialize.js';
import type { ActivityPublisherService } from '../plugins/activity.js';
import { expandHomeWith, resolveTargetHome } from '../target/fsops.js';
import { targetHostOf, type TargetHost } from '../target/runner.js';
import type { HostStatusCache } from '../target/status.js';
import {
  hashTargetFile,
  openTargetFileStream,
  probeTargetPath,
  readTargetRange,
  scanTargetDirectory,
  type ScannedTargetFile,
  type TargetFileStream,
  type TargetPathProbe,
} from '../target/artifacts.js';
import {
  PREVIEW_IMAGE_MAX_BYTES,
  PREVIEW_TEXT_MAX_BYTES,
  buildZipEntryNames,
  classifyPreview,
  contentDispositionAttachment,
  detectMimeForName,
  lastExtensionOf,
  rasterMimeForMagic,
  readZipCentralDirectory,
  safeDownloadMime,
  sniffActiveMarkup,
} from './preview.js';
import type { ArtifactRegistrationContext } from './auth.js';

export interface ArtifactLimits {
  previewTextMaxBytes: number;
  previewImageMaxBytes: number;
  scanMaxDepth: number;
  scanMaxFiles: number;
  scanTimeoutMs: number;
  probeTimeoutMs: number;
  previewTimeoutMs: number;
  streamTimeoutMs: number;
  zipMaxItems: number;
  zipMaxTotalBytes: number;
  zipTimeoutMs: number;
  zipMaxConcurrency: number;
  registrationHashTimeoutMs: number;
  /** Days to keep CLI registration idempotency records; 0 disables pruning. */
  registrationRecordRetentionDays: number;
}

export const DEFAULT_ARTIFACT_LIMITS: ArtifactLimits = {
  previewTextMaxBytes: PREVIEW_TEXT_MAX_BYTES,
  previewImageMaxBytes: PREVIEW_IMAGE_MAX_BYTES,
  scanMaxDepth: 6,
  scanMaxFiles: 500,
  scanTimeoutMs: 15_000,
  probeTimeoutMs: 20_000,
  previewTimeoutMs: 20_000,
  streamTimeoutMs: 5 * 60_000,
  zipMaxItems: 100,
  zipMaxTotalBytes: 2 * 1024 * 1024 * 1024,
  zipTimeoutMs: 5 * 60_000,
  zipMaxConcurrency: 3,
  registrationHashTimeoutMs: 60_000,
  registrationRecordRetentionDays: 7,
};

const REGISTRATION_CONFIG_PREFIX = 'artifact.registration.';

const TRANSPORT_CODES = new Set([
  'HOST_UNREACHABLE',
  'SSH_AUTH_FAILED',
  'SSH_HOST_KEY_CHANGED',
  'HOST_KEY_REJECTED',
  'TRANSPORT_UNAVAILABLE',
]);

export function isTransportAppError(error: unknown): error is AppError {
  return error instanceof AppError && TRANSPORT_CODES.has(error.code);
}

/** Map an unreachable-host transport error to the artifact-level unavailable error. */
export function artifactTransportError(error: AppError): AppError {
  if (error.code === 'HOST_UNREACHABLE' || error.code === 'TRANSPORT_UNAVAILABLE') {
    return new AppError('ARTIFACT_UNAVAILABLE', error.message, { status: 503 });
  }
  return error;
}

export function isPathWithin(child: string, parent: string): boolean {
  if (child === parent) return true;
  if (parent === '/') return child.startsWith('/');
  const normalizedParent = parent.endsWith('/') ? parent.slice(0, -1) : parent;
  return child.startsWith(`${normalizedParent}/`);
}

function isSafeCanonicalPath(value: string): boolean {
  if (value === '' || !value.startsWith('/') || value.includes('\u0000')) return false;
  return !value.split('/').includes('..');
}

function isSafePathText(value: string): boolean {
  return value !== '' && !value.includes('\u0000') && !value.includes('\n') && !value.includes('\r');
}

export type ArtifactProbeOutcome =
  | { state: 'available'; row: ArtifactRow; changed: boolean; probe: TargetPathProbe }
  | { state: 'changed'; row: ArtifactRow; changed: boolean; probe: TargetPathProbe }
  | { state: 'missing'; row: ArtifactRow; changed: boolean }
  | { state: 'denied'; row: ArtifactRow; changed: boolean; message: string }
  | { state: 'unreachable'; row: ArtifactRow; changed: boolean; message: string; code: import('@workdeck/shared').ErrorCode };

export interface ArtifactPreviewPayload {
  body: ArtifactPreview | { kind: 'image'; mime: string; bytes: Buffer };
}

export interface ArtifactListFilter {
  terminalId: string | null;
  type: string | null;
  q: string;
  cursor: { registeredAt: string; id: string } | null;
  limit: number;
}

export interface ArtifactAccessResult {
  project: ProjectRow;
  hostRow: HostRow;
  host: TargetHost;
  row: ArtifactRow;
  probe: TargetPathProbe;
}

export interface ZipArtifactSource {
  row: ArtifactRow;
  name: string;
}

export interface ArtifactServiceOptions {
  database: ServerDatabase;
  publisher: ActivityPublisherService;
  dataDir: string;
  hostStatus?: HostStatusCache;
  limits?: Partial<ArtifactLimits>;
}

interface StoredRegistrationRecord {
  fingerprint: string;
  response: ArtifactRegisterResponse;
}

interface ScanCandidate {
  entry: ScannedTargetFile;
  root: ArtifactRootRow;
  terminalId: string | null;
  terminalNameSnapshot: string | null;
}

export class ArtifactRegistryService {
  readonly database: ServerDatabase;
  readonly publisher: ActivityPublisherService;
  readonly dataDir: string;
  readonly limits: ArtifactLimits;
  private readonly hostStatus: HostStatusCache | undefined;

  constructor(options: ArtifactServiceOptions) {
    this.database = options.database;
    this.publisher = options.publisher;
    this.dataDir = options.dataDir;
    this.limits = { ...DEFAULT_ARTIFACT_LIMITS, ...(options.limits ?? {}) };
    const rawRetention = process.env['WORKDECK_ARTIFACT_REGISTRATION_RETENTION_DAYS'];
    if (rawRetention !== undefined && /^\d+$/.test(rawRetention)) {
      this.limits.registrationRecordRetentionDays = Number(rawRetention);
    }
    this.hostStatus = options.hostStatus;
  }

  // -------------------------------------------------------------------------
  // Lookups and DTOs
  // -------------------------------------------------------------------------

  loadProject(projectId: string): ProjectRow {
    const row = this.database.db
      .select()
      .from(projectsTable)
      .where(eq(projectsTable.id, projectId))
      .get();
    if (row === undefined) throw new AppError('PROJECT_NOT_FOUND', 'Project not found.');
    return row;
  }

  loadHostRow(project: ProjectRow): HostRow {
    const row = this.database.db
      .select()
      .from(hostsTable)
      .where(eq(hostsTable.id, project.hostId))
      .get();
    if (row === undefined) {
      throw new AppError('INTERNAL_ERROR', 'The host row of this project is missing.');
    }
    return row;
  }

  private terminalNameMap(projectId: string): Map<string, string> {
    const rows = this.database.db
      .select({ id: terminalsTable.id, name: terminalsTable.name })
      .from(terminalsTable)
      .where(eq(terminalsTable.projectId, projectId))
      .all();
    return new Map(rows.map((row) => [row.id, row.name]));
  }

  private liveTerminalName(projectId: string, terminalId: string | null): string | null {
    if (terminalId === null) return null;
    const row = this.database.db
      .select({ name: terminalsTable.name })
      .from(terminalsTable)
      .where(and(eq(terminalsTable.id, terminalId), eq(terminalsTable.projectId, projectId)))
      .get();
    return row?.name ?? null;
  }

  toArtifactDto(row: ArtifactRow, terminalNames?: Map<string, string>): ArtifactDTO {
    let terminalId = row.terminalId;
    let terminalName: string | null;
    if (terminalId !== null) {
      const live =
        terminalNames !== undefined
          ? terminalNames.get(terminalId)
          : this.liveTerminalName(row.projectId, terminalId);
      if (live !== undefined) {
        terminalName = live;
      } else {
        // No dangling association: a deleted terminal's artifacts are
        // project-level with their retained name snapshot.
        terminalId = null;
        terminalName = row.terminalNameSnapshot;
      }
    } else {
      terminalName = row.terminalNameSnapshot;
    }
    const dto: ArtifactDTO = {
      id: row.id,
      projectId: row.projectId,
      terminalId,
      terminalName,
      name: row.displayName,
      path: row.canonicalPath,
      sizeBytes: row.sizeBytes,
      mime: row.mime ?? detectMimeForName(row.displayName),
      source: row.source as ArtifactDTO['source'],
      registeredAt: row.registeredAt,
      availability: row.availability as ArtifactAvailability,
    };
    if (row.modifiedAt !== null) dto.modifiedAt = row.modifiedAt;
    if (row.sha256 !== null) dto.sha256 = row.sha256;
    return dto;
  }

  toRootDto(row: ArtifactRootRow): ArtifactRootDTO {
    return {
      id: row.id,
      projectId: row.projectId,
      terminalId: row.terminalId,
      path: row.canonicalPath,
      discoveryEnabled: row.discoveryEnabled === 1,
    };
  }

  // -------------------------------------------------------------------------
  // Events and activity
  // -------------------------------------------------------------------------

  publishEvent(
    type: 'artifact.created' | 'artifact.updated' | 'artifact.availability' | 'artifact.counts',
    projectId: string,
    payload: { artifactIds?: string[]; count?: number; terminalId?: string | null },
  ): void {
    this.publisher.publishEvent(type as SseEvent['type'], projectId, payload);
  }

  artifactCount(projectId: string): number {
    const row = this.database.sqlite
      .prepare('SELECT COUNT(*) AS count FROM artifacts WHERE project_id = ?')
      .get(projectId) as { count: number };
    return row.count;
  }

  publishCounts(projectId: string, terminalId: string | null = null): void {
    this.publishEvent('artifact.counts', projectId, {
      count: this.artifactCount(projectId),
      terminalId,
    });
  }

  publishArtifactsAvailable(
    projectId: string,
    rows: ReadonlyArray<ArtifactRow>,
    options: { terminalId: string | null; dedupeKey: string },
  ): void {
    if (rows.length === 0) return;
    const names = rows.slice(0, 10).map((row) => row.displayName);
    const extra = rows.length > names.length ? `, +${rows.length - names.length} more` : '';
    const observedAt = new Date().toISOString();
    const detail = `${rows.length} artifact${rows.length === 1 ? '' : 's'} available: ${names.join(', ')}${extra} (${observedAt})`;
    this.publisher.publishActivity({
      projectId,
      terminalId: options.terminalId,
      kind: 'artifacts_available',
      title: 'Artifacts available',
      detail,
      observedAt,
      source: 'artifact',
      dedupeKey: options.dedupeKey,
    });
  }

  publishAvailabilityOutcomes(projectId: string, outcomes: ReadonlyArray<ArtifactProbeOutcome>): void {
    const changed = outcomes.filter((outcome) => outcome.changed).map((outcome) => outcome.row);
    if (changed.length === 0) return;
    const terminalId = commonTerminalId(changed);
    this.publishEvent('artifact.availability', projectId, {
      artifactIds: changed.map((row) => row.id),
      count: changed.length,
      terminalId,
    });
  }

  private emitBatchEvents(
    projectId: string,
    created: ArtifactRow[],
    updated: ArtifactRow[],
    availabilityChanged: ArtifactRow[],
  ): void {
    if (created.length > 0) {
      this.publishEvent('artifact.created', projectId, {
        artifactIds: created.map((row) => row.id),
        count: created.length,
        terminalId: commonTerminalId(created),
      });
    }
    if (updated.length > 0) {
      this.publishEvent('artifact.updated', projectId, {
        artifactIds: updated.map((row) => row.id),
        count: updated.length,
        terminalId: commonTerminalId(updated),
      });
    }
    if (availabilityChanged.length > 0) {
      this.publishEvent('artifact.availability', projectId, {
        artifactIds: availabilityChanged.map((row) => row.id),
        count: availabilityChanged.length,
        terminalId: commonTerminalId(availabilityChanged),
      });
    }
    if (created.length > 0 || updated.length > 0 || availabilityChanged.length > 0) {
      this.publishCounts(projectId, null);
    }
  }

  // -------------------------------------------------------------------------
  // Listing / fresh probe
  // -------------------------------------------------------------------------

  listArtifacts(projectId: string, filter: ArtifactListFilter): ArtifactList {
    this.loadProject(projectId);
    if (filter.terminalId !== null) {
      const terminal = this.database.db
        .select({ id: terminalsTable.id })
        .from(terminalsTable)
        .where(and(eq(terminalsTable.id, filter.terminalId), eq(terminalsTable.projectId, projectId)))
        .get();
      if (terminal === undefined) throw new AppError('TERMINAL_NOT_FOUND', 'Terminal not found.');
    }
    const terminalRows = this.database.db
      .select({ id: terminalsTable.id })
      .from(terminalsTable)
      .where(eq(terminalsTable.projectId, projectId))
      .all();
    const terminalNames = this.terminalNameMap(projectId);
    const countsByTerminal: Record<string, number> = {};
    for (const terminal of terminalRows) countsByTerminal[terminal.id] = 0;
    let projectOnlyCount = 0;

    const rows = this.database.db
      .select()
      .from(artifactsTable)
      .where(eq(artifactsTable.projectId, projectId))
      .orderBy(desc(artifactsTable.registeredAt), desc(artifactsTable.id))
      .all();

    const q = filter.q.trim().toLowerCase();
    const matchesBase = (row: ArtifactRow): boolean => {
      if (filter.type !== null && lastExtensionOf(row.displayName) !== filter.type) return false;
      if (q === '') return true;
      const terminalName = terminalNames.get(row.terminalId ?? '') ?? row.terminalNameSnapshot ?? '';
      return (
        row.displayName.toLowerCase().includes(q) ||
        row.canonicalPath.toLowerCase().includes(q) ||
        terminalName.toLowerCase().includes(q)
      );
    };

    const baseFiltered = rows.filter(matchesBase);
    for (const row of baseFiltered) {
      if (row.terminalId !== null && terminalNames.has(row.terminalId)) {
        countsByTerminal[row.terminalId] = (countsByTerminal[row.terminalId] ?? 0) + 1;
      } else {
        projectOnlyCount += 1;
      }
    }
    // Counts reflect the current type/q filter for every terminal; the
    // terminal scope filter below only narrows the returned page/totalCount.
    const scoped = filter.terminalId === null
      ? baseFiltered
      : baseFiltered.filter((row) => row.terminalId === filter.terminalId);
    const totalCount = scoped.length;
    let afterCursor = scoped;
    if (filter.cursor !== null) {
      const cursor = filter.cursor;
      afterCursor = scoped.filter(
        (row) =>
          row.registeredAt < cursor.registeredAt ||
          (row.registeredAt === cursor.registeredAt && row.id < cursor.id),
      );
    }
    const page = afterCursor.slice(0, filter.limit);
    const more = afterCursor.length > page.length;
    const last = page.at(-1);
    const nextCursor =
      more && last !== undefined
        ? Buffer.from(JSON.stringify({ registeredAt: last.registeredAt, id: last.id })).toString('base64url')
        : null;
    const response: ArtifactList = {
      items: page.map((row) => this.toArtifactDto(row, terminalNames)),
      nextCursor,
      totalCount,
      countsByTerminal,
      projectOnlyCount,
    };
    return ArtifactListSchema.parse(response);
  }

  findArtifactRow(projectId: string, artifactId: string): ArtifactRow {
    const row = this.database.db
      .select()
      .from(artifactsTable)
      .where(and(eq(artifactsTable.id, artifactId), eq(artifactsTable.projectId, projectId)))
      .get();
    if (row === undefined) throw new AppError('ARTIFACT_NOT_FOUND', 'Artifact not found.');
    return row;
  }

  private updateAvailability(row: ArtifactRow, state: ArtifactAvailability, now: string): ArtifactRow {
    this.database.db
      .update(artifactsTable)
      .set({ availability: state, lastVerifiedAt: now })
      .where(eq(artifactsTable.id, row.id))
      .run();
    return { ...row, availability: state, lastVerifiedAt: now };
  }

  async probeArtifactFresh(row: ArtifactRow, project: ProjectRow): Promise<ArtifactProbeOutcome> {
    const now = new Date().toISOString();
    const previous = row.availability as ArtifactAvailability;
    if (row.hostId !== project.hostId || !isSafeCanonicalPath(row.canonicalPath)) {
      const updated = this.updateAvailability(row, 'denied', now);
      return {
        state: 'denied',
        row: updated,
        changed: previous !== 'denied',
        message: 'Artifact path is outside the authorized project host or path policy.',
      };
    }
    const hosted = this.domainRootCheck(row);
    if (!hosted) {
      const updated = this.updateAvailability(row, 'denied', now);
      return {
        state: 'denied',
        row: updated,
        changed: previous !== 'denied',
        message: 'Artifact path is not contained in a configured artifact root.',
      };
    }
    const hostRow = this.loadHostRow(project);
    const host = targetHostOf(hostRow);
    let probe: TargetPathProbe;
    try {
      probe = await probeTargetPath(host, this.dataDir, row.canonicalPath, {
        timeoutMs: this.limits.probeTimeoutMs,
      });
    } catch (error) {
      if (error instanceof AppError && TRANSPORT_CODES.has(error.code)) {
        const updated = this.updateAvailability(row, 'unreachable', now);
        const mapped = artifactTransportError(error);
        return {
          state: 'unreachable',
          row: updated,
          changed: previous !== 'unreachable',
          message: mapped.message,
          code: mapped.code,
        };
      }
      throw error;
    }
    if (!probe.exists) {
      const updated = this.updateAvailability(row, 'missing', now);
      return { state: 'missing', row: updated, changed: previous !== 'missing' };
    }
    if (
      probe.denied ||
      probe.isSymlink ||
      !probe.isFile ||
      !probe.readable ||
      probe.realPath === null ||
      probe.realPath !== row.canonicalPath
    ) {
      const updated = this.updateAvailability(row, 'denied', now);
      return {
        state: 'denied',
        row: updated,
        changed: previous !== 'denied',
        message: 'Artifact path failed target-side permission or symlink validation.',
      };
    }
    const metadataChanged =
      row.sizeBytes !== probe.sizeBytes ||
      (row.modifiedAt !== null && probe.modifiedAt !== null && row.modifiedAt !== probe.modifiedAt);
    if (metadataChanged) {
      const updated = this.updateAvailability(row, 'changed', now);
      return { state: 'changed', row: updated, changed: previous !== 'changed', probe };
    }
    const updated = this.updateAvailability(row, 'available', now);
    return { state: 'available', row: updated, changed: previous !== 'available', probe };
  }

  /**
   * Discovered files must stay inside a configured project root. Explicitly
   * registered files were authorized at registration; at access time they
   * still revalidate canonical path + realpath + non-symlink + permissions.
   */
  private domainRootCheck(row: ArtifactRow): boolean {
    if (row.source !== 'discovered') return true;
    const roots = this.database.db
      .select()
      .from(artifactRootsTable)
      .where(and(eq(artifactRootsTable.projectId, row.projectId), eq(artifactRootsTable.hostId, row.hostId)))
      .all();
    return roots.some((root) => isPathWithin(row.canonicalPath, root.canonicalPath));
  }

  async getArtifactFresh(projectId: string, artifactId: string): Promise<ArtifactDTO> {
    const project = this.loadProject(projectId);
    const row = this.findArtifactRow(projectId, artifactId);
    const outcome = await this.probeArtifactFresh(row, project);
    this.publishAvailabilityOutcomes(projectId, [outcome]);
    return this.toArtifactDto(outcome.row);
  }

  artifactAccessError(outcome: ArtifactProbeOutcome): AppError | null {
    switch (outcome.state) {
      case 'available':
        return null;
      case 'changed':
        return new AppError('ARTIFACT_CHANGED', 'The artifact changed on the host since it was registered.');
      case 'missing':
        return new AppError('ARTIFACT_UNAVAILABLE', 'The artifact is no longer available on the host.');
      case 'unreachable':
        return new AppError(
          outcome.code,
          outcome.message,
          outcome.code === 'ARTIFACT_UNAVAILABLE' ? { status: 503 } : {},
        );
      case 'denied':
        return new AppError('ARTIFACT_PATH_DENIED', outcome.message);
    }
  }

  async accessArtifact(projectId: string, artifactId: string): Promise<ArtifactAccessResult> {
    const project = this.loadProject(projectId);
    const row = this.findArtifactRow(projectId, artifactId);
    const outcome = await this.probeArtifactFresh(row, project);
    this.publishAvailabilityOutcomes(projectId, [outcome]);
    const error = this.artifactAccessError(outcome);
    if (error !== null) throw error;
    if (outcome.state !== 'available') {
      throw new AppError('ARTIFACT_UNAVAILABLE', 'The artifact is not available.');
    }
    const hostRow = this.loadHostRow(project);
    return {
      project,
      hostRow,
      host: targetHostOf(hostRow),
      row: outcome.row,
      probe: outcome.probe,
    };
  }

  // -------------------------------------------------------------------------
  // Roots
  // -------------------------------------------------------------------------

  private async targetHome(hostRow: HostRow): Promise<string> {
    if (this.hostStatus !== undefined) return this.hostStatus.homeOf(hostRow, this.dataDir);
    return resolveTargetHome(targetHostOf(hostRow), this.dataDir);
  }

  listRoots(projectId: string): ArtifactRootDTO[] {
    this.loadProject(projectId);
    const rows = this.database.db
      .select()
      .from(artifactRootsTable)
      .where(eq(artifactRootsTable.projectId, projectId))
      .orderBy(asc(artifactRootsTable.createdAt), asc(artifactRootsTable.id))
      .all();
    return rows.map((row) => this.toRootDto(row));
  }

  private requireTerminalOfProject(projectId: string, terminalId: string): TerminalRow {
    const row = this.database.db
      .select()
      .from(terminalsTable)
      .where(and(eq(terminalsTable.id, terminalId), eq(terminalsTable.projectId, projectId)))
      .get();
    if (row === undefined) throw new AppError('TERMINAL_NOT_FOUND', 'Terminal not found.');
    return row;
  }

  private async resolveRootCanonicalPath(
    hostRow: HostRow,
    terminal: TerminalRow | null,
    rawPath: string,
  ): Promise<string> {
    if (rawPath.includes('\u0000') || rawPath.includes('\n') || rawPath.includes('\r')) {
      throw new AppError('INVALID_PATH', 'path contains unsupported control characters.', { field: 'path' });
    }
    if (rawPath.split('/').includes('..')) {
      throw new AppError('INVALID_PATH', 'path must not contain traversal segments.', { field: 'path' });
    }
    const home = await this.targetHome(hostRow);
    const expanded = expandHomeWith(rawPath.trim(), home);
    let requested: string;
    if (requestedIsAbsolute(expanded)) {
      requested = expanded;
    } else if (terminal !== null && expanded !== '') {
      requested = path.posix.resolve(terminal.cwd, expanded);
    } else {
      throw new AppError('INVALID_PATH', 'path must be absolute or relative to a terminal working directory.', {
        field: 'path',
      });
    }
    if (!isSafeCanonicalPath(requested)) {
      throw new AppError('INVALID_PATH', 'path is not a valid target path.', { field: 'path' });
    }
    const host = targetHostOf(hostRow);
    let probe: TargetPathProbe;
    try {
      probe = await probeTargetPath(host, this.dataDir, requested, {
        timeoutMs: this.limits.probeTimeoutMs,
      });
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError('INVALID_PATH', 'path could not be resolved on the host.', { field: 'path' });
    }
    if (!probe.exists) {
      throw new AppError('INVALID_PATH', 'path does not exist on the host.', { field: 'path' });
    }
    if (!probe.isDirectory) {
      throw new AppError('INVALID_PATH', 'path is not a directory.', { field: 'path' });
    }
    if (probe.isSymlink) {
      throw new AppError('PATH_POLICY', 'Artifact root must be a real directory, not a symlink.', {
        field: 'path',
      });
    }
    if (probe.realPath === null || probe.realPath === '') {
      throw new AppError('INVALID_PATH', 'path cannot be resolved on the host.', { field: 'path' });
    }
    if (probe.denied || !probe.readable) {
      throw new AppError('ARTIFACT_PATH_DENIED', 'path is not readable on the host.', { field: 'path' });
    }
    return probe.realPath;
  }

  async createRoot(projectId: string, body: ArtifactRootCreateBody): Promise<ArtifactRootDTO> {
    const project = this.loadProject(projectId);
    const hostRow = this.loadHostRow(project);
    const terminal =
      body.terminalId !== undefined && body.terminalId !== null
        ? this.requireTerminalOfProject(projectId, body.terminalId)
        : null;
    const canonicalPath = await this.resolveRootCanonicalPath(hostRow, terminal, body.path);
    const now = new Date().toISOString();
    const id = randomUUID();
    this.database.db
      .insert(artifactRootsTable)
      .values({
        id,
        projectId,
        terminalId: terminal?.id ?? null,
        hostId: project.hostId,
        canonicalPath,
        discoveryEnabled: body.discoveryEnabled ? 1 : 0,
        createdAt: now,
      })
      .run();
    const row = this.database.db
      .select()
      .from(artifactRootsTable)
      .where(eq(artifactRootsTable.id, id))
      .get();
    if (row === undefined) throw new AppError('INTERNAL_ERROR', 'Artifact root could not be persisted.');
    return this.toRootDto(row);
  }

  private findRootRow(projectId: string, rootId: string): ArtifactRootRow {
    const row = this.database.db
      .select()
      .from(artifactRootsTable)
      .where(and(eq(artifactRootsTable.id, rootId), eq(artifactRootsTable.projectId, projectId)))
      .get();
    if (row === undefined) throw new AppError('ARTIFACT_NOT_FOUND', 'Artifact root not found.');
    return row;
  }

  async patchRoot(
    projectId: string,
    rootId: string,
    body: ArtifactRootPatchBody,
  ): Promise<ArtifactRootDTO> {
    const project = this.loadProject(projectId);
    const hostRow = this.loadHostRow(project);
    const existing = this.findRootRow(projectId, rootId);
    let canonicalPath = existing.canonicalPath;
    if (body.path !== undefined) {
      const terminal =
        existing.terminalId !== null
          ? this.database.db
              .select()
              .from(terminalsTable)
              .where(and(eq(terminalsTable.id, existing.terminalId), eq(terminalsTable.projectId, projectId)))
              .get() ?? null
          : null;
      canonicalPath = await this.resolveRootCanonicalPath(hostRow, terminal, body.path);
    }
    this.database.db
      .update(artifactRootsTable)
      .set({
        canonicalPath,
        ...(body.discoveryEnabled !== undefined
          ? { discoveryEnabled: body.discoveryEnabled ? 1 : 0 }
          : {}),
      })
      .where(and(eq(artifactRootsTable.id, rootId), eq(artifactRootsTable.projectId, projectId)))
      .run();
    return this.toRootDto(this.findRootRow(projectId, rootId));
  }

  deleteRoot(projectId: string, rootId: string): void {
    this.loadProject(projectId);
    const existing = this.findRootRow(projectId, rootId);
    // Metadata-only config removal: never delete files on the host.
    this.database.db
      .delete(artifactRootsTable)
      .where(and(eq(artifactRootsTable.id, existing.id), eq(artifactRootsTable.projectId, projectId)))
      .run();
  }

  // -------------------------------------------------------------------------
  // Discovery / refresh
  // -------------------------------------------------------------------------

  projectIdsWithDiscoveryRoots(): string[] {
    const rows = this.database.sqlite
      .prepare(
        'SELECT DISTINCT project_id AS projectId FROM artifact_roots WHERE discovery_enabled = 1',
      )
      .all() as Array<{ projectId: string }>;
    return rows.map((row) => row.projectId);
  }

  async runDiscovery(
    projectId: string,
    rootIds?: string[],
  ): Promise<{
    scanned: number;
    discovered: number;
    updated: number;
    missing: number;
    availabilityChanges: number;
  }> {
    const project = this.loadProject(projectId);
    const hostRow = this.loadHostRow(project);
    const host = targetHostOf(hostRow);
    const allRoots = this.database.db
      .select()
      .from(artifactRootsTable)
      .where(eq(artifactRootsTable.projectId, projectId))
      .orderBy(asc(artifactRootsTable.createdAt), asc(artifactRootsTable.id))
      .all();
    let selectedRoots = allRoots;
    if (rootIds !== undefined) {
      const unique = [...new Set(rootIds)];
      const byId = new Map(allRoots.map((root) => [root.id, root]));
      for (const rootId of unique) {
        if (!byId.has(rootId)) {
          throw new AppError('VALIDATION_ERROR', 'rootIds contains an unknown artifact root.', {
            field: 'rootIds',
          });
        }
      }
      selectedRoots = unique.map((rootId) => byId.get(rootId)!);
    }
    const targetRoots = selectedRoots.filter(
      (root) => root.discoveryEnabled === 1 && root.hostId === project.hostId,
    );
    const stats = { scanned: 0, discovered: 0, updated: 0, missing: 0, availabilityChanges: 0 };
    if (targetRoots.length === 0) return stats;

    const terminalMap = new Map(
      this.database.db
        .select()
        .from(terminalsTable)
        .where(eq(terminalsTable.projectId, projectId))
        .all()
        .map((row) => [row.id, row]),
    );
    const candidates = new Map<string, ScanCandidate>();
    const scannedRoots: ArtifactRootRow[] = [];
    for (const root of targetRoots) {
      const scan = await scanTargetDirectory(host, this.dataDir, root.canonicalPath, {
        maxDepth: this.limits.scanMaxDepth,
        maxFiles: this.limits.scanMaxFiles,
        timeoutMs: this.limits.scanTimeoutMs,
      });
      scannedRoots.push(root);
      const terminal = root.terminalId !== null ? terminalMap.get(root.terminalId) : undefined;
      const terminalId = terminal?.id ?? null;
      const terminalNameSnapshot = terminal?.name ?? null;
      for (const entry of scan.entries) {
        if (!isPathWithin(entry.canonicalPath, root.canonicalPath)) continue;
        const existingCandidate = candidates.get(entry.canonicalPath);
        if (
          existingCandidate === undefined ||
          (existingCandidate.root.terminalId === null && root.terminalId !== null)
        ) {
          candidates.set(entry.canonicalPath, {
            entry,
            root,
            terminalId,
            terminalNameSnapshot,
          });
        }
      }
    }
    stats.scanned = candidates.size;
    const now = new Date().toISOString();
    const createdRows: ArtifactRow[] = [];
    const updatedRows: ArtifactRow[] = [];
    const availabilityRows: ArtifactRow[] = [];
    const missingRows: ArtifactRow[] = [];

    this.database.sqlite.transaction(() => {
      const existingRows = this.database.db
        .select()
        .from(artifactsTable)
        .where(eq(artifactsTable.projectId, projectId))
        .all();
      const byPath = new Map(existingRows.map((row) => [row.canonicalPath, row]));
      const orderedCandidates = [...candidates.values()].sort((a, b) =>
        a.entry.canonicalPath < b.entry.canonicalPath ? -1 : a.entry.canonicalPath > b.entry.canonicalPath ? 1 : 0,
      );
      for (const candidate of orderedCandidates) {
        const { entry, terminalId, terminalNameSnapshot } = candidate;
        const existing = byPath.get(entry.canonicalPath);
        if (existing === undefined) {
          const row: ArtifactRow = {
            id: randomUUID(),
            projectId,
            terminalId,
            terminalNameSnapshot,
            hostId: project.hostId,
            canonicalPath: entry.canonicalPath,
            displayName: entry.name,
            sizeBytes: entry.sizeBytes,
            mime: detectMimeForName(entry.name),
            source: 'discovered',
            registeredAt: now,
            modifiedAt: entry.modifiedAt,
            sha256: null,
            availability: 'available',
            lastVerifiedAt: now,
          };
          this.database.db.insert(artifactsTable).values(row).run();
          byPath.set(row.canonicalPath, row);
          createdRows.push(row);
          continue;
        }
        if (existing.source === 'discovered') {
          const metadataChanged =
            existing.sizeBytes !== entry.sizeBytes ||
            existing.modifiedAt !== entry.modifiedAt ||
            existing.mime !== detectMimeForName(entry.name) ||
            existing.displayName !== entry.name;
          const attributionChanged =
            existing.terminalId === null && terminalId !== null;
          const availabilityChanged = existing.availability !== 'available';
          if (metadataChanged || attributionChanged || availabilityChanged) {
            const updated: ArtifactRow = {
              ...existing,
              ...(attributionChanged
                ? { terminalId, terminalNameSnapshot }
                : {}),
              displayName: entry.name,
              sizeBytes: entry.sizeBytes,
              mime: detectMimeForName(entry.name),
              modifiedAt: entry.modifiedAt,
              sha256: existing.sizeBytes === entry.sizeBytes ? existing.sha256 : null,
              availability: 'available',
              lastVerifiedAt: now,
            };
            this.database.db
              .update(artifactsTable)
              .set({
                ...(attributionChanged ? { terminalId, terminalNameSnapshot } : {}),
                displayName: entry.name,
                sizeBytes: entry.sizeBytes,
                mime: detectMimeForName(entry.name),
                modifiedAt: entry.modifiedAt,
                sha256: updated.sha256,
                availability: 'available',
                lastVerifiedAt: now,
              })
              .where(eq(artifactsTable.id, existing.id))
              .run();
            byPath.set(updated.canonicalPath, updated);
            if (metadataChanged || attributionChanged) updatedRows.push(updated);
            if (availabilityChanged) availabilityRows.push(updated);
          }
        } else {
          const matches =
            existing.sizeBytes === entry.sizeBytes &&
            (existing.modifiedAt === null || existing.modifiedAt === entry.modifiedAt);
          const nextAvailability: ArtifactAvailability = matches ? 'available' : 'changed';
          if (existing.availability !== nextAvailability) {
            const updated = this.updateAvailability(existing, nextAvailability, now);
            byPath.set(updated.canonicalPath, updated);
            availabilityRows.push(updated);
          }
        }
      }
      // Any discovered artifact under a scanned root that no longer appears
      // is truthfully marked missing (metadata retained).
      for (const existing of byPath.values()) {
        if (existing.source !== 'discovered') continue;
        if (candidates.has(existing.canonicalPath)) continue;
        const underScannedRoot = scannedRoots.some((root) =>
          isPathWithin(existing.canonicalPath, root.canonicalPath),
        );
        if (!underScannedRoot) continue;
        if (existing.availability === 'missing') continue;
        const updated: ArtifactRow = {
          ...existing,
          availability: 'missing',
          lastVerifiedAt: now,
        };
        this.database.db
          .update(artifactsTable)
          .set({ availability: 'missing', lastVerifiedAt: now })
          .where(eq(artifactsTable.id, existing.id))
          .run();
        availabilityRows.push(updated);
        missingRows.push(updated);
      }
    })();

    stats.discovered = createdRows.length;
    stats.updated = updatedRows.length;
    stats.missing = missingRows.length;
    stats.availabilityChanges = availabilityRows.length;

    if (createdRows.length > 0) {
      const activityTerminalId = commonTerminalId(createdRows);
      const idsKey = createdRows
        .map((row) => row.id)
        .sort()
        .join(',');
      const dedupeKey = `artifacts_available:discovered:${createHash('sha256').update(idsKey).digest('hex')}`;
      this.publishArtifactsAvailable(projectId, createdRows, {
        terminalId: activityTerminalId,
        dedupeKey,
      });
    }
    this.emitBatchEvents(projectId, createdRows, updatedRows, availabilityRows);
    return stats;
  }

  async refreshOperation(projectId: string, rootIds?: string[]): Promise<Operation> {
    await this.runDiscovery(projectId, rootIds);
    const now = new Date().toISOString();
    const id = randomUUID();
    this.database.db
      .insert(operationsTable)
      .values({
        id,
        projectId,
        idempotencyKey: `refresh:${id}`,
        operationType: 'refresh_artifacts',
        requestFingerprint: fingerprintOf({ projectId, rootIds: rootIds ?? null }),
        state: 'succeeded',
        resultRef: null,
        safeError: null,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    const row = this.database.db
      .select()
      .from(operationsTable)
      .where(eq(operationsTable.id, id))
      .get();
    if (row === undefined) throw new AppError('INTERNAL_ERROR', 'Operation could not be read back.');
    return toOperationDTO(row);
  }

  // -------------------------------------------------------------------------
  // Scoped CLI registration
  // -------------------------------------------------------------------------

  private registrationConfigKey(registrationId: string): string {
    return `${REGISTRATION_CONFIG_PREFIX}${registrationId}`;
  }

  /**
   * Bounded retention for CLI registration idempotency records. These
   * app_config rows exist only so a retried registrationId can replay its
   * exact response; after the retention window a late replay simply
   * revalidates and re-registers the same canonical paths (rows dedupe by
   * host+project+canonical path), so pruning stale records is safe. A
   * retention of 0 disables pruning. Artifact rows themselves are never
   * pruned here: availability metadata is the truthful observation record.
   */
  pruneStaleRegistrationRecords(now: Date = new Date()): number {
    const days = this.limits.registrationRecordRetentionDays;
    if (!Number.isFinite(days) || days <= 0) return 0;
    const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
    const result = this.database.sqlite
      .prepare(
        `DELETE FROM app_config WHERE key LIKE '${REGISTRATION_CONFIG_PREFIX}%' AND updated_at < ?`,
      )
      .run(cutoff);
    return result.changes;
  }

  private readRegistrationRecord(registrationId: string): StoredRegistrationRecord | null {
    const row = this.database.db
      .select()
      .from(appConfigTable)
      .where(eq(appConfigTable.key, this.registrationConfigKey(registrationId)))
      .get();
    if (row === undefined) return null;
    try {
      const parsed = JSON.parse(row.value) as { fingerprint?: unknown; response?: unknown };
      if (typeof parsed.fingerprint !== 'string' || parsed.response === undefined) return null;
      const response = ArtifactRegisterResponseSchema.parse(parsed.response);
      return { fingerprint: parsed.fingerprint, response };
    } catch {
      return null;
    }
  }

  private async resolveRegistrationCwd(
    project: ProjectRow,
    hostRow: HostRow,
    host: TargetHost,
    terminal: TerminalRow,
    rawCwd: string,
  ): Promise<string> {
    if (!isSafePathText(rawCwd) || !path.posix.isAbsolute(rawCwd)) {
      throw new AppError('INVALID_PATH', 'cwd must be an absolute path on the terminal host.', {
        field: 'cwd',
      });
    }
    if (rawCwd.split('/').includes('..')) {
      throw new AppError('INVALID_PATH', 'cwd must not contain traversal segments.', { field: 'cwd' });
    }
    const requested = rawCwd;
    let probe: TargetPathProbe;
    try {
      probe = await probeTargetPath(host, this.dataDir, requested, {
        timeoutMs: this.limits.probeTimeoutMs,
      });
    } catch (error) {
      if (error instanceof AppError) throw artifactTransportError(error);
      throw new AppError('INVALID_PATH', 'cwd could not be resolved on the terminal host.', { field: 'cwd' });
    }
    if (!probe.exists) {
      throw new AppError('INVALID_PATH', 'cwd does not exist on the terminal host.', { field: 'cwd' });
    }
    if (probe.denied || !probe.readable) {
      throw new AppError('ARTIFACT_PATH_DENIED', 'cwd is not readable on the terminal host.', { field: 'cwd' });
    }
    if (!probe.isDirectory || probe.realPath === null) {
      throw new AppError('INVALID_PATH', 'cwd is not a directory on the terminal host.', { field: 'cwd' });
    }
    const cwdCanonical = probe.realPath;
    const bases = this.allowedRegistrationBases(project, terminal);
    if (!bases.some((base) => isPathWithin(cwdCanonical, base))) {
      throw new AppError(
        'ARTIFACT_PATH_DENIED',
        'cwd is outside this terminal working directory and configured artifact roots.',
        { field: 'cwd' },
      );
    }
    void hostRow;
    return cwdCanonical;
  }

  private allowedRegistrationBases(project: ProjectRow, terminal: TerminalRow): string[] {
    const bases = [terminal.cwd, project.rootPath];
    const roots = this.database.db
      .select()
      .from(artifactRootsTable)
      .where(and(eq(artifactRootsTable.projectId, project.id), eq(artifactRootsTable.hostId, project.hostId)))
      .all();
    for (const root of roots) {
      if (root.terminalId === null || root.terminalId === terminal.id) bases.push(root.canonicalPath);
    }
    return bases.filter((value) => value !== '');
  }

  async registerArtifacts(
    context: ArtifactRegistrationContext,
    body: ArtifactRegisterBody,
  ): Promise<ArtifactRegisterResponse> {
    this.pruneStaleRegistrationRecords();
    const project = this.loadProject(context.projectId);
    const hostRow = this.loadHostRow(project);
    const terminal = this.database.db
      .select()
      .from(terminalsTable)
      .where(and(eq(terminalsTable.id, context.terminalId), eq(terminalsTable.projectId, project.id)))
      .get();
    if (terminal === undefined) {
      throw new AppError('AUTH_REQUIRED', 'The terminal registration authorization is stale.');
    }
    const host = targetHostOf(hostRow);
    const fingerprint = fingerprintOf({
      projectId: project.id,
      terminalId: terminal.id,
      hostId: project.hostId,
      cwd: body.cwd,
      paths: body.paths,
    });
    const existingRegistration = this.readRegistrationRecord(body.registrationId);
    if (existingRegistration !== null) {
      if (existingRegistration.fingerprint !== fingerprint) {
        throw new AppError(
          'IDEMPOTENCY_CONFLICT',
          'This registrationId was already used for a different registration request.',
        );
      }
      return existingRegistration.response;
    }

    const cwdCanonical = await this.resolveRegistrationCwd(project, hostRow, host, terminal, body.cwd);
    const allowedBases = this.allowedRegistrationBases(project, terminal);
    const failures: ArtifactRegisterFailure[] = [];
    const resolved = new Map<string, { path: string; probe: TargetPathProbe; realPath: string; name: string }>();
    const resolvedOrder: string[] = [];

    for (const originalPath of body.paths) {
      const fail = (code: string, message: string): void => {
        failures.push({ path: originalPath, code, message });
      };
      if (!isSafePathText(originalPath)) {
        fail('INVALID_PATH', 'Path is empty or contains unsupported control characters.');
        continue;
      }
      if (originalPath.split('/').includes('..')) {
        fail('ARTIFACT_PATH_DENIED', 'Path traversal is not allowed.');
        continue;
      }
      let candidate: string;
      if (path.posix.isAbsolute(originalPath)) {
        candidate = path.posix.normalize(originalPath);
      } else {
        candidate = path.posix.resolve(cwdCanonical, originalPath);
      }
      if (!isSafeCanonicalPath(candidate)) {
        fail('INVALID_PATH', 'Path is not a valid target path.');
        continue;
      }
      let probe: TargetPathProbe;
      try {
        probe = await probeTargetPath(host, this.dataDir, candidate, {
          timeoutMs: this.limits.probeTimeoutMs,
        });
      } catch (error) {
        if (error instanceof AppError && TRANSPORT_CODES.has(error.code)) {
          throw artifactTransportError(error);
        }
        fail('ARTIFACT_UNAVAILABLE', 'Path could not be inspected on the terminal host.');
        continue;
      }
      if (!probe.exists) {
        fail('INVALID_PATH', 'Path does not exist on the terminal host.');
        continue;
      }
      if (probe.denied) {
        fail('ARTIFACT_PATH_DENIED', 'Path is not readable on the terminal host.');
        continue;
      }
      if (probe.isSymlink || probe.realPath === null || probe.realPath !== candidate) {
        fail('ARTIFACT_PATH_DENIED', 'Symlink and non-canonical paths are not allowed.');
        continue;
      }
      if (!probe.isFile) {
        fail('INVALID_PATH', 'Path is not a regular file.');
        continue;
      }
      if (!probe.readable) {
        fail('ARTIFACT_PATH_DENIED', 'Path is not readable on the terminal host.');
        continue;
      }
      if (!allowedBases.some((base) => isPathWithin(probe.realPath!, base))) {
        fail('ARTIFACT_PATH_DENIED', 'Path is outside the allowed artifact roots for this terminal.');
        continue;
      }
      if (resolved.has(probe.realPath)) continue;
      resolved.set(probe.realPath, {
        path: originalPath,
        probe,
        realPath: probe.realPath,
        name: path.posix.basename(probe.realPath),
      });
      resolvedOrder.push(probe.realPath);
    }

    const prepared: Array<{
      path: string;
      realPath: string;
      name: string;
      probe: TargetPathProbe;
      sha256: string;
    }> = [];
    for (const realPath of resolvedOrder) {
      const item = resolved.get(realPath);
      if (item === undefined) continue;
      let sha256: string;
      try {
        sha256 = await hashTargetFile(host, this.dataDir, item.realPath, {
          timeoutMs: this.limits.registrationHashTimeoutMs,
        });
      } catch (error) {
        if (error instanceof AppError && TRANSPORT_CODES.has(error.code)) {
          throw artifactTransportError(error);
        }
        failures.push({
          path: item.path,
          code: error instanceof AppError ? error.code : 'ARTIFACT_UNAVAILABLE',
          message: error instanceof AppError ? error.message : 'Path could not be read on the terminal host.',
        });
        continue;
      }
      // Post-hash identity check: the hashed bytes must belong to the same
      // canonical non-symlink file that was probed. A symlink swap or rewrite
      // between the probe and the hash is reported as an honest failure
      // instead of recording a hash of other content.
      let after: TargetPathProbe;
      try {
        after = await probeTargetPath(host, this.dataDir, item.realPath, {
          timeoutMs: this.limits.probeTimeoutMs,
        });
      } catch (error) {
        if (error instanceof AppError && TRANSPORT_CODES.has(error.code)) {
          throw artifactTransportError(error);
        }
        failures.push({
          path: item.path,
          code: 'ARTIFACT_UNAVAILABLE',
          message: 'Path could not be re-verified on the terminal host.',
        });
        continue;
      }
      if (after.isSymlink || (after.realPath !== null && after.realPath !== item.realPath)) {
        failures.push({
          path: item.path,
          code: 'ARTIFACT_PATH_DENIED',
          message: 'Path was replaced by a symlink or non-canonical target during registration.',
        });
        continue;
      }
      if (!after.exists || after.denied || !after.isFile || !after.readable) {
        failures.push({
          path: item.path,
          code: 'ARTIFACT_UNAVAILABLE',
          message: 'Path became unavailable while it was being registered.',
        });
        continue;
      }
      if (
        after.sizeBytes !== item.probe.sizeBytes ||
        (after.modifiedAt !== null &&
          item.probe.modifiedAt !== null &&
          after.modifiedAt !== item.probe.modifiedAt)
      ) {
        failures.push({
          path: item.path,
          code: 'ARTIFACT_CHANGED',
          message: 'Path changed on the host while it was being registered; register it again.',
        });
        continue;
      }
      prepared.push({
        path: item.path,
        realPath: item.realPath,
        name: item.name,
        probe: item.probe,
        sha256,
      });
    }

    const now = new Date().toISOString();
    const createdRows: ArtifactRow[] = [];
    const updatedRows: ArtifactRow[] = [];
    const availabilityRows: ArtifactRow[] = [];
    const resultRows: ArtifactRow[] = [];
    let response: ArtifactRegisterResponse | null = null;

    this.database.sqlite.transaction(() => {
      for (const preparedItem of prepared) {
        const existing = this.database.db
          .select()
          .from(artifactsTable)
          .where(
            and(
              eq(artifactsTable.hostId, project.hostId),
              eq(artifactsTable.projectId, project.id),
              eq(artifactsTable.canonicalPath, preparedItem.realPath),
            ),
          )
          .get();
        if (existing === undefined) {
          const row: ArtifactRow = {
            id: randomUUID(),
            projectId: project.id,
            terminalId: terminal.id,
            terminalNameSnapshot: terminal.name,
            hostId: project.hostId,
            canonicalPath: preparedItem.realPath,
            displayName: preparedItem.name,
            sizeBytes: preparedItem.probe.sizeBytes,
            mime: detectMimeForName(preparedItem.name),
            source: 'registered',
            registeredAt: now,
            modifiedAt: preparedItem.probe.modifiedAt,
            sha256: preparedItem.sha256,
            availability: 'available',
            lastVerifiedAt: now,
          };
          this.database.db.insert(artifactsTable).values(row).run();
          createdRows.push(row);
          resultRows.push(row);
        } else {
          const previousAvailability = existing.availability as ArtifactAvailability;
          const updated: ArtifactRow = {
            ...existing,
            terminalId: terminal.id,
            terminalNameSnapshot: terminal.name,
            displayName: preparedItem.name,
            sizeBytes: preparedItem.probe.sizeBytes,
            mime: detectMimeForName(preparedItem.name),
            source: 'registered',
            registeredAt: now,
            modifiedAt: preparedItem.probe.modifiedAt,
            sha256: preparedItem.sha256,
            availability: 'available',
            lastVerifiedAt: now,
          };
          this.database.db
            .update(artifactsTable)
            .set({
              terminalId: terminal.id,
              terminalNameSnapshot: terminal.name,
              displayName: preparedItem.name,
              sizeBytes: preparedItem.probe.sizeBytes,
              mime: detectMimeForName(preparedItem.name),
              source: 'registered',
              registeredAt: now,
              modifiedAt: preparedItem.probe.modifiedAt,
              sha256: preparedItem.sha256,
              availability: 'available',
              lastVerifiedAt: now,
            })
            .where(eq(artifactsTable.id, existing.id))
            .run();
          updatedRows.push(updated);
          if (previousAvailability !== 'available') availabilityRows.push(updated);
          resultRows.push(updated);
        }
      }

      const terminalNames = new Map([[terminal.id, terminal.name]]);
      const items = resultRows.map((row) => this.toArtifactDto(row, terminalNames));
      response = ArtifactRegisterResponseSchema.parse({ items, failures });
      this.database.db
        .insert(appConfigTable)
        .values({
          key: this.registrationConfigKey(body.registrationId),
          value: JSON.stringify({ fingerprint, response } satisfies StoredRegistrationRecord),
          updatedAt: now,
        })
        .onConflictDoNothing()
        .run();
    })();
    if (response === null) {
      throw new AppError('INTERNAL_ERROR', 'Artifact registration could not be recorded.');
    }

    if (resultRows.length > 0) {
      this.publishArtifactsAvailable(project.id, resultRows, {
        terminalId: terminal.id,
        dedupeKey: `artifacts_available:registration:${body.registrationId}`,
      });
      this.emitBatchEvents(project.id, createdRows, updatedRows, availabilityRows);
    }
    return response;
  }

  // -------------------------------------------------------------------------
  // Preview and streaming primitives
  // -------------------------------------------------------------------------

  async previewArtifact(projectId: string, artifactId: string): Promise<ArtifactPreviewPayload> {
    const access = await this.accessArtifact(projectId, artifactId);
    const { row, probe, host } = access;
    const mime = row.mime ?? detectMimeForName(row.displayName);
    const classification = classifyPreview(row.displayName, mime, probe.mode);
    const sizeBytes = probe.sizeBytes;

    if (classification.category === 'unsupported') {
      return {
        body: {
          kind: 'unsupported',
          mime: classification.mime,
          sizeBytes,
        },
      };
    }
    if (classification.category === 'text') {
      const readLength = Math.min(sizeBytes, this.limits.previewTextMaxBytes + 1);
      let head: Buffer;
      try {
        head = await readTargetRange(host, this.dataDir, row.canonicalPath, 0, readLength, {
          timeoutMs: this.limits.previewTimeoutMs,
        });
      } catch (error) {
        if (error instanceof AppError) throw artifactTransportError(error);
        throw error;
      }
      if (head.includes(0)) {
        return { body: { kind: 'unsupported', mime: classification.mime, sizeBytes } };
      }
      const active = sniffActiveMarkup(head);
      if (active !== null) {
        return { body: { kind: 'unsupported', mime: active, sizeBytes } };
      }
      const truncated = sizeBytes > this.limits.previewTextMaxBytes;
      const text = head.subarray(0, Math.min(head.length, this.limits.previewTextMaxBytes)).toString('utf8');
      return { body: { kind: 'text', text, truncated } };
    }
    if (classification.category === 'zip') {
      try {
        const result = await readZipCentralDirectory(
          sizeBytes,
          (offset, length) =>
            readTargetRange(host, this.dataDir, row.canonicalPath, offset, length, {
              timeoutMs: this.limits.previewTimeoutMs,
            }),
          { timeoutMs: this.limits.previewTimeoutMs },
        );
        return {
          body: {
            kind: 'zip_entries',
            entries: result.entries,
            truncated: result.truncated,
          },
        };
      } catch (error) {
        if (error instanceof AppError) {
          if (error.code === 'ARTIFACT_PREVIEW_UNSUPPORTED') throw error;
          throw artifactTransportError(error);
        }
        throw error;
      }
    }
    // Safe raster image preview (bounded; metadata-only if too large).
    const imageMime = classification.imageMime;
    if (imageMime === null || sizeBytes > this.limits.previewImageMaxBytes) {
      return {
        body: { kind: 'unsupported', mime: classification.mime, sizeBytes },
      };
    }
    let bytes: Buffer;
    try {
      bytes = await readTargetRange(host, this.dataDir, row.canonicalPath, 0, sizeBytes, {
        timeoutMs: this.limits.previewTimeoutMs,
      });
    } catch (error) {
      if (error instanceof AppError) throw artifactTransportError(error);
      throw error;
    }
    const actualMagic = rasterMimeForMagic(bytes);
    if (actualMagic === null || actualMagic !== imageMime) {
      return {
        body: { kind: 'unsupported', mime: classification.mime, sizeBytes },
      };
    }
    return {
      body: { kind: 'image', mime: actualMagic, bytes },
    };
  }

  downloadHeaders(row: ArtifactRow, sizeBytes: number): Record<string, string> {
    const mime = safeDownloadMime(row.displayName, row.mime);
    return {
      'content-type': mime,
      'content-disposition': contentDispositionAttachment(row.displayName),
      'x-content-type-options': 'nosniff',
      'content-length': String(sizeBytes),
      'cache-control': 'private, no-store',
    };
  }

  /**
   * Revalidate a row immediately before opening its byte stream. The access
   * probe and the stream open are two separate target operations; a file
   * swapped to a symlink, replaced or removed in between is rejected here
   * instead of streamed. (The residual probe→open window is inherent to the
   * target seam and tracked as a known limitation.)
   */
  private async revalidateStreamTarget(project: ProjectRow, row: ArtifactRow): Promise<ArtifactRow> {
    const outcome = await this.probeArtifactFresh(row, project);
    this.publishAvailabilityOutcomes(project.id, [outcome]);
    const error = this.artifactAccessError(outcome);
    if (error !== null) throw error;
    if (outcome.state !== 'available') {
      throw new AppError('ARTIFACT_UNAVAILABLE', 'The artifact is not available.');
    }
    return outcome.row;
  }

  async openDownloadStream(access: ArtifactAccessResult): Promise<TargetFileStream> {
    await this.revalidateStreamTarget(access.project, access.row);
    try {
      return await openTargetFileStream(access.host, this.dataDir, access.row.canonicalPath, {
        timeoutMs: this.limits.streamTimeoutMs,
      });
    } catch (error) {
      if (error instanceof AppError) throw artifactTransportError(error);
      throw error;
    }
  }

  async validateZipSelection(
    projectId: string,
    artifactIds: string[],
  ): Promise<{ project: ProjectRow; hostRow: HostRow; host: TargetHost; rows: ArtifactRow[]; entryNames: string[] }> {
    const project = this.loadProject(projectId);
    const hostRow = this.loadHostRow(project);
    const host = targetHostOf(hostRow);
    if (artifactIds.length > this.limits.zipMaxItems) {
      throw new AppError('ARTIFACT_BATCH_LIMIT', 'Too many artifacts were selected for one ZIP.');
    }
    const rows = this.database.db
      .select()
      .from(artifactsTable)
      .where(and(eq(artifactsTable.projectId, projectId), inArray(artifactsTable.id, artifactIds)))
      .all();
    const byId = new Map(rows.map((row) => [row.id, row]));
    const ordered: ArtifactRow[] = [];
    for (const id of artifactIds) {
      const row = byId.get(id);
      if (row === undefined) {
        throw new AppError('ARTIFACT_NOT_FOUND', 'Artifact not found.');
      }
      ordered.push(row);
    }
    // Probe every selected artifact before the response starts; fail clearly
    // instead of silently omitting unavailable entries.
    const outcomes: ArtifactProbeOutcome[] = [];
    const concurrency = Math.max(1, Math.min(4, ordered.length));
    let index = 0;
    const workers = Array.from({ length: concurrency }, async () => {
      while (index < ordered.length) {
        const current = ordered[index];
        index += 1;
        if (current === undefined) return;
        outcomes.push(await this.probeArtifactFresh(current, project));
      }
    });
    await Promise.all(workers);
    this.publishAvailabilityOutcomes(projectId, outcomes);
    const outcomeById = new Map(outcomes.map((outcome) => [outcome.row.id, outcome]));
    let checkedRows: ArtifactRow[] = [];
    let totalBytes = 0;
    for (const row of ordered) {
      const outcome = outcomeById.get(row.id);
      if (outcome === undefined) continue;
      const error = this.artifactAccessError(outcome);
      if (error !== null) throw error;
      if (outcome.state !== 'available') {
        throw new AppError('ARTIFACT_UNAVAILABLE', 'The artifact is not available.');
      }
      checkedRows.push(outcome.row);
      totalBytes += outcome.probe.sizeBytes;
    }
    checkedRows = ordered.map((row) => outcomeById.get(row.id)?.row ?? row);
    if (totalBytes > this.limits.zipMaxTotalBytes) {
      throw new AppError('ARTIFACT_TOO_LARGE', 'The selected artifacts exceed the ZIP size limit.');
    }
    const terminalNames = this.terminalNameMap(projectId);
    const entryNames = buildZipEntryNames(
      checkedRows.map((row) => ({
        displayName: row.displayName,
        groupName: terminalNames.get(row.terminalId ?? '') ?? row.terminalNameSnapshot,
      })),
    );
    return { project, hostRow, host, rows: checkedRows, entryNames };
  }

  /**
   * Streamed archive entry source with per-entry revalidation. Opening is
   * lazy and bounded by the caller's concurrency semaphore, and each entry
   * is re-probed right before it opens — entries validated up front may only
   * stream much later. Errors propagate to abort the archive: an honest hard
   * failure, never a silently omitted entry.
   */
  async openZipEntryStreamChecked(project: ProjectRow, row: ArtifactRow): Promise<TargetFileStream> {
    const checked = await this.revalidateStreamTarget(project, row);
    const hostRow = this.loadHostRow(project);
    const host = targetHostOf(hostRow);
    try {
      return await openTargetFileStream(host, this.dataDir, checked.canonicalPath, {
        timeoutMs: this.limits.streamTimeoutMs,
      });
    } catch (error) {
      if (error instanceof AppError) throw artifactTransportError(error);
      throw error;
    }
  }

  /** Optional helper kept for route validation symmetry; no shell used. */
  async probeDirectoryExists(host: TargetHost, target: string): Promise<boolean> {
    const probe = await probeTargetPath(host, this.dataDir, target, { timeoutMs: this.limits.probeTimeoutMs });
    return probe.exists && probe.isDirectory;
  }
}

function requestedIsAbsolute(value: string): boolean {
  return path.posix.isAbsolute(value);
}

function commonTerminalId(rows: ReadonlyArray<Pick<ArtifactRow, 'terminalId'>>): string | null {
  if (rows.length === 0) return null;
  const first = rows[0]!.terminalId;
  for (const row of rows) {
    if (row.terminalId !== first) return null;
  }
  return first;
}
