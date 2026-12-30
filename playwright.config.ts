import { defineConfig, devices } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

const example = parseEnv(readFileSync('.env.example', 'utf8')) as Record<string, string>;
const databaseUrl =
  process.env['E2E_DATABASE_URL'] ?? example['DATABASE_URL']!.replace(/xauusd$/, 'xauusd_e2e_test');
/** Exists only in the disposable e2e database. */
export const E2E_OWNER = { email: 'e2e@example.test', password: 'e2e-only-password' };
const [apiPort, webPort, analysisPort] = [4100, 3100, 8100];
const env = {
  ...example,
  NODE_ENV: 'production',
  APP_ENV: 'ci',
  SESSION_SECRET: 'e2e-tests-only'.padEnd(32, '-'),
  DATABASE_URL: databaseUrl,
  REDIS_URL: process.env['E2E_REDIS_URL'] ?? example['REDIS_URL']!,
  SEED_OWNER_EMAIL: E2E_OWNER.email,
  SEED_OWNER_PASSWORD: E2E_OWNER.password,
  API_PORT: String(apiPort),
  WEB_ORIGIN: `http://127.0.0.1:${webPort}`,
  ANALYSIS_BASE_URL: `http://127.0.0.1:${analysisPort}`,
};

export default defineConfig({
  testDir: 'e2e',
  forbidOnly: !!process.env['CI'],
  reporter: 'list',
  use: { baseURL: `http://127.0.0.1:${webPort}`, trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  // Never reuse a server: a stale or differently configured one would invalidate the result.
  webServer: [
    {
      command:
        'pnpm db:migrate:deploy && node scripts/verify/empty-e2e-db.mjs && node apps/api/dist/seed.js && (node apps/worker/dist/main.js & exec node apps/api/dist/main.js)',
      url: `http://127.0.0.1:${apiPort}/api/v1/health`,
      env,
      reuseExistingServer: false,
    },
    {
      command: `uv run --locked uvicorn app.main:app --port ${analysisPort}`,
      cwd: 'services/analysis',
      url: `http://127.0.0.1:${analysisPort}/health`,
      reuseExistingServer: false,
    },
    {
      command: 'node apps/web/.output/server/index.mjs',
      url: `http://127.0.0.1:${webPort}`,
      env: {
        HOST: '127.0.0.1',
        PORT: String(webPort),
        NUXT_API_BASE_URL: `http://127.0.0.1:${apiPort}`,
      },
      reuseExistingServer: false,
    },
  ],
});
