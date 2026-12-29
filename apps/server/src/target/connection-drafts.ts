/**
 * Draft host-connection lifecycle (API-CONTRACTS.md § Auth and host
 * browsing) — an in-memory, per-authenticated-user store with ~10 minute
 * expiry.
 *
 * LOCAL drafts are immediately ready and bound to the local host row. SSH
 * drafts ALWAYS start with a host-key challenge: `ssh-keyscan` runs BEFORE
 * any ssh connect, its SHA-256 fingerprints become the challenge, and the
 * scanned key only enters the managed known_hosts when the user explicitly
 * accepts. Auth then proceeds per authKind:
 * - config/agent: immediate BatchMode connect (success → ready, failure →
 *   502 SSH_AUTH_FAILED error state with retry).
 * - key: BatchMode first; an auth failure falls back to a real interactive
 *   ssh session over node-pty whose passphrase prompt becomes the
 *   `key_passphrase` challenge.
 * - password: the same interactive session, surfacing a `password`
 *   challenge. The typed value lives ONLY in draft memory for the draft's
 *   lifetime — never logged, never persisted; persisted password hosts
 *   store auth_kind with credential_ref NULL and every later use
 *   re-challenges (ARCHITECTURE § Credentials: ephemeral unless opt-in).
 *
 * A changed host key is NEVER auto-trusted: any ssh failure carrying the
 * host-key-changed marker maps to 502 SSH_HOST_KEY_CHANGED surfaced as a
 * `host_key_changed` challenge; accepting it replaces the known_hosts
 * entry through the same explicit path.
 *
 * On SSH draft success the `hosts` row is created (kind ssh, hostname/
 * port/username, auth_kind, credential_ref NULL — the OS ssh config/agent
 * is the credential source for key/agent/config — trusted_host_key_ref =
 * the accepted fingerprint string) and the draft turns ready.
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { and, eq } from 'drizzle-orm';
import type { Host } from '@workdeck/shared';
import {
  ERROR_CODES,
  HOST_AUTH_KINDS,
  SSH_HOSTNAME_PATTERN,
  SSH_USERNAME_PATTERN,
  type HostAuthKind,
} from '@workdeck/shared';
import { hosts as hostsTable, type Host as HostRow } from '@workdeck/database';
import { AppError } from '../errors.js';
import { toHostDTO } from '../serialize.js';
import type { ServerDatabase } from '../db.js';
import { toSshHostDTO, type HostStatusCache } from './status.js';
import {
  appendKnownHosts,
  hasKnownHostEntry,
  hostPatternFor,
  removeKnownHostsFor,
} from './known-hosts.js';
import {
  classifySshFailure,
  knownHostsPath,
  runTarget,
  targetHostOf,
  type SshFailureKind,
  type TargetHost,
} from './runner.js';
import { scanHostKeys, type ScannedHostKey } from './scanner.js';
import { beginInteractiveSsh, type InteractiveSshHandle } from './interactive.js';
import { resolveTargetHome } from './fsops.js';

export const DEFAULT_DRAFT_TTL_MS = 10 * 60 * 1000;

export { HOST_AUTH_KINDS };
export type { HostAuthKind };

export type DraftChallengeKind = 'host_key_fingerprint' | 'host_key_changed' | 'key_passphrase' | 'password';

export interface DraftChallenge {
  challengeId: string;
  kind: DraftChallengeKind;
  fingerprint?: string;
  keyType?: string;
  prompt?: string;
}

export type DraftState = 'challenges' | 'ready' | 'failed' | 'error';

/** What the REST layer serializes for a draft. */
export interface HostDraftSnapshot {
  connectionId: string;
  kind: 'local' | 'ssh';
  state: DraftState;
  challenges?: DraftChallenge[];
  host?: Host;
}

/** Internal record — holds ephemeral state that never leaves memory. */
interface DraftRecord {
  id: string;
  userId: string;
  kind: 'local' | 'ssh';
  state: DraftState;
  createdAt: number;
  expiresAt: number;
  authKind: HostAuthKind | undefined;
  hostname: string | undefined;
  port: number | undefined;
  username: string | undefined;
  scannedKeys: ScannedHostKey[] | undefined;
  trustedFingerprint: string | undefined;
  trustedKeyType: string | undefined;
  pendingChallenge: (DraftChallenge & { secretRequired: boolean }) | undefined;
  answeredChallengeIds: Set<string>;
  hostRow: HostRow | undefined;
  homePath: string | undefined;
  interactive: InteractiveSshHandle | undefined;
  /** Ephemeral auth response (memory only, never logged or persisted). */
  secret: string | undefined;
  /** Existing persisted ssh host row this draft reconnects (never duplicated). */
  reconnectHostId: string | undefined;
  reconnectAccessGeneration: number | undefined;
}

export interface CreateDraftInput {
  kind: 'local' | 'ssh';
  hostname?: string;
  port?: number;
  username?: string;
  authKind?: HostAuthKind;
}

export interface AnswerChallengeInput {
  accepted: boolean;
  value?: string;
}

export interface HostConnectionStoreOptions extends ServerDatabase {
  dataDir: string;
  /** Live per-host status cache invalidated across reconnect lifecycle. */
  hostStatus?: HostStatusCache;
  /** Draft lifetime; default ~10 minutes. */
  ttlMs?: number;
}

/** A ready draft as consumed by the project-create flow. */
export interface ReadyDraftRef {
  connectionId: string;
  kind: 'local' | 'ssh';
  hostRow: HostRow;
  homePath: string | null;
}

function notFound(): AppError {
  return new AppError(ERROR_CODES.VALIDATION_ERROR, 'Host connection draft not found.', {
    status: 404,
    field: 'connectionId',
  });
}

function reconnectHostNotFound(): AppError {
  return new AppError(ERROR_CODES.VALIDATION_ERROR, 'SSH host not found.', {
    status: 404,
    field: 'hostId',
  });
}

function keyFingerprintOf(keyType: string, blob: string): string {
  void keyType;
  const digest = createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64');
  return `SHA256:${digest.replace(/=+$/, '')}`;
}

/** Managed known_hosts entries for one (hostname, port) target identity. */
function managedKnownHostsFor(
  dataDir: string,
  hostname: string,
  port: number,
): { any: boolean; matches: (fingerprint: string) => boolean } {
  const pattern = hostPatternFor(hostname, port);
  let any = false;
  const fingerprints = new Set<string>();
  let contents: string;
  try {
    contents = fs.readFileSync(knownHostsPath(dataDir), 'utf8');
  } catch {
    return { any: false, matches: () => false };
  }
  for (const rawLine of contents.split('\n')) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const fields = line.split(/\s+/);
    if (fields.length < 3) continue;
    const [patterns, keyType, blob] = fields as [string, string, string];
    if (!patterns.split(',').includes(pattern)) continue;
    any = true;
    fingerprints.add(keyFingerprintOf(keyType, blob));
  }
  return { any, matches: (fingerprint) => fingerprints.has(fingerprint) };
}

function sshTargetOf(draft: DraftRecord): TargetHost {
  return {
    kind: 'ssh',
    hostname: draft.hostname ?? null,
    port: draft.port ?? null,
    username: draft.username ?? null,
    authKind: draft.authKind ?? null,
  };
}

export class HostConnectionStore {
  private readonly drafts = new Map<string, DraftRecord>();
  private readonly database: ServerDatabase;
  private readonly dataDir: string;
  private readonly hostStatus: HostStatusCache | undefined;
  private readonly ttlMs: number;

  constructor(options: HostConnectionStoreOptions) {
    this.database = options;
    this.dataDir = options.dataDir;
    this.hostStatus = options.hostStatus;
    this.ttlMs = options.ttlMs ?? DEFAULT_DRAFT_TTL_MS;
  }

  private invalidateHostStatus(hostId: string | undefined): void {
    if (hostId !== undefined) this.hostStatus?.invalidate(hostId);
  }

  // -------------------------------------------------------------------------
  // Housekeeping
  // -------------------------------------------------------------------------

  /** Drop expired drafts (called on every access; no background timers). */
  prune(): void {
    const now = Date.now();
    for (const draft of this.drafts.values()) {
      if (draft.expiresAt <= now) this.destroy(draft);
    }
  }

  private destroy(draft: DraftRecord): void {
    draft.interactive?.cancel();
    draft.interactive = undefined;
    draft.secret = undefined;
    this.drafts.delete(draft.id);
  }

  /** Kill every live interactive session (app shutdown). */
  dispose(): void {
    for (const draft of this.drafts.values()) {
      draft.interactive?.cancel();
      draft.interactive = undefined;
      draft.secret = undefined;
    }
  }

  /**
   * Cancel every reconnect draft bound to a persisted host (its target was
   * edited). Dropping them from the store ensures an old-target draft can
   * neither answer challenges/browse nor finalize over the edited row.
   */
  cancelReconnectDraftsForHost(hostId: string): number {
    let cancelled = 0;
    for (const draft of [...this.drafts.values()]) {
      if (draft.reconnectHostId === hostId) {
        this.destroy(draft);
        cancelled += 1;
      }
    }
    return cancelled;
  }

  private requireDraft(userId: string, connectionId: string): DraftRecord {
    this.prune();
    const draft = this.drafts.get(connectionId);
    if (draft === undefined || draft.userId !== userId) throw notFound();
    return draft;
  }

  // -------------------------------------------------------------------------
  // Draft creation
  // -------------------------------------------------------------------------

  async createDraft(userId: string, input: CreateDraftInput): Promise<HostDraftSnapshot> {
    this.prune();
    const id = randomUUID();
    const now = Date.now();
    const expiresAt = now + this.ttlMs;

    if (input.kind === 'local') {
      const draft: DraftRecord = {
        id,
        userId,
        kind: 'local',
        state: 'ready',
        createdAt: now,
        expiresAt,
        authKind: undefined,
        hostname: undefined,
        port: undefined,
        username: undefined,
        scannedKeys: undefined,
        trustedFingerprint: undefined,
        trustedKeyType: undefined,
        pendingChallenge: undefined,
        answeredChallengeIds: new Set<string>(),
        hostRow: this.database.localHost,
        homePath: undefined,
        interactive: undefined,
        secret: undefined,
        reconnectHostId: undefined,
        reconnectAccessGeneration: undefined,
      };
      this.drafts.set(id, draft);
      return { connectionId: id, kind: 'local', state: 'ready', host: toHostDTO(this.database.localHost, 'connected') };
    }

    // ---- ssh draft: validate, keyscan, present the fingerprint challenge.
    const hostname = input.hostname ?? '';
    if (!SSH_HOSTNAME_PATTERN.test(hostname)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'A valid ssh hostname is required.', {
        field: 'hostname',
      });
    }
    const port = input.port ?? 22;
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'port must be an integer between 1 and 65535.', {
        field: 'port',
      });
    }
    const username = input.username ?? os.userInfo().username;
    if (!SSH_USERNAME_PATTERN.test(username)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'A valid ssh username is required.', {
        field: 'username',
      });
    }
    const authKind = input.authKind;
    if (authKind === undefined || !HOST_AUTH_KINDS.includes(authKind)) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'authKind must be one of config, key, agent or password.',
        { field: 'authKind' },
      );
    }

    // BEFORE any ssh connect: scan the host key (no trust granted here).
    const keys = await scanHostKeys(hostname, port);
    const primary = keys[0];
    if (primary === undefined) {
      throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Host key scan returned no keys.');
    }

    const pending: DraftChallenge & { secretRequired: boolean } = {
      challengeId: randomUUID(),
      kind: 'host_key_fingerprint',
      fingerprint: primary.fingerprint,
      keyType: primary.keyType,
      secretRequired: false,
    };
    const draft: DraftRecord = {
      id,
      userId,
      kind: 'ssh',
      state: 'challenges',
      createdAt: now,
      expiresAt,
      authKind,
      hostname,
      port,
      username,
      scannedKeys: keys,
      trustedFingerprint: primary.fingerprint,
      trustedKeyType: primary.keyType,
      answeredChallengeIds: new Set<string>(),
      pendingChallenge: pending,
      hostRow: undefined,
      homePath: undefined,
      interactive: undefined,
      secret: undefined,
      reconnectHostId: undefined,
      reconnectAccessGeneration: undefined,
    };
    this.drafts.set(id, draft);
    return {
      connectionId: id,
      kind: 'ssh',
      state: 'challenges',
      challenges: [challengeDTO(pending)],
    };
  }

  /**
   * Start an explicit reconnect draft for an existing persisted ssh host.
   * The draft targets the stored row identity only (no client-supplied host
   * fields), never inserts a duplicate row, and never auto-trusts a key.
   * A matching managed trust entry + trustedHostKeyRef skips the explicit
   * trust challenge and proceeds straight to the existing auth flow;
   * otherwise an explicit fingerprint/changed-key challenge is returned.
   */
  async createReconnectDraft(userId: string, hostId: string): Promise<HostDraftSnapshot> {
    this.prune();
    let row = this.database.db.select().from(hostsTable).where(eq(hostsTable.id, hostId)).get();
    if (row === undefined || row.kind !== 'ssh') throw reconnectHostNotFound();
    // Explicit Connect first fences off ordinary Workdeck SSH work. Only its
    // successful finalization re-enables access; failed/cancelled drafts stay
    // disabled. The generation advances only for an enabled→disabled edge.
    if (row.workdeckAccessEnabled) {
      this.database.db
        .update(hostsTable)
        .set({
          workdeckAccessEnabled: false,
          workdeckAccessGeneration: row.workdeckAccessGeneration + 1,
          updatedAt: new Date().toISOString(),
        })
        .where(and(eq(hostsTable.id, hostId), eq(hostsTable.workdeckAccessEnabled, true)))
        .run();
      row = this.database.db.select().from(hostsTable).where(eq(hostsTable.id, hostId)).get();
      if (row === undefined || row.kind !== 'ssh') throw reconnectHostNotFound();
    }
    const hostname = row.hostname ?? '';
    const port = row.port;
    const username = row.username ?? '';
    const authKind = row.authKind;
    if (
      !SSH_HOSTNAME_PATTERN.test(hostname) ||
      port === null ||
      !Number.isSafeInteger(port) ||
      port < 1 ||
      port > 65535 ||
      !SSH_USERNAME_PATTERN.test(username) ||
      authKind === null ||
      !HOST_AUTH_KINDS.includes(authKind as HostAuthKind)
    ) {
      throw reconnectHostNotFound();
    }

    // Reconnect starts: any cached status for this host is no longer trusted.
    this.invalidateHostStatus(hostId);

    const ref = row.trustedHostKeyRef ?? '';
    const managed = managedKnownHostsFor(this.dataDir, hostname, port);
    // A persisted fingerprint alone is not proof: only skip keyscan when the
    // managed strict-checking trust store independently contains that key.
    const managedMatchesTrusted = ref !== '' && managed.matches(ref);
    const keys = managedMatchesTrusted ? undefined : await scanHostKeys(hostname, port);
    const primary = keys?.[0];
    if (keys !== undefined && primary === undefined) {
      throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Host key scan returned no keys.');
    }
    const scanned = primary?.fingerprint;
    const trusted = managedMatchesTrusted && (scanned === undefined || ref === scanned);

    let pending: (DraftChallenge & { secretRequired: boolean }) | undefined;
    if (!trusted) {
      const changed =
        (ref !== '' && ref !== scanned) || (managed.any && scanned !== undefined && !managed.matches(scanned));
      pending = {
        challengeId: randomUUID(),
        kind: changed ? 'host_key_changed' : 'host_key_fingerprint',
        fingerprint: primary!.fingerprint,
        keyType: primary!.keyType,
        secretRequired: false,
      };
    }

    const id = randomUUID();
    const now = Date.now();
    const draft: DraftRecord = {
      id,
      userId,
      kind: 'ssh',
      state: 'challenges',
      createdAt: now,
      expiresAt: now + this.ttlMs,
      authKind: authKind as HostAuthKind,
      hostname,
      port,
      username,
      scannedKeys: keys,
      trustedFingerprint: primary?.fingerprint ?? ref,
      trustedKeyType: primary?.keyType,
      pendingChallenge: pending,
      answeredChallengeIds: new Set<string>(),
      hostRow: row,
      homePath: undefined,
      interactive: undefined,
      secret: undefined,
      reconnectHostId: hostId,
      reconnectAccessGeneration: row.workdeckAccessGeneration,
    };
    this.drafts.set(id, draft);
    if (pending !== undefined) {
      return {
        connectionId: id,
        kind: 'ssh',
        state: 'challenges',
        challenges: [challengeDTO(pending)],
      };
    }
    return this.attemptAuth(draft);
  }

  // -------------------------------------------------------------------------
  // Challenge answering
  // -------------------------------------------------------------------------

  async answerChallenge(
    userId: string,
    connectionId: string,
    challengeId: string,
    input: AnswerChallengeInput,
  ): Promise<HostDraftSnapshot> {
    const draft = this.requireDraft(userId, connectionId);
    const pending = draft.pendingChallenge;
    if (draft.state !== 'challenges' || pending === undefined) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        draft.state === 'failed'
          ? 'Host connection draft has failed; start a new one to retry.'
          : 'Host connection draft is not awaiting a challenge.',
        { status: 409, field: 'challengeId' },
      );
    }
    if (pending.challengeId !== challengeId) {
      if (draft.answeredChallengeIds.has(challengeId)) {
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          'Challenge already answered; challenges are one-use.',
          { status: 409, field: 'challengeId' },
        );
      }
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'No such pending challenge for this draft.', {
        status: 404,
        field: 'challengeId',
      });
    }
    draft.answeredChallengeIds.add(challengeId);

    if (!input.accepted) {
      // Rejection: the draft fails and is retained briefly for retry
      // (retry = a fresh POST /host-connections).
      draft.state = 'failed';
      draft.pendingChallenge = undefined;
      draft.interactive?.cancel();
      draft.interactive = undefined;
      draft.secret = undefined;
      this.invalidateHostStatus(draft.reconnectHostId);
      if (pending.kind === 'host_key_fingerprint' || pending.kind === 'host_key_changed') {
        throw new AppError(
          ERROR_CODES.HOST_KEY_REJECTED,
          'Host key fingerprint rejected; the draft has failed and nothing was trusted.',
        );
      }
      throw new AppError(ERROR_CODES.SSH_AUTH_FAILED, 'Authentication declined; the draft has failed.');
    }

    if (pending.secretRequired) {
      const value = input.value;
      if (typeof value !== 'string' || value.length === 0) {
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          'A non-empty value is required to answer this challenge.',
          { field: 'value' },
        );
      }
      draft.secret = value; // memory only — never logged, never persisted
      return this.answerInteractive(draft, value);
    }

    if (pending.kind === 'host_key_fingerprint') {
      // Explicit acceptance: the scanned key enters the managed known_hosts.
      // FIRST trust only — when an entry for this host:port already exists
      // it is never silently replaced or shadowed: the connect attempt lets
      // ssh itself refuse a changed key, which surfaces the explicit
      // host_key_changed challenge (the only path that replaces an entry).
      if (!hasKnownHostEntry(this.dataDir, draft.hostname ?? '', draft.port ?? 22)) {
        appendKnownHosts(this.dataDir, (draft.scannedKeys ?? []).map((key) => key.line));
      }
      draft.pendingChallenge = undefined;
      this.invalidateHostStatus(draft.reconnectHostId);
      return this.attemptAuth(draft);
    }

    // host_key_changed: re-scan, REPLACE the trusted entry (the only path
    // that ever removes a known_hosts entry), then re-attempt auth.
    const keys = await scanHostKeys(draft.hostname ?? '', draft.port ?? 22);
    const primary = keys[0];
    if (primary === undefined) {
      throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Host key scan returned no keys.');
    }
    draft.scannedKeys = keys;
    draft.trustedFingerprint = primary.fingerprint;
    draft.trustedKeyType = primary.keyType;
    removeKnownHostsFor(this.dataDir, draft.hostname ?? '', draft.port ?? 22);
    appendKnownHosts(this.dataDir, keys.map((key) => key.line));
    draft.pendingChallenge = undefined;
    this.invalidateHostStatus(draft.reconnectHostId);
    return this.attemptAuth(draft);
  }

  // -------------------------------------------------------------------------
  // Auth phases
  // -------------------------------------------------------------------------

  private async attemptAuth(draft: DraftRecord): Promise<HostDraftSnapshot> {
    if (draft.authKind === 'password') {
      return this.attemptInteractive(draft);
    }
    // config/agent/key: a non-interactive BatchMode connect first.
    const result = await runTarget(sshTargetOf(draft), ['true'], {
      dataDir: this.dataDir,
      timeoutMs: 20_000,
      control: true,
    });
    if (result.code === 0) return this.finalizeReady(draft);
    const failure = classifySshFailure(result);
    if (failure === 'auth' && draft.authKind === 'key') {
      // The key may be passphrase-encrypted: watch the real prompt.
      return this.attemptInteractive(draft);
    }
    throw await this.sshFailureError(draft, failure);
  }

  private async attemptInteractive(draft: DraftRecord): Promise<HostDraftSnapshot> {
    draft.interactive?.cancel();
    const handle = beginInteractiveSsh(sshTargetOf(draft), this.dataDir, ['true']);
    draft.interactive = handle;
    const event = await handle.next(30_000);
    if (event.type === 'prompt') {
      const pending: DraftChallenge & { secretRequired: boolean } = {
        challengeId: randomUUID(),
        kind: event.kind,
        prompt: event.prompt,
        secretRequired: true,
      };
      draft.pendingChallenge = pending;
      return {
        connectionId: draft.id,
        kind: 'ssh',
        state: 'challenges',
        challenges: [challengeDTO(pending)],
      };
    }
    if (event.type === 'success') return this.finalizeReady(draft);
    throw await this.sshFailureError(
      draft,
      event.reason === 'timeout'
        ? 'timeout'
        : event.reason === 'host_key_changed'
          ? 'host_key_changed'
          : event.reason === 'auth'
            ? 'auth'
            : 'unknown',
    );
  }

  /** Feed a typed ephemeral value into the waiting interactive session. */
  private async answerInteractive(draft: DraftRecord, value: string): Promise<HostDraftSnapshot> {
    const handle = draft.interactive;
    if (handle === undefined) {
      throw new AppError(ERROR_CODES.SSH_AUTH_FAILED, 'The interactive session has ended; start a new draft.');
    }
    handle.answer(value);
    const event = await handle.next(30_000);
    if (event.type === 'prompt') {
      // Wrong value: ssh re-prompts — one fresh one-use challenge.
      const pending: DraftChallenge & { secretRequired: boolean } = {
        challengeId: randomUUID(),
        kind: event.kind,
        prompt: event.prompt,
        secretRequired: true,
      };
      draft.pendingChallenge = pending;
      return {
        connectionId: draft.id,
        kind: 'ssh',
        state: 'challenges',
        challenges: [challengeDTO(pending)],
      };
    }
    if (event.type === 'success') return this.finalizeReady(draft);
    throw await this.sshFailureError(
      draft,
      event.reason === 'timeout'
        ? 'timeout'
        : event.reason === 'host_key_changed'
          ? 'host_key_changed'
          : event.reason === 'auth'
            ? 'auth'
            : 'unknown',
    );
  }

  /** Map an ssh-level failure onto the contract error (draft → error state). */
  private async sshFailureError(draft: DraftRecord, failure: SshFailureKind): Promise<AppError> {
    draft.state = 'error';
    draft.interactive?.cancel();
    draft.interactive = undefined;
    this.invalidateHostStatus(draft.reconnectHostId);
    if (failure === 'host_key_changed') {
      // NEVER auto-trust: surface a host_key_changed challenge. The key is
      // re-scanned so the fingerprint shown is the server's current one.
      const keys = await scanHostKeys(draft.hostname ?? '', draft.port ?? 22);
      const primary = keys[0];
      if (primary === undefined) {
        return new AppError(ERROR_CODES.INTERNAL_ERROR, 'Host key scan returned no keys.');
      }
      draft.scannedKeys = keys;
      draft.trustedFingerprint = primary.fingerprint;
      draft.trustedKeyType = primary.keyType;
      const pending: DraftChallenge & { secretRequired: boolean } = {
        challengeId: randomUUID(),
        kind: 'host_key_changed',
        secretRequired: false,
        fingerprint: primary.fingerprint,
        keyType: primary.keyType,
      };
      draft.pendingChallenge = pending;
      draft.state = 'challenges';
      return new AppError(
        ERROR_CODES.SSH_HOST_KEY_CHANGED,
        'The host key presented by the target differs from the trusted entry; accept the new fingerprint explicitly to continue.',
        { details: { connectionId: draft.id, challenge: challengeDTO(pending) } },
      );
    }
    if (failure === 'auth') {
      return new AppError(
        ERROR_CODES.SSH_AUTH_FAILED,
        'SSH authentication failed; the draft is retained briefly — start a new draft to retry.',
      );
    }
    if (failure === 'timeout') {
      return new AppError(ERROR_CODES.HOST_UNREACHABLE, 'The SSH connection timed out.');
    }
    return new AppError(ERROR_CODES.HOST_UNREACHABLE, 'The SSH connection failed.');
  }

  // -------------------------------------------------------------------------
  // Ready
  // -------------------------------------------------------------------------

  private finalizeReady(draft: DraftRecord): HostDraftSnapshot {
    if (this.drafts.get(draft.id) !== draft) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        'Host connection draft is no longer valid; start a new one.',
        { status: 409, field: 'connectionId' },
      );
    }
    draft.interactive?.cancel();
    draft.interactive = undefined;
    draft.pendingChallenge = undefined;
    draft.hostRow = draft.kind === 'local' ? this.database.localHost : this.persistHostRow(draft);
    draft.state = 'ready';
    this.invalidateHostStatus(draft.reconnectHostId);
    const host =
      draft.kind === 'local'
        ? toHostDTO(draft.hostRow, 'connected')
        : toSshHostDTO(draft.hostRow, 'connected');
    return { connectionId: draft.id, kind: draft.kind, state: 'ready', host };
  }

  /** Create (or refresh) the persisted ssh host row on draft success. */
  private persistHostRow(draft: DraftRecord): HostRow {
    const now = new Date().toISOString();
    if (draft.reconnectHostId !== undefined) {
      // Reconnect updates the exact existing row in place: identity fields
      // (id, label, hostname, port) and project associations stay intact;
      // only safe connection metadata changes and credential_ref is NULL.
      const existing = this.database.db
        .select()
        .from(hostsTable)
        .where(eq(hostsTable.id, draft.reconnectHostId))
        .get();
      if (existing === undefined || existing.kind !== 'ssh') throw reconnectHostNotFound();
      // A reconnect draft may only finalize against the exact stored target
      // it was created for: a PATCH in between must not be overwritten by
      // old-target credentials/host-key trust.
      if (
        existing.hostname !== draft.hostname ||
        existing.port !== draft.port ||
        existing.username !== draft.username ||
        existing.authKind !== draft.authKind
      ) {
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          'Host target changed; start a new reconnect draft.',
          { status: 409, field: 'connectionId' },
        );
      }
      this.database.db
        .update(hostsTable)
        .set({
          username: draft.username ?? existing.username,
          authKind: draft.authKind ?? existing.authKind,
          credentialRef: null,
          trustedHostKeyRef: draft.trustedFingerprint ?? existing.trustedHostKeyRef,
          workdeckAccessEnabled: true,
          updatedAt: now,
        })
        .where(
          and(
            eq(hostsTable.id, existing.id),
            eq(hostsTable.workdeckAccessGeneration, draft.reconnectAccessGeneration ?? -1),
          ),
        )
        .run();
      const finalized = this.database.db.select().from(hostsTable).where(eq(hostsTable.id, existing.id)).get()!;
      if (
        finalized === undefined ||
        !finalized.workdeckAccessEnabled ||
        finalized.workdeckAccessGeneration !== draft.reconnectAccessGeneration
      ) {
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          'Host access changed during reconnect; start a new reconnect draft.',
          { status: 409, field: 'connectionId' },
        );
      }
      return finalized;
    }
    const hostname = draft.hostname ?? '';
    const port = draft.port ?? 22;
    const username = draft.username ?? '';
    const label =
      port === 22 ? `${username}@${hostname}` : `${username}@${hostname}:${String(port)}`;
    const existing = this.database.db
      .select()
      .from(hostsTable)
      .where(and(eq(hostsTable.kind, 'ssh'), eq(hostsTable.hostname, hostname), eq(hostsTable.port, port)))
      .get();
    if (existing !== undefined) {
      // Same target identity: refresh credentials reference + trusted key.
      this.database.db
        .update(hostsTable)
        .set({
          label,
          username,
          authKind: draft.authKind ?? null,
          credentialRef: null,
          trustedHostKeyRef: draft.trustedFingerprint ?? null,
          updatedAt: now,
        })
        .where(eq(hostsTable.id, existing.id))
        .run();
      return this.database.db.select().from(hostsTable).where(eq(hostsTable.id, existing.id)).get()!;
    }
    const id = randomUUID();
    this.database.db
      .insert(hostsTable)
      .values({
        id,
        kind: 'ssh',
        label,
        hostname,
        port,
        username,
        authKind: draft.authKind ?? null,
        credentialRef: null, // OS ssh config/agent is the credential source
        trustedHostKeyRef: draft.trustedFingerprint ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return this.database.db.select().from(hostsTable).where(eq(hostsTable.id, id)).get()!;
  }

  // -------------------------------------------------------------------------
  // Accessors for the REST layer and the project-create flow
  // -------------------------------------------------------------------------

  /** A ready draft (project creation); null for anything else. */
  getReadyDraft(userId: string, connectionId: string): ReadyDraftRef | null {
    this.prune();
    const draft = this.drafts.get(connectionId);
    if (draft === undefined || draft.userId !== userId || draft.state !== 'ready') return null;
    if (draft.hostRow === undefined) return null;
    return {
      connectionId: draft.id,
      kind: draft.kind,
      hostRow: draft.hostRow,
      homePath: draft.homePath ?? null,
    };
  }

  /** Any draft (ready or not) — used to give precise create errors. */
  findDraftState(userId: string, connectionId: string): DraftState | null {
    this.prune();
    const draft = this.drafts.get(connectionId);
    if (draft === undefined || draft.userId !== userId) return null;
    return draft.state;
  }

  /** The draft's target home, probed once per draft and cached on it. */
  async resolveDraftHome(userId: string, connectionId: string): Promise<string> {
    const draft = this.requireDraft(userId, connectionId);
    if (draft.homePath === undefined) {
      draft.homePath = await resolveTargetHome(
        draft.kind === 'ssh' ? sshTargetOf(draft) : targetHostOf(draft.hostRow!),
        this.dataDir,
      );
    }
    return draft.homePath;
  }

  /** Cancel/expire a draft. True when a draft was removed. */
  deleteDraft(userId: string, connectionId: string): boolean {
    const draft = this.drafts.get(connectionId);
    if (draft === undefined || draft.userId !== userId) return false;
    if (draft.expiresAt <= Date.now()) {
      this.destroy(draft);
      return false;
    }
    this.destroy(draft);
    return true;
  }
}

function challengeDTO(challenge: DraftChallenge & { secretRequired: boolean }): DraftChallenge {
  const dto: DraftChallenge = { challengeId: challenge.challengeId, kind: challenge.kind };
  if (challenge.fingerprint !== undefined) dto.fingerprint = challenge.fingerprint;
  if (challenge.keyType !== undefined) dto.keyType = challenge.keyType;
  if (challenge.prompt !== undefined) dto.prompt = challenge.prompt;
  return dto;
}
