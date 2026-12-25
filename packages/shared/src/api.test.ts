import { describe, expect, it } from 'vitest';
import type { Host, Terminal } from './api.js';
import {
  ActivitySchema,
  ArtifactRootCreateBodySchema,
  ArtifactRootPatchBodySchema,
  ArtifactListSchema,
  ArtifactPreviewSchema,
  ArtifactRefreshBodySchema,
  ArtifactRegisterBodySchema,
  ArtifactRegisterResponseSchema,
  ArtifactRootSchema,
  ArtifactSchema,
  AttachTicketBodySchema,
  ConfirmedBodySchema,
  CreateProjectBodySchema,
  CreateTerminalBodySchema,
  DownloadZipBodySchema,
  ErrorBodySchema,
  FontPx,
  HostPatchBodySchema,
  HostSchema,
  OperationSchema,
  PatchProjectBodySchema,
  PatchTerminalBodySchema,
  PreferencesPatchSchema,
  ProjectSchema,
  PushPublicKeySchema,
  PushSubscriptionBodySchema,
  PushSubscriptionListSchema,
  PushSubscriptionRecordSchema,
  PushSubscriptionResponseSchema,
  RuntimeActivityEventSchema,
  TerminalSchema,
  WorktreePlanBodySchema,
} from './api.js';

/** Valid sample resource bodies for schema round-trip checks (test fixtures only). */
const host: Host = {
  id: 'host-1',
  kind: 'ssh',
  label: 'Devbox',
  hostname: 'devbox.example',
  port: 22,
  username: 'yan',
  connection: 'connected',
  workdeckAccessEnabled: true,
};

const terminal: Terminal = {
  id: 'terminal-1',
  projectId: 'project-1',
  name: 'Props',
  directoryMode: 'auto',
  cwd: '/srv/app-worktrees/props',
  branch: 'workdeck/props',
  baseRef: 'refs/heads/main',
  runtime: 'opencode',
  fontPx: 14,
  transport: 'connected',
  process: 'running',
  activity: 'working',
  unreadCount: 0,
  createdAt: '2026-12-19T07:00:00Z',
  updatedAt: '2026-12-19T07:01:00Z',
};

describe('HostSchema', () => {
  it('accepts a minimal local host', () => {
    const parsed = HostSchema.parse({ id: 'host-2', kind: 'local', label: 'This machine', connection: 'unknown', workdeckAccessEnabled: true });
    expect(parsed.kind).toBe('local');
    expect(parsed.hostname).toBeUndefined();
  });

  it('round-trips a full ssh host', () => {
    expect(HostSchema.parse(host)).toEqual(host);
  });

  it('requires a boolean Workdeck access flag', () => {
    expect(HostSchema.safeParse({ ...host, workdeckAccessEnabled: undefined }).success).toBe(false);
    expect(HostSchema.safeParse({ ...host, workdeckAccessEnabled: 'enabled' }).success).toBe(false);
  });

  it('rejects an unknown kind and a bad port', () => {
    expect(HostSchema.safeParse({ ...host, kind: 'wsl' }).success).toBe(false);
    expect(HostSchema.safeParse({ ...host, port: 0 }).success).toBe(false);
    expect(HostSchema.safeParse({ ...host, port: 1.5 }).success).toBe(false);
  });

  it('accepts an optional ssh authKind and omits it on local hosts', () => {
    for (const authKind of ['config', 'key', 'agent', 'password']) {
      expect(HostSchema.parse({ ...host, authKind }).authKind).toBe(authKind);
    }
    expect(HostSchema.safeParse({ ...host, authKind: 'token' }).success).toBe(false);
    const local = { id: 'host-local', kind: 'local', label: 'This machine', connection: 'connected', workdeckAccessEnabled: true };
    expect(HostSchema.parse(local).authKind).toBeUndefined();
  });
});

describe('HostPatchBodySchema', () => {
  it('accepts each editable field alone and combined', () => {
    expect(HostPatchBodySchema.parse({ hostname: 'devbox.example' })).toEqual({
      hostname: 'devbox.example',
    });
    expect(HostPatchBodySchema.parse({ port: 2222 })).toEqual({ port: 2222 });
    expect(HostPatchBodySchema.parse({ username: 'deploy_user' })).toEqual({
      username: 'deploy_user',
    });
    for (const authKind of ['config', 'key', 'agent', 'password']) {
      expect(HostPatchBodySchema.parse({ authKind }).authKind).toBe(authKind);
    }
    const full = { hostname: 'box.internal', port: 2200, username: 'yan', authKind: 'key' };
    expect(HostPatchBodySchema.parse(full)).toEqual(full);
  });

  it('rejects empty, unknown-key, invalid identity and secret-bearing bodies', () => {
    expect(HostPatchBodySchema.safeParse({}).success).toBe(false);
    expect(HostPatchBodySchema.safeParse({ hostname: 'box', password: 'secret' }).success).toBe(false);
    expect(HostPatchBodySchema.safeParse({ hostname: '' }).success).toBe(false);
    expect(HostPatchBodySchema.safeParse({ hostname: 'bad host' }).success).toBe(false);
    expect(HostPatchBodySchema.safeParse({ username: 'bad user' }).success).toBe(false);
    expect(HostPatchBodySchema.safeParse({ port: 0 }).success).toBe(false);
    expect(HostPatchBodySchema.safeParse({ port: 65536 }).success).toBe(false);
    expect(HostPatchBodySchema.safeParse({ port: 22.5 }).success).toBe(false);
    expect(HostPatchBodySchema.safeParse({ authKind: 'token' }).success).toBe(false);
    expect(HostPatchBodySchema.safeParse(undefined).success).toBe(false);
  });
});

describe('ProjectSchema', () => {
  it('accepts a project with a healthy repo and nulls', () => {
    const project = {
      id: 'project-1',
      name: 'workdeck',
      host,
      rootPath: '/srv/app',
      git: {
        available: true,
        isRepo: true,
        currentBranch: 'main',
        head: '0f1e2d3c',
        worktreeEnabled: true,
      },
      selectedTerminalId: null,
      terminalCount: 2,
      unreadCount: 0,
      workingCount: 1,
      attentionCount: 0,
      lastOpenedAt: null,
    };
    const parsed = ProjectSchema.parse(project);
    expect(parsed.git.currentBranch).toBe('main');
    expect(parsed.selectedTerminalId).toBeNull();
  });

  it('accepts git unavailable with a reason', () => {
    const project = {
      id: 'project-2',
      name: 'notes',
      host: { id: 'host-2', kind: 'local', label: 'Local', connection: 'connected', workdeckAccessEnabled: true },
      rootPath: '/srv/notes',
      git: {
        available: false,
        isRepo: false,
        currentBranch: null,
        head: null,
        worktreeEnabled: false,
        reason: 'git binary not found',
      },
      selectedTerminalId: 'terminal-9',
      terminalCount: 0,
      unreadCount: 0,
      workingCount: 0,
      attentionCount: 0,
      lastOpenedAt: '2026-12-19T07:00:00Z',
    };
    expect(ProjectSchema.safeParse(project).success).toBe(true);
  });

  it('rejects negative counts, unknown enum values and bad timestamps', () => {
    const base = {
      id: 'project-3',
      name: 'x',
      host: { id: 'h', kind: 'local', label: 'L', connection: 'unknown', workdeckAccessEnabled: true },
      rootPath: '/x',
      git: { available: true, isRepo: false, currentBranch: null, head: null, worktreeEnabled: false },
      selectedTerminalId: null,
      terminalCount: 0,
      unreadCount: 0,
      workingCount: 0,
      attentionCount: 0,
      lastOpenedAt: null,
    };
    expect(ProjectSchema.safeParse({ ...base, unreadCount: -1 }).success).toBe(false);
    expect(ProjectSchema.safeParse({ ...base, terminalCount: 1.5 }).success).toBe(false);
    expect(ProjectSchema.safeParse({ ...base, lastOpenedAt: 'Dec 19 2026' }).success).toBe(false);
    expect(
      ProjectSchema.safeParse({ ...base, git: { ...base.git, worktreeEnabled: 'maybe' } }).success,
    ).toBe(false);
  });
});

describe('TerminalSchema', () => {
  it('round-trips a valid terminal', () => {
    expect(TerminalSchema.parse(terminal)).toEqual(terminal);
  });

  it('accepts every baseline font size and rejects off-baseline values', () => {
    for (const fontPx of [10, 12, 14, 16, 18, 20, 22]) {
      const result = TerminalSchema.safeParse({ ...terminal, fontPx });
      expect(result.success, `fontPx ${fontPx} should parse`).toBe(true);
      expect(FontPx.safeParse(fontPx).success).toBe(true);
    }
    for (const fontPx of [9, 11, 13, 24, 0]) {
      expect(TerminalSchema.safeParse({ ...terminal, fontPx }).success, `fontPx ${fontPx} should fail`).toBe(false);
    }
  });

  it('rejects unknown enum values and non-integer unreadCount', () => {
    expect(TerminalSchema.safeParse({ ...terminal, process: 'paused' }).success).toBe(false);
    expect(TerminalSchema.safeParse({ ...terminal, activity: 'thinking' }).success).toBe(false);
    expect(TerminalSchema.safeParse({ ...terminal, unreadCount: 1.5 }).success).toBe(false);
    expect(TerminalSchema.safeParse({ ...terminal, unreadCount: -1 }).success).toBe(false);
  });

  it('requires ISO UTC timestamps', () => {
    expect(TerminalSchema.safeParse({ ...terminal, createdAt: '2026-12-19 07:00:00' }).success).toBe(false);
    expect(TerminalSchema.safeParse({ ...terminal, createdAt: 'not-a-date' }).success).toBe(false);
  });
});

describe('ActivitySchema', () => {
  it('accepts a terminal-scoped activity', () => {
    const activity = {
      id: 'activity-1',
      projectId: 'project-1',
      terminalId: 'terminal-1',
      terminalName: 'Props',
      branch: 'workdeck/props',
      kind: 'turn_complete',
      title: 'Task finished',
      detail: 'The turn completed',
      observedAt: '2026-12-19T07:02:00Z',
      readAt: null,
    };
    expect(ActivitySchema.parse(activity)).toEqual(activity);
  });

  it('accepts a project-level activity with null terminal fields', () => {
    const result = ActivitySchema.safeParse({
      id: 'activity-2',
      projectId: 'project-1',
      terminalId: null,
      terminalName: null,
      branch: null,
      kind: 'artifacts_available',
      title: 'Artifacts ready',
      observedAt: '2026-12-19T07:03:00Z',
      readAt: null,
    });
    expect(result.success).toBe(true);
  });

  it('rejects a missing title and a bad readAt', () => {
    const base = {
      id: 'activity-3',
      projectId: 'project-1',
      terminalId: null,
      terminalName: null,
      branch: null,
      kind: 'generic',
      observedAt: '2026-12-19T07:04:00Z',
      readAt: null,
    };
    expect(ActivitySchema.safeParse({ ...base }).success).toBe(false);
    expect(ActivitySchema.safeParse({ ...base, title: 'x', readAt: 'yesterday' }).success).toBe(false);
  });
});

describe('ArtifactSchema and ArtifactRootSchema', () => {
  const artifact = {
    id: 'artifact-1',
    projectId: 'project-1',
    terminalId: 'terminal-1',
    terminalName: 'Props',
    name: 'report.pdf',
    path: '/srv/app/out/report.pdf',
    sizeBytes: 2048,
    mime: 'application/pdf',
    source: 'discovered',
    registeredAt: '2026-12-19T07:05:00Z',
    modifiedAt: '2026-12-19T07:06:00Z',
    sha256: 'abc123',
    availability: 'available',
  };

  it('round-trips a valid artifact', () => {
    expect(ArtifactSchema.parse(artifact)).toEqual(artifact);
  });

  it('accepts nullable terminal attribution and optional metadata', () => {
    const result = ArtifactSchema.safeParse({
      id: 'artifact-2',
      projectId: 'project-1',
      terminalId: null,
      terminalName: null,
      name: 'log.txt',
      path: '/srv/app/out/log.txt',
      sizeBytes: 0,
      source: 'registered',
      registeredAt: '2026-12-19T07:05:00Z',
      availability: 'missing',
    });
    expect(result.success).toBe(true);
  });

  it('rejects an unknown source, availability and negative size', () => {
    expect(ArtifactSchema.safeParse({ ...artifact, source: 'uploaded' }).success).toBe(false);
    expect(ArtifactSchema.safeParse({ ...artifact, availability: 'expired' }).success).toBe(false);
    expect(ArtifactSchema.safeParse({ ...artifact, sizeBytes: -1 }).success).toBe(false);
  });

  it('round-trips an artifact root', () => {
    const root = {
      id: 'root-1',
      projectId: 'project-1',
      terminalId: null,
      path: '/srv/app/out',
      discoveryEnabled: true,
    };
    expect(ArtifactRootSchema.parse(root)).toEqual(root);
    expect(ArtifactRootSchema.safeParse({ ...root, discoveryEnabled: 'yes' }).success).toBe(false);
  });
});

describe('ErrorBodySchema and OperationSchema', () => {
  it('round-trips an error body with optional field and details', () => {
    const body = {
      error: {
        code: 'VALIDATION_ERROR',
        message: 'body must be an object',
        field: 'name',
        retryable: false,
        requestId: 'req-1',
        details: { offset: 3 },
      },
    };
    expect(ErrorBodySchema.parse(body)).toEqual(body);
  });

  it('rejects an error body missing retryable or requestId', () => {
    expect(
      ErrorBodySchema.safeParse({ error: { code: 'INTERNAL_ERROR', message: 'boom', requestId: 'req-2' } }).success,
    ).toBe(false);
    expect(
      ErrorBodySchema.safeParse({ error: { code: 'INTERNAL_ERROR', message: 'boom', retryable: false } }).success,
    ).toBe(false);
  });

  it('accepts a minimal pending operation and a failed one with error', () => {
    expect(OperationSchema.parse({ id: 'op-1', state: 'pending' })).toEqual({ id: 'op-1', state: 'pending' });
    const failed = {
      id: 'op-2',
      state: 'failed',
      error: { code: 'TMUX_UNAVAILABLE', message: 'tmux 3.2+ required', retryable: true, requestId: 'req-3' },
    };
    expect(OperationSchema.parse(failed)).toEqual(failed);
    expect(OperationSchema.safeParse({ id: 'op-3', state: 'done' }).success).toBe(false);
  });
});

describe('CreateProjectBodySchema', () => {
  it('accepts name, connectionId and rootPath', () => {
    const body = { name: 'workdeck', connectionId: 'conn-1', rootPath: '/srv/app' };
    expect(CreateProjectBodySchema.parse(body)).toEqual(body);
  });

  it('rejects blank strings and missing fields', () => {
    expect(CreateProjectBodySchema.safeParse({ name: '', connectionId: 'c', rootPath: '/x' }).success).toBe(false);
    expect(CreateProjectBodySchema.safeParse({ name: 'x', rootPath: '/x' }).success).toBe(false);
  });
});

describe('CreateTerminalBodySchema', () => {
  it('accepts root directory with shell launch', () => {
    const body = { name: 'Shell', directory: { mode: 'root' }, launch: { runtime: 'shell' } };
    expect(CreateTerminalBodySchema.parse(body)).toEqual(body);
  });

  it('accepts auto directory with branch, baseRef and planId', () => {
    const body = {
      name: 'Props',
      directory: {
        mode: 'auto',
        branch: 'workdeck/props',
        baseRef: 'refs/heads/main',
        planId: 'plan-1',
      },
      launch: { runtime: 'opencode' },
    };
    expect(CreateTerminalBodySchema.parse(body)).toEqual(body);
  });

  it('accepts auto directory without optional baseRef', () => {
    const body = {
      name: 'Docs',
      directory: { mode: 'auto', branch: 'workdeck/docs', planId: 'plan-2' },
      launch: { runtime: 'claude' },
    };
    expect(CreateTerminalBodySchema.parse(body)).toEqual(body);
  });

  it('accepts custom directory with custom launch command', () => {
    const body = {
      name: 'Dev',
      directory: { mode: 'custom', path: '/srv/app/scripts' },
      launch: { runtime: 'custom', command: 'npm run dev' },
    };
    expect(CreateTerminalBodySchema.parse(body)).toEqual(body);
  });

  it('rejects auto directory missing branch or planId', () => {
    const base = { name: 'X', launch: { runtime: 'shell' } };
    expect(CreateTerminalBodySchema.safeParse({ ...base, directory: { mode: 'auto', planId: 'p' } }).success).toBe(
      false,
    );
    expect(
      CreateTerminalBodySchema.safeParse({ ...base, directory: { mode: 'auto', branch: 'workdeck/x' } }).success,
    ).toBe(false);
  });

  it('rejects custom directory without a path', () => {
    const body = { name: 'X', directory: { mode: 'custom' }, launch: { runtime: 'shell' } };
    expect(CreateTerminalBodySchema.safeParse(body).success).toBe(false);
  });

  it('rejects custom launch without a command', () => {
    const body = { name: 'X', directory: { mode: 'root' }, launch: { runtime: 'custom' } };
    expect(CreateTerminalBodySchema.safeParse(body).success).toBe(false);
  });

  it('rejects unknown directory modes and runtimes', () => {
    expect(
      CreateTerminalBodySchema.safeParse({ name: 'X', directory: { mode: 'manual' }, launch: { runtime: 'shell' } })
        .success,
    ).toBe(false);
    expect(
      CreateTerminalBodySchema.safeParse({ name: 'X', directory: { mode: 'root' }, launch: { runtime: 'gemini' } })
        .success,
    ).toBe(false);
  });

  it('rejects a missing name', () => {
    const body = { directory: { mode: 'root' }, launch: { runtime: 'shell' } };
    expect(CreateTerminalBodySchema.safeParse(body).success).toBe(false);
  });
});

describe('PatchProjectBodySchema', () => {
  it('accepts partial updates and a null selectedTerminalId', () => {
    expect(PatchProjectBodySchema.parse({ name: 'renamed' })).toEqual({ name: 'renamed' });
    expect(PatchProjectBodySchema.parse({ selectedTerminalId: null })).toEqual({ selectedTerminalId: null });
    expect(PatchProjectBodySchema.parse({})).toEqual({});
  });

  it('rejects an empty name', () => {
    expect(PatchProjectBodySchema.safeParse({ name: '' }).success).toBe(false);
  });
});

describe('PatchTerminalBodySchema', () => {
  it('accepts name and each baseline fontPx', () => {
    expect(PatchTerminalBodySchema.parse({ name: 'Docs' })).toEqual({ name: 'Docs' });
    expect(PatchTerminalBodySchema.parse({ fontPx: 18 })).toEqual({ fontPx: 18 });
  });

  it('rejects off-baseline fontPx values', () => {
    expect(PatchTerminalBodySchema.safeParse({ fontPx: 11 }).success).toBe(false);
    expect(PatchTerminalBodySchema.safeParse({ fontPx: 24 }).success).toBe(false);
  });
});

describe('WorktreePlanBodySchema', () => {
  it('accepts name and branch with optional baseRef', () => {
    const body = { name: 'props', branch: 'workdeck/props', baseRef: 'refs/heads/main' };
    expect(WorktreePlanBodySchema.parse(body)).toEqual(body);
    expect(WorktreePlanBodySchema.parse({ name: 'docs', branch: 'workdeck/docs' })).toEqual({
      name: 'docs',
      branch: 'workdeck/docs',
    });
  });

  it('rejects a missing branch', () => {
    expect(WorktreePlanBodySchema.safeParse({ name: 'x' }).success).toBe(false);
  });
});

describe('AttachTicketBodySchema', () => {
  it('accepts bounded cols/rows with mode and optional takeover', () => {
    const body = { cols: 120, rows: 32, mode: 'write' as const, takeover: true };
    expect(AttachTicketBodySchema.parse(body)).toEqual(body);
    expect(AttachTicketBodySchema.parse({ cols: 1, rows: 1, mode: 'observe' })).toEqual({
      cols: 1,
      rows: 1,
      mode: 'observe',
    });
  });

  it('rejects out-of-range and non-integer cols/rows', () => {
    for (const patch of [
      { cols: 0, rows: 32 },
      { cols: 120, rows: 0 },
      { cols: 501, rows: 32 },
      { cols: 120, rows: 501 },
      { cols: 120.5, rows: 32 },
      { cols: '120', rows: 32 },
    ]) {
      expect(AttachTicketBodySchema.safeParse({ ...patch, mode: 'write' }).success).toBe(false);
    }
  });

  it('rejects an unknown mode', () => {
    expect(AttachTicketBodySchema.safeParse({ cols: 80, rows: 24, mode: 'admin' }).success).toBe(false);
  });
});

describe('ConfirmedBodySchema', () => {
  it('requires confirmed to be literally true', () => {
    expect(ConfirmedBodySchema.parse({ confirmed: true })).toEqual({ confirmed: true });
    expect(ConfirmedBodySchema.safeParse({ confirmed: false }).success).toBe(false);
    expect(ConfirmedBodySchema.safeParse({}).success).toBe(false);
    expect(ConfirmedBodySchema.safeParse({ confirmed: 'true' }).success).toBe(false);
  });
});

describe('PreferencesPatchSchema', () => {
  it('accepts optional flags with a required version', () => {
    expect(PreferencesPatchSchema.parse({ sounds: false, pushEnabled: true, version: 3 })).toEqual({
      sounds: false,
      pushEnabled: true,
      version: 3,
    });
    expect(PreferencesPatchSchema.parse({ version: 0 })).toEqual({ version: 0 });
  });

  it('rejects a missing or negative version', () => {
    expect(PreferencesPatchSchema.safeParse({ sounds: true }).success).toBe(false);
    expect(PreferencesPatchSchema.safeParse({ version: -1 }).success).toBe(false);
    expect(PreferencesPatchSchema.safeParse({ version: 1.5 }).success).toBe(false);
  });
});

describe('PushSubscriptionBodySchema', () => {
  it('accepts an endpoint with a keys record', () => {
    const body = {
      endpoint: 'https://push.example/sub/abc',
      expirationTime: 1766000000000,
      keys: { p256dh: 'bpk', auth: 'auth' },
    };
    expect(PushSubscriptionBodySchema.parse(body)).toEqual(body);
    expect(PushSubscriptionBodySchema.parse({ endpoint: 'https://push.example/sub/abc', keys: {} })).toEqual({
      endpoint: 'https://push.example/sub/abc',
      keys: {},
    });
  });

  it('rejects a non-URL endpoint and a missing keys record', () => {
    expect(PushSubscriptionBodySchema.safeParse({ endpoint: 'not-a-url', keys: {} }).success).toBe(false);
    expect(PushSubscriptionBodySchema.safeParse({ endpoint: 'https://push.example/sub/abc' }).success).toBe(false);
  });
});

describe('PushSubscriptionRecordSchema, list, response and public key schemas', () => {
  const record = { id: 'sub-1', endpoint: 'https://push.example/sub/abc', createdAt: '2026-12-19T08:00:00.000Z' };

  it('round-trips a subscription record without keys', () => {
    expect(PushSubscriptionRecordSchema.parse(record)).toEqual(record);
    expect(PushSubscriptionResponseSchema.parse(record)).toEqual(record);
    expect(PushSubscriptionListSchema.parse({ items: [record] })).toEqual({ items: [record] });
    const withExtra = PushSubscriptionRecordSchema.parse({ ...record, keys: { p256dh: 'x', auth: 'y' } });
    expect(withExtra).toEqual(record);
    expect('keys' in withExtra).toBe(false);
    expect(PushSubscriptionRecordSchema.safeParse({ id: 'sub-1', endpoint: 'not-a-url', createdAt: record.createdAt }).success).toBe(false);
  });

  it('validates the public key response', () => {
    expect(PushPublicKeySchema.parse({ publicKey: 'abc' })).toEqual({ publicKey: 'abc' });
    expect(PushPublicKeySchema.safeParse({ publicKey: '' }).success).toBe(false);
  });
});

describe('ArtifactRootCreateBodySchema and ArtifactRootPatchBodySchema', () => {
  it('accepts a project-level root (no terminalId) and an explicit null', () => {
    const base = { path: '/srv/app/out', discoveryEnabled: true };
    expect(ArtifactRootCreateBodySchema.parse(base)).toEqual(base);
    expect(ArtifactRootCreateBodySchema.parse({ ...base, terminalId: null })).toEqual({ ...base, terminalId: null });
    expect(ArtifactRootCreateBodySchema.parse({ ...base, terminalId: 'terminal-1' })).toEqual({
      ...base,
      terminalId: 'terminal-1',
    });
  });

  it('rejects a missing discoveryEnabled', () => {
    expect(ArtifactRootCreateBodySchema.safeParse({ path: '/srv/app/out' }).success).toBe(false);
  });

  it('accepts partial patches', () => {
    expect(ArtifactRootPatchBodySchema.parse({ discoveryEnabled: false })).toEqual({ discoveryEnabled: false });
    expect(ArtifactRootPatchBodySchema.parse({ path: '/srv/app/dist' })).toEqual({ path: '/srv/app/dist' });
    expect(ArtifactRootPatchBodySchema.parse({})).toEqual({});
  });
});

describe('DownloadZipBodySchema', () => {
  it('accepts 1 to 100 artifact IDs', () => {
    expect(DownloadZipBodySchema.parse({ artifactIds: ['artifact-1'] })).toEqual({ artifactIds: ['artifact-1'] });
    expect(DownloadZipBodySchema.safeParse({ artifactIds: Array.from({ length: 100 }, (_, i) => `a-${i}`) }).success)
      .toBe(true);
  });

  it('rejects an empty batch, an oversized batch and non-string entries', () => {
    expect(DownloadZipBodySchema.safeParse({ artifactIds: [] }).success).toBe(false);
    expect(DownloadZipBodySchema.safeParse({ artifactIds: Array.from({ length: 101 }, (_, i) => `a-${i}`) }).success)
      .toBe(false);
    expect(DownloadZipBodySchema.safeParse({ artifactIds: [1] }).success).toBe(false);
    expect(DownloadZipBodySchema.safeParse({}).success).toBe(false);
  });
});

describe('RuntimeActivityEventSchema', () => {
  it('accepts supported version-one events and rejects unsupported types', () => {
    const event = {
      schemaVersion: 1,
      eventId: 'evt-1',
      eventType: 'needs_input',
      occurredAt: '2026-01-01T00:00:00.000Z',
      runtimeSessionId: 'session-1',
      parentSessionId: null,
      sourceEvent: 'prompt',
      title: 'Input needed',
    };
    expect(RuntimeActivityEventSchema.parse(event)).toEqual(event);
    expect(RuntimeActivityEventSchema.safeParse({ ...event, eventType: 'terminal_bell' }).success).toBe(false);
    expect(RuntimeActivityEventSchema.safeParse({ ...event, schemaVersion: 2 }).success).toBe(false);
  });
});

describe('v1.1 artifact list, preview, refresh and registration schemas', () => {
  it('validates the artifact list response shape and counts', () => {
    const response = {
      items: [
        {
          id: 'artifact-1',
          projectId: 'project-1',
          terminalId: null,
          terminalName: null,
          name: 'report.md',
          path: '/srv/app/report.md',
          sizeBytes: 12,
          mime: 'text/markdown',
          source: 'discovered',
          registeredAt: '2026-12-19T07:05:00Z',
          availability: 'available',
        },
      ],
      nextCursor: null,
      totalCount: 1,
      countsByTerminal: { 'terminal-1': 0 },
      projectOnlyCount: 1,
    };
    expect(ArtifactListSchema.parse(response)).toEqual(response);
    expect(ArtifactListSchema.safeParse({ ...response, totalCount: -1 }).success).toBe(false);
  });

  it('discriminates bounded preview payloads', () => {
    expect(ArtifactPreviewSchema.parse({ kind: 'text', text: '# hi', truncated: false }).kind).toBe('text');
    expect(
      ArtifactPreviewSchema.parse({
        kind: 'zip_entries',
        entries: [{ name: 'a.txt', sizeBytes: 3, compressedBytes: 2 }],
        truncated: false,
      }).kind,
    ).toBe('zip_entries');
    expect(
      ArtifactPreviewSchema.parse({ kind: 'unsupported', mime: 'text/html', sizeBytes: 5 }).kind,
    ).toBe('unsupported');
    expect(ArtifactPreviewSchema.safeParse({ kind: 'image', bytes: [] }).success).toBe(false);
  });

  it('validates refresh and registration bodies/responses', () => {
    expect(ArtifactRefreshBodySchema.parse({ rootIds: ['root-1'] })).toEqual({ rootIds: ['root-1'] });
    expect(ArtifactRefreshBodySchema.parse({})).toEqual({});
    expect(ArtifactRefreshBodySchema.safeParse({ rootIds: [] }).success).toBe(false);
    const body = { paths: ['./HANDOFF.md'], cwd: '/srv/app', registrationId: 'reg-1' };
    expect(ArtifactRegisterBodySchema.parse(body)).toEqual(body);
    expect(ArtifactRegisterBodySchema.safeParse({ ...body, paths: [] }).success).toBe(false);
    const response = {
      items: [],
      failures: [{ path: './missing.md', code: 'INVALID_PATH', message: 'Path does not exist.' }],
    };
    expect(ArtifactRegisterResponseSchema.parse(response)).toEqual(response);
    expect(
      ArtifactRegisterResponseSchema.safeParse({ items: [], failures: [{ path: './x', code: '', message: 'x' }] })
        .success,
    ).toBe(false);
  });
});
