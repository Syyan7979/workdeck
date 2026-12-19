/**
 * G2 hosts: `GET /api/v1/hosts` (the persistent local row) plus the local
 * directory browse and pre-creation probe used by the project wizard.
 *
 * `GET /hosts/:id/directories?path=` lists DIRECTORIES ONLY under a
 * realpath-canonicalized path: an unreadable subdir is flagged
 * `accessible:false` instead of failing the whole listing; entries are
 * sorted by name; `~` expands to the backend home (homePath comes from
 * os.homedir()); a missing target is 404 DIRECTORY_NOT_FOUND, a relative
 * or non-directory path is 400 INVALID_PATH. LOCAL host only — an `ssh`
 * kind host gets an honest 422 not-yet answer, never a fake listing.
 *
 * `POST /hosts/:id/probe-directory {path}` is the local pre-creation
 * probe: canonical path + accessibility + the real cheap git state of the
 * directory (same probe the project create flow uses).
 *
 * NOTE: the reference's host-connection draft flow
 * (POST /host-connections, challenges, and the /host-connections/:id/
 * directories + probe-directory variants) arrives in G3 together with SSH;
 * G2 deliberately exposes only the persisted-host forms above.
 */
import fs from 'node:fs/promises';
import { constants as fsConstants, type Dirent } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { hosts as hostsTable, type Host as HostRow } from '@workdeck/database';
import { ERROR_CODES, WORKDECK_API_VERSION } from '@workdeck/shared';
import { AppError } from '../errors.js';
import type { ServerDatabase } from '../db.js';
import { toHostDTO } from '../serialize.js';
import { requireAuth } from './auth.js';
import { probeGit } from './projects.js';

/** One directories-only listing entry. */
interface DirectoryEntry {
  name: string;
  path: string;
  isDirectory: true;
  accessible: boolean;
}

/** Expand `~` / `~/rest` to the backend home; anything else is unchanged. */
function expandHome(input: string): string {
  if (input === '~') return os.homedir();
  if (input.startsWith('~/')) return path.join(os.homedir(), input.slice(2));
  return input;
}

export const hostsPlugin: FastifyPluginAsync<ServerDatabase> = async (fastify, options) => {
  const apiPrefix = `/api/${WORKDECK_API_VERSION}`;

  /**
   * The browsable host must be the persisted LOCAL row. An `ssh` kind host
   * is an honest 422 not-yet (G3); an unknown id is a validation failure —
   * in G2 the only host that exists is the local one.
   */
  function requireBrowsableHost(hostId: string): HostRow {
    const row = options.db.select().from(hostsTable).where(eq(hostsTable.id, hostId)).get();
    if (row === undefined) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'Host not available in this release; only the local host is supported.',
        { field: 'hostId' },
      );
    }
    if (row.kind !== 'local') {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'SSH host browsing is not supported in this release; it arrives in G3.',
        { field: 'hostId', status: 422 },
      );
    }
    return row;
  }

  fastify.get(`/api/${WORKDECK_API_VERSION}/hosts`, { preHandler: requireAuth }, async () => [
    toHostDTO(options.localHost, 'connected'),
  ]);

  // -------------------------------------------------------------------------
  // GET /hosts/:id/directories?path=... — directories-only listing
  // -------------------------------------------------------------------------

  fastify.get(
    `${apiPrefix}/hosts/:id/directories`,
    { preHandler: requireAuth },
    async (request) => {
      const { id } = request.params as { id: string };
      requireBrowsableHost(id);

      const query = request.query as { path?: string | string[] };
      const rawQuery = Array.isArray(query.path) ? query.path[0] : query.path;
      const raw = typeof rawQuery === 'string' ? rawQuery.trim() : '';
      // Empty path lists the backend home directory.
      const requested = raw === '' ? os.homedir() : expandHome(raw);
      if (!path.isAbsolute(requested)) {
        throw new AppError(ERROR_CODES.INVALID_PATH, 'path must be absolute (or empty for the home directory).', {
          field: 'path',
        });
      }

      let stat: Awaited<ReturnType<typeof fs.stat>>;
      try {
        stat = await fs.stat(requested);
      } catch {
        throw new AppError(ERROR_CODES.DIRECTORY_NOT_FOUND, 'path does not exist on the host.', {
          field: 'path',
        });
      }
      if (!stat.isDirectory()) {
        throw new AppError(ERROR_CODES.INVALID_PATH, 'path is not a directory.', { field: 'path' });
      }
      const canonicalPath = await fs.realpath(requested); // stat succeeded ⇒ realpath resolves

      let dirents: Dirent[];
      try {
        dirents = await fs.readdir(canonicalPath, { withFileTypes: true });
      } catch {
        throw new AppError(ERROR_CODES.INVALID_PATH, 'directory is not readable.', {
          field: 'path',
        });
      }

      const entries: DirectoryEntry[] = [];
      for (const dirent of dirents) {
        const entryPath = path.join(canonicalPath, dirent.name);
        let isDirectory: boolean;
        try {
          // Follows symlinks: a link to a directory is a browsable entry.
          isDirectory = (await fs.stat(entryPath)).isDirectory();
        } catch {
          // Broken symlink or unreadable target: not a browsable directory.
          continue;
        }
        if (!isDirectory) continue;
        let accessible = true;
        try {
          await fs.access(entryPath, fsConstants.R_OK);
        } catch {
          // Inaccessible entries are flagged, never fatal for the listing.
          accessible = false;
        }
        entries.push({ name: dirent.name, path: entryPath, isDirectory: true, accessible });
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

      // G2 returns the full listing; nextCursor appears if a later gate
      // bounds the entry count.
      return {
        canonicalPath,
        parentPath: path.dirname(canonicalPath),
        homePath: os.homedir(),
        entries,
      };
    },
  );

  // -------------------------------------------------------------------------
  // POST /hosts/:id/probe-directory — local pre-creation probe
  // -------------------------------------------------------------------------

  fastify.post(
    `${apiPrefix}/hosts/:id/probe-directory`,
    { preHandler: requireAuth },
    async (request) => {
      const { id } = request.params as { id: string };
      requireBrowsableHost(id);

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
      const requested = expandHome(body.path.trim());
      if (!path.isAbsolute(requested)) {
        throw new AppError(ERROR_CODES.INVALID_PATH, 'path must be absolute.', { field: 'path' });
      }

      // Inaccessible targets are reported honestly (accessible:false with
      // a best-effort canonical form), never as an error.
      let accessible = false;
      let canonicalPath = path.resolve(requested);
      try {
        const stat = await fs.stat(requested);
        if (stat.isDirectory()) {
          await fs.access(requested, fsConstants.R_OK);
          canonicalPath = await fs.realpath(requested);
          accessible = true;
        }
      } catch {
        accessible = false;
      }

      if (!accessible) {
        return {
          canonicalPath,
          accessible,
          git: { available: false, isRepo: false, currentBranch: null, head: null },
        };
      }
      const git = await probeGit(canonicalPath);
      return {
        canonicalPath,
        accessible,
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
