/**
 * Constants for the Workdeck typed API contract layer.
 *
 * Values mirror docs/API-CONTRACTS.md and docs/ARCHITECTURE.md conventions.
 * Constants only — no behavior, no mock data.
 */

/** API version prefix used by every REST path (`/api/v1/...`). */
export const WORKDECK_API_VERSION = 'v1';

/** Terminal font pixel sizes offered by the approved UI baseline. */
export const FONT_SIZES = [10, 12, 14, 16, 18, 20, 22] as const;

/** A valid `Terminal.fontPx` / `PatchTerminalBody.fontPx` value. */
export type FontSize = (typeof FONT_SIZES)[number];

/** Branch prefix Workdeck uses for branches it creates in a worktree plan. */
export const WORKTREE_BRANCH_PREFIX = 'workdeck/';

/** Sibling directory suffix for the canonical worktree root (`<session-root>-worktrees`). */
export const WORKTREE_DIR_SUFFIX = '-worktrees';

/** Dedicated tmux socket namespace per project (`tmux -L wd-<projectId>`). */
export const TMUX_SOCKET_PREFIX = 'wd-';

/** Distinct tmux session name per terminal (`wd-t-<terminalId>`). */
export const TMUX_SESSION_PREFIX = 'wd-t-';
