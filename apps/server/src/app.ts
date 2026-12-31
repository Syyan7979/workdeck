/**
 * Fastify application factory.
 *
 * Boot order: error handler → SQLite bootstrap (migrations + local host row)
 * → boot reconcile (probe tmux reality for every desired-running terminal)
 * → cookie → auth (session/CSRF/rate-limit hooks at root scope) → domain
 * plugins (push, activity, artifacts, hosts, projects, terminal REST +
 * lifecycle, operations, preferences). The terminal byte-stream WSS plugin
 * attaches separately (G1 tmux manager).
 */
import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance, type FastifyLoggerOptions } from 'fastify';

/**
 * Reverse-proxy trust setting, mirroring Fastify's own option shape: `true`
 * trusts every peer (only safe when the port is reachable solely through the
 * proxy), a string is a comma-separated IP/CIDR list of trusted proxy
 * addresses, and a function is a custom trust predicate.
 */
export type TrustProxyOption = boolean | string | string[] | ((address: string, hop: number) => boolean);
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { WORKDECK_API_VERSION } from '@workdeck/shared';
import { resolveDbPath } from '@workdeck/database';
import { globalErrorHandler } from './errors.js';
import { bootstrapDatabase } from './db.js';
import { authPlugin, type AuthPluginOptions } from './plugins/auth.js';
import { hostsPlugin } from './plugins/hosts.js';
import { operationsPlugin } from './plugins/operations.js';
import { preferencesPlugin } from './plugins/preferences.js';
import { projectsPlugin } from './plugins/projects.js';
import { terminalsPlugin } from './plugins/terminals.js';
import { registerAttachTicketRoute } from './terminal/attachments.js';
import { TmuxManager, resolveDataDir } from './terminal/manager.js';
import { reconcileTerminalProcesses } from './terminal/observe.js';
import { registerTerminalStream } from './terminal/stream.js';
import { hostConnectionsPlugin } from './plugins/host-connections.js';
import { HostConnectionStore } from './target/connection-drafts.js';
import { HostStatusCache } from './target/status.js';
import { activityPlugin } from './plugins/activity.js';
import { artifactsPlugin } from './plugins/artifacts.js';
import { pushPlugin, type PushSender, type VapidInput } from './plugins/push.js';
import type { ArtifactLimits } from './artifacts/registry.js';
import { HostAttachmentRegistry } from './terminal/host-attachment-registry.js';

export interface CreateAppOptions {
  logger?: boolean | FastifyLoggerOptions;
  /** SQLite file; defaults to WORKDECK_DB_PATH / ${WORKDECK_DATA_DIR}/workdeck.sqlite. */
  dbPath?: string;
  /** Session cookie HMAC secret; defaults to WORKDECK_SESSION_SECRET. */
  sessionSecret?: string;
  /** First-run bootstrap password; defaults to WORKDECK_INITIAL_PASSWORD. */
  initialPassword?: string;
  /** Global per-IP rate limit per minute; defaults to 30 (production) or WORKDECK_RATE_LIMIT_MAX. */
  rateLimitMax?: number;
  /** Workdeck data dir (tmux.conf); defaults to WORKDECK_DATA_DIR (./data). */
  dataDir?: string;
  /** Host-connection draft lifetime; defaults to ~10 minutes. */
  draftTtlMs?: number;
  /** Live status cache TTL for ssh hosts; defaults to 10 seconds. */
  statusTtlMs?: number;
  /** Periodic artifact discovery poll interval; defaults to 30s (0 disables). */
  artifactPollMs?: number;
  /** Optional bounded artifact limits (tests/small deployments). */
  artifactLimits?: Partial<ArtifactLimits>;
  /** G5 Web Push VAPID config; defaults to WORKDECK_VAPID_* env. Missing/invalid disables push (503). */
  vapid?: VapidInput;
  /** Injectable Web Push transport for deterministic tests; defaults to real web-push. */
  pushSender?: PushSender;
  /**
   * G6 reverse-proxy deployment: honor X-Forwarded-For/Proto/Host for
   * request.ip/protocol/host. Defaults to WORKDECK_TRUST_PROXY; unset means
   * the local-safe default — spoofable forwarded headers are ignored.
   */
  trustProxy?: TrustProxyOption;
  /**
   * Set `Secure` on the session cookie, the CSRF cookie and the logout
   * clear-cookie. Defaults to WORKDECK_COOKIE_SECURE; unset keeps plain-HTTP
   * loopback logins working (browsers drop Secure cookies over http).
   */
  cookieSecure?: boolean;
  /** Built web app directory; defaults to apps/web/dist. */
  webDist?: string;
}

const FALSY_TRUST_PROXY = new Set(['', 'false', '0']);

/**
 * Resolve the proxy trust setting from WORKDECK_TRUST_PROXY. `true`/`1`
 * trusts every peer; any other non-empty value is passed straight to Fastify
 * as a comma-separated IP/CIDR list, so X-Forwarded-* headers are honored
 * only when the direct connection comes from one of those addresses.
 * Unset/`false`/`0` keeps the default: forwarded headers stay ignored.
 */
export function resolveTrustProxyFromEnv(raw: string | undefined): TrustProxyOption | false {
  const value = (raw ?? '').trim();
  if (FALSY_TRUST_PROXY.has(value.toLowerCase())) return false;
  const normalized = value.toLowerCase();
  if (normalized === 'true' || value === '1') return true;
  return value;
}

/**
 * Resolve the cookie `Secure` flag from WORKDECK_COOKIE_SECURE: `true`/`1`
 * (or an `https://` public origin) enables it; anything else stays off so
 * local plain-HTTP logins keep working.
 */
export function resolveCookieSecureFromEnv(raw: string | undefined): boolean {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === 'true' || value === '1' || value === 'yes' || value === 'on') return true;
  return value.startsWith('https://');
}

export async function createApp(options: CreateAppOptions = {}): Promise<FastifyInstance> {
  // G6 reverse-proxy deployment knobs. Local default: no forwarded header is
  // trusted and cookies stay non-Secure. When a proxy is trusted, Fastify
  // derives request.ip/protocol/host from X-Forwarded-For/Proto/Host (only
  // from the trusted addresses), so per-IP rate limits and same-origin SSE
  // checks keep working through the tailnet HTTPS front.
  const trustProxy = options.trustProxy ?? resolveTrustProxyFromEnv(process.env['WORKDECK_TRUST_PROXY']);
  const cookieSecure = options.cookieSecure ?? resolveCookieSecureFromEnv(process.env['WORKDECK_COOKIE_SECURE']);
  const app = Fastify({
    logger:
      options.logger !== undefined ? options.logger : { level: process.env['WORKDECK_LOG_LEVEL'] ?? 'info' },
    ...(trustProxy === false ? {} : { trustProxy }),
  });

  app.setErrorHandler(globalErrorHandler);

  // DB bootstrap: migrations first, then the persistent local host row.
  const database = bootstrapDatabase(options.dbPath ?? resolveDbPath());
  const hostAttachments = new HostAttachmentRegistry();
  app.addHook('onClose', async () => {
    database.sqlite.close();
  });

  // One shared tmux manager (Workdeck's own -L sockets) for the lifecycle
  // endpoints and the byte-stream relay.
  const dataDir = options.dataDir ?? resolveDataDir();
  const manager = new TmuxManager(dataDir);
  app.addHook('onClose', async () => {
    await manager.dispose();
  });

  // G3 SSH: the draft host-connection store (in-memory, per-user, expiring)
  // and the live per-host status cache shared by hosts/projects/drafts.
  const hostStatus = new HostStatusCache(
    options.statusTtlMs !== undefined ? { ttlMs: options.statusTtlMs } : {},
  );
  const hostDrafts = new HostConnectionStore({
    ...database,
    dataDir,
    hostStatus,
    ...(options.draftTtlMs !== undefined ? { ttlMs: options.draftTtlMs } : {}),
  });
  app.addHook('onClose', async () => {
    hostDrafts.dispose();
  });

  // Boot reconcile (G2): the DB stores intent; tmux holds reality. For
  // every desired-running terminal probe the real session and record
  // running|stopped from the host — cheap (one has-session per terminal,
  // none when there are none) and awaited before the app serves requests.
  await reconcileTerminalProcesses(database, manager);

  await app.register(cookie);

  const authOptions: AuthPluginOptions = {
    ...database,
    sessionSecret: options.sessionSecret ?? process.env['WORKDECK_SESSION_SECRET'] ?? '',
    initialPassword: options.initialPassword ?? process.env['WORKDECK_INITIAL_PASSWORD'],
    rateLimitMax: options.rateLimitMax,
    cookieSecure,
  };
  await app.register(authPlugin, authOptions);
  await app.register(pushPlugin, {
    ...database,
    ...(options.vapid !== undefined ? { vapid: options.vapid } : {}),
    ...(options.pushSender !== undefined ? { sender: options.pushSender } : {}),
  });
  await app.register(activityPlugin, { ...database, trustProxy: trustProxy !== false });
  manager.setRuntimeActivity(app.runtimeActivity);
  await app.register(artifactsPlugin, {
    ...database,
    dataDir,
    hostStatus,
    ...(options.artifactPollMs !== undefined ? { pollMs: options.artifactPollMs } : {}),
    ...(options.artifactLimits !== undefined ? { limits: options.artifactLimits } : {}),
  });
  manager.setArtifactRegistration(app.artifactRegistration, app.artifactRegistry);
  const hostsOptions = { ...database, hostStatus, dataDir, drafts: hostDrafts, hostAttachments };
  await app.register(hostsPlugin, hostsOptions);
  await app.register(hostConnectionsPlugin, { ...database, drafts: hostDrafts, hostStatus, dataDir });
  await app.register(projectsPlugin, { ...database, manager, drafts: hostDrafts, hostStatus, dataDir });
  await app.register(terminalsPlugin, { ...database, manager });
  await app.register(operationsPlugin, database);
  await app.register(preferencesPlugin, database);

  app.get(`/api/${WORKDECK_API_VERSION}/health`, async () => ({
    status: 'ok',
    service: 'workdeck-server',
  }));

  // G1 terminal engine: short-lived attach tickets + the /terminal-stream
  // WSS byte relay; the terminal rows they bind to come from the terminal
  // REST plugin above (202 Operation create, lazy tmux attach).
  await registerAttachTicketRoute(app, database);
  await registerTerminalStream(app, { dataDir: manager.dataDir, manager, database, hostAttachments });

  // Same-origin static serving of the built web app. Only registered when the
  // build output exists; in G0 the Vite dev server (port 5173 proxy) is the
  // primary development path.
  const webDist = path.resolve(options.webDist ?? path.resolve(import.meta.dirname, '../../web/dist'));
  if (fs.existsSync(webDist)) {
    await app.register(fastifyStatic, { root: webDist });
    app.setNotFoundHandler((request, reply) => {
      const pathname = new URL(request.url, 'http://localhost').pathname;
      if (
        request.method === 'GET' &&
        !request.raw.headers.upgrade &&
        !pathname.startsWith('/api') &&
        !pathname.startsWith('/assets/') &&
        !path.extname(pathname)
      ) {
        return reply.type('text/html').send(fs.createReadStream(path.join(webDist, 'index.html')));
      }
      return reply.code(404).send({ message: 'Not Found' });
    });
  }

  return app;
}
