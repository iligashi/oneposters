import { defineConfig, devices } from '@playwright/test'

/**
 * End-to-end tests run the real Next.js app (pages, route handlers, pricing,
 * staff checks) against an in-memory fake Supabase (e2e/fake-supabase.mjs),
 * so they never read or write a real database.
 *
 *   pnpm test:e2e              production build + start (what CI runs)
 *   E2E_DEV=1 pnpm test:e2e    next dev, faster to iterate locally
 *   E2E_CHANNEL=chrome         use the installed Chrome instead of Playwright's Chromium
 */
const APP_PORT = 3100
const SUPABASE_PORT = 54399
const SUPABASE_URL = `http://127.0.0.1:${SUPABASE_PORT}`
const next = 'node node_modules/next/dist/bin/next'

// Explicit values override anything in .env.local, so a local run can never reach production services.
const appEnv = {
  NEXT_PUBLIC_SUPABASE_URL: SUPABASE_URL,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'e2e-anon-key',
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'e2e-anon-key',
  SUPABASE_SERVICE_ROLE_KEY: 'e2e-service-role-key',
  SUPABASE_SECRET_KEY: 'e2e-service-role-key',
  BLOB_READ_WRITE_TOKEN: '',
  STUDIO_BLOB_READ_WRITE_TOKEN: '',
  ERROR_WEBHOOK_URL: '',
  OPS_WEBHOOK_URL: '',
  NEXT_PUBLIC_TURNSTILE_SITE_KEY: '',
  TURNSTILE_SECRET_KEY: '',
  NEXT_TELEMETRY_DISABLED: '1',
}

export default defineConfig({
  testDir: 'e2e',
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://localhost:${APP_PORT}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    ...devices['Desktop Chrome'],
    channel: process.env.E2E_CHANNEL || undefined,
  },
  webServer: [
    {
      command: 'node e2e/fake-supabase.mjs',
      url: `${SUPABASE_URL}/__db`,
      env: { FAKE_SUPABASE_PORT: String(SUPABASE_PORT) },
      reuseExistingServer: false,
    },
    {
      command: process.env.E2E_DEV ? `${next} dev -p ${APP_PORT}` : `${next} build && ${next} start -p ${APP_PORT}`,
      url: `http://localhost:${APP_PORT}/api/health`,
      env: appEnv,
      timeout: 300_000,
      reuseExistingServer: false,
    },
  ],
})
