import { defineConfig } from '@playwright/test'

// Release-time e2e checks (tests/e2e-release) — run by the architect from the main
// checkout when no scheduler jobs are live: `npm run test:e2e:release`. See tests/README.md.
export default defineConfig({
  testDir: 'tests/e2e-release',
  testMatch: ['**/*.spec.ts'],
  timeout: 180_000,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: { trace: 'retain-on-failure' },
})
