/**
 * G2 — reference state baselines.
 *
 * Drives the immutable design reference (served read-only by the shared
 * playwright.config.ts python http.server) through its own real
 * `data-act` interactions and captures full-viewport screenshots of the
 * approved review states at 1440×810 (desktop) and 390×844 (mobile) into
 * tests/visual/baseline/reference-<state>-<view>.png.
 *
 * The landing baseline is owned by reference-baseline.spec.ts; this spec
 * deliberately never captures or guards it.
 *
 * Capture discipline:
 * - UPDATE_BASELINES=1 → drive every state and write the PNGs (run this
 *   spec file alone: `UPDATE_BASELINES=1 node_modules/.bin/playwright
 *   test --config tests/visual/playwright.config.ts reference-states`).
 * - default run → a cheap committed-artifact guard: every baseline PNG
 *   must exist with the exact approved review dimensions. No browser
 *   interaction, no re-capture.
 *
 * Determinism: each test gets a fresh browser context ⇒ fresh
 * localStorage ⇒ the prototype's own seed data loads. The viewport and
 * deviceScaleFactor 1 come from the config projects. We emulate
 * prefers-reduced-motion and take the raw screenshot with animations
 * disabled (the reference CSS defines no keyframes — only transitions —
 * so `animations: 'disabled'` fast-forwards them to their end state) and
 * the text caret hidden, after network idle plus a fixed 250ms settle.
 *
 * The same drive sequence serves both viewports: the reference is one
 * responsive stylesheet (media query ≤680px), and its mobile flow uses
 * the identical data-act values — open-project shows the terminal list
 * on mobile and the workspace on desktop; select-terminal then opens
 * the mobile-focused terminal screen.
 */
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

const REFERENCE_URL = 'http://127.0.0.1:8123/frontend/index.html';
const UPDATE_BASELINES = process.env.UPDATE_BASELINES === '1';
const MINIMUM_BYTES = 10 * 1024;

type View = 'desktop' | 'mobile';
const VIEWPORTS: Record<View, { width: number; height: number }> = {
  desktop: { width: 1440, height: 810 },
  mobile: { width: 390, height: 844 },
};

const here =
  typeof __dirname === 'string' ? __dirname : path.dirname(fileURLToPath(import.meta.url));
const BASELINE_DIR = path.join(here, 'baseline');

/**
 * Read a PNG's IHDR dimensions without any image dependency:
 * 8-byte signature, then length(4)+type(4), width at offset 16 and
 * height at offset 20, both big-endian.
 */
function readPngSize(file: string): { width: number; height: number } {
  const header = readFileSync(file).subarray(0, 24);
  expect(header.subarray(0, 8).toString('hex'), `${file} must be a PNG`).toBe('89504e470d0a1a0a');
  return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
}

/** Open the seeded landing (fresh context ⇒ the prototype's seed data). */
async function openLanding(page: Page): Promise<void> {
  await page.goto(REFERENCE_URL);
  await page.waitForLoadState('networkidle');
  await expect(page.getByRole('heading', { name: 'Sessions' })).toBeVisible();
}

/** data-act="open-project": resume The Life Archives session. */
async function openProject(page: Page): Promise<void> {
  await page.click('[data-act="open-project"][data-id="tla"]');
  await expect(page.locator('.terminal-list')).toBeVisible();
}

/** data-act="select-terminal": click the Props terminal card. */
async function selectPropsTerminal(page: Page): Promise<void> {
  await page.click('[data-act="select-terminal"][data-id="props"]');
  await expect(page.locator('.terminal-header strong')).toHaveText('Props');
}

/** data-act="new-project" → the wizard's Connection step. */
async function startWizard(page: Page): Promise<void> {
  await page.click('[data-act="new-project"]');
  await expect(page.locator('.wizard-steps')).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'New session' })).toContainText(
    'Where will this session run?',
  );
}

type StateName =
  | 'wizard-connection'
  | 'wizard-directory'
  | 'wizard-name'
  | 'workspace'
  | 'new-terminal'
  | 'settings'
  | 'activity'
  | 'artifacts'
  | 'artifact-preview';

const DRIVERS: Record<StateName, (page: Page) => Promise<void>> = {
  'wizard-connection': async (page) => {
    await openLanding(page);
    await startWizard(page);
    // Step 1 at rest: Local machine preselected, no validation copy.
  },

  'wizard-directory': async (page) => {
    await openLanding(page);
    await startWizard(page);
    await page.click('[data-act="project-next"]');
    await expect(page.getByLabel('Main directory')).toBeVisible();
    // Browser open over the example filesystem listing.
    await page.click('[data-act="browse"]');
    await expect(page.locator('.directory-browser')).toBeVisible();
    await expect(page.locator('.directory-browser .folder-row').first()).toBeVisible();
  },

  'wizard-name': async (page) => {
    await openLanding(page);
    await startWizard(page);
    await page.click('[data-act="project-next"]');
    await page.click('[data-act="project-next"]');
    // Default suggested name = directory basename ("Projects") + summary.
    await expect(page.getByLabel('Session name')).toHaveValue('Projects');
    await expect(page.getByRole('button', { name: 'Create session' })).toBeVisible();
  },

  workspace: async (page) => {
    await openLanding(page);
    await openProject(page);
    // Click the Props card explicitly (the review checklist's selected
    // state; desktop shows the full workspace, mobile the focused
    // terminal screen).
    await selectPropsTerminal(page);
    await expect(page.locator('.terminal-footer')).toBeVisible();
  },

  'new-terminal': async (page) => {
    await openLanding(page);
    await openProject(page);
    await page.click('[data-act="new-terminal"]');
    await expect(page.getByRole('dialog', { name: 'New terminal' })).toBeVisible();
    // Automatic worktree mode: generated branch + searchable base selector
    // + directory preview visible.
    await page.click('[data-act="option"][data-key="mode"][data-value="auto"]');
    await expect(page.getByRole('dialog', { name: 'New terminal' })).toContainText(
      'Worktree settings',
    );
    await expect(page.locator('#field-branchOverride')).toHaveValue('workdeck/terminal');
  },

  settings: async (page) => {
    await openLanding(page);
    await openProject(page);
    await page.click('[data-act="settings"]');
    await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible();
    await expect(page.getByText('Sound alerts')).toBeVisible();
    await expect(page.getByText('Push notifications')).toBeVisible();
  },

  activity: async (page) => {
    await openLanding(page);
    await openProject(page);
    await page.click('[data-act="activity"]');
    await expect(page.locator('.activity-panel')).toBeVisible();
    await expect(page.locator('.activity-panel')).toContainText('Permission requested');
  },

  artifacts: async (page) => {
    await openLanding(page);
    await openProject(page);
    await page.click('[data-act="artifacts"]');
    await expect(page.locator('.artifact-panel')).toBeVisible();
    // All 11 synthetic fixtures are in scope: "11 files".
    await expect(page.locator('.artifact-panel')).toContainText('11 files');
  },

  'artifact-preview': async (page) => {
    await openLanding(page);
    await openProject(page);
    await page.click('[data-act="artifacts"]');
    await expect(page.locator('.artifact-panel')).toBeVisible();
    // The newest fixture: the Props markdown handoff, as a text preview.
    await page.click('[data-act="artifact-preview"][data-id="a0"]');
    await expect(page.locator('.artifact-preview')).toBeVisible();
    await expect(page.locator('.artifact-preview')).toContainText('PROPS-G3-HANDOFF.md');
  },
};

const STATES = Object.keys(DRIVERS) as StateName[];

test.beforeAll(() => {
  mkdirSync(BASELINE_DIR, { recursive: true });
});

for (const state of STATES) {
  test(`reference state: ${state}`, async ({ page }, testInfo) => {
    const view: View = testInfo.project.name === 'mobile' ? 'mobile' : 'desktop';
    const screenshotPath = path.join(BASELINE_DIR, `reference-${state}-${view}.png`);

    if (!UPDATE_BASELINES) {
      // Default guard: the committed baseline must exist at the exact
      // approved review dimensions. No browser work, no re-capture.
      expect(existsSync(screenshotPath), `missing committed baseline: ${screenshotPath}`).toBe(
        true,
      );
      expect(readPngSize(screenshotPath), `baseline dimensions for ${state} (${view})`).toEqual(
        VIEWPORTS[view],
      );
      return;
    }

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await DRIVERS[state](page);
    await page.waitForLoadState('networkidle');
    // Fixed settle so late re-layout never enters the frame.
    await page.waitForTimeout(250);
    // Viewport-sized capture (not fullPage): the approved review framing.
    await page.screenshot({
      path: screenshotPath,
      fullPage: false,
      caret: 'hide',
      animations: 'disabled',
    });
    expect(existsSync(screenshotPath)).toBe(true);
    expect(statSync(screenshotPath).size).toBeGreaterThan(MINIMUM_BYTES);
  });
}
