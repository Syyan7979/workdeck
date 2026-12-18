# Security baseline

Workdeck is, by design, remote code execution for the authorized owner: a browser-driven real terminal on the server host or an SSH target. The security posture accepts that power for one trusted user and hardens everything around it. This document states the G0 baseline; the full security matrix grows per gate (see `docs/ROADMAP.md` — session expiry, unauthorized IDs, origin/CSRF, ticket replay, path policy, escape-metadata injection, credential redaction are G1+ acceptance items).

## Threat model

- The **browser is untrusted** even on the private network; every request is authenticated and every ID is authorized server-side.
- Terminal output and terminal-controlled titles/links are untrusted text/VT bytes — never interpreted as HTML.
- Metadata (names, paths) is validated server-side against path traversal and shell injection; paths are enforced by target policy, never trusted from the client.

## G0 posture (implemented now)

- The server binds **127.0.0.1 only** by default (`WORKDECK_BIND`); no public bind, no anonymous endpoints; the single exposed route is `GET /api/v1/health`.
- No credentials, keystrokes or terminal output are stored or logged anywhere.
- SQLite lives under `data/` (gitignored) with WAL, foreign keys and a busy timeout; no sensitive columns exist yet.
- `.env` is gitignored; `.env.example` documents keys without values.

## G1+ commitments (per docs/DECISIONS.md D1 and docs/ARCHITECTURE.md)

- Single-user login from first real terminal; argon2-hashed initial password (first-run only).
- Session cookies: `Secure`, `HttpOnly`, `SameSite=Lax`; CSRF via `@fastify/csrf-protection`; strict `Origin` checks on WebSocket connections and all mutations.
- Short-lived, one-use terminal attach tickets bound to the auth session and terminal; replay rejected.
- SSH: respect `known_hosts`, explicit fingerprint trust flow, never `StrictHostKeyChecking=no`; credentials ephemeral unless explicitly opted into an OS keyring; SQLite holds only references.
- Rate/range limits on sensitive routes; safe error bodies (no raw stderr, no secrets).
- Dedicated non-root service account, private tailnet with HTTPS/WSS at the reverse proxy, production security tests before any remote exposure (G6).

## Reporting

Suspected issues are recorded honestly in `docs/WORKLOG.md`; no capability is claimed before its security check actually runs.
