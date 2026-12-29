import { loadConfig, type AppConfig } from '@xau/config';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

const example = parseEnv(
  readFileSync(new URL('../../../../.env.example', import.meta.url), 'utf8'),
) as Record<string, string>;

export const testDatabaseUrl =
  process.env['TEST_DATABASE_URL'] ?? example['DATABASE_URL']!.replace(/xauusd$/, 'xauusd_test');
// These tests truncate tables, so they must never point at a working database.
if (!new URL(testDatabaseUrl).pathname.endsWith('_test'))
  throw new Error('Integration tests require a database whose name ends in _test');

export const testConfig = (over: Record<string, string> = {}): AppConfig =>
  loadConfig({
    ...example,
    NODE_ENV: 'test',
    APP_ENV: 'ci',
    SESSION_SECRET: 'integration-tests-only'.padEnd(32, '-'),
    DATABASE_URL: testDatabaseUrl,
    REDIS_URL: process.env['TEST_REDIS_URL'] ?? example['REDIS_URL']!,
    // Port 9 is the discard port: analysis is deliberately down in these tests.
    ANALYSIS_BASE_URL: 'http://127.0.0.1:9',
    ...over,
  });
