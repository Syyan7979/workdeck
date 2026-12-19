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
