# Release notes

## v1.3.2 — 2027-01-02

- Fixed mobile terminal fitting to use the measured xterm scrollbar reservation,
  avoiding a phantom 14px reservation on overlay-scrollbar browsers. At 390px,
  this yields 55 columns instead of 53; the full-width host and PTY
  `stty size` now match.
- Tests confirm terminal alignment with no page overflow. Physical-device
  behavior remains unverified.

### Verification

- Focused G5 mobile e2e passed (**1 test**). Full `pnpm test` passed
  (**783 tests**: shared 85, database 16, web 394, server 269, scripts 19);
  typecheck, lint, and build passed. `git diff --check` passed.
- Test output included jsdom canvas `getContext()` and performance advisory
  notices. The build reported a **879.94 kB** Vite chunk over the **500 kB**
  warning threshold.

## v1.3.1 — 2027-01-02

- Added browser-side fallback fonts for common TUI symbols and Powerline
  glyphs. This does not guarantee coverage for all arbitrary private-use-area
  (PUA) glyphs.
- Terminal sizing now waits for stable visible geometry and sends the final
  grid after the socket is ready.
- Added a browser assertion for the first-render desktop terminal grid.

### Verification

- Full `pnpm test` passed: **799 tests**, plus **19 script tests**.
  Typecheck, lint, and build passed. The focused terminal unit test passed
  (**1 target**), and the focused initial-grid Playwright e2e passed
  (**1 test**).
- The earlier browser-font e2e passed (**3 tests**) on alternate ports.
  Test output included jsdom canvas `getContext` and environment-performance
  notices; the build reported a **879.53 kB** Vite chunk over the **500 kB**
  warning threshold.

## v1.3.0 — 2027-01-02

- Redesigned the mobile terminal accessory toolbar with composer, snippet,
  clipboard, and More controls. Terminal input continues through the active
  writer path: `TerminalInputHandle` sends it over the binary WebSocket to the
  active writer PTY.
- Added minimal localStorage-backed snippet persistence. Physical iOS Safari
  behavior, including clipboard fallback, was not verified.

### Verification

- Combined verification passed: frozen install, workspace typecheck, lint,
  build, and tests (**780**: shared 85, database 16, web 391, server 269,
  scripts 19); web suite (**26 files, 391 tests**); e2e (**4**); visual tests
  (**20 passed, 2 skipped**). Focused checks also passed for terminal input
  (43), panels (4), toolbar (6), final wire (22), and a 110-test regression
  rerun; associated typechecks passed.
- Browser-emulated e2e used the default **390×844** viewport. Viewports
  320, 375, 402, 430, and 768, and live interactions with Claude Code,
  OpenCode, tmux, Vim, Nano, and SSH were not individually tested. Physical
  iOS Safari was unavailable. No mobile screenshots were captured.

## v1.2.3 — 2027-01-02

- Added a compact observer takeover control that does not dim terminal output.
- Terminal fit and resize now run reliably after pane visibility changes and
  socket readiness.
- Added real-browser checks for the bundled terminal fonts; pixel-level glyph
  appearance was not verified.

### Verification

- Final `pnpm test`, `pnpm typecheck`, `pnpm lint`, and `pnpm build` passed.
  The full test suite reports **769 tests**: shared 85, database 16, web 380,
  server 269, and scripts 19. Focused TerminalPane Vitest passed (41 tests).
- The Playwright spec passed (3 tests) on alternate ports after a
  clipboard-timeout retry. Test output included jsdom canvas and
  environment-performance notices; the build reported the existing web chunk
  larger than 500 kB warning.

## v1.2.2

- SSH terminal actions now require a connected host with Workdeck access
  enabled. Terminal lists remain visible while unavailable, and reconnection
  stays in the project header; local terminal actions are unchanged.
- Claude artifact instructions now use the generation-specific absolute
  Workdeck CLI path, avoiding dependence on the managed session's `PATH`.

### Verification

- Bounded `pnpm lint`, `pnpm typecheck`, `pnpm build`, and `pnpm test` passed.
  The workspace suite reports **767 tests**: shared 85, database 16, web 378,
  server 269, and scripts 19. The build retains the large-chunk warning; tests
  printed the existing jsdom canvas and environment-performance notices.

## v1.2.1

- Bundled Noto Sans Mono regular and bold WOFF fonts for xterm, including the
  Apache-2.0 license. Initial terminal sizing waits for both font weights.
- Writer conflicts now fall back to read-only observer sessions, which retain
  output and reconnect in observe mode. Observers can explicitly take over;
  they remain read-only until the new write attachment is ready.
- Notification activity events now use full-width, left-aligned, top-aligned
  layout while preserving long-text wrapping and feed scrolling.

### Verification

- Bounded `pnpm lint`, `pnpm typecheck`, `pnpm build`, and `pnpm test` passed.
  The workspace suite reports **762 tests**: shared 85, database 16, web 373,
  server 269, and scripts 19. The build retains the existing large-chunk
  warning; jsdom printed its existing canvas and environment-performance
  notices during tests.

## v1.2.0

- Reloading a project deep link now serves the web app shell, while unknown API
  routes and missing assets remain 404s.
- Mobile layout detection now includes coarse-pointer devices up to 1200 CSS px,
  covering tablet landscape without changing wider desktop layouts.
- Mobile alternate-buffer swipe paging and the shared Paste input path continue
  to work across runtimes. Clipboard reads now prevent duplicate taps, expose a
  pending state, and report access errors clearly.
- Terminal host and xterm widths are constrained to the available pane.

### Verification

- `pnpm lint`, `pnpm typecheck`, `pnpm build`, and `pnpm test` passed. The
  workspace suite reports 756 passing tests. The build retains the existing
  large-chunk warning.
- Automated tests cover the responsive viewport and terminal behaviors; physical
  tablet/browser behavior has not been verified.

## v1.1.4

- Mobile terminal swipe paging now follows xterm's active buffer: alternate
  buffers use bounded PageUp/PageDown input for every runtime, while normal
  buffers retain native scrollback.
- The mobile Paste helper works through the shared terminal input path across
  shell, Claude, and OpenCode runtimes.

### Verification

- `pnpm lint`, `pnpm typecheck`, `pnpm build`, and `pnpm test` passed. The
  workspace suite reports 750 passing tests. The build retains the existing
  large-chunk warning.

## v1.1.3

- Mobile terminal long-press now keeps the native context menu available for
  paste. A helper Paste button also reads clipboard text into the terminal.

### Verification

- `pnpm lint`, `pnpm typecheck`, and `pnpm build` passed. The build retains the
  existing large-chunk warning.
- `pnpm test` did not pass: one existing workspace-flow assertion in
  `apps/web/src/views/workspace/WorkspacePage.test.tsx` still expects the
  previous helper-button list and fails because Paste is now present. The
  interrupted server/scripts test processes were terminated after that failure.

## v1.1.2

- Mobile visual-viewport scrolling no longer triggers repeated terminal refits
  and resize frames; viewport resizing still updates terminal sizing.
- Home now navigates directly to the landing page, while the mobile terminal
  subheader returns to the project's terminal list.

### Verification

- `pnpm lint`, `pnpm typecheck`, `pnpm build`, and `pnpm test` passed; the
  workspace suite reports 745 passing tests. The existing large-web-chunk build
  warning remains.

## v1.1.1

- Clicking an already-open Artifacts or Notifications control now closes its
  panel; switching between controls still works.

## v1.1.0

### Included

- OpenCode launches now add Workdeck's config as an overlay, preserving the
  user's global and project configuration. The activity adapter uses the V2
  server-plugin definition and event subscription API while keeping scoped,
  atomic event spooling.
- The Artifacts drawer can sort by registered date, name, size, or file type in
  ascending or descending order. Long filenames wrap before the row's download
  control instead of overlapping it.

### Verification

- `pnpm lint`, `pnpm typecheck`, `pnpm build`, and `pnpm test` passed. The
  workspace suite reports 745 passing tests. The existing large-web-chunk build
  warning remains.
- OpenCode adapter tests passed (2); local OpenCode v2.6.4 plugin loading passed.
- Full-stack browser tests passed (4), including real SSH and mobile/PWA flows.
- GitHub Actions CI passed on source commit `4c9ff6c`.

### Known limitations

- The fresh Workdeck-managed OpenCode TUI and a real parallel workflow have not
  been verified end-to-end. Target-server deployment acceptance remains
  unverified.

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
