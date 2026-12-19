import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { inspectGit, validateBranch, git } from './git.js';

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
});
