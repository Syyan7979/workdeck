# Recovery runbook (G6)

Operational companion to **[DEPLOYMENT.md](DEPLOYMENT.md)**. Everything here uses the two ops scripts (`scripts/backup-workdeck.mjs`, `scripts/restore-workdeck.mjs`) and systemd; no ad-hoc file surgery. The scripts' behavior is covered by `scripts/ops.test.mjs`; the host-level drills are part of the G6 devbox acceptance run — run them at least once and record the outcome in `docs/WORKLOG.md`.

Ground rules:

- The server does **not** need to stop for backups; it **must** be stopped for a real restore (the script refuses unsafe in-place restores and cannot detect a running server — you own that step).
- Never copy `workdeck.sqlite` or its `-wal`/`-shm` files by hand; the online backup API is the only sanctioned copy path.
- Secrets stay in the EnvironmentFile on the host; never in backups of these docs, logs, or terminals.

## Backup drill (monthly, ~2 minutes, non-destructive)

```bash
sudo install -d -m 0750 -o workdeck -g workdeck /var/lib/workdeck/backups
sudo -u workdeck node scripts/backup-workdeck.mjs \
  --db /var/lib/workdeck/workdeck.sqlite --out /var/lib/workdeck/backups
cd /var/lib/workdeck/backups && sha256sum -c "$(ls -t *.sha256 | head -1)"
```

Pass criteria: exit 0; the report shows `quick_check`-verified integrity (any failure removes the partial file and exits non-zero — trust the exit code); the `.sha256` sidecar validates with `sha256sum -c`; no `-wal`/`-shm` exists next to the new backup file.

Copy one backup off-host from time to time (`scp` it over the tailnet to another node you own); a backup that only lives on the failed host is not a backup.

## Restore drill (quarterly, on a scratch target — never the live DB)

```bash
BACKUP=/var/lib/workdeck/backups/<file>.sqlite
node scripts/restore-workdeck.mjs --backup "$BACKUP" --db /tmp/opencode/restore-drill.sqlite
```

Pass criteria: exit 0 with `[4/4] restore complete`; the migrations report shows the full count applied; opening the drill target shows expected rows. Then delete the drill file. This exercises the exact production code path (checksum, staging, migrations, integrity, atomic swap) without touching production.

## Real recovery (service down or data lost)

```bash
sudo systemctl stop workdeck                 # drains gracefully (SQLite/tmux/draft hooks, bounded by WORKDECK_SHUTDOWN_TIMEOUT_MS — see DEPLOYMENT.md §3), then is down
BACKUP=/var/lib/workdeck/backups/<file>.sqlite
sha256sum -c "$BACKUP.sha256"                 # 1. confirm the backup itself
node scripts/restore-workdeck.mjs --backup "$BACKUP" \
  --db /var/lib/workdeck/workdeck.sqlite --dry-run   # 2. validate end-to-end
node scripts/restore-workdeck.mjs --backup "$BACKUP" \
  --db /var/lib/workdeck/workdeck.sqlite --replace   # 3. atomic swap
sudo systemctl start workdeck                 # 4. back up
curl -fsS http://127.0.0.1:8787/ >/dev/null && echo ok
```

The restore refuses to continue at every failure point and says why: missing sidecar (`--skip-checksum` only if you accept the risk), existing target without `--replace`, checksum mismatch (tampered/corrupt — pick an older backup), or "not a valid Workdeck database" (corrupt input; the target is untouched). A failed restore leaves the previous target in place — that is the guarantee, not an accident.

## Corrupt live database

Symptom: the service crash-loops on boot (`journalctl -u workdeck -e` shows SQLite errors) or `quick_check` fails. Procedure:

1. Confirm the diagnosis on a copy: `node scripts/backup-workdeck.mjs --db /var/lib/workdeck/workdeck.sqlite --out /tmp/opencode/` — if even the online backup fails, the file is badly corrupt; go straight to the restore sequence above from the newest good backup.
2. Otherwise take a fresh backup anyway (it may succeed from the WAL state), then run the **Real recovery** sequence. Take the fresh backup first only to preserve whatever is salvageable for manual inspection — restoring it is usually wrong.
3. After recovery, verify the failure matrix entry in DEPLOYMENT.md §9 didn't hide an ongoing cause (disk full, bit rot, interrupted writes).

Stale `-wal`/`-shm` after a crash: the restore script removes them as part of the swap, and a normal service open checkpoints the WAL. Never delete them while the service is running.

## Host reboot

What actually happens (truthful, by design):

1. The systemd unit starts automatically (system unit is `enabled`; user unit needs `enable-linger`, see DEPLOYMENT.md §4).
2. Migrations run at boot, then the terminal reconcile probes `tmux has-session` for every desired-running terminal.
3. After a reboot the tmux servers are gone, so every such terminal is honestly reported **`stopped`**. Terminals are not auto-respawned; the user re-creates what they need. Projects, artifacts and activity history (the SQLite data) are intact.
4. Expected user-visible state after reboot: login works, project list intact, all terminals `stopped`. Anything else is a bug — check the failure matrix.

## tmux server crash (service still up)

If the tmux server dies while Workdeck runs, terminal streams see EOF and the last observed state stands until a reconcile. Restarting the service triggers the same probe-based reconcile: terminals whose tmux sessions truly died are recorded `stopped`; any session that somehow survived is recorded `running` — from the probe, never from the DB. No fake transitions are reported.

## Scheduled-backup failure

`systemctl list-timers workdeck-backup.timer` shows the last/next run. On a missed run (`Persistent=true` covers powered-off nights) check `journalctl -u workdeck-backup.service -e`: the script's stderr is the real cause (disk full, missing dir, locked source). Fix the cause; do not disable the timer. If the newest backup fails validation, fall back to the previous one — never keep a backup that failed `sha256sum -c`.

## Failure matrix

| Situation | Immediate check | Recovery step |
| --- | --- | --- |
| Backup failed (script exit non-zero) | stderr line names the step | Fix cause (disk, permissions); partial output is auto-removed; retry |
| Backup file fails `sha256sum -c` later | `sha256sum -c` in backups dir | Quarantine it; use the previous backup |
| Restore: checksum mismatch | Compare sidecar vs file | Backup is tampered/corrupt — use an older one |
| Restore: "not a valid Workdeck database" | None needed | Backup is corrupt — use an older one; target untouched |
| Restore: target exists, no `--replace` | Is the service stopped? | Stop service, re-run with `--replace` |
| Service won't start after restore | `journalctl -u workdeck -e` | Likely wrong target path — re-check `--db` and the EnvironmentFile |
| All terminals `stopped` after reboot | Expected (see above) | None — re-create terminals |
| Everything lost (no backup) | `ls /var/lib/workdeck/backups` | No recovery path exists; this is why the backup drill is mandatory |

## What is and is not verified

Verified by automated tests: backup under load (open WAL connection), checksum sidecar correctness, corrupt/tampered input rejection at the right step, migration application and integrity checks on restore, stale `-wal`/`-shm` removal, atomic-swap refusal semantics, dry-run behavior. Requires the devbox acceptance run at least once: the full stop → restore → start drill against real data, the reboot drill, and off-host backup transfer. Until those run, treat this page as a tested-script runbook on an untested host procedure.
