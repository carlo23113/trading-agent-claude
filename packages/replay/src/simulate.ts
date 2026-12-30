import {
  parseContract,
  type ApprovedIntent,
  type Bar,
  type BacktestConfig,
  type Candidate,
  type Quote,
} from '@xau/contracts';
import {
  countClose,
  countEntry,
  DURATION,
  entryBlocks,
  isMarketOpen,
  iso,
  lossLimits,
  markEquity,
  newLedger,
  openPaperAccount,
  PaperBroker,
  preflight,
  tradingDay,
  type PaperTerms,
} from '@xau/trading-domain';
import { Decimal } from 'decimal.js';
import { EXECUTE_AFTER, EXECUTE_LATE_AFTER, sha256, type Dataset } from './dataset.js';
import type { Choice, Opportunity, Scan } from './scan.js';

export type Chooser = 'RULE' | 'MODEL';
export type StressKey = 'BASE' | 'SPREAD' | 'SLIPPAGE' | 'COMMISSION' | 'LATENCY' | 'ALL';
/** How much worse the broker is than assumed. Strategies still see the recorded prices. */
export interface Stress {
  key: StressKey;
  spread: number;
  slippage: number;
  commission: number;
  executeAfterMs: number;
}
const BASE: Stress = {
  key: 'BASE',
  spread: 1,
  slippage: 1,
  commission: 1,
  executeAfterMs: EXECUTE_AFTER,
};
export const STRESSES: Stress[] = [
  BASE,
  { ...BASE, key: 'SPREAD', spread: 2 },
  { ...BASE, key: 'SLIPPAGE', slippage: 2 },
  { ...BASE, key: 'COMMISSION', commission: 2 },
  { ...BASE, key: 'LATENCY', executeAfterMs: EXECUTE_LATE_AFTER },
  {
    key: 'ALL',
    spread: 2,
    slippage: 2,
    commission: 2,
    executeAfterMs: EXECUTE_LATE_AFTER,
  },
];

export interface Trade {
  ordinal: number;
  side: 'BUY' | 'SELL';
  quantity: string;
  entryAt: string;
  entryPrice: string;
  exitAt: string;
  exitPrice: string;
  stopLoss: string;
  takeProfit: string;
  exitReason: 'STOP_LOSS' | 'TAKE_PROFIT' | 'END_OF_PERIOD';
  /** Planned loss at the size that was filled. */
  initialRisk: string;
  /** Commission is deducted here. Spread and slippage are already in the prices. */
  netPnl: string;
  /** Net result as a multiple of the initial risk. */
  r: string;
  costs: { commission: string; spread: string; slippage: string };
  /** The deciding bar reached both levels, and the stop was assumed. */
  ambiguous: boolean;
  strategy: string;
  snapshotId: string;
  /** A high-impact release fell on the same UTC day. */
  newsDay: boolean;
}
export interface EquityPoint {
  at: number;
  equity: string;
}
export interface Simulation {
  trades: Trade[];
  /** Marked at the close of every bar. */
  equity: EquityPoint[];
  /** Bars with a position open. */
  exposedBars: number;
  /** Why proposals were not traded, by code. */
  refused: Record<string, number>;
  /** When the drawdown limit halted the account. */
  halts: string[];
  /** Position nights across the 17:00 New York close, times lots. */
  lotNights: string;
}

interface Holding {
  opportunity: Opportunity;
  candidate: Candidate;
  entryAt: number;
  risk: string;
  spread: Decimal;
}

/**
 * Trades one segment from a fresh account. The risk check, the ledger and the broker are the ones
 * paper trading uses. An operator is assumed to review a halt before the next trading day.
 */
export function simulate(input: {
  dataset: Dataset;
  scan: Pick<Scan, 'opportunities'>;
  config: BacktestConfig;
  chooser: Chooser;
  stress: Stress;
  /** Milliseconds; bars closing in (from, to]. */
  from: number;
  to: number;
}): Simulation {
  const { dataset, config, stress, from, to } = input;
  const { instrument } = dataset;
  const { policy, riskTimeZone } = config;
  const terms: PaperTerms = {
    leverage: config.terms.leverage,
    slippagePoints: config.terms.slippagePoints * stress.slippage,
    commissionPerLotPerSide: new Decimal(config.terms.commissionPerLotPerSide)
      .times(stress.commission)
      .toFixed(),
  };
  const policyHash = sha256(JSON.stringify(policy));
  const chosen = new Map(
    input.scan.opportunities.map((o) => [
      o.closeAt,
      { opportunity: o, choice: input.chooser === 'RULE' ? o.rule : o.model },
    ]),
  );
  const bars = dataset.bars.M5.filter((b) => {
    const at = Date.parse(b.closeAt);
    return at > from && at <= to;
  });
  const point = new Decimal(instrument.point);
  const widen = (points: number) => Math.round(points * stress.spread);
  const asked = (bid: string, points: number) =>
    point.times(points).plus(bid).toFixed(instrument.digits);
  const stressed = (q: Quote): Quote => ({
    ...q,
    ask: asked(q.bid, widen(new Decimal(q.ask).minus(q.bid).div(point).toNumber())),
  });
  const marked = (bar: Bar): Quote => ({
    schemaVersion: '1.0',
    id: `bar-${bar.closeAt}`,
    symbol: bar.symbol,
    brokerSymbol: bar.brokerSymbol,
    bid: bar.close,
    ask: asked(bar.close, widen(bar.spreadPoints)),
    brokerAt: bar.closeAt,
    receivedAt: bar.closeAt,
    sequence: 0,
    source: bar.source,
  });

  const broker = new PaperBroker(openPaperAccount(config.startingBalance), instrument, terms);
  const { state } = broker;
  const days = new Map<number, string>();
  const dayOf = (at: number): string => {
    const slot = Math.floor(at / DURATION.M15);
    const day = days.get(slot) ?? tradingDay(at, riskTimeZone);
    days.set(slot, day);
    return day;
  };
  let ledger = newLedger(state.balance, dayOf(from));
  let haltedOn: string | null = null;
  const book: { open: Holding | null } = { open: null };
  const result: Simulation = {
    trades: [],
    equity: [],
    exposedBars: 0,
    refused: {},
    halts: [],
    lotNights: '0',
  };
  let lotNights = new Decimal(0);
  const refuse = (codes: readonly string[]) => {
    for (const code of codes) result.refused[code] = (result.refused[code] ?? 0) + 1;
  };

  /** Books the position once the broker has closed it. */
  const settle = (exitQuote: Quote, ambiguous: boolean, ended = false): void => {
    const { open } = book;
    if (!open || state.positions.length > 0) return;
    const [entry, exit] = state.deals.slice(-2);
    const commission = new Decimal(entry!.commission).plus(exit!.commission);
    const net = new Decimal(exit!.profit).minus(commission);
    const { opportunity, candidate } = open;
    const lots = new Decimal(entry!.quantity).times(instrument.contractSize);
    // A buyer pays the spread on the way in, a seller on the way out.
    const spread =
      candidate.side === 'BUY' ? open.spread : new Decimal(exitQuote.ask).minus(exitQuote.bid);
    // Limit orders fill at their price; everything else slips.
    const slips = exit!.reason === 'TAKE_PROFIT' ? 1 : 2;
    result.trades.push({
      ordinal: result.trades.length + 1,
      side: candidate.side,
      quantity: entry!.quantity,
      entryAt: entry!.filledAt,
      entryPrice: entry!.price,
      exitAt: exit!.filledAt,
      exitPrice: exit!.price,
      stopLoss: candidate.stopLoss,
      takeProfit: candidate.takeProfit,
      exitReason: ended ? 'END_OF_PERIOD' : (exit!.reason as Trade['exitReason']),
      initialRisk: open.risk,
      netPnl: net.toFixed(2),
      r: net.div(open.risk).toFixed(4),
      costs: {
        commission: commission.toFixed(2),
        spread: spread.times(lots).toFixed(2),
        slippage: point.times(terms.slippagePoints).times(slips).times(lots).toFixed(2),
      },
      ambiguous,
      strategy: `${candidate.strategyId}@${candidate.strategyVersion}`,
      snapshotId: candidate.snapshotId,
      newsDay: opportunity.macro.events.some(
        (e) =>
          e.impact === 'HIGH' &&
          e.currency === 'USD' &&
          e.scheduledAt.slice(0, 10) === entry!.filledAt.slice(0, 10),
      ),
    });
    ledger = countClose(ledger, net.toFixed(), Date.parse(exit!.filledAt));
    book.open = null;
  };
  const order = (
    fields: Pick<ApprovedIntent, 'operation' | 'quantity'> & Partial<ApprovedIntent>,
    at: number,
    expiresAt: number,
  ): ApprovedIntent => {
    const id = `replay-order-${state.nextId}-${at}`;
    return parseContract('ApprovedIntent', {
      schemaVersion: '1.0',
      intentId: id,
      idempotencyKey: id,
      mode: 'BACKTEST',
      accountId: 'replay',
      symbol: 'XAUUSD',
      side: null,
      entryMin: null,
      entryMax: null,
      stopLoss: null,
      takeProfit: null,
      snapshotId: null,
      candidateId: null,
      targetOrderId: null,
      targetPositionId: null,
      policyHash,
      stopEpoch: 0,
      approvedAt: iso(at),
      expiresAt: iso(expiresAt),
      ...fields,
    });
  };

  const enter = (closeAt: number, opportunity: Opportunity, choice: Choice): void => {
    if ('wait' in choice) return refuse([`WAIT:${choice.wait}`]);
    const { candidate } = choice;
    const at = closeAt + stress.executeAfterMs;
    const recorded = dataset.quote(closeAt, stress.executeAfterMs);
    if (!recorded) return refuse(['NO_QUOTE']);
    const quote = stressed(recorded);
    const decidedAt = closeAt + EXECUTE_AFTER;
    const account = broker.account(quote);
    ledger = markEquity(ledger, account.equity, dayOf(at));
    const { verdict, reasons, estimate } = preflight({
      now: at,
      runState: haltedOn ? 'HALTED' : 'RUNNING',
      policy,
      ledger,
      // With one position at most, an open one already refuses the entry.
      exposure: {
        openRisk: 0,
        reservedRisk: 0,
        openPositions: state.positions.length,
        pendingOrders: 0,
      },
      account: { currency: instrument.profitCurrency, marginFree: account.marginFree },
      // Proposals exist only for fresh data, and the calendar cannot change within seconds.
      market: { fresh: isMarketOpen(at), newsBlocks: entryBlocks(opportunity.macro) },
      quote,
      maxQuoteAgeMs: config.marketLimits.maxQuoteAgeMs,
      instrument,
      terms,
      candidate,
      decidedAt,
    });
    if (verdict === 'REJECTED') return refuse(reasons);
    const answer = broker.execute(
      order(
        {
          operation: 'OPEN',
          side: candidate.side,
          quantity: estimate!.quantity,
          entryMin: estimate!.entryMin,
          entryMax: estimate!.entryMax,
          stopLoss: candidate.stopLoss,
          takeProfit: candidate.takeProfit,
          snapshotId: candidate.snapshotId,
          candidateId: candidate.candidateId,
        },
        at,
        Math.min(Date.parse(candidate.expiresAt), decidedAt + policy.maxDecisionAgeMs),
      ),
      quote,
      at,
    );
    if (answer.status !== 'FILLED') return refuse(answer.reasons.map((r) => `BROKER:${r}`));
    ledger = countEntry(ledger);
    book.open = {
      opportunity,
      candidate,
      entryAt: at,
      risk: estimate!.loss,
      spread: new Decimal(quote.ask).minus(quote.bid),
    };
  };

  let previousClose = from;
  for (const bar of bars) {
    const closeAt = Date.parse(bar.closeAt);
    const mark = marked(bar);
    const { open } = book;
    if (open) {
      result.exposedBars += 1;
      // The market closes daily at 17:00 New York time, which is when financing is charged.
      if (!isMarketOpen(previousClose) && previousClose > open.entryAt)
        lotNights = lotNights.plus(state.positions[0]!.quantity);
      const { stopLoss, takeProfit, side } = open.candidate;
      const [high, low] =
        side === 'BUY'
          ? [bar.high, bar.low]
          : [bar.high, bar.low].map((p) => asked(p, widen(bar.spreadPoints)));
      const inside = (level: string) =>
        new Decimal(low!).lte(level) && new Decimal(high!).gte(level);
      broker.onBar(
        { ...bar, spreadPoints: widen(bar.spreadPoints) },
        Date.parse(bar.openAt) < open.entryAt,
      );
      settle(mark, inside(stopLoss) && inside(takeProfit));
    }
    previousClose = closeAt;

    const day = dayOf(closeAt);
    ledger = markEquity(ledger, broker.account(mark).equity, day);
    if (haltedOn && day > haltedOn) {
      haltedOn = null;
      ledger = { ...ledger, peakEquity: ledger.equity };
    }
    if (!haltedOn && lossLimits(ledger, policy).includes('DRAWDOWN_LIMIT')) {
      haltedOn = day;
      result.halts.push(bar.closeAt);
    }
    result.equity.push({ at: closeAt, equity: ledger.equity });
    // A trade opened after the last bar could not be followed to its end.
    const offer = closeAt < to ? chosen.get(closeAt) : undefined;
    if (offer) enter(closeAt, offer.opportunity, offer.choice);
  }

  const last = bars.at(-1);
  const left = state.positions[0];
  if (last && left) {
    const at = Date.parse(last.closeAt);
    const mark = marked(last);
    const close = {
      operation: 'CLOSE',
      quantity: left.quantity,
      targetPositionId: left.positionId,
    } as const;
    broker.execute(order(close, at, at + 1000), mark, at);
    settle(mark, false, true);
    result.equity.at(-1)!.equity = state.balance;
  }
  result.lotNights = lotNights.toFixed();
  return result;
}
