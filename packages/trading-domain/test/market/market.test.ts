import { parseContract, type Bar, type MacroSnapshot } from '@xau/contracts';
import * as fc from 'fast-check';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  aggregateBars,
  assessMarket,
  buildSnapshot,
  DAY,
  DURATION,
  expectedM5Count,
  findMissing,
  HISTORY_DAYS,
  HOUR,
  instrumentRefusals,
  isMarketOpen,
  iso,
  recentExpectedOpens,
  sameTerms,
  SimulatedMarketSource,
  TIMEFRAMES,
  WINDOW,
  type Timeframe,
} from '../../src/index.js';

const at = (text: string) => Date.parse(text);
const NOW = at('2026-12-02T14:05:01Z'); // Wednesday, market open
const source = (now = NOW, seed = 1) => new SimulatedMarketSource({ now: () => now, seed });
const limits = { maxQuoteAgeMs: 3000, barGraceMs: 30_000, maxClockSkewMs: 1000 };
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const none = () => Object.fromEntries(TIMEFRAMES.map((tf) => [tf, []])) as never;

describe('market hours', () => {
  it.each([
    ['winter Friday before close', '2026-12-04T21:59:59Z', true],
    ['winter Friday close (17:00 EST)', '2026-12-04T22:00:00Z', false],
    ['winter Sunday before open', '2026-12-06T22:59:59Z', false],
    ['winter Sunday open (18:00 EST)', '2026-12-06T23:00:00Z', true],
    ['winter daily break', '2026-12-02T22:30:00Z', false],
    ['summer daily break is an hour earlier in UTC', '2026-07-01T21:30:00Z', false],
    ['summer after the break', '2026-07-01T22:30:00Z', true],
    ['Saturday', '2026-12-05T12:00:00Z', false],
    // US clocks change on 8 March 2026, three weeks before Europe.
    ['Sunday open on the DST change', '2026-03-08T22:00:00Z', true],
    ['the hour before it', '2026-03-08T21:59:59Z', false],
  ])('%s', (_label, instant, open) => expect(isMarketOpen(at(instant))).toBe(open));

  it('does not expect bars across the weekend', () => {
    const opens = recentExpectedOpens('M5', at('2026-12-06T23:10:00Z'), 3).map(iso);
    expect(opens).toEqual([
      '2026-12-04T21:55:00.000Z',
      '2026-12-06T23:00:00.000Z',
      '2026-12-06T23:05:00.000Z',
    ]);
  });
  it('never expects a bar that is still forming', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...TIMEFRAMES),
        fc.integer({ min: at('2026-01-01T00:00:00Z'), max: at('2027-01-01T00:00:00Z') }),
        (tf, now) => recentExpectedOpens(tf, now, 3).every((o) => o + DURATION[tf] <= now),
      ),
    );
  });
});

describe('simulated source', () => {
  it('is reproducible per seed and differs between seeds', async () => {
    const range = ['XAUUSD', 'H1', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z'] as const;
    const first = await source().getBars(...range);
    // The clock has moved on, but history must not change.
    expect(await source(NOW + DAY).getBars(...range)).toEqual(first);
    expect(await source(NOW, 2).getBars(...range)).not.toEqual(first);
  });
  it('emits contract-valid closed bars that agree with the quotes inside them', async () => {
    const bars = await source().getBars('XAUUSD', 'M5', '2026-12-02T13:00:00Z', iso(NOW));
    expect(bars.at(-1)!.closeAt).toBe('2026-12-02T14:05:00.000Z');
    for (const bar of bars) parseContract('Bar', bar);
    const last = bars.at(-1)!;
    const quote = await source(at(last.closeAt) - 1).getQuote('XAUUSD');
    expect(parseContract('Quote', quote).bid).toBe(last.close);
  });
  it.each(TIMEFRAMES)('never returns a forming %s bar', async (tf) => {
    const bars = await source().getBars('XAUUSD', tf, iso(NOW - 5 * DAY), iso(NOW + DAY));
    expect(bars.length).toBeGreaterThan(0);
    expect(bars.every((b) => at(b.closeAt) <= NOW)).toBe(true);
  });
  it('repeats the last traded quote while the market is closed', async () => {
    const quote = await source(at('2026-12-05T12:00:00Z')).getQuote('XAUUSD');
    expect(quote.brokerAt).toBe('2026-12-04T21:59:59.000Z');
  });
});

describe('aggregation', () => {
  const m5 = (now = NOW) =>
    source(now).getBars('XAUUSD', 'M5', '2026-12-02T12:00:00Z', '2026-12-02T14:00:00Z');
  it('takes open, extremes, close and volume from its parts', async () => {
    const parts = (await m5()).slice(0, 12);
    const [hour] = aggregateBars(parts, 'H1');
    expect(hour).toMatchObject({
      openAt: '2026-12-02T12:00:00.000Z',
      closeAt: '2026-12-02T13:00:00.000Z',
      open: parts[0]!.open,
      close: parts[11]!.close,
      high: Math.max(...parts.map((b) => Number(b.high))).toFixed(2),
      low: Math.min(...parts.map((b) => Number(b.low))).toFixed(2),
      tickVolume: 3600,
    });
  });
  it('omits a bar with a missing part instead of approximating it', async () => {
    const parts = await m5();
    parts.splice(3, 1);
    expect(aggregateBars(parts, 'H1').map((b) => b.openAt)).toEqual(['2026-12-02T13:00:00.000Z']);
  });
  it('accepts an H4 bar shortened by the daily break', () => {
    expect(expectedM5Count(at('2026-12-02T20:00:00Z'), 'H4')).toBe(36);
    expect(expectedM5Count(at('2026-12-02T12:00:00Z'), 'H4')).toBe(48);
  });
});

describe('health', () => {
  const quoteAt = async (now: number) => source(now).getQuote('XAUUSD');
  const assess = async (over: object = {}) =>
    assessMarket({
      now: NOW,
      quote: await quoteAt(NOW),
      feedFailing: false,
      missing: none(),
      limits,
      ...over,
    });
  const newestM5 = NOW - 1000 - 5 * 60_000;

  it('is FRESH only with a recent quote and no gaps', async () => {
    expect(await assess()).toMatchObject({ status: 'FRESH', reasons: [], marketOpen: true });
  });
  it.each<[string, object, string, string]>([
    ['no quote', { quote: null }, 'UNAVAILABLE', 'NO_QUOTE'],
    ['failing feed', { feedFailing: true }, 'STALE', 'FEED_FAILING'],
    ['old gap', { missing: { ...(none() as object), H1: [NOW - DAY] } }, 'INCOMPLETE', 'BAR_GAPS'],
  ])('%s', async (_label, over, status, reason) => {
    expect(await assess(over)).toMatchObject({ status, reasons: [reason] });
  });
  it('applies the quote age limit exactly', async () => {
    const quote = { ...(await quoteAt(NOW)), brokerAt: iso(NOW - 3000) };
    expect((await assess({ quote })).status).toBe('FRESH');
    expect((await assess({ quote: { ...quote, brokerAt: iso(NOW - 3001) } })).reasons).toEqual([
      'QUOTE_STALE',
    ]);
  });
  it('refuses a quote from the future', async () => {
    const quote = { ...(await quoteAt(NOW)), brokerAt: iso(NOW + 1001) };
    expect(await assess({ quote })).toMatchObject({
      status: 'STALE',
      reasons: ['QUOTE_FROM_FUTURE'],
    });
  });
  it('allows a short grace for the newest bar, then calls it late', async () => {
    const missing = { ...(none() as object), M5: [newestM5] };
    expect((await assess({ missing })).status).toBe('FRESH');
    const now = NOW + 30_000;
    const late = await assess({ missing, now, quote: await quoteAt(now) });
    expect(late).toMatchObject({ status: 'STALE', reasons: ['BAR_LATE'] });
  });
  it('does not call a weekend quote stale, but is not FRESH either', async () => {
    const now = at('2026-12-05T12:00:00Z');
    expect(await assess({ now, quote: await quoteAt(now) })).toMatchObject({
      status: 'CLOSED',
      reasons: ['MARKET_CLOSED'],
    });
  });
});

it.each([
  [{ brokerSymbol: 'GOLDmicro' }, 'ALIAS_NOT_ALLOWED'],
  [{ profitCurrency: 'EUR' }, 'PROFIT_CURRENCY_NOT_USD'],
  [{ digits: 3 }, 'POINT_DIGITS_MISMATCH'],
  [{ tickSize: '0.015' }, 'TICK_NOT_ON_POINT'],
])('refuses an instrument with %o', async (over, reason) => {
  const spec = await source().getInstrument('XAUUSD');
  expect(instrumentRefusals(spec, ['XAUUSD.sim'])).toEqual([]);
  expect(instrumentRefusals({ ...spec, ...over }, ['XAUUSD.sim'])).toEqual([reason]);
  expect(sameTerms(spec, { ...spec, version: 2, capturedAt: iso(0) })).toBe(true);
  expect(sameTerms(spec, { ...spec, ...over })).toBe(false);
});

describe('snapshot', () => {
  // Generating the full history is the slow part, so tests share it unless they need their own.
  const shared = source();
  const macro = {
    id: 'm-1',
    contentHash: '0'.repeat(64),
    sources: [{ provider: 'a', healthy: true }],
  } as unknown as MacroSnapshot;
  const analysis = { featureVersion: '1.0.0', features: [], regime: 'TREND' as const };
  const build = async (
    feed = shared,
    id = 's-1',
    answer: typeof analysis | null = analysis,
    calendar = macro,
  ) => {
    const bars = {} as Record<Timeframe, Bar[]>;
    for (const tf of TIMEFRAMES) {
      const from = iso(recentExpectedOpens(tf, NOW, WINDOW[tf])[0]!);
      bars[tf] = await feed.getBars('XAUUSD', tf, from, iso(NOW));
    }
    const missing = findMissing((tf) => new Set(bars[tf].map((b) => at(b.openAt))), NOW);
    const quote = await feed.getQuote('XAUUSD');
    const health = assessMarket({ now: NOW, quote, feedFailing: false, missing, limits });
    return buildSnapshot({
      id,
      asOf: NOW,
      quote,
      instrumentVersion: 1,
      bars,
      health,
      analysis: answer,
      macro: calendar,
      sha256,
    });
  };

  it(
    'fills every window and hashes the same from an independent source',
    { timeout: 30_000 },
    async () => {
      const snapshot = await build();
      expect(snapshot.bars.map((b) => [b.timeframe, b.count])).toEqual(Object.entries(WINDOW));
      expect(at(snapshot.bars.find((b) => b.timeframe === 'H4')!.fromOpenAt)).toBeGreaterThan(
        NOW - HISTORY_DAYS * DAY,
      );
      expect((await build(source(), 's-2')).contentHash).toBe(snapshot.contentHash);
    },
  );
  it('is FRESH only with features and a healthy calendar', async () => {
    expect(await build()).toMatchObject({
      status: 'FRESH',
      missingFields: [],
      regime: 'TREND',
      macroSnapshotId: 'm-1',
    });
    expect(await build(shared, 's-2', null)).toMatchObject({
      status: 'INCOMPLETE',
      missingFields: ['features'],
      featureVersion: 'none',
      regime: 'UNKNOWN',
    });
    const down = { ...macro, sources: [{ provider: 'a', healthy: false }] } as MacroSnapshot;
    expect(await build(shared, 's-3', analysis, down)).toMatchObject({
      status: 'INCOMPLETE',
      missingFields: ['macro'],
    });
  });
  it('names the windows a gap affects and changes the hash', async () => {
    const clean = await build();
    shared.faults = { missingM5: (open) => open === NOW - 1000 - 2 * HOUR };
    const gapped = await build();
    shared.faults = {};
    // The H4 and D1 bars containing the gap are still forming, so they are not missing.
    expect(gapped.missingFields).toEqual(['bars.M5', 'bars.M15', 'bars.H1']);
    expect(gapped.contentHash).not.toBe(clean.contentHash);
  });
});
