# Testing

## Standing checks (G0)

| Check | Command | Scope |
|---|---|---|
| Reference integrity | `cd design/reference/v1.1 && sha256sum -c verification/SHA256SUMS`; `cd design/reference/v1.2 && sha256sum -c verification/SHA256SUMS` | Historical and active reference manifests pass |
| Lint | `pnpm lint` | ESLint (flat config) across apps/packages/tests |
| Types | `pnpm typecheck` | `tsc --noEmit` per workspace package (strict, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`) |
| Build | `pnpm build` | shared → server/database/web |
| Unit/integration | `pnpm test` | vitest run: server health endpoint (via `fastify.inject`), database SQLite pragmas (WAL on file-backed DB; foreign_keys/busy_timeout in-memory) |
| Visual baseline | `pnpm exec playwright install chromium && pnpm test:visual` | reference landing captured at **1440×810** and **390×844** into `tests/visual/baseline/` — the immutable comparison images for later gates |

CI runs lint/typecheck/build/vitest on Node 26 on push/PR to main. The Playwright visual baseline runs locally for now (noted in `.github/workflows/ci.yml`); the e2e suite joins CI once the interactive gates need it.

## Per-gate growth

The matrices in `docs/ROADMAP.md` are the acceptance contract: terminal/tmux behavior and security in G1+, lifecycle and reconciliation in G2, SSH/Git/worktrees in G3, runtime activity in G4, artifacts in G4A, mobile/PWA in G5, deployment/failure/backup in G6. Security tests are baseline from G1 onward, not postponed to G6. Every gate reports exact commands and actual outcomes in `docs/WORKLOG.md`; nothing untested is claimed.
