# API contracts — proposed v1

These contracts define the integration boundary for implementation; none are live in the exported prototype. JSON REST under /api/v1, same-origin authenticated browser session, time in UTC ISO 8601, opaque UUIDs. JSON keys camelCase. All state-changing requests require CSRF token; use Idempotency-Key on create and restart; repeated identical request yields same operation/result, mismatched payload yields 409. Server validates every path and target, never trusts client probe.

## Shapes
```ts
type Host = { id: string; kind: 'local'|'ssh'; label: string;
 hostname?: string; port?: number; username?: string;
 connection: 'connected'|'disconnected'|'unknown'; workdeckAccessEnabled: boolean; };
type Project = { id: string; name: string; host: Host; rootPath: string;
 git: { available: boolean; isRepo: boolean; currentBranch: string|null;
  head: string|null; worktreeEnabled: boolean; reason?: string };
 selectedTerminalId: string|null; terminalCount: number; unreadCount: number;
 workingCount: number; attentionCount: number; lastOpenedAt: string|null };
type Terminal = { id: string; projectId: string; name: string;
 directoryMode: 'root'|'auto'|'custom'; cwd: string; branch: string|null;
 baseRef: string|null; runtime: 'shell'|'claude'|'opencode'|'custom';
 fontPx: number; transport: 'connected'|'disconnected'|'unknown';
 process: 'starting'|'running'|'stopped'|'error'|'unknown';
 activity: 'idle'|'working'|'turn_complete'|'needs_input'|'permission_required'|'unknown';
 unreadCount: number; createdAt: string; updatedAt: string; };
type Activity = { id: string; projectId: string; terminalId: string|null;
 terminalName: string; branch: string|null; kind: string; title: string;
 detail: string; observedAt: string; readAt: string|null };
type ErrorBody = { error: { code: string; message: string;
 field?: string; retryable: boolean; requestId: string; details?: unknown } };
type Operation = { id: string; state: 'pending'|'running'|'succeeded'|'failed';
 result?: unknown; error?: ErrorBody['error']; };
```

## Auth and host browsing

| Method/path | Request | Response |
|---|---|---|
| GET /auth/session | — | userId, csrfToken; 401 if no session |
| POST /auth/login | deployment-specific credential (decide G0) | session cookie + userId |
| POST /auth/logout | — | 204, revoke tickets and sockets |
| GET /hosts | — | hosts array, local default |
| POST /host-connections | kind, hostname?, port?, username?, authKind, credentialRef? | connectionId, state: ready/challenge/error, Host if ready |
| POST /host-connections/:id/challenges/:challengeId | fingerprint acceptance or ephemeral auth response | ready or next challenge |
| DELETE /host-connections/:id | — | 204 cancel/expire draft |
| POST /hosts/:id/disconnect | no body | 204 |
| GET /host-connections/:id/directories?path=... | ready draft, URL-encoded path | canonicalPath, parentPath, homePath, entries [{name,path,isDirectory,accessible}], nextCursor? |
| GET /hosts/:id/directories?path=... | persisted host | same listing |
| POST /host-connections/:id/probe-directory | path | canonicalPath, accessible, git info |
| POST /projects/:id/probe-directory | path | same info on project host |

Connection challenges include host-key fingerprint, key-change warning, password or key passphrase prompt; secure one-use, expire and do not store response. Draft connections expire; ready connections authorize browse; no unauthenticated credential transport. Paths are absolute or server-expanded home paths. Directory lists paginated, directories only, inaccessible states explicit. No SSH password in URL/GET/logs.

`Host.workdeckAccessEnabled` is public policy state, separate from observed `connection` state. Disconnect disables Workdeck access; target-backed Workdeck operations fail with 409 `HOST_ACCESS_DISABLED`. Existing-host reconnect is an explicit Connect action: only successful draft finalization reenables access; failures and cancellation leave it disabled. Disconnect closes Workdeck SSH attachments but leaves remote tmux sessions running, and blocks new target work and probes until Connect. Internal `workdeck_access_generation` advances only on an enabled-to-disabled transition; it is not public and invalidates old attach tickets even after reconnect.

## Projects and terminals

| Method/path | Request | Response |
|---|---|---|
| GET /projects?q=... | search optional | Project[] |
| POST /projects | name, connectionId, rootPath | 201 Project, starts empty |
| GET /projects/:id | — | Project + Terminal[] |
| PATCH /projects/:id | name?, selectedTerminalId? | Project |
| POST /projects/:id/open | — | Project + terminals, updates lastOpenedAt |
| DELETE /projects/:id | confirmedStop=true query (explicit confirmation) | 202 Operation or 409 if active and unconfirmed |
| GET /projects/:id/git/branches?q=... | searchable refs | {currentBranch,head,branches:[{ref,label,kind,commit}],worktreeEnabled,reason?} |
| POST /projects/:id/worktree-plan | name, branch, baseRef | {planId,expiresAt,action:create/reuse,canonicalPath,branch,baseCommit,existingBranch,warning?} |
| POST /projects/:id/terminals | CreateTerminal below | 202 Operation |
| GET /projects/:id/terminals/:tid | — | Terminal |
| PATCH /projects/:id/terminals/:tid | name?, fontPx? | Terminal |
| POST /projects/:id/terminals/:tid/stop | confirmed:true | 202 Operation |
| POST /projects/:id/terminals/:tid/restart | confirmed:true | 202 Operation |
| DELETE /projects/:id/terminals/:tid | confirmedStop=true; forgetUnreachable explicit only | 202 Operation |
| GET /operations/:id | — | Operation, poll or use SSE update |

```json
{
  "name": "Props",
  "directory": {
    "mode": "auto",
    "branch": "workdeck/props",
    "baseRef": "refs/heads/main",
    "planId": "opaque-validated-preview"
  },
  "launch": {"runtime": "opencode"}
}
```

Alternative directory objects: {"mode":"root"} or {"mode":"custom","path":"/absolute/path"}. Custom launch: {"runtime":"custom","command":"npm run dev"}. Base ref optional for existing branch; server resolves authoritative commit and checks plan consistency. If branch omitted server may derive from slug, but UI should submit the displayed branch. Never accept arbitrary tmux socket names from browser. Font choices 10/12/14/16/18/20/22 per baseline. 202 operations return eventual resource in result; client waits and surfaces pending/errors, not fake terminal.

## Terminal byte stream
POST /projects/:id/terminals/:tid/attach-ticket with {cols,rows,mode:"write"|"observe",takeover?:boolean}; returns {ticket,expiresAt,wsUrl}. Short lifetime, one-use bound to auth session/terminal; same-origin cookie and strict Origin check on WSS /terminal-stream. Never put long-lived credential in URL; ticket sent as first control frame or negotiated secure protocol; close if no auth within timeout. 

- Client JSON control: {"type":"attach","ticket":"..."}, {"type":"resize","cols":120,"rows":32}, {"type":"detach"}, {"type":"ping"}.
- Server JSON control: {"type":"ready","terminalId":"...","writer":true,"resync":"redraw"}, {"type":"state","terminal":{...}}, {"type":"writer-revoked"}, {"type":"error","code":"...","message":"..."}, {"type":"pong"}.
- Binary WS frames client → server are raw terminal input bytes from xterm (encode UTF-8, handle onBinary correctly). Server → client binary frames are raw terminal output; feed xterm.write without HTML or line transformations. Resize/control JSON is distinct from raw terminal bytes. Bound frame sizes and cols/rows (implementation limits documented and enforced); use flow control. Reject input from observers.
- Disconnect detaches only, does not stop session. Reattach on reconnect and redraw; no promise of lossless output history or input replay. Server may close on slow consumer; status visible. Use application-level heartbeat if needed. Stop/restart is REST, never inferred from closing socket. 1008 policy, 1011 server failure, 1013 temporary overload.

## Activity and preferences
GET /projects/:id/activity?unread=true&cursor=...&limit=50 → {items:Activity[],nextCursor,unreadCount}; PATCH /projects/:id/activity/:eventId {"read":true} → Activity; POST /projects/:id/activity/read-all {"through":"timestamp-or-server-cursor"} → {unreadCount}; use cutoff so newly arrived alerts are not mistakenly cleared. Event click sets read and selects terminal only if still in project.
GET /preferences → {sounds,pushEnabled,version}; PATCH /preferences {sounds?,pushEnabled?,version} → authoritative new version and settings. Version conflicts refresh. POST /push/subscriptions browser subscription object; DELETE /push/subscriptions/:id; GET /push/public-key → VAPID public key. Enable only after permission/subscription succeeds. No raw endpoint credentials sent to other users.
GET /events (SSE; session cookie) events project.updated, terminal.updated, activity.created, activity.read, operation.updated, host.updated. Each event contains id, type, projectId if relevant, occurredAt, payload; use Last-Event-ID for bounded replay where implemented, otherwise send resync_required and fetch REST. No terminal byte data. Event ID is server-ordered opaque cursor, not timestamp. Scoped to user visibility; no other project activity shown in the notification popover. Push deep link /projects/:id?terminal=:tid&event=:eventId (proposed routing); authenticate before focusing.

Host-side adapter ingestion is not a public browser endpoint. Use local scoped IPC or authenticated per-instance event token, runtime ID/terminal ID/instance generation/dedupe key, observedAt, normalized kind/detail. Verify foreground scope and source; no secrets.

## Error mapping
400 VALIDATION_ERROR / INVALID_BRANCH / INVALID_PATH; 401 AUTH_REQUIRED; 403 FORBIDDEN / PATH_POLICY / HOST_KEY_REJECTED; 404 PROJECT_NOT_FOUND / TERMINAL_NOT_FOUND / DIRECTORY_NOT_FOUND; 409 WORKTREE_PATH_CONFLICT / PLAN_STALE / IDEMPOTENCY_CONFLICT / TERMINAL_ACTIVE / WRITER_CONFLICT / VERSION_CONFLICT; 422 GIT_UNAVAILABLE / NOT_GIT_REPO / UNBORN_HEAD / RUNTIME_NOT_FOUND / TMUX_UNAVAILABLE; 502 SSH_AUTH_FAILED / SSH_HOST_KEY_CHANGED; 503 HOST_UNREACHABLE / TRANSPORT_UNAVAILABLE; 429 RATE_LIMITED; 500 INTERNAL_ERROR. Safe error messages, never command stderr containing secrets. UI retains modal inputs and links remedy/retry; no duplicate operation. Status unknown vs missing is a distinct outcome.

## v1.1 artifacts (proposed typed contracts)

Every route uses existing same-origin authentication and resource authorization; registration from CLI uses scoped instance authorization, not an unauthenticated public endpoint.

```ts
type Artifact = { id: string; projectId: string; terminalId: string|null;
 terminalName: string|null; name: string; path: string; sizeBytes: number;
 mime: string; source: 'registered'|'discovered'; registeredAt: string;
 modifiedAt: string; sha256?: string; availability: 'available'|'missing'|'changed'|'unreachable'|'denied' };
type ArtifactRoot = {id: string; projectId: string; terminalId: string|null;
 path: string; discoveryEnabled: boolean};
```

| Method/path | Request | Response |
|---|---|---|
| GET /projects/:id/artifacts?terminalId=...&type=...&q=...&cursor=... | filters optional | {items:Artifact[],nextCursor,totalCount,countsByTerminal,projectOnlyCount} |
| GET /projects/:id/artifacts/:artifactId | — | Artifact (fresh availability) |
| GET /projects/:id/artifacts/:artifactId/preview | bounded view | {kind:text/zip_entries/unsupported,text?,entries?,truncated?} or safe raster image |
| GET /projects/:id/artifacts/:artifactId/download | — | authenticated streamed attachment |
| POST /projects/:id/artifacts/download-zip | {artifactIds:string[]} | authenticated streamed ZIP, collision-safe entries |
| GET /projects/:id/artifact-roots | — | ArtifactRoot[] |
| POST /projects/:id/artifact-roots | {terminalId?,path,discoveryEnabled} | 201 ArtifactRoot after target validation |
| PATCH /projects/:id/artifact-roots/:rootId | {discoveryEnabled?,path?} | ArtifactRoot after validation |
| DELETE /projects/:id/artifact-roots/:rootId | — | 204 removes discovery config only, no file deletion |
| POST /projects/:id/artifacts/refresh | rootIds optional | 202 Operation |
| POST /terminal-artifacts/register | Host-side authenticated scoped instance token; {paths:string[],cwd:string,registrationId:string} | {items:Artifact[],failures:[{path,code,message}]} |

The server derives host/project/terminal identity from validated runtime token, never from trusted client claims; validates actual terminal-relative paths and allowed roots. Registration retries with same registrationId dedupe. Paths resolve on target and must not escape policy. Multi-file downloads validate every ID before response; enforce limits and abort on transfer failure, not silently omit. GET preview is inert, bounded; unsupported file metadata only; no executable content. For changed file metadata re-probe before serving; communicate actual state (409 ARTIFACT_CHANGED where confirmation needed). Add ARTIFACT_NOT_FOUND (404), ARTIFACT_UNAVAILABLE (409/503), ARTIFACT_PATH_DENIED (403), ARTIFACT_TOO_LARGE (413), ARTIFACT_PREVIEW_UNSUPPORTED (422), ARTIFACT_BATCH_LIMIT (413). No raw SSH stderr or credentials.

SSE artifact.created, artifact.updated, artifact.availability, artifact.counts plus existing activity.created kind=artifacts_available and nullable terminalId. Event payload contains projectId, artifactIds or count, scope terminal/project, safe details and cursor. Client selects relevant artifact scope, marks activity read; ordinary runtime activity still targets terminal. Push may deep-link to artifact scope after auth, not an external upload. Refine types during implementation with documented compatibility changes.
