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
