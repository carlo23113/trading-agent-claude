import { createPrisma, MarketStore, StrategyStore, type Feed } from '@xau/db';
import { testDatabaseUrl, testEnv } from '@xau/db/testing';
import { loadConfig } from '@xau/config';
import {
  barOpen,
  DAY,
  DURATION,
  HISTORY_DAYS,
  isBarExpected,
  iso,
  MINUTE,
  recentExpectedOpens,
  SimulatedMarketSource,
  TIMEFRAMES,
  WINDOW,
  type MarketDataSource,
} from '@xau/trading-domain';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Analyst, HttpAnalysisApi } from '../../src/analyst.js';
import { MarketIngestor } from '../../src/market-ingestor.js';
import { ANALYSIS_URL } from './analysis-service.js';

const prisma = createPrisma(testDatabaseUrl('xauusd_worker_test'));
const feed: Feed = { id: 'simulator-1', source: 'SIMULATED' };
const store = new MarketStore(prisma, feed);
const START = Date.parse('2026-12-02T14:05:01Z');
const analyst = new Analyst(new HttpAnalysisApi(ANALYSIS_URL, 5000), new StrategyStore(prisma), []);
// A healthy, empty calendar. The calendar itself is tested in strategies.test.ts.
const calendar = {
  required: ['quiet'],
  limits: loadConfig(testEnv('xauusd_worker_test')).calendar.limits,
  store: {
    versions: async () => [],
    sources: async () => [
      {
        provider: 'quiet',
        trackedSince: iso(now - DAY),
        lastSuccessAt: iso(now),
        coverageFrom: iso(now - 2 * DAY),
        coverageTo: iso(now + 2 * DAY),
      },
    ],
  },
};
let now: number;
// Shared so its deterministic history is generated once; faults are reset before each test.
const source = new SimulatedMarketSource({ now: () => now });

const ingestor = (over: Partial<ConstructorParameters<typeof MarketIngestor>[0]> = {}) =>
  new MarketIngestor({
    source,
    store,
    analyst,
    calendar,
    feed,
    brokerAliases: ['XAUUSD.sim'],
    limits: { maxQuoteAgeMs: 3000, barGraceMs: 30_000, maxClockSkewMs: 1000 },
    quoteRetentionHours: 1,
    now: () => now,
    // Just the calculation windows, which keeps these tests quick.
    historyStart: (tf, at) => recentExpectedOpens(tf, at, WINDOW[tf])[0]!,
    ...over,
  });
const counts = async () => ({
  bars: await prisma.bar.count(),
  quotes: await prisma.quote.count(),
  snapshots: await prisma.marketSnapshot.count(),
});
/** The real source with one method replaced. */
const altered = (change: Partial<MarketDataSource>): MarketDataSource => ({
  getInstrument: (s) => source.getInstrument(s),
  getQuote: (s) => source.getQuote(s),
  getBars: (...args) => source.getBars(...args),
  ...change,
});

beforeEach(async () => {
  now = START;
  source.faults = {};
  await prisma.$executeRawUnsafe(
    'TRUNCATE strategies, market_snapshots, quotes, bars, instrument_specs, market_feeds CASCADE',
  );
});
afterAll(() => prisma.$disconnect());

describe('normal operation', () => {
  it('backfills every window and records one snapshot', async () => {
    await ingestor().tick();
    for (const tf of TIMEFRAMES)
      expect(await prisma.bar.count({ where: { timeframe: tf } })).toBeGreaterThanOrEqual(
        WINDOW[tf],
      );
    const { snapshot } = (await store.latestSnapshot())!;
    expect(snapshot.missingFields).toEqual([]);
    expect(snapshot.asOf).toBe('2026-12-02T14:05:01.000Z');
    expect(await prisma.bar.count({ where: { availableAt: { gt: new Date(now) } } })).toBe(0);
  });
  it('keeps the full chart history without a gap, not just the feature windows', async () => {
    await ingestor({ historyStart: (_tf, at) => at - HISTORY_DAYS * DAY }).tick();
    const from = barOpen(now - 70 * DAY, 'M5');
    const stored = await store.barOpens('M5', from);
    for (let at = from; at + DURATION.M5 <= now; at += DURATION.M5)
      if (isBarExpected(at, 'M5') && !stored.has(at)) expect.fail(`missing ${iso(at)}`);
  });
  it('does not age the quote while history loads', async () => {
    const slow = altered({
      getBars: async (...args) => {
        now += 2000;
        return source.getBars(...args);
      },
    });
    await ingestor({ source: slow }).tick();
    expect((await store.latestSnapshot())!.snapshot.status).toBe('FRESH');
  });
  it('adds nothing when repeated, even by a second worker', async () => {
    await ingestor().tick();
    const before = await counts();
    await ingestor().tick();
    expect(await counts()).toEqual(before);
  });
  it('adds the new bar and snapshot after the next M5 close', async () => {
    const worker = ingestor();
    await worker.tick();
    const before = await counts();
    now += 5 * MINUTE;
    await worker.tick();
    expect(await counts()).toEqual({
      bars: before.bars + 1,
      quotes: before.quotes + 1,
      snapshots: 2,
    });
  });
  it('prunes old quotes but keeps those behind a snapshot', async () => {
    const worker = ingestor();
    await worker.tick(); // This quote backs the first snapshot.
    now += 1000;
    await worker.tick();
    expect((await counts()).quotes).toBe(2);
    now += 90 * MINUTE;
    await worker.tick();
    expect(await prisma.quote.count({ where: { snapshots: { none: {} } } })).toBe(0);
    expect((await counts()).quotes).toBe(2);
  });
});

describe('faults', () => {
  it('records a gap, then repairs it when the bar appears', async () => {
    const lost = Date.parse('2026-12-02T10:00:00Z');
    source.faults = { missingM5: (at) => at === lost };
    const worker = ingestor();
    await worker.tick();
    expect((await store.latestSnapshot())!.snapshot.missingFields).toContain('bars.M5');
    source.faults = {};
    now += 5 * MINUTE;
    await worker.tick();
    expect((await store.latestSnapshot())!.snapshot.missingFields).toEqual([]);
  });
  it('waits for a late bar, then records a STALE snapshot without it', async () => {
    const worker = ingestor();
    await worker.tick();
    now += 5 * MINUTE;
    source.faults = { missingM5: (at) => at === Date.parse('2026-12-02T14:05:00Z') };
    await worker.tick();
    expect((await counts()).snapshots).toBe(1);
    now += 30_000;
    await worker.tick();
    expect((await store.latestSnapshot())!.snapshot).toMatchObject({ status: 'STALE' });
  });
  it('marks a frozen feed STALE', async () => {
    source.faults = { frozenAt: START - 10 * MINUTE };
    now += 30_000;
    await ingestor().tick();
    expect((await store.latestSnapshot())!.snapshot.status).toBe('STALE');
  });
  it('keeps the original when the broker corrects a bar', async () => {
    const worker = ingestor();
    await worker.tick();
    const openAt = new Date('2026-12-02T14:00:00Z');
    source.faults = {
      alterM5: (bar) => (Date.parse(bar.openAt) === +openAt ? { ...bar, high: '9999.00' } : bar),
    };
    now += 5 * MINUTE;
    await worker.tick();
    const rows = await prisma.bar.findMany({
      where: { timeframe: 'M5', openAt },
      orderBy: { revision: 'asc' },
    });
    expect(rows.map((r) => r.revision)).toEqual([0, 1]);
    expect(rows[0]!.high.toFixed(2)).not.toBe('9999.00');
    const [current] = await store.loadBars('M5', +openAt, +openAt + 1, 2);
    expect(current).toMatchObject({ high: '9999.00', revision: 1 });
  });
  it('records an outage and clears it on recovery', async () => {
    const worker = ingestor();
    source.faults = { down: true };
    await expect(worker.tick()).rejects.toThrow('down');
    expect(await store.isFailing()).toBe(true);
    source.faults = {};
    now += 1000;
    await worker.tick();
    expect(await store.isFailing()).toBe(false);
  });
});

describe('refused data is never stored', () => {
  it.each<[string, () => Partial<ConstructorParameters<typeof MarketIngestor>[0]>, string]>([
    ['unknown alias', () => ({ brokerAliases: ['GOLD'] }), 'ALIAS_NOT_ALLOWED'],
    [
      'inverted quote',
      () => ({
        source: altered({
          getQuote: async (s) => ({ ...(await source.getQuote(s)), ask: '1.00' }),
        }),
      }),
      'inverted',
    ],
    [
      'real-account data',
      () => ({
        source: altered({
          getQuote: async (s) => ({ ...(await source.getQuote(s)), source: 'LIVE_BROKER' }),
        }),
      }),
      'Expected SIMULATED data but received LIVE_BROKER',
    ],
    [
      'forming bar',
      () => ({
        source: altered({
          getBars: async (...args) =>
            (await source.getBars(...args)).map((b) => ({ ...b, closed: false })),
        }),
      }),
      'unusable',
    ],
  ])('%s', async (label, over, message) => {
    await expect(ingestor(over()).tick()).rejects.toThrow(message);
    const stored = await counts();
    expect(stored).toMatchObject({ quotes: 0, snapshots: 0 });
    // Bars are validated separately, so good bars survive a bad quote but never a bad source.
    if (label === 'unknown alias' || label === 'forming bar') expect(stored.bars).toBe(0);
    expect(await store.isFailing()).toBe(true);
  });
});

it('refuses to change or delete stored market data', async () => {
  await ingestor().tick();
  for (const sql of [
    `UPDATE bars SET close = open`,
    `DELETE FROM bars`,
    `UPDATE quotes SET bid = 1`,
    `UPDATE market_snapshots SET status = 'FRESH'`,
    `DELETE FROM market_snapshots`,
  ])
    await expect(prisma.$executeRawUnsafe(sql), sql).rejects.toThrow('append-only');
});
