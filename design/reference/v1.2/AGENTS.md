# Workdeck agent instructions

## Product
A lightweight self-hosted browser terminal manager for parallel development, scoped to a project session and its local/SSH host. Use native shell, Claude Code, OpenCode or user startup command in real terminal. Never add agent orchestration, custom prompt UI, provider API, editor, task board or project-wide tmux UI.

## Read first
- README.md
- docs/UI-UX.md (approved product behavior)
- docs/ARCHITECTURE.md and docs/API-CONTRACTS.md (proposed design)
- docs/ROADMAP.md (gate sequence and tests)
- docs/ARTIFACTS.md and docs/STACK.md (approved feature and selected stack)
- MASTER-IMPLEMENTATION-PROMPT.md (complete implementation task)
- design/README.md and actual interactive viewport references

## Design lock
The v1.1 export is preserved as an immutable historical snapshot; v1.2 is the active successor. Verify this package with `sha256sum -c verification/SHA256SUMS` from its root. Build production separately and reuse original styling and structure, replacing fake state and fake VT rendering with real services and xterm.js. Do not redesign. Retain fixed 258px sidebar, no tabs, full height right terminal, terminal-only footer, card navigation, notifications popover-only interaction, unchanged Artifacts drawer and responsive mobile flow. Production removes demo label, mock data and fake SSH notices; do not alter reference. Settings switches autosave; no Done CTA or duplicate font control.

## Implementation principles
- Start fresh, preserve no dependency on old agents-team repo.
- Keep project and terminal IDs immutable; names are display text. One isolated tmux server namespace per project and separate session per terminal; detach vs stop must differ.
- SQLite metadata and activity; actual processes reside on selected target. Never store terminal keystrokes or output. No fake running/done signals.
- Git: target-side probes, default workdeck/<slug>, current project branch base, safe sibling worktree path, explicit existing branch reuse. No force, reset, cleanup, automatic stash, unwanted fetch or checkout changes. Preserve dirty worktrees and never delete Git data with terminal/session removal.
- Auth from first real shell, private HTTPS/WSS, CSRF/Origin and per-resource authorization, short attach tickets, trusted SSH keys and safe credential handling; no anonymous interfaces.
- No credentials or raw terminal data in source, logs, fixtures or handoffs.
- Keep API schemas typed; use migrations and operation idempotency; reconcile instead of assuming DB status reflects host. Handle transport/process/runtime independently.
- Prefer small testable vertical slices. Do not silently change approved UI or widen scope. If necessary production semantics require visible changes, present narrowly scoped evidence and seek owner approval.

## Completion per gate
Run unit, integration, UI responsive and security tests as appropriate. Report exact commands, actual outcomes, unresolved risks and evidence; never claim external CLI integration or device compatibility that was not tested. Commit cleanly, record migration/rollback, test reconnect and failure states. Proceed through verified gates autonomously under the master prompt; obtain owner acceptance for material design/scope or infrastructure decisions.

## v1.1 scope

Use React, Vite, TypeScript, Fastify, Node.js, Drizzle and pnpm as selected in STACK.md. Implement artifacts in G4A, including project/terminal scope, final icon badge styling, previews, authenticated individual/bulk downloads, configured directory discovery and explicit CLI registration. No automatic attribution in shared worktrees and no automatic external sharing. Preserve actual files when removing terminal/project records. The prototype contains synthetic artifact downloads only; do not incorporate synthetic behavior in production. Follow the master implementation prompt through all gates; report evidence and push each verified milestone instead of stopping at a scaffold.
