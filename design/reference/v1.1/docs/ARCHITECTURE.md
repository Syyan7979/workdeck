# Backend architecture — proposed v1.1

## Boundaries
Single-user, self-hosted service on devbox (Linux first), reachable securely from Mac, ThinkPad and phone. No dependency on the old agents-team repo, no provider SDK or orchestration. Local means machine running server; SSH means remote target selected for the project. Browser is untrusted even on private network.

```text
Browser/PWA (approved UI + xterm.js)
     HTTPS REST + authenticated WSS
                  |
Workdeck service (Node.js + TypeScript; Fastify proposed)
  | SQLite: projects / terminals / preferences / activity
  | terminal manager: node-pty + transport + attachment registry
  | host manager: local runner or OpenSSH transport
  | git / filesystem service; runtime event adapters
  | notifications: SSE and optional Web Push
                  |
       local host OR remote SSH host
       isolated tmux server per project
         independent tmux session per terminal
          shell / Claude Code / OpenCode / custom
                actual working directory
```

Use same-origin static asset serving + API, reverse proxy HTTPS/WSS through the user's private tailnet. Node/Fastify, node-pty, xterm.js with fit addon, SQLite driver and OpenSSH are recommended implementation choices, not measured version compatibility. Pin versions and validate on supported OS during G0. No container requirement on remote hosts; install tmux/Git/CLI as needed. Browser never receives SSH private key.

## Persistence and ownership
SQLite WAL, foreign_keys=ON, migrations and busy timeout. UUIDs (opaque stable IDs). ISO UTC times. Transactionally persist metadata and read state; DB is source of intended inventory, target tmux is source of live process state. Never store raw scrollback or keystrokes in SQLite. Limit activity detail length and redact secrets. Backend DB and key storage private filesystem permissions.

Logical schema (column listing; migrations must specify indexes, NOT NULL and constraints):
- hosts(id PK, kind local|ssh, label, hostname, port, username, auth_kind, credential_ref nullable, trusted_host_key_ref, created_at, updated_at). Unique ID not hostname; no raw secrets.
- projects(id PK, host_id FK, name, root_path, canonical_repo_id nullable, tmux_namespace UNIQUE, selected_terminal_id nullable, created_at, updated_at, last_opened_at, lifecycle).
- terminals(id PK, project_id FK, name, directory_mode root|auto|custom, cwd, worktree_id nullable, branch nullable, base_ref nullable, runtime shell|claude|opencode|custom, startup_command nullable, tmux_session_name, font_px, desired_state, lifecycle, created_at, updated_at, exited_at nullable). Unique(project_id, tmux_session_name). Branch/cwd are observations where appropriate, not commands to force checkout.
- worktrees(id PK, host_id FK, repo_common_dir, path, branch_ref nullable, created_by_workdeck, created_at); unique(host_id,path); record may point to externally existing checkout; never assume ownership of branch.
- activity(id PK, project_id FK, terminal_id nullable FK, kind, title, detail, observed_at, read_at nullable, source, dedupe_key, state_snapshot nullable). Unique(project_id,dedupe_key); indexed(project_id,observed_at), unread partial index. Terminal removed: set nullable ID or use retained tombstone/snapshot.
- preferences(user_id PK, sounds, push_enabled, updated_at, version).
- push_subscriptions(id PK, user_id, endpoint, keys_encrypted, created_at, revoked_at); endpoint unique.
- operations(id PK, project_id nullable, idempotency_key, operation_type, request_fingerprint, state, result_ref nullable, safe_error nullable, created_at, updated_at). Used for resolving create/stop after crashes, scoped to authenticated user.

Credentials: use existing OpenSSH config/agent references where possible; password/PIN/secret ephemeral unless explicit opt-in to OS keyring/encrypted secret store. SQLite holds only references. Do not persist auth challenge responses, passwords, private keys or raw SSH commands. Respect known_hosts and explicit fingerprint trust flow, never StrictHostKeyChecking=no.

## Terminal lifecycle and tmux
Use a dedicated tmux socket namespace per immutable project UUID (e.g. tmux -L wd-<id>); a distinct tmux session per terminal UUID (wd-t-<id>). Server runs on selected target, including remote SSH target. Never run an inner tmux UI in browser as product navigation; browser attaches directly to the named session through a PTY, receiving its actual VT stream. Dedicated tmux configuration uses status off, no UI navigation/prefix shortcuts that conflict with CLI; don't change user's default tmux config or server. Avoid killing other tmux sessions. Validate tmux version and control mode/attach design experimentally. Use xterm terminal type supported on target (e.g. xterm-256color), UTF-8 and fit/resizes; metadata label in UI remains as designed. Names/path args use explicit argv; for remote shell commands construct safe fixed-script protocol or carefully quote every argument, reject invalid input; custom user command is explicitly intentional code execution.

Creation: validate host/root/runtime and worktree plan; reserve ID and operation in SQLite; perform git operation if needed using repo lock; create tmux session with resolved cwd (tmux new-session -d -s <id> -c <path> and controlled launcher); inspect outcome; commit inventory. On crash reconciliation probes reserved ID before retry. No duplicate shells on repeat request. Failure preserves any created worktree for recovery and reports precise state. Never auto-clean dirty files.

Attach: authorize project and terminal, query tmux on correct host; spawn node-pty running local tmux attach or ssh -tt with safe fixed target attach; relay binary VT bytes over WSS. Resize PTY and tmux sizing policy; one active writer per terminal for v1, most recent explicit takeover wins with visible read-only state for prior writer. Multiple observers optional after proof of terminal size/resync correctness. No output parsing for authoritative AI completion. Bounded buffers and backpressure; do not let a stale client exhaust memory. When browser disconnects, detach/close its PTY/SSH attachment only; tmux session continues. SSH transport disconnect is not stopped state.

Reconnect: reconnect WSS with backoff/jitter, reattach to existing tmux session, request redraw and report lost transient bytes; tmux retains live screen/limited scrollback, not guaranteed complete history. Do not replay buffered user input. Workdeck service restart reconciles stored IDs and actual tmux sessions; host unreachable -> unknown/disconnected, not dead. Host reboot or tmux crash can terminate processes; distinguish missing session and offer explicit restart, never pretend process survived. Stop kills only selected managed session after confirmation; restart explicitly creates a new process in existing cwd; delete metadata only after confirmed stop or explicit forget if unreachable; no Git cleanup. Project removal confirms stop all its managed terminals, cannot silently kill unmanaged tmux.

## Git/worktree algorithm
Run checks on target: git available; git -C root rev-parse --show-toplevel, --git-common-dir, symbolic-ref --short HEAD, rev-parse --verify HEAD; handle linked checkout and detached/unborn states. Fetch branches with git for-each-ref (local heads and locally stored remote refs), worktree list --porcelain; validate git check-ref-format --branch and resolve base commit. Use canonical root sibling directory (<session-root>-worktrees) and slug; enforce target permissions and allowed directories, collisions, symlinks, repository identity. Reuse exact existing branch checked out in accessible location; existing branch not checked out uses git worktree add <path> <branch>; new branch uses git worktree add -b <branch> <path> <base-commit>. Never force, checkout main root, reset, or delete. Acquire per host/common-dir lock; recheck actual paths/refs after preview and before create. Reject plan changes with 409; display refreshed preview. Do not roll back a checkout with user changes. Custom path validates executable directory without Git requirement. Git metadata is host-side truth.

## Runtime state and events
Independent transport (connected/disconnected/unknown), process (starting/running/stopped/error/unknown), and runtime activity (working/idle/needs_input/permission_required/turn_complete/unknown). Shell can be running and activity unknown; avoid fabricating AI progress. Real process/host observations plus explicit CLI integration via supported hooks/plugins after verifying official capabilities. Per-terminal scoped token or local event socket, bound to project/terminal ID and instance generation; reject stale/forged events. Normalize, dedupe, persist and stream activity; foreground turn-level signals only, ignore nested subagent signals unless explicitly relevant. Fallback terminal bell is labeled generic attention, not task finished. No model monitoring of all output. User-facing notification detail must not contain secrets. Optional push for opted-in user and meaningful events, with explicit permissions and unsubscribe; notification URL focuses project/terminal/event after auth. Do not require browser open to keep process running.

## Security, deployment and reliability
This is remote code execution by design for the authorized owner. Authentication mandatory from first real terminal; cookie Secure HttpOnly SameSite, CSRF protection and strict Origin for WebSocket/API mutations, short attach tickets, authorization for every ID, rate/range limits. No anonymous terminal endpoints, broad CORS or public bind by default. Tailscale/private network + HTTPS, single dedicated non-root service account and limited filesystem scope; risk of full user shell access remains intentional. Avoid path traversal and shell injection in metadata, enforce target policy on server. For SSH, validate hostname/account/port, constrain targets according to operator policy, verify host key and prompt on changes; no automatic trust. Credential refs never sent to browser. Sanitize terminal-controlled title/link metadata and treat terminal output as untrusted text/VT bytes, never HTML. No secret logging. Backup SQLite using online backup, test restore and migration; persist config separately. Structured logs only identifiers, safe errors and operation duration; no terminal output/input. Handle bounded scrollback, idle attachment timeout (not process kill), graceful shutdown, unreachable hosts, stale records and concurrent requests. Production acceptance needs security tests before any remote exposure.

## v1.1 artifact registry and selected stack

STACK.md specifies the selected production React/Vite/TypeScript and Fastify/Node/Drizzle stack. ARTIFACTS.md specifies the scoped registry, configured discovery plus explicit CLI registration, SQLite metadata, authenticated local/SSH streaming and bounded ZIP generation. Add artifact_roots (id, project_id, terminal_id nullable, host_id, canonical_path, discovery_enabled, created_at) and artifacts (id PK, project_id FK, terminal_id nullable FK, terminal_name_snapshot, host_id FK, canonical_path, display_name, size_bytes, mime, source, registered_at, modified_at, sha256 nullable, availability, last_verified_at), dedupe by project/host/canonical path, indexes on project/terminal/source/time. Explicit registration provides attribution; shared-root discovery defaults to project-level. Do not record actual creator when unknown. Artifact terminal removal keeps metadata with nullable ID and snapshot. Use streaming and enforce file access on target; no separate storage service. Project-level events may have nullable terminal ID. Do not store artifact bytes in SQLite. No external uploads. See API-CONTRACTS.md extension.
