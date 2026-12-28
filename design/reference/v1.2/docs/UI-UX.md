# Final UI/UX specification

## Design authority and scope
The unmodified files in frontend/ are the canonical pixel and interaction baseline. Preserve CSS tokens, icon paths, spacing, type, card states, modal hierarchy, responsiveness, and terminal chrome. Neutral charcoal surfaces (#141414 page, #191919 panel, #1b1b1b header, #111111 terminal); restrained semantic status colors; UI system font, monospace terminal. Use the original CSS cascade rather than approximating the tokens. No landing embellishments or redundant controls.

In production, replace mock state and terminal surface with real data and xterm.js; changes needed for real auth, connection errors, accessibility, and runtime status are functional requirements, not permission to restyle.

## Information architecture and workflows

### Sessions (landing)
Full-width page, no sidebar. Cards are the click target; folder icon/name inline, target host, path, terminal counts, state indicators and recent access. Search name/path/host. New session is the only primary creation CTA; no Open Session button. Overflow supports rename/remove with confirmation. Opening an existing session resumes its workspace and last selected terminal without launching duplicate processes.

### New session (three-step modal)
1. Connection: Local machine (Workdeck backend host, never the browser device) or SSH. For SSH specify host, user, port, authentication (existing SSH config, key or password), verify host identity and authenticate before browsing; show connection errors inline with retry. Never accept credentials in demo.
2. Directory: paste/type or Browse on the selected host; support parent/home navigation and choose folder; validate real accessible absolute directory, detect Git and current branch. Non-Git is valid. Never initialize Git automatically.
3. Name: default suggested directory basename, editable, summary of host/path and 0 terminals. Create an empty session, then allow terminal creation. Connection/directory/name progress is compact horizontal stepper; completed steps navigable; current highlighted; future subdued. Cancel/back/continue; no progress bars or dense wizard chrome. Preserve input when stepping back; invalidate dependent directory probe when target changes. Keep errors visible and avoid double submission.

### Project workspace (desktop)
Project header: back to sessions, folder/name, host/connection state, icon-only folder Artifacts and bell Activity controls, and Settings. Sidebar fixed 258 CSS px, no drag/collapse, separate full-height list scroll. Each terminal is a distinct bordered card with readable name, status, runtime, branch/path information where shown in source, unread count and menu; hover and selected states distinct. Add New terminal and sidebar count. Right side: terminal name and current working directory in header plus overflow; terminal occupies all remaining vertical room; footer belongs to terminal pane only: branch, UTF-8, xterm, font px selector. No separate connection footer or full-width terminal footer. No tabs, split panes, custom AI chat bubble/prompt, editor or agent task dashboard. Empty projects show the approved empty-state action.

### New terminal modal
Terminal name first. Exactly three directory modes:
- Session directory: run at the project session root.
- Automatic worktree: only available when Git and a usable repository/commit are available. Explain disabled reason (missing Git, no repository, unborn HEAD). Create or reuse grouped sibling checkout as described below.
- Custom directory: path entry plus target-side browsing; may be outside session root on same host subject to policy.

Auto mode worktree settings: branch name editable, initial workdeck/<slug of terminal name>; generated value changes with name until manually overridden, reset returns to generation. Searchable base dropdown defaults to branch currently checked out in session directory when opening modal (not hardcoded main). Show local branches and existing locally known remote-tracking refs; no silent fetch. If detached HEAD, display explicit HEAD commit and require or suggest a valid base; no invented branch. For known existing branch/checkout the base field is irrelevant; clearly label reuse, preserve changes. Preview actual checkout directory and whether create/reuse. Confirm changed plan or conflict, never overwrite.

Worktree layout: <session-directory>-worktrees/<terminal-slug> (grouped sibling of session root). Resolve canonical main checkout/repository and Git common-dir identity on the selected host. If branch already checked out anywhere, reuse its actual path if accessible and allowed, including existing worktrees outside the managed folder. Existing branch without checkout gets a new worktree without -b. New branch uses chosen base commit. If destination exists but is unrelated, fail safely, surface conflict and let user adjust terminal name/branch; no forced checkout, auto-delete, hard reset, stash, prune or branch switch in primary directory. Serialize creation per Git common-dir; repeat probe immediately before execution. Multiple terminals may intentionally use the same checkout; no agent orchestration. Renaming/removing a terminal never renames/removes Git data.

Launch options: Default shell, Claude Code, OpenCode, Custom command. Run on selected target in resolved directory; keep native CLI TUI. Verify installed binary and return useful failure, never silently substitute. Prefer an interactive shell remaining after dedicated startup command exits; terminal can report exit without killing shell. Custom command intentionally executes as user's account. Preserve real TTY input, output, resize and scrollback behavior.

### Project activity
Notifications are popover-only and the bell popover is the sole interface for recent and historical items; no history button, drawer, modal, or page. Keep All/Unread, Mark all read, close/Escape, and a vertically scrollable viewport-aware bounded-height list. Older items remain reachable through pagination, incremental loading, or an equivalent in-popover mechanism. Preserve persistence, read state, timestamps, project/session associations, and contextual actions. Use a compact left-aligned hierarchy, wrap long text, and provide honest loading, empty, and error states. Keep the interface usable on desktop and mobile. Selecting an ordinary runtime event marks it read and focuses its associated terminal (mobile navigates to terminal screen). Unread indicators remain on terminal cards. Deleted terminal events may remain, but navigation must show unavailable and never focus another terminal. Notifications can be turn complete, needs input, permission requested, runtime error; do not infer completion solely from inactivity or nested subagents. Distinguish observed state from unknown. No model API or agent coordination.

### Settings
Sound and push notification switches save immediately; no Done CTA, no reset prototype data action, no font-size setting (font control in terminal footer). Persist per user; show save failure and rollback. Push opt-in requires browser permission/subscription; if denied, explain and reflect actual status. Close via X, Escape or backdrop as appropriate; no save-on-close implication.

### Mobile
At <=680 CSS px, landing → project terminal list → focused terminal; use back navigation to list and then sessions. Activity event deep link selects terminal; show compact header and terminal footer, scrollable/full-height modal content, helper keys Esc, Tab, Ctrl, Alt, arrows and Paste. Ensure virtual keyboard does not cover input; measure visualViewport, fit terminal on resize, avoid page-wide horizontal scroll. Respect safe areas, accessible touch targets, keyboard focus, native copy/paste. Sidebar not resizable; mobile list navigation replaces desktop layout rather than collapsing desktop sidebar.

## Production-only differences from exact exported prototype
- Remove demo-only landing label “Interactive prototype”, mock connection notices, fictional seed projects and hardcoded paths/branches; preserve design geometry and normal empty states. No prototype data in production settings or runtime.
- SSH/Git/folder/terminal/notification data are simulated in original. Real xterm.js replaces HTML prompt simulation; settings persist via API; use secure host/auth UI and accurate status.
- Use observed host connection state, not always green; separate transport from process/agent state. Avoid false “done” from inactivity.
- Add functional validation, error/focus handling and accessible semantics without cosmetic redesign. Screenshot/reference wrappers are artifacts, not app routes.

## Acceptance
Original viewport references establish design review at desktop 1440×810 and mobile 390×844. Verify empty and populated landing/workspace, wizard back/edit/cancel, Git-disabled state, current non-main base, existing branch/worktree reuse, modal scrolling, font footer only, settings persistence, project notification click focus, mobile keyboard/resize and reconnect. No cross-project notification leaks or terminal navigation through a different project. Production empty starts first-use only until session created.

## v1.1 artifact management

See ARTIFACTS.md for the approved extension. Project header folder and bell are icon-only, with slight upper-right overlapping counts (final badge offset left 21px, top 1px). Use the exact v8 CSS. Temporary artifact drawer preserves desktop terminal width and becomes full-screen on mobile. Terminal card counts are access controls, not notifications. Click artifact activity opens artifact scope; ordinary events still focus terminal. All example files and generated sample content are prototype-only.
