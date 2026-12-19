/**
 * G1 terminal foundation — full-stack acceptance (runs at integration: it
 * needs the parallel server tasks' auth/projects/terminals/WS endpoints,
 * which are absent from individual task worktrees).
 *
 * Real everything: builds the server from source, spawns it with a temp
 * DATA_DIR/DB against 127.0.0.1:8787, spawns the Vite dev server on 5173
 * (its /api and /terminal-stream proxies), then drives a real browser:
 * login → create project (temp dir) → create terminal → open pane → wait
 * for a real shell prompt → type → read the echo from the xterm buffer →
 * resize → keep typing → reload and reattach (the tmux session must have
 * survived the browser disconnect) → verify raw unauthenticated REST 401s.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const serverPort = 8787;
const webPort = 5173;
const webOrigin = `http://127.0.0.1:${webPort}`;
const serverOrigin = `http://127.0.0.1:${serverPort}`;
const password = 'g1-test-password';

let serverProcess: ChildProcess | null = null;
let viteProcess: ChildProcess | null = null;
let dataDir = '';
let projectRootDir = '';
let createdProjectId = '';

/** Capture child output into the test log so spawn failures show their cause. */
function captureOutput(child: ChildProcess, label: string): string[] {
  const lines: string[] = [];
  const record = (chunk: Buffer | string | null): void => {
    if (chunk === null) return;
    for (const line of chunk.toString('utf8').split('\n')) {
      if (line.trim() === '') continue;
      lines.push(line);
      console.log(`[${label}] ${line}`);
    }
  };
  child.stdout?.on('data', record);
  child.stderr?.on('data', record);
  child.on('exit', (code, signal) => {
    const exitLine = `process exited code=${String(code)} signal=${String(signal)}`;
    lines.push(exitLine);
    console.log(`[${label}] ${exitLine}`);
  });
  return lines;
}

interface ChildWatch {
  label: string;
  child: ChildProcess;
  lines: string[];
}

function childFailureDetail(watches: ChildWatch[]): string {
  return watches
    .map((watch) => `[${watch.label}] ${watch.lines.slice(-30).join(' | ')}`)
    .join('\n');
}

async function waitForUrl(url: string, timeoutMs: number, watches: ChildWatch[] = []): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const response = await fetch(url);
      if (response.ok) {
        return;
      }
    } catch {
      // not up yet
    }
    // A dead child can never become ready: fail loudly with its output.
    for (const watch of watches) {
      if (watch.child.exitCode !== null) {
        throw new Error(
          `${url} never became ready: ${watch.label} exited with code ${watch.child.exitCode}\n${childFailureDetail(watches)}`,
        );
      }
    }
    if (Date.now() > deadline) {
      throw new Error(
        `${url} did not become ready within ${timeoutMs}ms\n${childFailureDetail(watches)}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

test.describe.serial('G1 terminal full stack', () => {
  test.beforeAll(async () => {
    // Build the REAL server (and its workspace deps) from source.
    const tsc = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
    for (const project of ['packages/shared', 'packages/database', 'apps/server']) {
      const result = spawnSync(tsc, ['-p', path.join(repoRoot, project, 'tsconfig.build.json')], {
        stdio: 'inherit',
      });
      if (result.status !== 0) {
        throw new Error(`build failed for ${project} (tsc exited ${result.status})`);
      }
    }

    // Server with an isolated temp database and the G1 test password.
    dataDir = mkdtempSync(path.join('/tmp/opencode', 'wd-g1-data-'));
    serverProcess = spawn(process.execPath, [path.join(repoRoot, 'apps/server/dist/index.js')], {
      cwd: path.join(repoRoot, 'apps/server'),
      env: {
        ...process.env,
        WORKDECK_BIND: '127.0.0.1',
        WORKDECK_PORT: String(serverPort),
        WORKDECK_DATA_DIR: dataDir,
        WORKDECK_DB_PATH: path.join(dataDir, 'workdeck.sqlite'),
        WORKDECK_SESSION_SECRET: 'test-secret',
        WORKDECK_INITIAL_PASSWORD: password,
        WORKDECK_LOG_LEVEL: 'warn',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const serverLines = captureOutput(serverProcess, 'server');
    await waitForUrl(`${serverOrigin}/api/v1/health`, 60_000, [
      { label: 'server', child: serverProcess, lines: serverLines },
    ]);

    // Web dev server: the sanctioned G1 path (5173 proxies /api + /terminal-stream).
    // Spawn vite by its real JS entry with the current node binary — no shell
    // shim, no pnpm task-run state. --host 127.0.0.1 is REQUIRED: vite's
    // default `localhost` bind is ::1-only here, which the 127.0.0.1 origin
    // below could never reach. --strictPort makes a stale listener on 5173
    // fail loudly instead of silently drifting to 5174.
    const viteEntry = path.join(repoRoot, 'apps/web/node_modules/vite/bin/vite.js');
    viteProcess = spawn(
      process.execPath,
      [viteEntry, '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'],
      {
        cwd: path.join(repoRoot, 'apps/web'),
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const viteLines = captureOutput(viteProcess, 'vite');
    await waitForUrl(`${webOrigin}/`, 60_000, [
      { label: 'vite', child: viteProcess, lines: viteLines },
    ]);
  });

  test.afterAll(async () => {
    // Cleanup: the created project's tmux server must not outlive the run.
    if (createdProjectId !== '') {
      spawnSync('tmux', ['-L', `wd-${createdProjectId}`, 'kill-server']);
    }
    serverProcess?.kill('SIGTERM');
    viteProcess?.kill('SIGTERM');
    if (dataDir !== '') {
      rmSync(dataDir, { recursive: true, force: true });
    }
    if (projectRootDir !== '') {
      rmSync(projectRootDir, { recursive: true, force: true });
    }
  });

  test('unauthenticated REST access is rejected', async ({ request }) => {
    // A cookie-less API context (no browser session) must get 401.
    const response = await request.get(`${webOrigin}/api/v1/projects`);
    expect(response.status()).toBe(401);
  });

  test('login → project → terminal → echo → resize → reattach survives reload', async ({ page }) => {
    test.setTimeout(240_000);

    // Login with the real first-run password.
    await page.goto(`${webOrigin}/login`);
    await page.getByLabel('Password').fill(password);
    await page.getByTestId('wd-login-submit').click();
    await page.waitForURL('**/harness');

    // A real temp directory as the project root (plain dir; non-Git is valid).
    projectRootDir = mkdtempSync(path.join('/tmp/opencode', 'wd-g1-root-'));

    // Create the project through the real REST via the harness form.
    await page.getByLabel('Project name').fill('g1-e2e');
    await page.getByLabel('Root path (absolute)').fill(projectRootDir);
    await page.getByTestId('wd-create-project').click();
    const projectRow = page.getByTestId('wd-project-row').first();
    await expect(projectRow).toBeVisible({ timeout: 30_000 });
    createdProjectId = (await projectRow.getAttribute('data-wd-project-id')) ?? '';
    // The harness renders the terminal form only for the SELECTED project —
    // select it exactly like a real user (click, not just visibility).
    await projectRow.click();

    // Create the terminal (fixed root + default shell — the only G1 mode)
    // and open the pane; creation is a 202 Operation the harness polls.
    await page.getByLabel('Terminal name').fill('main');
    await page.getByTestId('wd-create-terminal').click();
    await expect(page.locator('.wd-term-pane')).toBeVisible({ timeout: 60_000 });

    // Wait for a real shell prompt in the xterm buffer (dev-only hook).
    await waitForPrompt(page);

    // Type through the real PTY and read the echo back from the buffer.
    await page.locator('.wd-term-host').click();
    await page.keyboard.type('echo wd-g1-e2e-ok');
    await page.keyboard.press('Enter');
    await waitForBufferText(page, 'wd-g1-e2e-ok');

    // Resize the window: ResizeObserver → FitAddon → resize control frame.
    await page.setViewportSize({ width: 1000, height: 820 });
    await page.waitForTimeout(500);
    await page.locator('.wd-term-host').click();
    await page.keyboard.type('echo after-resize-ok');
    await page.keyboard.press('Enter');
    await waitForBufferText(page, 'after-resize-ok');

    // RECONNECT: reload the browser, reopen the terminal — the tmux
    // session must have survived the disconnect (detach ≠ stop).
    await page.reload();
    await page.waitForURL('**/harness');
    await expect(page.getByTestId('wd-project-row').first()).toBeVisible({ timeout: 30_000 });
    await page.getByTestId('wd-project-row').first().click();
    await expect(page.getByTestId('wd-terminal-row').first()).toBeVisible({ timeout: 30_000 });
    await page.getByTestId('wd-terminal-row').first().click();
    await expect(page.locator('.wd-term-pane')).toBeVisible({ timeout: 30_000 });
    await waitForPrompt(page);

    await page.locator('.wd-term-host').click();
    await page.keyboard.type('echo reattached-ok');
    await page.keyboard.press('Enter');
    await waitForBufferText(page, 'reattached-ok');
  });
});

/**
 * Wait until the tmux redraw has RENDERED in the xterm buffer (dev-only
 * __wdTerm hook): any non-empty line proves the full stack is live — 202
 * Operation, attach ticket, WSS byte relay, pty/tmux attach. The prompt
 * glyph itself is theme-dependent (this machine's zsh prompt contains no
 * $/#/% at all), so readiness is "relayed bytes rendered"; the typed echo
 * round-trips below remain the actual product assertions.
 */
function waitForPrompt(page: import('@playwright/test').Page): Promise<void> {
  return page.waitForFunction(
    () => {
      const term = (window as unknown as { __wdTerm?: WdTestTerm }).__wdTerm;
      if (term === undefined) {
        return false;
      }
      const buffer = term.buffer.active;
      for (let i = 0; i < buffer.length; i += 1) {
        if ((buffer.getLine(i)?.translateToString(true) ?? '').trim() !== '') {
          return true;
        }
      }
      return false;
    },
    undefined,
    { timeout: 30_000 },
  );
}

/** Wait until the xterm buffer contains the given text via __wdTerm. */
function waitForBufferText(page: import('@playwright/test').Page, text: string): Promise<void> {
  return page.waitForFunction(
    (needle: string) => {
      const term = (window as unknown as { __wdTerm?: WdTestTerm }).__wdTerm;
      if (term === undefined) {
        return false;
      }
      const buffer = term.buffer.active;
      for (let i = 0; i < buffer.length; i += 1) {
        if ((buffer.getLine(i)?.translateToString(true) ?? '').includes(needle)) {
          return true;
        }
      }
      return false;
    },
    text,
    { timeout: 30_000 },
  );
}

/** Structural type of the dev-only window.__wdTerm hook (e2e assertions). */
interface WdTestTerm {
  buffer: {
    active: {
      length: number;
      getLine(index: number): { translateToString(trimRight?: boolean): string } | undefined;
    };
  };
}
