import { defineConfig, devices } from '@playwright/test';

const API = 'http://localhost:4100';
const WEB = 'http://localhost:3100';

/**
 * Browser tests: the real web app against the real API with fake Claude and YouTube
 * (apps/api/test/browser-server.mjs). Needs `pnpm infra:up` and `pnpm build`.
 *
 *   pnpm --filter @trackport/web test:e2e
 *
 * Ports 3100/4100 and their own build folder, queue prefix and test users, so a running
 * `pnpm dev` (3000/4000) is never touched.
 */
export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? 'list' : [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: WEB,
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      command: 'node ../api/test/browser-server.mjs',
      url: `${API}/health`,
      env: { E2E_API_PORT: '4100', E2E_WEB_URL: WEB },
      reuseExistingServer: false,
      timeout: 60_000,
      stdout: 'pipe',
      // SIGTERM and wait: the server removes its test users, songs and queues on the way out
      gracefulShutdown: { signal: 'SIGTERM', timeout: 15_000 },
    },
    {
      command: 'pnpm exec next build && pnpm exec next start --port 3100',
      url: WEB,
      env: { NEXT_PUBLIC_API_URL: API, NEXT_DIST_DIR: '.next-e2e' },
      reuseExistingServer: false,
      timeout: 240_000,
    },
  ],
});
