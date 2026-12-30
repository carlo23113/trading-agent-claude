import type { ApprovedIntent, Bar, Instrument, Quote } from '@xau/contracts';
import { Decimal } from 'decimal.js';
import type { BrokerOrder, BrokerPosition, ExecutionResult } from './broker.js';
import { profit, type BrokerTerms } from './risk/preflight.js';

export interface PaperTerms extends BrokerTerms {
  /** Every market fill is this much worse than the quote. */
  slippagePoints: number;
}
export type ExitReason = 'STOP_LOSS' | 'TAKE_PROFIT' | 'CLOSED';
export interface PaperPosition extends BrokerPosition {
  intentId: string;
}
export interface PaperDeal {
  dealId: string;
  positionId: string;
  intentId: string | null;
  direction: 'IN' | 'OUT';
  quantity: string;
  price: string;
  profit: string;
  commission: string;
  reason: 'ENTRY' | ExitReason;
  filledAt: string;
}
/** Everything the simulated broker remembers. Plain JSON, so it can be stored as it is. */
export interface PaperState {
  balance: string;
  nextId: number;
  /** Prices up to here have been applied to open positions. */
  pricedAt: string | null;
  positions: PaperPosition[];
  orders: BrokerOrder[];
  deals: PaperDeal[];
  /** Answers by idempotency key, so a repeated request changes nothing. */
  journal: Record<string, { request: string; result: ExecutionResult }>;
}
/** Misbehaviour a real broker can show. Tests and drills only. */
export type PaperFault = 'REJECT' | 'PARTIAL' | 'LOST_REQUEST' | 'LOST_REPLY' | 'NO_PROTECTION';

export const openPaperAccount = (balance: string): PaperState => ({
  balance: new Decimal(balance).toFixed(2),
  nextId: 1,
  pricedAt: null,
  positions: [],
  orders: [],
  deals: [],
  journal: {},
});

/**
 * A broker made of arithmetic. It changes the state it is given and touches nothing else: there
 * is no network, terminal or credential here, and no way to reach one.
 */
export class PaperBroker {
  constructor(
    readonly state: PaperState,
    private readonly instrument: Instrument,
    private readonly terms: PaperTerms,
  ) {}

  /** Closes positions whose stop or target this quote reaches. A stop fills at the worse price. */
  onQuote(quote: Quote): void {
    if (this.state.pricedAt !== null && quote.brokerAt <= this.state.pricedAt) return;
    for (const p of [...this.state.positions]) {
      const buy = p.side === 'BUY';
      const price = new Decimal(buy ? quote.bid : quote.ask);
      const beyond = (level: string, up: boolean) => (up ? price.gte(level) : price.lte(level));
      if (p.stopLoss !== null && beyond(p.stopLoss, !buy))
        this.close(p, p.quantity, this.worse(price, buy), 'STOP_LOSS', quote.brokerAt, null);
      else if (p.takeProfit !== null && beyond(p.takeProfit, buy))
        this.close(p, p.quantity, new Decimal(p.takeProfit), 'TAKE_PROFIT', quote.brokerAt, null);
    }
    this.state.pricedAt = quote.brokerAt;
  }

  /**
   * Catches up over a time without quotes. If a bar reached both levels, the stop is assumed.
   * `stopOnly` is for a bar that began before the position did: its extremes may be older than the
   * entry, so a loss is believed and a win is not.
   */
  onBar(bar: Bar, stopOnly = false): void {
    const spread = new Decimal(this.instrument.point).times(bar.spreadPoints);
    for (const p of [...this.state.positions]) {
      const buy = p.side === 'BUY';
      // Bars hold bid prices; a sell closes at the ask.
      const at = (price: string) => (buy ? new Decimal(price) : spread.plus(price));
      const [open, high, low] = [at(bar.open), at(bar.high), at(bar.low)];
      if (p.stopLoss !== null && (buy ? low.lte(p.stopLoss) : high.gte(p.stopLoss))) {
        const level = buy ? Decimal.min(open, p.stopLoss) : Decimal.max(open, p.stopLoss);
        this.close(p, p.quantity, this.worse(level, buy), 'STOP_LOSS', bar.closeAt, null);
      } else if (
        !stopOnly &&
        p.takeProfit !== null &&
        (buy ? high.gte(p.takeProfit) : low.lte(p.takeProfit))
      )
        this.close(p, p.quantity, new Decimal(p.takeProfit), 'TAKE_PROFIT', bar.closeAt, null);
    }
    this.state.pricedAt = bar.closeAt;
  }

  execute(intent: ApprovedIntent, quote: Quote, now: number, fault?: PaperFault): ExecutionResult {
    // Repeats are answered before anything else, even once expired.
    const request = JSON.stringify(intent, Object.keys(intent).sort());
    const known = this.state.journal[intent.idempotencyKey];
    if (known)
      return known.request === request
        ? structuredClone(known.result)
        : this.result(intent, 'REJECTED', '0', null, ['IDEMPOTENCY_KEY_REUSED']);
    if (fault === 'LOST_REQUEST') return this.result(intent, 'UNKNOWN', '0', null, ['TIMEOUT']);

    const result =
      fault === 'REJECT'
        ? this.rejected(intent, 'BROKER_REJECTED')
        : this.perform(intent, quote, now, fault);
    this.state.journal[intent.idempotencyKey] = { request, result };
    if (fault === 'LOST_REPLY') return this.result(intent, 'UNKNOWN', '0', null, ['TIMEOUT']);
    return structuredClone(result);
  }

  /** What happened to an intent, or null if it never arrived. */
  find(idempotencyKey: string): ExecutionResult | null {
    return structuredClone(this.state.journal[idempotencyKey]?.result ?? null);
  }

  /** Balance plus open profit at the closing side of this quote. */
  account(quote: Quote): {
    balance: string;
    equity: string;
    marginUsed: string;
    marginFree: string;
  } {
    let equity = new Decimal(this.state.balance);
    let margin = new Decimal(0);
    for (const p of this.state.positions) {
      const exit = p.side === 'BUY' ? quote.bid : quote.ask;
      equity = equity.plus(profit(this.instrument, p.side, p.quantity, p.averageEntry, exit));
      margin = margin.plus(
        new Decimal(p.averageEntry)
          .times(this.instrument.contractSize)
          .times(p.quantity)
          .div(this.terms.leverage),
      );
    }
    return {
      balance: this.state.balance,
      equity: equity.toFixed(2),
      marginUsed: margin.toFixed(2),
      marginFree: equity.minus(margin).toFixed(2),
    };
  }

  private perform(
    intent: ApprovedIntent,
    quote: Quote,
    now: number,
    fault?: PaperFault,
  ): ExecutionResult {
    if (now >= Date.parse(intent.expiresAt)) return this.rejected(intent, 'INTENT_EXPIRED');
    switch (intent.operation) {
      case 'OPEN':
        return this.open(intent, quote, now, fault);
      case 'CLOSE': {
        const p = this.state.positions.find((x) => x.positionId === intent.targetPositionId);
        // The stop may have closed it first. Never trade the other way instead.
        if (!p) return this.rejected(intent, 'POSITION_NOT_FOUND');
        const buy = p.side === 'BUY';
        const price = this.worse(new Decimal(buy ? quote.bid : quote.ask), buy);
        const quantity = Decimal.min(p.quantity, intent.quantity!).toFixed();
        this.close(p, quantity, price, 'CLOSED', new Date(now).toISOString(), intent.intentId);
        return this.filled(intent, quantity, quantity);
      }
      case 'MODIFY_PROTECTION': {
        const p = this.state.positions.find((x) => x.positionId === intent.targetPositionId);
        if (!p) return this.rejected(intent, 'POSITION_NOT_FOUND');
        const buy = p.side === 'BUY';
        const price = new Decimal(buy ? quote.bid : quote.ask);
        const room = new Decimal(this.instrument.point).times(this.instrument.stopsLevelPoints);
        const [below, above] = buy
          ? [intent.stopLoss!, intent.takeProfit!]
          : [intent.takeProfit!, intent.stopLoss!];
        if (price.minus(below).lt(room) || new Decimal(above).minus(price).lt(room))
          return this.rejected(intent, 'INVALID_STOPS');
        const widens =
          p.stopLoss !== null &&
          (buy
            ? new Decimal(intent.stopLoss!).lt(p.stopLoss)
            : new Decimal(intent.stopLoss!).gt(p.stopLoss));
        if (widens) return this.rejected(intent, 'STOP_WIDENING');
        Object.assign(p, { stopLoss: intent.stopLoss, takeProfit: intent.takeProfit });
        return this.filled(intent, p.quantity, p.quantity);
      }
      default:
        return this.rejected(intent, 'OPERATION_NOT_SUPPORTED');
    }
  }

  private open(
    intent: ApprovedIntent,
    quote: Quote,
    now: number,
    fault?: PaperFault,
  ): ExecutionResult {
    const { volumeMin, volumeMax, volumeStep, digits } = this.instrument;
    const buy = intent.side === 'BUY';
    const quantity = new Decimal(intent.quantity!);
    if (
      quantity.lt(volumeMin) ||
      quantity.gt(volumeMax) ||
      !quantity.minus(volumeMin).mod(volumeStep).isZero()
    )
      return this.rejected(intent, 'INVALID_VOLUME');
    // Entering is the reverse of closing, so slippage goes the other way.
    const price = this.worse(new Decimal(buy ? quote.ask : quote.bid), !buy);
    if (price.lt(intent.entryMin!) || price.gt(intent.entryMax!))
      return this.rejected(intent, 'PRICE_OUTSIDE_ENVELOPE');
    const margin = price
      .times(this.instrument.contractSize)
      .times(quantity)
      .div(this.terms.leverage);
    if (margin.gt(this.account(quote).marginFree)) return this.rejected(intent, 'NO_MONEY');

    const half = quantity.div(2).div(volumeStep).floor().times(volumeStep);
    const filled = (fault === 'PARTIAL' && half.gte(volumeMin) ? half : quantity).toFixed();
    const positionId = `paper-position-${this.state.nextId}`;
    // Earlier prices say nothing about a position that did not exist yet.
    if (this.state.positions.length === 0) this.state.pricedAt = quote.brokerAt;
    const guarded = fault !== 'NO_PROTECTION';
    this.state.positions.push({
      positionId,
      intentId: intent.intentId,
      symbol: intent.symbol,
      side: intent.side!,
      quantity: filled,
      averageEntry: price.toFixed(digits),
      stopLoss: guarded ? intent.stopLoss : null,
      takeProfit: guarded ? intent.takeProfit : null,
    });
    this.deal({
      positionId,
      intentId: intent.intentId,
      direction: 'IN',
      quantity: filled,
      price: price.toFixed(digits),
      profit: '0.00',
      reason: 'ENTRY',
      filledAt: new Date(now).toISOString(),
    });
    return this.filled(intent, intent.quantity!, filled);
  }

  private close(
    p: PaperPosition,
    quantity: string,
    price: Decimal,
    reason: ExitReason,
    filledAt: string,
    intentId: string | null,
  ): void {
    const gain = profit(this.instrument, p.side, quantity, p.averageEntry, price);
    this.deal({
      positionId: p.positionId,
      intentId,
      direction: 'OUT',
      quantity,
      price: price.toFixed(this.instrument.digits),
      profit: gain.toFixed(2),
      reason,
      filledAt,
    });
    const rest = new Decimal(p.quantity).minus(quantity);
    if (rest.gt(0)) p.quantity = rest.toFixed();
    else this.state.positions.splice(this.state.positions.indexOf(p), 1);
  }
  private deal(deal: Omit<PaperDeal, 'dealId' | 'commission'>): void {
    const commission = new Decimal(this.terms.commissionPerLotPerSide)
      .times(deal.quantity)
      .toFixed(2, Decimal.ROUND_UP);
    this.state.deals.push({ ...deal, commission, dealId: `paper-deal-${this.state.nextId++}` });
    this.state.balance = new Decimal(this.state.balance)
      .plus(deal.profit)
      .minus(commission)
      .toFixed(2);
  }
  /** Slippage against whoever is selling (`down`) or buying. */
  private worse(price: Decimal, down: boolean): Decimal {
    const slip = new Decimal(this.instrument.point).times(this.terms.slippagePoints);
    return down ? price.minus(slip) : price.plus(slip);
  }

  private filled(intent: ApprovedIntent, requested: string, filled: string): ExecutionResult {
    const orderId = `paper-order-${this.state.nextId++}`;
    const partial = new Decimal(filled).lt(requested);
    // Immediate-or-cancel: what did not fill at once is cancelled, never left working.
    this.state.orders.push({
      orderId,
      intentId: intent.intentId,
      requestedQuantity: requested,
      filledQuantity: filled,
      state: partial ? 'CANCELLED' : 'FILLED',
    });
    return this.result(intent, partial ? 'PARTIAL' : 'FILLED', filled, orderId, []);
  }
  private rejected(intent: ApprovedIntent, reason: string): ExecutionResult {
    return this.result(intent, 'REJECTED', '0', null, [reason]);
  }
  private result(
    { intentId }: ApprovedIntent,
    status: ExecutionResult['status'],
    filledQuantity: string,
    orderId: string | null,
    reasons: string[],
  ): ExecutionResult {
    return { intentId, status, filledQuantity, orderId, reasons };
  }
}
