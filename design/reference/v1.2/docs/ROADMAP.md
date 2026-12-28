# Implementation roadmap and gates

Treat each gate as a bounded milestone with a handoff note, tests, screenshots and owner-visible evidence. Build as a fresh repository; do not reverse-engineer agents-team. Backend is the main work. Keep frontend/ as immutable design reference, implement production in separate app directory with original CSS/markup as starting point. Avoid premature abstractions, orchestration or a new design system.

| Gate | Deliverable | Exit evidence |
|---|---|---|
| G0 Freeze & initialize | Approved reference committed, production skeleton, typed interfaces, migrations plan, decision records | Source manifest passes; exact desktop/mobile baseline reviewed; pin selected stack and choose auth; no mock backend claims |
| G1 Terminal foundation | Real xterm.js, authenticated same-origin REST/WSS, node-pty + local isolated tmux, resize, detach/reconnect | Shell commands, native TUI, colors, Ctrl-C/Tab, resize at both widths, disconnect and reattach without killing process; unauthorized access rejected |
| G2 Project and terminal lifecycle | SQLite CRUD, empty sessions, persisted selection, root/custom modes, lifecycle/reconciliation, preferences/font | Restart backend with running processes; restart browser; stop/delete confirm; no duplicate sessions on retries; independent projects; rollback on failed saves |
| G3 SSH and Git/worktrees | Remote SSH connection/challenges, directory browser/probes, branch search, grouped sibling worktrees, reuse/validation | devbox login through trusted host key, root/custom remote and local; main and non-main default base; disabled non-Git; dirty reuse untouched; conflict, detached/unborn, remote refs; SSH disconnect and reconnect |
| G4 Activity/runtime integration | normalized events, notification popover, read state, real CLI launch/adapters, generic bell fallback | CLI native UI, runtime command missing case, real completion/attention only from supported events, dedupe, notification popover contextual actions, no nested false completion |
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
