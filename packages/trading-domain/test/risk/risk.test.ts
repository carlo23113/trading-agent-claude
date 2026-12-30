import {
  parseContract,
  type Candidate,
  type Instrument,
  type Quote,
  type RiskPolicy,
} from '@xau/contracts';
import { loadFixture } from '@xau/test-fixtures';
import { Decimal } from 'decimal.js';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  canMove,
  EXAMPLE_RISK_POLICY,
  floorVolume,
  INTENT_TRANSITIONS,
  lossLimits,
  lossRoom,
  markEquity,
  openPaperAccount,
  PaperBroker,
  preflight,
  riskBudget,
  tradingDay,
  type IntentState,
  type Ledger,
  type PreflightInput,
} from '../../src/index.js';

const NOW = Date.parse('2026-12-01T14:05:10Z');
const policy = parseContract('RiskPolicy', EXAMPLE_RISK_POLICY);
const instrument = loadFixture('instrument') as Instrument;
const candidate = loadFixture('candidate') as Candidate;
const quote = {
  ...(loadFixture('quote') as Quote),
  bid: '3999.80',
  ask: '4000.00',
  brokerAt: '2026-12-01T14:05:09Z',
};
const ledger: Ledger = {
  tradingDay: '2026-12-01',
  baselineEquity: '10000',
  peakEquity: '10000',
  equity: '10000',
  entriesToday: 0,
  consecutiveLosses: 0,
  lastCloseAt: null,
};
const terms = { commissionPerLotPerSide: '3.50', leverage: '20' };
const exposure = { openRisk: 0, reservedRisk: 0, openPositions: 0, pendingOrders: 0 };
const input = (over: Partial<PreflightInput> = {}): PreflightInput => ({
  now: NOW,
  runState: 'RUNNING',
  policy,
  ledger,
  exposure,
  account: { currency: 'USD', marginFree: '10000' },
  market: { fresh: true, newsBlocks: [] },
  quote,
  maxQuoteAgeMs: 3000,
  instrument,
  terms,
  candidate,
  decidedAt: NOW - 1000,
  ...over,
});
const mirror = (p: string) => new Decimal(8000).minus(p).toFixed(2);
const sell = {
  quote: { ...quote, bid: mirror(quote.ask), ask: mirror(quote.bid) },
  candidate: {
    ...candidate,
    side: 'SELL' as const,
    entryMin: mirror(candidate.entryMax),
    entryMax: mirror(candidate.entryMin),
    stopLoss: mirror(candidate.stopLoss),
    takeProfit: mirror(candidate.takeProfit),
  },
};

describe('entry check', () => {
  it('sizes a trade from its worst fill, after costs, rounding down', () => {
    // Budget 25. Worst entry 4000.10 to 3989.90 is 10.20 or 1020 per lot, plus 7 commission.
    expect(preflight(input())).toEqual({
      verdict: 'APPROVED',
      reasons: [],
      budget: '25.00',
      estimate: {
        quantity: '0.02',
        entryMin: '3999.80',
        entryMax: '4000.10',
        loss: '20.54',
        reward: '59.66',
        margin: '400.01',
      },
    });
  });
  it('treats a sell as the exact mirror', () => {
    const buy = preflight(input()).estimate!;
    const sold = preflight(input(sell)).estimate!;
    expect(sold).toMatchObject({ quantity: buy.quantity, loss: buy.loss, reward: buy.reward });
    expect(sold.entryMin).toBe(mirror(buy.entryMax));
  });

  const l = (over: Partial<Ledger>) => ({ ledger: { ...ledger, ...over } });
  const c = (over: Partial<Candidate>) => ({ candidate: { ...candidate, ...over } });
  const p = (over: Partial<RiskPolicy>) => ({ policy: { ...policy, ...over } });
  it.each<[string, Partial<PreflightInput>, string]>([
    ['paused', { runState: 'PAUSED' }, 'ENTRIES_NOT_ACTIVE'],
    ['halted', { runState: 'HALTED' }, 'ENTRIES_NOT_ACTIVE'],
    ['stale market', { market: { fresh: false, newsBlocks: [] } }, 'MARKET_NOT_FRESH'],
    ['news', { market: { fresh: true, newsBlocks: ['NEWS_BLACKOUT'] } }, 'NEWS:NEWS_BLACKOUT'],
    ['old quote', { quote: { ...quote, brokerAt: '2026-12-01T14:05:06Z' } }, 'QUOTE_STALE'],
    [
      'quote from the future',
      { quote: { ...quote, brokerAt: '2026-12-01T14:06:00Z' } },
      'QUOTE_STALE',
    ],
    ['unreadable quote time', { quote: { ...quote, brokerAt: 'x' } }, 'QUOTE_STALE'],
    ['old decision', { decidedAt: NOW - 30_001 }, 'DECISION_TOO_OLD'],
    ['decision from the future', { decidedAt: NOW + 1 }, 'DECISION_TOO_OLD'],
    ['expired candidate', c({ expiresAt: '2026-12-01T14:05:10Z' }), 'CANDIDATE_EXPIRED'],
    ['other currency', { account: { currency: 'EUR', marginFree: '10000' } }, 'CURRENCY_MISMATCH'],
    [
      'side not allowed',
      { instrument: { ...instrument, allowedOperations: ['SELL', 'CLOSE'] } },
      'OPERATION_NOT_ALLOWED',
    ],
    ['position open', { exposure: { ...exposure, openPositions: 1 } }, 'POSITION_OPEN'],
    ['order pending', { exposure: { ...exposure, pendingOrders: 1 } }, 'ORDER_PENDING'],
    ['daily loss reached', l({ equity: '9900' }), 'DAILY_LOSS_LIMIT'],
    ['drawdown reached', l({ peakEquity: '10310', baselineEquity: '10000' }), 'DRAWDOWN_LIMIT'],
    ['losing streak', l({ consecutiveLosses: 2 }), 'CONSECUTIVE_LOSSES'],
    ['enough entries today', l({ entriesToday: 3 }), 'MAX_ENTRIES_PER_DAY'],
    ['just closed', l({ lastCloseAt: NOW - 60_000 }), 'COOLDOWN'],
    ['wide spread', p({ maxSpreadPoints: 19 }), 'SPREAD_TOO_WIDE'],
    ['price moved away', c({ entryMax: '3999.90' }), 'PRICE_OUTSIDE_ENVELOPE'],
    ['stop above a buy', c({ stopLoss: '4001.00' }), 'INVALID_GEOMETRY'],
    ['stop off the tick', c({ stopLoss: '3990.005' }), 'INVALID_GEOMETRY'],
    [
      'stop at the price',
      { instrument: { ...instrument, stopsLevelPoints: 981 } },
      'STOP_TOO_CLOSE',
    ],
    ['risk all reserved', { exposure: { ...exposure, reservedRisk: '50' } }, 'NO_RISK_BUDGET'],
    [
      'account too small',
      l({ equity: '400', baselineEquity: '400', peakEquity: '400' }),
      'BELOW_MIN_LOT',
    ],
    ['no free margin', { account: { currency: 'USD', marginFree: '5000' } }, 'MARGIN'],
    ['leverage cap', p({ maxLeverage: '0.3' }), 'MARGIN'],
    [
      'worthless tick',
      {
        instrument: { ...instrument, tickValue: '0' },
        terms: { ...terms, commissionPerLotPerSide: '0' },
      },
      'INVALID_RISK_ESTIMATE',
    ],
    ['reward eaten by costs', c({ takeProfit: '4020.50' }), 'REWARD_RISK_TOO_LOW'],
  ])('refuses: %s', (_label, over, reason) => {
    const result = preflight(input(over));
    expect(result.verdict).toBe('REJECTED');
    expect(result.reasons).toContain(reason);
  });
  it('reports every failing rule at once', () => {
    const { reasons } = preflight(input({ runState: 'PAUSED', decidedAt: 0 }));
    expect(reasons).toEqual(['ENTRIES_NOT_ACTIVE', 'DECISION_TOO_OLD']);
  });

  it('never approves a trade that could lose more than its budget, at any price it may fill', () => {
    const cents = (min: number, max: number) => fc.integer({ min, max }).map((n) => n / 100);
    let approved = 0;
    fc.assert(
      fc.property(
        fc.boolean(),
        cents(150, 4000),
        fc.double({ min: 2.2, max: 6, noNaN: true }),
        cents(50_000, 5_000_000),
        fc.double({ min: 0, max: 0.02, noNaN: true }),
        fc.integer({ min: 0, max: 10 }),
        (buying, stopDistance, ratio, equity, reservedShare, slippagePoints) => {
          const money = equity.toFixed(2);
          const base = {
            ...candidate,
            stopLoss: (4000 - stopDistance).toFixed(2),
            takeProfit: (4000 + stopDistance * ratio).toFixed(2),
          };
          const flip = {
            ...base,
            side: 'SELL' as const,
            entryMin: mirror(base.entryMax),
            entryMax: mirror(base.entryMin),
            stopLoss: mirror(base.stopLoss),
            takeProfit: mirror(base.takeProfit),
          };
          const chosen = buying ? base : flip;
          const live = buying ? quote : sell.quote;
          const result = preflight(
            input({
              candidate: chosen,
              quote: live,
              ledger: { ...ledger, equity: money, baselineEquity: money, peakEquity: money },
              account: { currency: 'USD', marginFree: money },
              exposure: { ...exposure, reservedRisk: equity * reservedShare },
            }),
          );
          if (result.verdict === 'REJECTED') return;
          approved++;
          const e = result.estimate!;
          expect(Number(e.loss)).toBeLessThanOrEqual(Number(result.budget) + 0.01);
          expect(Number(e.loss)).toBeLessThanOrEqual(equity * 0.0025 + 0.01);
          // Trade it on the paper broker and let the stop be hit exactly.
          const broker = new PaperBroker(openPaperAccount(money), instrument, {
            ...terms,
            slippagePoints,
          });
          const intent = parseContract('ApprovedIntent', {
            ...(loadFixture('intent-open') as object),
            side: chosen.side,
            quantity: e.quantity,
            entryMin: e.entryMin,
            entryMax: e.entryMax,
            stopLoss: chosen.stopLoss,
            takeProfit: chosen.takeProfit,
          });
          expect(broker.execute(intent, live, NOW).status).toBe('FILLED');
          broker.onQuote({
            ...live,
            bid: chosen.stopLoss,
            ask: chosen.stopLoss,
            brokerAt: '2026-12-01T14:06:00Z',
          });
          expect(broker.state.positions).toEqual([]);
          expect(equity - Number(broker.state.balance)).toBeLessThanOrEqual(Number(e.loss) + 0.001);
        },
      ),
      { numRuns: 1000 },
    );
    expect(approved).toBeGreaterThan(200);
  });
  it('only ever rounds volume down, onto the step', () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: 100, noNaN: true }), (q) => {
        const v = floorVolume(q, instrument);
        expect(v.lte(q)).toBe(true);
        expect(v.mod('0.01').isZero()).toBe(true);
        expect(v.lte(50)).toBe(true);
      }),
    );
  });
});

describe('ledger', () => {
  it('names the loss limit that leaves less than the usual risk', () => {
    const room = (over: Partial<Ledger>) => {
      const { amount, squeezedBy } = lossRoom({ ...ledger, ...over }, policy);
      return [amount.toFixed(), squeezedBy];
    };
    expect(room({})).toEqual(['25', null]);
    expect(room({ equity: '9910' })).toEqual(['10', 'DAILY_LOSS_LIMIT']);
    expect(room({ baselineEquity: '9708', equity: '9708' })).toEqual(['8', 'DRAWDOWN_LIMIT']);
    expect(room({ baselineEquity: '9600', equity: '9600' })).toEqual(['0', 'DRAWDOWN_LIMIT']);
  });
  it('is stopped exactly at the limit, counting open losses', () => {
    expect(lossLimits({ ...ledger, equity: '9900.01' }, policy)).toEqual([]);
    expect(lossLimits({ ...ledger, equity: '9900.00' }, policy)).toEqual(['DAILY_LOSS_LIMIT']);
    expect(lossLimits({ ...ledger, baselineEquity: '9700', equity: '9700' }, policy)).toEqual([
      'DRAWDOWN_LIMIT',
    ]);
  });
  it('gives the smallest remaining allowance', () => {
    const none = { openRisk: 0, reservedRisk: 0 };
    expect(riskBudget(ledger, none, policy).toFixed()).toBe('25');
    expect(riskBudget({ ...ledger, equity: '9910' }, none, policy).toFixed()).toBe('10');
    expect(riskBudget(ledger, { openRisk: 20, reservedRisk: 15 }, policy).toFixed()).toBe('15');
    expect(riskBudget(ledger, { openRisk: 60, reservedRisk: 0 }, policy).lt(0)).toBe(true);
  });
  it('starts a new day once, keeps the peak, and ignores a clock that jumps back', () => {
    const tired = { ...ledger, equity: '9950', entriesToday: 3, consecutiveLosses: 2 };
    const next = markEquity(tired, '9940', '2026-12-02');
    expect(next).toMatchObject({
      baselineEquity: '9940',
      peakEquity: '10000',
      entriesToday: 0,
      consecutiveLosses: 0,
    });
    const spent = { ...next, entriesToday: 3 };
    expect(markEquity(spent, '9930', '2026-12-02').entriesToday).toBe(3);
    expect(markEquity(spent, '9930', '2026-12-01')).toMatchObject({
      tradingDay: '2026-12-02',
      entriesToday: 3,
    });
  });
  it('finds the day in the configured zone', () => {
    const at = Date.parse('2026-12-01T17:00:00Z');
    expect(tradingDay(at, 'UTC')).toBe('2026-12-01');
    expect(tradingDay(at, 'Asia/Manila')).toBe('2026-12-02');
  });
});

describe('policy', () => {
  it.each([
    { riskPerTradePct: '1.5' },
    { riskPerTradePct: '0' },
    { maxDailyLossPct: '0.1' },
    { maxLeverage: '100' },
    { maxOpenPositions: 2 },
    { allowStopWidening: true },
    { maxDecisionAgeMs: undefined },
  ])('refuses %j', (over) => {
    expect(() => parseContract('RiskPolicy', { ...policy, ...over })).toThrow('RiskPolicy');
  });
});

it('never leaves a finished state or returns to an earlier one', () => {
  for (const state of ['FILLED', 'REJECTED', 'CANCELLED', 'EXPIRED'] as IntentState[])
    expect(INTENT_TRANSITIONS[state]).toEqual([]);
  expect(canMove('UNKNOWN', 'DISPATCHING')).toBe(false);
  expect(canMove('EXPIRED', 'DISPATCHING')).toBe(false);
  expect(canMove('APPROVED', 'FILLED')).toBe(false);
});
