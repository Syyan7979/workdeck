# Worklog

## 2026-12-19 — G0: freeze & initialize (production skeleton)

**Handoff verification**

- Approved reference committed untouched at `e06841f` (design/reference/v1.1 only).
- Handoff archive integrity: `unzip -t` clean; `cd design/reference/v1.1 && sha256sum -c verification/SHA256SUMS` — **16/16 OK** (verified twice: once at handoff intake, once re-run in the implementation session).
- Handoff manifest: Site version **8**, project `appgprj_6b24e29c7db481919e1305fe84e10dfe`, source commit `f569686e815e2e4891e1ecee7bf7be437c1bcf02`.
- GitHub CLI auth reported as user `Syyan7979` in the orchestrating handoff session (recorded as reported; `gh` was intentionally not run in that implementation session).
- Toolchain: Node v26.13.0, pnpm 12.18.0, Python 3.14.10 (reference static server for visual baseline).

**Stack pinning (D2)**

- All pinned dependency versions verified against the npm registry on 2026-12-19.
- Resolution: typescript pinned to **6.0.3**, not the surveyed 7.1.2, because typescript-eslint 8.76.0 supports `<6.1.0`. Recorded in docs/DECISIONS.md D2.
- Native builds: `pnpm install` clean after approving argon2/esbuild install scripts (`allowBuilds`); better-sqlite3 13.2.0 prebuilds and argon2 0.45.3 both verified on Node v26.13.0 (better-sqlite3 pragma roundtrip; argon2 hash/verify roundtrip). node-pty 1.1.0 is pinned in the catalog but not yet installed (G1).

**What this skeleton contains**

- Root: `.gitignore`, `README.md`, `AGENTS.md` (distilled implementer rules), `package.json` + `pnpm-workspace.yaml` (catalog-pinned workspace), `tsconfig.base.json` (strict, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, ES2023), ESLint flat config, `.prettierrc`, `.env.example`, `.github/workflows/ci.yml`.
- `apps/web`: Vite + React 19, dev port 5173 proxying `/api` and `/terminal-stream` to 127.0.0.1:8787. Byte-for-byte reuse of the reference CSS at `src/styles/original.css` (SHA-256 verified identical) and a minimal real shell (brand topbar, "Sessions" heading, honest empty state). No router, no mock data.
- `apps/server`: Fastify 5 + TypeScript. Real endpoints: `GET /api/v1/health`. `@fastify/cookie` registered; `@fastify/static` serves `apps/web/dist` only when that directory exists. `src/plugins/` contains one comment-only placeholder per future domain (auth, hosts, projects, terminals, git, activity, artifacts) — deliberately not implemented.
- `packages/shared`: `@workdeck/shared` exporting `WORKDECK_API_VERSION = 'v1'` (consumed by the server's health route path).
- `packages/database`: `@workdeck/database` — better-sqlite3 connection factory (WAL, foreign_keys=ON, busy_timeout=5000) wrapped in drizzle-orm; schema placeholder; drizzle-kit config; Vitest coverage of the pragmas (in-memory per spec plus a file-backed WAL check, since SQLite keeps `journal_mode=memory` for `:memory:` by design).
- `integrations/claude-code`, `integrations/opencode`, `scripts`: README placeholders pointing at G4/G4A.
- `docs/`: engineering baseline copies of the six reference docs plus new `DECISIONS.md`, `PRODUCT.md`, `SECURITY.md`, `DEPLOYMENT.md`, `TESTING.md` and this worklog.
- `tests/visual`: Playwright config + spec capturing the immutable reference landing at 1440×810 (desktop) and 390×844 (mobile); baselines committed to `tests/visual/baseline/`.

**Checks run (actual outcomes)**

- `cd design/reference/v1.1 && sha256sum -c verification/SHA256SUMS` — 16/16 OK (run twice, as noted above).
- `pnpm install` — OK on Node v26.13.0, including native argon2 and better-sqlite3 builds.
- `pnpm -r typecheck` — 4/4 packages OK.
- `pnpm lint` — pass.
- `pnpm build` — 4 packages built.
- `pnpm test` (vitest) — 3/3 pass (server health + database pragmas).
- Built-server smoke test — OK (production build served and health endpoint answered).
- `pnpm exec playwright install chromium` + visual baseline spec — reference served read-only via `python3 -m http.server`; 2/2 captures (desktop 1440×810, mobile 390×844) compared clean against `tests/visual/baseline/`.

**Repository creation & push**

- Private GitHub repository created at https://github.com/Syyan7979/workdeck and pushed.
- Pushed commits (in order):
  - `e06841f` — reference import (`design/reference/v1.1` only).
  - `3cd7af2` — production skeleton: pnpm workspace with `apps/web` (Vite + React 19; original reference CSS reused byte-for-byte), `apps/server` (Fastify 5 + health endpoint), `packages/shared`, `packages/database` (better-sqlite3 + Drizzle; WAL/foreign_keys/busy_timeout), docs baseline, CI workflow.
  - `6cbba8b` — immutable visual baseline: Playwright chromium captures of the reference at exactly 1440×810 and 390×844, committed to `tests/visual/baseline/`.
- This supersedes the earlier in-session note that no repo had been created or pushed; the push happened after the implementation session, from the verified working tree.

**Known limitations (honest)**

- No auth, terminal, SSH, Git, artifacts or persistence beyond the DB connection factory — all by design for G0; nothing fakes them.
- The mobile visual baseline uses Playwright's Chromium at 390×844, not a physical device.
- CI omits the visual/e2e suites; they run locally for now (noted in ci.yml).

**Decisions recorded this gate (docs/DECISIONS.md)**

- D1 — single-user local login (argon2 + session cookie + CSRF).
- D2 — pinned stack (typescript adjusted 7.1.2 → 6.0.3 for the typescript-eslint peer range; all other pins as surveyed on 2026-12-19).
- D3 — native systemd first; Compose at G6.
- D4 — streaming ZIP via archiver.
- D5 — no silent `git fetch`.
- D6 — pnpm catalog centralizes versions.

---

## 2026-12-19 — G0 round 2: typed contracts & database schema

**Review**

- Both task branches were reviewed against their contracts before integration; the spec reviewers reported **zero gaps** for each.

**What landed (two commits, applied to main as a fast-forward `6cbba8b9f202..12e8c166a1bc`)**

- `3840119` — "shared: typed API contracts, error mapping, WS/SSE frames": `@workdeck/shared` now carries zod schemas for all entities and requests, **34 error codes with HTTP status mapping**, WS control frames, and the SSE event envelope. **74/74 tests** pass in the package.
- `12e8c16` — "database: full Drizzle schema + initial migration with constraint tests": `@workdeck/database` now defines the full Drizzle schema — **10 tables per docs/ARCHITECTURE.md** (hosts, projects, terminals, worktrees, activity, preferences, push_subscriptions, operations, artifact_roots, artifacts) — plus the generated migration `migrations/0000_majestic_virginia_dare.sql` and **15/15 tests**, including unique/CHECK/foreign-key/partial-index constraint assertions.

**Integration verify (combined, actual outcome)**

- `pnpm install --frozen-lockfile && pnpm -r typecheck && pnpm lint && pnpm -r build && pnpm test` — **PASS** (16s).

**Push**

- Main pushed to https://github.com/Syyan7979/workdeck at `12e8c166a1bc95c5ba0bcc2eee90043f5b30842f`; working tree clean.

**Integration incident (honest record, tooling workaround for future parallel rounds)**

- The first integrate run failed with pnpm 12 `ERR_PNPM_UNSAFE_TASK_RUN_STATE_PATH`: the parallel-integration helper symlinks `node_modules` into integration worktrees, and pnpm's task-run state check refuses symlink-resolved paths.
- Resolution: rerun the integrate with environment setup inside the verify — replace the symlinked `node_modules` with a real `pnpm install --frozen-lockfile` in the throwaway integration worktree before running the checks. Expect this workaround to be needed again for future parallel integration rounds.

**Gate status after this round**

- **G0 is COMPLETE**: all roadmap G0 exit criteria are met — approved reference committed, production skeleton, typed interfaces, migrations, decision records, pinned stack, auth choice, CI, and the immutable visual baseline at 1440×810 and 390×844.
- G1 (Terminal foundation) is the active next gate; G1–G6/G4A remain not started.

---

## 2026-12-19 — G1: terminal foundation

Landed on main and pushed to https://github.com/Syyan7979/workdeck (main @ `e7b54ac630e7`).

**What landed (five commits, in order)**

- `79bda18` — "server: auth sessions": argon2 bootstrap from `WORKDECK_INITIAL_PASSWORD` stored hashed in `app_config`; stateless HMAC session cookie `wd_session`; CSRF double-submit enforced centrally; rate limits 30/min general + 10/min login; DB migration bootstrap at boot with a persistent local host row; hosts/projects/terminals REST at G1 scope — **root+shell terminals only; other modes/runtimes honestly rejected with 422**, not faked; `app_config` table + migration `0001`.
- `88a6b4d` — "server: terminal create aligned to the approved API contract": 202 Operation envelope; `GET /operations/:id` returning the live Terminal DTO; Idempotency-Key replay/conflict semantics. `OPERATION_NOT_FOUND` (404) added to the shared error map as a documented refinement.
- `3ee44f9` — "integrate: merged the tmux/WSS terminal lane" together with conflict resolutions and the `@workdeck/database` build entry (main/exports/dist + root imports replacing deep `src` imports). Terminal lane contents: per-project tmux sockets `wd-<projectId>`; per-terminal sessions `wd-t-<terminalId>`; a dedicated status-off tmux.conf used only for Workdeck's own servers; lazy idempotent session creation; single-use 60s attach tickets; authenticated same-origin `/terminal-stream` WSS with raw binary VT relay; one-writer/takeover with writer-revoked demotion; 2MiB output cap → error 1013; 64KiB input bound; pty-only kill on disconnect so the **tmux session survives** browser/server interruption.
- `a19fb42` — "web": production login view; xterm.js TerminalPane (FitAddon resize, ping/pong, writer-revoked read-only overlay, reconnect backoff 1s→10s with a fresh single-use ticket per attempt, resync clear); real-data temporary G1 harness — **explicitly marked for replacement in G2**; typed API client with CSRF, 401 redirect and operation polling.
- `e7b54ac` — e2e harness hardening (see incidents below).

**Verification (integrate verify PASS, 47s, includes everything below)**

- `pnpm install --frozen-lockfile`, `pnpm -r typecheck` (5 packages), `pnpm lint`, `pnpm -r build`, `pnpm test` — shared **74/74**, database **16/16**, server **65/65**, web **13/13**.
- `pnpm test:e2e` — **2/2**, against real servers, a real browser and real tmux:
  1. Unauthenticated REST access rejected.
  2. Login → create project → create terminal → attach → `echo wd-g1-e2e-ok` rendered in xterm → viewport resize → `echo after-resize-ok` → full reload + reattach → `echo reattached-ok`. This proves the tmux session and shell survive a browser disconnect.
- No product bugs were found by the full-stack run: 202 polling, CSRF on the attach-ticket flow, ticket/attach frames, and the vite-proxied WSS origin check all worked as merged.

**Integration incidents (honest record)**

- Two `pnpm-lock.yaml` conflicts resolved by regeneration — never hand-merged.
- The parallel helper's rewrite guard required an explicit `--allow-rewrite apps/web/src/App.tsx` for the intended G0-placeholder → G1-routed-app replacement.
- The first e2e run failed on environment causes, not product behavior: vite 8 bound `::1`-only so the 127.0.0.1 probe never connected (fixed by spawning the vite binary directly with `--host 127.0.0.1 --strictPort`); a missing project-row click; and a zsh-theme-dependent prompt sniff replaced by a relayed-bytes gate. All were harness fixes; no product bugs surfaced.

**Honest coverage gaps — not claimed as done**

- Resize asserted at one viewport only; the 1440×810 + 390×844 both-widths comparison arrives with G2's visual-baseline work.
- Ctrl-C/Tab and native TUI color coverage not yet explicitly asserted; runtime launches arrive G3/G4.
- Cookie `Secure` flag deferred to G6 HTTPS per decision D1.
- G1 terminal creation intentionally supports only root+shell; auto/custom modes and claude/opencode/custom runtimes arrive G3.

**Gate status after this round**

- **G1 is COMPLETE** on its G1-scope exit evidence: real xterm.js, authenticated same-origin REST/WSS, node-pty + local isolated tmux, resize, detach/reconnect with process survival, unauthorized access rejected. The coverage gaps above are recorded as G2+ follow-ups, not silently assumed.
- G2 (Project and terminal lifecycle) is the active next gate; G2–G6/G4A remain not started.

---

## 2026-12-19 — G2: production UI + session/terminal lifecycle

Landed on main in two rounds and pushed (main @ `7a4ef81ff3af`).

**Round 1 — lifecycle, data layer, visual baseline (3 commits)**

- `dfed19f` — "server: project/terminal lifecycle": PATCH/open/DELETE with confirmedStop + `409 TERMINAL_ACTIVE`; metadata-only deletes that never touch files; per-ID authorization; Idempotency-Key on all operations; local directory browse (directories-only, realpath, accessible flags) + git probe endpoints; custom-directory terminal mode; terminal rename/font PATCH; stop/restart/delete with real tmux truth (kill-session verified via list-sessions); preferences GET/PATCH with version conflict (`409 VERSION_CONFLICT`); boot reconcile probing desired state against real tmux sessions — verified by a 3-cycle restart test (running → stopped).
- `4068f4f` — "web core": router with auth guards; typed TanStack Query hook layer (202-Operation aware, invalidations); Zustand UI store; shared Icon/ModalShell/Menu/ConfirmDialog/toast components reproducing the reference mechanics.
- `9750435` — "visual": 20 committed state baseline PNGs at 1440×810 and 390×844 — 10 states × desktop/mobile (activity, artifact-preview, artifacts, landing, new-terminal, settings, wizard-connection, wizard-directory, wizard-name, workspace) — byte-identical re-captures, UPDATE_BASELINES-gated; production compare spec (RUN_VISUAL-gated); `tests/visual/KNOWN-DIFFERENCES.md` cataloguing intentional production-vs-reference deltas.

**Round 2 — production surfaces (3 commits)**

- `2224b83` — "landing/wizard/settings": real sessions page (whole-card open, search, rename/delete with the 409→stop-confirm retry); three-step wizard (local connection, real Browse + live git probe, basename default, no-double-submit; Remote SSH honestly disabled with an "arrives in G3" reason); autosaving settings dialog (no Done CTA; visual rollback; VERSION_CONFLICT re-sync); the temporary G1 harness removed; login redirects to `/`.
- `84efa62` — "workspace": reference-fidelity 258px sidebar with real status-mapped cards; terminal pane header/footer (branch/UTF-8/xterm/font menu 10–22); new-terminal modal with exactly three directory modes (auto worktree disabled with no-repo/G3 reason) and only Default shell enabled (G3 reasons); lifecycle menus with reference confirm copy; mobile list↔focus flow with kbd-bar (Esc/Tab/Ctrl/Alt/arrows/Paste); additive TerminalPane inputHandle; full-stack e2e rewritten to drive the real UI.
- `7a4ef81` — "integration fixes" — three real bugs found by the merged-state e2e, each fixed with a regression test:
  - Menu same-click race (all menus affected) — fixed with an opening-timestamp guard.
  - Zombie-writer server bug in `stream.ts` — the close watcher was registered before the async spawn, so a fast disconnect could miss the close; reordered with a regression test.
  - Client policy fix: no blind reconnect on control-frame errors.
  - Also: `WORKDECK_RATE_LIMIT_MAX` env override (default unchanged at 30/min); visual compare locator fix + ceiling ratio TIGHTENING.

**Verification (integrate verify PASS, 83s)**

- `pnpm install --frozen-lockfile`, `-r typecheck`, `lint`, `-r build`, `pnpm test` — shared **74/74**, database **16/16**, server **97/97**, web **109/109**.
- `pnpm test:e2e` — **2/2**: (1) unauthenticated access → 401; (2) login → wizard → workspace → terminal → echo → resize → font 16 persisted across reload → reload-reattach → confirmed Stop/Restart/Delete.
- RUN_VISUAL compare — **2/2** (desktop + mobile): measured production-vs-reference diff **0.01–0.07 per state** against tightened ceilings 0.03–0.10; every ratio TIGHTENED from its starting value. The remaining deltas are exactly the catalogued intentional differences in `tests/visual/KNOWN-DIFFERENCES.md` — no demo label, real empty states, real filesystem, unseeded workspace.

**Honest gaps / deferred — not claimed as done**

- SSH connections, automatic worktrees, claude/opencode/custom launch runtimes → **G3** (rendered disabled with accessible reasons).
- Activity bell and artifacts drawer → **G4/G4A** (disabled with reasons).
- Web Push delivery → **G5** (preference stored only).
- Full mobile keyboard/visualViewport handling → **G5** (basic kbd-bar only).
- Cookie `Secure` flag → **G6** per decision D1.

**Noted risks**

- The 30/min rate-limit default can brush against dev StrictMode request patterns; `WORKDECK_RATE_LIMIT_MAX` override is documented, default kept for security.
- Triple `GET /auth/session` per page load — minor redundancy, left for later.

**Gate status after this round**

- **G2 is COMPLETE**: SQLite CRUD, empty sessions, persisted selection, root/custom modes, lifecycle/reconciliation, preferences/font — with restart survival, 409 stop-confirm, rollback-on-conflict and the visual-fidelity comparison as exit evidence. No capabilities beyond G0–G2 are claimed.
- G3 (SSH and Git/worktrees) is the active next gate; G3–G6/G4A remain not started.

---

## 2026-12-19 — G3: SSH and Git/worktrees

**Integration**

- Fast-forward integrated `4c19291fde6a..cd79d1f4c572`; main is at pushed HEAD `cd79d1f4c5720e8ec0d27807ac80b99d6f3b3cd7`.
- Integration comprised **17 commits** and **20 files** (+1622/-173); working tree reported clean.
- SSH foundation: `5e9e1a0` added the target runner, secure connection drafts/challenges, remote browsing/probe and project creation, with real-sshd tests; `e528044` made harness cleanup reliable; `4c19291` preserved lint failure causes. Managed `known_hosts` is strict, fingerprint acceptance is explicit, and secrets are ephemeral.
- Git/worktree implementation: `35475c1`, `a0c3cc7`, `5873d67`, `c0e2435`, `b98f6a0`. Plans use actual target refs without fetching and are user/project-bound; execution locks and rechecks branch/path/base. Supports worktree reuse/create, non-main base, existing branch without `-b`, dirty-worktree preservation, root/custom/auto modes, runtime validation and DTO fields. Runtime launch interface is fulfilled through remote attach.
- Remote terminal: `3c19d17`, `c1e91ec`, `9771c7f`, `d415a4a`, `5951ef1` implement remote `ssh -tt`/node-pty, host-bound tickets, binary relay, resize, takeover/reconnect, project isolation, runtime propagation and target-shell fallback. Resize was verified at **103×31**.
- Web: `3d34108`, `8fdc008`, `82e2d5f`, `85951bf`, `9e23c56` implement the real SSH wizard/challenges/browse/probe, auto-worktree plan/base/preview, runtime failures and three e2e flows. Integration fixes: `4cdb29c` (lint) and `cd79d1f` (draft ID and Git repository eligibility).

**Integration verification (combined, actual outcome)**

- **PASS (90s; aggregate only; no per-step counts reported)**:
  `rm -rf node_modules apps/server/node_modules apps/web/node_modules packages/shared/node_modules packages/database/node_modules && pnpm install --frozen-lockfile && pnpm -r typecheck && pnpm lint && pnpm -r build && pnpm test && pnpm test:e2e && RUN_VISUAL=1 pnpm exec playwright test --config tests/visual/playwright.config.ts compare`
- The final integration e2e run reported **3 passed** after the integration fix. The visual compare was included in the aggregate PASS; no separate visual count or measured diff was reported for this run.
- Task-level test results (from their respective tasks, **not counts from the integrated run**): SSH initial suite **114**; remote stream/runtime **116**; Git final server **125**, shared **74**, database **16**; web final **119/120**. These counts are not attributed to the combined integration run.

**Post-review security hardening**

- Security review passed commit `b49f369` on main after identifying two gaps: SSH could trust system-global `known_hosts` in addition to the managed file, and WebSocket requests missing an `Origin` could bypass the origin check.
- Hardening in `b49f369`: every production SSH path through `sshTargetArgs` now sets `UserKnownHostsFile=<WORKDECK_DATA_DIR>/known_hosts`, `GlobalKnownHostsFile=/dev/null`, and `StrictHostKeyChecking=yes`. The WebSocket stream now rejects a missing or mismatched `Origin` with close code **1008**, before authentication or ticket consumption; valid clients supply the matching `Origin`.
- Focused post-fix runner/local-stream/remote-stream tests: **17 passed**; focused ESLint on **5 files** passed. The security reviewer did not rerun tests.

**Final post-hardening verification**

- The first check chain stopped at typecheck because generated `node_modules/.pnpm/node_modules/fastify` pointed into a removed task worktree. The generated peer symlink was repaired; this was not a source type defect. Commit `6dbf8f2` contains Fastify plugin type-only imports. No `preserveSymlinks` or tsconfig change was made.
- `pnpm install --frozen-lockfile` — PASS; lockfile unchanged. After repairing the generated link and applying the type-only import fix, the remaining checks ran under `opencode-bounded` and passed:
  - `pnpm -r typecheck` — PASS, all four packages.
  - `pnpm lint` — PASS.
  - `pnpm -r build` — PASS (Vite emitted a chunk-size warning).
  - `pnpm test` — PASS, **339 total**: shared **74**, database **16**, web **120**, server **129**.
  - `pnpm test:e2e` — PASS, **3 tests**.
  - `RUN_VISUAL=1 pnpm exec playwright test --config tests/visual/playwright.config.ts compare` — PASS, desktop and mobile (**2**); no per-state diff measurements were printed.
- This final run verifies the post-hardening state, including the previously implementer-reported **129**-test server suite. The earlier full G3 integration verify remains an aggregate PASS (90s); the checks above supply the final, post-hardening evidence rather than replacing its reported result.
- Earlier project reference evidence: `design/reference/v1.1` SHA256SUMS **16/16** passed and `apps/web/src/styles/original.css` was verified byte-identical to the reference.

**Limitations and handling**

- Password prompting could not be fully tested against a non-root sshd because `UsePAM` was unavailable. Passphrase PTY flow and password error/re-authentication paths were tested.
- No external/public deployment or physical-device testing was performed.
- No destructive Git actions or silent fetch were performed. Ambiguous pre-existing sshd PID and temporary directories were preserved.

**Gate status**

- **G3 is COMPLETE**: feature implementation at `cd79d1f`, security hardening at `b49f369`, and Fastify type-only imports at `6dbf8f2`. The original combined integration verify reported aggregate PASS only; final post-hardening package, test, e2e and visual checks are detailed above.
- G4 — runtime activity, unread/read state, and in-app notifications/push as appropriate — is the active next gate; it is not started.

## 2026-12-19 — G4: Activity/runtime integration

**Integration**

- G4 API/web round integrated `5cc53e9106d5..43dbbe72526e` (4 commits, 14 files, +843/-10). Commits: `24cd911` authenticated activity API/SSE, `d608114` replay-to-live gap fix, `01a7390` activity drawer, and `43dbbe7` `activity.read` updates.
- The API provides project list/filter/pagination, read-one/read-all through a cutoff, generation and event deduplication, stale/nested event rejection, and authenticated same-origin SSE with bounded replay/resync and a race-free buffered handoff. The web UI provides the project drawer, all/unread views, terminal navigation, unavailable handling for deleted terminals, unread markers, and project-scoped `activity.created`/`activity.read` updates.
- G4 runtime round integrated `43dbbe72526e..8fa866f8bd88` (4 commits, 14 files, +904/-28). Commits: `ed8a401` isolated adapter prototypes, `482cb5d` local and SSH runtime wiring, `c3f3f9c` real-sshd remote spool delivery after browser PTY detach, and `8fa866f` generation revocation on CLI exit and shutdown cleanup.
- Runtime integration uses per-invocation Claude/OpenCode hook/plugin configuration and Workdeck-owned local/SSH generation spools. Polling is independent of browser PTY attachment and uses strict managed SSH. Generations are registered/revoked on exit, stop, restart, terminal deletion, and project deletion. Event handling includes deduplication, bounded schema validation, nested-child filtering, and cleanup limited to owned generation directories. Generic terminal bell maps to attention; output scraping and inactivity-based completion are not used.
- Integrated main HEAD is `8fa866f8bd885cac1fba74be1b44b06f306a2722`; main is ahead of `origin/main` by 8. Integration applied successfully; no push was performed.

**Integration verification (combined, actual outcome)**

- **PASS (91s; aggregate only; no per-step counts or visual-diff states reported)**:
  `pnpm install --frozen-lockfile && pnpm -r typecheck && pnpm lint && pnpm -r build && pnpm test && pnpm test:e2e && RUN_VISUAL=1 pnpm exec playwright test --config tests/visual/playwright.config.ts compare`
- The integration helper reported overall PASS and apply. E2E and visual compare were included in the aggregate PASS; no individual e2e count or visual result/count was printed.
- Task-level results (from their respective tasks, **not counts from the integrated run**): API activity tests **3 passed**; shared API/error tests **59**; web suite **123**; runtime-focused tests **11**; full server suite **136**; Claude/OpenCode adapter fixtures **4**. Server/shared typechecks and lint/build passed as reported.

**Review and limitations**

- The combined-spec reviewer checked all G4 criteria and reported no unmet criteria.
- Installed Claude Code **2.1.350** and OpenCode **v2.6.4** versions and official hooks/plugin documentation were surveyed. Runtime delivery was validated through documented adapters, fixtures, and real-sshd transport, including spool delivery through the activity service after browser PTY detach and owned-resource cleanup locally and via real sshd.
- No live model/API lifecycle session was run. Therefore no live Claude/OpenCode conversation or model lifecycle behavior is claimed. The aggregate verification does not provide separate e2e counts or visual diff states.

**Gate status**

- **G4 is COMPLETE** at `8fa866f8bd885cac1fba74be1b44b06f306a2722`; the combined verification passed as an aggregate and the combined-spec reviewer found no unmet criteria.
- G4A — Artifacts — is the next gate and is **NOT STARTED**. G5 was not started; push delivery remains deferred to G5.

---

## 2026-12-19 — G4A: Artifacts

**Integration and feature commits**

- G4A round-1 apply integrated `bbd4c66e8c4b..edac02e8b50e` (2 commits, 34 files changed, +9171/-58): backend `48cf26c` and web `edac02e`. The integration helper combined verification reported PASS (116s; aggregate only). Features: scoped artifact registry and configured discovery roots with bounded periodic rescans and remote scoped polling/backoff (no remote daemon or inotify); search/filter/counts/cursor; fresh availability/checksums; local and SSH safe streamed download/preview (inert text/JSON, ZIP central-directory entries, safe raster image, unsupported metadata fallback); archiver 8.0.0 collision-safe streaming ZIP with pre-response validation, limits, timeout and abort; artifact SSE plus deduplicated/batched `artifacts_available` activity; terminal rename/delete snapshot lifetime without deleting host files.
- G4A round-2 apply integrated `edac02e..10eaa707903d` (2 commits, 11 files changed, +3075/-61): CLI context `fd8f863` and README disclosure `10eaa70`. The integration helper combined verification reported PASS (116s; aggregate only). Features: executable `scripts/workdeck.mjs` (`workdeck artifact add`, `--registration-id` idempotent retry, `--timeout-ms`); private 0700/0600 context/token files injected for shell/Claude/OpenCode/custom launches locally and over SSH; CLI on PATH; stdin-based remote writes so no token or content appears in argv; strict SSH spool request/response polled independently of the browser PTY; shared registry delegation; token bound to project/terminal/host/generation; real per-file success/failure exit codes; detach persistence; revoke/cleanup on stop, restart, delete, project delete and dispose. Node.js is required and executable on local and SSH terminal targets; non-Node targets are unsupported (documented in `scripts/README.md`). Tokens are in-memory, so a server restart requires a new terminal session; cleanup can leave empty owned parent directories while preserving unrelated files.
- Combined G4A review found gaps, fixed in `db9a235012db0453449fd747b61da0d2b0b95289` (`db9a235`): production artifact roots config UI and hooks calling real root endpoints (project-wide/terminal-scoped list/add/edit/delete/refresh, honest errors, host-file safety note); drawer row/preview now shows truthful Registered vs Discovered source; added real-socket large download, interrupted download/ZIP abort, and malformed/archive-bomb/ZIP64/timeout/entry-count metadata bounds tests plus preview/registry hardening. Focused review of the fixes passed, prior features remained intact, and `original.css` and the design reference were untouched in the fix.

**Final verification on main HEAD `db9a235012db0453449fd747b61da0d2b0b95289`**

All checks passed with no repairs needed and a clean working tree:

- `pnpm install --frozen-lockfile` — PASS.
- `pnpm -r typecheck` — PASS.
- `pnpm lint` — PASS.
- `pnpm -r build` — PASS (Vite built web 271 modules; existing large-chunk warning).
- `pnpm test` — PASS, total **430**: database **16** (2 files), shared **79** (5 files), web **171** (16 files), server **164** (20 files).
- `pnpm test:e2e` — PASS, **3 tests** (21.1s; includes the real sshd flow).
- `RUN_VISUAL=1 pnpm exec playwright test --config tests/visual/playwright.config.ts compare` — PASS, **2 tests** desktop and mobile (36.6s; no per-state diff ratios were printed).
- `design/reference/v1.1` SHA256SUMS check — PASS.

Task-level results reported earlier (not counts from the final chain): backend server **147** and shared **79** before the CLI round; CLI round full server **159**. The final post-fix full counts above are definitive. The two combined helper verify passes were aggregate only (116s each).

**Limitations and honest notes**

- No physical-device or iOS validation was performed for the artifact drawer; the visual compare is a Playwright desktop/mobile browser check.
- Node.js is required on local and SSH terminal targets for the artifact CLI; non-Node targets are unsupported.
- Artifact CLI tokens are in-memory, so a server restart requires a new terminal session.
- Remote discovery uses scoped polling/backoff, not a remote daemon or inotify.
- Workdeck never deletes host files, and there is no automatic external sharing.

**Gate status**

- **G4A is COMPLETE** with fix/evidence commit `db9a235` and feature commits `48cf26c`, `edac02e`, `fd8f863`, `10eaa70`. Main was at `db9a235` ahead of origin; this record is the next commit and no push was performed.
- **G5 — Mobile/PWA/notifications — is NOT STARTED** and is the active next gate. G6 is not started.

---

## 2026-12-19 — G5: Mobile/PWA/notifications

**Integration and feature commits**

- G5 round-one commits: `30226cc` (`Implement G5 Web Push backend: VAPID, encrypted subscriptions and activity delivery`), `bcd79b4` (`Implement G5 mobile keyboard, PWA and service worker`), `eaa1c5c` (`G5 web: push settings, auth deep links, sync and sound`).
- Integration apply `9efe77edfd65..eaa1c5c6ec59`: **3 commits**, **51 files changed**, **+7382/-125**; helper combined verification **PASS (135s; aggregate only)**.

**Combined review gaps and fixes**

- Combined review found two gaps, fixed in `a4547b01b35e66272b4058bed2aaa014677310f5` (`a4547b0`, `Fix G5 sync SSE publication and mobile top safe-area insets`):
  - The server had not published `project.updated`/`terminal.updated`, so live two-device selection/terminal changes were not pushed. Fixed with real scoped SSE events on project create/PATCH and terminal create/rename/stop/restart/delete; safe payloads omit cwd/startup/host paths and carry no terminal bytes; delete clearing `selectedTerminalId` also emits `project.updated`; immediate SSE header flush; real listening-server tests with two authenticated sessions/live SSE, server-ordered IDs, replay and scoping. The web hook invalidates project detail/list and a two-client test receives live SSE/refetches with cross-project filtering.
  - Added ≤680px top `env(safe-area-inset-top)` overrides for the topbar/landing header and full-screen settings/login/dialog modals with `inset-0` unchanged. `original.css` and the design reference were untouched.
- Focused review of the fixes passed; no G6 work was started.

**Features and evidence**

- **Push backend:** VAPID env (`WORKDECK_VAPID_PUBLIC_KEY`, `WORKDECK_VAPID_PRIVATE_KEY`, `WORKDECK_VAPID_SUBJECT`) with safe `503 PUSH_NOT_CONFIGURED` when absent; `web-push` 4.0.0 as catalog/server dependency; authenticated/CSRF-protected `GET /api/v1/push/public-key`, `GET/POST /api/v1/push/subscriptions`, `DELETE /api/v1/push/subscriptions/:id`; p256dh/auth keys encrypted at rest with AES-256-GCM; same-user upsert and cross-user forbidden; own-only delete; preference `pushEnabled:true` requires an active subscription (`409 PUSH_SUBSCRIPTION_REQUIRED`, no version bump) while `false` is always allowed; delivery only for newly persisted runtime/artifact activity including deduplicated `artifacts_available` (not duplicates/read/disabled/unsubscribed); safe JSON payload/URLs with ordinary `/projects/:id?terminal=:tid&event=:eventId` and artifact `/projects/:id?artifact=:scope&event=:eventId`; two-device fanout; 404/410 revokes; failure isolation and no secret logging; injectable sender plus real `web-push` encryption/VAPID request path tested against a local self-signed HTTPS endpoint.
- **Mobile/PWA:** valid manifest/icons (192/512/maskable/apple); manual `public/sw.js` with secure-context registration at `/sw.js`; service worker install/activate safe network-first static-shell caching that bypasses `/api`, `/terminal-stream`, auth and terminal data, bounded cache, honest offline; real push `showNotification` and `notificationclick` same-origin `/projects/` URL validation, focus existing client+navigate or `openWindow` to the correct deep link; `visualViewport` resize/scroll fit + resize frames + `--wd-viewport-height` + keyboard keep-in-view + mobile auto-focus + additive `focus()` handle; helper keys Esc/Tab/Ctrl/Alt/arrows/Paste with physical modifiers/armed state/Ctrl+Alt CSI, blur prevention/refocus, `aria-pressed`, honest paste fallback; ≤680px `app.css` viewport/safe-area/overflow hardening; mobile artifact drawer tests (full-screen/safe-area/persistent footer/preview/back); no `original.css` or design reference changes.
- **Push-web:** real settings flow with support/secure/Notification/PushManager/serviceWorker checks, public key, permission from user click, existing subscription reuse or `PushManager.subscribe`, POST then PATCH `pushEnabled:true` only after permission+subscription success; denied/unsupported/insecure/not-configured give honest explanation with no fake success; every failure rolls back/refreshes; disable PATCHes false then GETs list to match endpoint and DELETEs own ID, with honest DELETE failure; version conflict retained; loading/double-submit guards; no endpoint/keys logged. Auth-preserving `/login?next=` with safe same-origin next validation and malicious fallback; default 401 redirect preserves path+query. Workspace deep-link processing: event PATCH read/GET DTO, artifact event opens drawer scope without shell focus, ordinary event focuses only a same-project extant terminal, null/missing is unavailable with no redirect, artifact param fallback, URL replace cleanup with no retrigger, mobile focus preserved. `project.updated`/`terminal.updated` SSE invalidation for live two-device selection/terminal sync. Real Web Audio synthesized sound on new `activity.created` SSE only when the sounds preference is enabled and foreground, with gesture unlock, and no sound on history/resync/duplicates/muted.

**Final verification on main HEAD `a4547b01b35e66272b4058bed2aaa014677310f5`**

All checks passed with no repairs, 0 failed tests, and a clean working tree:

- `cd design/reference/v1.1 && sha256sum -c verification/SHA256SUMS` — **OK, 16 files**.
- `pnpm install --frozen-lockfile` — PASS.
- `pnpm -r typecheck` — PASS.
- `pnpm lint` — PASS.
- `pnpm -r build` — PASS (existing large-chunk warning).
- `pnpm test` — PASS, **529 passed, 0 failed**: shared **81** (5 files), database **16** (2 files), web **259** (24 files), server **173** (22 files).
- `pnpm test:e2e` — PASS, **4 tests** (36.2s; unauthenticated REST, real sshd remote flow, local terminal lifecycle, and G5 mobile/PWA at 390×844 covering manifest/service worker/helper keys/viewport/no overflow).
- `RUN_VISUAL=1 pnpm exec playwright test --config tests/visual/playwright.config.ts compare` — PASS, **2 tests** desktop+mobile (34.1s; landing/wizard/workspace/settings chrome; no per-state diff ratios printed).

**Limitations and honest notes**

- Real external push-service delivery and OS/browser notification display were not verified; a local self-signed HTTPS endpoint verified the `web-push`/VAPID/encryption request path.
- Physical-device, iOS, and installed-PWA push behavior were not tested. Browser permission/PushManager/ServiceWorker APIs were mocked/injected in UI unit tests.
- Playwright runs Chromium emulation, not physical keyboard or OS notification behavior. No separate two-browser-context Playwright e2e was added; the two authenticated live-server SSE integration tests and web hook tests cover sync.
- PWA manifest/service worker/registration were implemented manually instead of adding `vite-plugin-pwa` 2.0.0, while `web-push` 4.0.0 was added (see `docs/DECISIONS.md` D2 implementation note).

**Gate status**

- **G5 is COMPLETE** at `a4547b01b35e66272b4058bed2aaa014677310f5` (feature commits `30226cc`, `bcd79b4`, `eaa1c5c`; review-gap fix `a4547b0`). Main was at that commit ahead of origin; this record is the next commit and no push was performed.
- **G6 — Deploy/reliability — is NOT STARTED** and is the active next gate; HTTPS/proxy/`Secure` cookie, backup/restore, auth audit, failure matrix and final visual sign-off remain G6. No G6 work was started.

---

## 2026-12-19 — G6: deploy/reliability (code ready — deployment acceptance paused)

G6 code and assets are implemented and locally verified on main. **Deployment acceptance has not been executed**: the user intentionally paused the devbox deployment, so G6 is recorded as CODE READY / DEPLOYMENT ACCEPTANCE PAUSED, **not COMPLETE**, and nothing below claims a remote deployment, a failure-matrix run, or a final visual sign-off.

**Commits (main, in order)**

- `7610a60` — proxy/security hardening: `WORKDECK_TRUST_PROXY` scoped trust, `WORKDECK_COOKIE_SECURE`/public-origin `Secure` cookies on session/CSRF/logout, HTTPS-aware SSE same-origin, per-client rate-limit identity behind a trusted proxy, graceful SIGTERM/SIGINT shutdown via `registerGracefulShutdown(app)` bounded by `WORKDECK_SHUTDOWN_TIMEOUT_MS`, and secrets/terminal-bytes log tests.
- `c847cec` — ops/backup/deploy assets: online SQLite backup via better-sqlite3 `.backup()`, checksum sidecar, restore with migrations/integrity/stale WAL+SHM cleanup/atomic replace, hardened non-root systemd system/user units and backup timer, Caddy tailnet sample, DEPLOYMENT/RECOVERY runbooks, scripts workspace and root `pnpm backup`/`restore`.
- `713bf64` — artifact authorization/streaming/retention audit: route/CLI authorization, cross-project isolation, stale/foreign token rejection, path policy, probe→open/post-hash recheck, per-entry checked ZIP opens, exact-byte large streaming, timeout/abort, unreachable-remote honest errors, bounded registration-record retention only.
- `657fcf3` — docs/deploy env fixes: accurate graceful-shutdown docs, exact `WORKDECK_TRUST_PROXY`, `WORKDECK_COOKIE_SECURE`, `WORKDECK_SHUTDOWN_TIMEOUT_MS` setup for tailnet HTTPS, preventing SSE 403 and non-Secure cookies; devbox acceptance remains pending.

**Focused docs verification after `657fcf3`**

- `node --test scripts/deploy-docs.test.mjs` — **9 pass** (DEPLOYMENT.md/RECOVERY.md env-value and runbook consistency).
- Focused shutdown/proxy vitest — **19 pass**.
- The full verification chain below was rerun after the docs fix, so the counts reflect final HEAD.

**Final verification on main HEAD `657fcf3ff4188bbcd7f682650d65db695f00d36a` (all passed; working tree clean)**

- `cd design/reference/v1.1 && sha256sum -c verification/SHA256SUMS` — **16/16 OK**.
- `pnpm install --frozen-lockfile` — PASS.
- `pnpm -r typecheck` — PASS.
- `pnpm lint` — PASS.
- `pnpm -r build` — PASS (web 275 modules; only the existing 829 kB chunk warning).
- `pnpm test` — PASS, **583 passed, 0 failed**: shared **81**, database **16**, web **259**, server **208**, scripts **19**.
- `pnpm test:e2e` — PASS, **4 tests** (36.6s).
- `RUN_VISUAL=1 pnpm exec playwright test --config tests/visual/playwright.config.ts compare` — PASS, **2 tests** desktop+mobile (35.4s).

**Devbox deployment status (honest)**

- Devbox deployment is **intentionally paused by the user**. No remote devbox deployment, fresh-host systemd install, tailnet HTTPS browser acceptance, reboot/tmux-crash failure matrix, live stop→restore→start, or final user-approved visual signoff has been executed.
- A local SSH key was generated for devbox access, but the remote key authorization was not completed; **no remote state was changed**.

**Known remaining G6 acceptance items (not claimed as done)**

- Private tailnet devbox deploy.
- systemd unit on a real host.
- TLS proxy/Serve with `WORKDECK_TRUST_PROXY` and `WORKDECK_COOKIE_SECURE`.
- Real browser SSE/WSS/PWA acceptance over tailnet HTTPS.
- Host reboot / tmux crash / network interruption / backend restart failure matrix.
- Backup/restore drill on a live deployment.
- Final user-approved visual comparison.
- Any physical-device checks, if applicable.

**Gate status**

- **G6 is CODE READY — DEPLOYMENT ACCEPTANCE PAUSED** at `657fcf3ff4188bbcd7f682650d65db695f00d36a` (commits `7610a60`, `c847cec`, `713bf64`, `657fcf3`): the code and deploy/backup assets are implemented and fully verified locally, but the gate's exit evidence — end-to-end acceptance on the devbox, the failure matrix, the recovery drill and the user-approved visual comparison — has not been run, so the gate is **not COMPLETE**. Main is ahead of origin; no push was performed.

---

## 2026-12-20 — runtime fix: workspace refetch storm and modal stability

User reported terminal creation showing **“This project could not be loaded.”** and modals fidgeting/re-rendering.

**Root cause**

- `WorkspacePage` treated background project-refetch errors as fatal even when cached data existed.
- Terminal creation/SSE triggered a redundant refetch storm.
- `ModalShell` reattached listeners on every render; `ArtifactRootsDialog` could remount between list/preview branches; mobile viewport sizing was applied globally.

**Fix — commit `75ae548` on main HEAD `75ae548b90d346ed5758a10887a574c954828a43` (clean, unpushed)**

- `75ae548` — "Fix workspace refetch storm and modal stability": Workspace keeps cached project data on background refetch errors and shows the fatal page only when no data exists. Redundant query invalidations were removed/coalesced; terminal creation appends to cached project detail; activity SSE patches caches instead of refetching project detail/list; `AbortSignal` is plumbed on hot queries. `ModalShell` Escape listener was stabilized; `ArtifactsDrawer` root dialog is rendered once; mobile viewport sizing is scoped to the focused terminal layout.

**Verification (all passed)**

- Focused web tests: **136 passed**.
- Full web suite: **24 files / 267 passed**.
- Repo typecheck, lint, web build: PASS.
- Full unit/integration chain at `75ae548`: **591 passed** — shared **81**, database **16**, web **267**, server **208**, scripts **19**; typecheck/lint/build PASS.
- After the user stopped the live dev app, `pnpm test:e2e` — PASS, **4 tests** (39.5s); visual compare — PASS, **2 tests** desktop+mobile (38.4s).
- No e2e/visual regressions.

---

## 2026-12-20 — runtime fix: login CSRF dead-end

User reported persistent **“CSRF token missing or invalid.”** after page refresh / clearing site data.

**Root cause**

- `/login` did not probe an existing valid session; submitting login with a valid `wd_session` cookie but a null in-memory CSRF token triggered a CSRF 403.
- The session probe also treated any non-401 error as anonymous, and concurrent `/auth/session` calls could race the `_csrf` cookie/token.

**Fix — commit `7c744889d63fb444fe959f9c13a38b9a76b4597f` (`7c74488`, already pushed at origin/main)**

- `7c74488` — "Fix login CSRF dead-end from transient session probe failures": `LoginView` probes the session on mount (valid session navigates to safe `next`/home; anonymous shows the form; transient errors show a retryable state); `useSessionProbe` treats only 401 as anonymous and surfaces 429/network errors; `fetchSession()` is single-flight; `performApiRequest` refreshes the session once and retries a CSRF-403 mutation without looping; server CSRF enforcement is unchanged.

**Verification (all passed)**

- Focused web tests: **3 files / 30 tests**.
- Full web suite: **24 files / 274 passed**.
- Typecheck, lint, build: PASS.
- Focused review passed.

---

## 2026-12-22 — runtime feature: explicit SSH host reconnect

Explicit reconnect for an existing persisted SSH host, with authenticated/CSRF `POST /api/v1/hosts/:id/reconnect`. Commits `6d8b451` (backend) and `eda4a6d` (web); integration apply `7c74488..eda4a6d`: **2 commits**, **19 files changed**, **+2575/-28**.

**Backend — commit `6d8b451` (`6d8b451`, "Add explicit SSH host reconnect backend")**

- Authenticated/CSRF `POST /api/v1/hosts/:id/reconnect` returns the existing `HostConnectionDraft` shape; the draft is bound to the authenticated user and the exact persisted SSH host row, and uses the stored host identity.
- Keyscan runs before connect; strict managed `known_hosts` only, no auto-trust. A matching trusted key skips the trust challenge; a missing/changed key requires explicit `host_key_fingerprint`/`host_key_changed` acceptance; rejection leaves the row and trust unchanged.
- Accepting updates managed trust and the exact row in place, preserving id, label, project refs and `credential_ref = NULL`; existing ephemeral password/passphrase/key challenge/retry/cancel/expiry/one-use semantics are reused and secrets remain in memory only.
- `HostStatusCache.invalidate(hostId)` with an in-flight generation guard on start/trust/finalize/failure.
- Real-sshd reconnect tests cover status, row, trust, secrets, user binding, replay/expiry, CSRF/auth, and reattaching the existing remote tmux terminal after key/control loss.

**Web — commit `eda4a6d91b3998f728e65e065a92c64c054a7828` (`eda4a6d`, "Implement SSH host reconnect web flow")**

- `reconnectHost` client plus `useReconnectHost` and targeted invalidation (hosts and project detail/list; no refetch storm).
- New `HostReconnectDialog` with an explicit Reconnect action, challenge fingerprint and changed-key accept/reject, password/passphrase prompt/validation, local-only secrets cleared, failure retry, best-effort draft cleanup on cancel/close, and ready callback/close.
- SSH-only topbar reconnect button when disconnected, SSH-only terminal menu item, and an error alert “Reconnect SSH host” button without auto-retry on auth frames; a reconnect epoch remounts `TerminalPane` for a fresh attach ticket/`ensureRemoteSession` to the same remote tmux.
- Preserves the recent `75ae548`/`7c74488` resilience fixes and mobile/desktop behavior.

**Verification (all passed)**

- Backend focused: drafts **5**, host-connections **20**, remote-stream **3**.
- Full server suite: **25 files / 217 passed**.
- Web focused: **6 files / 150**; full web suite: **25 files / 299 passed**.
- Typecheck, lint, build: PASS.
- Combined helper verification: **PASS** (150s; install/typecheck/lint/build/unit/e2e/visual; 4 e2e and desktop/mobile visual compare reported aggregate pass).
- Combined final review found no gaps. No design reference or `original.css` changes.

**Limitations and honest notes**

- Reconnect tests use a real local sshd harness; a physical external remote host/public deployment remains untested.
- Remote CLI Node requirement and other prior limitations remain as before.
- G6 devbox deployment/failure matrix remains intentionally paused.

---

## 2026-12-24 — runtime feature: SSH host target re-setup

Re-setup of a persisted SSH host's target (hostname/port/username/auth method) from the reconnect dialog when the stored target is unreachable or rejects ssh. Commits `0543e71` (backend) and `b97031306bd3be51e2144b13efc31c3f0ae02f2b` (web); base `7b82ba6e8ee6`; integration apply `7b82ba6..b970313`: **2 commits**, **21 files changed**, **+2710/-79**. Main HEAD `b970313` (clean, ahead of origin).

**Root cause**

- The user reported that reconnect only retried the same stored hostname/port/username and hit “Could not scan the host key of the target; it is unreachable or refuses ssh.”
- There was no host edit/re-setup path. The reconnect backend threw at keyscan before creating a draft, so the dialog only showed the error and Retry against the same identity.

**Backend — commit `0543e71` ("Add persisted SSH host target re-setup backend")**

- Shared `HostSchema` gains an optional safe `authKind` (`config|key|agent|password`), a strict `HostPatchBodySchema`, and shared validation constants.
- Authenticated/CSRF `PATCH /api/v1/hosts/:id` validates fields, rejects local/missing/invalid/duplicate `(hostname,port)` targets (`409`), and updates the exact persisted SSH row in place preserving host ID, projects and terminals.
- Recomputes label, resets `trustedHostKeyRef`/`credentialRef`, never modifies managed `known_hosts` or host files, never persists secrets, and returns a truthful unknown/unprobed connection state.
- Invalidates `HostStatusCache` status/home/inflight with a generation guard; cancels/rejects old-target reconnect drafts.
- ControlMaster identity includes `authKind`; old/new masters are closed safely.
- The next reconnect scans the new stored target and requires explicit host-key fingerprint / changed-key acceptance (no auto-trust).
- Real-sshd tests cover recovery to a reachable target, terminal attach/WSS, changed auth/target with no stale master, no secrets, and DB/`known_hosts` untouched.

**Web — commit `b97031306bd3be51e2144b13efc31c3f0ae02f2b` (`b970313`, "Add web SSH target re-setup flow")**

- Strict `updateHost` PATCH helper rejecting secret/unknown fields, with targeted invalidation (hosts + project detail/list; no artifact/refetch storm).
- `HostReconnectDialog` displays the current target, provides a manual Edit SSH target action, and automatically opens the edit form when reconnect fails pre-draft host-key scan (e.g. unreachable or refuses ssh).
- Editable Hostname/Port/Username/Auth method fields prefilled and validated; no password/passphrase in the target form. Save calls `updateHost` then reconnect; PATCH errors keep entered values and show a safe message.
- The resulting trust challenge remains explicit and rejectable; cancel/close cleans the draft; secrets remain memory-only.
- Workspace passes `project.host` target/authKind and preserves reconnect epoch/invalidation, prior modal/refetch/login fixes. Existing host ID and project associations remain stable.

**Verification (all passed)**

- Focused/full backend reports: shared **84**; server focused host **9**, host-connections **23**, remote-stream **4**; full server **229**.
- Web focused **141**; full web **312**.
- Typecheck, lint, build: PASS.
- Combined helper verification: **PASS** (152s; install/typecheck/lint/build/unit/e2e/visual; 4 e2e, desktop/mobile visual compare expected).
- Combined final review found no gaps. No docs/design/`original.css` edits in the code rounds.

**Limitations and honest notes**

- The real-sshd harness covers recovery; external/public devbox deployment and the failure matrix remain paused per G6 status.
- Changing the target to a different host/port cannot preserve the existing tmux session because it lives on the old target; this is reported truthfully rather than faked.
- Remote CLI Node requirement and other prior limitations remain unchanged.

## 2026-12-25 — runtime security: explicit SSH host disconnect

Applied at `95ea45a54f041bbc7e54603c4685dcb304edec3a` (`95ea45a`), after base
`7b36f0f93dc3`. The API contract was added in `docs/API-CONTRACTS.md` by the
implementation round; this record-only update does not change it.

- User-approved explicit Workdeck host **Disconnect** closes active Workdeck SSH
  terminal attachments and blocks future host-backed work and probes until explicit
  **Connect**. Remote tmux sessions are preserved. Successful reconnect finalization
  re-enables access; host access generation invalidates stale attach tickets.
- Focused verification: host policy **37 passed**; terminal attach/ticket **47 passed**
  after review fixes; web **157 passed** after fixing the terminal-delete mutation test.
- Combined verification passed in a temporary copy of the integration HEAD because
  pnpm 12 rejects the helper-linked `node_modules/.pnpm-task-run-state-v1` symlink.
  Exact bounded command: `pnpm install --frozen-lockfile && pnpm -r typecheck &&
  pnpm lint && pnpm -r build && pnpm test` — **705 passed** (shared 85, database 16,
  web 322, server 263, scripts 19). Evidence log:
  `/home/yaniverse/Projects/workdeck/.git/worktrees/host-access-policy-96952cbf/opencode-verify.log`.
- `pnpm db:generate` earlier failed with “Please install latest version of
  drizzle-orm”; the schema migration was added manually. DB/schema tests and the
  final combined verification passed. Initial integration test/typecheck failures
  were fixed before the final pass.
- Earlier local work was committed by explicit user choice as `73fa75f891ee` and was
  not pushed. No deployment or push is claimed.

## 2026-12-25 — follow-up: project loading with SSH host access disabled

Follow-up fix in the uncommitted source/test changes to `apps/server/src/plugins/projects.ts`
and `apps/server/src/api.integration.test.ts`. Project detail/list/open now return 200
with DB-backed project/terminal data and unavailable Git state while SSH host access
is disabled, without calling `inspectGit` or making SSH probes. Actual target
operations remain blocked.

- Direct focused API integration command:
  `node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/server exec vitest run src/api.integration.test.ts`
  — **40 tests passed**.
- `git diff --check` — passed.

## 2026-12-30 — v1.1.1 release-candidate verification

Verified the Artifacts/Notifications header controls: clicking the active icon
closes its panel, outside-pointer handling no longer intercepts the icon click,
and switching controls remains functional. This is pre-publication verification;
no tag or GitHub release is claimed.

- `node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/web exec vitest run src/views/workspace/WorkspacePage.test.tsx`
  — **1 file, 88 tests passed**.
- `node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs exec eslint apps/web/src/views/workspace/ArtifactsDrawer.tsx apps/web/src/views/workspace/ActivityDrawer.tsx apps/web/src/views/workspace/WorkspacePage.test.tsx`
  — passed.
- `node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs lint` — passed.
- `node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs typecheck` — passed.
- `node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs build` — passed;
  Vite emitted its existing large-chunk warning.
- `node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs test` —
  passed: **19 script, 85 shared, 16 database, 358 web, 267 server tests**.
- `WORKDECK_TEST_SERVER_PORT=8789 WORKDECK_TEST_WEB_PORT=5189 pnpm test:e2e`
  — **4 passed**.
- `RUN_VISUAL=1 WORKDECK_TEST_SERVER_PORT=8789 WORKDECK_TEST_WEB_PORT=5189 pnpm exec playwright test --config tests/visual/playwright.config.ts compare`
  — **2 passed**.
- `sha256sum -c verification/SHA256SUMS` from each of
  `design/reference/v1.1` and `design/reference/v1.2` — **16/16 passed** in each.
- `cmp LICENSE /usr/share/licenses/spdx/GPL-3.0-only.txt` and
  `git diff --check` — passed.
- Initial attempts to run `pnpm lint`, `pnpm typecheck`, `pnpm build`, and
  `pnpm test` via the executable shim failed with `Exec format error`; the same
  scripts rerun through the installed `pnpm.mjs` path above succeeded.
- No credential scan was run.
- Server typecheck in the normal checkout reported existing errors in `auth.ts` and
  `terminal/stream.ts`. In an isolated temporary copy with only these two diffs
  applied, `pnpm install --frozen-lockfile` and
  `pnpm --filter @workdeck/server typecheck` passed.
- The isolated focused-test attempt ran **0 tests** because `@workdeck/database`
  output was not built in that temporary copy; this is not a test failure.
- The prior host-disconnect combined verification (**705 passed**) predates this
  follow-up. No full combined rerun is claimed.

## 2026-12-25 — follow-up: SSH challenge secret-input UX

Moved challenge **Cancel**/**Submit** actions to the footer (Cancel left, Submit
right) and added a shared masked-by-default show/hide control for initial SSH
connect and host reconnect. Sequential SSH challenges and re-prompt behavior are
preserved; each submitted secret is cleared.

- Bounded focused web tests:
  `~/.config/opencode/scripts/opencode-bounded bash -lc 'pnpm --filter @workdeck/web exec vitest run src/views/workspace/HostReconnectDialog.test.tsx src/views/landing/NewSessionWizard.test.tsx'`
  — **34 passed**.
- `pnpm --filter @workdeck/web typecheck`, `pnpm lint`, and `git diff --check` —
  passed. Full web suite was not rerun. No commit or push.

## 2026-12-26 — follow-up: inline SSH secret visibility toggle

Replaced the separate Show/Hide text control with an inline eye/eye-off button in
`SecretInput`, retaining accessible labels and pressed state; both SSH prompt tests
were updated.

- Focused `HostReconnectDialog`/`NewSessionWizard` tests: **2 files, 34 passed**.
- Web typecheck, lint, and final `git diff --check` passed. Full web suite was not
  rerun; no commit or push.

## 2026-12-26 — fix: SSH auth persistence HTTP 500

After SSH authentication/challenge, the user's log showed SQLite `near "=": syntax
error` from `HostConnectionStore.persistHostRow`. Root cause: stale generated
`packages/database/dist` lacked host access-state columns present in the schema
source. Root `dev:server` now builds `@workdeck/database` after `@workdeck/shared`
and before server startup; focused host-connections persistence/access-state
assertions were added.

- `~/.config/opencode/scripts/opencode-bounded bash -lc 'pnpm --filter @workdeck/database build'` — passed.
- `~/.config/opencode/scripts/opencode-bounded bash -lc 'pnpm --filter @workdeck/server exec vitest run src/ssh-harness/host-connections.test.ts'` — **23 passed**.
- `~/.config/opencode/scripts/opencode-bounded git diff --check` — passed.
- Bounded `pnpm exec prettier --check package.json` — passed. Server test Prettier
  check fails on both the working file and HEAD baseline; unrelated formatting was
  left intact.
- `pnpm --filter @workdeck/server typecheck` failed on existing Fastify type errors
  in `src/plugins/auth.ts` and `src/terminal/stream.ts`; it was not rerun after the
  package.json/test edits. No end-to-end dev-server run, commit, or push.

## 2026-12-28 — fix: reconnect password prompt flash

`HostReconnectDialog` now hides the submitted challenge while its request is
pending, retaining the existing connecting state, and only shows a sequential
challenge after a response. Added a deferred-response regression test.

- Bounded focused web tests (25 files, 323 tests), web typecheck, `pnpm lint`,
  and `git diff --check` passed. The initial direct pnpm invocation failed in
  the runner; rerunning via `bash -lc` passed.
- No commit.

## 2026-12-30 — follow-up: mobile terminal paste

Mobile long-press native context menus are allowed; desktop context-menu
suppression remains. The mobile Paste helper reads the real clipboard and
submits its contents via terminal input, with accessible failure handling.

- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/web exec vitest run src/terminal/TerminalPane.test.tsx src/views/workspace/TerminalPaneSection.test.tsx src/pwa/pwaAssets.test.ts` — **3 files, 48 tests passed**.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/web typecheck` — passed.
- `git diff --check` — passed.
- No commit.

## 2026-12-30 — v1.1.2 release preparation

Updated `README.md` and `CHANGELOG.md` for v1.1.2 release preparation.

- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs lint` — passed.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs typecheck` — passed.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs build` — passed with the existing large-chunk warning.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs test` — passed, **745 tests**.
- `git diff --check` — passed.
- No commit, tag, push, publication, or deployment had occurred at the time of this entry.

## 2027-01-02 — observer terminal UX, resize, and font validation

Observer takeover is now a compact, in-flow, undimmed row. Resize is refit
after the host becomes visible, and the grid is sent after socket readiness.
Browser E2E verifies regular/bold font URLs, loaded font faces at terminal
size, the configured xterm family, and an apostrophe in the terminal buffer.
It does not verify pixel-level glyph appearance or device rendering; deployment
and visual punctuation are not claimed as resolved.

- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/web exec vitest run src/terminal/TerminalPane.test.tsx` — passed (**41 tests**) after the final fix.
- `pnpm test:e2e tests/e2e/g1-terminal.spec.ts` — blocked/timed out because an existing listener occupied port 8787.
- `WORKDECK_TEST_SERVER_PORT=18787 WORKDECK_TEST_WEB_PORT=15173 ~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs test:e2e tests/e2e/g1-terminal.spec.ts` — first attempt hit a clipboard assertion timeout; rerun passed (**3 tests**).
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs test` — passed: shared **85**, database **16**, web **380**, server **269**, scripts **19** tests.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs typecheck` — passed.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs lint` — passed (`eslint .`).
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs build` — passed (all workspace targets).
- Warnings: jsdom canvas `getContext`/performance messages; the 868.39 kB web chunk exceeds 500 kB. No check failed.
- Changes remain uncommitted; no commit SHA.

## 2026-12-28 — follow-up: focus newly selected attached terminal

The first card click could fail to focus because its request was consumed by a
previously attached pane. Focus requests now carry the target terminal ID and
sequence, so the new pane focuses when ready. Added regression coverage for
one-click switching from an attached terminal. Overlay focus and mobile
behavior are preserved, and unrequested mounts do not autofocus.

- `~/.config/opencode/scripts/opencode-bounded bash -lc 'pnpm --filter @workdeck/web exec vitest run src/terminal/TerminalPane.test.tsx src/views/workspace/WorkspacePage.test.tsx && pnpm --filter @workdeck/web typecheck && pnpm lint && git diff --check'` — **98 tests passed**; typecheck, lint, and diff check passed.
- No commit.

## 2026-12-28 — fix: remote terminal delete failure

User logs showed terminal `DELETE` failing at `TmuxManager.remoteCommand` →
`killRemoteSession` with `TMUX_UNAVAILABLE`. The manager now treats only explicit
tmux absent-session/no-server messages as idempotent kill success; authentication,
connectivity, timeout, and other failures remain errors. Added SSH harness manager
assertions and API route coverage: absent-session deletion removes terminal
metadata, while refused SSH preserves it.

- `~/.config/opencode/scripts/opencode-bounded bash -lc 'pnpm --filter @workdeck/server exec vitest run src/terminal/artifact-registration-ssh.test.ts'` — **1 passed**.
- `~/.config/opencode/scripts/opencode-bounded bash -lc 'pnpm --filter @workdeck/server exec vitest run src/lifecycle.integration.test.ts -t "delete:"'` — **1 selected passed, 29 skipped**.
- `~/.config/opencode/scripts/opencode-bounded git diff --check` — passed.
- Server typecheck was attempted and failed on pre-existing Fastify type errors in `src/plugins/auth.ts` and `src/terminal/stream.ts`. The remote error's underlying stderr was not logged, so the exact nonzero tmux cause was not independently distinguished; only explicit absence is handled as success. No commit.

## 2026-12-28 — fix: terminal launch-option picker

`NewTerminalModal` no longer hard-codes Default shell as selected or leaves it
without a click handler. All four launch options derive selection from runtime,
and Default shell can be reselected. `WorkspacePage.test.tsx` verifies exactly
one selected option and the create payload's runtime/custom command.

- Runtime installation behavior was unchanged: availability is checked in the
  selected target's execution environment/PATH.
- `WorkspacePage.test.tsx` — **77 passed**; bounded web typecheck, `pnpm lint`,
  and `git diff --check` passed.
- The first direct pnpm test invocation failed with runner exec-format; the
  bounded `bash -lc` rerun passed:
  `~/.config/opencode/scripts/opencode-bounded bash -lc 'pnpm --filter @workdeck/web exec vitest run src/views/workspace/WorkspacePage.test.tsx'`.
- No commit.

## 2026-12-28 — fix: target runtime PATH policy

User confirmed on `ian@devbox` that `~/.opencode/bin/opencode` exists, while
noninteractive SSH PATH omitted that directory. Shared target-side runtime PATH
policy now prepends `$HOME/.opencode/bin` and `$HOME/.local/bin` for built-in
Claude/OpenCode availability checks and tmux launches. It preserves the target
PATH and expands HOME on the target; custom commands are unchanged.

- `~/.config/opencode/scripts/opencode-bounded apps/server/node_modules/.bin/vitest run src/target/runtime-path.test.ts src/terminal/manager.test.ts` — **2 files, 11 tests passed**.
- `~/.config/opencode/scripts/opencode-bounded apps/server/node_modules/.bin/tsc -p apps/server/tsconfig.json` — failed on existing Fastify typing errors in `plugins/auth.ts` and `terminal/stream.ts`.
- `~/.config/opencode/scripts/opencode-bounded git diff --check` — passed.
- No live server verification or commit.

## 2026-12-28 — fix: distinct terminal-card status colors

All nine displayed terminal status labels (Working, Turn complete, Needs input,
Permission required, Error, Stopped, Starting, Running, Unknown) now map to
distinct status classes and tints. Existing status precedence and text labels
are preserved; mapping and card assertions were added. No immutable CSS or
reference files changed.

- Focused status/card tests — **2 files, 80 tests passed**; web typecheck,
  lint, and `git diff --check` passed. The initial direct pnpm invocation
  failed because the shim lacked a shebang; rerunning via `sh -c` succeeded.
- No commit.

## 2026-12-28 — fix: terminal stuck-Starting status

Attach notes now report the process as `running`. Previously no
`terminal.updated` event was published, leaving a cached card at Starting until
selection triggered a refetch. `terminal.updated` is now published only on an
observed transition to running, avoiding duplicate events on repeated attaches.
Regression coverage was added in `terminal/stream.test.ts`; changed files:
`terminal/observe.ts`, `terminal/stream.ts`, and `terminal/stream.test.ts`.

- `pnpm --filter @workdeck/server exec vitest run src/terminal/stream.test.ts src/plugins/sync-sse.test.ts` — **30 tests passed**.
- Design reference checksum verification passed.
- Server typecheck failed on existing Fastify typing errors in
  `plugins/auth.ts` and `terminal/stream.ts` (lines 490–491); the stream typing
  errors were already present. No commit.

## 2026-12-28 — fix: terminal input focus on explicit selection

Explicit desktop terminal-card selection carries a focus request through
`WorkspacePage` and `TerminalPaneSection`. `TerminalPane` focuses xterm after
attach-ready only if focus remains on the page/card; dialogs and other controls
retain focus, unrequested mounts do not autofocus, and mobile helper-key behavior
is unchanged. Files: `TerminalPane.tsx`, `TerminalPane.test.tsx`,
`TerminalPaneSection.tsx`, and `WorkspacePage.tsx`.

- Bounded focused tests:
  `pnpm --filter @workdeck/web exec vitest run src/terminal/TerminalPane.test.tsx src/views/workspace/WorkspacePage.test.tsx`
  — **2 files, 97 tests passed**; web typecheck, lint, and `git diff --check`
  passed.
- No commit.

## 2026-12-28 — follow-up: desktop terminal copy/paste

`TerminalPane` supports desktop Ctrl+Shift+C/V and Meta+C/V. Ctrl+C copies
selected xterm text and remains an interrupt when there is no selection. Paste
goes through xterm; clipboard errors show visible feedback. Mobile Paste is
unchanged. Changed files: `TerminalPane.tsx` and `TerminalPane.test.tsx`.

- Focused `TerminalPane`/`TerminalPaneSection` tests — **2 files, 32 tests
  passed**; web typecheck and lint passed.
- `~/.config/opencode/scripts/opencode-bounded git diff --check` — passed.
- No commit.

## 2026-12-28 — follow-up: terminal copy fallback

Copy shortcuts are attached to xterm's input textarea and can be missed when
selection leaves that textarea without the key event. Added a visible terminal
header **Copy selected text** control, using the same copy and failure-feedback
path. Added mounted-xterm shortcut-event regression and mocked clipboard
round-trip tests, including Ctrl+C interrupt behavior and rejection feedback.
Mobile Paste is unchanged.

- Focused `TerminalPane`/`TerminalPaneSection` tests — **2 files, 32 passed**;
  web typecheck, lint, and diff check passed.
- Real-browser clipboard behavior was not validated. No commit.

## 2026-12-28 — follow-up: desktop sessions rail

The existing `/` landing page remains. On desktop, the SessionsRail expands
from 44px to 258px on hover/focus as a flex column, pushing the terminal
sidebar and pane rather than overlaying them. It lists projects, marks the
current project, opens selected projects through existing APIs, and links
**All sessions** to `/`. The rail is hidden on mobile; the existing mobile
flow is preserved. Updated production UI-UX docs and WorkspacePage tests.

- WorkspacePage tests — **80 passed**; web typecheck and lint passed.
- `git diff --check` passed. No commit.

## 2026-12-28 — correction: desktop sessions rail overlay

Corrects the earlier rail-layout wording: the collapsed 44px rail reserves
space and pushes the layout. Its expanded hover/focus panel starts at the
rail's right edge and overlays the entire workspace area to the right,
covering both the terminal sidebar and active pane without reflow. The landing
page, **All sessions**, and projects remain; the rail is hidden on mobile.

- Updated UI-UX docs and WorkspacePage assertion.
- WorkspacePage tests — **80 passed**; web typecheck and lint passed.
- Bounded `git diff --check` — passed. No commit.

## 2026-12-28 — correction: desktop sessions rail layout

Clarifies the prior rail entry: the collapsed Sessions rail reserves 44px and
pushes the existing terminal sidebar. On hover/focus, its expanded 258px panel
overlays exactly that existing terminal sidebar, starting at the rail's right
edge; it does not increase flex width or push the terminal pane further. The
landing page remains, as do the **All sessions** link and project entries; the
rail remains hidden on mobile. Updated UX docs/tests.

- WorkspacePage tests — **80 passed**; web typecheck, lint, and bounded
  `git diff --check` passed.
- No commit.

## 2026-12-28 — correction: final SessionsRail geometry

Final geometry supersedes the earlier sidebar-only, start-at-x=44 wording. The
collapsed 44px flex rail is anchored at x=0 and reserves layout. Its hover/focus
panel is anchored at x=0 and spans 302px total (44px + 258px), overlaying the
rail and the entire terminal sidebar, which starts at x=44. The terminal pane
remains visible from x=302 onward; expanding causes no reflow. Landing page,
**All sessions**, project navigation, and mobile behavior are preserved.
UI-UX docs and the geometry assertion were updated.

- WorkspacePage tests — **80 passed**; web typecheck, lint, and bounded
  `git diff --check` passed.
- No commit.

## 2026-12-28 — correction: sessions rail overlays terminal sidebar only

This corrects the prior mistaken full-workspace wording: the collapsed rail is
44px and reserves/pushes layout; on hover/focus it expands to 258px from the
rail's right edge and overlays **only** the existing terminal sidebar. It does
not overlap the terminal pane/window, which stays visible. Landing page, **All
sessions**, project entries, and mobile behavior are preserved. UI-UX docs and
the WorkspacePage assertion were updated.

- WorkspacePage tests — **80 passed**; web typecheck, lint, and bounded
  `git diff --check` passed.
- No commit.

## 2026-12-28 — final SessionsRail polish

The SessionsRail keeps a fixed 44px flex footprint. Its expanded 302px panel
anchors at x=0, overlays the rail and terminal sidebar only, and leaves the
terminal pane visible; revealing it causes no reflow or jump. Removed **All
sessions**, added accessible project search/filtering, and left-aligned project
icons, text, and metadata. The current-project indicator and project navigation
remain; the landing-page route is unchanged and mobile hiding is preserved.
Updated the UI-UX docs.

- `~/.config/opencode/scripts/opencode-bounded node
  /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/web
  test -- src/views/workspace/WorkspacePage.test.tsx` — **333 tests passed**.
- The same bounded pnpm invocation with `--filter @workdeck/web typecheck` and
  with `--filter @workdeck/web lint` passed.
- Bounded `git diff --check` passed. No commit.

## 2026-12-28 — final terminal clipboard and Sessions rail polish

Terminal text is copied to the system clipboard on mouse/touch selection
release. Conventional Ctrl+C copies when text is selected and remains an
interrupt otherwise; Ctrl+Shift+C/V and Meta+C/V remain supported, with paste
through xterm. Removed the desktop Copy button and clipboard toast; mobile
Paste remains. The Sessions rail label is transparent, borderless, and
left-aligned via `app.css`. The immutable `original.css` and reference remain
untouched.

- Focused `TerminalPane`/`TerminalPaneSection`/`WorkspacePage` tests — **3
  files, 113 tests passed**; web typecheck, lint, and `git diff --check` passed.
- Clipboard tests use a mocked browser API and fake xterm; real-browser
  clipboard behavior remains unverified.
- No commit.

## 2026-12-28 — follow-up: SessionsRail search presentation

SessionsRail retains its search input, magnifying-glass icon, accessible
`aria-label`, and filtering behavior. Removed the visible “Search projects”
placeholder/label and updated the test.

- WorkspacePage tests — **81 passed**; web typecheck, lint, and bounded
  `git diff --check` passed.
- No commit.

## 2026-12-28 — follow-up: SessionsRail icon alignment

Centered collapsed SessionsRail icons in the 44px rail and expanded project-row
icons in the same 44px column, avoiding a horizontal jump between states.
Added 8px vertical gaps between collapsed icons and expanded rows. Search
alignment and geometry are preserved; focused assertions cover the layout.

- WorkspacePage tests — **81 passed**; web typecheck and lint passed.
- No commit; `original.css` and the immutable reference were untouched.

## 2026-12-28 — follow-up: SessionsRail search focus

SessionsRail search now uses a subtle 1px keyboard-focus outline instead of
the prominent global highlight. Visible keyboard focus is retained; behavior
and layout are unchanged.

- WorkspacePage tests — **81 passed**; web typecheck, lint, and
  `git diff --check` passed.
- `original.css` and the immutable reference were untouched. No commit.

## 2026-12-28 — follow-up: Home icon column alignment

The Home icon now centers in the same 44px column as the Sessions rail icons,
accounting for desktop and mobile topbar padding. Its accessible label and
navigation are preserved; a focused class assertion was added.

- WorkspacePage tests — **81 passed**; web typecheck and lint passed.
- Bounded `git diff --check` passed. Immutable CSS and reference untouched.
  No commit.

## 2026-12-28 — follow-up: SessionsRail semantic label

Changed the SessionsRail label from a button to a semantic `<h2>` with plain
aligned text; it has no button, focus, or hover highlight. Rail-level
hover/focus expansion and the search/project controls remain. Tests assert the
label is not a button and that controls remain interactive.

- WorkspacePage tests — **81 passed**; web typecheck, lint, and bounded
  `git diff --check` passed.
- `original.css` and the immutable reference were untouched. No commit.

## 2026-12-28 — follow-up: SessionsRail keyboard-only search outline

The subtle 1px SessionsRail search outline now appears only with
`:focus-visible`; pointer focus suppresses it.

- WorkspacePage tests — **81 passed**; web typecheck, lint, and
  `git diff --check` passed.
- No commit.

## 2026-12-28 — follow-up: SessionsRail search underline

The SessionsRail search input now shows a subtle inset bottom underline only
on `:focus-visible`; pointer focus stays unoutlined. No layout shift.

- WorkspacePage tests — **81 passed**; web typecheck, lint, and bounded
  `git diff --check` passed.
- No commit.

## 2026-12-28 — follow-up: SessionsRail reveal transition

The SessionsRail panel now transitions over **160ms** from 44px to 302px,
revealing and closing left-to-right with its left edge fixed at x=0. The parent
remains a 44px flex width; card and icon positions stay fixed with no reflow.

- WorkspacePage tests — **81 passed**; web typecheck, lint, and bounded
  `git diff --check` passed.
- `original.css` and the immutable reference were untouched. No commit.

## 2026-12-28 — follow-up: SessionsRail row height alignment

Collapsed session-icon buttons and expanded project cards now share a 44px
row-height custom property/class. This accommodates two lines of expanded
project metadata while preserving the 8px gaps and left-aligned icons. Updated
the focused WorkspacePage assertion and UI-UX specification; rail geometry,
overlay scope, search, Home, and mobile behavior are unchanged.

- Bounded WorkspacePage tests — **81 passed**; web typecheck, lint, and
  `git diff --check` passed.
- `original.css` and the immutable reference were untouched. No commit.

## 2026-12-28 — follow-up: remove mobile Paste helper

Removed the mobile Paste helper/button, clipboard handler, and obsolete tests.
Keyboard paste remains in the `TerminalPane` shortcut path; other mobile helper
controls and focus behavior are unchanged. Tests assert the Paste helper is
absent and keyboard paste remains covered.

- Focused tests — **3 files, 110 tests passed**; web typecheck and lint passed.
- `~/.config/opencode/scripts/opencode-bounded git diff --check` — passed.
- No commit.

## 2026-12-28 — follow-up: workspace project brand icon

The workspace topbar project label now uses the canonical `/icons/icon-192.png`
brand asset, shared with the favicon and manifest, as a decorative 20×20 icon
instead of a generic folder glyph. Project name and layout are preserved; the
WorkspacePage test asserts the asset path and empty alt text.

- WorkspacePage tests — **80 passed**; web typecheck, lint, and bounded
  `git diff --check` passed.
- `original.css` and the immutable reference were untouched. No commit.

## 2026-12-28 — follow-up: landing-page terminal favicon

Added `apps/web/public/terminal.svg` using the landing-page terminal icon's
exact path, viewBox, and stroke. The only browser `rel=icon` link in
`apps/web/index.html` now points to this asset. Apple touch icon, PWA manifest
icons, and notification icon are unchanged; `pwaAssets.test.ts` asserts the
new favicon asset.

- `pwaAssets.test.ts` — **6 passed**; web typecheck, lint, and bounded
  `git diff --check` passed.
- `original.css` and the immutable reference were untouched. No commit.

## 2026-12-28 — follow-up: first project row vertical alignment

Corrected the collapsed/expanded first project-row vertical mismatch by
removing 2px of collapsed top padding and making the collapsed search button
36px high. Both first project rows now align at y=88px (44px header + 36px
search + 8px gap); other rail geometry and behavior are unchanged.

- WorkspacePage tests — **80 passed**; web typecheck and lint passed.
- Bounded `git diff --check` passed. `original.css` and the immutable reference
  were untouched. No commit.

## 2026-12-28 — follow-up: focus terminal after SessionsRail selection

Project selection from SessionsRail now carries explicit focus intent to
WorkspacePage. Once the selected project's active terminal attach is ready,
xterm receives focus, subject to existing focus-ownership and dialog guards.
Ordinary page loads remain unfocused; mobile behavior is unchanged, and
projects without terminals remain safe.

- WorkspacePage and TerminalPane tests — **2 files, 104 tests passed**; web
  typecheck, lint, and bounded `git diff --check` passed.
- No commit.

## 2026-12-28 — follow-up: terminal selection-copy release handling

Moved the drag-to-copy release listener to capture phase because xterm stopped
bubbling release events. The regression dispatches release through the mounted
terminal textarea and asserts the selected text is written. Keyboard shortcuts
remain; no visible buttons were added, and mobile helper removal is preserved.

- Focused `TerminalPane`/`TerminalPaneSection`/`WorkspacePage` tests — **3 files,
  111 tests passed**; web typecheck, lint, and bounded `git diff --check` passed.
- Playwright setup failed while building the server on existing TypeScript
  errors in `apps/server/src/plugins/auth.ts` and
  `apps/server/src/terminal/stream.ts`; the browser test did not run. Real-browser
  clipboard behavior remains unverified.
- No commit.

## 2026-12-28 — follow-up: deferred terminal selection capture

Drag-copy release handling now defers `getSelection()` until the next animation
frame so xterm can finalize its selection. The regression starts with an empty
selection at capture, then verifies the selection updates on the target phase
and is written. The terminal host prevents browser context menus and touch
callouts; OS-level mobile edit menus may remain non-suppressible. Keyboard paste
remains, with no visible Paste control; clipboard failures show feedback.

- Focused `TerminalPane`/`TerminalPaneSection` tests — **2 files, 31 passed**;
  web typecheck, lint, and bounded `git diff --check` passed.
- Playwright was blocked before browser startup by existing server TypeScript
  errors in `apps/server/src/plugins/auth.ts` and
  `apps/server/src/terminal/stream.ts`. Real-browser clipboard behavior remains
  unverified.
- No commit.

## 2026-12-28 — follow-up: native terminal paste

Removed custom `navigator.clipboard.readText()` handling and interception of
Ctrl/Cmd+V and Ctrl+Shift+V. Paste keydowns now pass through to browser/xterm
native paste, and the native paste event feeds xterm, avoiding the browser
clipboard-permission popup. Drag-copy and copy shortcuts are unchanged.

- Focused `TerminalPane`/`TerminalPaneSection` tests — **2 files, 31 passed**;
  web typecheck, lint, and bounded `git diff --check` passed.
- Native paste was tested with fake xterm; real-browser behavior remains
  unverified. No commit.

## 2026-12-28 — follow-up: global Sessions terminal actions

Added confirmed Restart all / Stop all controls to the expanded Sessions
header. The rail loads every project's terminal inventory before showing
confirmation and aborts if any project detail fails to load. Actions use the
existing per-terminal APIs with concurrency capped at three, continue after
individual failures, and report succeeded/failed/skipped counts. Stop skips
already stopped terminals; restart targets every terminal. Successful existing
mutations invalidate project detail/list caches.

- `~/.config/opencode/scripts/opencode-bounded node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/web exec vitest run src/views/workspace/WorkspacePage.test.tsx` — **85 tests passed**.
- `~/.config/opencode/scripts/opencode-bounded node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/web typecheck` — passed.
- `~/.config/opencode/scripts/opencode-bounded node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs lint` — passed.
- `~/.config/opencode/scripts/opencode-bounded git diff --check` — passed.
- All evidence is from bounded local checks; no commit.

## 2026-12-28 — correction: project-scoped terminal actions

Moved Restart all / Stop all out of the cross-project Sessions rail and into
the current project's terminal sidebar. Actions now use only the already
loaded terminal list for that project; they do not query or act on other
projects or hosts. Confirmation identifies the current project and terminal
count, and warns about interruption. Stop skips stopped terminals; restart
targets all project terminals. Bounded concurrency and partial-result summaries
remain.

- `~/.config/opencode/scripts/opencode-bounded node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/web exec vitest run src/views/workspace/WorkspacePage.test.tsx` — **84 tests passed**.
- `~/.config/opencode/scripts/opencode-bounded node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/web typecheck` — passed.
- `~/.config/opencode/scripts/opencode-bounded node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs lint` — passed.
- `~/.config/opencode/scripts/opencode-bounded git diff --check` — passed.
- No commit.

## 2026-12-28 — follow-up: collapsed Sessions rail header

The collapsed `.sessions-rail-header` was 302px tall despite the 44px rail,
creating a hover hit area over the terminal header. It is now 44px when
collapsed and 302px only when expanded; expanded overlay behavior is preserved.
Tests assert both states.

- WorkspacePage tests — **84 passed**; web typecheck and lint passed.
- `~/.config/opencode/scripts/opencode-bounded git diff --check` — passed.
- `original.css` and the reference remain untouched. No commit.

## 2026-12-28 — follow-up: current-project bulk-action controls

Current-project sidebar bulk Restart/Stop controls now have equal 32px hit
areas, consistent hover/focus styles, restrained Stop tint, and a separated,
muted terminal-count badge with an accessible label. Actions, confirmations,
and sidebar dimensions are unchanged.

- WorkspacePage tests — **84 passed**; web typecheck and lint passed.
- Bounded `git diff --check` passed. `original.css` and the reference remain
  untouched. No commit.

## 2026-12-28 — managed Claude Code/OpenCode final-deliverable artifact handoff

Added generation-scoped private config/instructions and skills for managed
Claude Code and OpenCode sessions, covering local and SSH targets. Only
intentional final deliverable files or ZIPs should be registered with
`workdeck artifact add <path...>`; directories are not directly supported, so
use a ZIP or configured artifact root. Report actual CLI outcomes, and do not
register source edits, secrets, or temporary files. No project/global user
configuration is mutated. OpenCode's private config uses singular `plugin`,
`skills.paths`, and `instructions`.

- Tests cover generated skills/config and launch wiring. A follow-up made the
  manager-artifacts test deterministic by setting/restoring `HOME` and `SHELL`
  and locating fake CLIs under the runtime lookup directory; no production
  behavior changed.
- Five focused suites — **22 tests passed**; lint and `git diff --check`
  passed. Server typecheck remains blocked by existing Fastify cookie/CSRF/
  WebSocket typing errors in `apps/server/src/plugins/auth.ts` and
  `apps/server/src/terminal/stream.ts`.
- No commit.

## 2026-12-29 — artifact handoff and SSH bulk-action follow-up

OpenCode artifact handoff now embeds a generation-scoped absolute CLI path;
the CLI locates private context relative to its executable when the agent
child environment is sanitized. Registration was regression-tested with a
sanitized child environment. Already-running runtimes cannot safely retrofit
loaded instructions: if generation context is missing, restart the terminal
through Workdeck. No tmux session was killed or reset.

Bulk Stop all / Restart all summaries use the existing toast with succeeded,
failed, and skipped counts plus failure detail. Both actions are disabled on
SSH unless the connection is exactly `connected`; local behavior is preserved.

- Server runtime/manager/artifact/SSH tests — **53 passed**; WorkspacePage —
  **85 passed**. Web typecheck and lint passed.
- Server typecheck remains blocked by existing `auth.ts` cookie/CSRF and
  `stream.ts` WebSocket typing errors. Bounded `git diff --check` passed.
- No commit.

## 2026-12-29 — live managed OpenCode artifact registration retry

Retried the existing `workdeck-artifact-handoff-smoke-test-20261228.zip`
through live managed OpenCode. Workdeck CLI output: `Registered 1 artifact; 0
failed.` Only that ZIP was registered. UI visibility was not independently
checked; the result confirms CLI registration only.

## 2026-12-29 — fix: Activity filters and detail wrapping

Fixed Activity filtering so `unread=true` returns unread events only, while
`false` or an omitted value returns all events (read and unread). Long artifact
detail text now wraps within the Activity card and remains accessible.

- Server Activity tests — **3 passed**; web ActivityDrawer/hook tests — **38
  passed**; web typecheck, lint, and diff check passed. Tests cover both filter
  states and UI All/Unread switching.

- Server typecheck remains blocked by pre-existing errors in `auth.ts` and
  `stream.ts`. No commit.

## 2026-12-29 — follow-up: Activity notifications popover

The Activity bell now opens a compact anchored **Notifications** popover with
All/Unread filters, recent items, and close/Escape behavior. **See all** opens
the existing full Activity drawer. Artifact notifications open **Artifacts**
and mark the notification read instead of showing the generic terminal
association message. `docs/UI-UX.md` was updated; the immutable reference and
`original.css` were untouched.

- Focused WorkspacePage/ActivityDrawer run — **25 files, 340 tests passed**
  (full web suite; nonfatal jsdom canvas warning). Web typecheck, lint, and
  `git diff --check` passed.
- No commit.

## 2026-12-29 — follow-up: Activity and Artifacts popover sizing

Activity and Artifacts topbar controls now open taller, viewport-bounded,
internally scrollable popovers with no visible **See all** CTA. Accessible
header actions retain access to the full Activity and Artifacts drawers.
Activity filters/read semantics and the full artifact list/download remain.
Production UI-UX docs were updated; the immutable reference and `original.css`
were untouched.

- Focused WorkspacePage/ActivityDrawer/ArtifactsDrawer/mobile ArtifactsDrawer
  tests — **118 passed**; web typecheck, root lint, and bounded diff check passed.
- No commit.

## 2026-12-29 — follow-up: popover sizing and artifact filename wrapping

Activity and Artifacts popovers now size to their content, with a
viewport-bounded maximum height and internal scrolling only when needed.
Diagonal expand arrows were removed; discreet accessible History actions retain
the full drawers. Long artifact filenames wrap within cards and remain fully
available through `title` and `aria`. UI-UX docs already describe this behavior
and were not changed this round.

- ActivityDrawer/ArtifactsDrawer/WorkspacePage tests — **3 files, 114 passed**;
  web typecheck, lint, and bounded diff check passed.
- No commit.

## 2026-12-29 — follow-up: topbar Artifacts opens drawer directly

Restored the topbar **Artifacts** control to open the full Artifacts drawer
directly, with no Artifacts popover. **Notifications** remains a compact,
content-sized popover with a discreet accessible **History** action for the
full Activity drawer. Artifact filename wrapping and list/download behavior are
preserved; `docs/UI-UX.md` was updated.

- WorkspacePage/ActivityDrawer/ArtifactsDrawer tests — **3 files, 114 passed**;
  web typecheck, lint, design-reference checksum verification, and bounded
  `git diff --check` passed.
- No commit.

## 2026-12-29 — follow-up: dismiss popovers and drawers on outside click

Outside pointer clicks now dismiss the Notifications popover, full Activity
history drawer, and Artifacts drawer; inside clicks do not. Escape and close
controls are preserved. Artifact roots dialog interactions are excluded.

- Focused WorkspacePage/ActivityDrawer/ArtifactsDrawer tests — **117 passed**;
  web typecheck, lint, and bounded `git diff --check` passed.
- No commit.

## 2026-12-29 — fix: browser terminal paste route

Committed the browser terminal paste fix (`b32ad4e52cea`).

- `~/.config/opencode/scripts/opencode-bounded sh /home/yaniverse/.local/lib/node_modules/pnpm/pnpm --filter @workdeck/web exec vitest run src/terminal/TerminalPane.test.tsx` — **24 passed**.
- `~/.config/opencode/scripts/opencode-bounded sh /home/yaniverse/.local/lib/node_modules/pnpm/pnpm --filter @workdeck/web typecheck`, the same wrapper with `lint`, and `~/.config/opencode/scripts/opencode-bounded git diff --check` — passed.
- No real-browser verification.

## 2026-12-29 — v1.2: notifications-only popover

Replaced production Activity drawer/History state with the v1.2 Notifications
popover. It retains **All**/**Unread**, read state and count, contextual actions,
timestamps and session associations, accessible cursor pagination, and
loading/error/empty states with responsive wrapping. The Artifacts drawer is
unchanged. The cursor/infinite-page hook and cross-page cache updates
(`3a29c23fe4b21bf3ad67bfc959d7ca4092b20a45`), popover integration
(`939d8a7f56e1ea70ca6061a549183d1797790c37`), and older-page SSE global
unread-count fix (`44892cd2f7425de03e0496fa62ba56b34a647233`, final applied
head) were applied.

- From `apps/web`, `~/.config/opencode/scripts/opencode-bounded ./node_modules/.bin/vitest run src/api/hooks.test.tsx` — **36 passed** after the final fix.
- Focused popover tests — **97 passed** across 2 files.
- `sh /tmp/opencode/NPOPUI-verify.sh` — passed in **28s**; full web suite **25 files / 348 tests**, web typecheck/build, root lint, and `git diff --check b32ad4e52cea...HEAD` passed.
- Root `pnpm typecheck`, `pnpm build`, and `pnpm test` failed identically on this branch and unchanged base `b32ad4e52cea`: existing `apps/server` Fastify cookie/CSRF and WebSocket typing errors; two server test mismatches (runtime expected 422, got 202; artifact CLI context message mismatch); and an interrupted scripts test. These failures reproduce on base and were not changed. Scoped checks were authorized; no workspace-wide pass is claimed.

## 2026-12-29 — follow-up: terminal drag-copy clipboard write

After a user reported that drag-selecting OpenCode terminal text also left the
browser clipboard unusable in a text field, the deferred `requestAnimationFrame`
clipboard write was replaced with a synchronous document-bubble-phase write,
after xterm finalizes selection and still within the user gesture. Existing
clipboard-rejection toast and copy/interrupt behavior remain. Regression coverage
now checks drag-select → native paste → selected text delivered to terminal
`onData`/PTY frame; `await driveReady(ws)` only readies the fake WebSocket test.
Changed `apps/web/src/terminal/TerminalPane.tsx` and
`apps/web/src/terminal/TerminalPane.test.tsx`. No commit; HEAD remains
`44892cd`.

- From `apps/web`, `~/.config/opencode/scripts/opencode-bounded node /home/yaniverse/Projects/workdeck/node_modules/.pnpm/vitest@5.1.2_@types+node@26.6.12_jsdom@31.3.0_vite@8.4.4_@types+node@26.6.12_esbuild@0.28.2_tsx@4.23.16_/node_modules/vitest/vitest.mjs run src/terminal/TerminalPane.test.tsx` — **24 passed**.
- From `apps/web`, `~/.config/opencode/scripts/opencode-bounded node /home/yaniverse/Projects/workdeck/node_modules/.pnpm/typescript@6.0.3/node_modules/typescript/bin/tsc -p tsconfig.json` — passed.
- From repo root, `~/.config/opencode/scripts/opencode-bounded node /home/yaniverse/Projects/workdeck/node_modules/.pnpm/eslint@10.17.0/node_modules/eslint/bin/eslint.js .` and `~/.config/opencode/scripts/opencode-bounded git diff --check` — passed.
- Usual pnpm `.bin` shims were stale and pointed to an absent NPOPUI integration worktree. `pnpm install` reported already up to date but did not fix them, so checks used installed direct package entrypoints. Real-browser clipboard behavior was not verified.

## 2026-12-29 — follow-up: terminal clipboard fallback

After the timing adjustment, the user still could not paste selected terminal
text even into an external browser text field; port 5173 was confirmed serving
the current checkout. Added a synchronous local-browser
`document.execCommand('copy')` fallback using a temporary selected textarea,
with best-effort focus/selection restoration. The Clipboard API remains
available, and the existing rejection/denial toast remains when both methods
fail. Regression coverage includes fallback/API failure and drag-select →
native paste → PTY. Only `apps/web/src/terminal/TerminalPane.tsx` and
`apps/web/src/terminal/TerminalPane.test.tsx` changed; uncommitted.

- From `apps/web`, `~/.config/opencode/scripts/opencode-bounded node /home/yaniverse/Projects/workdeck/node_modules/.pnpm/vitest@5.1.2_@types+node@26.6.12_jsdom@31.3.0_vite@8.4.4_@types+node@26.6.12_esbuild@0.28.2_tsx@4.23.16_/node_modules/vitest/vitest.mjs run src/terminal/TerminalPane.test.tsx` — **25 passed**.
- From `apps/web`, `~/.config/opencode/scripts/opencode-bounded node /home/yaniverse/Projects/workdeck/node_modules/.pnpm/typescript@6.0.3/node_modules/typescript/bin/tsc -p tsconfig.json` — passed.
- From repo root, `~/.config/opencode/scripts/opencode-bounded node /home/yaniverse/Projects/workdeck/node_modules/.pnpm/eslint@10.17.0/node_modules/eslint/bin/eslint.js .` and `~/.config/opencode/scripts/opencode-bounded git diff --check` — passed.
- Generated `.bin` shims still pointed into the removed NPOPUI integration worktree, so checks used installed direct package entrypoints. Native OS/browser clipboard behavior remains unverified in a real browser.

## 2026-12-29 — follow-up: xterm OSC 52 clipboard handling

The user clarified that OpenCode reported “Copied to clipboard” in Workdeck
xterm while the local clipboard stayed empty; the same remote OpenCode works
in another terminal. Root cause was Workdeck having no OSC 52 handler. Added
browser-side `term.parser.registerOscHandler(52, ...)` in `TerminalPane.tsx`,
disposed with the terminal. Only selector `c` writes with valid base64 UTF-8
payloads up to 1 MiB are accepted; query/read, unsupported selectors, malformed
data, invalid UTF-8, and oversized payloads are ignored; UTF-8 decoding uses
`new TextDecoder('utf-8', { fatal: true })`. Added a valid-base64/invalid-UTF-8
(`0xff`) regression confirming no browser clipboard write. Only local
`navigator.clipboard.writeText` is called (no remote reads or echo); denied
browser writes show a non-spammy Workdeck error, not success. Server remains
byte-transparent. Tests cover valid writes, rejected payloads, write-rejection
feedback, disposal, and drag-copy/native paste. Only
`apps/web/src/terminal/TerminalPane.tsx` and
`apps/web/src/terminal/TerminalPane.test.tsx` changed; uncommitted.

- From `apps/web`, `~/.config/opencode/scripts/opencode-bounded node /home/yaniverse/Projects/workdeck/node_modules/.pnpm/vitest@5.1.2_@types+node@26.6.12_jsdom@31.3.0_vite@8.4.4_@types+node@26.6.12_esbuild@0.28.2_tsx@4.23.16_/node_modules/vitest/vitest.mjs run src/terminal/TerminalPane.test.tsx` — **28 passed**.
- From `apps/web`, `~/.config/opencode/scripts/opencode-bounded node /home/yaniverse/Projects/workdeck/node_modules/.pnpm/typescript@6.0.3/node_modules/typescript/bin/tsc -p tsconfig.json` — passed again.
- From repo root, `~/.config/opencode/scripts/opencode-bounded node /home/yaniverse/Projects/workdeck/node_modules/.pnpm/eslint@10.17.0/node_modules/eslint/bin/eslint.js .` and `~/.config/opencode/scripts/opencode-bounded git diff --check` — passed again.
- Generated `.bin` shims still referenced the removed integration worktree, so checks used direct installed `.pnpm` entrypoints. Real-browser/OS clipboard behavior remains unverified and depends on browser Clipboard API permission/security policy.

## 2026-12-29 — follow-up: OpenCode artifact-skill discovery report

After a user reported that a fresh Workdeck-created OpenCode terminal claimed
there was no artifact skill/tool, tracing confirmed the UI persists runtime
`opencode` and that both local and SSH managed launch paths generate
per-generation config, instructions, and CLI. The generated config used
deprecated `plugin` and `skills.paths` forms; it was modernized to current
OpenCode v2.6.4 `plugins` and `skills` arrays. This is schema modernization:
legacy forms remain accepted, so the root cause and a live fix are not proven.
Live skill discovery remains unverified; the session may use an already-running
background service/config. A fresh generation after backend reload is needed
to confirm. Changed `apps/server/src/terminal/runtime-activity.ts`,
`apps/server/src/terminal/runtime-activity.test.ts`, and
`apps/server/src/terminal/remote-stream.test.ts`. These and prior
`TerminalPane` code/tests and Worklog edits remain uncommitted.

- Focused `runtime-activity.test.ts` and `remote-stream.test.ts` — **2 files, 6 passed**.
- Root ESLint on the three changed server files and bounded `git diff --check` — passed.

## 2026-12-29 — correction: OpenCode v2.6.4 skill schema and startup indexing

Correction to the preceding entry: the user's devbox and local OpenCode both
run `/home/ian/.opencode/bin/opencode` **v2.6.4**. Its exact bundled binary
schema uses plural `plugins` and `skills` as a string array, not
`skills.paths`. Installed SDK package declarations were stale/mismatched:
v1.19.5 declares the incompatible `plugin` + `skills.paths` shape, but is not
the user's target. Workdeck's generator, tests, and README now use the v2.6.4
array forms. Focused local/SSH tests — **2 files, 6 passed**; ESLint and
`git diff --check` — passed. Scoped reviewer found no gaps.

An isolated API check verified the effective config path and custom/project
skills. In the controlled startup test, a valid probe skill existed before
server start, with no subsequent file changes: `/api/skill` was empty
immediately after ready, then listed `OpenCode`, `Report`, `Browser`, and
`probe-skill` after 2 seconds, unchanged at 7 seconds. This indicates
asynchronous startup indexing, but the user's fresh Workdeck session has not
been re-verified after the corrected config; the root cause is not definitively
confirmed fixed. Evidence: `/tmp/opencode/skill-startup-index-2026-5vTCDd/`.
All code/docs changes remain uncommitted; unrelated pre-existing
`TerminalPane` clipboard changes are preserved.

## 2026-12-29 — follow-up: skill readiness and user-session status

The user asked whether there is a fix. No confirmed fix for the actual
user-session symptom was made. Workdeck's generator is correct for confirmed
local/devbox OpenCode v2.6.4 (`plugins` and `skills` arrays), and its tests
passed earlier, but this same array form was already present during the
reported fresh-session failure.

In isolated v2.6.4 testing, a valid pre-existing probe skill was absent
immediately after server readiness and listed after about 2 seconds, with no
file changes. No documented skill-index-ready event, CLI, or API was found;
`/api/skill` is a listing endpoint, not a readiness signal. Workdeck's TTY
launch path has no safe readiness gate, so no arbitrary sleep or terminal
output parsing should be added. The generated config separately includes an
`instructions` path to `integrations/opencode/artifact-instructions.md`,
intended as always-on guidance independent of skill indexing; delivery in the
user's live session is unverified.

No actual live session was touched, and no code change was made to eliminate
async indexing. The root cause of the exact first-prompt report remains
unconfirmed. Prior user `TerminalPane` and server/config changes are preserved
and remain uncommitted.

## 2026-12-29 — follow-up: isolate managed OpenCode launches

The user supplied local and SSH devbox screenshots showing managed OpenCode
reporting that Workdeck's artifact skill was unavailable. Both targets run
OpenCode v2.6.4, and the local generated config and skill files were present
and correct. A persistent local `opencode serve --service` was found on
`127.0.0.1:49374`; v2.6.4 TUI supports `--standalone`. Static code evidence
indicates a running service reads its own config environment at startup, so a
bare TUI can miss Workdeck's per-generation config. Workdeck-managed launches
now use `opencode --standalone`, preserving per-generation
`OPENCODE_CONFIG_DIR`; tests cover local and SSH launches, and the integration
README explains the isolation. This is a likely root-cause fix, not a confirmed
live fix: no fresh Workdeck session was verified, and no live session or service
was accessed or changed.

- Focused runtime-activity and remote-stream tests — **2 files, 6 passed**.
- ESLint on the three changed TypeScript files and `git diff --check` — passed.
  Initial `pnpm exec eslint` failed with an exec-format error; the direct
  installed ESLint entrypoint passed.
- Unrelated pre-existing `TerminalPane` clipboard changes remain intact.

## 2026-12-29 — confirmation: managed OpenCode skill visibility

The user confirmed that a fresh Workdeck OpenCode session can see the Workdeck
artifact skill after managed launch was changed to `opencode --standalone`.
This confirms live skill visibility only; actual artifact ZIP registration or
handoff was not exercised. The shared OpenCode service was not touched.

- Focused runtime-activity and remote-stream tests — **2 files, 6 passed**.
- ESLint and `git diff --check` — passed; reviewer found no gaps.
- Changes remain uncommitted. Pre-existing `TerminalPane` clipboard work is
  preserved.

## 2026-12-29 — follow-up: SSH host-key and clipboard diagnostics

Workdeck's host-key scanner uses `ssh-keyscan -p <port> -T 5 <hostname>`;
the executable is present. The stored devbox target matches `ssh -G`'s
effective `HostName` and `Port`, with no `ProxyJump` or `ProxyCommand`.
Repeated exact scans failed with exit 1 and zero parseable key lines. One
verbose attempt was non-reproducible; a final TCP check connected but received
a non-SSH greeting. This strongly indicates the saved host/port reaches a
non-SSH service or the wrong port, forwarding, or sshd listener—not a bad
password or key. The exact service cause is unknown.

The one-window remote clipboard test was not applied because the Workdeck SSH
attempt reset; no tmux settings or live sessions were changed. Local Workdeck
tmux reported `set-clipboard` external and `allow-passthrough` off. OpenCode's
exact OSC 52 wire encoding and browser behavior remain unverified. No code
 changes were made for this diagnostic.

## 2026-12-29 — SSH host-key diagnostic and reconnect-scan optimization

Workdeck and ThinkPad share the same Tailscale IP. Native direct
`ssh-keyscan -T 5 -p 22 devbox` returned exit 1 with zero keys; verbose output
reported `Connection closed by remote host`. A fresh SSH connection was reset
during probes. After the user obtained a devbox shell,
`sudo sshd -T | grep -Ei '^(persourcepenalties|maxstartups) '` reported
`maxstartups 10:30:100` and per-source penalties including `noauth:1`. A
temporary per-source noauth penalty is a strong explanation for the scan
failures, but is not confirmed by sshd logs.

Reconnect now skips keyscan only when both the persisted fingerprint and
managed `known_hosts` entry match. Strict host-key checking remains; new,
missing, mismatched, and changed-key paths still scan.

- `~/.config/opencode/scripts/opencode-bounded bash -lc 'pnpm --filter @workdeck/server exec vitest run src/ssh-harness/host-connections.test.ts'` — **24 passed**.
- `git diff --check` — passed.
- No sshd settings were changed and no further remote probes were run. Changes
  remain uncommitted.

## 2026-12-30 — confirmation: tmux passthrough for OpenCode clipboard

The user tested `allow-passthrough on` in only the OpenCode window for
`the-life-archives`; OpenCode copy/paste then worked. Durable tracked Workdeck
startup now sets `allow-passthrough on` for local and SSH-hosted per-project
tmux servers, including reused windows, and explicitly sets
`set-clipboard external` so remote clipboard reads remain disabled. This
affects only Workdeck project sockets, not unrelated host tmux. Although
`apps/server/data/tmux.conf` is ignored, the durable behavior is also in
tracked manager startup logic. No global tmux settings changed.

- `~/.config/opencode/scripts/opencode-bounded bash -lc 'pnpm --filter @workdeck/server exec vitest run src/terminal/manager.test.ts src/terminal/remote-stream.test.ts'` — **14 passed**.
- `git diff --check` — passed.
- `pnpm --filter @workdeck/server typecheck` — failed with Fastify typing errors in `apps/server/src/plugins/auth.ts` and `apps/server/src/terminal/stream.ts`, already observed in the earlier E2E/typecheck failure and not addressed by this change.
- Changes remain uncommitted.

## 2027-01-01 — v1.2.1 release verification

Release additions: bundled Noto Sans Mono fonts loaded before fit, observer
fallback/takeover, and notification event alignment.

- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs lint` — passed.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs typecheck` — passed.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs build` — passed with the existing large-chunk warning.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs test` — passed (**762 tests**: shared 85, database 16, web 373, server 269, scripts 19); jsdom canvas and environment-performance notices were printed.
- `~/.config/opencode/scripts/opencode-bounded git diff --check` — passed.
- No commit, tag, push, publication, or deployment had occurred at the time of this entry.

## 2027-01-02 — mobile terminal accessory toolbar redesign

Applied from base `7b10b8e30857` through final HEAD
`e0a72d6fccbb118f50b008c8db3983509f980d3e` in this order:
`cbf81d146c2f6d58e4d580c27eb9b8e2b36a6da9`,
`02ab9c9154ebac46728d81073c293056afbcd5ca`,
`fe337efed046519c3ea8253d6df2ce800d280956`,
`346a239bb2865dc6359c870a67cf6ee995858bf0`,
`c3a4adbdceaa3663b8286d2e5b504e1630142283`,
`da5606e6b7a9ff2139a25f1549660c9d89861b70`,
`4ed70e68db2b67ba3d843bbcb224297527d00516`,
`1d6bd9d7385f5eace7c190c78b9dec39648773de`,
`e0a72d6fccbb118f50b008c8db3983509f980d3e`.

The existing accessory bar is in `TerminalPaneSection.tsx`; input flows through
`TerminalInputHandle` in `TerminalPane.tsx` to the active writer PTY over a
binary WebSocket. Existing browser viewport integration uses `VisualViewport`
and `FitAddon`. The supplied implementation context planned minimal snippet
persistence in localStorage; there was no prior local snippet-persistence
precedent.

- Final combined verification passed with
  `~/.config/opencode/scripts/opencode-bounded bash /tmp/opencode/workdeck-mt-wire-verify.sh`
  in integration worktree
  `/home/yaniverse/Projects/workdeck/.git/worktrees/mt-wire-0c134918`.
  The verifier created a local task-run-state directory and ran
  `pnpm install --frozen-lockfile`, then:
  - `pnpm -r typecheck` — all packages passed.
  - `pnpm lint` (`eslint .`) — passed.
  - `pnpm -r build` — passed.
  - `pnpm test` — passed: shared 85, database 16, web 391, server 269,
    scripts 19 (**780 total**).
  - `pnpm --filter @workdeck/web test` — passed (**26 files, 391 tests**).
  - `pnpm test:e2e` — passed (**4**); dynamically selected
    `WORKDECK_TEST_SERVER_PORT` and `WORKDECK_TEST_WEB_PORT` because defaults
    were occupied.
  - `pnpm test:visual` — **20 passed, 2 skipped**.
- Focused results supplied: terminal input **43 passed + typecheck**; panels
  **4 passed + typecheck**; toolbar **6 passed + typecheck**; final wire
  **22 passed + web typecheck**; regression rerun **110 focused passed**;
  final web suite **391 passed**. Existing helper test files are
  `TerminalPaneSection.test.tsx` and `TerminalPane.test.tsx`.
- Verification script: `/tmp/opencode/workdeck-mt-wire-verify.sh`.
  Integration log: `.git/worktrees/mt-wire-0c134918/opencode-verify.log`.
- Limits and evidence: e2e used browser emulation, with default viewport
  **390×844**. The requested widths **320, 375, 402, 430, and 768** and live
  interactions with Claude Code, OpenCode, tmux, Vim, Nano, and SSH were not
  individually tested. Two visual reference comparisons were skipped. No
  mobile screenshots were captured. Physical iOS Safari is unavailable, so
  physical-device clipboard fallback and iOS Safari behavior remain unverified.

## 2027-01-01 — notification activity-event alignment

Notification `.activity-event` is now full-width, left-aligned, and top-aligned,
restoring the approved v1.2 visual hierarchy while retaining artifact wrapping
and the scrollable feed.

- `~/.config/opencode/scripts/opencode-bounded pnpm exec vitest run src/views/workspace/ActivityDrawer.test.tsx` — failed with Exec format error; equivalent `~/.config/opencode/scripts/opencode-bounded node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs exec vitest run src/views/workspace/ActivityDrawer.test.tsx` — passed (**9 tests**).
- `~/.config/opencode/scripts/opencode-bounded pnpm run typecheck` — failed with Exec format error; equivalent `~/.config/opencode/scripts/opencode-bounded node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs run typecheck` — passed.
- Changes remain uncommitted.

## 2026-12-30 — mobile terminal touch scrolling

Added native touch scrolling for mobile terminal scrollback, assuming scrolling
inside the focused mobile terminal rather than making the fixed page/body
scroll. The behavior is mobile-only and scoped to
`.workspace.mobile-terminal .wd-term-host .xterm-viewport`; desktop, other
panes, and immutable `design/reference/v1.1` CSS remain unchanged.

- `~/.config/opencode/scripts/opencode-bounded node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/web test -- src/pwa/pwaAssets.test.ts` — **passed** (25 files, 355 tests). The regular pnpm launcher is broken; the Node invocation was used.
- `git diff --check` — passed.
- No real-device/native-touch behavior was tested. Changes remain uncommitted.

## 2026-12-30 — follow-up: mobile OpenCode conversation swipe

The xterm viewport has no scroll range while OpenCode's alternate-screen TUI is
active, so native overflow cannot scroll its conversation. Mobile OpenCode
vertical swipes now send PageDown/PageUp to the TUI (with a bounded number of
page steps based on swipe distance); horizontal gestures are not intercepted.
The `touch-action: none` override is limited to the focused mobile OpenCode
terminal. Mobile shell terminals retain native vertical scroll behavior, and
desktop behavior is unchanged. Added tests for both swipe directions and
runtime/viewport scoping.

- `~/.config/opencode/scripts/opencode-bounded node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/web test -- src/terminal/TerminalPane.test.tsx` — **25 files, 357 tests passed**.
- `~/.config/opencode/scripts/opencode-bounded node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/web typecheck` — passed.
- `git diff --check` — passed.
- The user reports that mobile native swipe scrolling works beautifully; the browser/device was not specified. The earlier Firefox/Floorp emulation showed no xterm viewport overflow. Changes remain uncommitted.

## 2026-12-30 — change: new terminal font default to 12px

New terminals now default to 12px in the API and SQLite schema. Added
`0003_terminal_font_default_12.sql` to update the database column default while
preserving existing terminal font sizes. Existing terminals and user-selected
sizes are not rewritten.

- `~/.config/opencode/scripts/opencode-bounded node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/database exec vitest run src/schema.test.ts` — **14 passed**.
- `~/.config/opencode/scripts/opencode-bounded node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/server exec vitest run src/api.integration.test.ts -t "creates a root/shell terminal as a 202 Operation without spawning a process"` — **1 passed, 39 skipped**.
- Database typecheck and ESLint on the four changed TypeScript files passed.
- Drizzle migration generation failed with `Please install latest version of drizzle-orm`; the migration was added manually and validated by the schema migration test.
- `git diff --check` — passed.

## 2026-12-30 — v1.0.0 release-candidate verification

Prepared the local v1.0.0 candidate with GPL-3.0-only licensing, release notes,
the current product status in README, and the 12px new-terminal default. Also
fixed stale runtime/artifact test expectations and made full-stack test ports
overrideable so release checks can run without stopping an existing dev server.
These local checks completed before the candidate was committed or pushed; the
remote publication state is recorded below.

- `pnpm lint` — passed.
- `pnpm typecheck` — passed.
- `pnpm build` — passed; Vite reports the existing 864.99 kB minified web chunk
  warning.
- `pnpm test` — passed, **744 tests** total: shared 85, database 16, web 357,
  server 267, scripts 19.
- `WORKDECK_TEST_SERVER_PORT=8789 WORKDECK_TEST_WEB_PORT=5189 pnpm test:e2e`
  — **4 passed**, including real SSH and mobile/PWA flows.
- `RUN_VISUAL=1 WORKDECK_TEST_SERVER_PORT=8789 WORKDECK_TEST_WEB_PORT=5189 pnpm exec playwright test --config tests/visual/playwright.config.ts compare`
  — **2 passed**, desktop and mobile.
- `sha256sum -c verification/SHA256SUMS` from each of
  `design/reference/v1.1` and `design/reference/v1.2` — **16/16 passed** in each.
- `cmp LICENSE /usr/share/licenses/spdx/GPL-3.0-only.txt` and
  `git diff --check` — passed.
- The first default-port E2E attempt was blocked by the existing Vite process
  on port 5173. It was left running; the tests passed using the isolated ports
  above. E2E also exposed stale assertions for the 12px default, removed mobile
  Paste helper, and duplicate restart action; those assertions were corrected.
- Pattern-based scan of reachable Git history and current non-ignored files
  found no recognizable provider token/JWT or production credential. It found
  the documented test-only localhost self-signed certificate fixture in
  `apps/server/src/plugins/push.test.ts`. `gitleaks`/`trufflehog` were not
  installed, so this was not a formal scanner run.
- `gh repo view Syyan7979/workdeck --json nameWithOwner,isPrivate,visibility,defaultBranchRef,url`
  confirmed the repository was private before the push; at that point local
  `main` was 22 commits ahead of `origin/main`, with no release tag.
- G6 deployment acceptance remains unverified and is not claimed complete.

The candidate was then committed and pushed privately as `2ec4726`. Its first
GitHub Actions run failed before dependency installation: `pnpm/action-setup@v4`
received `version: 12` while `package.json` pins `pnpm@12.18.0`. The workflow now
uses the exact `12.18.0` pin. The follow-up run (`52618911626`) passed setup,
install, lint, typecheck, and build, but the server suite had one environment-
dependent failure: the runtime-persistence API test assumed Claude/OpenCode
were installed on the runner. It now uses isolated HOME/PATH and temporary
executable stubs; its focused local rerun passed:

- `pnpm --filter @workdeck/server exec vitest run src/api.integration.test.ts -t 'persists selected runtime and custom startup command in the 202 Terminal result'`
  — **1 passed, 39 skipped**.

The hermetic test change was committed as `ee33d3d` and pushed while the
repository remained private.
`gh run watch 52619785539 -R Syyan7979/workdeck --exit-status` — **passed** on
`ee33d3d`: setup, install, lint, typecheck, build,
and tests all passed. GitHub emitted a non-blocking Node.js 20 deprecation
warning for the current v4 actions. No release tag or visibility change had
been made at the time of this entry.

## 2026-12-30 — OpenCode managed launch preserves user configuration

The user reported that OpenCode started directly as a Workdeck runtime did not
load their parallel orchestrator, while launching OpenCode from a Workdeck shell
did. Reproduced this against the installed OpenCode v2.6.4: the managed launch's
per-generation `OPENCODE_CONFIG_DIR` caused a standalone server to see the
Workdeck config without the user's global default agent and agent definitions.
Using the generation config as an `OPENCODE_CONFIG` overlay (and clearing an
inherited `OPENCODE_CONFIG_DIR` for that invocation) preserved the global agent
and plugins. Also moved Workdeck's activity plugin into a local plugin
directory; v2.6.4 skips a configured path to a single plugin file.

The generated local/SSH launch now keeps `--standalone` but adds the Workdeck
config with `OPENCODE_CONFIG`, preserving normal global and project config
discovery. The artifact skill/instructions and activity plugin remain
generation-scoped. No global OpenCode config files or the shared service are
modified.

- `pnpm --filter @workdeck/server exec vitest run src/terminal/runtime-activity.test.ts src/terminal/remote-stream.test.ts`
  — **2 files, 6 passed**.
- `pnpm lint` — passed.
- `pnpm typecheck` — passed.
- `pnpm test` — **744 passed**: shared 85, database 16, web 357, server 267,
  scripts 19.
- The initial OpenCode v2.6.4 debug probe confirmed the user config overlay and
  local plugin-directory discovery, but did not verify plugin initialization.
  The later TUI `/plugins` detail showed that the legacy function export was
  rejected by V2; the earlier check was discovery/config evidence only.
- The adapter now exports a V2 `id`/`setup` definition, subscribes to the
  supported execution and permission events, uses the V2 session lookup, and
  aborts its event stream during cleanup. Root sessions omit `parentID` in V2;
  child or malformed/unknown sessions are suppressed. Added coverage for
  foreground mapping, child/unknown scope, and invalid spool configuration.
- The Artifacts drawer now sorts by registered date, name, size, or type in
  either direction (newest first by default). The row filename button overrides
  the base no-wrap button rule so long names do not reach the download control.
- `~/.config/opencode/scripts/opencode-bounded node --test integrations/opencode/plugin.test.js`
  — **2 passed**.
- `~/.config/opencode/scripts/opencode-bounded sh -c 'pnpm lint'` — passed.
- `~/.config/opencode/scripts/opencode-bounded sh -c 'pnpm typecheck'` — passed.
- `~/.config/opencode/scripts/opencode-bounded sh -c 'pnpm test'` — **745
  passed**: shared 85, database 16, web 358, server 267, scripts 19.
- `~/.config/opencode/scripts/opencode-bounded sh -c 'pnpm build'` — passed;
  Vite reports the existing large-chunk warning (865.95 kB minified).
- `~/.config/opencode/scripts/opencode-bounded sh -c 'WORKDECK_TEST_SERVER_PORT=8789 WORKDECK_TEST_WEB_PORT=5189 pnpm test:e2e'`
  — **4 passed**, including real SSH and mobile/PWA flows.
- OpenCode v2.6.4 `opencode debug agents --standalone --print-logs` with a
  temporary config and generated local plugin directory — exited successfully;
  loader logs contained no V1 export-shape error. This checks plugin startup,
  not live event delivery or an interactive parallel task.
- Playwright Chromium layout smoke at a 503 px viewport with a long unbroken
  filename — passed; computed `white-space` was `normal`, the filename occupied
  113 px vertically, and its right edge remained left of the download control.
- `~/.config/opencode/scripts/opencode-bounded sh -c 'gh run watch 52629199790 --repo Syyan7979/workdeck --exit-status'`
  — passed on commit `4c9ff6c` in 1m18s. GitHub Actions emitted only the
  non-blocking Node.js 20 deprecation annotation for the current v4 actions.
- The fresh Workdeck-managed TUI, live spool delivery, and real parallel task
  remain unverified. G6 deployment acceptance remains unverified.
- `git diff --check` — passed.

## 2026-12-30 — follow-up: mobile terminal scroll performance and Home navigation

In `apps/web/src/terminal/TerminalPane.tsx` and
`apps/web/src/terminal/TerminalPane.test.tsx`, scroll events no longer trigger
repeated terminal fit/sendResize work; viewport resize still updates sizing.
In `apps/web/src/views/workspace/WorkspacePage.tsx` and
`apps/web/src/views/workspace/WorkspacePage.test.tsx`, Home now navigates
directly to `/`; the mobile subheader still returns to the project's terminal
list.

- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/web exec vitest run src/views/workspace/WorkspacePage.test.tsx src/terminal/TerminalPane.test.tsx src/pwa/pwaAssets.test.ts` — passed, **3 files / 126 tests**.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/web typecheck` — passed.
- No commit.

## 2026-12-31 — v1.1.3 release verification

Release notes cover mobile terminal Paste. Fixed the stale
`WorkspacePage` helper-button assertion to include **Paste**.

- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs lint` — passed.
- The same bounded pnpm invocation with `typecheck` — passed.
- The same bounded pnpm invocation with `build` — passed with the existing large-chunk warning.
- The same bounded pnpm invocation with `test` initially failed on the stale helper-button assertion; after the fix, full repo tests passed: web **25 files / 361 tests**, server **30 / 267**, shared **5 / 85**, database **2 / 16**, scripts **19 passed**.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/web test -- src/views/workspace/WorkspacePage.test.tsx src/views/workspace/TerminalPaneSection.test.tsx src/terminal/TerminalPane.test.tsx` — passed (**25 files / 361 tests**).
- `~/.config/opencode/scripts/opencode-bounded git diff --check` — passed.
- No commit, tag, push, publication, or deployment had occurred at the time of this entry.

## 2027-01-01 — observe-mode recovery after writer conflict

On `WRITER_CONFLICT`, the client automatically requests a fresh observe-mode
ticket. The second client remains read-only across reconnects, blocks terminal
and helper input, continues displaying output, and never takes over the
existing writer.

- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/web exec vitest run src/terminal/TerminalPane.test.tsx` — passed (**35 tests**).
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs test` — passed (**shared 85, database 16, web 371, server 269, scripts 19**).
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs typecheck` — passed.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs lint` — passed.
- Changes remain uncommitted.

## 2026-12-31 — bundled terminal font loading

xterm now uses bundled Noto Sans Mono regular and bold WOFF faces, with the
Apache-2.0 license included. The terminal awaits `document.fonts.load()` before
its first FitAddon sizing. No browser or device validation was performed.

- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/web exec vitest run src/terminal/TerminalPane.test.tsx src/pwa/pwaAssets.test.ts` — passed (**2 files / 43 tests**).
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs test` — initially failed in unrelated server SSH tests (timeouts, unexpected 202 vs 503, and scripts interrupted); standalone rerun of the same command passed: shared **85**, database **16**, web **370**, server **269**, scripts **19** (**759 total**).
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs typecheck` — passed.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs lint` — passed.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs build` — passed with the existing large-chunk warning.
- Changes remain uncommitted.

## 2026-12-31 — follow-up: mobile terminal paging and paste paths

Mobile swipe paging now follows xterm 6 active-buffer mode: the alternate
buffer uses bounded PageUp/PageDown for any runtime, while the normal buffer
retains native scrollback. Paste helper and native mobile paste paths are
covered across shell, Claude, and OpenCode.

- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/web exec vitest run src/terminal/TerminalPane.test.tsx src/pwa/pwaAssets.test.ts src/views/workspace/TerminalPaneSection.test.tsx` — passed (**3 files, 50 tests**).
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs test` — full workspace passed.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs typecheck` — passed.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs lint` — passed.
- Changes are uncommitted.

## 2026-12-31 — v1.1.4 release verification

Updated `README.md` and `CHANGELOG.md` for mobile alternate-buffer paging
across runtimes and cross-runtime paste.

- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs lint` — passed.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs typecheck` — passed.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs build` — passed with the existing large-chunk warning.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs test` — passed (**750 tests**); jsdom canvas notices and the Vitest environment-performance note were printed.
- `~/.config/opencode/scripts/opencode-bounded git diff --check` — passed.
- No commit, tag, push, publication, or deployment had occurred at the time of this entry.

## 2026-12-31 — project deep-link reload fallback

The screenshot issue came from frontend `/projects/:id` deep links reaching
Fastify on reload, which had no history fallback. Added a GET-only SPA fallback
when the built web dist is available; it excludes API routes, WebSocket
upgrades, and missing assets.

- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/server exec vitest run src/app.test.ts` — passed (**3 tests**).
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs test` — passed.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs typecheck` — passed.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/server test` — timed out in unrelated SSH tests.
- Changes remain uncommitted.

## 2026-12-31 — mobile viewport, paste, and terminal sizing

The mobile predicate is now ≤680px or coarse pointer with height ≤600px across
workspace, terminal gestures, and CSS. Paste reads stay directly inside the tap
gesture with pending/duplicate protection and accessible errors. The terminal
host/xterm is constrained to pane width; `original.css` is unchanged. Real
device/browser behavior was not tested; verification was automated Vitest/jsdom
only.

- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/web exec vitest run src/terminal/TerminalPane.test.tsx src/views/workspace/WorkspacePage.test.tsx src/views/workspace/TerminalPaneSection.test.tsx src/pwa/pwaAssets.test.ts` — passed (**4 files, 141 tests**).
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs test` — passed (including **366 web tests**).
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs typecheck` — passed.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs lint` — passed.
- `git diff --check && git diff --stat -- apps/web/src/mobileViewport.ts apps/web/src/terminal/TerminalPane.tsx apps/web/src/terminal/TerminalPane.test.tsx apps/web/src/views/workspace/WorkspacePage.tsx apps/web/src/views/workspace/WorkspacePage.test.tsx apps/web/src/views/workspace/TerminalPaneSection.tsx apps/web/src/views/workspace/TerminalPaneSection.test.tsx apps/web/src/styles/app.css apps/web/src/pwa/pwaAssets.test.ts && git diff -- apps/web/src/mobileViewport.ts apps/web/src/terminal/TerminalPane.tsx apps/web/src/views/workspace/TerminalPaneSection.tsx apps/web/src/styles/app.css` — passed.
- All changes remain uncommitted.

## 2026-12-31 — mobile coarse-pointer breakpoint clarification

Coarse-pointer devices up to **1200 CSS px** wide count as mobile, covering
11-inch iPad landscape at about 1180–1194px; the 1366px coarse-pointer
13-inch example remains desktop. Widths **≤680px** remain mobile regardless.
`original.css` is unchanged. Tests simulate viewport and pointer media queries;
no real iPad was tested.

- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/web exec vitest run src/terminal/TerminalPane.test.tsx src/views/workspace/WorkspacePage.test.tsx src/pwa/pwaAssets.test.ts` — passed (**3 files / 129 tests**).
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs test` — first hit a concurrent server integration test timeout and scripts tests were interrupted; later standalone run passed.
- Same bounded pnpm invocation with `typecheck` — initially failed during the concurrent run on test-only TypeScript narrowing; passed after the fix.
- Same bounded pnpm invocation with `lint` — passed on rerun.
- Changes remain uncommitted.

## 2026-12-31 — v1.2.0 release verification

Bundled the project deep-link fallback and landscape/iPad mobile viewport,
terminal scrolling, paste, and width fixes; updated the release docs. Physical
tablet/browser behavior remains unverified.

- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs lint` — passed.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs typecheck` — passed.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs build` — passed with the existing large-chunk warning.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs test` — passed (**756 tests**); jsdom canvas notices and the Vitest environment-performance note were printed.
- `~/.config/opencode/scripts/opencode-bounded git diff --check` — passed.
- No commit, tag, push, publication, or deployment had occurred at the time of this entry.

## 2027-01-01 — terminal writer takeover

Observers have an accessible **Take over** control. It requests a fresh write
ticket with `takeover: true`; input remains blocked until `ready`. On success,
the prior writer is demoted via `writer-revoked`. On failure, the observer
stays read-only and sees an error.

- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/web exec vitest run src/terminal/TerminalPane.test.tsx` — passed (**37 tests**).
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs test` — initially failed on a server integration timeout during concurrent checks; passed on rerun.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs typecheck` — passed.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs lint` — passed.
- Changes remain uncommitted.


## 2027-01-01 — generation-specific artifact CLI instructions

Claude's artifact instructions/skill now use `{{WORKDECK_ARTIFACT_CLI}}`,
rendered by runtime-activity into the generation-specific absolute executable.
Token scope and security are unchanged.

- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/server exec vitest run src/terminal/runtime-activity.test.ts` — passed (**2 tests**).
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs test` — passed (all workspace suites).
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs typecheck` — passed.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs lint` — passed.
- `git diff --check` — passed.
- Changes remain uncommitted.

## 2027-01-01 — SSH terminal connection gating

SSH-backed terminal actions now require the host to be `connected` and
`workdeckAccessEnabled`. Host lists remain visible with guidance; per-terminal
reconnect is removed, with the host header remaining the reconnect entry point.
Local hosts are unaffected.

- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/web exec vitest run src/views/workspace/WorkspacePage.test.tsx src/terminal/TerminalPane.test.tsx` — passed (**131 tests**).
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs test` — passed (all workspace suites).
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs typecheck` — passed.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs lint` — passed.
- Changes remain uncommitted.

## 2027-01-01 — v1.2.2 release verification

Release additions: SSH terminal actions are gated on connected hosts with
Workdeck access enabled; Claude receives generation-scoped artifact CLI
instructions using the runtime-rendered absolute executable.

- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs lint` — passed.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs typecheck` — passed.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs build` — passed with the existing large-chunk warning.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs test` — passed (**767 tests**); jsdom canvas and environment-performance notices were printed.
- `~/.config/opencode/scripts/opencode-bounded git diff --check` — passed.
- No commit, tag, push, publication, or deployment had occurred at the time of this entry.

## 2027-01-02 — follow-up: browser-side terminal glyph fallbacks

Noto Sans Mono remains the primary terminal font. Bundled browser fallbacks
Noto Sans Symbols 2 and JetBrainsMono Nerd Font Mono with their OFL 1.1
license/source files. Representative standard TUI symbols and U+E0A0/U+E0B0
were render-tested; arbitrary PUA glyphs are not guaranteed. Apostrophe
browser rendering was also checked. No server install, deployment, or version
change occurred; changes remain uncommitted.

- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs` — full `test`, `typecheck`, `lint`, and `build` passed; test suite had no failures.
- `WORKDECK_TEST_SERVER_PORT=18880 WORKDECK_TEST_WEB_PORT=15175 ~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs test:e2e tests/e2e/g1-terminal.spec.ts` — passed (**3 tests**). Earlier attempt on ports 18879/15174 timed out during terminal echo; rerun passed.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/web exec vitest run src/pwa/pwaAssets.test.ts` — passed (**11 tests**) after attribution.

## 2027-01-02 — follow-up: final first-render TUI sizing

First-render sizing now waits for two consecutive equal, nonzero host sizes,
observes both host and parent geometry, and applies the final resize after fit
and socket readiness. The desktop Playwright assertion was strengthened after
review to compare the terminal grid against measured host/cell geometry before
viewport resize. Reviewer found no remaining gaps. Changes remain uncommitted,
unreleased, and undeployed.

- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs --filter @workdeck/web exec vitest run src/terminal/TerminalPane.test.tsx -t "waits through interim visible geometry"` — passed (**1 targeted test**).
- `WORKDECK_TEST_SERVER_PORT=18788 WORKDECK_TEST_WEB_PORT=15174 ~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs test:e2e --grep "login → wizard → workspace"` — passed (**1 E2E test**); a prior broader run passed **4 tests**, including the mobile suite.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs test` — passed (**799 tests plus 19 script tests**).
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs typecheck` — passed.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs lint` — passed.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs build` — passed. Warnings: jsdom canvas `getContext()` / performance notices and a **879.53 kB** Vite chunk exceeding **500 kB**; no failures.

## 2027-01-02 — follow-up: mobile terminal width/grid

At **390×844**, no outer CSS offset was found: workspace, pane, wrapper, and
host all measured left **0** / right **390**, and document/body were **390px**.
The client xterm fit path reserved **14px** despite the measured overlay
scrollbar being **0px**, producing **53** columns instead of **55**. Fix now
uses measured host/padding/actual scrollbar width. Final test measured **390px**
usable width and **55** xterm columns; real PTY `stty size` matched. Full-width
mobile behavior is retained. No physical-device validation; changes remain
uncommitted, unreleased, and undeployed. Reviewer confirmed no remaining gaps.

- `WORKDECK_TEST_SERVER_PORT=18787 WORKDECK_TEST_WEB_PORT=15173 ~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs test:e2e tests/e2e/g5-mobile-pwa.spec.ts` — passed (**1 test**).
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs test` — passed (**shared 85, database 16, web 394, server 269; scripts 19**).
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs typecheck` — passed.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs lint` — passed.
- `~/.config/opencode/scripts/opencode-bounded /usr/bin/node /home/yaniverse/.local/lib/node_modules/pnpm/bin/pnpm.mjs build` — passed. Warnings: jsdom canvas `getContext()` / performance advisory and a **879.94 kB** Vite chunk exceeding **500 kB**; no failures.
- `git diff --check` — passed.
