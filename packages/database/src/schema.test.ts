// Schema migration and constraint tests: applies the generated Drizzle
// migration to a fresh file-backed database per test and asserts tables,
// unique constraints, CHECK constraints, FK enforcement and the unread
// partial index. All data is inline test fixture data only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { afterEach, describe, expect, it } from 'vitest';
import { createDatabase, type WorkdeckDatabase } from './db.js';

const MIGRATIONS_FOLDER = fileURLToPath(new URL('../migrations', import.meta.url));
const T0 = '2026-12-19T00:00:00.000Z';
const T1 = '2026-12-19T01:00:00.000Z';

const EXPECTED_TABLES = [
  'app_config',
  'hosts',
  'projects',
  'terminals',
  'worktrees',
  'activity',
  'preferences',
  'push_subscriptions',
  'operations',
  'artifact_roots',
  'artifacts',
];

interface OpenedDb {
  instance: WorkdeckDatabase;
  dir: string;
}

const openedDbs: OpenedDb[] = [];

function openMigratedDb(): WorkdeckDatabase {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdeck-schema-'));
  const instance = createDatabase(path.join(dir, 'workdeck.sqlite'));
  migrate(instance.db, { migrationsFolder: MIGRATIONS_FOLDER });
  openedDbs.push({ instance, dir });
  return instance;
}

afterEach(() => {
  while (openedDbs.length > 0) {
    const { instance, dir } = openedDbs.pop() as OpenedDb;
    instance.sqlite.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function insertHost(
  sqlite: WorkdeckDatabase['sqlite'],
  id: string,
  kind = 'local',
): void {
  sqlite
    .prepare(
      `INSERT INTO hosts (id, kind, label, created_at, updated_at)
       VALUES (?, ?, 'Host', ?, ?)`,
    )
    .run(id, kind, T0, T0);
}

function insertProject(
  sqlite: WorkdeckDatabase['sqlite'],
  id: string,
  hostId: string,
  tmuxNamespace: string,
): void {
  sqlite
    .prepare(
      `INSERT INTO projects (id, host_id, name, root_path, tmux_namespace, created_at, updated_at)
       VALUES (?, ?, 'Project', '/repo', ?, ?, ?)`,
    )
    .run(id, hostId, tmuxNamespace, T0, T0);
}

function insertTerminal(
  sqlite: WorkdeckDatabase['sqlite'],
  id: string,
  projectId: string,
  options: { directoryMode?: string; runtime?: string; tmuxSessionName?: string } = {},
): void {
  const { directoryMode = 'root', runtime = 'shell', tmuxSessionName = `wd-t-${id}` } = options;
  sqlite
    .prepare(
      `INSERT INTO terminals (id, project_id, name, directory_mode, cwd, runtime,
         tmux_session_name, desired_state, lifecycle, created_at, updated_at)
       VALUES (?, ?, 'Terminal', ?, '/repo', ?, ?, 'running', 'active', ?, ?)`,
    )
    .run(id, projectId, directoryMode, runtime, tmuxSessionName, T0, T0);
}

function insertWorktree(
  sqlite: WorkdeckDatabase['sqlite'],
  id: string,
  hostId: string,
  worktreePath: string,
): void {
  sqlite
    .prepare(
      `INSERT INTO worktrees (id, host_id, repo_common_dir, path, created_at)
       VALUES (?, ?, '/repo/.git', ?, ?)`,
    )
    .run(id, hostId, worktreePath, T0);
}

function insertActivity(
  sqlite: WorkdeckDatabase['sqlite'],
  id: string,
  projectId: string,
  dedupeKey: string,
): void {
  sqlite
    .prepare(
      `INSERT INTO activity (id, project_id, kind, title, observed_at, source, dedupe_key)
       VALUES (?, ?, 'terminal', 'Title', ?, 'app', ?)`,
    )
    .run(id, projectId, T1, dedupeKey);
}

function insertArtifact(
  sqlite: WorkdeckDatabase['sqlite'],
  id: string,
  hostId: string,
  projectId: string,
  canonicalPath: string,
): void {
  sqlite
    .prepare(
      `INSERT INTO artifacts (id, project_id, host_id, canonical_path, display_name,
         size_bytes, source, registered_at)
       VALUES (?, ?, ?, ?, 'Artifact', 1, 'registered', ?)`,
    )
    .run(id, projectId, hostId, canonicalPath, T0);
}

describe('schema migration', () => {
  it('creates all eleven tables', () => {
    const { sqlite } = openMigratedDb();
    const rows = sqlite
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
      .all() as Array<{ name: string }>;
    const names = rows.map((row) => row.name);
    for (const table of EXPECTED_TABLES) {
      expect(names).toContain(table);
    }
  });

  it('enforces the app_config primary key and NOT NULL value', () => {
    const { sqlite } = openMigratedDb();
    sqlite
      .prepare(
        `INSERT INTO app_config (key, value, updated_at) VALUES ('user.password_hash', 'x', ?)`,
      )
      .run(T0);
    expect(() =>
      sqlite
        .prepare(
          `INSERT INTO app_config (key, value, updated_at) VALUES ('user.password_hash', 'y', ?)`,
        )
        .run(T1),
    ).toThrow(/UNIQUE constraint failed: app_config\.key/);
    expect(() =>
      sqlite
        .prepare(`INSERT INTO app_config (key, value, updated_at) VALUES ('k', NULL, ?)`)
        .run(T0),
    ).toThrow(/NOT NULL constraint failed: app_config\.value/);
  });

  it('applies schema defaults', () => {
    const { sqlite } = openMigratedDb();
    insertHost(sqlite, 'host-1');
    insertProject(sqlite, 'project-1', 'host-1', 'wd-ns-1');
    insertTerminal(sqlite, 'terminal-1', 'project-1');

    const project = sqlite
      .prepare(`SELECT lifecycle FROM projects WHERE id = 'project-1'`)
      .get() as { lifecycle: string };
    expect(project.lifecycle).toBe('active');
    const host = sqlite
      .prepare(`SELECT workdeck_access_enabled, workdeck_access_generation FROM hosts WHERE id = 'host-1'`)
      .get() as { workdeck_access_enabled: number; workdeck_access_generation: number };
    expect(host).toEqual({ workdeck_access_enabled: 1, workdeck_access_generation: 0 });

    const terminal = sqlite
      .prepare(`SELECT font_px FROM terminals WHERE id = 'terminal-1'`)
      .get() as { font_px: number };
    expect(terminal.font_px).toBe(14);

    sqlite
      .prepare(
        `INSERT INTO preferences (user_id, updated_at) VALUES ('user-1', ?)`,
      )
      .run(T0);
    const prefs = sqlite
      .prepare(`SELECT sounds, push_enabled, version FROM preferences WHERE user_id = 'user-1'`)
      .get() as { sounds: number; push_enabled: number; version: number };
    expect(prefs).toEqual({ sounds: 1, push_enabled: 0, version: 1 });
  });
});

describe('unique constraints', () => {
  it('rejects a duplicate project tmux_namespace', () => {
    const { sqlite } = openMigratedDb();
    insertHost(sqlite, 'host-1');
    insertProject(sqlite, 'project-1', 'host-1', 'wd-ns-1');
    expect(() => insertProject(sqlite, 'project-2', 'host-1', 'wd-ns-1')).toThrow(
      /UNIQUE constraint failed: projects\.tmux_namespace/,
    );
  });

  it('rejects a duplicate (project_id, tmux_session_name) terminal pair', () => {
    const { sqlite } = openMigratedDb();
    insertHost(sqlite, 'host-1');
    insertProject(sqlite, 'project-1', 'host-1', 'wd-ns-1');
    insertProject(sqlite, 'project-2', 'host-1', 'wd-ns-2');
    insertTerminal(sqlite, 'terminal-1', 'project-1', { tmuxSessionName: 'wd-t-1' });
    expect(() =>
      insertTerminal(sqlite, 'terminal-2', 'project-1', { tmuxSessionName: 'wd-t-1' }),
    ).toThrow(/UNIQUE constraint failed: terminals\.project_id, terminals\.tmux_session_name/);
    // The same session name under a different project is allowed.
    expect(() =>
      insertTerminal(sqlite, 'terminal-3', 'project-2', { tmuxSessionName: 'wd-t-1' }),
    ).not.toThrow();
  });

  it('rejects a duplicate (project_id, dedupe_key) activity entry', () => {
    const { sqlite } = openMigratedDb();
    insertHost(sqlite, 'host-1');
    insertProject(sqlite, 'project-1', 'host-1', 'wd-ns-1');
    insertProject(sqlite, 'project-2', 'host-1', 'wd-ns-2');
    insertActivity(sqlite, 'activity-1', 'project-1', 'dk-1');
    expect(() => insertActivity(sqlite, 'activity-2', 'project-1', 'dk-1')).toThrow(
      /UNIQUE constraint failed: activity\.project_id, activity\.dedupe_key/,
    );
    // The same dedupe key under a different project is allowed.
    expect(() => insertActivity(sqlite, 'activity-3', 'project-2', 'dk-1')).not.toThrow();
  });

  it('rejects a duplicate (host_id, path) worktree', () => {
    const { sqlite } = openMigratedDb();
    insertHost(sqlite, 'host-1');
    insertWorktree(sqlite, 'worktree-1', 'host-1', '/repo-worktrees/a');
    expect(() => insertWorktree(sqlite, 'worktree-2', 'host-1', '/repo-worktrees/a')).toThrow(
      /UNIQUE constraint failed: worktrees\.host_id, worktrees\.path/,
    );
  });

  it('rejects a duplicate (host_id, project_id, canonical_path) artifact', () => {
    const { sqlite } = openMigratedDb();
    insertHost(sqlite, 'host-1');
    insertProject(sqlite, 'project-1', 'host-1', 'wd-ns-1');
    insertArtifact(sqlite, 'artifact-1', 'host-1', 'project-1', '/repo/out.zip');
    expect(() =>
      insertArtifact(sqlite, 'artifact-2', 'host-1', 'project-1', '/repo/out.zip'),
    ).toThrow(
      /UNIQUE constraint failed: artifacts\.host_id, artifacts\.project_id, artifacts\.canonical_path/,
    );
  });
});

describe('CHECK constraints', () => {
  it('rejects an invalid terminals directory_mode', () => {
    const { sqlite } = openMigratedDb();
    insertHost(sqlite, 'host-1');
    insertProject(sqlite, 'project-1', 'host-1', 'wd-ns-1');
    expect(() =>
      insertTerminal(sqlite, 'terminal-1', 'project-1', { directoryMode: 'anywhere' }),
    ).toThrow(/CHECK constraint failed: terminals_directory_mode_check/);
  });

  it('rejects an invalid terminals runtime', () => {
    const { sqlite } = openMigratedDb();
    insertHost(sqlite, 'host-1');
    insertProject(sqlite, 'project-1', 'host-1', 'wd-ns-1');
    expect(() =>
      insertTerminal(sqlite, 'terminal-1', 'project-1', { runtime: 'gemini' }),
    ).toThrow(/CHECK constraint failed: terminals_runtime_check/);
  });

  it('rejects an invalid hosts kind', () => {
    const { sqlite } = openMigratedDb();
    expect(() => insertHost(sqlite, 'host-1', 'wsl')).toThrow(
      /CHECK constraint failed: hosts_kind_check/,
    );
  });
});

describe('foreign keys', () => {
  it('rejects an orphan project when foreign_keys is ON', () => {
    const { sqlite } = openMigratedDb();
    expect(sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(() => insertProject(sqlite, 'project-1', 'missing-host', 'wd-ns-1')).toThrow(
      /FOREIGN KEY constraint failed/,
    );
  });
});

describe('activity indexes', () => {
  it('creates the unread partial index', () => {
    const { sqlite } = openMigratedDb();
    const rows = sqlite
      .prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'activity'`)
      .all() as Array<{ name: string; sql: string }>;
    const unread = rows.find((row) => row.name === 'activity_unread_idx');
    expect(unread).toBeDefined();
    expect(unread?.sql).toContain('WHERE read_at IS NULL');
  });

  it('creates the (project_id, observed_at) index', () => {
    const { sqlite } = openMigratedDb();
    const rows = sqlite
      .prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'activity'`)
      .all() as Array<{ name: string; sql: string }>;
    const observed = rows.find((row) => row.name === 'activity_project_observed_at_idx');
    expect(observed).toBeDefined();
    expect(observed?.sql).toContain('`project_id`');
    expect(observed?.sql).toContain('`observed_at`');
  });
});
