import { parseContract } from '@xau/contracts';
import { loadFixture } from '@xau/test-fixtures';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  accountRefusals,
  authorizeIntent,
  initialControlState,
  type GuardContext,
} from '../src/index.js';

const intent = (over: object = {}) => ({ ...(loadFixture('intent-open') as object), ...over });
const context = (over: Partial<GuardContext> = {}): GuardContext => ({
  account: parseContract('AccountSnapshot', loadFixture('account-simulated')),
  control: { ...initialControlState('sim-account-1', 'PAPER'), runState: 'RUNNING' },
  now: new Date('2026-12-01T14:05:10Z'),
  isKnownSnapshot: (id) => id === 'snapshot-1',
  ...over,
});
const running = context().control;
const closing = {
  operation: 'CLOSE',
  targetPositionId: 'p-1',
  snapshotId: null,
  candidateId: null,
};

describe('authorizeIntent', () => {
  it('allows a valid simulated entry once an operator has started it', () => {
    expect(authorizeIntent(intent(), context())).toMatchObject({ allowed: true });
  });

  it('starts paused, so the same entry is refused by default', () => {
    const control = initialControlState('sim-account-1', 'PAPER');
    expect(authorizeIntent(intent(), context({ control }))).toEqual({
      allowed: false,
      reasons: ['ENTRIES_NOT_ACTIVE'],
    });
  });

  it.each([
    ['mode mismatch', intent({ mode: 'DEMO' }), {}, 'MODE_MISMATCH'],
    ['LIVE mode', intent({ mode: 'LIVE' }), {}, 'INVALID_INTENT'],
    ['unknown snapshot', intent({ snapshotId: 'nope' }), {}, 'UNKNOWN_SNAPSHOT'],
    ['another account', intent({ accountId: 'other' }), {}, 'ACCOUNT_MISMATCH'],
    ['expiry boundary', intent(), { now: new Date('2026-12-01T14:05:32Z') }, 'INTENT_EXPIRED'],
    ['clock behind', intent(), { now: new Date('2026-12-01T14:05:01Z') }, 'INTENT_NOT_YET_VALID'],
    ['halted', intent(), { control: { ...running, runState: 'HALTED' } }, 'ENTRIES_NOT_ACTIVE'],
    ['stale epoch', intent(), { control: { ...running, stopEpoch: 1 } }, 'STALE_STOP_EPOCH'],
  ] as const)('refuses %s', (_label, value, over, reason) => {
    const result = authorizeIntent(value, context(over as Partial<GuardContext>));
    expect(result).toMatchObject({ allowed: false, reasons: expect.arrayContaining([reason]) });
  });

  it('refuses a real account for every operation, including closes', () => {
    const account = parseContract('AccountSnapshot', loadFixture('account-real'));
    for (const value of [intent(), intent(closing)])
      expect(authorizeIntent(value, context({ account }))).toMatchObject({
        allowed: false,
        reasons: expect.arrayContaining(['REAL_ACCOUNT_REFUSED']),
      });
  });

  it.each(['PAUSED', 'HALTED'] as const)('still permits closing exposure while %s', (runState) => {
    const control = { ...running, runState, stopEpoch: 7 };
    expect(authorizeIntent(intent(closing), context({ control }))).toMatchObject({ allowed: true });
  });
});

it('accepts only fully consistent non-real identities', () => {
  const base = parseContract('AccountSnapshot', loadFixture('account-simulated'));
  fc.assert(
    fc.property(
      fc.constantFrom('BACKTEST', 'PAPER', 'DEMO'),
      fc.constantFrom('SIMULATED', 'DEMO', 'CONTEST', 'REAL'),
      fc.constantFrom('SIMULATED', 'DEMO_BROKER', 'LIVE_BROKER', 'UNAVAILABLE'),
      (mode, brokerTradeMode, source) => {
        const accepted =
          accountRefusals({ ...base, mode, brokerTradeMode, source } as typeof base).length === 0;
        const expected =
          mode === 'DEMO'
            ? brokerTradeMode === 'DEMO' && source === 'DEMO_BROKER'
            : brokerTradeMode === 'SIMULATED' && source === 'SIMULATED';
        return accepted === expected;
      },
    ),
  );
});
