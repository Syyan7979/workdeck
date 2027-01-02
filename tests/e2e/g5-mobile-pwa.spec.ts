/**
 * G5 mobile/PWA acceptance — FULL STACK. Builds and spawns the real server
 * (apps/server dist) and Vite dev server (5173, /api + /terminal-stream
 * proxy), logs in through the real UI, creates a real session + shell
 * terminal from a temp directory, then verifies at the approved 390×844
 * mobile viewport: manifest metadata/icons, live service-worker registration
 * at /sw.js (registration is always-on with a safe SW), the complete helper
 * key bar, no page-wide horizontal overflow, and visualViewport height
 * tracking on a viewport resize. Heavier feature coverage (push, keyboard
 * modifiers, artifact mobile behavior) lives in the web unit/component suite;
 * physical-device/iOS push behavior is explicitly not claimed here.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type Page } from '@playwright/test';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const serverPort = Number(process.env['WORKDECK_TEST_SERVER_PORT'] ?? 8787);
const webPort = Number(process.env['WORKDECK_TEST_WEB_PORT'] ?? 5173);
const webOrigin = `http://127.0.0.1:${webPort}`;
const serverOrigin = `http://127.0.0.1:${serverPort}`;
const password = 'g5-mobile-password';

let serverProcess: ChildProcess | null = null;
let viteProcess: ChildProcess | null = null;
let dataDir = '';
let projectRootDir = '';
let workspaceUrl = '';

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

async function waitForPrompt(page: Page): Promise<void> {
  await page.waitForFunction(
    () => {
      const term = (window as unknown as { __wdTerm?: { buffer: { active: { length: number; getLine(i: number): { translateToString(trimRight?: boolean): string } | undefined } } } }).__wdTerm;
      if (term === undefined) return false;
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

test.describe.serial('G5 mobile/PWA full stack', () => {
  test.beforeAll(async () => {
    const tsc = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
    for (const project of ['packages/shared', 'packages/database', 'apps/server']) {
      const result = spawnSync(tsc, ['-p', path.join(repoRoot, project, 'tsconfig.build.json')], {
        stdio: 'inherit',
      });
      if (result.status !== 0) {
        throw new Error(`build failed for ${project} (tsc exited ${result.status})`);
      }
    }

    dataDir = mkdtempSync(path.join('/tmp/opencode', 'wd-g5-data-'));
    projectRootDir = mkdtempSync(path.join('/tmp/opencode', 'wd-g5-root-'));
    serverProcess = spawn(process.execPath, [path.join(repoRoot, 'apps/server/dist/index.js')], {
      cwd: path.join(repoRoot, 'apps/server'),
      env: {
        ...process.env,
        WORKDECK_BIND: '127.0.0.1',
        WORKDECK_PORT: String(serverPort),
        WORKDECK_DATA_DIR: dataDir,
        WORKDECK_DB_PATH: path.join(dataDir, 'workdeck.sqlite'),
        WORKDECK_SESSION_SECRET: 'g5-test-secret',
        WORKDECK_INITIAL_PASSWORD: password,
        WORKDECK_RATE_LIMIT_MAX: '300',
        WORKDECK_LOG_LEVEL: 'warn',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const serverLines = captureOutput(serverProcess, 'server');
    await waitForUrl(`${serverOrigin}/api/v1/health`, 60_000, [
      { label: 'server', child: serverProcess, lines: serverLines },
    ]);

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
  });

  test('390×844 shows manifest/service worker, helper keys, viewport-height tracking and no horizontal overflow', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 390, height: 844 });

    await page.goto(`${webOrigin}/login`);
    await expect(page.locator('link[rel="manifest"]')).toHaveAttribute('href', '/manifest.webmanifest');
    await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute(
      'href',
      '/icons/apple-touch-icon.png',
    );
    const manifest = (await page.evaluate(async () => (await fetch('/manifest.webmanifest')).json())) as {
      name: string;
      short_name: string;
      start_url: string;
      scope: string;
      display: string;
      theme_color: string;
      icons: Array<{ src: string; sizes: string; type: string; purpose?: string }>;
    };
    expect(manifest.name).toBe('Workdeck');
    expect(manifest.short_name).toBe('Workdeck');
    expect(manifest.start_url).toBe('/');
    expect(manifest.scope).toBe('/');
    expect(manifest.display).toBe('standalone');
    expect(manifest.theme_color).toBe('#111318');
    expect(manifest.icons.some((icon) => icon.sizes === '192x192')).toBe(true);
    expect(manifest.icons.some((icon) => icon.sizes === '512x512')).toBe(true);
    for (const icon of manifest.icons) {
      const response = await page.request.get(`${webOrigin}${icon.src}`);
      expect(response.status(), `${icon.src} must be served`).toBe(200);
      expect(response.headers()['content-type']).toContain('image/png');
    }

    // Service worker registers at the fixed /sw.js URL in dev too (the
    // registration helper is always-on with a safe no-API-cache SW).
    const swInfo = await page.evaluate(async () => {
      if (!('serviceWorker' in navigator)) return null;
      const ready = await Promise.race([
        navigator.serviceWorker.ready,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 15_000)),
      ]);
      if (ready === null) return null;
      return {
        scope: ready.scope,
        active: ready.active?.scriptURL ?? null,
        controller: navigator.serviceWorker.controller?.scriptURL ?? null,
      };
    });
    expect(swInfo).not.toBeNull();
    expect(swInfo?.scope).toBe(`${webOrigin}/`);
    expect(swInfo?.active).toBe(`${webOrigin}/sw.js`);

    await page.getByLabel('Password').fill(password);
    await page.getByTestId('wd-login-submit').click();
    await page.waitForURL('**/');

    // Real session + shell terminal through the production UI.
    await page.getByRole('button', { name: 'New session' }).click();
    await expect(page.getByRole('dialog', { name: 'New session' })).toBeVisible();
    await page.getByRole('button', { name: 'Local machine' }).click();
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByLabel('Main directory')).toBeVisible();
    await page.getByLabel('Main directory').fill(projectRootDir);
    await expect(page.getByText('Git repository not detected').first()).toBeVisible({
      timeout: 15_000,
    });
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByLabel('Session name')).toBeVisible();
    await page.getByLabel('Session name').fill('g5-mobile');
    await page.getByRole('button', { name: 'Create session' }).click();
    await page.waitForURL('**/projects/**', { timeout: 30_000 });
    workspaceUrl = page.url();

    await expect(page.locator('.sidebar')).toBeVisible();
    await page.getByRole('button', { name: 'New terminal' }).click();
    const dialog = page.getByRole('dialog', { name: 'New terminal' });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('Terminal name').fill('mobile');
    await dialog.getByRole('button', { name: 'Default shell' }).click();
    await dialog.getByRole('button', { name: 'Create terminal' }).click();
    await expect(dialog).toBeHidden({ timeout: 30_000 });
    await expect(page.locator('.workspace.mobile-terminal .wd-term-pane')).toBeVisible({
      timeout: 60_000,
    });
    await waitForPrompt(page);

    // The terminal remains full-width on mobile, and xterm's grid must fit
    // the actual host width before the first later viewport change.
    const mobileGrid = await page.evaluate(() => {
      const term = (window as unknown as {
        __wdTerm?: {
          cols: number;
          _core?: { _renderService?: { dimensions?: { css?: { cell?: { width?: number } } } } };
        };
      }).__wdTerm;
      const host = document.querySelector('.wd-term-host');
      if (term === undefined || !(host instanceof HTMLElement)) {
        throw new Error('initial mobile terminal or host is unavailable');
      }
      const cellWidth = term._core?._renderService?.dimensions?.css?.cell?.width;
      if (typeof cellWidth !== 'number' || cellWidth <= 0) {
        throw new Error('xterm cell width is unavailable');
      }
      const hostStyle = getComputedStyle(host);
      const xterm = host.querySelector('.xterm');
      if (!(xterm instanceof HTMLElement)) throw new Error('xterm element is unavailable');
      const xtermStyle = getComputedStyle(xterm);
      const viewport = xterm.querySelector('.xterm-viewport');
      if (!(viewport instanceof HTMLElement)) throw new Error('xterm viewport is unavailable');
      const fitWidth = Number.parseInt(hostStyle.width, 10);
      const xtermPadding =
        Number.parseFloat(xtermStyle.paddingLeft) + Number.parseFloat(xtermStyle.paddingRight);
      const reservedScrollbarWidth = viewport.offsetWidth - viewport.clientWidth;
      const usableWidth = fitWidth - xtermPadding - reservedScrollbarWidth;
      return {
        cols: term.cols,
        fitWidth,
        xtermPadding,
        reservedScrollbarWidth,
        usableWidth,
        expectedCols: Math.max(2, Math.floor(usableWidth / cellWidth)),
      };
    });
    const mobileGeometry = await page.evaluate(() => {
      const bounds = (selector: string): { left: number; right: number; width: number } => {
        const element = document.querySelector(selector);
        if (!(element instanceof HTMLElement)) throw new Error(`${selector} is unavailable`);
        const rect = element.getBoundingClientRect();
        return { left: rect.left, right: rect.right, width: rect.width };
      };
      return {
        viewportWidth: window.innerWidth,
        documentWidth: document.documentElement.scrollWidth,
        bodyWidth: document.body.scrollWidth,
        workspace: bounds('.workspace.mobile-terminal'),
        pane: bounds('.workspace.mobile-terminal .terminal-pane'),
        terminal: bounds('.workspace.mobile-terminal .wd-term-pane'),
        host: bounds('.workspace.mobile-terminal .wd-term-host'),
      };
    });
    console.log(`[mobile terminal grid] ${JSON.stringify(mobileGrid)}`);
    console.log(`[mobile terminal geometry] ${JSON.stringify(mobileGeometry)}`);
    expect(mobileGeometry.documentWidth, 'document should not overflow horizontally').toBeLessThanOrEqual(390);
    expect(mobileGeometry.bodyWidth, 'body should not overflow horizontally').toBeLessThanOrEqual(390);
    expect(mobileGeometry.workspace.left, 'mobile workspace should begin at the viewport edge').toBeCloseTo(0, 0);
    expect(mobileGeometry.workspace.right, 'mobile workspace should fill the viewport').toBeCloseTo(390, 0);
    for (const [name, bounds] of [
      ['terminal pane', mobileGeometry.pane],
      ['terminal wrapper', mobileGeometry.terminal],
      ['terminal host', mobileGeometry.host],
    ] as const) {
      expect(bounds.left, `${name} should align with the workspace left edge`).toBeCloseTo(
        mobileGeometry.workspace.left,
        0,
      );
      expect(bounds.right, `${name} should align with the workspace right edge`).toBeCloseTo(
        mobileGeometry.workspace.right,
        0,
      );
    }
    expect(
      mobileGrid.cols,
      `xterm columns should exactly fit usable host width (${mobileGrid.fitWidth}px host width - ${mobileGrid.xtermPadding}px xterm padding - ${mobileGrid.reservedScrollbarWidth}px scrollbar reservation = ${mobileGrid.usableWidth}px usable)`,
    ).toBe(mobileGrid.expectedCols);

    // Ask the real shell for its PTY dimensions and verify the server/tmux
    // resize path received the same column count as the browser's xterm grid.
    await page.locator('.wd-term-host').click();
    await page.keyboard.type('stty size');
    await page.keyboard.press('Enter');
    await page.waitForFunction(
      ({ cols }: { cols: number }) => {
        const term = (window as unknown as {
          __wdTerm?: {
            buffer: {
              active: {
                length: number;
                getLine(i: number): { translateToString(trimRight?: boolean): string } | undefined;
              };
            };
          };
        }).__wdTerm;
        if (term === undefined) return false;
        for (let i = 0; i < term.buffer.active.length; i += 1) {
          const line = term.buffer.active.getLine(i)?.translateToString(true) ?? '';
          if (new RegExp(`^\\d+ ${cols}$`).test(line.trim())) return true;
        }
        return false;
      },
      { cols: mobileGrid.cols },
      { timeout: 30_000 },
    );

    // Complete mobile terminal toolbar: fixed utility groups and scrollable key inventory.
    const helper = page.locator('.mobile-terminal-toolbar');
    await expect(helper).toBeVisible();
    await expect(helper.locator('.mobile-toolbar-scroll button')).toHaveText([
      'esc', 'ctrl', 'alt', 'tab', '↵', '←', '→', '↑', '↓', 'shift', 'home', 'end',
      'pgup', 'pgdn', 'ins', 'del', '⌫', 'F1', 'F2', 'F3', 'F4', 'F5', 'F6',
      'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
    ]);
    await expect(helper.locator('.mobile-toolbar-left button')).toHaveCount(3);
    await expect(helper.locator('.mobile-toolbar-right button')).toHaveCount(2);

    // No page-wide horizontal scroll at 390px (helper bar scrolls internally).
    const widthCheck = await page.evaluate(() => ({
      innerWidth: window.innerWidth,
      docScrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
    }));
    expect(widthCheck.innerWidth).toBe(390);
    expect(widthCheck.docScrollWidth).toBeLessThanOrEqual(390);
    expect(widthCheck.bodyScrollWidth).toBeLessThanOrEqual(390);

    // visualViewport height is published for the mobile keyboard CSS and
    // follows a viewport/height change without overflowing.
    const expectedViewport = await page.evaluate(() => {
      const height = window.visualViewport?.height ?? window.innerHeight;
      return `${Math.round(height)}px`;
    });
    await expect
      .poll(() =>
        page.evaluate(() => document.documentElement.style.getPropertyValue('--wd-viewport-height')),
      )
      .toBe(expectedViewport);

    await page.setViewportSize({ width: 390, height: 520 });
    await expect
      .poll(() =>
        page.evaluate(() => document.documentElement.style.getPropertyValue('--wd-viewport-height')),
      )
      .toBe('520px');
    const resized = await page.evaluate(() => {
      const layout = document.querySelector('.layout')?.getBoundingClientRect();
      return {
        docScrollWidth: document.documentElement.scrollWidth,
        layoutHeight: Math.round(layout?.height ?? 0),
      };
    });
    expect(resized.docScrollWidth).toBeLessThanOrEqual(390);
    expect(resized.layoutHeight).toBeLessThanOrEqual(520);
    expect(resized.layoutHeight).toBeGreaterThan(400);
  });
});
