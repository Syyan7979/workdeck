# Decision records

Implementation decisions settled during G0. Each later gate appends its own records; nothing here is changed silently — material changes are surfaced to the owner per `AGENTS.md`.

## D1 — Authentication: single-user local login

Chosen: **single-user local login**. The operator sets an initial password on first run only (`WORKDECK_INITIAL_PASSWORD`); the server hashes it with argon2 and never stores or logs the plaintext. Sessions are cookie-based: `Secure`, `HttpOnly`, `SameSite=Lax`; state-changing requests carry CSRF protection via `@fastify/csrf-protection`; WebSocket connections and mutations are gated on strict `Origin` checks; terminal attach uses short-lived one-use tickets (G1). Authentication is mandatory from the first real terminal; there are no anonymous interfaces.

Alternative documented: **trusted reverse-proxy identity** (the proxy authenticates and forwards a trusted identity header; Workdeck trusts only the proxy). This remains the fallback if local login proves awkward under the tailnet topology, and will be revisited at G6 together with the Tailscale/HTTPS deployment. Not chosen now because local login keeps the service self-contained and testable before any proxy exists.

## D2 — Pinned stack

All versions below were verified against the npm registry on 2026-12-19, and the native modules were verified against Node v26.13.0: better-sqlite3 13.2.0 ships prebuilt binaries (no install script needed) and was load-tested (pragmas) in its Vitest suite; argon2 0.45.3 runs an approved `node-gyp-build` install script (`allowBuilds` in pnpm-workspace.yaml) and was load-tested with a real hash/verify roundtrip. Versions are centralized in the pnpm catalog (`pnpm-workspace.yaml`) so every package references `catalog:` and the lockfile is the truth — see D6.

| Package | Version |
|---|---|
| react / react-dom | 19.3.1 |
| react-router | 8.5.5 (G2) |
| vite | 8.4.4 |
| @vitejs/plugin-react | 6.3.1 |
| **typescript** | **6.0.3 — see resolution note** |
| zustand | 5.1.0 (G2) |
| @tanstack/react-query | 5.108.9 (G2) |
| @xterm/xterm | 6.0.0 (G1) |
| @xterm/addon-fit | 0.11.0 (G1) |
| fastify | 5.12.10 |
| @fastify/websocket | 11.3.8 (G1) |
| @fastify/cookie | 11.1.6 |
| @fastify/csrf-protection | 8.0.2 (G1) |
| @fastify/static | 11.0.0 |
| @fastify/rate-limit | 11.3.0 (G1+) |
| better-sqlite3 | 13.2.0 |
| drizzle-orm / drizzle-kit | 0.45.4 / 0.31.11 |
| node-pty | 1.1.0 (G1) |
| zod | 4.6.7 (G1+) |
| argon2 | 0.45.3 (G1) |
| archiver | 8.0.0 (G4A) |
| dotenv | 18.0.10 |
| pino | 10.4.0 |
| eslint | 10.17.0 |
| typescript-eslint | 8.76.0 |
| prettier | 3.10.3 |
| vitest | 5.1.2 |
| @playwright/test | 1.66.1 |
| tsx | 4.23.16 |

**TypeScript resolution (actual, not guessed):** the surveyed pin was typescript 7.1.2 (npm `latest`), but typescript-eslint 8.76.0 declares a peer range of `>=4.8.4 <6.1.0`, which excludes TypeScript 7.x. Per the standing rule — pin the newest TypeScript that ALL tools support — the workspace pins **typescript 6.0.3** (the newest stable release inside every tool's supported range: 6.0.2/6.0.3 exist, 6.0.3 is newest; no 6.1.x stable is available). This is applied consistently through the catalog so every package uses the same compiler. No other peer conflicts were found among the pinned set (vitest 5.1.2, drizzle-kit 0.31.11, @playwright/test 1.66.1, @vitejs/plugin-react 6.3.1 and the Fastify plugins declare no conflicting TypeScript/Node ranges; vite 8.4.4 requires Node ≥22.12 and better-sqlite3 13.2.0 requires Node ≥22, both satisfied by Node 26).

Supporting packages added alongside the pinned set (not design decisions, recorded for completeness): @eslint/js 10.0.1 (flat-config base), @types/node 26.6.12, @types/react 19.3.4, @types/react-dom 19.3.0, @types/better-sqlite3 9.6.0 (better-sqlite3 13.2.0 ships no bundled TypeScript declarations). pnpm 12 additionally auto-added a `minimumReleaseAgeExclude` entry for the @playwright/test 1.66.1 pins (its supply-chain release-age gate) and an `allowBuilds` approval for argon2/esbuild install scripts; both live in `pnpm-workspace.yaml`.

**Deferred to G5** (surveyed, to add at G5 with verification at that time): vite-plugin-pwa 2.0.0, web-push 4.0.0.

**G5 implementation note (2026-12-19):** `web-push` **4.0.0** was added as a catalog/server dependency and its encryption/VAPID request path was verified against a local self-signed HTTPS endpoint (see `docs/WORKLOG.md`, G5). `vite-plugin-pwa` **2.0.0** was not added; the PWA manifest/icons and service worker were implemented/registered manually instead, with verification evidence recorded in the G5 worklog entry (manifest/service-worker checks in unit and 390×844 Chromium e2e runs). Real external push-service delivery and OS/browser notification display remain unverified as noted there.

## D3 — Same-origin single service, native systemd first

One Node.js service serves the API, WebSocket streams and static assets on a single origin. The native Linux deployment (systemd unit, non-root dedicated service account) is the primary target; Docker/Compose packaging is deferred to G6 and only after native PTY validation. Remote access goes through the user's private tailnet with HTTPS/WSS at the reverse proxy — the Node service itself binds loopback by default (`WORKDECK_BIND=127.0.0.1`).

## D4 — Streaming ZIP via archiver

Artifact bulk downloads use archiver (8.0.0 at G4A) writing straight to the HTTP response — no full-file buffering anywhere in the chain. This replaces the prototype's in-memory ZIP generator, which must not be reproduced. Bounded streaming, collision-safe entry names, multi-file validation before the response starts, and abort-on-transfer-failure semantics per docs/API-CONTRACTS.md.

## D5 — No silent `git fetch`

Branch search and base-ref selection expose only refs already known locally on the target (local heads plus already-stored remote-tracking refs). Workdeck never runs `git fetch` implicitly. Refreshing refs is an explicit user action in a real terminal, keeping the worktree planner honest about what exists on the target and avoiding surprise network operations.

## D6 — pnpm catalog centralizes versions

All dependency versions live in the `catalog:` section of `pnpm-workspace.yaml`; workspace package.jsons reference `catalog:` instead of repeating versions. One bump site, consistent versions across apps/packages, lockfile as the single source of truth for what is actually installed.

## G6 operational settings (2026-12-19)

G6 implementation choices for the deploy/reliability gate, appended per the policy at the top of this file; D1–D6 above are unchanged. The devbox deployment is paused by the user, so these describe implemented and locally verified settings, not a deployed system.

- **Scoped reverse-proxy trust.** The server honors `X-Forwarded-*` headers only from peers listed in `WORKDECK_TRUST_PROXY` (loopback address, tailnet IP, or CIDR list — never an unscoped `true` in the documented setup). `request.ip`/`protocol`/`host`, the HTTPS-aware SSE same-origin check, and per-client rate-limit identity all derive from forwarded headers only for those trusted sources, keeping spoofed-header and rate-limit-bypass attacks out while enabling the tailnet TLS front. Unset keeps the local-safe plain-HTTP loopback default.
- **Conditional Secure cookies.** Session, CSRF and logout-clear cookies are marked `Secure` when `WORKDECK_COOKIE_SECURE` is truthy (`true`/`1`/`yes`/`on`) or set to the HTTPS public origin (e.g. `https://workdeck.tail.ts.net`), fulfilling D1's Secure-cookie intent without breaking plain-HTTP local login; the tailnet HTTPS setup in docs/DEPLOYMENT.md §5 requires it.
- **Bounded graceful shutdown.** SIGTERM/SIGINT run `registerGracefulShutdown(app)`, draining connections/SSE/WS within `WORKDECK_SHUTDOWN_TIMEOUT_MS` (default `10000`, capped `60000`, invalid values fall back to the default; keep it below the unit's `TimeoutStopSec`). Clean drain exits 0; a failure or a hang past the bound exits 1 — truthful status, never a hung stop — so systemd restarts and host reboots report honestly.
- **Online SQLite backup/restore.** Backups use better-sqlite3's online `.backup()` (consistent snapshot without stopping the service) plus a SHA-256 checksum sidecar, exposed as `pnpm backup`/`pnpm restore` from the workspace root and the scripts package. Restore re-runs migrations, verifies integrity, removes stale WAL/SHM files, and atomically replaces the database file.
- **Native systemd + tailnet HTTPS front (per D3).** Hardened non-root systemd system/user units with a backup timer, a Caddy tailnet reverse-proxy sample (Tailscale Serve also documented), and DEPLOYMENT.md/RECOVERY.md runbooks covering the exact `WORKDECK_TRUST_PROXY`/`WORKDECK_COOKIE_SECURE`/`WORKDECK_SHUTDOWN_TIMEOUT_MS` values that prevent SSE 403s and non-Secure cookies. Compose packaging remains unnecessary for the native-first target.

## D7 — Explicit SSH host disconnect (2026-12-25)

An explicit Workdeck host Disconnect closes active Workdeck SSH terminal attachments
and blocks future host-backed work and probes until the user explicitly Connects.
It does not kill remote tmux sessions. Successful reconnect finalization re-enables
host access; generation changes invalidate stale attach tickets. The API contract is
recorded in `docs/API-CONTRACTS.md`. Implementation and verification evidence are in
`docs/WORKLOG.md` under 2026-12-25.
