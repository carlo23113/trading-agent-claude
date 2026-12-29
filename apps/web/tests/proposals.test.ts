import { mount } from '@vue/test-utils';
import { expect, it } from 'vitest';
import ProposalDetail from '../app/components/ProposalDetail.vue';
import { reasonLabel, rewardRisk, type Evaluation } from '../app/utils/proposals';

const candidate = {
  side: 'BUY',
  entryMin: '3999.80',
  entryMax: '4000.00',
  stopLoss: '3995.00',
  takeProfit: '4012.50',
  expiresAt: '2026-12-01T14:06:30Z',
};
const item = {
  id: 'e-1',
  barCloseAt: '2026-12-01T14:05:00Z',
  evaluation: {
    strategyId: 'trend_pullback_v1',
    strategyVersion: '1.0.0',
    candidates: [candidate],
    evidence: [
      {
        evidenceId: 'm15-stop',
        kind: 'STOP_LEVEL',
        timeframe: 'M15',
        barOpenAt: '2026-12-01T13:00:00Z',
        availableAt: '2026-12-01T14:00:00Z',
        price: '3995.50',
      },
    ],
  },
} as unknown as Evaluation;
const at = (now: string) =>
  mount(ProposalDetail, { props: { item, zone: 'UTC', now: Date.parse(now) } }).text();

it('measures reward and risk from the least favourable entry', () => {
  const c = candidate as Parameters<typeof rewardRisk>[0];
  expect(rewardRisk(c)).toBe('2.5');
  const sell = { ...c, side: 'SELL', stopLoss: '4004.80', takeProfit: '3989.80' } as typeof c;
  expect(rewardRisk(sell)).toBe('2.0');
});
it('always says that no order was placed, and when the proposal expires', () => {
  expect(at('2026-12-01T14:05:10Z')).toMatch(/No order was placed\.\s+Valid until 01 Dec, 14:06/);
  expect(at('2026-12-01T14:06:30Z')).toContain('Expired');
});
it('shows when each fact became known', () => {
  expect(at('2026-12-01T14:05:10Z')).toContain('known 01 Dec, 14:00');
});
it('explains reasons in words and never hides an unknown one', () => {
  expect(reasonLabel('NO_TREND')).toContain('same trend');
  expect(reasonLabel('WARMING_UP:H4.bias')).toContain('H4.bias');
  expect(reasonLabel('SOMETHING_NEW')).toBe('SOMETHING_NEW');
});
