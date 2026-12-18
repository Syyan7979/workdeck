# Worklog

## 2026-12-19 — G0: freeze & initialize (production skeleton)

**Handoff verification**

- Approved reference committed untouched at `e06841f` (design/reference/v1.1 only).
- `cd design/reference/v1.1 && sha256sum -c verification/SHA256SUMS` — **16/16 OK** (re-run this session).
- GitHub CLI auth reported as user `Syyan7979` in the orchestrating handoff session (recorded as reported; `gh` was intentionally not run in this implementation session, and no repo was created or pushed).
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

**Checks run in this session (actual outcomes)**

- `pnpm install` — OK (native modules present as prebuilds).
- `pnpm lint`, `pnpm typecheck`, `pnpm build` — see TESTING.md for the standing commands; results recorded in the gate report.
- `pnpm test` — vitest run across workspace (server health + database pragmas).
- `pnpm exec playwright install chromium` + visual baseline spec — reference served read-only via `python3 -m http.server`; both baseline PNGs captured, >10KB, committed.

**Known limitations (honest)**

- No auth, terminal, SSH, Git, artifacts or persistence beyond the DB connection factory — all by design for G0; nothing fakes them.
- The mobile visual baseline uses Playwright's Chromium at 390×844, not a physical device.
- CI omits the visual/e2e suites; they run locally for now (noted in ci.yml).
