/**
 * G6 deploy asset static validation: the systemd units must carry the
 * required lifecycle/sandboxing directives and no dangerous options; the
 * Caddy sample must proxy loopback unbuffered; the ops docs must stay
 * consistent with the files that actually exist and never contain secrets.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');

function read(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
}

const SYSTEM_UNIT = read('deploy/systemd/workdeck.service');
const USER_UNIT = read('deploy/systemd/workdeck-user.service');
const BACKUP_SERVICE = read('deploy/systemd/workdeck-backup.service');
const BACKUP_TIMER = read('deploy/systemd/workdeck-backup.timer');
const ENV_EXAMPLE = read('deploy/systemd/workdeck.env.example');
const CADDYFILE = read('deploy/caddy/Caddyfile.sample');

test('system unit: required lifecycle, sandboxing and data-path directives', () => {
  const required = [
    /^User=workdeck$/m,
    /^Group=workdeck$/m,
    /^Type=simple$/m,
    /^EnvironmentFile=/m,
    /^ExecStart=\/usr\/bin\/node apps\/server\/dist\/index\.js$/m,
    /^WorkingDirectory=\/opt\/workdeck$/m,
    /^Restart=on-failure$/m,
    /^KillSignal=SIGTERM$/m,
    /^TimeoutStopSec=\d+$/m,
    /^UMask=0077$/m,
    /^StateDirectory=workdeck$/m,
    /^ReadWritePaths=\/var\/lib\/workdeck$/m,
    /^NoNewPrivileges=yes$/m,
    /^ProtectSystem=strict$/m,
    /^SystemCallFilter=@system-service$/m,
    /^RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6$/m,
  ];
  for (const pattern of required) {
    assert.match(SYSTEM_UNIT, pattern, `missing directive: ${pattern}`);
  }
});

test('system unit: no dangerous options', () => {
  const forbidden = [
    /User=root/,
    /Group=root/,
    /^User=\s*$/m,
    /NoNewPrivileges=no/,
    /ProtectSystem=no/,
    /PrivateTmp=no/,
    /PermissionsStartOnly/,
    /MemoryDenyWriteExecute=yes/,
    /Remount=/,
    /AF_PACKET/,
    /CapabilityBoundingSet=.*CAP_SYS_ADMIN/,
  ];
  for (const pattern of forbidden) {
    assert.doesNotMatch(SYSTEM_UNIT, pattern, `dangerous option present: ${pattern}`);
  }
  // The unit documents WHY MemoryDenyWriteExecute is off (Node V8 JIT).
  assert.match(SYSTEM_UNIT, /MemoryDenyWriteExecute is deliberately NOT set/);
});

test('user unit: viable without root — no User=/sandbox directives, same lifecycle contract', () => {
  assert.doesNotMatch(USER_UNIT, /^User=/m, 'user units cannot set User=');
  assert.doesNotMatch(USER_UNIT, /^Group=/m);
  // Root-only namespace features must not be claimed in the user unit.
  for (const directive of ['StateDirectory=', 'ReadWritePaths=', 'ProtectSystem=', 'SystemCallFilter=', 'PrivateTmp=', 'NoNewPrivileges=']) {
    assert.ok(!USER_UNIT.includes(directive), `user unit must not set ${directive}`);
  }
  const required = [
    /^Type=simple$/m,
    /^EnvironmentFile=/m,
    /^ExecStart=\/usr\/bin\/node apps\/server\/dist\/index\.js$/m,
    /^Restart=on-failure$/m,
    /^KillSignal=SIGTERM$/m,
    /^TimeoutStopSec=\d+$/m,
    /^UMask=0077$/m,
    /^WantedBy=default\.target$/m,
  ];
  for (const pattern of required) {
    assert.match(USER_UNIT, pattern, `missing directive: ${pattern}`);
  }
  assert.match(USER_UNIT, /enable-linger/);
});

test('backup service + timer: runs the real backup script as the service account', () => {
  assert.match(BACKUP_SERVICE, /^Type=oneshot$/m);
  assert.match(BACKUP_SERVICE, /^User=workdeck$/m);
  assert.match(BACKUP_SERVICE, /^EnvironmentFile=/m);
  assert.match(BACKUP_SERVICE, /ExecStart=\/usr\/bin\/node scripts\/backup-workdeck\.mjs/);
  assert.match(BACKUP_SERVICE, /^UMask=0077$/m);
  assert.match(BACKUP_SERVICE, /^NoNewPrivileges=yes$/m);
  assert.doesNotMatch(BACKUP_SERVICE, /User=root/);

  assert.match(BACKUP_TIMER, /^OnCalendar=/m);
  assert.match(BACKUP_TIMER, /^Persistent=true$/m);
  assert.match(BACKUP_TIMER, /^WantedBy=timers\.target$/m);
});

test('EnvironmentFile example: loopback bind, explicit data dir, no real secrets', () => {
  assert.match(ENV_EXAMPLE, /WORKDECK_BIND=127\.0\.0\.1/);
  assert.match(ENV_EXAMPLE, /WORKDECK_DATA_DIR=\/var\/lib\/workdeck/);
  // The session secret stays empty — a real value must never be committed.
  assert.match(ENV_EXAMPLE, /^WORKDECK_SESSION_SECRET=$/m);
  assert.doesNotMatch(ENV_EXAMPLE, /(SECRET|TOKEN|PASSWORD|KEY)=\S+/);
});

test('Caddy sample: loopback upstream, unbuffered, TLS only at the proxy', () => {
  assert.match(CADDYFILE, /reverse_proxy 127\.0\.0\.1:8787/);
  assert.match(CADDYFILE, /flush_interval -1/);
  assert.match(CADDYFILE, /tls .+\.crt .+\.key/);
  assert.match(CADDYFILE, /X-Forwarded-For/);
  assert.match(CADDYFILE, /X-Forwarded-Proto https/);
  // Never instructs Node to bind publicly.
  assert.doesNotMatch(CADDYFILE, /0\.0\.0\.0/);
});

test('docs consistency: DEPLOYMENT.md reflects G6 with the assets that exist', () => {
  const deployment = read('docs/DEPLOYMENT.md');
  // No stale G0 placeholder status.
  assert.doesNotMatch(deployment, /G0 — local development only/);
  assert.match(deployment, /G6/);
  for (const reference of [
    'scripts/backup-workdeck.mjs',
    'scripts/restore-workdeck.mjs',
    'deploy/systemd/workdeck.service',
    'deploy/systemd/workdeck-user.service',
    'deploy/systemd/workdeck-backup.timer',
    'deploy/caddy/Caddyfile.sample',
    'deploy/systemd/workdeck.env.example',
    'docs/RECOVERY.md',
    'tailscale serve',
  ]) {
    assert.ok(deployment.includes(reference), `DEPLOYMENT.md must reference ${reference}`);
  }
  for (const section of [
    /## .*[Bb]ackup/,
    /## .*[Rr]estore|restore/,
    /## .*[Rr]eboot|reboot/,
    /tmux/,
    /## .*[Mm]onitor|journalctl/,
    /## .*[Ff]ailure matrix|[Ff]ailure matrix/,
  ]) {
    assert.match(deployment, section, `DEPLOYMENT.md missing section: ${section}`);
  }
  // Honesty: the doc separates repo-tested from devbox-pending verification.
  assert.match(deployment, /acceptance run/i);
});

test('docs consistency: RECOVERY.md runbook exists with drills and failure matrix', () => {
  const recovery = read('docs/RECOVERY.md');
  for (const reference of [
    'scripts/backup-workdeck.mjs',
    'scripts/restore-workdeck.mjs',
    '--replace',
    '--dry-run',
  ]) {
    assert.ok(recovery.includes(reference), `RECOVERY.md must reference ${reference}`);
  }
  for (const section of [/reboot/i, /tmux/i, /drill/i, /[Ff]ailure matrix/]) {
    assert.match(recovery, section, `RECOVERY.md missing section: ${section}`);
  }
});

test('docs consistency: no secrets or placeholders leaked into the ops docs', () => {
  for (const docPath of ['docs/DEPLOYMENT.md', 'docs/RECOVERY.md']) {
    const text = read(docPath);
    assert.doesNotMatch(text, /(SECRET|PASSWORD|PRIVATE_KEY|TOKEN)\s*=\s*\S+/, `${docPath} assigns a secret value`);
    assert.doesNotMatch(text, /TODO|TBD|FIXME/, `${docPath} contains a placeholder`);
  }
});
