# Deployment

Status: **G0 — local development only.** The deployment target below is the plan of record (docs/DECISIONS.md D3); it is not yet exercised end-to-end and will be validated with a failure matrix at G6.

## Now (G0)

- `pnpm dev:server` — Fastify on `127.0.0.1:8787` (tsx watch). Configuration via `.env` (see `.env.example`).
- `pnpm dev:web` — Vite on port 5173, proxying `/api` and `/terminal-stream` to the server (development only; production is same-origin).
- `pnpm build` then `node apps/server/dist/index.js` serves the built web app from `apps/web/dist` on the single origin when that directory exists.
- SQLite database defaults to `./data/workdeck.sqlite` (`WORKDECK_DB_PATH` / `WORKDECK_DATA_DIR`).

## Target (G6)

- One same-origin Node.js service: API + WSS + static assets. Native **systemd** unit first: dedicated non-root service account, limited filesystem scope, unit hardening and graceful shutdown; `Restart=on-failure` with truthful status reporting.
- Remote access exclusively through the user's private tailnet; TLS (HTTPS/WSS) terminates at the reverse proxy; the Node service stays on loopback or tailnet-only bind. No public bind by default.
- Docker/Compose packaging deferred to G6 and only after native PTY validation on the target host.
- Operations: SQLite online backup + tested restore, migration runbook, monitoring/structured logs (identifiers and durations only), recovery for host reboot/tmux crash documented before acceptance.
