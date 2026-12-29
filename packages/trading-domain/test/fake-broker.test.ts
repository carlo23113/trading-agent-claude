import { parseContract } from '@xau/contracts';
import { loadFixture } from '@xau/test-fixtures';
import { describe, expect, it } from 'vitest';
import { FakeBroker, initialControlState, type FakeBrokerOptions } from '../src/index.js';

const broker = (over: Partial<FakeBrokerOptions> = {}) =>
  new FakeBroker({
    account: loadFixture('account-simulated'),
    instrument: loadFixture('instrument'),
    quote: loadFixture('quote'),
    bars: loadFixture('bars') as unknown[],
    control: () => ({ ...initialControlState('sim-account-1', 'PAPER'), runState: 'RUNNING' }),
    now: () => new Date('2026-12-01T14:05:10Z'),
    isKnownSnapshot: (id) => id === 'snapshot-1',
    ...over,
  });
const intent = (over: object = {}) =>
  parseContract('ApprovedIntent', { ...(loadFixture('intent-open') as object), ...over });

describe('refusals never write', () => {
  it('cannot be built around a real account', () => {
    expect(() => broker({ account: loadFixture('account-real') })).toThrow('REAL_ACCOUNT_REFUSED');
  });
  it('cannot be built around a demo broker account either', () => {
    const demo = {
      ...(loadFixture('account-simulated') as object),
      mode: 'DEMO',
      brokerTradeMode: 'DEMO',
      source: 'DEMO_BROKER',
    };
    expect(() => broker({ account: demo })).toThrow('ACCOUNT_IDENTITY_MISMATCH');
  });
  it.each<[string, object, Partial<FakeBrokerOptions>, string]>([
    [
      'paused',
      {},
      { control: () => initialControlState('sim-account-1', 'PAPER') },
      'ENTRIES_NOT_ACTIVE',
    ],
    ['expired', {}, { now: () => new Date('2026-12-01T15:00:00Z') }, 'INTENT_EXPIRED'],
    ['mode mismatch', { mode: 'DEMO' }, {}, 'MODE_MISMATCH'],
    ['unknown snapshot', { snapshotId: 'nope' }, {}, 'UNKNOWN_SNAPSHOT'],
    ['off-step volume', { quantity: '0.015' }, {}, 'INVALID_VOLUME'],
    ['price drift', { entryMax: '4000.05' }, {}, 'PRICE_OUTSIDE_ENVELOPE'],
    [
      'unsupported close',
      { operation: 'CLOSE', targetPositionId: 'p' },
      {},
      'OPERATION_NOT_SUPPORTED',
    ],
  ])('%s', async (_label, change, options, reason) => {
    const b = broker(options);
    const result = await b.execute(intent(change));
    expect(result).toMatchObject({ status: 'REJECTED', reasons: [reason] });
    expect(b.writeCount).toBe(0);
    expect(await b.getPositions()).toEqual([]);
  });
});

describe('scripted outcomes', () => {
  it('fills a BUY at the ask with protection attached', async () => {
    const b = broker();
    expect((await b.execute(intent())).status).toBe('FILLED');
    expect(await b.getPositions()).toMatchObject([
      { averageEntry: '4000.10', stopLoss: '3990.00', takeProfit: '4030.00' },
    ]);
  });
  it('treats a partial fill as real exposure', async () => {
    const b = broker({ outcomes: ['PARTIAL'] });
    expect(await b.execute(intent())).toMatchObject({ status: 'PARTIAL', filledQuantity: '0.01' });
    expect(await b.getPositions()).toMatchObject([{ quantity: '0.01' }]);
  });
  it('returns the recorded outcome for a duplicate, without a second fill', async () => {
    const b = broker();
    expect(await b.execute(intent())).toEqual(await b.execute(intent()));
    expect(b.writeCount).toBe(1);
  });
  it('rejects a reused key carrying a different request', async () => {
    const b = broker();
    await b.execute(intent());
    expect(await b.execute(intent({ quantity: '0.03' }))).toMatchObject({
      status: 'REJECTED',
      reasons: ['IDEMPOTENCY_KEY_REUSED'],
    });
    expect(b.writeCount).toBe(1);
  });
  it('reports UNKNOWN after a hidden fill and does not fill again on retry', async () => {
    const b = broker({ outcomes: ['TIMEOUT_AFTER_FILL'] });
    expect((await b.execute(intent())).status).toBe('UNKNOWN');
    expect((await b.execute(intent())).status).toBe('UNKNOWN');
    expect(b.writeCount).toBe(1);
    expect(await b.getOrders()).toMatchObject([{ intentId: 'intent-1', state: 'FILLED' }]);
  });
});

describe('reads', () => {
  it('hides bars that were not yet available', async () => {
    const b = broker({ now: () => new Date('2026-12-01T14:04:59Z') });
    const bars = await b.getBars('XAUUSD', 'M5', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z');
    expect(bars).toHaveLength(2);
  });
  it('computes exact loss for both sides', async () => {
    const request = { symbol: 'XAUUSD', quantity: '0.02', entry: '4000.10', exit: '3990.00' };
    expect(await broker().calculateLoss({ ...request, side: 'BUY' })).toEqual({
      amount: '20.20',
      currency: 'USD',
    });
    expect((await broker().calculateLoss({ ...request, side: 'SELL' })).amount).toBe('0.00');
  });
  it('rejects symbols outside the allowlist', async () => {
    await expect(broker().getQuote('EURUSD')).rejects.toThrow('allowlisted');
  });
});
