import type { StrategyEvaluation } from '@xau/contracts';
import type { Undecided } from '@xau/db';
import { loadFixture } from '@xau/test-fixtures';
import { expect, it } from 'vitest';
import { mustWait } from '../../src/decider.js';

const candidate = loadFixture('candidate') as { expiresAt: string };
const at = Date.parse(candidate.expiresAt) - 30_000;
const item = (snapshot: object = {}, macro: object | null = {}, candidates = [candidate]) =>
  ({
    snapshot: { ...(loadFixture('market-snapshot') as object), status: 'FRESH', ...snapshot },
    macro: macro && { ...(loadFixture('macro-snapshot') as object), ...macro },
    evaluations: [{ candidates }] as unknown as StrategyEvaluation[],
  }) as unknown as Undecided;

it('lets a model consider a valid proposal on complete data', () => {
  expect(mustWait(item(), at)).toBeNull();
});
it.each([
  ['stale data', item({ status: 'STALE' }), at, 'DATA_UNAVAILABLE'],
  ['incomplete data', item({ status: 'INCOMPLETE' }), at, 'DATA_UNAVAILABLE'],
  ['no calendar', item({}, null), at, 'DATA_UNAVAILABLE'],
  [
    'a blackout, even if something was proposed',
    item({}, { riskFlag: 'BLOCKED', reasons: ['NEWS_BLACKOUT'] }),
    at,
    'NEWS_RISK',
  ],
  ['nothing proposed', item({}, {}, []), at, 'NO_SETUP'],
  ['a proposal about to expire', item(), at + 29_500, 'DATA_UNAVAILABLE'],
] as const)('waits on %s', (_label, input, time, reason) => {
  expect(mustWait(input, time)?.[0]).toBe(reason);
});
