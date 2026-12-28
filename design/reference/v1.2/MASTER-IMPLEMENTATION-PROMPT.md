# Workdeck v1.1 — Master end-to-end implementation prompt

## Mission

Build Workdeck from scratch as a complete working self-hosted browser terminal manager. Organize project-scoped sessions, run independent persistent terminals on the local or SSH host, simplify Git worktrees and runtime activity, and retrieve generated artifacts at terminal and project level. Claude Code and OpenCode stay native CLI tools, not agents orchestrated by Workdeck. Do not depend on, fork, strip or reverse-engineer agents-team.

The owner has approved the actual interactive UI through Site version 8 (December 18, 2026). This is the final design baseline. Implement the production system from end to end, not a mock, not a design refresh, and not merely a plan or scaffold. The separate backend is the major work.

## 1. Initialize Git and GitHub

- Project: Workdeck; default directory `~/Projects/workdeck`; GitHub repo name `workdeck`; default branch `main`; visibility private; pnpm workspace.
- Inspect current directory and target path first; check for existing repository and unrelated content. Run `gh auth status`, determine account with `gh api user --jq .login`, and inspect whether the authenticated account already has workdeck. If authentication is unavailable or the path/repository conflicts, report the blocker; do not overwrite unrelated repositories.
- If necessary, initialize:
  ```sh
  mkdir -p ~/Projects/workdeck
  cd ~/Projects/workdeck
  git init -b main
  ```
- Create initial files (.gitignore, README, AGENTS, workspace skeleton, imported immutable reference), verify them, commit. Then use:
  ```sh
  gh repo create workdeck --private --source=. --remote=origin --push
  ```
  If correct repo already exists, verify ownership and remote and reuse safely rather than creating another. Do not change existing audience without owner consent. Verify `git remote -v`, `git status`, `gh repo view`.
- Commit small meaningful checkpoints and push each verified milestone to GitHub. No force push, destructive Git operations, credentials, raw terminal input/output, private keys, SQLite runtime DB, or generated production artifacts committed. Do not deploy publicly, modify other services or infrastructure without authorization.

## 2. Locate and preserve the exact approved handoff

Expected: `~/storage/Downlaods/workdeck-v1.1-handoff.zip` (user-provided spelling). Also try `~/storage/Downloads/workdeck-v1.1-handoff.zip` and `~/Downloads/workdeck-v1.1-handoff.zip`. Search reasonable local downloads for the exact filename if necessary; do not silently substitute v1.0 or another archive. If not found, ask.

Inspect archive entries before extracting, reject unsafe paths, run `unzip -t`, then from extracted root `sha256sum -c verification/SHA256SUMS`. This is the approved Site source, not reconstructed. Site project appgprj_6b24e29c7db481919e1305fe84e10dfe, version 8, Git f569686e815e2e4891e1ecee7bf7be437c1bcf02. Live reference: https://workdeck-terminal-prototype-s19ys.sparklingpanda32.chatgpt.site.

Read README.md, AGENTS.md, docs/UI-UX.md, docs/STACK.md, docs/ARCHITECTURE.md, docs/API-CONTRACTS.md, docs/ARTIFACTS.md, docs/ROADMAP.md, design/README.md and actual frontend/index.html, style.css, app.js. Inspect the interactive reference locally via `python3 -m http.server 8080 --bind 127.0.0.1` from handoff root, compare desktop 1440×810 and mobile 390×844 reference wrappers. Preserve the verified original files in the historical `design/reference/v1.1/` (do not edit them); implement design behavior from active `design/reference/v1.2/`. The handoff frontend uses simulated data, fake shell and generated sample artifacts to demonstrate UI only.

Productionize the markup, CSS tokens/cascade and interactions using React components separately. Never restyle independently. Keep original reference byte-identical; use it in visual regression tests. Prototype data, label, mock auth/Git, fake terminal and sample artifact contents do not belong in production. If previous v1.0 prompt or handoff conflicts, this v1.1 prompt and version 8 reference supersede them. For ordinary engineering decisions use docs; if materially ambiguous, document choice and ask only for product or infrastructure decisions beyond scope.

## 3. Selected technology stack and structure

React + strict TypeScript + Vite, original CSS, React Router, Zustand UI state, TanStack Query server state; xterm.js + FitAddon. Backend Node.js supported LTS + strict TypeScript + Fastify + authenticated WebSocket + SSE, node-pty, tmux, OpenSSH and Git CLI. SQLite with Drizzle ORM/migrations. Artifact host file streaming, bounded streaming ZIP generator/library, scoped CLI and configured discovery. PWA support and Web Push/VAPID. pnpm workspaces, ESLint, Prettier, Vitest, Playwright, GitHub Actions. Verify/pin current compatible dependencies and runtime hook/plugin APIs from official docs before implementation.

Single service serves the SPA/API on same origin. Native Linux/systemd first; Docker/Compose where proven compatible with native PTY, SSH, tmux, filesystem; private Tailscale/HTTPS. No Django/Next/Nx/Turborepo/PostgreSQL/Redis/Kubernetes, unnecessary component framework, microservices, separate file storage, AI API or orchestration. No extra services to support artifacts.

Suggested layout:
```text
apps/web/              # React production UI
apps/server/           # modular Fastify API, auth, host, terminal, Git, activity, artifacts
packages/shared/       # schemas/types
packages/database/     # Drizzle schemas and migrations
integrations/          # Claude Code and OpenCode supported adapters
scripts/               # artifact CLI / setup
design/reference/v1.2/ # active successor handoff; v1.1 remains immutable history
docs/                  # engineering and delivery docs
tests/                 # integration/e2e/security
.github/workflows/
AGENTS.md
README.md
pnpm-workspace.yaml
.env.example
docker-compose.yml
```

## 4. Product and immutable design requirements

Session = project workspace associated with selected machine and root directory; terminal = independent persistent CLI instance in it; artifact = registered/discovered file for retrieval; activity = scoped event. Preserve vocabulary and stable IDs.

- Landing full-width sessions, no sidebar; whole card clickable, folder/name inline, search/new session and contextual actions, no redundant Open Session CTA. Neutral charcoal styling; no dashboard filler.
- Wizard Connection → Directory → Name, minimal step links, local means backend host (not browser) or remote SSH, validate/retry host authentication and host key; password ephemeral or secure keyring only with user consent, support config/key/agent. Directory paste or real target browse, Git probe. New project starts empty.
- Workspace desktop 258px fixed sidebar (no resize/collapse), visibly bordered terminal cards with selected/hover states, status, branch/runtime, unread and artifact count. Terminal pane maximizes vertical space. Header working directory, footer branch, UTF-8, xterm, selectable font size inside terminal pane only. No tabs, splits, global connected footer, custom AI prompt, editor or task board.
- Project header currently approved: icon-only folder Artifacts and bell Activity, accessible labels/tooltips, count badges overlap upper-right (exact v8 offset left 21px/top 1px). Folder count total artifacts, bell unread events; hide zero. Keep host and settings. No text labels or detached badges.
- Terminal creation: name; exactly three directory choices (session root, automatic worktree create-or-reuse, custom directory paste/browse). Automatic mode disabled with clear reason if Git unavailable, no repo or no commit. Launch shell, Claude Code, OpenCode, custom command as native terminal, verify binary; return to underlying shell when CLI exits where feasible. Same worktree may be shared.
- Worktree default sibling `<project>-worktrees/<terminal-slug>`; editable default branch `workdeck/<slug>`; update generated default until user overrides, reset returns to default. Searchable base ref defaults to branch checked out in root at modal open (not always main); local and locally known remote refs; no auto fetch. Existing checkout reuse actual location, base irrelevant; existing branch without checkout create without -b; new branch from selected base commit. Preview actual path/action. Validate ref and path, serialize per repo common-dir, recheck plan at commit; conflicts fail safely. Detached/unborn explicit states. Never force or reset or stash, delete worktree/branch or change primary root when stopping/removing terminals or project. Rename metadata only.
- Activity panel project-scoped, all/unread, mark all, relevant source/title/details/time, ordinary event focuses existing terminal and marks read, never restarts shell. Track transport/process/runtime separately. Do not infer done from idle or nested subagent.
- Settings sound and push switches automatically save, no Done/Save/footer, no font duplication or reset demo. Failure rolls back, permission state honest. Mobile project list → terminal list → full-screen terminal, safe areas, Esc/Tab/Ctrl/Alt/arrows/paste, resize with keyboard, notifications deep-link. No AI-specific prompting.
- Artifacts: see next section. Preserve production-relevant approved layout; use separate source-backed view for comparison. Production additions for real validation, errors, accessibility and secure auth are allowed without cosmetic redesign.

## 5. Artifacts (required, not optional backlog)

Project folder icon opens consolidated artifact drawer across all terminals including project-only attribution. Each terminal card has clickable artifact count, including zero; opens its scope without selecting/restarting terminal. Desktop temporary 440px max right overlay; mobile same drawer full-screen. No additional permanent sidebar. Search name/path/source, terminal/type filters, count, row checkbox, select all visible, clear, actual filename/size/source/time/type, individual download; bulk ZIP with selected IDs. Preview Markdown/JSON/text as inert text, images safely, ZIP entry listing (no extraction); unsupported/oversized show metadata/download. Back, Copy path, Open terminal if source still exists, Download. Close returns to prior screen, artifact notifications mark read and open scoped drawer. Ordinary notifications focus terminal. Clicking an artifact cannot start a shell or upload to ChatGPT automatically.

Actual files remain on host; SQLite metadata only. Use two complementary mechanisms: configured scoped artifact roots with bounded watch/poll (opt-in, no scanning whole repository), plus explicit CLI `workdeck artifact add ./HANDOFF.md ./review.zip`. CLI usable from all runtimes, target-side actual cwd and scoped project/terminal instance registration, secure remote path. Explicit registration establishes associated terminal; shared checkout discovery cannot claim which terminal created the file, show project level where unknown. Deduplicate path by host/project, update metadata from target; batch meaningful relevant artifact event, no notification spam. Registry records nullable terminal/source snapshot, path, name, MIME, size, timestamps, source, optional hash, availability. Removed terminal files remain accessible at project scope; deleting project/terminal/config never deletes original files.

Authenticated file streaming over local/SSH target; reject arbitrary download paths, cross-project IDs, symlink escapes, traversal, nonregular files; safe filenames, nosniff and force active/untrusted content to attachment; size/count/recursion/time/concurrency limits. Previews bounded and inert, no archive extraction. ZIP streaming with collision-safe grouped entries, verify all IDs before download and handle interrupted/unreachable/changed files explicitly. No full remote file buffering, no S3 or MinIO. Actual bytes and checksum tests; no fake artifact registration, mock downloads or synthetic samples in production. All details and acceptance in docs/ARTIFACTS.md, corresponding API and architecture extensions.

## 6. Backend contract and security

Implement shared validated TypeScript schemas. SQLite migrations/WAL/FKs, persistent host/project/terminal/worktree/activity/preferences/subscriptions/operations/artifact metadata. Transactional create + idempotency, reconcile desired state against target, no raw terminal logs or keystrokes. Bind host credentials securely, verify known host keys; no plaintext passwords/keys in SQLite, no insecure host-key bypass, no arbitrary host/path/command interpolation. Secure local login or trusted reverse proxy identity with application-level session/CSRF, authenticated REST/WebSocket/SSE, Origin, per-ID auth, short-lived single-use attachment tickets, rate/size limits. Remote account has intentional code execution; default nonpublic private access, run least privileges, no public exposure, redacted logs and safe error messages.

Dedicated tmux namespace/socket per immutable project ID; separate tmux session per terminal ID on actual target, local or remote. Attach via node-pty or SSH PTY to tmux session; xterm raw VT bytes, true native TUIs/UTF-8/ANSI, Ctrl-C, resize, copy/paste, scrollback. tmux internal navigation/status hidden, no default tmux UI or modifications to user's tmux. WSS binary I/O and typed control frames; one explicit writer takeover policy; bound backpressure, do not replay input. Detach on browser disconnect and backend restart, reconcile existing processes; don't create duplicate shells. SSH disconnect => unknown/disconnected, not stopped. Host reboot may lose process; offer explicit restart, never claim survival. Stop/restart/delete explicit confirmed, only managed ID affected; preserve data.

Implement real filesystem list/probes and Git worktrees on target. Runtime detection: verify supported official Claude Code hooks and OpenCode plugins against installed versions, normalize foreground turn started/completed, input/approval/error/exit where actually observed; scoped authenticated event token, dedup and stale-instance rejection, nested subagent signals not counted as foreground completion. A CLI integration failure must not stop terminal. Generic bell may mean attention, not task completion. Do not store AI responses or implement agent orchestration. In-app activity, read/unread, push/sound settings, PWA, VAPID subscription lifecycle, deep link to terminal or artifact view as appropriate. No notification claims until verified against platform. Test iOS physical limitations if available.

## 7. Milestone execution

Read roadmap, then execute all gates autonomously. Do not stop after scaffolding or ask for approval for ordinary engineering. Each gate: implement, test, compare UI where applicable, fix failures, update roadmap/worklog, commit and push verified results. Keep one primary branch initially; use limited parallel execution only for independently testable slices once contracts stable.
- G0 — initialize Git + private GitHub, verify handoff, pin stack, workspace, auth decisions, migrations, CI, compare baseline.
- G1 — genuine terminal/native TUI, auth/WSS, local tmux, attach/detach/resizes, reconnect and backend restart.
- G2 — production React UI, SQLite session/terminal CRUD/lifecycle, sidebar/header/footer/wizard empty sessions, local root/custom, settings/font, no demo.
- G3 — SSH/authentication and target filesystem, Git probes and safe automatic worktree, launch types, local/remote reconnect/reuse/dirty preservation.
- G4 — real runtime integrations and activity, unread/read, click terminal, optional notification events.
- G4A — artifact registry and discovery/explicit scoped CLI, real local/SSH file preview/download/ZIP, correct attribution, project/terminal scope, artifact activity, persistence and security; v8 UI fidelity.
- G5 — mobile/PWA, keyboard/resize, sound and push, terminal/artifact deep links, settings autosave, two-device recovery.
- G6 — production hardening, security, backup/restore and migrations, systemd and optional Compose, Tailscale HTTPS documentation, test/failure matrix, final visual comparison, clean repo and pushes.

Security starts at G1/auth not G6. Ask only for missing credentials, conflicting repos, destructive operations, genuine material product change, or external deployment/infrastructure authorization. Never fabricate evidence. If external hardware/runtime unavailable, document actual implemented behavior and unverified conditions rather than declaring full success.

## 8. Acceptance and documentation

Run tests with Vitest and Playwright, CI build/lint/typecheck, local and SSH end-to-end where available. Include tests in all docs: empty local/remote session, non-Git/Git branch and dirty existing worktree, invalid/conflicting paths, parallel create, SSH host verification, native TUI/resize/control keys, persistence and writer takeover, disconnect/backend restart/host reboot truthfulness, activity correctness with event dedupe, no production mock, responsive design and settings persistence; G4A test actual bytes, ZIP CRC and grouping, local+remote, shared worktree attribution, duplicate names, project-only records, missing/changed/deleted/unreachable source, safe previews, symlink/traversal/IDOR, bounded file size, no data deletion, activity link; mobile artifacts close/preview/download. Compare actual Playwright screenshots with same viewport of immutable prototype (1440×810 and 390×844). Explicitly note differences and physical-device/external-runtime test gaps.

Maintain AGENTS.md, README.md, docs/PRODUCT.md, UI-UX.md, STACK.md, ARCHITECTURE.md, API-CONTRACTS.md, ARTIFACTS.md, ROADMAP.md, WORKLOG.md, SECURITY.md, DEPLOYMENT.md, TESTING.md, DECISIONS.md. Record exact commands, test output, decisions, risks, rollback and recovery, gate completion, screenshots; docs track implemented reality. README prerequisites, install, local commands, production setup (auth, HTTPS, Tailscale, native PTY and SSH prerequisites, hook/registration, artifact roots, PWA/push, backup, troubleshooting).

## 9. Definition of done and final report

Private GitHub repo exists and synced; clean working tree; entire approved product implemented with real services, all gate tests pass or clearly documented unavailable external validation; no mock data in production, no unrelated feature expansion. Deployment instructions verified to extent permitted. Do not claim production-ready without evidence.

Deliver: GitHub URL, local path, final SHA, gate summary, features, tests with actual outcomes, screenshots, startup/deploy instructions, known limitations/manual verification. Proceed now: inspect environment, verify gh and handoff, initialize repository, commit/push G0, then execute all gates including G4A. The UI/UX is final; make it real.
