/**
 * Target-side Git primitives shared by Git inspection and worktree creation.
 * Every Git invocation is an explicit argv passed through TargetRunner; in
 * particular, branch discovery is deliberately local-only (never fetches).
 */
import path from 'node:path';
import { runTarget, type TargetHost } from '../target/runner.js';
import { AppError } from '../errors.js';
import { ERROR_CODES } from '@workdeck/shared';

const TIMEOUT = 20_000;
const repositoryLocks = new Map<string, Promise<void>>();

export async function withGitLock<T>(hostId: string, commonDir: string, action: () => Promise<T>): Promise<T> {
  const key = `${hostId}\0${commonDir}`;
  const previous = repositoryLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => { release = resolve; });
  const queued = previous.then(() => next);
  repositoryLocks.set(key, queued);
  await previous;
  try { return await action(); }
  finally {
    release();
    if (repositoryLocks.get(key) === queued) repositoryLocks.delete(key);
  }
}

export interface GitState {
  available: boolean;
  isRepo: boolean;
  root: string | null;
  commonDir: string | null;
  currentBranch: string | null;
  head: string | null;
  detached: boolean;
  unborn: boolean;
  branches: Array<{ ref: string; label: string; kind: 'local' | 'remote'; commit: string }>;
  worktrees: Array<{ path: string; branch: string | null; head: string | null }>;
}

export async function git(host: TargetHost, dataDir: string, cwd: string, args: string[]) {
  try {
    return await runTarget(host, ['git', '-C', cwd, ...args], {
      dataDir, control: true, timeoutMs: TIMEOUT, maxBufferBytes: 1024 * 1024,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { code: 127, stdout: '', stderr: 'git unavailable' };
    throw error;
  }
}

async function output(host: TargetHost, dataDir: string, cwd: string, args: string[]): Promise<string | null> {
  const result = await git(host, dataDir, cwd, args);
  return result.code === 0 ? result.stdout.trim() : null;
}

export async function inspectGit(host: TargetHost, dataDir: string, cwd: string): Promise<GitState> {
  const state: GitState = {
    available: false, isRepo: false, root: null, commonDir: null,
    currentBranch: null, head: null, detached: false, unborn: false,
    branches: [], worktrees: [],
  };
  const version = await git(host, dataDir, cwd, ['--version']);
  if (version.code !== 0) return state;
  state.available = true;
  const top = await output(host, dataDir, cwd, ['rev-parse', '--show-toplevel']);
  if (top === null) return state;
  state.isRepo = true;
  state.root = top;
  const common = await output(host, dataDir, top, ['rev-parse', '--git-common-dir']);
  state.commonDir = common === null ? null : path.posix.resolve(top, common);
  const symbolic = await output(host, dataDir, top, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  state.currentBranch = symbolic;
  state.detached = symbolic === null;
  state.head = await output(host, dataDir, top, ['rev-parse', '--verify', 'HEAD']);
  state.unborn = state.head === null;
  const refs = await output(host, dataDir, top, [
    'for-each-ref', '--format=%(refname)%09%(objectname)', 'refs/heads', 'refs/remotes',
  ]);
  if (refs !== null) {
    for (const line of refs.split('\n')) {
      const [ref = '', commit = ''] = line.split('\t');
      if (!ref || !commit || ref.endsWith('/HEAD')) continue;
      const kind = ref.startsWith('refs/heads/') ? 'local' : 'remote';
      state.branches.push({
        ref, label: ref.replace(/^refs\/(heads|remotes)\//, ''), kind, commit,
      });
    }
  }
  const listing = await output(host, dataDir, top, ['worktree', 'list', '--porcelain']);
  if (listing !== null) {
    for (const block of listing.split(/\n\n/)) {
      const worktreePath = /^worktree (.+)$/m.exec(block)?.[1];
      if (!worktreePath) continue;
      state.worktrees.push({
        path: worktreePath,
        head: /^HEAD ([0-9a-f]+)$/m.exec(block)?.[1] ?? null,
        branch: /^branch (.+)$/m.exec(block)?.[1] ?? null,
      });
    }
  }
  return state;
}

export async function validateBranch(host: TargetHost, dataDir: string, cwd: string, branch: string): Promise<void> {
  const result = await git(host, dataDir, cwd, ['check-ref-format', '--branch', branch]);
  if (result.code !== 0) {
    throw new AppError(ERROR_CODES.INVALID_BRANCH, 'The branch name is not valid.', { field: 'branch' });
  }
}

/** POSIX path containment; both paths must already be canonicalized by target probes. */
export function pathIsWithin(parent: string, child: string): boolean {
  const relative = path.posix.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.posix.isAbsolute(relative));
}
