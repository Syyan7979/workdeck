import { describe, expect, it } from 'vitest';
import {
  FONT_SIZES,
  TMUX_SESSION_PREFIX,
  TMUX_SOCKET_PREFIX,
  WORKDECK_API_VERSION,
  WORKTREE_BRANCH_PREFIX,
  WORKTREE_DIR_SUFFIX,
} from './constants.js';

describe('shared constants', () => {
  it('keeps the baseline font sizes in ascending order', () => {
    expect([...FONT_SIZES]).toEqual([10, 12, 14, 16, 18, 20, 22]);
  });

  it('uses the API version the REST paths are mounted under', () => {
    expect(WORKDECK_API_VERSION).toBe('v1');
  });

  it('keeps the worktree and tmux naming conventions', () => {
    expect(WORKTREE_BRANCH_PREFIX).toBe('workdeck/');
    expect(WORKTREE_DIR_SUFFIX).toBe('-worktrees');
    expect(TMUX_SOCKET_PREFIX).toBe('wd-');
    expect(TMUX_SESSION_PREFIX).toBe('wd-t-');
  });
});
