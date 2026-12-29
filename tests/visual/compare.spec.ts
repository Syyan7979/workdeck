/**
 * G2 — production visual comparison against the immutable reference
 * baselines (tests/visual/baseline/reference-<state>-<view>.png).
 *
 * ACTIVATION: this spec is skipped unless RUN_VISUAL=1 is set. It is
 * written for the round-2 production UI (landing, wizard, workspace,
 * settings) and cannot pass in a per-task worktree where only the G1
 * harness exists. At integration, run it with:
 *
 *   RUN_VISUAL=1 node_modules/.bin/playwright test \
 *     --config tests/visual/playwright.config.ts compare.spec.ts
 *
 * It builds the real server from source and spawns it with a temp
 * DATA_DIR/DB (WORKDECK_INITIAL_PASSWORD) plus the Vite dev server,
 * exactly like tests/e2e/g1-terminal.spec.ts — direct binaries,
 * --host 127.0.0.1 --strictPort, captured output — then logs in through
 * the real login view and walks the production flow.
 *
 * Each captured state is compared with expect(page).toHaveScreenshot(name)
 * where `name` resolves — through the config snapshotPathTemplate — to
 * the committed reference baseline PNG. Selector assumptions (documented,
 * deliberate): production reuses the reference markup per the design lock,
 * so selectors follow the approved copy from docs/UI-UX.md and the
 * reference's dialog/aria semantics. If integration renames copy or
 * semantics, update the selectors here — never the reference.
 *
 * Production↔reference comparison policy: maxDiffPixelRatio is tuned per
 * state against the real production screens at integration (measured
 * with Playwright's reported ratios, ceiling ≈2× measured) to catch
 * structural/token drift (layout, chrome, colors, type), not font-raster
 * noise or the legitimate data differences catalogued in
 * tests/visual/KNOWN-DIFFERENCES.md.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

const RUN_VISUAL = process.env.RUN_VISUAL === '1';

type View = 'desktop' | 'mobile';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const here =
  typeof __dirname === 'string' ? __dirname : path.dirname(fileURLToPath(import.meta.url));
const BASELINE_DIR = path.join(here, 'baseline');

const serverPort = Number(process.env['WORKDECK_TEST_SERVER_PORT'] ?? 8787);
const webPort = Number(process.env['WORKDECK_TEST_WEB_PORT'] ?? 5173);
const serverOrigin = `http://127.0.0.1:${serverPort}`;
const webOrigin = `http://127.0.0.1:${webPort}`;
const password = 'g2-visual-password';

let serverProcess: ChildProcess | null = null;
let viteProcess: ChildProcess | null = null;
let dataDir = '';
let sessionRootDir = '';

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

async function waitForUrl(
  url: string,
  timeoutMs: number,
  watches: ChildWatch[] = [],
): Promise<void> {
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

/**
 * Compare the current full viewport against the committed reference
 * baseline for `state`. The fs existence check fails loudly on a
 * mistyped name — otherwise toHaveScreenshot would silently write a new
 * baseline and pass. toHaveScreenshot disables animations and hides the
 * caret by default; both are restated for clarity.
 */
async function expectReferenceMatch(
  page: Page,
  state: string,
  view: View,
  maxDiffPixelRatio: number,
): Promise<void> {
  const baseline = path.join(BASELINE_DIR, `reference-${state}-${view}.png`);
  expect(existsSync(baseline), `reference baseline must be committed: ${baseline}`).toBe(true);
  await expect(page).toHaveScreenshot(`reference-${state}-${view}.png`, {
    maxDiffPixelRatio,
    animations: 'disabled',
    caret: 'hide',
    timeout: 20_000,
  });
}

/** Deterministic settle before every capture (mirrors the baseline runs). */
async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(250);
}

test.describe.serial('production visual comparison vs reference baselines', () => {
  test.skip(
    !RUN_VISUAL,
    'production visual comparison — activate at integration with RUN_VISUAL=1',
  );

  test.beforeAll(async () => {
    // Belt-and-braces: never build or spawn anything while gated off.
    if (!RUN_VISUAL) {
      return;
    }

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

    // Server with an isolated temp database and the visual-run password.
    dataDir = mkdtempSync(path.join('/tmp/opencode', 'wd-g2-visual-data-'));
    serverProcess = spawn(process.execPath, [path.join(repoRoot, 'apps/server/dist/index.js')], {
      cwd: path.join(repoRoot, 'apps/server'),
      env: {
        ...process.env,
        WORKDECK_BIND: '127.0.0.1',
        WORKDECK_PORT: String(serverPort),
        WORKDECK_DATA_DIR: dataDir,
        WORKDECK_DB_PATH: path.join(dataDir, 'workdeck.sqlite'),
        WORKDECK_SESSION_SECRET: 'visual-test-secret',
        WORKDECK_INITIAL_PASSWORD: password,
        WORKDECK_LOG_LEVEL: 'warn',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const serverLines = captureOutput(serverProcess, 'server');
    await waitForUrl(`${serverOrigin}/api/v1/health`, 60_000, [
      { label: 'server', child: serverProcess, lines: serverLines },
    ]);

    // Web dev server: the sanctioned dev path (5173 proxies /api and
    // /terminal-stream). --host 127.0.0.1 is REQUIRED: vite's default
    // `localhost` bind is ::1-only here; --strictPort fails loudly on a
    // stale listener instead of drifting to 5174.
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

    // A real temp directory as the new session's root (non-Git is valid).
    sessionRootDir = mkdtempSync(path.join('/tmp/opencode', 'wd-g2-visual-root-'));
  });

  test.afterAll(() => {
    serverProcess?.kill('SIGTERM');
    viteProcess?.kill('SIGTERM');
    if (dataDir !== '') {
      rmSync(dataDir, { recursive: true, force: true });
    }
    if (sessionRootDir !== '') {
      rmSync(sessionRootDir, { recursive: true, force: true });
    }
  });

  test('production landing/wizard/workspace/settings keep the reference chrome', async ({
    page,
  }, testInfo) => {
    test.setTimeout(300_000);
    const view: View = testInfo.project.name === 'mobile' ? 'mobile' : 'desktop';

    // ---- Login (real G1 auth; first-use password from the server env).
    await page.goto(`${webOrigin}/login`);
    await page.getByLabel('Password').fill(password);
    await page.getByTestId('wd-login-submit').click();
    // Round-2 production landing replaces the G1 harness redirect target.
    await expect(page.getByRole('heading', { name: 'Sessions' })).toBeVisible({ timeout: 30_000 });
    await page.emulateMedia({ reducedMotion: 'reduce' });

    // ---- landing-empty: first use, no sessions. Production ships no
    // fixture cards; the comparison is layout/chrome/token fidelity of
    // the topbar, heading, search and New session CTA against the seeded
    // reference landing (the whole card region is legitimately absent —
    // see KNOWN-DIFFERENCES.md). Measured diff ≤0.01 (demo label removed
    // + card region swapped for the approved empty state); 0.03 is the
    // tuned honest ceiling.
    await settle(page);
    await expectReferenceMatch(page, 'landing', view, 0.03);

    // ---- wizard-connection: step 1 at rest (Local machine default).
    await page.getByRole('button', { name: 'New session' }).click();
    await expect(page.getByRole('dialog', { name: 'New session' })).toBeVisible();
    await expect(page.getByText('Where will this session run?')).toBeVisible();
    await settle(page);
    // Measured diff ≤0.01 (mock demo notices absent, backdrop differs).
    await expectReferenceMatch(page, 'wizard-connection', view, 0.03);

    // ---- wizard-directory: the real directory browser open over a real
    // temp directory (reference lists its fictional example filesystem —
    // content legitimately differs).
    await page.getByRole('button', { name: 'Local machine' }).click();
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByLabel('Main directory')).toBeVisible();
    await page.getByLabel('Main directory').fill(sessionRootDir);
    await page.getByRole('button', { name: 'Browse' }).click();
    await expect(page.getByRole('button', { name: 'Select directory' })).toBeVisible();
    await settle(page);
    // Measured diff 0.03 desktop / 0.05 mobile (real filesystem listing in
    // place of the fictional one).
    await expectReferenceMatch(page, 'wizard-directory', view, 0.07);

    // ---- Complete the wizard: a real empty session.
    await page.getByRole('button', { name: 'Select directory' }).click();
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByLabel('Session name')).toBeVisible();
    await page.getByLabel('Session name').fill('g2-visual');
    await page.getByRole('button', { name: 'Create session' }).click();

    // ---- workspace-empty: the approved empty state ("No terminals
    // yet") against the reference workspace with its seeded Props
    // terminal. Desktop shows the empty-workspace pane; mobile shows the
    // empty terminal list while the reference baseline is the focused
    // terminal screen — the largest legitimate diff.
    await expect(page.locator('.empty-workspace h2')).toHaveText('No terminals yet', {
      timeout: 30_000,
    });
    await settle(page);
    // Measured diff 0.03 desktop / 0.07 mobile (seeded sidebar + Props
    // terminal vs the approved empty state); 0.10 is the tuned ceiling —
    // it still catches chrome drift (a missing 258px sidebar alone would
    // move ~0.17 of all pixels).
    await expectReferenceMatch(page, 'workspace', view, 0.1);

    // ---- settings: same modal chrome (Sound/Push switches, no Done CTA);
    // only the dimmed backdrop differs (empty vs seeded workspace).
    await page.getByRole('button', { name: 'Settings' }).click();
    await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible();
    await expect(page.getByText('Sound alerts')).toBeVisible();
    await expect(page.getByText('Push notifications')).toBeVisible();
    await settle(page);
    // Measured diff ≤0.02 (dimmed backdrop content only).
    await expectReferenceMatch(page, 'settings', view, 0.04);
  });
});
