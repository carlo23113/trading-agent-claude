import { DAY, DURATION } from '@xau/trading-domain';
import { Decimal } from 'decimal.js';
import type { Simulation, Trade } from './simulate.js';

/** Money and ratios are decimal strings. Null means the figure is undefined, never zero. */
export interface TradeStats {
  trades: number;
  wins: number;
  losses: number;
  breakeven: number;
  netPnl: string;
  winRatePct: string | null;
  averageWin: string | null;
  averageLoss: string | null;
  /** Net result per trade, in money and as a multiple of the planned risk. */
  expectancy: string | null;
  averageR: string | null;
  /** Null without a losing trade, when it would be infinite, and without trades. */
  profitFactor: string | null;
}
export interface Metrics extends TradeStats {
  returnPct: string;
  maxDrawdown: string;
  maxDrawdownPct: string;
  /** Share of time below an earlier high. */
  underwaterPct: string;
  /** Share of time with a position open. */
  exposurePct: string;
  /** 95% range of the average R from resampled blocks of trades. Null below 10 trades. */
  averageRRange: [string, string] | null;
  costs: { commission: string; spread: string; slippage: string; total: string };
  /** Contract value bought and sold. */
  turnover: string;
  /** From daily returns, times the square root of 252. Null below 20 days or without variation. */
  sharpe: string | null;
  sortino: string | null;
  ambiguousExits: number;
  lotNights: string;
}

const sum = (values: Decimal.Value[]): Decimal =>
  values.reduce<Decimal>((total, v) => total.plus(v), new Decimal(0));
const ratio = (a: Decimal, b: Decimal.Value, digits = 2): string | null =>
  new Decimal(b).isZero() ? null : a.div(b).toFixed(digits);
const share = (part: number, whole: number): string =>
  whole === 0 ? '0.00' : ((100 * part) / whole).toFixed(2);

export function tradeStats(trades: readonly Trade[]): TradeStats {
  const pnl = trades.map((t) => new Decimal(t.netPnl));
  const [wins, losses] = [pnl.filter((p) => p.gt(0)), pnl.filter((p) => p.lt(0))];
  const net = sum(pnl);
  return {
    trades: trades.length,
    wins: wins.length,
    losses: losses.length,
    breakeven: trades.length - wins.length - losses.length,
    netPnl: net.toFixed(2),
    winRatePct: trades.length === 0 ? null : share(wins.length, trades.length),
    averageWin: ratio(sum(wins), wins.length),
    averageLoss: ratio(sum(losses), losses.length),
    expectancy: ratio(net, trades.length),
    averageR: ratio(sum(trades.map((t) => t.r)), trades.length, 3),
    profitFactor: ratio(sum(wins), sum(losses).abs()),
  };
}

export function metrics(
  { trades, equity, exposedBars, lotNights }: Simulation,
  startingBalance: string,
  contractSize: string,
): Metrics {
  let peak = new Decimal(startingBalance);
  let [worst, worstPct] = [new Decimal(0), new Decimal(0)];
  let underwater = 0;
  for (const { equity: value } of equity) {
    peak = Decimal.max(peak, value);
    const down = peak.minus(value);
    if (down.gt(0)) underwater += 1;
    worst = Decimal.max(worst, down);
    worstPct = Decimal.max(worstPct, down.div(peak).times(100));
  }
  const cost = (key: keyof Trade['costs']) => sum(trades.map((t) => t.costs[key]));
  const final = equity.at(-1)?.equity ?? startingBalance;
  return {
    ...tradeStats(trades),
    returnPct: new Decimal(final).div(startingBalance).minus(1).times(100).toFixed(2),
    maxDrawdown: worst.toFixed(2),
    maxDrawdownPct: worstPct.toFixed(2),
    underwaterPct: share(underwater, equity.length),
    exposurePct: share(exposedBars, equity.length),
    averageRRange: averageRange(trades.map((t) => Number(t.r))),
    costs: {
      commission: cost('commission').toFixed(2),
      spread: cost('spread').toFixed(2),
      slippage: cost('slippage').toFixed(2),
      total: cost('commission').plus(cost('spread')).plus(cost('slippage')).toFixed(2),
    },
    turnover: sum(
      trades.map((t) =>
        new Decimal(t.entryPrice).plus(t.exitPrice).times(t.quantity).times(contractSize),
      ),
    ).toFixed(2),
    ...riskAdjusted(dailyEquity(equity, startingBalance)),
    ambiguousExits: trades.filter((t) => t.ambiguous).length,
    lotNights,
  };
}

/** Last equity of every UTC day with trading, after the starting balance. */
export function dailyEquity(
  equity: Simulation['equity'],
  startingBalance: string,
): { day: string; equity: string }[] {
  const days = new Map<string, string>();
  const first = equity[0];
  if (first) days.set(new Date(first.at - DAY).toISOString().slice(0, 10), startingBalance);
  // A bar closing at midnight belongs to the day before.
  for (const { at, equity: value } of equity)
    days.set(new Date(at - DURATION.M5).toISOString().slice(0, 10), value);
  return [...days].map(([day, value]) => ({ day, equity: value }));
}

const MIN_DAYS = 20;
const TRADING_DAYS = 252;
function riskAdjusted(days: { equity: string }[]): Pick<Metrics, 'sharpe' | 'sortino'> {
  const values = days.map((d) => Number(d.equity));
  const returns = values.slice(1).map((v, n) => v / values[n]! - 1);
  if (returns.length < MIN_DAYS) return { sharpe: null, sortino: null };
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const scale = Math.sqrt(TRADING_DAYS);
  const spread = Math.sqrt(returns.reduce((a, b) => a + (b - mean) ** 2, 0) / (returns.length - 1));
  const downside = Math.sqrt(returns.reduce((a, b) => a + Math.min(0, b) ** 2, 0) / returns.length);
  return {
    sharpe: spread > 0 ? ((mean / spread) * scale).toFixed(2) : null,
    sortino: downside > 0 ? ((mean / downside) * scale).toFixed(2) : null,
  };
}

const RESAMPLES = 2000;
const MIN_TRADES = 10;
/**
 * Moving-block bootstrap, so that runs of related trades stay together. It describes this sample
 * only and assumes the future resembles it.
 */
export function averageRange(r: readonly number[]): [string, string] | null {
  const n = r.length;
  if (n < MIN_TRADES) return null;
  const block = Math.max(1, Math.round(Math.cbrt(n)));
  const random = generator(n);
  const means = Array.from({ length: RESAMPLES }, () => {
    let total = 0;
    for (let taken = 0; taken < n;) {
      const start = Math.floor(random() * (n - block + 1));
      for (let k = 0; k < block && taken < n; k++, taken++) total += r[start + k]!;
    }
    return total / n;
  }).sort((a, b) => a - b);
  const at = (q: number) => means[Math.floor(q * (RESAMPLES - 1))]!.toFixed(3);
  return [at(0.025), at(0.975)];
}
/** Mulberry32: small, fixed and the same everywhere, so reports can be repeated exactly. */
function generator(seed: number): () => number {
  let state = seed | 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
