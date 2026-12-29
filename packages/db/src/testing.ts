import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

export const exampleEnv = parseEnv(
  readFileSync(new URL('../../../.env.example', import.meta.url), 'utf8'),
) as Record<string, string>;

/** URL of a disposable database. Tests truncate it, so its name must end in _test. */
export function testDatabaseUrl(name: string): string {
  if (!/^\w+_test$/.test(name)) throw new Error('Test database names must end in _test');
  const url = new URL(process.env['TEST_DATABASE_URL'] ?? exampleEnv['DATABASE_URL']!);
  url.pathname = `/${name}`;
  return url.toString();
}

/** Creates the database if needed and applies every migration. */
export function migrateTestDatabase(name: string): void {
  execFileSync('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, DATABASE_URL: testDatabaseUrl(name) },
  });
}

/** Settings for a complete, valid test configuration. */
export const testEnv = (database: string): Record<string, string> => ({
  ...exampleEnv,
  NODE_ENV: 'test',
  APP_ENV: 'ci',
  SESSION_SECRET: 'integration-tests-only'.padEnd(32, '-'),
  DATABASE_URL: testDatabaseUrl(database),
  REDIS_URL: process.env['TEST_REDIS_URL'] ?? exampleEnv['REDIS_URL']!,
});
