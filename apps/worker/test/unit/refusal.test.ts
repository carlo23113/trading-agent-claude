import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { expect, it } from 'vitest';

// A complete, valid environment, so the live setting is the only thing left to refuse.
const valid = {
  ...parseEnv(readFileSync('../../.env.example', 'utf8')),
  SESSION_SECRET: 'refusal-tests-only'.padEnd(32, '-'),
};

it('the worker process exits when started with TRADING_MODE=LIVE', { timeout: 30_000 }, () => {
  const run = spawnSync('node', ['dist/main.js'], {
    encoding: 'utf8',
    env: { ...process.env, ...valid, TRADING_MODE: 'LIVE' },
  });
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('LIVE is refused');
});
