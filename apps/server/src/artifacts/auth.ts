/**
 * Scoped registration authorization for Workdeck-launched terminal contexts.
 *
 * The artifact CLI runs inside a terminal shell; it must never be able to
 * claim a project/terminal/host in its request body. The server therefore
 * issues a short-lived, opaque bearer token bound to one persisted
 * (host, project, terminal) identity. Tokens live in this server-side registry
 * only: issuing one is a server operation (wired by the terminal manager in a
 * later round), validation derives every identity field from the registry +
 * current database rows, and stale/revoked/deleted identities fail closed.
 *
 * Request header accepted by the registration route: any of
 * `Authorization: Bearer <token>`, `X-Workdeck-Artifact-Token`,
 * `X-Workdeck-Registration-Token` or `X-Artifact-Token`.
 */
import { randomBytes } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { projects as projectsTable, terminals as terminalsTable } from '@workdeck/database';
import { AppError } from '../errors.js';
import type { ServerDatabase } from '../db.js';

export const DEFAULT_ARTIFACT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

export interface IssueArtifactRegistrationInput {
  terminalId: string;
  /** Optional claimed project; must match the terminal's real project. */
  projectId?: string;
  /** Optional claimed host; must match the project's real host. */
  hostId?: string;
  ttlMs?: number;
  /** Alias for ttlMs. */
  expiresInMs?: number;
}

export interface IssuedArtifactRegistrationToken {
  token: string;
  projectId: string;
  terminalId: string;
  hostId: string;
  issuedAt: string;
  expiresAt: string;
}

export interface ArtifactRegistrationContext {
  token: string;
  projectId: string;
  terminalId: string;
  hostId: string;
  issuedAt: string;
  expiresAt: string;
}

export interface ArtifactRegistrationService {
  /** Issue a scoped token for a real persisted terminal. */
  issueToken(input: IssueArtifactRegistrationInput): IssuedArtifactRegistrationToken;
  /** Validate token + current terminal/project/host identity; null if stale. */
  validateToken(token: string): ArtifactRegistrationContext | null;
  revokeToken(token: string): void;
  revokeTerminal(terminalId: string): void;
  /** Common aliases for terminal-manager round-2 wiring. */
  issue(input: IssueArtifactRegistrationInput): IssuedArtifactRegistrationToken;
  validate(token: string): ArtifactRegistrationContext | null;
  revoke(token: string): void;
}

interface StoredToken {
  token: string;
  projectId: string;
  terminalId: string;
  hostId: string;
  issuedAtMs: number;
  expiresAtMs: number;
}

export function createArtifactRegistrationService(database: ServerDatabase): ArtifactRegistrationService {
  const tokens = new Map<string, StoredToken>();

  function expire(now: number): void {
    for (const [key, record] of tokens) {
      if (record.expiresAtMs <= now) tokens.delete(key);
    }
  }

  const service: ArtifactRegistrationService = {
    issueToken(input) {
      const now = Date.now();
      expire(now);
      const terminal = database.db
        .select()
        .from(terminalsTable)
        .where(eq(terminalsTable.id, input.terminalId))
        .get();
      if (terminal === undefined) {
        throw new AppError('TERMINAL_NOT_FOUND', 'Terminal not found.');
      }
      const project = database.db
        .select()
        .from(projectsTable)
        .where(eq(projectsTable.id, terminal.projectId))
        .get();
      if (project === undefined) {
        throw new AppError('PROJECT_NOT_FOUND', 'Project not found.');
      }
      if (input.projectId !== undefined && input.projectId !== project.id) {
        throw new AppError('FORBIDDEN', 'Registration token scope does not match the terminal project.');
      }
      if (input.hostId !== undefined && input.hostId !== project.hostId) {
        throw new AppError('FORBIDDEN', 'Registration token scope does not match the project host.');
      }
      const requestedTtl = input.ttlMs ?? input.expiresInMs;
      const ttlMs =
        requestedTtl !== undefined && Number.isFinite(requestedTtl) && requestedTtl > 0
          ? requestedTtl
          : DEFAULT_ARTIFACT_TOKEN_TTL_MS;
      const token = randomBytes(32).toString('base64url');
      const record: StoredToken = {
        token,
        projectId: project.id,
        terminalId: terminal.id,
        hostId: project.hostId,
        issuedAtMs: now,
        expiresAtMs: now + ttlMs,
      };
      tokens.set(token, record);
      return {
        token,
        projectId: record.projectId,
        terminalId: record.terminalId,
        hostId: record.hostId,
        issuedAt: new Date(record.issuedAtMs).toISOString(),
        expiresAt: new Date(record.expiresAtMs).toISOString(),
      };
    },

    validateToken(token) {
      if (typeof token !== 'string' || token === '') return null;
      const record = tokens.get(token);
      if (record === undefined) return null;
      const now = Date.now();
      if (record.expiresAtMs <= now) {
        tokens.delete(token);
        return null;
      }
      // Revalidate the bound terminal/project/host on every request: deleting
      // a terminal/project or moving the project row invalidates the token.
      const terminal = database.db
        .select()
        .from(terminalsTable)
        .where(eq(terminalsTable.id, record.terminalId))
        .get();
      if (terminal === undefined || terminal.projectId !== record.projectId) {
        tokens.delete(token);
        return null;
      }
      const project = database.db
        .select()
        .from(projectsTable)
        .where(and(eq(projectsTable.id, record.projectId), eq(projectsTable.id, terminal.projectId)))
        .get();
      if (project === undefined || project.hostId !== record.hostId) {
        tokens.delete(token);
        return null;
      }
      return {
        token,
        projectId: project.id,
        terminalId: terminal.id,
        hostId: project.hostId,
        issuedAt: new Date(record.issuedAtMs).toISOString(),
        expiresAt: new Date(record.expiresAtMs).toISOString(),
      };
    },

    revokeToken(token) {
      tokens.delete(token);
    },

    revokeTerminal(terminalId) {
      for (const [key, record] of tokens) {
        if (record.terminalId === terminalId) tokens.delete(key);
      }
    },
    issue(input) {
      return service.issueToken(input);
    },
    validate(token) {
      return service.validateToken(token);
    },
    revoke(token) {
      service.revokeToken(token);
    },
  };
  return service;
}

declare module 'fastify' {
  interface FastifyInstance {
    artifactRegistration: ArtifactRegistrationService;
  }
}

export function readArtifactRegistrationToken(
  headers: Record<string, string | string[] | undefined>,
): string | null {
  const authorization = headers['authorization'];
  const authValue = Array.isArray(authorization) ? authorization[0] : authorization;
  if (typeof authValue === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authValue.trim());
    if (match !== null && match[1] !== undefined && match[1].trim() !== '') return match[1].trim();
  }
  for (const name of [
    'x-workdeck-artifact-token',
    'x-workdeck-artifact-registration-token',
    'x-workdeck-registration-token',
    'x-workdeck-terminal-token',
    'x-artifact-registration-token',
    'x-artifact-token',
    'x-terminal-registration-token',
    'x-registration-token',
  ]) {
    const raw = headers[name];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return null;
}
