import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { inspectGit, validateBranch, git, withGitLock } from './git.js';

const host = { kind: 'local', hostname: null, port: null, username: null } as const;
let root: string | undefined;
function command(cwd: string, ...args: string[]) {
  return execFileSync(args[0]!, args.slice(1), { cwd, encoding: 'utf8' });
}
async function repo(): Promise<string> {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'workdeck-git-'));
  command(root, 'git', 'init', '-b', 'main');
  command(root, 'git', 'config', 'user.email', 'test@example.invalid');
  command(root, 'git', 'config', 'user.name', 'Test');
  await fs.writeFile(path.join(root, 'file.txt'), 'initial\n');
  command(root, 'git', 'add', 'file.txt');
  command(root, 'git', 'commit', '-m', 'initial');
  return root;
}
afterEach(async () => { if (root) await fs.rm(root, { recursive: true, force: true }); root = undefined; });

describe('target Git inspection', () => {
  it('reports local/remote-tracking refs without fetching and handles a non-main root branch', async () => {
    const dir = await repo();
    command(dir, 'git', 'branch', 'feature');
    command(dir, 'git', 'update-ref', 'refs/remotes/origin/remote-only', 'HEAD');
    command(dir, 'git', 'checkout', 'feature');
    const before = command(dir, 'git', 'show-ref');
    const state = await inspectGit(host, '', dir);
    expect(state.currentBranch).toBe('feature');
    expect(state.branches.map((branch) => branch.label)).toContain('origin/remote-only');
    expect(command(dir, 'git', 'show-ref')).toBe(before);
    await validateBranch(host, '', dir, 'workdeck/valid');
    await expect(validateBranch(host, '', dir, '../escape')).rejects.toThrow();
  });

  it('performs real worktree creation with existing branch and new branch from chosen base', async () => {
    const dir = await repo();
    command(dir, 'git', 'checkout', '-b', 'non-main');
    await fs.writeFile(path.join(dir, 'non-main.txt'), 'base\n');
    command(dir, 'git', 'add', 'non-main.txt');
    command(dir, 'git', 'commit', '-m', 'non-main');
    const existing = `${dir}-existing`;
    const created = `${dir}-created`;
    expect((await git(host, '', dir, ['worktree', 'add', existing, 'main'])).code).toBe(0);
    expect((await git(host, '', dir, ['worktree', 'add', '-b', 'workdeck/new', created, 'HEAD'])).code).toBe(0);
    expect((await inspectGit(host, '', dir)).worktrees.map((item) => item.path)).toContain(existing);
    expect(command(created, 'git', 'branch', '--show-current')).toBe('workdeck/new\n');
  });

  it('keeps root dirty state and files untouched while a worktree is added', async () => {
    const dir = await repo();
    await fs.writeFile(path.join(dir, 'file.txt'), 'user edits\n');
    await fs.writeFile(path.join(dir, 'untracked.txt'), 'user file\n');
    const status = command(dir, 'git', 'status', '--porcelain');
    const head = command(dir, 'git', 'rev-parse', 'HEAD');
    const checkout = `${dir}-safe`;
    expect((await git(host, '', dir, ['worktree', 'add', '-b', 'workdeck/safe', checkout, 'HEAD'])).code).toBe(0);
    expect(command(dir, 'git', 'status', '--porcelain')).toBe(status);
    expect(command(dir, 'git', 'rev-parse', 'HEAD')).toBe(head);
    expect(await fs.readFile(path.join(dir, 'file.txt'), 'utf8')).toBe('user edits\n');
    expect(await fs.readFile(path.join(dir, 'untracked.txt'), 'utf8')).toBe('user file\n');
  });

  it('rejects invalid refs, occupied paths, symlinks and traversal without changing repository state', async () => {
    const dir = await repo();
    await expect(validateBranch(host, '', dir, '../outside')).rejects.toThrow();
    const before = command(dir, 'git', 'show-ref');
    const occupied = `${dir}-occupied`;
    await fs.mkdir(occupied);
    await fs.writeFile(path.join(occupied, 'keep.txt'), 'keep');
    expect((await git(host, '', dir, ['worktree', 'add', occupied, 'main'])).code).not.toBe(0);
    const link = `${dir}-link`;
    await fs.symlink(occupied, link);
    expect(await fs.realpath(link)).toBe(await fs.realpath(occupied));
    expect((await git(host, '', dir, ['worktree', 'add', link, 'main'])).code).not.toBe(0);
    expect(await fs.readFile(path.join(occupied, 'keep.txt'), 'utf8')).toBe('keep');
    expect(command(dir, 'git', 'show-ref')).toBe(before);
  });

  it('detects a stale branch preview and serializes create operations by host/common-dir', async () => {
    const dir = await repo();
    const preview = await inspectGit(host, '', dir);
    const base = preview.head!;
    command(dir, 'git', 'branch', 'workdeck/taken');
    const fresh = await inspectGit(host, '', dir);
    expect(fresh.branches.some((branch) => branch.ref === 'refs/heads/workdeck/taken')).toBe(true);
    expect(fresh.head).toBe(base);

    let active = 0;
    let maximum = 0;
    const work = () => withGitLock('host-a', `${dir}/.git`, async () => {
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active -= 1;
    });
    await Promise.all([work(), work(), work()]);
    expect(maximum).toBe(1);
    let otherHostActive = 0;
    await Promise.all([
      withGitLock('host-b', `${dir}/.git`, async () => { otherHostActive += 1; await new Promise((resolve) => setTimeout(resolve, 20)); }),
      withGitLock('host-c', `${dir}/.git`, async () => { otherHostActive += 1; await new Promise((resolve) => setTimeout(resolve, 20)); }),
    ]);
    expect(otherHostActive).toBe(2);
  });
});
