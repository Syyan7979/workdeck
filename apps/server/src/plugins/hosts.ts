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
import { asc, eq } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { hosts as hostsTable, type Host as HostRow } from '@workdeck/database';
import { ERROR_CODES, WORKDECK_API_VERSION } from '@workdeck/shared';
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
import { targetHostOf } from '../target/runner.js';
import { requireAuth } from './auth.js';

export interface HostsPluginOptions extends ServerDatabase {
  /** Live per-host connection status (probed, briefly cached). */
  hostStatus: HostStatusCache;
  /** Workdeck data dir (managed known_hosts lives there). */
  dataDir: string;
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
