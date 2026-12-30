import { DAY, HOUR } from '@xau/trading-domain';
import { expect, it } from 'vitest';
import {
  averageRange,
  dailyEquity,
  metrics,
  segmentsOf,
  type Simulation,
  type Trade,
} from '../src/index.js';

const trade = (netPnl: string, r: string): Trade =>
  ({
    netPnl,
    r,
    quantity: '0.10',
    entryPrice: '4000.00',
    exitPrice: '4010.00',
    costs: { commission: '0.70', spread: '2.00', slippage: '1.00' },
    ambiguous: false,
  }) as Trade;
const noon = Date.parse('2026-09-01T12:00:00.000Z');
const simulation = (over: Partial<Simulation> = {}): Simulation => ({
  trades: [],
  equity: [],
  exposedBars: 0,
  refused: {},
  halts: [],
  lotNights: '0',
  ...over,
});

it('matches figures worked out by hand', () => {
  const equity = ['10100', '9898', '10000', '10201'].map((value, n) => ({
    at: noon + n * HOUR,
    equity: value,
  }));
  const trades = [trade('60.00', '2.4'), trade('-25.00', '-1'), trade('-15.00', '-0.6')];
  expect(metrics(simulation({ trades, equity, exposedBars: 1 }), '10000', '100')).toMatchObject({
    netPnl: '20.00',
    returnPct: '2.01',
    maxDrawdown: '202.00',
    maxDrawdownPct: '2.00',
    underwaterPct: '50.00',
    exposurePct: '25.00',
    winRatePct: '33.33',
    averageWin: '60.00',
    averageLoss: '-20.00',
    expectancy: '6.67',
    averageR: '0.267',
    profitFactor: '1.50',
    costs: { commission: '2.10', spread: '6.00', slippage: '3.00', total: '11.10' },
    turnover: '240300.00',
  });
});
it('leaves undefined figures empty instead of zero or infinite', () => {
  expect(metrics(simulation(), '10000', '100')).toMatchObject({
    trades: 0,
    winRatePct: null,
    expectancy: null,
    averageR: null,
    profitFactor: null,
    averageRRange: null,
    sharpe: null,
    sortino: null,
  });
  const wins = simulation({ trades: [trade('10.00', '1')] });
  expect(metrics(wins, '10000', '100').profitFactor).toBeNull();
});
it('gives a repeatable range that contains the average, and none for few trades', () => {
  const r = Array.from({ length: 40 }, (_, n) => ((n * n) % 7 < 2 ? 2 : -1));
  const mean = r.reduce((a, b) => a + b, 0) / r.length;
  const [low, high] = averageRange(r)!;
  expect(averageRange(r)).toEqual([low, high]);
  expect(Number(low)).toBeLessThan(mean);
  expect(Number(high)).toBeGreaterThan(mean);
  expect(averageRange(r.slice(0, 9))).toBeNull();
});
it('takes the last equity of each day', () => {
  const equity = [noon, noon + HOUR, noon + DAY].map((at, n) => ({ at, equity: `${n}` }));
  expect(dailyEquity(equity, '9')).toEqual([
    { day: '2026-08-31', equity: '9' },
    { day: '2026-09-01', equity: '1' },
    { day: '2026-09-02', equity: '2' },
  ]);
});
it('splits a period in time order without overlap', () => {
  const [train, validation, test] = segmentsOf(0, 100 * DAY);
  expect(train).toMatchObject({ from: 0, to: 50 * DAY });
  expect(validation).toMatchObject({ from: 51 * DAY, to: 75 * DAY });
  expect(test).toMatchObject({ from: 76 * DAY, to: 100 * DAY });
  expect(() => segmentsOf(0, 27 * DAY)).toThrow('28 to 366');
  expect(() => segmentsOf(0, 367 * DAY)).toThrow('28 to 366');
});
