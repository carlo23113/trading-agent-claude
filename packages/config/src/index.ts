import { z } from 'zod';

/**
 * Build-time capability. There is no live execution code in this repository, and no
 * environment variable can change this constant.
 */
export const LIVE_EXECUTION_COMPILED = false as const;

export type EffectiveMode = 'BACKTEST' | 'PAPER' | 'DEMO';

export class ConfigError extends Error {
  constructor(readonly issues: string[]) {
    super(`Invalid configuration:\n  - ${issues.join('\n  - ')}`);
    this.name = 'ConfigError';
  }
}

// Strict on purpose: "TRUE", "1" or "yes" must never be guessed at for a safety flag.
const flag = z.enum(['true', 'false']).transform((v) => v === 'true');
const blankable = z.string().trim().default('');
const url = (...protocols: string[]) =>
  z.string().refine((v) => URL.canParse(v) && protocols.includes(new URL(v).protocol), {
    message: `must be a URL using ${protocols.join(' or ')}`,
  });
const timezone = z.string().refine(
  (tz) => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  },
  { message: 'must be an IANA time zone' },
);

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']),
  APP_ENV: z.enum(['local', 'ci', 'staging', 'production']),
  TRADING_MODE: z.enum(['BACKTEST', 'PAPER', 'DEMO', 'LIVE']),
  START_PAUSED: flag,
  ALLOW_LIVE_TRADING: flag,
  LIVE_EXECUTION_COMPILED: flag,
  DEFAULT_SYMBOL: z.literal('XAUUSD'),
  DISPLAY_TIMEZONE: timezone,
  RISK_DAY_TIMEZONE: timezone,
  EXECUTION_ADAPTER: z.enum(['SIMULATOR', 'MT5']),
  MARKET_DATA_ADAPTER: z.enum(['FIXTURE', 'MT5']),
  CALENDAR_PROVIDER: z.enum(['FIXTURE']),
  LLM_PROVIDER: z.enum(['MOCK']),
  LLM_TIMEOUT_MS: z.coerce.number().int().min(100).max(30_000),
  LLM_MAX_TOOL_CALLS: z.coerce.number().int().min(1).max(20),
  LLM_MAX_TOKENS: z.coerce.number().int().min(1).max(1_000_000),
  DATABASE_URL: url('postgresql:', 'postgres:'),
  REDIS_URL: url('redis:', 'rediss:'),
  ANALYSIS_BASE_URL: url('http:', 'https:'),
  API_HOST: z.string().default('127.0.0.1'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  WEB_ORIGIN: url('http:', 'https:'),
  SESSION_SECRET: z.string().min(32, 'must be at least 32 characters; run `pnpm env:init`'),
  SESSION_TTL_MINUTES: z.coerce.number().int().min(5).max(1440).default(480),
  MARKET_BROKER_ALIASES: z
    .string()
    .transform((v) => v.split(',').map((alias) => alias.trim()))
    .refine((v) => v.every((alias) => /^[\w.#+-]{1,64}$/.test(alias)), 'must list broker symbols'),
  MARKET_QUOTE_POLL_MS: z.coerce.number().int().min(250).max(60_000),
  MARKET_MAX_QUOTE_AGE_MS: z.coerce.number().int().min(500).max(60_000),
  MARKET_BAR_GRACE_MS: z.coerce.number().int().min(1000).max(240_000),
  MARKET_MAX_CLOCK_SKEW_MS: z.coerce.number().int().min(0).max(10_000),
  MARKET_QUOTE_RETENTION_HOURS: z.coerce.number().int().min(1).max(8760),
  ANALYSIS_TIMEOUT_MS: z.coerce.number().int().min(100).max(10_000),
  // Pinned to exact versions, so new code never starts proposing by itself. Blank enables none.
  ENABLED_STRATEGIES: z
    .string()
    .transform((v) => v.split(',').flatMap((id) => id.trim() || []))
    .refine(
      (v) => v.every((id) => /^[a-z0-9_]+@\d+\.\d+\.\d+$/.test(id)),
      'must list strategies as id@version',
    ),
  CALENDAR_POLL_SECONDS: z.coerce.number().int().min(10).max(3600),
  CALENDAR_MAX_AGE_SECONDS: z.coerce.number().int().min(60).max(86_400),
  CALENDAR_COVERAGE_HOURS: z.coerce.number().int().min(1).max(168),
  NEWS_BLACKOUT_BEFORE_MINUTES: z.coerce.number().int().min(1).max(1440),
  NEWS_BLACKOUT_AFTER_MINUTES: z.coerce.number().int().min(1).max(1440),
  NEWS_SETTLE_MINUTES: z.coerce.number().int().min(0).max(1440),
  NEWS_MAX_RANGE_RATIO: z.coerce.number().min(1).max(100),
  NEWS_MAX_SPREAD_RATIO: z.coerce.number().gt(0).max(100),
  SIMULATOR_STARTING_BALANCE: z.string().regex(/^[1-9]\d{0,8}(\.\d{1,2})?$/),
  SIMULATOR_COMMISSION_PER_LOT_SIDE: z.string().regex(/^\d{1,3}(\.\d{1,2})?$/),
  SIMULATOR_SLIPPAGE_POINTS: z.coerce.number().int().min(0).max(1000),
  SIMULATOR_LEVERAGE: z.string().regex(/^[1-9]\d{0,2}$/),
  SIMULATOR_SEED: z.coerce.number().int().min(1).max(2_147_483_647),
  MT5_BRIDGE_BASE_URL: blankable,
  MT5_EXPECTED_DEMO_ACCOUNT: blankable,
  MT5_EXPECTED_DEMO_SERVER: blankable,
});

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  appEnv: 'local' | 'ci' | 'staging' | 'production';
  requestedMode: 'BACKTEST' | 'PAPER' | 'DEMO';
  /** What the system actually is. Labels and records use this, never requestedMode. */
  effectiveMode: EffectiveMode;
  startPaused: true;
  liveExecutionCompiled: typeof LIVE_EXECUTION_COMPILED;
  symbol: 'XAUUSD';
  displayTimezone: string;
  riskDayTimezone: string;
  executionAdapter: 'SIMULATOR';
  databaseUrl: string;
  redisUrl: string;
  analysis: {
    baseUrl: string;
    timeoutMs: number;
    /** Exact versions, as id@version. */
    enabledStrategies: string[];
  };
  apiHost: string;
  apiPort: number;
  webOrigin: string;
  sessionSecret: string;
  sessionTtlMinutes: number;
  secureCookies: boolean;
  llm: { provider: 'MOCK'; limits: { timeoutMs: number; maxToolCalls: number; maxTokens: number } };
  calendar: {
    pollMs: number;
    limits: {
      maxAgeMs: number;
      coverageMs: number;
      beforeMs: number;
      afterMs: number;
      settleMs: number;
      maxRangeRatio: number;
      maxSpreadRatio: number;
    };
  };
  /** Assumed costs of the paper broker. A real broker's will differ. */
  paper: {
    startingBalance: string;
    terms: { commissionPerLotPerSide: string; leverage: string; slippagePoints: number };
  };
  market: {
    /** Names the origin. Changing the seed changes the feed, so histories never mix. */
    feedId: string;
    simulatorSeed: number;
    brokerAliases: string[];
    quotePollMs: number;
    quoteRetentionHours: number;
    limits: { maxQuoteAgeMs: number; barGraceMs: number; maxClockSkewMs: number };
  };
}

/** Validates the environment and resolves the effective mode. Any doubt is an error. */
export function loadConfig(env: Record<string, string | undefined>): AppConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    // Paths and messages only: a rejected value could be a secret.
    throw new ConfigError(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`));
  }
  const e = parsed.data;
  const issues: string[] = [];

  if (e.TRADING_MODE === 'LIVE')
    issues.push('TRADING_MODE: LIVE is refused; this build has no live execution capability');
  if (e.ALLOW_LIVE_TRADING)
    issues.push('ALLOW_LIVE_TRADING: must be false; live trading is not implemented');
  if (e.LIVE_EXECUTION_COMPILED)
    issues.push(
      'LIVE_EXECUTION_COMPILED: must be false; an environment variable cannot add a build-time capability',
    );
  if (!e.START_PAUSED)
    issues.push('START_PAUSED: must be true; entries start only on an operator command');
  if (e.EXECUTION_ADAPTER === 'MT5')
    issues.push('EXECUTION_ADAPTER: MT5 is not implemented in this release; use SIMULATOR');
  if (e.MARKET_DATA_ADAPTER === 'MT5')
    issues.push('MARKET_DATA_ADAPTER: MT5 is not implemented in this release; use FIXTURE');

  // Otherwise every quote would be judged stale before the next one could arrive.
  if (e.MARKET_QUOTE_POLL_MS >= e.MARKET_MAX_QUOTE_AGE_MS)
    issues.push('MARKET_QUOTE_POLL_MS: must be shorter than MARKET_MAX_QUOTE_AGE_MS');

  // The worker waits for the analysis between two quotes, which must not make the quote stale.
  if (e.MARKET_QUOTE_POLL_MS + e.ANALYSIS_TIMEOUT_MS >= e.MARKET_MAX_QUOTE_AGE_MS)
    issues.push(
      'ANALYSIS_TIMEOUT_MS: together with MARKET_QUOTE_POLL_MS must be shorter than MARKET_MAX_QUOTE_AGE_MS',
    );

  if (e.CALENDAR_POLL_SECONDS * 2 > e.CALENDAR_MAX_AGE_SECONDS)
    issues.push(
      'CALENDAR_POLL_SECONDS: must be at most half of CALENDAR_MAX_AGE_SECONDS, so one missed poll does not block entries',
    );
  if (e.NEWS_BLACKOUT_BEFORE_MINUTES > e.CALENDAR_COVERAGE_HOURS * 60)
    issues.push('CALENDAR_COVERAGE_HOURS: must reach beyond NEWS_BLACKOUT_BEFORE_MINUTES');

  const deployed = e.APP_ENV === 'staging' || e.APP_ENV === 'production';
  if (deployed) {
    if (e.DATABASE_URL.includes('local_dev_only'))
      issues.push('DATABASE_URL: the local development password is not allowed outside local/ci');
    if (!e.WEB_ORIGIN.startsWith('https:'))
      issues.push('WEB_ORIGIN: must use https outside local/ci');
    if (e.NODE_ENV !== 'production') issues.push('NODE_ENV: must be production outside local/ci');
  }
  if (issues.length > 0 || e.TRADING_MODE === 'LIVE') throw new ConfigError(issues);

  return {
    nodeEnv: e.NODE_ENV,
    appEnv: e.APP_ENV,
    requestedMode: e.TRADING_MODE,
    // Only the simulator exists, so a DEMO target still resolves to PAPER.
    effectiveMode: e.TRADING_MODE === 'BACKTEST' ? 'BACKTEST' : 'PAPER',
    startPaused: true,
    liveExecutionCompiled: LIVE_EXECUTION_COMPILED,
    symbol: e.DEFAULT_SYMBOL,
    displayTimezone: e.DISPLAY_TIMEZONE,
    riskDayTimezone: e.RISK_DAY_TIMEZONE,
    executionAdapter: 'SIMULATOR',
    databaseUrl: e.DATABASE_URL,
    redisUrl: e.REDIS_URL,
    analysis: {
      baseUrl: e.ANALYSIS_BASE_URL,
      timeoutMs: e.ANALYSIS_TIMEOUT_MS,
      enabledStrategies: e.ENABLED_STRATEGIES,
    },
    apiHost: e.API_HOST,
    apiPort: e.API_PORT,
    webOrigin: new URL(e.WEB_ORIGIN).origin,
    sessionSecret: e.SESSION_SECRET,
    sessionTtlMinutes: e.SESSION_TTL_MINUTES,
    secureCookies: new URL(e.WEB_ORIGIN).protocol === 'https:',
    llm: {
      provider: e.LLM_PROVIDER,
      limits: {
        timeoutMs: e.LLM_TIMEOUT_MS,
        maxToolCalls: e.LLM_MAX_TOOL_CALLS,
        maxTokens: e.LLM_MAX_TOKENS,
      },
    },
    calendar: {
      pollMs: e.CALENDAR_POLL_SECONDS * 1000,
      limits: {
        maxAgeMs: e.CALENDAR_MAX_AGE_SECONDS * 1000,
        coverageMs: e.CALENDAR_COVERAGE_HOURS * 3_600_000,
        beforeMs: e.NEWS_BLACKOUT_BEFORE_MINUTES * 60_000,
        afterMs: e.NEWS_BLACKOUT_AFTER_MINUTES * 60_000,
        settleMs: e.NEWS_SETTLE_MINUTES * 60_000,
        maxRangeRatio: e.NEWS_MAX_RANGE_RATIO,
        maxSpreadRatio: e.NEWS_MAX_SPREAD_RATIO,
      },
    },
    paper: {
      startingBalance: e.SIMULATOR_STARTING_BALANCE,
      terms: {
        commissionPerLotPerSide: e.SIMULATOR_COMMISSION_PER_LOT_SIDE,
        leverage: e.SIMULATOR_LEVERAGE,
        slippagePoints: e.SIMULATOR_SLIPPAGE_POINTS,
      },
    },
    market: {
      feedId: `simulator-${e.SIMULATOR_SEED}`,
      simulatorSeed: e.SIMULATOR_SEED,
      brokerAliases: e.MARKET_BROKER_ALIASES,
      quotePollMs: e.MARKET_QUOTE_POLL_MS,
      quoteRetentionHours: e.MARKET_QUOTE_RETENTION_HOURS,
      limits: {
        maxQuoteAgeMs: e.MARKET_MAX_QUOTE_AGE_MS,
        barGraceMs: e.MARKET_BAR_GRACE_MS,
        maxClockSkewMs: e.MARKET_MAX_CLOCK_SKEW_MS,
      },
    },
  };
}
