/**
 * G2 preferences: `GET/PATCH /api/v1/preferences` →
 * `{sounds, pushEnabled, version}`.
 *
 * A single default row (sounds on, push off, version 1) is bootstrapped for
 * the authenticated user on first access — there is no seed data in the
 * migration, so a fresh database reports honest defaults. PATCH carries the
 * optimistic `version`; a mismatch is 409 VERSION_CONFLICT and a success
 * bumps the version, so concurrent clients refresh before retrying.
 *
 * G5: enabling push requires at least one active push subscription for the
 * user (409 PUSH_SUBSCRIPTION_REQUIRED otherwise) and never bumps the version
 * on that rejection; disabling push is always allowed.
 */
import { and, eq, isNull } from 'drizzle-orm';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import {
  preferences as preferencesTable,
  pushSubscriptions as pushSubscriptionsTable,
  type Preference as PreferenceRow,
} from '@workdeck/database';
import { ERROR_CODES, PreferencesPatchSchema, WORKDECK_API_VERSION } from '@workdeck/shared';
import { AppError } from '../errors.js';
import type { ServerDatabase } from '../db.js';
import { requireAuth } from './auth.js';

/** Zod issue path → safe `field` for the error body. */
function validationField(issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey> }>): string | undefined {
  const first = issues[0];
  if (first === undefined) return undefined;
  return first.path.map(String).join('.') || undefined;
}

function toPreferencesDTO(row: PreferenceRow): { sounds: boolean; pushEnabled: boolean; version: number } {
  return { sounds: row.sounds === 1, pushEnabled: row.pushEnabled === 1, version: row.version };
}

/** Read-or-bootstrap the single preferences row for the session user. */
function ensurePreferencesRow(database: ServerDatabase, userId: string): PreferenceRow {
  const existing = database.db
    .select()
    .from(preferencesTable)
    .where(eq(preferencesTable.userId, userId))
    .get();
  if (existing !== undefined) return existing;

  const now = new Date().toISOString();
  database.db
    .insert(preferencesTable)
    .values({ userId, sounds: 1, pushEnabled: 0, updatedAt: now, version: 1 })
    .run();
  const created = database.db
    .select()
    .from(preferencesTable)
    .where(eq(preferencesTable.userId, userId))
    .get();
  if (created === undefined) {
    throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Preferences could not be persisted.');
  }
  return created;
}

function sessionUserId(request: FastifyRequest): string {
  const userId = request.user;
  if (userId === null) {
    // requireAuth has already validated the session; fail closed anyway.
    throw new AppError(ERROR_CODES.AUTH_REQUIRED, 'Authentication required.');
  }
  return userId;
}

export const preferencesPlugin: FastifyPluginAsync<ServerDatabase> = async (fastify, options) => {
  fastify.get(
    `/api/${WORKDECK_API_VERSION}/preferences`,
    { preHandler: requireAuth },
    async (request) => toPreferencesDTO(ensurePreferencesRow(options, sessionUserId(request))),
  );

  fastify.patch(
    `/api/${WORKDECK_API_VERSION}/preferences`,
    { preHandler: requireAuth },
    async (request) => {
      const userId = sessionUserId(request);
      const parsed = PreferencesPatchSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid preferences patch body.', {
          field: validationField(parsed.error.issues),
          details: parsed.error.flatten().fieldErrors,
        });
      }
      const body = parsed.data;

      const current = ensurePreferencesRow(options, userId);
      if (body.version !== current.version) {
        throw new AppError(
          ERROR_CODES.VERSION_CONFLICT,
          'Preferences were changed by another client; refresh and retry.',
          { details: { currentVersion: current.version } },
        );
      }

      if (body.pushEnabled === true) {
        const activeSubscription = options.db
          .select({ id: pushSubscriptionsTable.id })
          .from(pushSubscriptionsTable)
          .where(
            and(
              eq(pushSubscriptionsTable.userId, userId),
              isNull(pushSubscriptionsTable.revokedAt),
            ),
          )
          .get();
        if (activeSubscription === undefined) {
          throw new AppError(
            ERROR_CODES.PUSH_SUBSCRIPTION_REQUIRED,
            'Enable push notifications only after registering a push subscription.',
          );
        }
      }

      const now = new Date().toISOString();
      options.db
        .update(preferencesTable)
        .set({
          ...(body.sounds !== undefined ? { sounds: body.sounds ? 1 : 0 } : {}),
          ...(body.pushEnabled !== undefined ? { pushEnabled: body.pushEnabled ? 1 : 0 } : {}),
          version: current.version + 1,
          updatedAt: now,
        })
        .where(eq(preferencesTable.userId, userId))
        .run();

      const updated = options.db
        .select()
        .from(preferencesTable)
        .where(eq(preferencesTable.userId, userId))
        .get();
      if (updated === undefined) {
        throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Preferences could not be read back.');
      }
      return toPreferencesDTO(updated);
    },
  );
};
