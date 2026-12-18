import { defineConfig, devices } from '@playwright/test';

// G1 full-stack acceptance: the spec itself builds and spawns the REAL
// server (apps/server dist) and the Vite dev server (5173, /api +
// /terminal-stream proxy), so the run needs no external fixtures.
export default defineConfig({
  testDir: '.',
  outputDir: './test-results',
  timeout: 240_000,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
