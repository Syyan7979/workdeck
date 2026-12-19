/**
 * G5 Web Push: VAPID configuration, per-user subscriptions and delivery.
 *
 * - VAPID keys come from WORKDECK_VAPID_PUBLIC_KEY / WORKDECK_VAPID_PRIVATE_KEY
 *   (subject from WORKDECK_VAPID_SUBJECT, defaulting to a mailto address).
 *   Missing or invalid keys never fall back to fake keys: every push endpoint
 *   answers 503 PUSH_NOT_CONFIGURED and delivery is a no-op.
 * - Subscription keys (p256dh/auth) are validated, encrypted with AES-256-GCM
 *   under a key derived from the VAPID private key, and never returned by the
 *   API or written to logs.
 * - Delivery happens only for newly persisted activity rows, only when the
 *   user's push preference is enabled and an active subscription exists.
 *   A 404/410 from the push service revokes that subscription; other failures
 *   are logged without endpoint/credentials and never break ingestion/SSE.
 */
import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import type { Agent } from 'node:https';
import { and, desc, eq, isNull } from 'drizzle-orm';
import type { FastifyBaseLogger, FastifyPluginAsync, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { sendNotification } from 'web-push';
import {
  preferences as preferencesTable,
  projects as projectsTable,
  pushSubscriptions as pushSubscriptionsTable,
  type PushSubscription as PushSubscriptionRow,
} from '@workdeck/database';
import {
  ActivitySchema,
  ERROR_CODES,
  PushPublicKeySchema,
  PushSubscriptionBodySchema,
  PushSubscriptionListSchema,
  PushSubscriptionResponseSchema,
  WORKDECK_API_VERSION,
  type Activity,
  type PushSubscriptionBody,
  type PushSubscriptionRecord,
} from '@workdeck/shared';
import type { ServerDatabase } from '../db.js';
import { AppError } from '../errors.js';
import { requireAuth } from './auth.js';

const PREFIX = `/api/${WORKDECK_API_VERSION}/push`;
const ENCRYPTION_KEY_CONTEXT = 'workdeck:push-subscription-keys:v1';
const ENCRYPTION_AAD = Buffer.from('workdeck:push-subscription:v1', 'utf8');
const DEFAULT_TTL_SECONDS = 2419200; // web-push default: four weeks
const DEFAULT_TIMEOUT_MS = 10_000;

export interface VapidConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export interface VapidInput {
  publicKey?: string | undefined;
  privateKey?: string | undefined;
  subject?: string | undefined;
}

export const DEFAULT_VAPID_SUBJECT = 'mailto:workdeck@localhost';

export interface PushSubscriptionKeys {
  p256dh: string;
  auth: string;
}

export interface PushSendTarget {
  endpoint: string;
  keys: PushSubscriptionKeys;
}

/** Injectable Web Push transport; the default uses the real web-push library. */
export interface PushSender {
  send(target: PushSendTarget, payload: string): Promise<void>;
}

export interface WebPushSenderOptions {
  /** Socket timeout in milliseconds; default 10s. */
  timeoutMs?: number;
  /** Optional HTTPS agent (tests use a trusted local self-signed endpoint). */
  agent?: Agent;
}

export interface PushNotificationPayload {
  title: string;
  body: string;
  url: string;
  tag: string;
  projectId: string;
  terminalId: string | null;
  eventId: string;
  kind: string;
}

declare module 'fastify' {
  interface FastifyInstance {
    pushService: PushService;
  }
}

function decodeBase64Url(value: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const decoded = Buffer.from(value, 'base64url');
  // Reject non-canonical padding/trailing bits rather than accepting garbage.
  if (decoded.toString('base64url') !== value) return null;
  return decoded;
}

/** Validate VAPID key material without ever echoing key values to logs. */
export function resolveVapidConfig(input: VapidInput): VapidConfig | null {
  const publicKey = input.publicKey?.trim() ?? '';
  const privateKey = input.privateKey?.trim() ?? '';
  if (publicKey.length === 0 || privateKey.length === 0) return null;

  const subject = input.subject?.trim() || DEFAULT_VAPID_SUBJECT;
  try {
    const parsedSubject = new URL(subject);
    if (parsedSubject.protocol !== 'mailto:' && parsedSubject.protocol !== 'https:') return null;
  } catch {
    return null;
  }

  const publicBytes = decodeBase64Url(publicKey);
  const privateBytes = decodeBase64Url(privateKey);
  if (publicBytes === null || publicBytes.length !== 65) return null;
  if (privateBytes === null || privateBytes.length !== 32) return null;

  try {
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(privateBytes);
    const derivedPublic = ecdh.getPublicKey();
    if (derivedPublic.length !== publicBytes.length || !timingSafeEqual(derivedPublic, publicBytes)) {
      return null;
    }
  } catch {
    return null;
  }

  return { publicKey, privateKey, subject };
}

function deriveEncryptionKey(vapidPrivateKey: string): Buffer {
  return createHash('sha256')
    .update(ENCRYPTION_KEY_CONTEXT)
    .update('\0')
    .update(vapidPrivateKey)
    .digest();
}

export function encryptSubscriptionKeys(keys: PushSubscriptionKeys, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(ENCRYPTION_AAD);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify({ p256dh: keys.p256dh, auth: keys.auth }), 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${ciphertext.toString('base64url')}`;
}

export function decryptSubscriptionKeys(encrypted: string, key: Buffer): PushSubscriptionKeys | null {
  const parts = encrypted.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;
  const [, ivRaw, tagRaw, ciphertextRaw] = parts as [string, string, string, string];
  try {
    const iv = Buffer.from(ivRaw, 'base64url');
    const tag = Buffer.from(tagRaw, 'base64url');
    const ciphertext = Buffer.from(ciphertextRaw, 'base64url');
    if (iv.length !== 12 || tag.length !== 16) return null;
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(ENCRYPTION_AAD);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(plaintext) as { p256dh?: unknown; auth?: unknown };
    if (typeof parsed.p256dh !== 'string' || typeof parsed.auth !== 'string') return null;
    return { p256dh: parsed.p256dh, auth: parsed.auth };
  } catch {
    return null;
  }
}

/** Real Web Push sender backed by the web-push library. */
export function createWebPushSender(vapid: VapidConfig, options: WebPushSenderOptions = {}): PushSender {
  return {
    async send(target, payload) {
      await sendNotification(
        { endpoint: target.endpoint, keys: { p256dh: target.keys.p256dh, auth: target.keys.auth } },
        payload,
        {
          vapidDetails: {
            subject: vapid.subject,
            publicKey: vapid.publicKey,
            privateKey: vapid.privateKey,
          },
          TTL: DEFAULT_TTL_SECONDS,
          timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          ...(options.agent !== undefined ? { agent: options.agent } : {}),
        },
      );
    },
  };
}

/** Same-origin notification destination used by the service worker. */
export function buildNotificationUrl(
  activity: Pick<Activity, 'id' | 'projectId' | 'terminalId' | 'kind'>,
): string {
  const eventPart = `event=${encodeURIComponent(activity.id)}`;
  if (activity.kind === 'artifacts_available') {
    return `/projects/${activity.projectId}?artifact=${encodeURIComponent(activity.terminalId ?? 'all')}&${eventPart}`;
  }
  const terminalPart = activity.terminalId
    ? `terminal=${encodeURIComponent(activity.terminalId)}&`
    : '';
  return `/projects/${activity.projectId}?${terminalPart}${eventPart}`;
}

function safeText(value: string | null | undefined, maxLength: number): string {
  if (value === null || value === undefined) return '';
  const withoutControls = Array.from(value)
    .map((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code <= 0x1f || (code >= 0x7f && code <= 0x9f) ? ' ' : character;
    })
    .join('');
  const cleaned = withoutControls.replace(/\s+/g, ' ').trim();
  return Array.from(cleaned).slice(0, maxLength).join('');
}

export function buildNotificationPayload(
  activity: Activity,
  projectName: string | null,
): PushNotificationPayload {
  const detail = safeText(activity.detail, 200);
  const fallbackBody = safeText(projectName, 200) || safeText(activity.title, 200) || 'Workdeck activity';
  return {
    title: safeText(activity.title, 120) || 'Workdeck',
    body: detail || fallbackBody,
    url: buildNotificationUrl(activity),
    tag: activity.id,
    projectId: activity.projectId,
    terminalId: activity.terminalId ?? null,
    eventId: activity.id,
    kind: activity.kind,
  };
}

interface PushDeliveryOptions {
  vapid: VapidConfig | null;
  sender?: PushSender | undefined;
  logger: FastifyBaseLogger;
}

export class PushService {
  private readonly database: ServerDatabase;
  private readonly vapid: VapidConfig | null;
  private readonly sender: PushSender | null;
  private readonly logger: FastifyBaseLogger;
  private readonly encryptionKey: Buffer | null;
  private readonly pending = new Set<Promise<void>>();

  constructor(database: ServerDatabase, options: PushDeliveryOptions) {
    this.database = database;
    this.vapid = options.vapid;
    this.sender = options.vapid
      ? (options.sender ?? createWebPushSender(options.vapid))
      : null;
    this.logger = options.logger;
    this.encryptionKey = options.vapid
      ? deriveEncryptionKey(options.vapid.privateKey)
      : null;
  }

  get configured(): boolean {
    return this.vapid !== null && this.sender !== null && this.encryptionKey !== null;
  }

  requirePublicKey(): string {
    if (this.vapid === null) {
      throw new AppError(ERROR_CODES.PUSH_NOT_CONFIGURED, 'Web Push is not configured.');
    }
    return this.vapid.publicKey;
  }

  encryptKeys(keys: PushSubscriptionKeys): string {
    if (this.encryptionKey === null) {
      throw new AppError(ERROR_CODES.PUSH_NOT_CONFIGURED, 'Web Push is not configured.');
    }
    return encryptSubscriptionKeys(keys, this.encryptionKey);
  }

  decryptKeys(encrypted: string): PushSubscriptionKeys | null {
    if (this.encryptionKey === null) return null;
    return decryptSubscriptionKeys(encrypted, this.encryptionKey);
  }

  /** Trigger delivery for a freshly persisted activity; never throws. */
  notifyActivity(activity: Activity): void {
    if (!this.configured) return;
    const task = this.deliverActivity(activity).catch((error: unknown) => {
      this.logger.warn(
        { errorName: error instanceof Error ? error.name : 'UnknownError' },
        'push activity dispatch failed',
      );
    });
    this.pending.add(task);
    void task.finally(() => {
      this.pending.delete(task);
    });
  }

  /** Await all in-flight deliveries (used by tests and clean shutdown). */
  async flush(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.all([...this.pending]);
    }
  }

  private async deliverActivity(activity: Activity): Promise<void> {
    const parsedActivity = ActivitySchema.parse(activity);
    const enabledPreferences = this.database.db
      .select()
      .from(preferencesTable)
      .where(eq(preferencesTable.pushEnabled, 1))
      .all();
    if (enabledPreferences.length === 0) return;

    const project = this.database.db
      .select({ name: projectsTable.name })
      .from(projectsTable)
      .where(eq(projectsTable.id, parsedActivity.projectId))
      .get();
    const payload = JSON.stringify(buildNotificationPayload(parsedActivity, project?.name ?? null));

    for (const preference of enabledPreferences) {
      const subscriptions = this.database.db
        .select()
        .from(pushSubscriptionsTable)
        .where(
          and(
            eq(pushSubscriptionsTable.userId, preference.userId),
            isNull(pushSubscriptionsTable.revokedAt),
          ),
        )
        .all();
      for (const subscription of subscriptions) {
        await this.deliverToSubscription(subscription, payload);
      }
    }
  }

  private async deliverToSubscription(subscription: PushSubscriptionRow, payload: string): Promise<void> {
    const keys = subscription.keysEncrypted === null
      ? null
      : this.decryptKeys(subscription.keysEncrypted);
    if (keys === null || this.sender === null) {
      this.logger.warn(
        { subscriptionId: subscription.id },
        'push subscription keys unavailable; skipping delivery',
      );
      return;
    }

    try {
      await this.sender.send({ endpoint: subscription.endpoint, keys }, payload);
    } catch (error: unknown) {
      const statusCode = errorStatusCode(error);
      if (statusCode === 404 || statusCode === 410) {
        this.revokeSubscription(subscription.id);
        this.logger.warn(
          { subscriptionId: subscription.id, statusCode },
          'push subscription revoked after push service rejection',
        );
        return;
      }
      this.logger.warn(
        {
          subscriptionId: subscription.id,
          ...(statusCode === undefined ? {} : { statusCode }),
          errorName: error instanceof Error ? error.name : 'UnknownError',
        },
        'push delivery failed',
      );
    }
  }

  private revokeSubscription(subscriptionId: string): void {
    this.database.db
      .update(pushSubscriptionsTable)
      .set({ revokedAt: new Date().toISOString() })
      .where(
        and(
          eq(pushSubscriptionsTable.id, subscriptionId),
          isNull(pushSubscriptionsTable.revokedAt),
        ),
      )
      .run();
  }
}

function errorStatusCode(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  return typeof statusCode === 'number' ? statusCode : undefined;
}

function validationError(message: string, field?: string): AppError {
  return new AppError(ERROR_CODES.VALIDATION_ERROR, message, field === undefined ? {} : { field });
}

function validateWebPushKey(value: string | undefined, field: string, byteLength: number): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw validationError(`Push subscription ${field} is required.`, field);
  }
  const decoded = decodeBase64Url(value);
  if (decoded === null || decoded.length !== byteLength) {
    throw validationError(`Push subscription ${field} is invalid.`, field);
  }
  return value;
}

function validateSubscriptionBody(body: PushSubscriptionBody): {
  endpoint: string;
  keys: PushSubscriptionKeys;
} {
  if (body.endpoint.length > 2048) {
    throw validationError('Push subscription endpoint is too long.', 'endpoint');
  }
  let endpointUrl: URL;
  try {
    endpointUrl = new URL(body.endpoint);
  } catch {
    throw validationError('Push subscription endpoint must be a valid URL.', 'endpoint');
  }
  if (endpointUrl.protocol !== 'https:' || endpointUrl.hostname.length === 0) {
    throw validationError('Push subscription endpoint must use HTTPS.', 'endpoint');
  }
  return {
    endpoint: body.endpoint,
    keys: {
      p256dh: validateWebPushKey(body.keys['p256dh'], 'p256dh', 65),
      auth: validateWebPushKey(body.keys['auth'], 'auth', 16),
    },
  };
}

function toRecord(row: PushSubscriptionRow): PushSubscriptionRecord {
  return { id: row.id, endpoint: row.endpoint, createdAt: row.createdAt };
}

function sessionUserId(request: FastifyRequest): string {
  const userId = request.user;
  if (userId === null) {
    throw new AppError(ERROR_CODES.AUTH_REQUIRED, 'Authentication required.');
  }
  return userId;
}

export interface PushPluginOptions extends ServerDatabase {
  /** VAPID configuration; when absent, read WORKDECK_VAPID_* from env. */
  vapid?: VapidInput | undefined;
  /** Injectable transport for deterministic tests. */
  sender?: PushSender | undefined;
}

const plugin: FastifyPluginAsync<PushPluginOptions> = async (fastify, options) => {
  const vapidInput: VapidInput = options.vapid ?? {
    publicKey: process.env['WORKDECK_VAPID_PUBLIC_KEY'],
    privateKey: process.env['WORKDECK_VAPID_PRIVATE_KEY'],
    subject: process.env['WORKDECK_VAPID_SUBJECT'],
  };
  const vapid = resolveVapidConfig(vapidInput);
  if (
    vapid === null &&
    (Boolean(vapidInput.publicKey) || Boolean(vapidInput.privateKey) || Boolean(vapidInput.subject))
  ) {
    fastify.log.warn(
      'Web Push VAPID configuration is missing or invalid; push endpoints are disabled.',
    );
  }

  const service = new PushService(options, {
    vapid,
    ...(options.sender !== undefined ? { sender: options.sender } : {}),
    logger: fastify.log,
  });
  fastify.decorate('pushService', service);
  fastify.addHook('onClose', async () => {
    await service.flush();
  });

  const requireConfigured = (): void => {
    if (!service.configured) {
      throw new AppError(ERROR_CODES.PUSH_NOT_CONFIGURED, 'Web Push is not configured.');
    }
  };

  fastify.get(`${PREFIX}/public-key`, { preHandler: requireAuth }, async () => {
    requireConfigured();
    return PushPublicKeySchema.parse({ publicKey: service.requirePublicKey() });
  });

  fastify.get(`${PREFIX}/subscriptions`, { preHandler: requireAuth }, async (request) => {
    requireConfigured();
    const userId = sessionUserId(request);
    const rows = options.db
      .select()
      .from(pushSubscriptionsTable)
      .where(
        and(
          eq(pushSubscriptionsTable.userId, userId),
          isNull(pushSubscriptionsTable.revokedAt),
        ),
      )
      .orderBy(desc(pushSubscriptionsTable.createdAt), desc(pushSubscriptionsTable.id))
      .all();
    return PushSubscriptionListSchema.parse({ items: rows.map(toRecord) });
  });

  fastify.post(`${PREFIX}/subscriptions`, { preHandler: requireAuth }, async (request, reply) => {
    requireConfigured();
    const userId = sessionUserId(request);
    const parsed = PushSubscriptionBodySchema.safeParse(request.body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const field = firstIssue === undefined
        ? undefined
        : firstIssue.path.map(String).join('.') || undefined;
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid push subscription body.', {
        ...(field === undefined ? {} : { field }),
        details: parsed.error.flatten().fieldErrors,
      });
    }
    const subscription = validateSubscriptionBody(parsed.data);
    const encryptedKeys = service.encryptKeys(subscription.keys);

    const existing = options.db
      .select()
      .from(pushSubscriptionsTable)
      .where(eq(pushSubscriptionsTable.endpoint, subscription.endpoint))
      .get();
    if (existing !== undefined) {
      if (existing.userId !== userId) {
        throw new AppError(
          ERROR_CODES.FORBIDDEN,
          'Push subscription endpoint belongs to another user.',
        );
      }
      options.db
        .update(pushSubscriptionsTable)
        .set({ keysEncrypted: encryptedKeys, revokedAt: null })
        .where(eq(pushSubscriptionsTable.id, existing.id))
        .run();
      const updated = options.db
        .select()
        .from(pushSubscriptionsTable)
        .where(eq(pushSubscriptionsTable.id, existing.id))
        .get();
      if (updated === undefined) {
        throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Push subscription could not be read back.');
      }
      reply.code(201);
      return PushSubscriptionResponseSchema.parse(toRecord(updated));
    }

    const id = randomUUID();
    const now = new Date().toISOString();
    options.db
      .insert(pushSubscriptionsTable)
      .values({
        id,
        userId,
        endpoint: subscription.endpoint,
        keysEncrypted: encryptedKeys,
        createdAt: now,
        revokedAt: null,
      })
      .run();
    const saved = options.db
      .select()
      .from(pushSubscriptionsTable)
      .where(eq(pushSubscriptionsTable.id, id))
      .get();
    if (saved === undefined) {
      throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Push subscription could not be persisted.');
    }
    reply.code(201);
    return PushSubscriptionResponseSchema.parse(toRecord(saved));
  });

  fastify.delete(`${PREFIX}/subscriptions/:id`, { preHandler: requireAuth }, async (request, reply) => {
    requireConfigured();
    const userId = sessionUserId(request);
    const { id } = request.params as { id: string };
    const existing = options.db
      .select()
      .from(pushSubscriptionsTable)
      .where(eq(pushSubscriptionsTable.id, id))
      .get();
    if (existing === undefined || existing.userId !== userId) {
      throw new AppError(ERROR_CODES.PUSH_SUBSCRIPTION_NOT_FOUND, 'Push subscription not found.');
    }
    options.db
      .delete(pushSubscriptionsTable)
      .where(and(eq(pushSubscriptionsTable.id, id), eq(pushSubscriptionsTable.userId, userId)))
      .run();
    reply.code(204).send();
  });
};

export const pushPlugin = fp(plugin, { name: 'workdeck-push' });
