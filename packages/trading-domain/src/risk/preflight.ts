import type { Candidate, Instrument, Quote, RiskPolicy } from '@xau/contracts';
import { Decimal } from 'decimal.js';
import type { RunState } from '../guard.js';
import {
  coolingDown,
  lossLimits,
  riskBudget,
  type Exposure,
  type Ledger,
  type LossLimit,
} from './ledger.js';

/** What the broker charges and allows. For the simulator these are assumptions, not facts. */
export interface BrokerTerms {
  commissionPerLotPerSide: string;
  leverage: string;
}

export type RejectionCode =
  | LossLimit
  | 'ENTRIES_NOT_ACTIVE'
  | 'MARKET_NOT_FRESH'
  | 'QUOTE_STALE'
  | `NEWS:${string}`
  | 'DECISION_TOO_OLD'
  | 'CANDIDATE_EXPIRED'
  | 'CURRENCY_MISMATCH'
  | 'OPERATION_NOT_ALLOWED'
  | 'POSITION_OPEN'
  | 'ORDER_PENDING'
  | 'MAX_ENTRIES_PER_DAY'
  | 'COOLDOWN'
  | 'SPREAD_TOO_WIDE'
  | 'PRICE_OUTSIDE_ENVELOPE'
  | 'INVALID_GEOMETRY'
  | 'STOP_TOO_CLOSE'
  | 'NO_RISK_BUDGET'
  | 'INVALID_RISK_ESTIMATE'
  | 'BELOW_MIN_LOT'
  | 'MARGIN'
  | 'REWARD_RISK_TOO_LOW';

export interface PreflightInput {
  now: number;
  runState: RunState;
  policy: RiskPolicy;
  ledger: Ledger;
  exposure: Exposure & { openPositions: number; pendingOrders: number };
  account: { currency: string; marginFree: string };
  /** Judged now, not when the snapshot was taken. */
  market: { fresh: boolean; newsBlocks: readonly string[] };
  quote: Quote;
  maxQuoteAgeMs: number;
  instrument: Instrument;
  terms: BrokerTerms;
  candidate: Candidate;
  decidedAt: number;
}

export interface Estimate {
  quantity: string;
  /** Narrower than the candidate's: no fill may be worse than what was calculated. */
  entryMin: string;
  entryMax: string;
  loss: string;
  reward: string;
  margin: string;
}
export interface PreflightResult {
  verdict: 'APPROVED' | 'REJECTED';
  reasons: RejectionCode[];
  budget: string;
  estimate: Estimate | null;
}

const MONEY = 2;

/** Money gained (positive) or lost by moving from entry to exit. */
export function profit(
  instrument: Instrument,
  side: 'BUY' | 'SELL',
  quantity: Decimal.Value,
  entry: Decimal.Value,
  exit: Decimal.Value,
): Decimal {
  return new Decimal(exit)
    .minus(entry)
    .times(side === 'BUY' ? 1 : -1)
    .div(instrument.tickSize)
    .times(instrument.tickValue)
    .times(quantity);
}

/** One side. Rounded up to the cent, as it is charged. */
export const commissionOf = (terms: BrokerTerms, quantity: Decimal.Value): Decimal =>
  new Decimal(terms.commissionPerLotPerSide).times(quantity).toDecimalPlaces(2, Decimal.ROUND_UP);

/** What stopping a position out would still cost from `from`, with slippage and commission. */
export function lossToStop(
  instrument: Instrument,
  terms: BrokerTerms,
  slippagePoints: number,
  p: { side: 'BUY' | 'SELL'; quantity: Decimal.Value; from: Decimal.Value; stop: Decimal.Value },
): Decimal {
  const slip = new Decimal(instrument.point).times(slippagePoints);
  const exit = p.side === 'BUY' ? slip.neg().plus(p.stop) : slip.plus(p.stop);
  const move = profit(instrument, p.side, p.quantity, p.from, exit).neg();
  return Decimal.max(0, move).plus(commissionOf(terms, p.quantity));
}

/** Rounds down to a tradable volume. Zero if even the minimum does not fit. */
export function floorVolume(quantity: Decimal.Value, i: Instrument): Decimal {
  const q = Decimal.min(quantity, i.volumeMax);
  if (q.lt(i.volumeMin)) return new Decimal(0);
  return q.minus(i.volumeMin).div(i.volumeStep).floor().times(i.volumeStep).plus(i.volumeMin);
}

/**
 * The deterministic entry check, README section 8. It sizes the trade itself and knows nothing of
 * the model that chose the candidate. Every failing rule is reported.
 */
export function preflight(input: PreflightInput): PreflightResult {
  const { now, policy, ledger, exposure, account, market, quote, instrument, terms } = input;
  const { candidate } = input;
  const reasons: RejectionCode[] = [];
  const refuseIf = (failed: boolean, code: RejectionCode): void => {
    if (failed) reasons.push(code);
  };

  refuseIf(input.runState !== 'RUNNING', 'ENTRIES_NOT_ACTIVE');
  refuseIf(!market.fresh, 'MARKET_NOT_FRESH');
  const quoteAge = now - Date.parse(quote.brokerAt);
  refuseIf(!(Math.abs(quoteAge) <= input.maxQuoteAgeMs), 'QUOTE_STALE');
  for (const block of market.newsBlocks) reasons.push(`NEWS:${block}`);
  const decisionAge = now - input.decidedAt;
  refuseIf(!(decisionAge >= 0 && decisionAge <= policy.maxDecisionAgeMs), 'DECISION_TOO_OLD');
  refuseIf(!(now < Date.parse(candidate.expiresAt)), 'CANDIDATE_EXPIRED');
  refuseIf(instrument.profitCurrency !== account.currency, 'CURRENCY_MISMATCH');
  refuseIf(!instrument.allowedOperations.includes(candidate.side), 'OPERATION_NOT_ALLOWED');
  refuseIf(exposure.openPositions >= policy.maxOpenPositions, 'POSITION_OPEN');
  refuseIf(exposure.pendingOrders > 0, 'ORDER_PENDING');
  reasons.push(...lossLimits(ledger, policy));
  refuseIf(ledger.entriesToday >= policy.maxEntriesPerDay, 'MAX_ENTRIES_PER_DAY');
  refuseIf(coolingDown(ledger, policy, now), 'COOLDOWN');

  const buy = candidate.side === 'BUY';
  const point = new Decimal(instrument.point);
  const slip = point.times(policy.maxSlippagePoints);
  const price = new Decimal(buy ? quote.ask : quote.bid);
  const [stop, target] = [new Decimal(candidate.stopLoss), new Decimal(candidate.takeProfit)];
  refuseIf(
    new Decimal(quote.ask).minus(quote.bid).gt(point.times(policy.maxSpreadPoints)),
    'SPREAD_TOO_WIDE',
  );
  refuseIf(price.lt(candidate.entryMin) || price.gt(candidate.entryMax), 'PRICE_OUTSIDE_ENVELOPE');
  const entryMin = buy
    ? new Decimal(candidate.entryMin)
    : Decimal.max(candidate.entryMin, price.minus(slip));
  const entryMax = buy
    ? Decimal.min(candidate.entryMax, price.plus(slip))
    : new Decimal(candidate.entryMax);
  const worst = buy ? entryMax : entryMin;
  const onTick = [stop, target].every((p) => p.mod(instrument.tickSize).isZero());
  const ordered = buy
    ? stop.lt(entryMin) && target.gt(entryMax)
    : stop.gt(entryMax) && target.lt(entryMin);
  refuseIf(!onTick || !ordered, 'INVALID_GEOMETRY');
  // A position closes on the other side of the spread, which is where distances are measured.
  const closing = new Decimal(buy ? quote.bid : quote.ask);
  const room = point.times(instrument.stopsLevelPoints);
  refuseIf(
    closing.minus(stop).abs().lt(room) || target.minus(closing).abs().lt(room),
    'STOP_TOO_CLOSE',
  );

  const budget = riskBudget(ledger, exposure, policy).toDecimalPlaces(MONEY, Decimal.ROUND_DOWN);
  refuseIf(!budget.gt(0), 'NO_RISK_BUDGET');
  const done = (estimate: Estimate | null): PreflightResult => ({
    verdict: reasons.length === 0 && estimate ? 'APPROVED' : 'REJECTED',
    reasons,
    budget: budget.toFixed(MONEY),
    estimate,
  });
  if (!ordered || !budget.gt(0)) return done(null);

  const lossOf = (q: Decimal) =>
    lossToStop(instrument, terms, policy.maxSlippagePoints, {
      side: candidate.side,
      quantity: q,
      from: worst,
      stop,
    }).plus(commissionOf(terms, q));
  const marginOf = (q: Decimal) =>
    worst.times(instrument.contractSize).times(q).div(terms.leverage);
  const marginFits = (q: Decimal) =>
    new Decimal(account.marginFree)
      .minus(marginOf(q))
      .gte(new Decimal(ledger.equity).times(policy.minFreeMarginPct).div(100)) &&
    worst
      .times(instrument.contractSize)
      .times(q)
      .lte(new Decimal(ledger.equity).times(policy.maxLeverage));

  const lossPerLot = lossOf(new Decimal(1));
  if (!lossPerLot.isFinite() || !lossPerLot.gt(0)) {
    reasons.push('INVALID_RISK_ESTIMATE');
    return done(null);
  }
  // Always down: rounding up to the minimum volume would exceed the budget.
  let quantity = floorVolume(Decimal.min(budget.div(lossPerLot), policy.maxQuantity), instrument);
  if (quantity.isZero()) {
    reasons.push('BELOW_MIN_LOT');
    return done(null);
  }
  const notionalCap = Decimal.min(
    new Decimal(ledger.equity).times(policy.maxLeverage),
    new Decimal(account.marginFree)
      .minus(new Decimal(ledger.equity).times(policy.minFreeMarginPct).div(100))
      .times(terms.leverage),
  ).div(worst.times(instrument.contractSize));
  quantity = Decimal.min(quantity, floorVolume(Decimal.max(0, notionalCap), instrument));
  // Verified at the exact size, not inferred from the division above.
  if (quantity.isZero() || !marginFits(quantity) || lossOf(quantity).gt(budget)) {
    reasons.push('MARGIN');
    return done(null);
  }
  const loss = lossOf(quantity);
  const reward = profit(instrument, candidate.side, quantity, worst, target).minus(
    commissionOf(terms, quantity).times(2),
  );
  refuseIf(!reward.div(loss).gte(policy.minNetRewardRisk), 'REWARD_RISK_TOO_LOW');
  return done({
    quantity: quantity.toFixed(),
    entryMin: entryMin.toFixed(instrument.digits),
    entryMax: entryMax.toFixed(instrument.digits),
    loss: loss.toFixed(MONEY, Decimal.ROUND_UP),
    reward: reward.toFixed(MONEY, Decimal.ROUND_DOWN),
    margin: marginOf(quantity).toFixed(MONEY, Decimal.ROUND_UP),
  });
}
