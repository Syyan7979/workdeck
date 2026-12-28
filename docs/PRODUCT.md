# Workdeck product definition

## What it is

Workdeck is a lightweight, self-hosted, single-user **browser terminal manager for parallel development**, scoped to a *project session* and its selected host (the local machine running the server, or a remote SSH host). Each project gets real terminals in a browser: a native shell, Claude Code, OpenCode, or a user startup command, each running in a genuine PTY-backed tmux session on the selected target.

Vocabulary:

- **Host** — the machine terminals run on: `local` (the Workdeck server host, never the browser device) or `ssh` (a remote target).
- **Session (project)** — a named scope binding one host and one root directory, with its own isolated tmux server namespace. Starts empty; terminals are created separately.
- **Terminal** — one tmux session on the project's host: runtime (shell / claude / opencode / custom), directory mode (session root / automatic Git worktree / custom path), branch/cwd observations. Disconnect detaches; only an explicit stop kills the process.
- **Worktree** — an automatically managed sibling checkout (`<session-root>-worktrees/<slug>`) created or reused from locally known refs, never at the expense of the user's existing checkouts.
- **Activity** — observed runtime events (turn complete, needs input, permission requested, errors) scoped to the project, deduped, with read/unread state.
- **Artifacts** — real files registered explicitly or discovered from configured roots, scoped to project/terminal, streamed as authenticated downloads or bounded ZIPs.

## What it is NOT

- No agent orchestration, no custom prompt UI, no provider/model API integration, no editor, no task board, no project-wide tmux UI in the browser.
- No multi-user team features — one authorized owner.
- No telemetry or external uploads; Workdeck never automatically sends files to third parties.
- No silent Git network operations, no forced checkouts, no auto-cleanup of user work.
- The static prototype under `design/reference/v1.2/` is the active design reference, not the product; `design/reference/v1.1/` is preserved as its historical predecessor. Demo data and simulated SSH/VT behavior are not carried into production.

Full behavior contracts: `docs/UI-UX.md`; boundaries: `docs/ARCHITECTURE.md`; API: `docs/API-CONTRACTS.md`; feature gates: `docs/ROADMAP.md`.
