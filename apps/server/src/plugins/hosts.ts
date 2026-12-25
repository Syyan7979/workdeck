/**
 * Hosts REST: `GET /api/v1/hosts` plus the directory browser and
 * pre-creation probe used by the project wizard — on the LOCAL host (G2)
 * and, since G3, on persisted SSH hosts through the TargetRunner.
 *
 * `GET /hosts` now includes ssh rows with a REAL connection status probed
 * on demand (`runTarget(host, ['true'])`, short timeout, briefly cached):
 * connected only after a genuine connect, disconnected on auth failure,
 * unknown on timeout — never a fake green.
 *
 * `GET /hosts/:id/directories?path=` lists DIRECTORIES ONLY under a
 * canonicalized path (realpath locally, `realpath` remotely): unreadable
 * subdirs are flagged `accessible:false`, entries are sorted by name, `~`
 * expands to the TARGET home (locally the backend home, remotely a `$HOME`
 * probe cached per host); a missing target is 404 DIRECTORY_NOT_FOUND, a
 * relative or non-directory path is 400 INVALID_PATH. SSH transport
 * failures map to honest contract errors (SSH_AUTH_FAILED /
 * SSH_HOST_KEY_CHANGED / HOST_UNREACHABLE) — password-auth hosts without
 * a live session report the re-auth error instead of a listing.
 *
 * `POST /hosts/:id/probe-directory {path}` is the same pre-creation probe
 * as the draft flow: canonical path + accessibility + the real cheap git
 * state of the directory, probed on the target.
 */
import path from 'node:path';
import { and, asc, eq } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { hosts as hostsTable, type Host as HostRow } from '@workdeck/database';
import {
  ERROR_CODES,
  HOST_AUTH_KINDS,
  HostPatchBodySchema,
  SSH_HOSTNAME_PATTERN,
  SSH_USERNAME_PATTERN,
  WORKDECK_API_VERSION,
  type HostAuthKind,
  type HostPatchBody,
} from '@workdeck/shared';
import { AppError } from '../errors.js';
import type { ServerDatabase } from '../db.js';
import { toHostDTO } from '../serialize.js';
import { HostStatusCache, toSshHostDTO } from '../target/status.js';
import {
  expandHomeWith,
  listTargetDirectories,
  probeTargetDirectory,
} from '../target/fsops.js';
import { probeGitOnTarget } from '../target/git.js';
import { closeControlMaster, targetHostOf, type TargetHost } from '../target/runner.js';
import type { HostConnectionStore } from '../target/connection-drafts.js';
import { requireAuth } from './auth.js';
import type { HostAttachmentRegistry } from '../terminal/host-attachment-registry.js';

export interface HostsPluginOptions extends ServerDatabase {
  /** Live per-host connection status (probed, briefly cached). */
  hostStatus: HostStatusCache;
  /** Workdeck data dir (managed known_hosts lives there). */
  dataDir: string;
  /** Draft store consulted to cancel reconnect drafts on target edits. */
  drafts?: HostConnectionStore;
  hostAttachments?: HostAttachmentRegistry;
}

function parseHostPatchBody(body: unknown): HostPatchBody {
  const parsed = HostPatchBodySchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const firstPath = issue?.path[0];
    const field = typeof firstPath === 'string' ? firstPath : undefined;
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      issue !== undefined && issue.message !== '' ? issue.message : 'Invalid host update body.',
      field === undefined ? {} : { field },
    );
  }
  return parsed.data;
}

export const hostsPlugin: FastifyPluginAsync<HostsPluginOptions> = async (fastify, options) => {
  const apiPrefix = `/api/${WORKDECK_API_VERSION}`;

  /** The browsable host row; an unknown id is a validation failure. */
  function requireBrowsableHost(hostId: string): HostRow {
    const row = options.db.select().from(hostsTable).where(eq(hostsTable.id, hostId)).get();
    if (row === undefined) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Host not found.', {
        field: 'hostId',
        status: 404,
      });
    }
    return row;
  }

  fastify.get(`/api/${WORKDECK_API_VERSION}/hosts`, { preHandler: requireAuth }, async () => {
    const rows = options.db.select().from(hostsTable).orderBy(asc(hostsTable.createdAt)).all();
    return Promise.all(
      rows.map((row) =>
        row.kind === 'local'
          ? Promise.resolve(toHostDTO(row, 'connected'))
          : options.hostStatus.statusOf(row, options.dataDir).then((state) =>
              toSshHostDTO(row, state),
            ),
      ),
    );
  });

  // -------------------------------------------------------------------------
  // PATCH /hosts/:id — edit a persisted SSH target in place
  // -------------------------------------------------------------------------
  // Identity fields are merged and the exact row is updated: id, kind,
  // project/terminal/artifact/worktree references stay untouched, trust and
  // any cached credential reference are reset (next reconnect must run the
  // explicit host-key challenge), and no known_hosts/file is modified.

  fastify.patch(`${apiPrefix}/hosts/:id`, { preHandler: requireAuth }, async (request) => {
    const { id } = request.params as { id: string };
    const row = requireBrowsableHost(id);
    if (row.kind !== 'ssh') {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Only SSH hosts can be edited.', {
        status: 422,
        field: 'id',
      });
    }

    const patch = parseHostPatchBody(request.body);
    const hostname = patch.hostname ?? row.hostname;
    const port = patch.port ?? row.port;
    const username = patch.username ?? row.username;
    const authKind =
      patch.authKind ?? (row.authKind as HostAuthKind | null | undefined) ?? null;

    if (hostname === null || !SSH_HOSTNAME_PATTERN.test(hostname)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'A valid ssh hostname is required.', {
        status: 422,
        field: 'hostname',
      });
    }
    if (port === null || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'port must be an integer between 1 and 65535.',
        { status: 422, field: 'port' },
      );
    }
    if (username === null || !SSH_USERNAME_PATTERN.test(username)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'A valid ssh username is required.', {
        status: 422,
        field: 'username',
      });
    }
    if (
      authKind !== null &&
      !HOST_AUTH_KINDS.includes(authKind as HostAuthKind)
    ) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'authKind must be one of config, key, agent or password.',
        { status: 422, field: 'authKind' },
      );
    }

    const duplicate = options.db
      .select()
      .from(hostsTable)
      .where(
        and(
          eq(hostsTable.kind, 'ssh'),
          eq(hostsTable.hostname, hostname),
          eq(hostsTable.port, port),
        ),
      )
      .all()
      .find((candidate) => candidate.id !== row.id);
    if (duplicate !== undefined) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'Another SSH host already uses this hostname and port.',
        { status: 409, field: patch.hostname !== undefined ? 'hostname' : 'port' },
      );
    }

    const label =
      port === 22 ? `${username}@${hostname}` : `${username}@${hostname}:${String(port)}`;
    const oldTarget = targetHostOf(row);
    const nextTarget: TargetHost = {
      kind: 'ssh',
      hostname,
      port,
      username,
      authKind,
    };
    const now = new Date().toISOString();
    options.db
      .update(hostsTable)
      .set({
        hostname,
        port,
        username,
        authKind,
        label,
        credentialRef: null,
        trustedHostKeyRef: null,
        updatedAt: now,
      })
      .where(eq(hostsTable.id, row.id))
      .run();

    // Old-target drafts must not complete/browse after the edit; cached
    // status/home for the previous identity are no longer valid.
    options.drafts?.cancelReconnectDraftsForHost(row.id);
    options.hostStatus.invalidate(row.id);

    // Close the ControlMaster(s) of both the old and new identity and drop
    // the socket so old authenticated transport can never be reused.
    await closeControlMaster(options.dataDir, oldTarget);
    await closeControlMaster(options.dataDir, nextTarget);

    const updated = options.db
      .select()
      .from(hostsTable)
      .where(eq(hostsTable.id, row.id))
      .get()!;
    // Never probed in the PATCH response: report the honest unknown state.
    return toSshHostDTO(updated, 'unknown');
  });

  fastify.post(`${apiPrefix}/hosts/:id/disconnect`, { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const row = requireBrowsableHost(id);
    if (row.kind !== 'ssh') {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Only SSH hosts can be disconnected.', {
        status: 422,
        field: 'id',
      });
    }
    const now = new Date().toISOString();
    // The conditional update makes repeated requests idempotent and advances
    // the fencing generation exactly once for each disabled period.
    options.db
      .update(hostsTable)
      .set({
        workdeckAccessEnabled: false,
        workdeckAccessGeneration: row.workdeckAccessGeneration + 1,
        updatedAt: now,
      })
      .where(and(eq(hostsTable.id, id), eq(hostsTable.workdeckAccessEnabled, true)))
      .run();
    options.drafts?.cancelReconnectDraftsForHost(id);
    options.hostStatus.invalidate(id);
    await closeControlMaster(options.dataDir, targetHostOf(row));
    options.hostAttachments?.closeByHost(id);
    reply.code(204).send();
  });

  // -------------------------------------------------------------------------
  // GET /hosts/:id/directories?path=... — directories-only listing
  // -------------------------------------------------------------------------

  fastify.get(
    `${apiPrefix}/hosts/:id/directories`,
    { preHandler: requireAuth },
    async (request) => {
      const { id } = request.params as { id: string };
      const host = requireBrowsableHost(id);
      const home = await options.hostStatus.homeOf(host, options.dataDir);

      const query = request.query as { path?: string | string[] };
      const rawQuery = Array.isArray(query.path) ? query.path[0] : query.path;
      const raw = typeof rawQuery === 'string' ? rawQuery.trim() : '';
      // Empty path lists the target's home directory.
      const requested = raw === '' ? home : expandHomeWith(raw, home);
      if (!path.isAbsolute(requested)) {
        throw new AppError(ERROR_CODES.INVALID_PATH, 'path must be absolute (or empty for the home directory).', {
          field: 'path',
        });
      }

      return listTargetDirectories(targetHostOf(host), options.dataDir, home, requested);
    },
  );

  // -------------------------------------------------------------------------
  // POST /hosts/:id/probe-directory — pre-creation probe on the host
  // -------------------------------------------------------------------------

  fastify.post(
    `${apiPrefix}/hosts/:id/probe-directory`,
    { preHandler: requireAuth },
    async (request) => {
      const { id } = request.params as { id: string };
      const host = requireBrowsableHost(id);
      const home = await options.hostStatus.homeOf(host, options.dataDir);

      const body = request.body as { path?: unknown } | undefined;
      if (
        typeof body !== 'object' ||
        body === null ||
        typeof body.path !== 'string' ||
        body.path.length === 0
      ) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'A non-empty path is required.', {
          field: 'path',
        });
      }
      const requested = expandHomeWith(body.path.trim(), home);
      if (!path.isAbsolute(requested)) {
        throw new AppError(ERROR_CODES.INVALID_PATH, 'path must be absolute.', { field: 'path' });
      }

      // Inaccessible targets are reported honestly (accessible:false with
      // a best-effort canonical form), never as an error.
      const probe = await probeTargetDirectory(targetHostOf(host), options.dataDir, requested);
      if (!probe.accessible) {
        return {
          canonicalPath: probe.canonicalPath,
          accessible: false,
          git: { available: false, isRepo: false, currentBranch: null, head: null },
        };
      }
      const git = await probeGitOnTarget(targetHostOf(host), options.dataDir, probe.canonicalPath);
      return {
        canonicalPath: probe.canonicalPath,
        accessible: true,
        git: {
          available: git.available,
          isRepo: git.isRepo,
          currentBranch: git.currentBranch,
          head: git.head,
        },
      };
    },
  );
};
