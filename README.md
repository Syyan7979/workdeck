# Workdeck

A lightweight self-hosted browser terminal manager for parallel development, scoped to a project session and its local/SSH host. Run a native shell, Claude Code, OpenCode or a custom startup command in a real terminal; keep parallel work per project; never an agent orchestrator, prompt UI, editor or task board.

**Status: v1.3.2.** Workdeck provides real local and SSH terminal sessions, Git/worktree workflows, runtime launches, activity and artifact management, mobile/PWA support, and backup/recovery tooling. Direct reloads of project deep links now serve the app shell. Mobile layouts include coarse-pointer tablets up to 1200 CSS px; alternate-buffer swipes page through terminal output for every runtime, and the Paste helper works across runtimes with pending-state and clipboard error feedback. The terminal uses bundled Noto Sans Mono regular and bold fonts, and observer sessions can explicitly take over terminal writing with a compact control that does not dim output. Terminal sizing waits for stable visible geometry and socket readiness; browser-side fallback fonts cover common TUI symbols and Powerline glyphs, not all arbitrary PUA glyphs. Real-browser checks cover terminal font and first-render sizing behavior, but pixel-level glyph appearance has not been verified. Mobile terminal fitting uses the measured actual xterm scrollbar reservation, avoiding a phantom 14px reservation on overlay-scrollbar browsers; at 390px this yields 55 columns instead of 53, and the full-width host and PTY `stty size` match. Tests confirm alignment with no page overflow, but physical-device behavior remains unverified. Notification activity events are full-width and aligned consistently. Terminal sizing is constrained to its available pane width. SSH terminal actions require a connected host with Workdeck access enabled, and host reconnection stays in the project header. Claude artifact instructions use the session-scoped Workdeck CLI path. The G6 deployment code is ready, but acceptance on the target server has not been run; see [`docs/ROADMAP.md`](docs/ROADMAP.md) and [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) for verified behavior and remaining limits. Do not expose the service directly to the public internet; the documented deployment is private-tailnet only.

The historical static prototype is preserved byte-immutable under `design/reference/v1.1/`. The active successor design is `design/reference/v1.2/`; production reuses its approved layout/CSS foundations rather than redesigning. Notifications are available only from the bell popover; the Artifacts drawer retains its approved layout and adds client-side sorting.

## Walkthrough

![Animated walkthrough of the Workdeck workspace](docs/media/workdeck-tour.gif)

[Watch the full Workdeck walkthrough recording](docs/media/workdeck-tour.webm).

## Prerequisites

- Node.js 26 (verified against v26.13.0)
- pnpm 12
- tmux (required on each local or SSH terminal host)
- git

## Setup

```sh
cp .env.example .env
pnpm install
pnpm build
```

## Commands

| Command | Purpose |
|---|---|
| `pnpm dev:server` | Run the Fastify server with tsx watch (binds 127.0.0.1:8787) |
| `pnpm dev:web` | Run the Vite dev server (port 5173, proxies `/api` and `/terminal-stream` to the server) |
| `pnpm build` | Build all workspace packages |
| `pnpm lint` | ESLint (flat config) across the repo |
| `pnpm typecheck` | `tsc --noEmit` in every package |
| `pnpm test` | Vitest run across the workspace |
| `pnpm db:generate` | Generate Drizzle migrations from the schema (packages/database) |
| `pnpm db:migrate` | Apply Drizzle migrations |
| `pnpm test:visual` | Playwright visual baseline against the immutable reference (run `pnpm exec playwright install chromium` first) |

CI (`.github/workflows/ci.yml`) runs lint, typecheck, build and vitest on Node 26. The Playwright visual baseline runs locally for now; it captures the immutable comparison screenshots in `tests/visual/baseline/`.

## Documentation

See `docs/` — start with `docs/PRODUCT.md`, then `docs/UI-UX.md`, `docs/ARCHITECTURE.md`, `docs/API-CONTRACTS.md` and `docs/ROADMAP.md`. Implementation decisions are recorded in `docs/DECISIONS.md`; progress in `docs/WORKLOG.md`.

## Verify the design references

The historical reference and active successor must match their checksums:

```sh
cd design/reference/v1.1 && sha256sum -c verification/SHA256SUMS
cd ../v1.2 && sha256sum -c verification/SHA256SUMS
```

## License

Workdeck is licensed under the GNU General Public License v3.0 only. See
[`LICENSE`](LICENSE).
