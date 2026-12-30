import { loadConfig } from '@xau/config';
import type { AnalysisRequest, MacroSnapshot } from '@xau/contracts';
import {
  BACKTEST_SILENCE_MS,
  BacktestStore,
  CalendarStore,
  createPrisma,
  MarketStore,
  StrategyStore,
  type FinishedBacktest,
  type Prisma,
} from '@xau/db';
import { testDatabaseUrl, testEnv } from '@xau/db/testing';
import { backtestConfig, buildDataset, contentHash, look, type ReplayApi } from '@xau/replay';
import {
  DAY,
  EXAMPLE_RISK_POLICY,
  iso,
  MINUTE,
  recentExpectedOpens,
  SimulatedCalendar,
  simulatedCalendarIds,
  SimulatedMarketSource,
  TIMEFRAMES,
  WINDOW,
  type Timeframe,
} from '@xau/trading-domain';
import { spawn } from 'node:child_process';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Analyst, HttpAnalysisApi } from '../../src/analyst.js';
import { BacktestRunner, work } from '../../src/backtest-runner.js';
import { CalendarIngestor } from '../../src/calendar-ingestor.js';
import { MarketIngestor } from '../../src/market-ingestor.js';
import { ANALYSIS_URL } from './analysis-service.js';

const DB = 'xauusd_worker_test';
const prisma = createPrisma(testDatabaseUrl(DB));
const app = loadConfig({ ...testEnv(DB), SIMULATOR_SEED: '1' });
const store = new BacktestStore(prisma);
const real = new HttpAnalysisApi(ANALYSIS_URL, 5000);
const PERIOD = { from: '2026-09-01', to: '2026-09-29' };
const config = backtestConfig(app, EXAMPLE_RISK_POLICY, PERIOD);
const now = Date.now();

const queue = async () => {
  const owner = await prisma.user.create({
    data: { email: `${Math.random()}@example.test`, passwordHash: 'x' },
  });
  return prisma.backtestRun.create({
    data: {
      ownerId: owner.id,
      config: config as unknown as Prisma.InputJsonObject,
      configHash: contentHash(config),
    },
  });
};
const read = (id: string) => prisma.backtestRun.findUniqueOrThrow({ where: { id } });
const result: FinishedBacktest = {
  dataset: {
    uri: 'simulated://test',
    checksum: 'a'.repeat(64),
    source: 'SIMULATED',
    from: config.from,
    to: config.to,
  },
  report: { b: 1, a: 2 },
  reportHash: 'b'.repeat(64),
  trades: [
    {
      segment: 'TEST',
      chooser: 'RULE',
      ordinal: 1,
      side: 'BUY',
      quantity: '0.04',
      entryAt: '2026-09-25T08:00:03.000Z',
      entryPrice: '4000.25',
      exitAt: '2026-09-25T09:00:00.000Z',
      exitPrice: '3994.95',
      initialRisk: '21.60',
      netPnl: '-21.48',
      exitReason: 'STOP_LOSS',
    },
  ],
};

beforeEach(async () => {
  await prisma.$executeRawUnsafe(
    'TRUNCATE backtest_trades, backtest_runs, datasets, audit_events, users, macro_snapshots, calendar_sources, economic_events, economic_event_versions, strategies, market_snapshots, quotes, bars, instrument_specs, market_feeds CASCADE',
  );
});
afterAll(() => prisma.$disconnect());

describe('parity with live trading', () => {
  /** Everything except identifiers and the moment things were first noticed. */
  const essence = (request: Partial<AnalysisRequest>, macro: MacroSnapshot) => ({
    ...request,
    strategies: null,
    snapshotId: null,
    quote: { ...request.quote, id: null },
    instrument: { ...request.instrument, capturedAt: null },
    macro: {
      ...macro,
      id: null,
      contentHash: null,
      events: macro.events.map((e) => ({ ...e, observedAt: null })),
    },
  });

  it.each([
    ['a trade setup', '2026-11-09T15:00:00.000Z'],
    ['a high-impact release', '2026-11-11T13:00:00.000Z'],
  ])(
    'sees exactly what the live worker sees around %s',
    async (_, start) => {
      let clock = Date.parse(start) + 1000;
      const source = new SimulatedMarketSource({ now: () => clock, seed: 1 });
      const calendars = new CalendarStore(prisma);
      const providers = simulatedCalendarIds(1).map(
        (id) => new SimulatedCalendar(id, () => clock, 1),
      );
      const news = new CalendarIngestor({ providers, store: calendars, now: () => clock });
      const feed = { id: 'simulator-1', source: 'SIMULATED' } as const;
      const seen = new Map<string, AnalysisRequest>();
      const live = new MarketIngestor({
        source,
        store: new MarketStore(prisma, feed),
        analyst: new Analyst(
          {
            strategies: () => real.strategies(),
            analyze: (r) => (seen.set(r.asOf, r), real.analyze(r)),
          },
          new StrategyStore(prisma),
          config.strategies,
        ),
        calendar: {
          store: calendars,
          required: providers.map((p) => p.id),
          limits: config.calendarLimits,
        },
        feed,
        brokerAliases: ['XAUUSD.sim'],
        limits: config.marketLimits,
        quoteRetentionHours: 1,
        now: () => clock,
        historyStart: (tf, at) => recentExpectedOpens(tf, at, WINDOW[tf])[0]!,
      });
      const closes: number[] = [];
      for (let n = 0; n < 14; n++, clock += 5 * MINUTE) {
        // The calendar is polled every minute, on the minute.
        clock -= 1000;
        closes.push(clock);
        await news.tick();
        clock += 1000;
        await live.tick();
      }
      expect(seen.size).toBe(14);

      const day = Math.floor(Date.parse(start) / DAY) * DAY;
      const dataset = await buildDataset({ seed: 1, from: day, to: day + DAY });
      const present = Object.fromEntries(
        TIMEFRAMES.map((tf) => [tf, new Set(dataset.bars[tf].map((b) => Date.parse(b.openAt)))]),
      ) as Record<Timeframe, Set<number>>;
      const blocked = new Set<string>();
      for (const closeAt of closes) {
        const replayed = look(dataset, config, present, closeAt)!;
        const request = seen.get(iso(closeAt + 1000))!;
        const row = await prisma.macroSnapshot.findFirstOrThrow({
          where: { asOf: new Date(closeAt + 1000) },
        });
        expect(essence(replayed.request, replayed.macro)).toEqual(
          essence(request, row.document as unknown as MacroSnapshot),
        );
        blocked.add(String(replayed.request.entryBlocks));
      }
      // The release must have made a difference, or this would prove little.
      if (start.includes('11-11')) expect(blocked).toContain('NEWS_BLACKOUT');
    },
    60_000,
  );
});

describe('store', () => {
  it('gives a waiting run to one worker only', async () => {
    const run = await queue();
    const claims = await Promise.all([1, 2, 3].map(() => store.claim(now, 'abc')));
    expect(claims.filter((id) => id !== null)).toEqual([run.id]);
    expect(await store.config(run.id)).toEqual(config);
  });
  it('allows one unfinished run per owner', async () => {
    const { ownerId } = await queue();
    const again = { ownerId, config: {}, configHash: 'x' };
    await expect(prisma.backtestRun.create({ data: again })).rejects.toThrow();
  });
  it('stores a result once, keeps it for good, and touches no account', async () => {
    const run = await queue();
    await store.claim(now, 'abc');
    await store.succeed(run.id, result, now);
    expect(await read(run.id)).toMatchObject({ state: 'SUCCEEDED', reportHash: 'b'.repeat(64) });
    expect(await prisma.backtestTrade.count()).toBe(1);
    await store.fail(run.id, 'late', now);
    expect((await read(run.id)).state).toBe('SUCCEEDED');
    await expect(store.succeed(run.id, result, now)).rejects.toThrow();
    const change = prisma.backtestRun.update({ where: { id: run.id }, data: { report: {} } });
    await expect(change).rejects.toThrow('cannot be changed');
    await expect(prisma.backtestRun.delete({ where: { id: run.id } })).rejects.toThrow();
    await expect(prisma.backtestTrade.deleteMany()).rejects.toThrow();
    expect(await prisma.orderIntent.count()).toBe(0);
    expect(await prisma.position.count()).toBe(0);
  });
  it('stores nothing when any part is invalid', async () => {
    const run = await queue();
    await store.claim(now, 'abc');
    const trades = [{ ...result.trades[0]!, exitAt: '2026-09-25T07:00:00.000Z' }];
    await expect(store.succeed(run.id, { ...result, trades }, now)).rejects.toThrow();
    expect(await prisma.dataset.count()).toBe(0);
    expect((await read(run.id)).state).toBe('RUNNING');
  });
  it('fails a run whose process went silent', async () => {
    const run = await queue();
    await store.claim(now, 'abc');
    await store.failSilent(now + BACKTEST_SILENCE_MS);
    expect((await read(run.id)).state).toBe('RUNNING');
    await store.failSilent(now + BACKTEST_SILENCE_MS + 1);
    expect(await read(run.id)).toMatchObject({ state: 'FAILED', error: 'INTERRUPTED' });
    expect(await store.progress(run.id, 50, now)).toBe(false);
  });
});

describe('runner', () => {
  const quiet: ReplayApi = {
    strategies: () => real.strategies(),
    decide: (request) => real.decide(request),
    analyze: async (r) => ({
      schemaVersion: '1.0',
      snapshotId: r.snapshotId,
      asOf: r.asOf,
      featureVersion: '1.0.0',
      features: [],
      regime: 'RANGE',
      evaluations: r.strategies.map((s) => ({
        strategyId: s.strategyId,
        strategyVersion: s.version,
        outcome: 'NO_SETUP',
        reasons: ['NO_TREND'],
        candidates: [],
        evidence: [],
      })),
    }),
  };
  it('records a finished run, whose stored report still has its hash', async () => {
    const run = await queue();
    await store.claim(now, 'abc');
    await work(store, quiet, run.id);
    const row = await read(run.id);
    expect(row).toMatchObject({ state: 'SUCCEEDED', error: null, progressPct: 100 });
    expect(contentHash(row.report)).toBe(row.reportHash);
  }, 60_000);
  it('records why a run failed', async () => {
    const run = await queue();
    await store.claim(now, 'abc');
    const down = { ...quiet, strategies: () => Promise.reject(new Error('analysis is down')) };
    await work(store, down, run.id);
    expect(await read(run.id)).toMatchObject({ state: 'FAILED', error: 'analysis is down' });
  });
  it('fails a run whose process dies, and does not start it again', async () => {
    const run = await queue();
    const started: string[] = [];
    const runner = new BacktestRunner({
      store,
      codeVersion: 'abc',
      now: Date.now,
      start: (id) => (started.push(id), spawn(process.execPath, ['-e', 'process.exit(3)'])),
    });
    await runner.tick();
    await runner.tick();
    expect(started).toEqual([run.id]);
    expect(await read(run.id)).toMatchObject({ state: 'FAILED', error: 'INTERRUPTED' });
  });
});
