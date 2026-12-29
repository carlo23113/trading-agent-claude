import {
  parseContract,
  type ApprovedIntent,
  type Bar,
  type Instrument,
  type Quote,
} from '@xau/contracts';
import { loadFixture } from '@xau/test-fixtures';
import { describe, expect, it } from 'vitest';
import { openPaperAccount, PaperBroker, type PaperFault } from '../../src/index.js';

const instrument = loadFixture('instrument') as Instrument;
const terms = { commissionPerLotPerSide: '3.50', leverage: '20', slippagePoints: 5 };
const NOW = Date.parse('2026-12-01T14:05:10Z');
const quote = (bid: number, seconds = 0): Quote => ({
  ...(loadFixture('quote') as Quote),
  bid: bid.toFixed(2),
  ask: (bid + 0.2).toFixed(2),
  brokerAt: new Date(NOW + seconds * 1000).toISOString(),
});
const open = quote(3999.8);
const intent = (over: object = {}) =>
  parseContract('ApprovedIntent', {
    ...(loadFixture('intent-open') as object),
    ...over,
  }) as ApprovedIntent;
const closing = (over: object = {}) =>
  intent({
    intentId: 'close-1',
    idempotencyKey: 'close-1',
    operation: 'CLOSE',
    quantity: '0.02',
    side: null,
    targetPositionId: 'paper-position-1',
    ...over,
  });
const broker = () => new PaperBroker(openPaperAccount('10000'), instrument, terms);
const opened = (fault?: PaperFault, over: object = {}) => {
  const b = broker();
  b.execute(intent(over), open, NOW, fault);
  return b;
};
const bar = (over: Partial<Bar>) =>
  ({
    ...(loadFixture('bars') as Bar[])[0]!,
    spreadPoints: 20,
    open: '4000.00',
    high: '4001.00',
    low: '3999.00',
    close: '4000.00',
    ...over,
  }) as Bar;
const last = (b: PaperBroker) => b.state.deals.at(-1)!;

describe('entries', () => {
  it('fills at the ask plus slippage and charges commission', () => {
    const b = opened();
    expect(b.state.positions[0]).toMatchObject({ averageEntry: '4000.05', stopLoss: '3990.00' });
    expect(b.state.balance).toBe('9999.93');
    // Closing at the bid: 0.25 on two micro lots.
    expect(b.account(open).equity).toBe('9999.43');
  });
  it('changes nothing for a repeated request, and refuses a changed one', () => {
    const b = broker();
    const first = b.execute(intent(), open, NOW);
    expect(b.execute(intent(), quote(3950), NOW + 1e9)).toEqual(first);
    expect(b.execute(intent({ quantity: '0.03' }), open, NOW).reasons).toEqual([
      'IDEMPOTENCY_KEY_REUSED',
    ]);
    expect(b.state.deals).toHaveLength(1);
  });
  it.each<[string, object, Quote, number, PaperFault | undefined, string]>([
    [
      'slippage beyond the envelope',
      { entryMax: '4000.04' },
      open,
      NOW,
      undefined,
      'PRICE_OUTSIDE_ENVELOPE',
    ],
    ['off-step volume', { quantity: '0.015' }, open, NOW, undefined, 'INVALID_VOLUME'],
    ['not enough money', { quantity: '1' }, open, NOW, undefined, 'NO_MONEY'],
    ['expired', {}, open, Date.parse('2026-12-01T14:05:32Z'), undefined, 'INTENT_EXPIRED'],
    ['broker refusal', {}, open, NOW, 'REJECT', 'BROKER_REJECTED'],
    [
      'cancel, which nothing needs yet',
      { operation: 'CANCEL', targetOrderId: 'x' },
      open,
      NOW,
      undefined,
      'OPERATION_NOT_SUPPORTED',
    ],
  ])('refuses %s without a trade', (_l, over, q, now, fault, reason) => {
    const b = broker();
    expect(b.execute(intent(over), q, now, fault)).toMatchObject({
      status: 'REJECTED',
      reasons: [reason],
    });
    expect(b.state).toMatchObject({ balance: '10000.00', positions: [], deals: [] });
  });
  it('can hide a fill, or lose a request, and tells which on asking', () => {
    const hidden = opened('LOST_REPLY');
    expect(hidden.state.positions).toHaveLength(1);
    expect(hidden.find('idem-1')).toMatchObject({ status: 'FILLED' });
    const lost = opened('LOST_REQUEST');
    expect(lost.state.positions).toEqual([]);
    expect(lost.find('idem-1')).toBeNull();
  });
  it('fills part and cancels the rest', () => {
    const b = opened('PARTIAL');
    expect(b.find('idem-1')).toMatchObject({ status: 'PARTIAL', filledQuantity: '0.01' });
    expect(b.state.orders[0]!.state).toBe('CANCELLED');
  });
});

describe('exits', () => {
  it('fills a stop at the gapped price, not at the stop', () => {
    const b = opened();
    b.onQuote(quote(3980, 1));
    expect(last(b)).toMatchObject({ reason: 'STOP_LOSS', price: '3979.95', profit: '-40.20' });
    expect(b.state.balance).toBe('9959.66');
  });
  it('fills a target at the target, never better', () => {
    const b = opened();
    b.onQuote(quote(4050, 1));
    expect(last(b)).toMatchObject({ reason: 'TAKE_PROFIT', price: '4030.00' });
  });
  it('closes a sell on the ask', () => {
    const b = opened(undefined, {
      side: 'SELL',
      stopLoss: '4010.00',
      takeProfit: '3970.00',
      entryMin: '3999.70',
    });
    b.onQuote(quote(4009.79, 1));
    expect(b.state.positions).toHaveLength(1);
    b.onQuote(quote(4009.8, 2));
    expect(last(b)).toMatchObject({ reason: 'STOP_LOSS', price: '4010.05' });
  });
  it('ignores a quote it has already seen', () => {
    const b = opened();
    b.onQuote(quote(4000, 5));
    b.onQuote(quote(3900, 5));
    expect(b.state.positions).toHaveLength(1);
  });
  it('assumes the stop when a missed bar reached both levels', () => {
    const b = opened();
    b.onBar(bar({ high: '4100.00', low: '3900.00' }));
    expect(last(b)).toMatchObject({ reason: 'STOP_LOSS', price: '3989.95' });
  });
  it('uses the open when a missed bar started beyond the stop', () => {
    const b = opened();
    b.onBar(bar({ open: '3985.00', high: '3986.00', low: '3980.00' }));
    expect(last(b).price).toBe('3984.95');
  });
  it('closes no more than is open, and never reverses', () => {
    const b = opened();
    expect(b.execute(closing({ quantity: '5' }), open, NOW)).toMatchObject({
      status: 'FILLED',
      filledQuantity: '0.02',
    });
    expect(b.execute(closing({ idempotencyKey: 'close-2' }), open, NOW).reasons).toEqual([
      'POSITION_NOT_FOUND',
    ]);
    expect(b.state.positions).toEqual([]);
  });
  it('accounts for every cent of the balance in its deals', () => {
    const b = opened();
    b.onQuote(quote(3985.33, 1));
    const net = b.state.deals.reduce((sum, d) => sum + Number(d.profit) - Number(d.commission), 0);
    expect((10000 + net).toFixed(2)).toBe(b.state.balance);
  });
});

describe('protection', () => {
  const protect = (over: object = {}) =>
    intent({
      intentId: 'p',
      idempotencyKey: 'p',
      operation: 'MODIFY_PROTECTION',
      targetPositionId: 'paper-position-1',
      ...over,
    });
  it('repairs a missing stop', () => {
    const b = opened('NO_PROTECTION');
    expect(b.state.positions[0]!.stopLoss).toBeNull();
    expect(b.execute(protect(), open, NOW).status).toBe('FILLED');
    expect(b.state.positions[0]).toMatchObject({ stopLoss: '3990.00', takeProfit: '4030.00' });
  });
  it('refuses to widen a stop or place it through the market', () => {
    const b = opened();
    expect(b.execute(protect({ stopLoss: '3980.00' }), open, NOW).reasons).toEqual([
      'STOP_WIDENING',
    ]);
    expect(b.execute(protect({ idempotencyKey: 'q' }), quote(3985), NOW).reasons).toEqual([
      'INVALID_STOPS',
    ]);
  });
});
