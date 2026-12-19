# Deployment

Status: **G6 — deployment/backup/restore assets implemented.** The backup/restore scripts and their failure modes are verified by the automated suite against a real WAL-mode SQLite database (`scripts/ops.test.mjs`), and the systemd/proxy assets pass static validation (`scripts/deploy-docs.test.mjs`). What is **not** verified by those tests: the end-to-end install on the target devbox, Tailscale Serve/Caddy behavior on a live tailnet, PTY allocation under the hardened sandbox, and the host-reboot drill. Those belong to the G6 devbox acceptance run and are recorded in `docs/WORKLOG.md` when they actually happen. Until then everything below is the plan of record (docs/DECISIONS.md D3), with each step's verification status marked honestly.

Topology: one same-origin Node.js service (API + WSS + static assets) bound to **loopback**, reached only through the user's **private tailnet**, with TLS terminating at the reverse proxy. No public bind, ever. Docker/Compose is **not** shipped at G6 — it was deferred pending native PTY validation, and no container configuration has been tested, so none is provided.

## 1. Build the deploy tree (devbox)

Prereqs: Node >= 26, pnpm 12, tmux, Tailscale.

```bash
git clone <repo> /opt/workdeck && cd /opt/workdeck   # or any private location
pnpm install
pnpm build          # builds packages/*, apps/web and apps/server (dist/)
ls apps/server/dist/index.js packages/database/dist/index.js   # sanity
```

The ops scripts import `@workdeck/database`, so a build is required for backup/restore too. Nothing else is generated.

## 2. Configuration

Copy `deploy/systemd/workdeck.env.example` to the EnvironmentFile location, set the session secret (generate with `openssl rand -hex 32`) and keep the file private:

```bash
sudo install -d -m 0750 /etc/workdeck
sudo cp deploy/systemd/workdeck.env.example /etc/workdeck/workdeck.env
sudo $EDITOR /etc/workdeck/workdeck.env      # set WORKDECK_SESSION_SECRET on the host
sudo chown root:workdeck /etc/workdeck/workdeck.env && sudo chmod 0640 /etc/workdeck/workdeck.env
```

Values (see `.env.example` for the full list): `WORKDECK_BIND=127.0.0.1`, `WORKDECK_PORT=8787`, `WORKDECK_DATA_DIR=/var/lib/workdeck` (system) or a private dir under `$HOME` (user unit), `WORKDECK_LOG_LEVEL=info`. The session secret lives only in this file; never in the repo, docs, or logs.

## 3. systemd — system unit (recommended; hardened)

The template is `deploy/systemd/workdeck.service`: non-root `User=workdeck`, `EnvironmentFile`, `Restart=on-failure`, `KillSignal=SIGTERM`, `TimeoutStopSec=25`, `UMask=0077`, `StateDirectory`/`ReadWritePaths` pinned to `/var/lib/workdeck`, and a hardened sandbox set (`ProtectSystem=strict`, `NoNewPrivileges`, `SystemCallFilter=@system-service`, `RestrictAddressFamilies` without packet sockets, …). `MemoryDenyWriteExecute` is deliberately **not** set — Node's V8 JIT needs writable+executable memory; the unit file says so in a comment.

```bash
sudo useradd --system --home-dir /var/lib/workdeck --create-home --shell /usr/sbin/nologin workdeck
sudo install -d -m 0750 -o workdeck -g workdeck /opt/workdeck /var/lib/workdeck
sudo install -D -m 0644 deploy/systemd/workdeck.service /etc/systemd/system/workdeck.service
sudo systemctl daemon-reload
sudo systemctl enable --now workdeck
systemctl status workdeck          # expect "active (running)"
curl -fsS http://127.0.0.1:8787/ >/dev/null && echo "loopback ok"
ss -ltnp | grep 8787              # must show 127.0.0.1:8787 only, never 0.0.0.0
```

### Graceful stop/restart — truthful expectations

- The Node service currently has **no in-process SIGTERM handler** (nothing in `apps/server/src/index.ts` catches signals). `systemctl stop|restart workdeck` sends SIGTERM (plus SIGCONT) to the main process; Node's default SIGTERM disposition terminates it immediately. Nothing drains in-flight requests; WSS terminal streams drop. This is the honest state at G6.
- A stop-initiated SIGTERM is a **clean exit** for systemd: `Restart=on-failure` does **not** restart it. `systemctl stop` leaves the service down.
- A crash (non-zero exit, SIGSEGV, OOM) is **not** clean: the unit restarts after `RestartSec=5`, at most `StartLimitBurst=5` per `StartLimitIntervalSec=60`. If it keeps crashing, `systemctl status workdeck` and `journalctl -u workdeck -e` tell the truth; do not paper over a crash-loop with `Restart=always`.
- `TimeoutStopSec=25` bounds how long systemd waits after SIGTERM before SIGKILL to the whole cgroup. tmux servers spawned by node-pty may take the SIGKILL with the cgroup; see the reboot/tmux reconciliation section below — Workdeck never assumes tmux survived.

### Scheduled backups

```bash
sudo install -D -m 0644 deploy/systemd/workdeck-backup.service /etc/systemd/system/workdeck-backup.service
sudo install -D -m 0644 deploy/systemd/workdeck-backup.timer /etc/systemd/system/workdeck-backup.timer
sudo systemctl daemon-reload && sudo systemctl enable --now workdeck-backup.timer
systemctl list-timers workdeck-backup.timer
```

The timer runs the online backup nightly (`OnCalendar=04:30`, `Persistent=true` so a powered-off night still backs up after boot) into `/var/lib/workdeck/backups` with a `.sha256` sidecar per file. Backups never stop the server.

## 4. systemd — user unit alternative (no root)

If you do not want a system account, `deploy/systemd/workdeck-user.service` runs under your own user manager with the **same lifecycle contract** (`Restart=on-failure`, `KillSignal=SIGTERM`, `TimeoutStopSec`, `UMask=0077`, `EnvironmentFile` via `%h`). It cannot use the system unit's namespace sandboxing (`ProtectSystem`, `StateDirectory`, `SystemCallFilter`, …), so the process runs with your normal privileges — the unit file says so explicitly. Prefer the system unit where the hardening matters.

```bash
mkdir -p ~/.config/systemd/user ~/.config/workdeck
cp deploy/systemd/workdeck.env.example ~/.config/workdeck/workdeck.env
chmod 0600 ~/.config/workdeck/workdeck.env && $EDITOR ~/.config/workdeck/workdeck.env
cp deploy/systemd/workdeck-user.service ~/.config/systemd/user/workdeck.service
$EDITOR ~/.config/systemd/user/workdeck.service      # adjust %h paths
systemctl --user daemon-reload
loginctl enable-linger "$USER"      # start at boot; keep running after logout
systemctl --user enable --now workdeck
```

## 5. Private tailnet reverse proxy (HTTPS/WSS)

The Node service binds `127.0.0.1:8787` only. TLS terminates at exactly one hop on the tailnet; there is no public interface in any default.

### Option A — Tailscale Serve (minimal, no extra software)

```bash
tailscale serve --bg --https=443 http://127.0.0.1:8787
tailscale serve status     # verify the mount; remove with: tailscale serve off
```

Serve proxies the whole origin (API, WSS at `/terminal-stream`, SSE), manages the `*.ts.net` certificate itself, and only tailnet devices with access to this node can reach it (`tailscale whois` audit). Serve is forward-proxy-transparent for WebSockets and streaming responses; verify SSE/WSS with a real browser session during the acceptance run. Syntax varies slightly across Tailscale versions — check `tailscale serve --help` on the devbox. Restrict who can connect in the admin console (or with `tailscale up --shields-up`); the tailnet ACL is the real access control.

### Option B — Caddy (sample config, for when you want the proxy configurable)

`deploy/caddy/Caddyfile.sample`: terminates TLS with a `tailscale cert`-issued pair, proxies to `127.0.0.1:8787`, preserves `Host` (Caddy default), sets `X-Forwarded-For`/`X-Forwarded-Proto`, and sets `flush_interval -1` so `/api` SSE streams flush unbuffered (Caddy never buffers WebSocket upgrades, so `/terminal-stream` needs no extra directive). Install Caddy per your distro, copy the cert pair to the paths in the file, then `caddy run --config deploy/caddy/Caddyfile.sample`. Run the browser checks from Option A here too.

In both cases: `ss -ltnp` must show Node on loopback only; the proxy is the sole TLS endpoint.

## 6. Backup and restore operations

Scripts: `scripts/backup-workdeck.mjs`, `scripts/restore-workdeck.mjs` (also exposed as `pnpm backup` / `pnpm restore`, pass args after `--`). Both use the SQLite online backup API through `@workdeck/database` (better-sqlite3 13.2.0 `.backup()`): the server keeps running, and `-wal`/`-shm` files are never copied manually.

```bash
# Online backup (server stays up); target dir must exist.
pnpm backup -- --db /var/lib/workdeck/workdeck.sqlite --out /var/lib/workdeck/backups

# Validate a backup without touching anything.
node scripts/restore-workdeck.mjs --backup /var/lib/workdeck/backups/<file>.sqlite --db /var/lib/workdeck/workdeck.sqlite --dry-run

# Real restore (STOP THE SERVICE FIRST; the script cannot detect a running server).
sudo systemctl stop workdeck
node scripts/restore-workdeck.mjs --backup /var/lib/workdeck/backups/<file>.sqlite --db /var/lib/workdeck/workdeck.sqlite --replace
sudo systemctl start workdeck
```

What the restore script guarantees (all covered by `scripts/ops.test.mjs`): SHA-256 sidecar verification before anything else, staging on the target's filesystem, Drizzle migrations applied from `packages/database/migrations`, `PRAGMA quick_check` plus `PRAGMA foreign_key_check`, removal of stale `-wal`/`-shm`, and an atomic rename over the target only after every check passes. An existing target without `--replace` is refused. A corrupt or tampered backup aborts before the target is touched.

Drills, failure matrix and the exact recovery sequences live in **[docs/RECOVERY.md](RECOVERY.md)**.

## 7. Monitoring and structured logs

- Logs are pino JSON on stdout → journald: `journalctl -u workdeck -f`, `journalctl -u workdeck --since -1h`. They contain identifiers, routes and durations only — never credentials, tokens or session secret values. If a log line ever shows otherwise, that is a bug to fix, not to filter.
- `systemctl status workdeck` — honest state; `systemctl show workdeck -p NRestarts` counts real restarts.
- Backup health: `systemctl list-timers workdeck-backup.timer`, and check the newest `/var/lib/workdeck/backups/*.sha256` (`sha256sum -c` inside the backups dir).
- SQLite size growth: `ls -lh /var/lib/workdeck/workdeck.sqlite*` (the `-wal` file is checkpointed automatically in WAL mode).
- The service exposes no metrics endpoint at G6; the above plus journald are the monitoring surface. Anything more is future work, not faked here.

## 8. Host reboot and tmux crash — what actually happens

Truthful model: the database stores terminal **intent** (`desired_state`); tmux holds **reality**. At boot, after migrations, the server reconciles: for every terminal whose desired state is `running`, one `tmux has-session` probe records `running` or `stopped` from reality — the DB is never assumed to be correct, and sessions are never auto-respawned.

- **Host reboot**: tmux servers are gone. Every desired-running terminal is honestly reported `stopped` after boot; the user re-creates terminals on demand. Nothing silently claims they survived.
- **tmux server crash** (service up): same reconciliation happens on the next server start. During a live crash, terminals keep their last observed state until probed; the product does not fake a state change.
- **Service crash** (`Restart=on-failure` kicks in): on restart, the same boot reconcile runs. tmux servers spawned via node-pty usually survive the Node crash (separate daemons), so desired-running terminals typically reconcile to `running` — but the reconcile **probes** rather than assumes it.

These reconciliation expectations are exercised in the repo suite (`apps/server` boot-reconcile tests) on the local host; the devbox reboot drill is part of the acceptance run.

## 9. Failure matrix (condensed)

| Symptom | Check | Action |
| --- | --- | --- |
| Unit crash-looping (`NRestarts` climbing) | `journalctl -u workdeck -e` | Read the real error; fix root cause. Do not switch to `Restart=always`. |
| Service up, proxy 502 | `curl -fsS http://127.0.0.1:8787/` on the host | If loopback ok, fix `tailscale serve status` / Caddy; if not, journalctl. |
| PTY errors (`openpty` failed) right after install | `journalctl -u workdeck -e`, sandbox note in the unit file | Relax the one blocking directive (`SystemCallFilter` first), record in docs/WORKLOG.md. |
| Backup timer never fired | `systemctl list-timers workdeck-backup.timer` | `Persistent=true` catches missed runs; check the unit's journal for script errors. |
| Restore refused | stderr message | It tells the truth: missing sidecar (`--skip-checksum`), existing target (`--replace`, service stopped first), or a corrupt backup (take an older one). |
| DB corrupt / won't boot | `node scripts/restore-workdeck.mjs --backup <last>.sqlite --db <tmp>.sqlite --dry-run` | Full sequence in docs/RECOVERY.md §corrupt. |
| Terminals all `stopped` after reboot | Expected — see §8 | Re-create terminals; data (artifacts, DB) is intact. |

## 10. Verified in this repo vs pending the devbox acceptance run

Verified by automated tests (run with `pnpm -r test`, ops subset `node --test scripts/`): online backup under an open WAL connection, single-file clean output, sidecar checksum correctness, restore → migrations/integrity, stale `-wal`/`-shm` cleanup, in-place refusal, tampered-checksum and corrupt-backup rejection, `--dry-run`, static validation of every unit/proxy file above.

Pending the devbox acceptance run (do them in order, record in docs/WORKLOG.md): fresh-host install of the system unit, PTY allocation under the sandbox, `tailscale serve` browser check (login, terminal streaming over WSS, SSE activity), user-unit variant, host reboot drill, backup timer firing, and a full stop → restore → start drill against the real data directory.
