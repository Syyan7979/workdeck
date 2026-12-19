/**
 * The real, cheap git probe — on the LOCAL host via execFile and on SSH
 * targets through the TargetRunner (`git -C <root> rev-parse …`), always
 * with an explicit argv. A missing git binary (locally ENOENT, remotely a
 * 127 "command not found") is reported as `available:false`, never an
 * error; a git that runs but fails means "present, not a repo".
 */
import type { GitInfo } from '@workdeck/shared';
import { runTarget, type TargetHost } from './runner.js';

const GIT_PROBE_TIMEOUT_MS = 10_000;

async function gitRun(
  host: TargetHost,
  dataDir: string,
  root: string,
  args: string[],
): Promise<{ ok: boolean; missing: boolean; stdout: string }> {
  const argv = ['git', '-C', root, ...args];
  try {
    const result = await runTarget(host, argv, {
      dataDir,
      timeoutMs: GIT_PROBE_TIMEOUT_MS,
      maxBufferBytes: 64 * 1024,
      control: true,
    });
    if (result.code === 0) return { ok: true, missing: false, stdout: result.stdout.trim() };
    // ssh-level failure (255) or timeout: no honest observation possible.
    if (host.kind === 'ssh' && (result.code === 255 || result.code === 124)) {
      return { ok: false, missing: true, stdout: '' };
    }
    // Remote "git: command not found" → the target has no git binary.
    const missing = result.code === 127 || /command not found/.test(result.stderr);
    return { ok: false, missing, stdout: '' };
  } catch (error) {
    // Local ENOENT: git binary absent.
    if (host.kind === 'local' && (error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: false, missing: true, stdout: '' };
    }
    throw error;
  }
}

/** Probe the git state of `root` on the target (identical shape to G2). */
export async function probeGitOnTarget(
  host: TargetHost,
  dataDir: string,
  root: string,
): Promise<GitInfo> {
  const git: GitInfo = {
    available: false,
    isRepo: false,
    currentBranch: null,
    head: null,
    worktreeEnabled: false,
    reason: 'worktree support arrives in G3',
  };

  let insideWorkTree: string;
  try {
    const first = await gitRun(host, dataDir, root, ['rev-parse', '--is-inside-work-tree']);
    if (first.missing) return git;
    if (!first.ok) {
      // git ran and failed: present, but not a usable repo at this path.
      git.available = true;
      return git;
    }
    insideWorkTree = first.stdout;
  } catch {
    // Transport-level surprises are reported as "not available" — never a
    // fabricated observation.
    return git;
  }

  git.available = true;
  if (insideWorkTree !== 'true') return git;
  git.isRepo = true;

  try {
    const branch = await gitRun(host, dataDir, root, ['rev-parse', '--abbrev-ref', 'HEAD']);
    git.currentBranch =
      branch.ok && branch.stdout !== '' && branch.stdout !== 'HEAD' ? branch.stdout : null;
  } catch {
    // Detached or unborn HEAD: observed as null, never fabricated.
  }
  try {
    const head = await gitRun(host, dataDir, root, ['rev-parse', '--verify', 'HEAD']);
    git.head = head.ok && head.stdout !== '' ? head.stdout : null;
  } catch {
    git.head = null; // unborn HEAD
  }
  return git;
}
