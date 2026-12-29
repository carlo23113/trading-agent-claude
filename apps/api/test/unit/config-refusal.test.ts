import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { expect, it } from 'vitest';

// A complete, valid environment, so the live setting is the only thing left to refuse.
const valid = {
  ...parseEnv(readFileSync('../../.env.example', 'utf8')),
  SESSION_SECRET: 'refusal-tests-only'.padEnd(32, '-'),
};

// Starts the built entry point: the process itself must refuse, not just the config function.
it.each([
  [{ TRADING_MODE: 'LIVE' }, 'LIVE is refused'],
  [{ ALLOW_LIVE_TRADING: 'true' }, 'ALLOW_LIVE_TRADING'],
  [{ LIVE_EXECUTION_COMPILED: 'true' }, 'build-time capability'],
])('the API process exits when started with %o', { timeout: 30_000 }, (over, message) => {
  const run = spawnSync('node', ['dist/main.js'], {
    encoding: 'utf8',
    env: { ...process.env, ...valid, ...over },
  });
  expect(run.status).toBe(1);
  expect(run.stderr).toContain(message);
});
