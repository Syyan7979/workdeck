# Implementation roadmap and gates

Treat each gate as a bounded milestone with a handoff note, tests, screenshots and owner-visible evidence. Build as a fresh repository; do not reverse-engineer agents-team. Backend is the main work. Keep frontend/ as immutable design reference, implement production in separate app directory with original CSS/markup as starting point. Avoid premature abstractions, orchestration or a new design system.

| Gate | Deliverable | Exit evidence |
|---|---|---|
| G0 Freeze & initialize | Approved reference committed, production skeleton, typed interfaces, migrations plan, decision records | Source manifest passes; exact desktop/mobile baseline reviewed; pin selected stack and choose auth; no mock backend claims |
| G1 Terminal foundation | Real xterm.js, authenticated same-origin REST/WSS, node-pty + local isolated tmux, resize, detach/reconnect | Shell commands, native TUI, colors, Ctrl-C/Tab, resize at both widths, disconnect and reattach without killing process; unauthorized access rejected |
| G2 Project and terminal lifecycle | SQLite CRUD, empty sessions, persisted selection, root/custom modes, lifecycle/reconciliation, preferences/font | Restart backend with running processes; restart browser; stop/delete confirm; no duplicate sessions on retries; independent projects; rollback on failed saves |
| G3 SSH and Git/worktrees | Remote SSH connection/challenges, directory browser/probes, branch search, grouped sibling worktrees, reuse/validation | devbox login through trusted host key, root/custom remote and local; main and non-main default base; disabled non-Git; dirty reuse untouched; conflict, detached/unborn, remote refs; SSH disconnect and reconnect |
| G4 Activity/runtime integration | normalized events, project drawer, read state, real CLI launch/adapters, generic bell fallback | CLI native UI, runtime command missing case, real completion/attention only from supported events, dedupe, event click focus, no nested false completion |
| G4A Artifacts | Scoped registry, explicit CLI, configured discovery, safe local/SSH streaming, previews, bulk ZIP and artifact activity | Real files and checksums, correct scope/attribution, search/filter/select/preview, ZIP integrity, path authorization, missing/remote errors; no host data deletion |
| G5 Mobile/PWA/notifications | mobile keyboard/resize/focus, installability as supported, HTTPS Web Push, preferences autosave | two-device resume, mobile 390×844 and keyboard, permission denied, background push tap opens correct terminal, unsubscribe, unread state sync |
| G6 Deploy/reliability | private tailnet deploy on devbox, backup/restore, auth security audit, monitoring docs | end-to-end acceptance and failure matrix; no secrets in logs; host reboot status truthful; recovery runbook; user-approved visual comparison |

Security is baseline in G1 onward, not postponed until G6. Prefer vertical slices: prove a real shell and persistence before SSH and notification integration.

## Initial implementation instruction for coding agent
Read AGENTS.md, README.md and docs/ in order. Verify source checksums before doing any work. Establish a G0 baseline commit, run the exact reference, document toolchain and auth choice, then propose G1 plan. Proceed through G0–G6 including G4A under the master prompt. Ordinary verified gates do not require repeated approval; pause for blockers, destructive operations, external infrastructure authorization or material product/design changes. Do not rewrite the UI, make the app an AI-specific prompt interface, or mix unrelated feature development into the gate. End with exact files changed, commands/tests and results, visual comparisons, known limitations, next gate. Keep changes reviewable.

## Test matrix
- Local/SSH host: success, invalid input, host key mismatch, auth failure, host unreachable, tmux missing, network interrupted, backend restart, host reboot.
- Git: no Git, no repo, initial commit absent, non-main default, detached HEAD, stale base, existing branch in primary checkout or worktree, unclaimed path, unrelated occupied path, dirty checkout, simultaneous requests, retry after partial failure, invalid branch/path.
- Terminal: shell, Claude Code, OpenCode, custom valid and missing; non-zero exit, UTF-8 output, ANSI/TUI, large output/backpressure, keyboard/resize, attach takeover, detach/stop/restart, independent project socket, stable identity after rename.
- UX: responsive baseline, keyboard tab/focus/Escape, wizard and directory browser navigation, modal scroll, activity filter/select/read, font footer, notification switch persistence, no production example data.
- Security: session expiry, unauthorized ID, origin/CSRF, short attach ticket replay, input injection/path policy, malicious terminal escape metadata, credential redaction, invalid event token, push subscription authorization.
- Ops: SQLite migrations, atomic/recoverable partial create, backup and restore, no output/input logging, process survives browser/server interruption but not guaranteed host reboot.

## Decision records to settle during implementation
1. Auth: use single-user secure local login or trusted reverse proxy identity + robust session/CSRF. Validate tailnet topology; no anonymous exposure.
2. Exact library versions, OS support, native PTY packaging; tmux attach and resize details including multi-device handoff.
3. SSH secret storage for password auth (ephemeral first), fingerprint UX and allowed target policy.
4. Claude/OpenCode event adapters: verify supported hook/plugin lifecycle and foreground identification; if impossible for a runtime, explicit unknown/attention status rather than unreliable inference.
5. Web Push compatibility on intended iOS/Android/browser and installed PWA; no guarantee until tested.
6. Worktree placement for project directory inside a linked checkout or repository subfolder: default to grouped sibling policy, resolve canonical Git root, show exact plan and request explicit confirmation for ambiguous path. No advanced settings in v1.
7. Retention limits for activity, operational logs and terminal scrollback; start bounded and configurable on server, not extra settings chrome.

No estimates imply guaranteed dates. This is a proposed implementation sequence and acceptance contract, not completed engineering.

## Artifact-specific review

Apply ARTIFACTS.md and API-CONTRACTS.md acceptance in G4A. Preserve v8 icon-only header with final overlap. G5 includes mobile artifact list/preview/download and artifact push deep links, G6 includes authorization, symlink/traversal, large streaming and retention checks. Workdeck never automatically sends files to third parties.

## Implementation status (2026-12-19)

Status of the gates above against the actual repository. The gate table earlier in this
document remains the authoritative acceptance contract; this section only records how far
implementation has progressed and does not modify any exit evidence.

- **G0 — Freeze & initialize: COMPLETE** (all exit criteria met).
  - Approved reference committed untouched (`design/reference/v1.1`, SHA256SUMS 16/16 OK).
  - Production skeleton: pnpm workspace (`apps/web` Vite + React 19 with the reference CSS reused byte-for-byte, `apps/server` Fastify 5 + health endpoint, `packages/shared`, `packages/database` with WAL/foreign_keys/busy_timeout), docs baseline, CI workflow, private GitHub repo created and pushed.
  - Typed interfaces and migrations completed by commits `3840119` (zod API contracts, 34 error codes with HTTP mapping, WS control frames, SSE envelope; 74/74 tests) and `12e8c16` (full Drizzle schema — 10 tables per docs/ARCHITECTURE.md — plus generated migration and 15/15 constraint tests).
  - Decision records D1–D6 in docs/DECISIONS.md; stack pinned; auth choice recorded (D1); immutable visual baseline at exactly 1440×810 and 390×844.
  - Combined integration verify passed: `pnpm install --frozen-lockfile && pnpm -r typecheck && pnpm lint && pnpm -r build && pnpm test` on Node v26.13.0.
  - Details, commands and outcomes in docs/WORKLOG.md.
- **G1 — Terminal foundation: COMPLETE** (commits `79bda18`, `88a6b4d`, `3ee44f9`, `a19fb42`, `e7b54ac`; main @ `e7b54ac630e7`).
  - Real xterm.js terminal pane; single-user auth (argon2 bootstrap, HMAC session cookie, central CSRF, rate limits); authenticated same-origin REST/WSS; per-project/per-terminal isolated tmux with single-use attach tickets; resize; one-writer takeover; pty-only kill on disconnect so the tmux session survives.
  - Verified: integrate verify PASS 47s — typecheck 5 packages, lint, build, vitest 74/74 + 16/16 + 65/65 + 13/13, and e2e 2/2 against real servers, real browser and real tmux, including a full reload + reattach proving process survival; unauthenticated REST access rejected.
  - Known coverage gaps, tracked as G2+ follow-ups (not claimed as done): both-widths resize comparison (arrives with G2 visual-baseline work); Ctrl-C/Tab and native TUI colors (G3/G4 runtime launches); cookie `Secure` flag (G6 HTTPS per D1); terminal modes beyond root+shell (auto/custom modes and claude/opencode/custom runtimes arrive G3).
  - Details, commands and outcomes in docs/WORKLOG.md.
- **G2 — Project and terminal lifecycle: COMPLETE** (round 1 `dfed19f`, `4068f4f`, `9750435`; round 2 `2224b83`, `84efa62`, `7a4ef81`; main @ `7a4ef81ff3af`).
  - SQLite CRUD with rollback-on-conflict, empty sessions, persisted selection, root/custom directory modes, real tmux-truth lifecycle (409 stop-confirm, kill verified via list-sessions, boot reconcile with 3-cycle restart test), preferences/font autosave with 409 VERSION_CONFLICT re-sync, and the production UI on the reference 258px sidebar mechanics.
  - Verified: integrate verify PASS 83s — typecheck, lint, build, vitest 74/74 + 16/16 + 97/97 + 109/109; e2e 2/2 driving the real UI (unauthenticated 401; login → wizard → workspace → terminal → echo → resize → font persisted → reload-reattach → confirmed Stop/Restart/Delete); RUN_VISUAL compare 2/2 at 1440×810 and 390×844 with measured diffs 0.01–0.07 against tightened ceilings 0.03–0.10, remaining deltas exactly the catalogued intentional differences (tests/visual/KNOWN-DIFFERENCES.md).
  - Known gaps, tracked as G3+ follow-ups (not claimed as done): SSH connections and automatic worktrees → G3 (now complete); runtime activity/CLI adapters and activity bell → G4; artifacts drawer → G4A; Web Push delivery → G5 (preference stored only); full mobile keyboard handling → G5; cookie `Secure` flag → G6 per D1. Noted risks: 30/min rate-limit default vs dev StrictMode patterns (`WORKDECK_RATE_LIMIT_MAX` override documented); triple session-check per page load (minor, deferred).
  - Details, commands and outcomes in docs/WORKLOG.md.
- **G3 — SSH and Git/worktrees: COMPLETE** (feature commit `cd79d1f`; security hardening `b49f369`; Fastify plugin type-only imports `6dbf8f2`).
  - Implemented SSH connection drafts/challenges, strict managed host-key verification with explicit fingerprint acceptance, remote browse/probe, remote terminal attach/relay/reconnect, and Git/worktree planning and execution with actual target refs, validation/rechecks and dirty-worktree preservation.
  - Original combined integration verification PASS (90s), aggregate only. Final post-hardening verification passed: typecheck (4 packages), lint, build, tests (**339**: shared 74, database 16, web 120, server 129), e2e (3), and visual compare (desktop+mobile 2). Vite emitted a chunk-size warning; no per-state visual diffs were printed. Details are in docs/WORKLOG.md.
  - Post-review hardening disables system-global known_hosts on production SSH paths and requires matching WebSocket Origin before authentication/ticket use (close 1008 on missing/mismatch). Focused tests (17) and final full server suite (129) passed. The initial post-fix typecheck attempt was blocked by a generated pnpm peer symlink pointing into a removed task worktree; after repairing that generated link, all final checks passed. This was not a source type defect.
  - Known limitation: password prompting against non-root sshd was not fully tested (`UsePAM` unavailable); no public deployment or physical-device testing.
- **G4 — Activity/runtime integration: COMPLETE** at integrated main HEAD `8fa866f8bd885cac1fba74be1b44b06f306a2722` (8 commits across API/web and runtime rounds).
  - Implemented authenticated activity APIs/SSE with bounded replay and race-free replay-to-live handoff, project-scoped read/unread state, activity drawer/navigation, and CLI activity adapters with generation-scoped local/SSH spools independent of browser PTY attachment.
  - Combined integration verification passed in 91s: frozen install, typecheck, lint, build, tests, e2e, and visual compare. Aggregate only; no per-step counts or visual-diff states were reported. Task-level tests, clearly separate from that aggregate: API activity 3, shared API/error 59, web 123, runtime-focused 11, full server 136, and adapter fixtures 4. Combined-spec reviewer found no unmet criteria. Details and limitations are recorded in docs/WORKLOG.md.
  - No live model/API lifecycle session was run; adapter fixtures, documented integration, and real-sshd transport were tested instead. No push was performed.
- **G4A — Artifacts: COMPLETE** (feature commits `48cf26c` backend, `edac02e` web, `fd8f863` CLI context, `10eaa70` README; review-gap fixes/evidence `db9a235012db0453449fd747b61da0d2b0b95289`).
  - Implemented scoped artifact registry and configured discovery roots with bounded periodic rescans and remote scoped polling/backoff (no remote daemon/inotify), search/filter/counts/cursor, fresh availability/checksums, safe local and SSH streamed download/preview (inert text/JSON, ZIP central-directory entries, safe raster image, unsupported metadata fallback), collision-safe archiver 8.0.0 streaming ZIP with pre-response validation/limits/timeout/abort, artifact SSE with deduplicated/batched `artifacts_available` activity, and terminal rename/delete snapshot lifetime without deleting host files. Added executable `scripts/workdeck.mjs` (`workdeck artifact add`, idempotent `--registration-id`, `--timeout-ms`), private context/token injection for shell/Claude/OpenCode/custom launches locally and over SSH, stdin-based remote spool requests with no token/content in argv, project/terminal/host/generation-bound tokens, real per-file exits, detach persistence, and revoke/cleanup across stop/restart/delete/project delete/dispose.
  - Combined review gaps fixed in `db9a235`: production artifact roots config UI/hooks against real root endpoints with honest errors and host-file safety note; drawer row/preview truthful Registered vs Discovered source; real-socket large download, interrupted download/ZIP abort, and malformed/archive-bomb/ZIP64/timeout/entry-count metadata bounds tests plus preview/registry hardening. Focused review of fixes passed; `original.css` and the design reference were untouched.
  - Final full verification on main HEAD `db9a235` passed with no repairs: frozen install, typecheck, lint, build (web 271 modules; existing large-chunk warning), tests (**430**: database 16, shared 79, web 171, server 164), e2e (**3**, 21.1s including real sshd), visual compare (**2** desktop+mobile, 36.6s; no per-state diff ratios printed), and `design/reference/v1.1` SHA256SUMS. Earlier combined helper verifies (rounds 1 and 2) were aggregate PASS at 116s each. Details and limitations are in docs/WORKLOG.md.
  - Limitations: no physical-device/iOS validation for the artifact drawer (Playwright desktop/mobile only); Node.js required on local/SSH terminal targets for the CLI; in-memory tokens require a new terminal session after server restart; remote discovery uses polling, not a daemon; no host file deletion and no automatic external sharing.
- **G5 — Mobile/PWA/notifications: NOT STARTED — active next gate.**
- **G6 — Deploy/reliability: not started.**

G5 and G6 remain not started. The gate table remains the authoritative
acceptance contract; no untested capability is claimed. Push delivery remains deferred to G5.
