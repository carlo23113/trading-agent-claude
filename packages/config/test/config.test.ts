import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { describe, expect, it } from 'vitest';
import { LIVE_EXECUTION_COMPILED, loadConfig } from '../src/index.js';

const example = parseEnv(
  readFileSync(new URL('../../../.env.example', import.meta.url), 'utf8'),
) as Record<string, string>;
const env = (over: Record<string, string | undefined> = {}) => ({
  ...example,
  SESSION_SECRET: 'x'.repeat(32),
  ...over,
});

describe('defaults', () => {
  it('resolves .env.example to paused PAPER even though the target is DEMO', () => {
    const config = loadConfig(env());
    expect(config.requestedMode).toBe('DEMO');
    expect(config.effectiveMode).toBe('PAPER');
    expect(config.startPaused).toBe(true);
    expect(config.liveExecutionCompiled).toBe(false);
  });
  it('keeps BACKTEST distinct from PAPER', () => {
    expect(loadConfig(env({ TRADING_MODE: 'BACKTEST' })).effectiveMode).toBe('BACKTEST');
  });
  it('ships no secret in .env.example', () => {
    for (const key of [
      'SESSION_SECRET',
      'OPENAI_API_KEY',
      'CALENDAR_API_KEY',
      'TELEGRAM_BOT_TOKEN',
    ])
      expect(example[key], key).toBe('');
    expect(() => loadConfig(example)).toThrow(/SESSION_SECRET/);
  });
});

describe('live mode is impossible', () => {
  it.each([
    [{ TRADING_MODE: 'LIVE' }, /TRADING_MODE: LIVE is refused/],
    [{ ALLOW_LIVE_TRADING: 'true' }, /ALLOW_LIVE_TRADING/],
    [{ LIVE_EXECUTION_COMPILED: 'true' }, /cannot add a build-time capability/],
    [
      { TRADING_MODE: 'LIVE', ALLOW_LIVE_TRADING: 'true', LIVE_EXECUTION_COMPILED: 'true' },
      /LIVE is refused/,
    ],
    [{ EXECUTION_ADAPTER: 'MT5' }, /MT5 is not implemented/],
    [{ START_PAUSED: 'false' }, /START_PAUSED/],
  ])('refuses %o', (over, message) => {
    expect(() => loadConfig(env(over))).toThrow(message);
  });
  it('has a compiled constant that is false', () => {
    expect(LIVE_EXECUTION_COMPILED).toBe(false);
  });
});

describe('strictness', () => {
  it.each(['TRUE', '1', 'yes', ''])('rejects ambiguous boolean %j', (value) => {
    expect(() => loadConfig(env({ ALLOW_LIVE_TRADING: value }))).toThrow(/ALLOW_LIVE_TRADING/);
  });
  it('rejects missing safety flags instead of defaulting them', () => {
    expect(() => loadConfig(env({ START_PAUSED: undefined }))).toThrow(/START_PAUSED/);
  });
  it('rejects insecure defaults when deployed', () => {
    expect(() => loadConfig(env({ APP_ENV: 'production' }))).toThrow(
      /DATABASE_URL[\s\S]*WEB_ORIGIN[\s\S]*NODE_ENV/,
    );
  });
  it('never echoes a rejected value', () => {
    expect(() => loadConfig(env({ SESSION_SECRET: 'short-secret' }))).toThrow(
      expect.not.objectContaining({ message: expect.stringContaining('short-secret') }),
    );
  });
  it('requires explicit freshness limits and a poll faster than the limit', () => {
    expect(() => loadConfig(env({ MARKET_MAX_QUOTE_AGE_MS: undefined }))).toThrow(/QUOTE_AGE/);
    expect(() => loadConfig(env({ MARKET_QUOTE_POLL_MS: '3000' }))).toThrow(/must be shorter/);
    expect(() => loadConfig(env({ MARKET_BROKER_ALIASES: '' }))).toThrow(/ALIASES/);
  });
  it('requires strategies to be pinned to a version, and lets blank mean none', () => {
    const enabled = (value: string | undefined) =>
      loadConfig(env({ ENABLED_STRATEGIES: value })).analysis.enabledStrategies;
    expect(enabled('trend_pullback_v1@1.0.0')).toEqual(['trend_pullback_v1@1.0.0']);
    expect(enabled('')).toEqual([]);
    for (const value of [undefined, 'trend_pullback_v1', '*', 'trend_pullback_v1@latest'])
      expect(() => enabled(value)).toThrow(/ENABLED_STRATEGIES/);
  });
  it('refuses an analysis timeout that would make quotes stale', () => {
    expect(() => loadConfig(env({ ANALYSIS_TIMEOUT_MS: '2000' }))).toThrow(/ANALYSIS_TIMEOUT_MS/);
  });
  it('requires every cost assumption of the paper broker', () => {
    for (const name of [
      'SIMULATOR_STARTING_BALANCE',
      'SIMULATOR_COMMISSION_PER_LOT_SIDE',
      'SIMULATOR_SLIPPAGE_POINTS',
      'SIMULATOR_LEVERAGE',
    ])
      expect(() => loadConfig(env({ [name]: undefined })), name).toThrow(name);
    expect(() => loadConfig(env({ SIMULATOR_LEVERAGE: '0' }))).toThrow(/LEVERAGE/);
  });
  it('requires every model limit, and accepts no provider but the fake one', () => {
    for (const name of ['LLM_PROVIDER', 'LLM_TIMEOUT_MS', 'LLM_MAX_TOOL_CALLS', 'LLM_MAX_TOKENS'])
      expect(() => loadConfig(env({ [name]: undefined })), name).toThrow(name);
    expect(() => loadConfig(env({ LLM_PROVIDER: 'OPENAI' }))).toThrow(/LLM_PROVIDER/);
    expect(() => loadConfig(env({ LLM_TIMEOUT_MS: '60000' }))).toThrow(/LLM_TIMEOUT_MS/);
  });
  it('requires every calendar and blackout limit', () => {
    for (const name of [
      'CALENDAR_POLL_SECONDS',
      'CALENDAR_MAX_AGE_SECONDS',
      'CALENDAR_COVERAGE_HOURS',
      'NEWS_BLACKOUT_BEFORE_MINUTES',
      'NEWS_BLACKOUT_AFTER_MINUTES',
      'NEWS_SETTLE_MINUTES',
      'NEWS_MAX_RANGE_RATIO',
      'NEWS_MAX_SPREAD_RATIO',
    ])
      expect(() => loadConfig(env({ [name]: undefined })), name).toThrow(name);
    expect(() => loadConfig(env({ NEWS_BLACKOUT_AFTER_MINUTES: '0' }))).toThrow(/AFTER_MINUTES/);
    expect(() => loadConfig(env({ CALENDAR_POLL_SECONDS: '600' }))).toThrow(/at most half/);
  });
  it('rejects unknown time zones', () => {
    expect(() => loadConfig(env({ DISPLAY_TIMEZONE: 'Asia/Nowhere' }))).toThrow(/IANA/);
  });
});
