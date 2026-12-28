# Production technology stack — selected

The approved static artifact in frontend/ is an immutable reference, not production architecture. Implement from scratch in a new private GitHub repository. The production application is React + TypeScript and Fastify + TypeScript.

| Layer | Selection |
|---|---|
| UI | React, Vite, strict TypeScript, original CSS/tokens, React Router |
| UI and server state | Zustand, TanStack Query |
| Terminal | xterm.js + FitAddon, node-pty, tmux, native VT data |
| Backend | Node.js supported LTS, Fastify, WebSocket + SSE, OpenSSH and Git CLI |
| Persistence | SQLite + Drizzle ORM and migrations |
| Artifacts | Host filesystem, authenticated downloads and bounded streaming ZIP; metadata in SQLite; optional CLI registration and configured discovery roots |
| Mobile | Responsive PWA, manifest/service worker, Web Push/VAPID |
| Tooling | pnpm workspace, ESLint, Prettier, Vitest, Playwright, GitHub Actions |
| Deployment | Single same-origin Linux service, systemd, optional Docker/Compose after native PTY validation, private Tailscale with HTTPS |

Use apps/web, apps/server, packages/shared (schemas/types), packages/database (Drizzle schema and migrations), integrations/claude-code, integrations/opencode, scripts, tests, docs and design/reference/v1.2 (active; v1.1 is historical). Keep native deployment supported, use simple modular boundaries, no Redis/Postgres/Django/Next.js/Nx/Kubernetes or external storage or agent orchestration. Verify and pin actual supported dependency versions and CLI hook contracts before implementation; no unverified version claims. Use safe streaming ZIP library or a tested implementation in server (do not use prototype's in-memory ZIP generator in production).
