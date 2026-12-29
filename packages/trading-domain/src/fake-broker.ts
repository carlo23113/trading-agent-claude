import {
  parseContract,
  type AccountSnapshot,
  type ApprovedIntent,
  type Bar,
  type Instrument,
  type Quote,
} from '@xau/contracts';
import { Decimal } from 'decimal.js';
import type {
  BrokerAdapter,
  BrokerDeal,
  BrokerOrder,
  BrokerPosition,
  CheckResult,
  ExecutionResult,
  LossEstimateRequest,
  MarginEstimateRequest,
  Money,
} from './broker.js';
import type { Timeframe } from './market/time.js';
import { accountRefusals, authorizeIntent, type ControlState } from './guard.js';

export type FakeOutcome = 'FILL' | 'PARTIAL' | 'REJECT' | 'TIMEOUT_AFTER_FILL' | 'TIMEOUT_NO_FILL';

export interface FakeBrokerOptions {
  account: unknown;
  instrument: unknown;
  quote: unknown;
  bars?: unknown[];
  control: () => ControlState;
  now: () => Date;
  isKnownSnapshot: (snapshotId: string) => boolean;
  /** Consumed one per new intent; FILL once exhausted. */
  outcomes?: FakeOutcome[];
  /** Synthetic margin assumption. Real adapters must ask the broker. */
  leverage?: number;
}

/**
 * In-memory broker for tests. It has no network code and refuses to be constructed around an
 * account that is not simulated. Only OPEN is modelled in Phase 0; other operations are
 * rejected rather than pretended.
 */
export class FakeBroker implements BrokerAdapter {
  private readonly account: AccountSnapshot;
  private readonly instrument: Instrument;
  private readonly quote: Quote;
  private readonly bars: Bar[];
  private readonly outcomes: FakeOutcome[];
  private readonly journal = new Map<string, { request: string; result: ExecutionResult }>();
  private readonly positions: BrokerPosition[] = [];
  private readonly orders: BrokerOrder[] = [];
  private readonly deals: BrokerDeal[] = [];

  constructor(private readonly options: FakeBrokerOptions) {
    this.account = parseContract('AccountSnapshot', options.account);
    const refusals = accountRefusals(this.account);
    if (this.account.source !== 'SIMULATED' && refusals.length === 0)
      refusals.push('ACCOUNT_IDENTITY_MISMATCH');
    if (refusals.length > 0) throw new Error(`FakeBroker refused account: ${refusals.join(', ')}`);
    this.instrument = parseContract('Instrument', options.instrument);
    this.quote = parseContract('Quote', options.quote);
    this.bars = (options.bars ?? []).map((b) => parseContract('Bar', b));
    this.outcomes = [...(options.outcomes ?? [])];
  }

  /** Number of times exposure was changed. Tests assert this is zero after a refusal. */
  get writeCount(): number {
    return this.deals.length;
  }

  async getAccount(): Promise<AccountSnapshot> {
    return structuredClone(this.account);
  }
  async getInstrument(symbol: string): Promise<Instrument> {
    this.assertSymbol(symbol);
    return structuredClone(this.instrument);
  }
  async getQuote(symbol: string): Promise<Quote> {
    this.assertSymbol(symbol);
    return structuredClone(this.quote);
  }
  async getBars(symbol: string, tf: Timeframe, fromUtc: string, toUtc: string): Promise<Bar[]> {
    this.assertSymbol(symbol);
    const [from, to, now] = [Date.parse(fromUtc), Date.parse(toUtc), this.options.now().getTime()];
    return structuredClone(
      this.bars.filter(
        (b) =>
          b.timeframe === tf &&
          b.closed &&
          Date.parse(b.availableAt) <= now &&
          Date.parse(b.openAt) >= from &&
          Date.parse(b.openAt) < to,
      ),
    );
  }
  async getPositions(): Promise<BrokerPosition[]> {
    return structuredClone(this.positions);
  }
  async getOrders(): Promise<BrokerOrder[]> {
    return structuredClone(this.orders);
  }
  async getDeals(sinceUtc: string): Promise<BrokerDeal[]> {
    const since = Date.parse(sinceUtc);
    return structuredClone(this.deals.filter((d) => Date.parse(d.filledAt) >= since));
  }

  /** Positive amount = loss; a favourable exit yields zero. */
  async calculateLoss(r: LossEstimateRequest): Promise<Money> {
    this.assertSymbol(r.symbol);
    const move = new Decimal(r.exit).minus(r.entry).times(r.side === 'BUY' ? -1 : 1);
    const loss = Decimal.max(0, move)
      .div(this.instrument.tickSize)
      .times(this.instrument.tickValue)
      .times(r.quantity);
    return { amount: loss.toFixed(2, Decimal.ROUND_UP), currency: this.account.currency };
  }
  async calculateMargin(r: MarginEstimateRequest): Promise<Money> {
    this.assertSymbol(r.symbol);
    const margin = new Decimal(r.price)
      .times(this.instrument.contractSize)
      .times(r.quantity)
      .div(this.options.leverage ?? 20);
    return { amount: margin.toFixed(2, Decimal.ROUND_UP), currency: this.account.currency };
  }

  async check(intent: ApprovedIntent): Promise<CheckResult> {
    const reasons = this.refusals(intent);
    return { ok: reasons.length === 0, reasons };
  }

  async execute(intent: ApprovedIntent): Promise<ExecutionResult> {
    // Duplicates are answered from the journal before anything else, including expiry.
    const request = JSON.stringify(intent, Object.keys(intent).sort());
    const previous = this.journal.get(intent.idempotencyKey);
    if (previous) {
      return previous.request === request
        ? structuredClone(previous.result)
        : this.rejected(intent, ['IDEMPOTENCY_KEY_REUSED']);
    }

    const reasons = this.refusals(intent);
    // A refused intent never reached the "broker", so it is not journalled.
    if (reasons.length > 0) return this.rejected(intent, reasons);

    const result = this.simulate(intent, this.outcomes.shift() ?? 'FILL');
    this.journal.set(intent.idempotencyKey, { request, result });
    return structuredClone(result);
  }

  private refusals(intent: ApprovedIntent): string[] {
    const verdict = authorizeIntent(intent, {
      account: this.account,
      control: this.options.control(),
      now: this.options.now(),
      isKnownSnapshot: this.options.isKnownSnapshot,
    });
    if (!verdict.allowed) return verdict.reasons;
    if (intent.operation !== 'OPEN') return ['OPERATION_NOT_SUPPORTED'];

    const reasons: string[] = [];
    const quantity = new Decimal(intent.quantity!);
    const { volumeMin, volumeMax, volumeStep } = this.instrument;
    if (
      quantity.lt(volumeMin) ||
      quantity.gt(volumeMax) ||
      !quantity.minus(volumeMin).mod(volumeStep).isZero()
    )
      reasons.push('INVALID_VOLUME');
    const price = new Decimal(this.executable(intent));
    if (price.lt(intent.entryMin!) || price.gt(intent.entryMax!))
      reasons.push('PRICE_OUTSIDE_ENVELOPE');
    return reasons;
  }

  private simulate(intent: ApprovedIntent, outcome: FakeOutcome): ExecutionResult {
    if (outcome === 'REJECT') return this.rejected(intent, ['BROKER_REJECTED']);
    const unknown: ExecutionResult = {
      intentId: intent.intentId,
      status: 'UNKNOWN',
      filledQuantity: '0',
      orderId: null,
      reasons: ['TIMEOUT'],
    };
    if (outcome === 'TIMEOUT_NO_FILL') return unknown;

    const requested = new Decimal(intent.quantity!);
    const { volumeMin, volumeStep } = this.instrument;
    const half = requested.div(2).div(volumeStep).floor().times(volumeStep);
    const partial = outcome === 'PARTIAL';
    if (partial && half.lt(volumeMin))
      throw new Error('PARTIAL needs a quantity of at least twice the minimum volume');
    const filled = (partial ? half : requested).toFixed();

    const n = this.orders.length + 1;
    const [orderId, positionId] = [`fake-order-${n}`, `fake-position-${n}`];
    const price = this.executable(intent);
    const status = partial ? 'PARTIAL' : 'FILLED';
    this.orders.push({
      orderId,
      intentId: intent.intentId,
      requestedQuantity: intent.quantity!,
      filledQuantity: filled,
      state: status,
    });
    this.deals.push({
      dealId: `fake-deal-${n}`,
      orderId,
      positionId,
      side: intent.side!,
      quantity: filled,
      price,
      filledAt: this.options.now().toISOString(),
    });
    this.positions.push({
      positionId,
      symbol: intent.symbol,
      side: intent.side!,
      quantity: filled,
      averageEntry: price,
      stopLoss: intent.stopLoss,
      takeProfit: intent.takeProfit,
    });
    // The exposure exists, but the caller is not told: this is the case reconciliation is for.
    if (outcome === 'TIMEOUT_AFTER_FILL') return unknown;
    return { intentId: intent.intentId, status, filledQuantity: filled, orderId, reasons: [] };
  }

  private executable(intent: ApprovedIntent): string {
    return intent.side === 'BUY' ? this.quote.ask : this.quote.bid;
  }
  private rejected(intent: ApprovedIntent, reasons: string[]): ExecutionResult {
    return {
      intentId: intent.intentId,
      status: 'REJECTED',
      filledQuantity: '0',
      orderId: null,
      reasons,
    };
  }
  private assertSymbol(symbol: string): void {
    if (symbol !== this.instrument.symbol) throw new Error(`Symbol not allowlisted: ${symbol}`);
  }
}
