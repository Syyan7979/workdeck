import { existsSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

const REFERENCE_URL = 'http://127.0.0.1:8123/frontend/index.html';
const MINIMUM_BYTES = 10 * 1024;

const here =
  typeof __dirname === 'string'
    ? __dirname
    : path.dirname(fileURLToPath(import.meta.url));
const BASELINE_DIR = path.join(here, 'baseline');

test.beforeAll(() => {
  mkdirSync(BASELINE_DIR, { recursive: true });
});

test('capture the reference landing baseline', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop' && testInfo.project.name !== 'mobile');

  await page.goto(REFERENCE_URL);
  await page.waitForLoadState('networkidle');

  const suffix = testInfo.project.name === 'mobile' ? 'mobile' : 'desktop';
  const screenshotPath = path.join(BASELINE_DIR, `reference-landing-${suffix}.png`);

  // Viewport-sized capture (not fullPage): the approved review framing.
  await page.screenshot({ path: screenshotPath, fullPage: false });

  expect(existsSync(screenshotPath)).toBe(true);
  expect(statSync(screenshotPath).size).toBeGreaterThan(MINIMUM_BYTES);
});
