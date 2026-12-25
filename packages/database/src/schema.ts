// Drizzle schema for Workdeck — the complete logical schema specified in
// docs/ARCHITECTURE.md § Persistence (app_config, hosts, projects, terminals,
// worktrees, activity, preferences, push_subscriptions, operations,
// artifact_roots, artifacts) with indexes, NOT NULL and constraints.
//
// Conventions: snake_case column names, opaque UUID text primary keys,
// ISO-8601 UTC text timestamps, 0/1 integers for booleans, better-sqlite3.
import { sql } from 'drizzle-orm';
import { check, index, integer, sqliteTable, text, unique } from 'drizzle-orm/sqlite-core';

// Single-row-per-key server configuration store (e.g. the argon2 password
// hash for the single-user login, the stable user id). Values are opaque
// strings owned by the server; secrets never travel to the browser.
export const appConfig = sqliteTable('app_config', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const hosts = sqliteTable(
  'hosts',
  {
    id: text('id').primaryKey(),
    kind: text('kind').notNull(),
    label: text('label').notNull(),
    hostname: text('hostname'),
    port: integer('port'),
    username: text('username'),
    authKind: text('auth_kind'),
    credentialRef: text('credential_ref'),
    trustedHostKeyRef: text('trusted_host_key_ref'),
    workdeckAccessEnabled: integer('workdeck_access_enabled', { mode: 'boolean' }).notNull().default(true),
    workdeckAccessGeneration: integer('workdeck_access_generation').notNull().default(0),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [check('hosts_kind_check', sql`${t.kind} IN ('local', 'ssh')`)],
);

export const projects = sqliteTable(
  'projects',
  {
    id: text('id').primaryKey(),
    hostId: text('host_id')
      .notNull()
      .references(() => hosts.id),
    name: text('name').notNull(),
    rootPath: text('root_path').notNull(),
    canonicalRepoId: text('canonical_repo_id'),
    tmuxNamespace: text('tmux_namespace').notNull(),
    // App-enforced reference to terminals.id; intentionally no DB FK.
    selectedTerminalId: text('selected_terminal_id'),
    lifecycle: text('lifecycle').notNull().default('active'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    lastOpenedAt: text('last_opened_at'),
  },
  (t) => [unique('projects_tmux_namespace_unique').on(t.tmuxNamespace)],
);

export const worktrees = sqliteTable(
  'worktrees',
  {
    id: text('id').primaryKey(),
    hostId: text('host_id')
      .notNull()
      .references(() => hosts.id),
    repoCommonDir: text('repo_common_dir').notNull(),
    path: text('path').notNull(),
    branchRef: text('branch_ref'),
    createdByWorkdeck: integer('created_by_workdeck').notNull().default(0),
    createdAt: text('created_at').notNull(),
  },
  (t) => [unique('worktrees_host_path_unique').on(t.hostId, t.path)],
);

export const terminals = sqliteTable(
  'terminals',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id),
    name: text('name').notNull(),
    directoryMode: text('directory_mode').notNull(),
    cwd: text('cwd').notNull(),
    worktreeId: text('worktree_id').references(() => worktrees.id),
    branch: text('branch'),
    baseRef: text('base_ref'),
    runtime: text('runtime').notNull(),
    startupCommand: text('startup_command'),
    tmuxSessionName: text('tmux_session_name').notNull(),
    fontPx: integer('font_px').notNull().default(14),
    desiredState: text('desired_state').notNull(),
    lifecycle: text('lifecycle').notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    exitedAt: text('exited_at'),
  },
  (t) => [
    unique('terminals_project_tmux_session_unique').on(t.projectId, t.tmuxSessionName),
    check('terminals_directory_mode_check', sql`${t.directoryMode} IN ('root', 'auto', 'custom')`),
    check('terminals_runtime_check', sql`${t.runtime} IN ('shell', 'claude', 'opencode', 'custom')`),
  ],
);

export const activity = sqliteTable(
  'activity',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id),
    // App-enforced reference to terminals.id (nullable for removed terminals
    // or project-level events); intentionally no DB FK.
    terminalId: text('terminal_id'),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    detail: text('detail'),
    observedAt: text('observed_at').notNull(),
    readAt: text('read_at'),
    source: text('source').notNull(),
    dedupeKey: text('dedupe_key').notNull(),
    stateSnapshot: text('state_snapshot'),
  },
  (t) => [
    unique('activity_project_dedupe_key_unique').on(t.projectId, t.dedupeKey),
    index('activity_project_observed_at_idx').on(t.projectId, t.observedAt),
    index('activity_unread_idx')
      .on(t.projectId)
      .where(sql`read_at IS NULL`),
  ],
);

export const preferences = sqliteTable('preferences', {
  userId: text('user_id').primaryKey(),
  sounds: integer('sounds').notNull().default(1),
  pushEnabled: integer('push_enabled').notNull().default(0),
  updatedAt: text('updated_at').notNull(),
  version: integer('version').notNull().default(1),
});

export const pushSubscriptions = sqliteTable(
  'push_subscriptions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    endpoint: text('endpoint').notNull(),
    keysEncrypted: text('keys_encrypted'),
    createdAt: text('created_at').notNull(),
    revokedAt: text('revoked_at'),
  },
  (t) => [unique('push_subscriptions_endpoint_unique').on(t.endpoint)],
);

export const operations = sqliteTable(
  'operations',
  {
    id: text('id').primaryKey(),
    // App-enforced reference to projects.id; intentionally no DB FK.
    projectId: text('project_id'),
    idempotencyKey: text('idempotency_key').notNull(),
    operationType: text('operation_type').notNull(),
    requestFingerprint: text('request_fingerprint').notNull(),
    state: text('state').notNull(),
    resultRef: text('result_ref'),
    safeError: text('safe_error'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    unique('operations_idempotency_key_unique').on(t.idempotencyKey),
    check(
      'operations_state_check',
      sql`${t.state} IN ('pending', 'running', 'succeeded', 'failed')`,
    ),
  ],
);

export const artifactRoots = sqliteTable('artifact_roots', {
  id: text('id').primaryKey(),
  projectId: text('project_id')
    .notNull()
    .references(() => projects.id),
  // App-enforced reference to terminals.id; intentionally no DB FK.
  terminalId: text('terminal_id'),
  hostId: text('host_id')
    .notNull()
    .references(() => hosts.id),
  canonicalPath: text('canonical_path').notNull(),
  discoveryEnabled: integer('discovery_enabled').notNull().default(0),
  createdAt: text('created_at').notNull(),
});

export const artifacts = sqliteTable(
  'artifacts',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id),
    // App-enforced reference to terminals.id (nullable, kept with a name
    // snapshot after terminal removal); intentionally no DB FK.
    terminalId: text('terminal_id'),
    terminalNameSnapshot: text('terminal_name_snapshot'),
    hostId: text('host_id')
      .notNull()
      .references(() => hosts.id),
    canonicalPath: text('canonical_path').notNull(),
    displayName: text('display_name').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    mime: text('mime'),
    source: text('source').notNull(),
    registeredAt: text('registered_at').notNull(),
    modifiedAt: text('modified_at'),
    sha256: text('sha256'),
    availability: text('availability').notNull().default('available'),
    lastVerifiedAt: text('last_verified_at'),
  },
  (t) => [
    unique('artifacts_host_project_path_unique').on(t.hostId, t.projectId, t.canonicalPath),
    index('artifacts_project_registered_at_idx').on(t.projectId, t.registeredAt),
    index('artifacts_project_terminal_idx').on(t.projectId, t.terminalId),
    index('artifacts_project_source_idx').on(t.projectId, t.source),
    check('artifacts_source_check', sql`${t.source} IN ('registered', 'discovered')`),
    check(
      'artifacts_availability_check',
      sql`${t.availability} IN ('available', 'missing', 'changed', 'unreachable', 'denied')`,
    ),
  ],
);
