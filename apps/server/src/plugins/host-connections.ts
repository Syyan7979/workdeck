/**
 * G3 draft host-connections (API-CONTRACTS.md § Auth and host browsing):
 *
 * - `POST /api/v1/host-connections` — local drafts are immediately ready
 *   and bound to the local host row; ssh drafts keyscan the target BEFORE
 *   any ssh connect and answer with the host-key fingerprint challenge.
 * - `POST /api/v1/host-connections/:id/challenges/:challengeId` —
 *   fingerprint acceptance (trust is granted only here), host_key_changed
 *   re-acceptance, or the ephemeral response to a password / key
 *   passphrase prompt. Challenges are one-use; rejections fail the draft.
 * - `DELETE /api/v1/host-connections/:id` — 204 cancel/expire.
 * - `GET  /api/v1/host-connections/:id/directories?path=` and
 *   `POST /api/v1/host-connections/:id/probe-directory` — the target
 *   filesystem through the runner, READY drafts only (anything else is an
 *   honest 409/422).
 *
 * Drafts are per-authenticated-user and every mutation is CSRF-protected
 * through the central auth hook, like all state-changing routes.
 */
import path from 'node:path';
import type { FastifyPluginAsync } from 'fastify';
import { ERROR_CODES, WORKDECK_API_VERSION } from '@workdeck/shared';
import type { Host as HostRow } from '@workdeck/database';
import { AppError } from '../errors.js';
import type { ServerDatabase } from '../db.js';
import {
  HOST_AUTH_KINDS,
  type HostAuthKind,
  type HostDraftSnapshot,
} from '../target/connection-drafts.js';
import type { HostConnectionStore } from '../target/connection-drafts.js';
import {
  expandHomeWith,
  listTargetDirectories,
  probeTargetDirectory,
} from '../target/fsops.js';
import { probeGitOnTarget } from '../target/git.js';
import type { TargetHost } from '../target/runner.js';
import { HostStatusCache } from '../target/status.js';
import { requireAuth } from './auth.js';

export interface HostConnectionsPluginOptions extends ServerDatabase {
  /** Shared draft store (also consulted by the project-create flow). */
  drafts: HostConnectionStore;
  /** Live per-host connection status invalidated on reconnect start. */
  hostStatus?: HostStatusCache;
  /** Workdeck data dir (managed known_hosts lives there). */
  dataDir: string;
}

interface CreateDraftBody {
  kind?: unknown;
  hostname?: unknown;
  port?: unknown;
  username?: unknown;
  authKind?: unknown;
}

function parseCreateDraftBody(body: unknown): {
  kind: 'local' | 'ssh';
  hostname?: string;
  port?: number;
  username?: string;
  authKind?: HostAuthKind;
} {
  if (typeof body !== 'object' || body === null) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'A JSON body is required.', {});
  }
  const raw = body as CreateDraftBody;
  if (raw.kind !== 'local' && raw.kind !== 'ssh') {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'kind must be local or ssh.', {
      field: 'kind',
    });
  }
  const input: {
    kind: 'local' | 'ssh';
    hostname?: string;
    port?: number;
    username?: string;
    authKind?: HostAuthKind;
  } = { kind: raw.kind };
  if (raw.hostname !== undefined) {
    if (typeof raw.hostname !== 'string' || raw.hostname.length === 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'hostname must be a non-empty string.', {
        field: 'hostname',
      });
    }
    input.hostname = raw.hostname;
  }
  if (raw.port !== undefined) {
    if (typeof raw.port !== 'number' || !Number.isSafeInteger(raw.port)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'port must be an integer.', {
        field: 'port',
      });
    }
    input.port = raw.port;
  }
  if (raw.username !== undefined) {
    if (typeof raw.username !== 'string' || raw.username.length === 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'username must be a non-empty string.', {
        field: 'username',
      });
    }
    input.username = raw.username;
  }
  if (raw.authKind !== undefined) {
    if (typeof raw.authKind !== 'string' || !HOST_AUTH_KINDS.includes(raw.authKind as HostAuthKind)) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'authKind must be one of config, key, agent or password.',
        { field: 'authKind' },
      );
    }
    input.authKind = raw.authKind as HostAuthKind;
  }
  return input;
}

function parseAnswerBody(body: unknown): { accepted: boolean; value?: string } {
  if (typeof body !== 'object' || body === null) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'A JSON body is required.', {});
  }
  const raw = body as { accepted?: unknown; value?: unknown };
  if (typeof raw.accepted !== 'boolean') {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'accepted must be a boolean.', {
      field: 'accepted',
    });
  }
  const input: { accepted: boolean; value?: string } = { accepted: raw.accepted };
  if (raw.value !== undefined) {
    if (typeof raw.value !== 'string') {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'value must be a string.', {
        field: 'value',
      });
    }
    input.value = raw.value;
  }
  return input;
}

/** Resolve the requested browse/probe path like the local G2 endpoints. */
function resolveRequestedPath(
  raw: string | undefined,
  home: string,
): { requested: string; empty: boolean } {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (trimmed === '') return { requested: home, empty: true };
  const requested = expandHomeWith(trimmed, home);
  if (!path.isAbsolute(requested)) {
    throw new AppError(
      ERROR_CODES.INVALID_PATH,
      'path must be absolute (or empty for the home directory).',
      { field: 'path' },
    );
  }
  return { requested, empty: false };
}

/** Ready-draft browse/probe is an explicit connection flow, not host work. */
function draftTargetHostOf(row: HostRow): TargetHost {
  return {
    kind: row.kind as 'local' | 'ssh',
    hostname: row.hostname ?? null,
    port: row.port ?? null,
    username: row.username ?? null,
    ...(row.authKind !== undefined ? { authKind: row.authKind } : {}),
  };
}

export const hostConnectionsPlugin: FastifyPluginAsync<HostConnectionsPluginOptions> = async (
  fastify,
  options,
) => {
  const apiPrefix = `/api/${WORKDECK_API_VERSION}`;
  const drafts = options.drafts;

  function draftResponse(snapshot: HostDraftSnapshot): HostDraftSnapshot {
    return snapshot;
  }

  // -------------------------------------------------------------------------
  // POST /host-connections — create a draft
  // -------------------------------------------------------------------------

  fastify.post(`${apiPrefix}/host-connections`, { preHandler: requireAuth }, async (request) => {
    const input = parseCreateDraftBody(request.body);
    return draftResponse(await drafts.createDraft(request.user ?? '', input));
  });

  // -------------------------------------------------------------------------
  // POST /hosts/:id/reconnect — reconnect an EXISTING persisted ssh host
  // -------------------------------------------------------------------------
  // No request body: the target identity comes exclusively from the stored
  // host row (never client-supplied). The draft is bound to the authenticated
  // user + exact row id and reuses the existing challenge/answer, cancel and
  // ready-draft browse/probe endpoints.

  fastify.post(
    `${apiPrefix}/hosts/:id/reconnect`,
    { preHandler: requireAuth },
    async (request) => {
      const { id } = request.params as { id: string };
      // Reconnect starts: never serve the previous cached status.
      options.hostStatus?.invalidate(id);
      return draftResponse(await drafts.createReconnectDraft(request.user ?? '', id));
    },
  );

  // -------------------------------------------------------------------------
  // POST /host-connections/:id/challenges/:challengeId
  // -------------------------------------------------------------------------

  fastify.post(
    `${apiPrefix}/host-connections/:id/challenges/:challengeId`,
    { preHandler: requireAuth },
    async (request) => {
      const { id, challengeId } = request.params as { id: string; challengeId: string };
      const input = parseAnswerBody(request.body);
      return draftResponse(
        await drafts.answerChallenge(request.user ?? '', id, challengeId, input),
      );
    },
  );

  // -------------------------------------------------------------------------
  // DELETE /host-connections/:id — cancel/expire
  // -------------------------------------------------------------------------

  fastify.delete(`${apiPrefix}/host-connections/:id`, { preHandler: requireAuth }, async (
    request,
    reply,
  ) => {
    const { id } = request.params as { id: string };
    if (!drafts.deleteDraft(request.user ?? '', id)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Host connection draft not found.', {
        status: 404,
        field: 'connectionId',
      });
    }
    reply.code(204).send();
  });

  // -------------------------------------------------------------------------
  // Draft-scoped browse + probe (READY drafts only)
  // -------------------------------------------------------------------------

  function requireReadyDraft(userId: string, connectionId: string) {
    const state = drafts.findDraftState(userId, connectionId);
    if (state === null) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Host connection draft not found.', {
        status: 404,
        field: 'connectionId',
      });
    }
    if (state !== 'ready') {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        state === 'challenges'
          ? 'Host connection draft is not ready: answer its pending challenges first.'
          : 'Host connection draft is no longer usable; start a new one.',
        { status: 422, field: 'connectionId' },
      );
    }
    return drafts.getReadyDraft(userId, connectionId)!;
  }

  fastify.get(
    `${apiPrefix}/host-connections/:id/directories`,
    { preHandler: requireAuth },
    async (request) => {
      const { id } = request.params as { id: string };
      const ready = requireReadyDraft(request.user ?? '', id);
      const home = ready.homePath ?? (await drafts.resolveDraftHome(request.user ?? '', id));

      const query = request.query as { path?: string | string[] };
      const rawQuery = Array.isArray(query.path) ? query.path[0] : query.path;
      // Empty path lists the target's home directory.
      const { requested } = resolveRequestedPath(rawQuery, home);

      return listTargetDirectories(draftTargetHostOf(ready.hostRow), options.dataDir, home, requested);
    },
  );

  fastify.post(
    `${apiPrefix}/host-connections/:id/probe-directory`,
    { preHandler: requireAuth },
    async (request) => {
      const { id } = request.params as { id: string };
      const ready = requireReadyDraft(request.user ?? '', id);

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
      const home = ready.homePath ?? (await drafts.resolveDraftHome(request.user ?? '', id));
      const { requested } = resolveRequestedPath(body.path.trim(), home);

      const probe = await probeTargetDirectory(draftTargetHostOf(ready.hostRow), options.dataDir, requested);
      if (!probe.accessible) {
        return {
          canonicalPath: probe.canonicalPath,
          accessible: false,
          git: { available: false, isRepo: false, currentBranch: null, head: null },
        };
      }
      const git = await probeGitOnTarget(draftTargetHostOf(ready.hostRow), options.dataDir, probe.canonicalPath);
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
