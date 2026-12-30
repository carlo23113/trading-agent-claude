import { parseContract, type BacktestConfig } from '@xau/contracts';
import { DAY, iso } from '@xau/trading-domain';
import { buildDataset, contentHash, type Dataset, type Manifest } from './dataset.js';
import { dailyEquity, metrics, tradeStats, type Metrics, type TradeStats } from './metrics.js';
import { scan, type ReplayApi, type Scan } from './scan.js';
import {
  simulate,
  STRESSES,
  type Chooser,
  type Simulation,
  type StressKey,
  type Trade,
} from './simulate.js';

/** Raised whenever the same configuration could give a different result. */
export const REPLAY_VERSION = '1.0.1';
export const SEGMENTS = ['TRAIN', 'VALIDATION', 'TEST'] as const;
export type SegmentKey = (typeof SEGMENTS)[number];
const CHOOSERS: Chooser[] = ['RULE', 'MODEL'];
/** Kept out between segments, so that no trade spans two of them. */
const EMBARGO = DAY;
export const MIN_DAYS = 28;
export const MAX_DAYS = 366;
/** Below this, a result says very little either way. */
export const ENOUGH_TRADES = 30;

export interface CaseResult {
  chooser: Chooser;
  stress: StressKey;
  metrics: Metrics;
  refused: Record<string, number>;
  halts: string[];
}
export interface SegmentReport {
  key: SegmentKey;
  from: string;
  to: string;
  /** M5 closes, and what each led to. One close can have several reasons. */
  closes: number;
  outcomes: Record<string, number>;
  results: CaseResult[];
  /** The rule at assumed costs, day by day and split up. */
  equity: Record<Chooser, { day: string; equity: string }[]>;
  splits: { by: 'side' | 'session' | 'news' | 'month'; value: string; stats: TradeStats }[];
}
export interface BacktestReport {
  replayVersion: string;
  kind: 'HYPOTHETICAL_BACKTEST';
  source: 'SIMULATED';
  config: BacktestConfig;
  dataset: Manifest;
  featureVersion: string | null;
  strategies: Scan['strategies'];
  model: Scan['model'];
  segments: SegmentReport[];
  /** Whether the model ever chose differently from the rule. */
  modelDiffered: number;
  assumptions: string[];
  warnings: string[];
}
export interface BacktestTrade extends Trade {
  segment: SegmentKey;
  chooser: Chooser;
}
export interface BacktestResult {
  report: BacktestReport;
  reportHash: string;
  /** At assumed costs only. */
  trades: BacktestTrade[];
}

/** Half, a quarter and a quarter, in time order, on whole days with a day left out between. */
export function segmentsOf(
  from: number,
  to: number,
): { key: SegmentKey; from: number; to: number }[] {
  const days = Math.round((to - from) / DAY);
  if (days < MIN_DAYS || days > MAX_DAYS)
    throw new Error(`A backtest must cover ${MIN_DAYS} to ${MAX_DAYS} days`);
  const cut = (share: number) => from + Math.floor(days * share) * DAY;
  return [
    { key: 'TRAIN', from, to: cut(0.5) },
    { key: 'VALIDATION', from: cut(0.5) + EMBARGO, to: cut(0.75) },
    { key: 'TEST', from: cut(0.75) + EMBARGO, to },
  ];
}

export async function runBacktest(
  input: BacktestConfig,
  api: ReplayApi,
  onProgress?: (done: number, total: number) => void,
): Promise<BacktestResult> {
  const config = parseContract('BacktestConfig', input);
  const [from, to] = [Date.parse(config.from), Date.parse(config.to)];
  segmentsOf(from, to);
  const dataset = await buildDataset({ seed: config.seed, from, to });
  return evaluate(dataset, config, await scan(dataset, config, api, onProgress));
}

export function evaluate(dataset: Dataset, config: BacktestConfig, seen: Scan): BacktestResult {
  const trades: BacktestTrade[] = [];
  const segments = segmentsOf(Date.parse(config.from), Date.parse(config.to)).map((segment) => {
    const { key, from, to } = segment;
    const results: CaseResult[] = [];
    const base = {} as Record<Chooser, Simulation>;
    for (const chooser of CHOOSERS)
      for (const stress of STRESSES) {
        const run = simulate({ dataset, scan: seen, config, chooser, stress, from, to });
        if (stress.key === 'BASE') {
          base[chooser] = run;
          trades.push(...run.trades.map((t) => ({ ...t, segment: key, chooser })));
        }
        results.push({
          chooser,
          stress: stress.key,
          metrics: metrics(run, config.startingBalance, dataset.instrument.contractSize),
          refused: run.refused,
          halts: run.halts,
        });
      }
    const outcomes = [...seen.outcomes]
      .filter(([at]) => at > from && at <= to)
      .sort(([a], [b]) => a - b);
    const daily = (chooser: Chooser) => dailyEquity(base[chooser].equity, config.startingBalance);
    return {
      key,
      from: iso(from),
      to: iso(to),
      closes: outcomes.length,
      outcomes: count(outcomes.flatMap(([, reasons]) => reasons)),
      results,
      equity: { RULE: daily('RULE'), MODEL: daily('MODEL') },
      splits: splits(base.RULE.trades),
    };
  });

  const { opportunities } = seen;
  const picked = (c: (typeof opportunities)[number]['rule']) =>
    'candidate' in c ? c.candidate.candidateId : null;
  const report: BacktestReport = {
    replayVersion: REPLAY_VERSION,
    kind: 'HYPOTHETICAL_BACKTEST',
    source: 'SIMULATED',
    config,
    dataset: dataset.manifest,
    featureVersion: seen.featureVersion,
    strategies: seen.strategies,
    model: seen.model,
    segments,
    modelDiffered: opportunities.filter((o) => picked(o.rule) !== picked(o.model)).length,
    assumptions: ASSUMPTIONS,
    warnings: warnings(dataset, seen, segments),
  };
  return { report, reportHash: contentHash(report), trades };
}

const ASSUMPTIONS = [
  'Decisions use the price 1 second after a bar closes, and orders fill 3 seconds after it.',
  'Stops and targets are checked on M5 bars. If a bar reaches both, the stop is assumed.',
  'Stops slip and can fill beyond their level after a gap. Targets never fill better than their level.',
  'Orders fill in full. Partial fills and refusals by a broker are not modelled.',
  'Overnight financing is not charged.',
  'Every segment starts with a fresh account, and open positions are closed at its end.',
  'After a drawdown halt, an operator reviews and restarts before the next trading day.',
  'Stressed runs double spread, slippage or commission, or fill 10 seconds later.',
];

function warnings(dataset: Dataset, seen: Scan, segments: SegmentReport[]): string[] {
  const found = [
    'Prices and news are randomly generated. No result here says anything about gold.',
  ];
  const cases = segments.flatMap((s) => s.results.map((r) => ({ ...r, key: s.key })));
  const base = cases.filter((c) => c.stress === 'BASE' && c.chooser === 'RULE');
  if (seen.model?.provider === 'MOCK')
    found.push(
      'The model is a fixed rule standing in for a real one, so comparing it proves nothing.',
    );
  for (const { key, metrics: m } of base)
    if (m.trades < ENOUGH_TRADES)
      found.push(
        `${key} has only ${m.trades} ${m.trades === 1 ? 'trade' : 'trades'}. At least ${ENOUGH_TRADES} are needed to judge.`,
      );
  for (const { key, metrics: m, refused } of base) {
    const stuck = refused['BELOW_MIN_LOT'] ?? 0;
    if (stuck > m.trades)
      found.push(
        `${key} refused ${stuck} proposals because even the smallest lot risked more than was allowed. Losses can stop trading this way without a halt.`,
      );
  }
  if (base.some((c) => c.halts.length > 0))
    found.push('The drawdown limit halted trading. Later trades assume you allowed a restart.');
  const nights = base.reduce((total, c) => total + Number(c.metrics.lotNights), 0);
  if (nights > 0)
    found.push(
      `Positions were held overnight (${nights.toFixed(2)} lot-nights) without financing cost.`,
    );
  if (dataset.manifest.missingBars.count > 0)
    found.push(`${dataset.manifest.missingBars.count} bars are missing from the data.`);
  return found;
}

/** Sorted, so that equal results are written equally. */
function count(values: string[]): Record<string, number> {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return Object.fromEntries([...counts].sort(([a], [b]) => (a < b ? -1 : 1)));
}

function splits(trades: Trade[]): SegmentReport['splits'] {
  const by = {
    side: (t: Trade) => t.side,
    session: (t: Trade) => sessionOf(Date.parse(t.entryAt)),
    news: (t: Trade) => (t.newsDay ? 'NEWS_DAY' : 'OTHER_DAY'),
    month: (t: Trade) => t.entryAt.slice(0, 7),
  };
  return (Object.keys(by) as (keyof typeof by)[]).flatMap((key) =>
    [...new Set(trades.map(by[key]))].sort().map((value) => ({
      by: key,
      value,
      stats: tradeStats(trades.filter((t) => by[key](t) === value)),
    })),
  );
}

const newYork = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hourCycle: 'h23',
  hour: '2-digit',
});
/** By the New York clock: before it opens, London has the market to itself. */
const sessionOf = (at: number): string => (Number(newYork.format(at)) >= 8 ? 'NEW_YORK' : 'LONDON');

const CSV_COLUMNS = [
  'segment',
  'chooser',
  'ordinal',
  'side',
  'quantity',
  'entryAt',
  'entryPrice',
  'exitAt',
  'exitPrice',
  'stopLoss',
  'takeProfit',
  'exitReason',
  'initialRisk',
  'netPnl',
  'r',
  'ambiguous',
  'newsDay',
  'strategy',
  'snapshotId',
] as const satisfies (keyof BacktestTrade)[];
/** One row per trade. No value can contain a comma or a quote. */
export function tradesCsv(trades: readonly BacktestTrade[]): string {
  const rows = trades.map((t) =>
    [...CSV_COLUMNS.map((c) => t[c]), t.costs.commission, t.costs.spread, t.costs.slippage].join(),
  );
  const head = [...CSV_COLUMNS, 'commission', 'spreadCost', 'slippageCost'].join();
  return `${[head, ...rows].join('\n')}\n`;
}
