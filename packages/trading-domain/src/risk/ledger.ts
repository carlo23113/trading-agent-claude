import type { RiskPolicy } from '@xau/contracts';
import { Decimal } from 'decimal.js';
import { MINUTE } from '../market/time.js';

export interface Ledger {
  /** Local date in the risk time zone, YYYY-MM-DD. */
  tradingDay: string;
  /** Equity when the day began. */
  baselineEquity: string;
  peakEquity: string;
  equity: string;
  entriesToday: number;
  consecutiveLosses: number;
  /** Milliseconds, or null before the first close. */
  lastCloseAt: number | null;
}

export type LossLimit = 'DAILY_LOSS_LIMIT' | 'DRAWDOWN_LIMIT' | 'CONSECUTIVE_LOSSES';

export function tradingDay(at: number, timeZone: string): string {
  // The Swedish locale formats dates as YYYY-MM-DD.
  return new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short' }).format(at);
}

export const newLedger = (equity: string, day: string): Ledger => ({
  tradingDay: day,
  baselineEquity: equity,
  peakEquity: equity,
  equity,
  entriesToday: 0,
  consecutiveLosses: 0,
  lastCloseAt: null,
});

export const countEntry = (ledger: Ledger): Ledger => ({
  ...ledger,
  entriesToday: ledger.entriesToday + 1,
});
/** A fully closed position. Its result is after commission; only a real loss counts as one. */
export const countClose = (ledger: Ledger, pnl: string, at: number): Ledger => ({
  ...ledger,
  consecutiveLosses: new Decimal(pnl).isNegative() ? ledger.consecutiveLosses + 1 : 0,
  lastCloseAt: at,
});

/** Applies marked equity. A new day resets the daily counters once; the peak never resets here. */
export function markEquity(ledger: Ledger, equity: string, day: string): Ledger {
  const marked = {
    ...ledger,
    equity,
    peakEquity: Decimal.max(ledger.peakEquity, equity).toFixed(),
  };
  // Only forwards, so a clock that jumps back cannot hand out a second daily allowance.
  if (day <= ledger.tradingDay) return marked;
  return {
    ...marked,
    tradingDay: day,
    baselineEquity: equity,
    entriesToday: 0,
    consecutiveLosses: 0,
  };
}

const share = (amount: Decimal.Value, pct: string) => new Decimal(amount).times(pct).div(100);
const dayLoss = (l: Ledger) => Decimal.max(0, new Decimal(l.baselineEquity).minus(l.equity));
const drawdown = (l: Ledger) => Decimal.max(0, new Decimal(l.peakEquity).minus(l.equity));

/** Limits already reached, including open losses. Reaching a limit exactly counts. */
export function lossLimits(ledger: Ledger, policy: RiskPolicy): LossLimit[] {
  const reached: LossLimit[] = [];
  if (dayLoss(ledger).gte(share(ledger.baselineEquity, policy.maxDailyLossPct)))
    reached.push('DAILY_LOSS_LIMIT');
  if (drawdown(ledger).gte(share(ledger.peakEquity, policy.maxDrawdownPct)))
    reached.push('DRAWDOWN_LIMIT');
  if (ledger.consecutiveLosses >= policy.maxConsecutiveLosses) reached.push('CONSECUTIVE_LOSSES');
  return reached;
}

export interface Exposure {
  /** Loss still to come if every open position is stopped from the current price. */
  openRisk: Decimal.Value;
  /** Loss of approved orders that may still fill. */
  reservedRisk: Decimal.Value;
}

/** The most a new trade may lose: the smallest of all remaining allowances. May be negative. */
export function riskBudget(ledger: Ledger, exposure: Exposure, policy: RiskPolicy): Decimal {
  const committed = new Decimal(exposure.openRisk).plus(exposure.reservedRisk);
  return Decimal.min(
    share(ledger.equity, policy.riskPerTradePct),
    share(ledger.equity, policy.maxAggregateOpenRiskPct).minus(committed),
    share(ledger.baselineEquity, policy.maxDailyLossPct).minus(dayLoss(ledger)).minus(committed),
    share(ledger.peakEquity, policy.maxDrawdownPct).minus(drawdown(ledger)).minus(committed),
  );
}

export const coolingDown = (ledger: Ledger, policy: RiskPolicy, now: number): boolean =>
  ledger.lastCloseAt !== null && now < ledger.lastCloseAt + policy.cooldownMinutes * MINUTE;
