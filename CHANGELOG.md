# Release notes

## v1.0.0

Workdeck is a self-hosted browser terminal manager for project-scoped parallel
development.

### Included

- Real local and SSH terminal sessions backed by tmux, with reconnect, lifecycle
  controls, and shell, Claude Code, OpenCode, or custom-command launches.
- Project and host management, Git branch/worktree workflows, terminal activity,
  notifications, and scoped artifact registration, discovery, preview, download,
  and ZIP export.
- Responsive mobile/PWA support, push-subscription management, and live
  cross-session state updates.
- Single-user authentication, CSRF and origin checks, SSH host-key trust flows,
  online SQLite backup/restore, and systemd deployment assets.

### Requirements and deployment

Node.js 26, pnpm 12, and tmux are required. See the README for local setup and
[`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) for the supported private-tailnet
deployment model.

### Known limitations

- Deployment acceptance on the target server has not been performed. The systemd
  install, tailnet HTTPS, live browser streaming, reboot/failure matrix, and
  live backup/restore drill remain unverified.
- External push-service delivery, operating-system notification presentation,
  and physical iOS/Android behavior have not been verified.
- Terminal processes are reconciled against tmux reality after restart; they are
  not guaranteed to survive a host reboot.

### Candidate verification

- `pnpm lint`, `pnpm typecheck`, `pnpm build`, and `pnpm test` passed; 744
  automated tests passed. The web build reports the existing large-chunk warning.
- Full-stack browser tests passed (4), including real SSH and mobile/PWA flows.
- Visual comparison passed at desktop and mobile sizes (2).

Do not expose the service directly to the public internet. Review
[`docs/ROADMAP.md`](docs/ROADMAP.md) for the complete verification record and
remaining acceptance work.
