import { defineConfig, devices } from '@playwright/test';

// Immutable visual baseline: serves the byte-exact design reference read-only
// and captures the prototype landing at the approved review viewports. These
// screenshots are the comparison baseline for later gates — never regenerated
// to match production output; production is compared against them.
const REFERENCE_URL = 'http://127.0.0.1:8123/frontend/index.html';

export default defineConfig({
  testDir: '.',
  outputDir: './test-results',
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  projects: [
    {
      name: 'desktop',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 810 } },
    },
    {
      name: 'mobile',
      use: { ...devices['Desktop Chrome'], viewport: { width: 390, height: 844 } },
    },
  ],
  webServer: {
    command: 'python3 -m http.server 8123 --bind 127.0.0.1',
    url: REFERENCE_URL,
    cwd: '../../design/reference/v1.1',
    reuseExistingServer: true,
    timeout: 30_000,
  },
});
