import {
  parseContract,
  type AnalysisRequest,
  type Bar,
  type BacktestConfig,
  type Candidate,
  type Quote,
} from '@xau/contracts';
import { loadFixture } from '@xau/test-fixtures';
import {
  DURATION,
  EXAMPLE_RISK_POLICY,
  HOUR,
  iso,
  MINUTE,
  SimulatedMarketSource,
} from '@xau/trading-domain';
import type { Dataset, Opportunity, ReplayApi } from '../src/index.js';

export const HASH = 'a'.repeat(64);
export const config: BacktestConfig = {
  schemaVersion: '1.0',
  seed: 7,
  from: '2026-09-01T00:00:00.000Z',
  to: '2026-10-01T00:00:00.000Z',
  strategies: ['test_strategy@1.0.0'],
  policy: EXAMPLE_RISK_POLICY,
  riskTimeZone: 'Asia/Manila',
  startingBalance: '10000.00',
  terms: { commissionPerLotPerSide: '3.50', leverage: '20', slippagePoints: 5 },
  marketLimits: { maxQuoteAgeMs: 3000, barGraceMs: 15_000, maxClockSkewMs: 2000 },
  calendarLimits: {
    maxAgeMs: 15 * MINUTE,
    coverageMs: 24 * HOUR,
    beforeMs: 30 * MINUTE,
    afterMs: 30 * MINUTE,
    settleMs: 2 * HOUR,
    maxRangeRatio: 3,
    maxSpreadRatio: 0.5,
  },
  modelLimits: { timeoutMs: 10_000, maxToolCalls: 8, maxTokens: 20_000 },
};

/** Proposes on a pattern that depends on every price it was given, so any leak changes it. */
export const fakeApi = (over: Partial<ReplayApi> = {}): ReplayApi => ({
  strategies: async () => [
    {
      schemaVersion: '1.0',
      strategyId: 'test_strategy',
      version: '1.0.0',
      description: 'For tests',
      parameters: {},
      codeHash: HASH,
    } as never,
  ],
  analyze: async (request) => {
    const newest = request.bars.filter((b) => b.timeframe === 'M5').at(-1)!;
    const propose = Number(newest.close.slice(-1)) < 3;
    const up = Number(newest.close) > Number(newest.open);
    return {
      schemaVersion: '1.0',
      snapshotId: request.snapshotId,
      asOf: request.asOf,
      featureVersion: '1.0.0',
      features: [],
      regime: 'TREND',
      evaluations: [
        {
          strategyId: 'test_strategy',
          strategyVersion: '1.0.0',
          outcome: propose ? 'CANDIDATE' : 'NO_SETUP',
          reasons: propose ? [] : ['NO_TRIGGER'],
          candidates: propose ? [candidateFor(request, up)] : [],
          evidence: [],
        } as never,
      ],
    };
  },
  decide: async (request) =>
    ({
      schemaVersion: '1.0',
      runId: request.runId,
      snapshotId: request.snapshot.id,
      provider: 'MOCK',
      model: 'test',
      promptVersion: '1',
      promptHash: HASH,
      errorCode: null,
      decision: {
        schemaVersion: '1.0',
        action: 'WAIT',
        snapshotId: request.snapshot.id,
        candidateId: null,
        evidenceIds: [],
        reasonCode: 'NO_SETUP',
        summary: 'Waits.',
      },
      toolCalls: [],
      inputTokens: 0,
      outputTokens: 0,
      latencyMs: 0,
    }) as never,
  ...over,
});

const candidateFor = (request: AnalysisRequest, up: boolean): Candidate => {
  const price = Number(up ? request.quote.ask : request.quote.bid);
  const sign = up ? 1 : -1;
  return candidate({
    snapshotId: request.snapshotId,
    side: up ? 'BUY' : 'SELL',
    entryMin: (price - 1).toFixed(2),
    entryMax: (price + 1).toFixed(2),
    stopLoss: (price - sign * 5).toFixed(2),
    takeProfit: (price + sign * 14).toFixed(2),
    expiresAt: iso(Date.parse(request.asOf) + 90_000),
  });
};
export const candidate = (over: Partial<Candidate>): Candidate =>
  parseContract('Candidate', {
    ...(loadFixture('candidate') as Candidate),
    candidateId: `c-${over.snapshotId}`,
    strategyId: 'test_strategy',
    strategyVersion: '1.0.0',
    ...over,
  });

/** A Tuesday morning, long before any market close. */
export const START = Date.parse('2026-09-01T00:00:00.000Z');
const instrument = await new SimulatedMarketSource({ now: () => START }).getInstrument('XAUUSD');

/** A dataset from [open, high, low, close] rows. Every quote equals the close before it. */
export function handmade(rows: [number, number, number, number][], start = START): Dataset {
  const m5 = rows.map(([open, high, low, close], n): Bar => {
    const [openAt, closeAt] = [start + n * DURATION.M5, start + (n + 1) * DURATION.M5];
    return {
      schemaVersion: '1.0',
      symbol: 'XAUUSD',
      brokerSymbol: 'XAUUSD.sim',
      timeframe: 'M5',
      openAt: iso(openAt),
      closeAt: iso(closeAt),
      availableAt: iso(closeAt),
      open: open.toFixed(2),
      high: high.toFixed(2),
      low: low.toFixed(2),
      close: close.toFixed(2),
      tickVolume: 300,
      spreadPoints: 20,
      closed: true,
      revision: 0,
      source: 'SIMULATED',
    };
  });
  return {
    manifest: { missingBars: { count: 0, first: [] } } as never,
    instrument,
    bars: { M5: m5, M15: [], H1: [], H4: [], D1: [] },
    events: [],
    calendars: [],
    calendarSources: () => [],
    quote: (closeAt, after): Quote | null => {
      const bar = m5.find((b) => Date.parse(b.closeAt) === closeAt);
      if (!bar) return null;
      return {
        schemaVersion: '1.0',
        id: `q-${closeAt}`,
        symbol: 'XAUUSD',
        brokerSymbol: 'XAUUSD.sim',
        bid: bar.close,
        ask: (Number(bar.close) + 0.2).toFixed(2),
        brokerAt: iso(closeAt + after),
        receivedAt: iso(closeAt + after),
        sequence: closeAt / 1000,
        source: 'SIMULATED',
      };
    },
  };
}

/** A buy at 4000.20 offered after bar `n`, stopping at 3995 and aiming for 4015. */
export function buyAfter(n: number, over: Partial<Candidate> = {}, start = START): Opportunity {
  const closeAt = start + n * DURATION.M5;
  const offered = candidate({
    snapshotId: `s-${n}`,
    side: 'BUY',
    entryMin: '3999.00',
    entryMax: '4001.00',
    stopLoss: '3995.00',
    takeProfit: '4015.00',
    expiresAt: iso(closeAt + 90_000),
    ...over,
  });
  const macro = { ...(loadFixture('macro-snapshot') as object), riskFlag: 'NORMAL', reasons: [] };
  return {
    closeAt,
    macro: { ...macro, events: [] } as never,
    candidates: [offered],
    rule: { candidate: offered },
    model: { wait: 'NO_SETUP' },
  };
}
