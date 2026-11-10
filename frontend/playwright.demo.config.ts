import { defineConfig } from '@playwright/test';

// The side-by-side demo: real windows, one at a time, slow enough to follow. `DEMO_PAUSE_MS` sets the pause between
// steps (default 3000), `DEMO_SLOWMO_MS` the delay before each browser action (default 600).
export default defineConfig({
  testDir: 'tests/demo',
  workers: 1,
  retries: 0,
  timeout: 10 * 60_000,
  reporter: 'list',
  use: { launchOptions: { slowMo: Number(process.env.DEMO_SLOWMO_MS ?? 600) } },
});
