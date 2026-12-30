import { DURATION, HOUR } from '@xau/trading-domain';
import { describe, expect, it } from 'vitest';
import { metrics, simulate, STRESSES, type Opportunity } from '../src/index.js';
import { buyAfter, config, handmade, START } from './helpers.js';

type Row = [number, number, number, number];
const flat: Row = [4000, 4001, 3999, 4000];
const run = (
  rows: Row[],
  opportunities: Opportunity[] = [buyAfter(1)],
  stress = STRESSES[0]!,
  start = START,
) =>
  simulate({
    dataset: handmade(rows, start),
    scan: { opportunities },
    config,
    chooser: 'RULE',
    stress,
    from: start,
    to: start + rows.length * DURATION.M5,
  });

describe('fills', () => {
  it('buys at the ask plus slippage, and never before the decision', () => {
    const [trade] = run([flat, flat, [4000, 4016, 4000, 4015]]).trades;
    expect(trade).toMatchObject({
      entryAt: '2026-09-01T00:05:03.000Z',
      entryPrice: '4000.25',
      exitPrice: '4015.00',
      exitReason: 'TAKE_PROFIT',
      quantity: '0.04',
      // 14.75 x 100 oz x 0.04 lots, less 0.14 commission twice.
      netPnl: '58.72',
      costs: { commission: '0.28', spread: '0.80', slippage: '0.20' },
    });
    expect(Number(trade!.initialRisk)).toBeLessThanOrEqual(25);
  });
  it('assumes the stop when a bar reaches both levels, and says so', () => {
    const { trades } = run([flat, flat, [4000, 4020, 3990, 4018]]);
    expect(trades).toMatchObject([
      { exitReason: 'STOP_LOSS', exitPrice: '3994.95', ambiguous: true },
    ]);
  });
  it('does not believe a target reached in the bar the entry was made in', () => {
    // The bar after the decision began before the fill, so its high may be older.
    const { trades } = run([flat, [4000, 4020, 3999, 4000], flat]);
    expect(trades).toMatchObject([{ exitReason: 'END_OF_PERIOD' }]);
    const stopped = run([flat, [4000, 4001, 3990, 3994], flat]);
    expect(stopped.trades).toMatchObject([{ exitReason: 'STOP_LOSS' }]);
  });
  it('loses more than planned when the price jumps over the stop', () => {
    const [trade] = run([flat, flat, [3980, 3985, 3975, 3982]]).trades;
    expect(trade).toMatchObject({ exitReason: 'STOP_LOSS', exitPrice: '3979.95' });
    expect(Number(trade!.r)).toBeLessThan(-2);
  });
  it('makes nothing up when no quote was recorded', () => {
    const dataset = { ...handmade([flat, flat]), quote: () => null };
    const input = { dataset, scan: { opportunities: [buyAfter(1)] }, config, stress: STRESSES[0]! };
    const to = START + 2 * DURATION.M5;
    const result = simulate({ ...input, chooser: 'RULE', from: START, to });
    expect(result).toMatchObject({ trades: [], refused: { NO_QUOTE: 1 } });
  });
  it.each(STRESSES.slice(1).filter((s) => s.key !== 'LATENCY'))(
    'never does better under stress: $key',
    (stress) => {
      const rows: Row[] = [flat, flat, [4000, 4016, 4000, 4015]];
      const net = (s = STRESSES[0]!) => Number(run(rows, [buyAfter(1)], s).trades[0]!.netPnl);
      expect(net(stress)).toBeLessThan(net());
    },
  );
});

describe('rules', () => {
  it('holds one position at a time', () => {
    const result = run([flat, flat, flat, flat], [buyAfter(1), buyAfter(2)]);
    expect(result.trades).toHaveLength(1);
    expect(result.refused).toEqual({ POSITION_OPEN: 1 });
  });
  it('waits when the chooser waits', () => {
    const waiting = { ...buyAfter(1), rule: { wait: 'CONFLICT' } };
    expect(run([flat, flat], [waiting])).toMatchObject({
      trades: [],
      refused: { 'WAIT:CONFLICT': 1 },
    });
  });
  it('refuses a new entry while news blocks', () => {
    const offer = buyAfter(1);
    const macro = { ...offer.macro, riskFlag: 'BLOCKED', reasons: ['NEWS_BLACKOUT'] } as never;
    const result = run([flat, flat], [{ ...offer, macro }]);
    expect(result).toMatchObject({ trades: [], refused: { 'NEWS:NEWS_BLACKOUT': 1 } });
  });
  it('halts at the drawdown limit and restarts only on a later day', () => {
    // One jump costs far more than planned: 3.2% of the account.
    const crash: Row = [3920, 3921, 3919, 3920];
    const rows: Row[] = [flat, flat, crash, ...Array.from({ length: 300 }, () => flat)];
    // Manila midnight is 16:00 UTC, 192 bars after the start.
    const result = run(rows, [buyAfter(1), buyAfter(150), buyAfter(200)]);
    expect(result.halts).toEqual(['2026-09-01T00:15:00.000Z']);
    expect(result.refused).toMatchObject({ ENTRIES_NOT_ACTIVE: 1, DRAWDOWN_LIMIT: 1 });
    expect(result.trades).toHaveLength(2);
    expect(result.trades[1]!.entryAt).toBe('2026-09-01T16:40:03.000Z');
  });
  it('counts nights only for positions held over the daily close', () => {
    // 21:00 UTC is 17:00 in New York; trading resumes an hour later.
    const close = Date.parse('2026-09-01T21:00:00.000Z');
    const start = close - 3 * DURATION.M5;
    const dataset = handmade([flat, flat, flat, ...Array.from({ length: 14 }, () => flat)], start);
    dataset.bars.M5 = dataset.bars.M5.filter((b) => {
      const at = Date.parse(b.openAt);
      return at < close || at >= close + HOUR;
    });
    const input = { dataset, config, chooser: 'RULE' as const, stress: STRESSES[0]!, from: start };
    const nights = (opportunities: Opportunity[]) =>
      simulate({ ...input, scan: { opportunities }, to: close + 2 * HOUR }).lotNights;
    expect(nights([buyAfter(1, {}, start)])).toBe('0.04');
    expect(nights([buyAfter(16, {}, start)])).toBe('0');
  });
});

it('accounts for every cent', () => {
  const win: Row = [4000, 4016, 4000, 4000];
  const rows: Row[] = Array.from({ length: 60 }, (_, n) =>
    n % 8 === 7 ? win : n % 8 === 3 ? [4000, 4001, 3990, 4000] : flat,
  );
  const result = run(
    rows,
    Array.from({ length: 58 }, (_, n) => buyAfter(n + 1)),
  );
  expect(result.trades.length).toBeGreaterThan(1);
  const m = metrics(result, config.startingBalance, '100');
  expect(Number(result.equity.at(-1)!.equity)).toBeCloseTo(10_000 + Number(m.netPnl), 6);
  expect(m.trades).toBe(m.wins + m.losses + m.breakeven);
});
