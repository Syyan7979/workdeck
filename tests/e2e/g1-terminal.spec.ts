/**
 * G1+G2 terminal & workspace acceptance — FULL STACK. Runs at integration:
 * it drives the real production UI (web-landing's login → New session
 * wizard → this task's workspace), which only exists complete in the
 * combined integration tree; individual task worktrees keep the spec
 * parseable (`playwright test tests/e2e --list`) without running it.
 *
 * Real everything: builds the server from source, spawns it with a temp
 * DATA_DIR/DB against 127.0.0.1:8787, spawns the Vite dev server
 * (--host 127.0.0.1 --strictPort; /api and /terminal-stream proxies), then
 * drives a real browser: login → New session wizard (Connection →
 * Directory with the real git probe + one Browse pass → Name with the
 * basename default → Create session) → empty workspace → New terminal
 * (Session directory + Default shell) → pane attaches → typed echo via the
 * dev-only __wdTerm hook → viewport resize → font menu (16px, persisted
 * across reload) → full reload + re-navigate → reattach proves the tmux
 * session survived → Stop (confirmed) → Restart (confirmed) → Delete
 * (confirmed) → empty workspace again; unauthenticated REST 401s.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type Page } from '@playwright/test';
import { startSshd, type SshdHarness } from '../../apps/server/src/ssh-harness/sshd.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const serverPort = Number(process.env['WORKDECK_TEST_SERVER_PORT'] ?? 8787);
const webPort = Number(process.env['WORKDECK_TEST_WEB_PORT'] ?? 5173);
const webOrigin = `http://127.0.0.1:${webPort}`;
const serverOrigin = `http://127.0.0.1:${serverPort}`;
const password = 'g1-test-password';

let serverProcess: ChildProcess | null = null;
let viteProcess: ChildProcess | null = null;
let dataDir = '';
let projectRootDir = '';
let workspaceUrl = '';
let sshHarness: SshdHarness | null = null;
let restoreSshConfig: (() => void) | null = null;
let sshProjectRoot = '';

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

test.describe.serial('G1+G2 terminal full stack', () => {
  test.beforeAll(async () => {
    sshHarness = await startSshd({ authorize: ['plain'] });
    restoreSshConfig = sshHarness.activateClientConfig();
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
        // The scripted acceptance flow drives the UI at superhuman speed:
        // its legitimate request pattern (wizard probes + StrictMode-doubled
        // dev fetches + reconnect tickets) is ~3× what any human issues in
        // a minute, so it needs the deploy/test ceiling override. The
        // product default (30/min) is unchanged; integration tests use the
        // same knob via createApp({ rateLimitMax }).
        WORKDECK_RATE_LIMIT_MAX: '300',
        WORKDECK_LOG_LEVEL: 'warn',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const serverLines = captureOutput(serverProcess, 'server');
    await waitForUrl(`${serverOrigin}/api/v1/health`, 60_000, [
      { label: 'server', child: serverProcess, lines: serverLines },
    ]);

    // Web dev server: the sanctioned same-origin path (/api +
    // /terminal-stream). Spawn vite by its real JS entry with the current
    // node binary — no shell shim, no pnpm task-run state. --host 127.0.0.1
    // is REQUIRED: vite's default `localhost` bind is ::1-only here, which
    // the 127.0.0.1 origin below could never reach. Test ports are overrideable
    // so a user's dev server can keep running; --strictPort keeps each test
    // isolated instead of silently moving to a different port.
    const viteEntry = path.join(repoRoot, 'apps/web/node_modules/vite/bin/vite.js');
    viteProcess = spawn(
      process.execPath,
      [
        viteEntry,
        '--host',
        '127.0.0.1',
        '--port',
        String(webPort),
        '--strictPort',
        '--bypass-lock',
      ],
      {
        cwd: path.join(repoRoot, 'apps/web'),
        env: { ...process.env, WORKDECK_PORT: String(serverPort) },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const viteLines = captureOutput(viteProcess, 'vite');
    await waitForUrl(`${webOrigin}/`, 60_000, [
      { label: 'vite', child: viteProcess, lines: viteLines },
    ]);
  });

  test.afterAll(async () => {
    // The created project's tmux server must not outlive the run. The
    // workspace URL carries the project id (wd-<id> socket namespace).
    const projectId = workspaceUrl.split('/projects/')[1] ?? '';
    if (projectId !== '') {
      spawnSync('tmux', ['-L', `wd-${projectId}`, 'kill-server']);
    }
    serverProcess?.kill('SIGTERM');
    viteProcess?.kill('SIGTERM');
    if (dataDir !== '') {
      rmSync(dataDir, { recursive: true, force: true });
    }
    if (projectRootDir !== '') {
      rmSync(projectRootDir, { recursive: true, force: true });
    }
    if (sshProjectRoot !== '') rmSync(sshProjectRoot, { recursive: true, force: true });
    restoreSshConfig?.();
    await sshHarness?.stop();
  });

  test('unauthenticated REST access is rejected', async ({ request }) => {
    // A cookie-less API context (no browser session) must get 401.
    const response = await request.get(`${webOrigin}/api/v1/projects`);
    expect(response.status()).toBe(401);
  });

  test('real sshd: accept host fingerprint, browse/probe remote directory, create remote project', async ({ page }) => {
    test.setTimeout(180_000);
    if (!sshHarness) throw new Error('Real sshd harness was not started.');
    sshProjectRoot = mkdtempSync(path.join('/tmp/opencode', 'wd-ssh-root-'));
    const expectedFingerprint = await sshHarness.hostKeyFingerprint();
    await page.goto(`${webOrigin}/login`);
    await page.getByLabel('Password').fill(password);
    await page.getByTestId('wd-login-submit').click();
    await page.waitForURL('**/');
    await page.getByRole('button', { name: 'New session' }).click();
    const dialog = page.getByRole('dialog', { name: 'New session' });
    await dialog.getByRole('button', { name: 'Remote SSH' }).click();
    await page.getByLabel('Host', { exact: true }).fill(sshHarness.hostname);
    await page.getByLabel('Username', { exact: true }).fill(sshHarness.username);
    await page.getByLabel('Port', { exact: true }).fill(String(sshHarness.port));
    await page.getByLabel('Authentication').selectOption('config');
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await expect(dialog.getByText(expectedFingerprint)).toBeVisible({ timeout: 30_000 });
    await dialog.getByRole('button', { name: 'Accept fingerprint' }).click();
    await expect(dialog.getByLabel('Main directory')).toBeVisible({ timeout: 30_000 });
    await dialog.getByLabel('Main directory').fill(sshProjectRoot);
    await expect(dialog.getByText(/Git repository not detected|Git is not available/i)).toBeVisible({ timeout: 30_000 });
    await dialog.getByRole('button', { name: 'Browse' }).click();
    await expect(dialog.getByRole('button', { name: 'Select directory' })).toBeVisible();
    await dialog.getByRole('button', { name: 'Select directory' }).click();
    await dialog.getByRole('button', { name: 'Continue' }).click();
    const createResponsePromise = page.waitForResponse(
      (response) => response.request().method() === 'POST' && response.url().endsWith('/api/v1/projects'),
    );
    await dialog.getByRole('button', { name: 'Create session' }).click();
    const createResponse = await createResponsePromise;
    expect(createResponse.status()).toBe(201);
    const createdProject = (await createResponse.json()) as {
      host: { hostname: string | null; port: number | null };
    };
    expect(createdProject.host.hostname).toBe(sshHarness.hostname);
    expect(createdProject.host.port).toBe(sshHarness.port);
    await page.waitForURL('**/projects/**', { timeout: 30_000 });
    await expect(page.locator('.host')).toContainText(sshHarness.hostname);
  });

  test('login → wizard → workspace → terminal → echo → resize → font → reattach → lifecycle', async ({
    page,
  }) => {
    test.setTimeout(300_000);

    // ---- Login with the real first-run password; G2 lands on the sessions
    // list (production landing), not the G1 harness.
    await page.goto(`${webOrigin}/login`);
    await page.getByLabel('Password').fill(password);
    await page.getByTestId('wd-login-submit').click();
    await page.waitForURL('**/');
    await expect(page.getByRole('heading', { name: 'Sessions' })).toBeVisible();

    // ---- A real temp directory as the project root, initialized as a Git
    // repository so the wizard's directory probe has a real repo to find.
    projectRootDir = mkdtempSync(path.join('/tmp/opencode', 'wd-g2-root-'));
    for (const args of [
      ['init', '-b', 'feature/g3-base'],
      ['-c', 'user.name=Workdeck E2E', '-c', 'user.email=e2e@workdeck.test', 'commit', '--allow-empty', '-m', 'init'],
    ]) {
      const result = spawnSync('git', args, { cwd: projectRootDir });
      if (result.status !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${String(result.stderr)}`);
      }
    }

    // ---- New session wizard. Selectors follow the approved reference copy
    // (web-landing's aria labels): Connection → Directory → Name.
    await page.getByRole('button', { name: 'New session' }).click();
    await expect(page.getByRole('dialog', { name: 'New session' })).toBeVisible();
    await expect(page.getByText('Where will this session run?')).toBeVisible();

    // Step 1 — Connection: the local machine (the Workdeck host).
    await page.getByRole('button', { name: 'Local machine' }).click();
    await page.getByRole('button', { name: 'Continue', exact: true }).click();

    // Step 2 — Directory: paste the real temp dir and let the server probe
    // it; the git result is the server's real observation, never assumed.
    await expect(page.getByLabel('Main directory')).toBeVisible();
    await page.getByLabel('Main directory').fill(projectRootDir);
    await expect(page.getByText(/Git repository detected/i).first()).toBeVisible({ timeout: 15_000 });

    // Exercise Browse once against the real local filesystem.
    await page.getByRole('button', { name: 'Browse' }).click();
    await expect(page.getByRole('button', { name: 'Select directory' })).toBeVisible();
    await page.getByRole('button', { name: 'Select directory' }).click();

    await page.getByRole('button', { name: 'Continue', exact: true }).click();

    // Step 3 — Name: the basename default is suggested from the real path.
    await expect(page.getByLabel('Session name')).toBeVisible();
    await expect(page.getByLabel('Session name')).toHaveValue(path.basename(projectRootDir));
    await page.getByRole('button', { name: 'Create session' }).click();

    // ---- Workspace opens on the real (empty) project. (Scoped selector:
    // the sidebar's empty-list carries the same copy.)
    await page.waitForURL('**/projects/**', { timeout: 30_000 });
    workspaceUrl = page.url();
    await expect(page.locator('.empty-workspace h2')).toHaveText('No terminals yet', {
      timeout: 30_000,
    });
    await expect(page.getByText('Git repository detected')).toBeVisible();

    // Preserve uncommitted primary checkout data while creating a real sibling worktree.
    const dirtyFile = path.join(projectRootDir, 'e2e-dirty.txt');
    await import('node:fs/promises').then(({ writeFile }) => writeFile(dirtyFile, 'preserve me'));
    // ---- New terminal: create a real automatic worktree from the current
    // non-main base branch. The preview is server-derived and explicitly confirmed.
    await page.getByRole('button', { name: 'New terminal' }).click();
    const dialog = page.getByRole('dialog', { name: 'New terminal' });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('Terminal name').fill('main');
    await dialog.locator('.option').filter({ hasText: 'Automatic worktree' }).click();
    await expect(dialog.locator('#wd-worktree-base')).toHaveValue('refs/heads/feature/g3-base');
    await dialog.getByRole('button', { name: 'Preview worktree' }).click();
    await expect(dialog.getByText(/Will create workdeck\/main at/)).toBeVisible();
    await dialog.getByRole('button', { name: 'Confirm this plan' }).click();
    if (spawnSync('which', ['claude']).status !== 0) {
      await dialog.getByRole('button', { name: 'Claude Code' }).click();
      const runtimeResponse = page.waitForResponse(async response => {
        if (!response.url().includes('/terminals') && !response.url().includes('/operations/')) return false;
        const body = await response.json().catch(() => null) as { error?: { code?: string } } | null;
        return body?.error?.code === 'RUNTIME_NOT_FOUND';
      });
      await dialog.getByRole('button', { name: 'Create terminal' }).click();
      const runtimeFailure = await runtimeResponse;
      expect((await runtimeFailure.json()).error.code).toBe('RUNTIME_NOT_FOUND');
      await expect(dialog.getByRole('alert')).toContainText(/not found/i, { timeout: 30_000 });
      await expect(page.locator('.terminal-card')).toHaveCount(0);
      await dialog.getByRole('button', { name: 'Default shell' }).click();
    }
    await dialog.getByRole('button', { name: 'Create terminal' }).click();
    await expect.poll(() => spawnSync('git', ['worktree', 'list', '--porcelain'], { cwd: projectRootDir, encoding: 'utf8' }).stdout).toContain('branch refs/heads/workdeck/main');
    expect(await (await import('node:fs/promises')).readFile(dirtyFile, 'utf8')).toBe('preserve me');

    // ---- The pane attaches to a real tmux session via the WS byte relay.
    await expect(page.locator('.wd-term-pane')).toBeVisible({ timeout: 60_000 });
    await waitForPrompt(page);
    const firstRenderGrid = await page.evaluate(() => {
      const term = (window as unknown as { __wdTerm?: WdTestTerm }).__wdTerm;
      const host = document.querySelector('.wd-term-host');
      if (term === undefined || !(host instanceof HTMLElement)) {
        throw new Error('initial terminal or host is unavailable');
      }
      const rect = host.getBoundingClientRect();
      const core = term as unknown as {
        _core?: {
          _renderService?: {
            dimensions?: { css?: { cell?: { width?: number; height?: number } } };
          };
        };
      };
      const cell = core._core?._renderService?.dimensions?.css?.cell;
      if (typeof cell?.width !== 'number' || typeof cell.height !== 'number' || cell.width <= 0 || cell.height <= 0) {
        throw new Error('xterm cell dimensions are unavailable');
      }
      return {
        width: rect.width,
        height: rect.height,
        cols: term.cols,
        rows: term.rows,
        expectedCols: Math.floor(rect.width / cell.width),
        expectedRows: Math.floor(rect.height / cell.height),
      };
    });
    expect(firstRenderGrid.width, 'terminal host should have desktop width on first render').toBeGreaterThan(500);
    expect(firstRenderGrid.height, 'terminal host should have desktop height on first render').toBeGreaterThan(300);
    expect(firstRenderGrid.cols, 'terminal grid should match the measured desktop host width').toBeGreaterThanOrEqual(
      firstRenderGrid.expectedCols - 2,
    );
    expect(firstRenderGrid.cols, 'terminal grid should not exceed the measured desktop host width').toBeLessThanOrEqual(
      firstRenderGrid.expectedCols,
    );
    expect(firstRenderGrid.rows, 'terminal grid should match the measured desktop host height').toBeGreaterThanOrEqual(
      firstRenderGrid.expectedRows - 1,
    );
    expect(firstRenderGrid.rows, 'terminal grid should not exceed the measured desktop host height').toBeLessThanOrEqual(
      firstRenderGrid.expectedRows,
    );
    const fontVerification = await page.evaluate(async () => {
      const term = (window as unknown as { __wdTerm?: WdTestTerm }).__wdTerm;
      const family = 'Workdeck Noto Sans Mono';
      const fontSize = term?.options.fontSize;
      if (typeof fontSize !== 'number') throw new Error('xterm font size is unavailable');
      const urls = [
        '/fonts/NotoSansMono-Regular.woff',
        '/fonts/NotoSansMono-Bold.woff',
        '/fonts/NotoSansSymbols2-Subset.woff',
        '/fonts/JetBrainsMonoNerdFontMono-Subset.woff',
      ];
      const responses = await Promise.all(urls.map(async (url) => (await fetch(url)).ok));
      const loaded = await Promise.all([
        document.fonts.load(`400 ${fontSize}px "${family}"`),
        document.fonts.load(`700 ${fontSize}px "${family}"`),
        document.fonts.load(`400 ${fontSize}px "Workdeck TUI Symbols"`, '★☆✓✗⏵⏸⏺'),
        document.fonts.load(`400 ${fontSize}px "Workdeck Nerd Font"`, '\u{e0a0}\u{e0b0}'),
      ]);
      const samples = ['★', '☆', '✓', '✗', '⏵', '⏸', '⏺', '\u{e0a0}', '\u{e0b0}', "'", '’'];
      const canvas = document.createElement('canvas');
      canvas.width = 512;
      canvas.height = 64;
      const context = canvas.getContext('2d');
      if (context === null) throw new Error('canvas 2D context is unavailable');
      context.font = `${fontSize}px "Workdeck Noto Sans Mono", "Workdeck TUI Symbols", "Workdeck Nerd Font", monospace`;
      context.fillStyle = '#fff';
      context.textBaseline = 'top';
      const rendered = samples.map((sample) => {
        context.clearRect(0, 0, canvas.width, canvas.height);
        context.fillText(sample, 0, 0);
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
        let ink = 0;
        for (let index = 3; index < pixels.length; index += 4) {
          if ((pixels[index] ?? 0) > 0) ink += 1;
        }
        return { sample, ink, width: context.measureText(sample).width };
      });
      context.font = `${fontSize}px "Workdeck Noto Sans Mono"`;
      const primaryApostrophes = ["'", '’'].map((sample) => {
        context.clearRect(0, 0, canvas.width, canvas.height);
        context.fillText(sample, 0, 0);
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
        let ink = 0;
        for (let index = 3; index < pixels.length; index += 4) {
          if ((pixels[index] ?? 0) > 0) ink += 1;
        }
        return { sample, ink, width: context.measureText(sample).width };
      });
      return {
        responses,
        regularLoaded: loaded[0].length > 0 && document.fonts.check(`400 ${fontSize}px "${family}"`),
        boldLoaded: loaded[1].length > 0 && document.fonts.check(`700 ${fontSize}px "${family}"`),
        symbolsLoaded: loaded[2].length > 0,
        nerdLoaded: loaded[3].length > 0,
        configuredFamily: term?.options.fontFamily,
        rendered,
        primaryApostrophes,
      };
    });
    expect(fontVerification.responses).toEqual([true, true, true, true]);
    expect(fontVerification.regularLoaded).toBe(true);
    expect(fontVerification.boldLoaded).toBe(true);
    expect(fontVerification.symbolsLoaded).toBe(true);
    expect(fontVerification.nerdLoaded).toBe(true);
    expect(fontVerification.configuredFamily).toBe(
      '"Workdeck Noto Sans Mono", "Workdeck TUI Symbols", "Workdeck Nerd Font", monospace',
    );
    expect(fontVerification.rendered).toHaveLength(11);
    for (const glyph of fontVerification.rendered) {
      expect(glyph.ink, `glyph ${glyph.sample} must render pixels`).toBeGreaterThan(0);
      expect(glyph.width, `glyph ${glyph.sample} must have nonzero advance width`).toBeGreaterThan(0);
    }
    for (const apostrophe of fontVerification.primaryApostrophes) {
      expect(apostrophe.ink, `primary Noto glyph ${apostrophe.sample} must render pixels`).toBeGreaterThan(0);
    }

    // Type through the real PTY; read the echo back from the buffer.
    await page.locator('.wd-term-host').click();
    await page.keyboard.type('echo wd-g1-e2e-ok');
    await page.keyboard.press('Enter');
    await waitForBufferText(page, 'wd-g1-e2e-ok');
    await page.locator('.wd-term-host').click();
    await page.keyboard.type(`printf "%s\\n" "it's-preserved"`);
    await page.keyboard.press('Enter');
    await waitForBufferText(page, "it's-preserved");

    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: webOrigin });
    await page.locator('.wd-term-host').dispatchEvent('mousedown');
    const selectedText = await page.evaluate(() => {
      const term = (window as unknown as { __wdTerm?: WdTestTerm }).__wdTerm;
      if (term === undefined) throw new Error('xterm is unavailable');
      term.selectAll();
      return term.getSelection();
    });
    await page.locator('.wd-term-host').dispatchEvent('mouseup');
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(selectedText);

    // ---- Resize: ResizeObserver → FitAddon → resize control frame, then
    // the shell still works at the new geometry.
    await page.setViewportSize({ width: 1000, height: 820 });
    await page.waitForTimeout(500);
    await page.locator('.wd-term-host').click();
    await page.keyboard.type('echo after-resize-ok');
    await page.keyboard.press('Enter');
    await waitForBufferText(page, 'after-resize-ok');

    // ---- Font footer: the reference menu (10–22), current highlighted;
    // 16 is persisted server-side via PATCH and applied live to the pane.
    const fontButton = page.getByRole('button', { name: 'Adjust terminal font size' });
    await expect(fontButton).toHaveText('12px');
    await fontButton.click();
    await expect(page.locator('.wd-font-menu .menu')).toBeVisible();
    await expect(page.locator('.wd-font-menu .menu .current-font')).toHaveText(/12px/);
    await page.locator('.wd-font-menu .menu').getByRole('button', { name: '16px' }).click();
    await expect(fontButton).toHaveText('16px');

    // Persisted across a reload: the server is the source of truth.
    await page.reload();
    await expect(page.locator('.wd-term-pane')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('button', { name: 'Adjust terminal font size' })).toHaveText('16px');
    await waitForPrompt(page);

    // ---- Full reload + re-navigate: the tmux session survived both
    // browser disconnects (detach ≠ stop).
    await page.reload();
    await page.goto(workspaceUrl);
    await expect(page.locator('.wd-term-pane')).toBeVisible({ timeout: 30_000 });
    await waitForPrompt(page);
    await page.locator('.wd-term-host').click();
    await page.keyboard.type('echo reattached-ok');
    await page.keyboard.press('Enter');
    await waitForBufferText(page, 'reattached-ok');

    // ---- Lifecycle via the pane header menu, each behind its confirm.
    const cardStatus = page.locator('.terminal-card .status');
    await page.locator('.terminal-header button[aria-label="Terminal options"]').click();

    // Stop → confirmed → the refetched project shows the stopped process.
    await page.getByRole('button', { name: 'Stop terminal' }).click();
    const stopDialog = page.getByRole('dialog', { name: 'Stop main?' });
    await expect(stopDialog).toBeVisible();
    await expect(stopDialog).toContainText(
      'This stops the terminal process. Its configuration and worktree are preserved.',
    );
    await stopDialog.getByRole('button', { name: 'Confirm' }).click();
    await expect(cardStatus).toContainText('Stopped', { timeout: 30_000 });

    // Restart → confirmed → running again.
    await page.locator('.terminal-header button[aria-label="Terminal options"]').click();
    await page.locator('.menu').getByRole('button', { name: 'Restart terminal' }).click();
    const restartDialog = page.getByRole('dialog', { name: 'Restart main?' });
    await expect(restartDialog).toBeVisible();
    await restartDialog.getByRole('button', { name: 'Confirm' }).click();
    await expect(cardStatus).toContainText('Running', { timeout: 30_000 });

    // Delete → confirmed → the terminal is gone; the server performed the
    // selection fix-up and the workspace shows the approved empty state.
    await page.locator('.terminal-header button[aria-label="Terminal options"]').click();
    await page.locator('.menu').getByRole('button', { name: 'Delete terminal' }).click();
    const deleteDialog = page.getByRole('dialog', { name: 'Delete main?' });
    await expect(deleteDialog).toBeVisible();
    await expect(deleteDialog).toContainText(
      'Remove this terminal configuration. The Git branch and directory are not deleted.',
    );
    await deleteDialog.getByRole('button', { name: 'Confirm' }).click();
    await expect(page.locator('.empty-workspace h2')).toHaveText('No terminals yet', {
      timeout: 30_000,
    });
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
function waitForPrompt(page: Page): Promise<void> {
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
function waitForBufferText(page: Page, text: string): Promise<void> {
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
  options: { fontFamily?: string; fontSize?: number };
  cols: number;
  rows: number;
  selectAll(): void;
  getSelection(): string;
  buffer: {
    active: {
      length: number;
      getLine(index: number): { translateToString(trimRight?: boolean): string } | undefined;
    };
  };
}
