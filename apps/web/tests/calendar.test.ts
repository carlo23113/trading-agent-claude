import { mount } from '@vue/test-utils';
import { expect, it } from 'vitest';
import NewsState from '../app/components/NewsState.vue';
import {
  agreed,
  countdown,
  figure,
  toRows,
  type Calendar,
  type NewsStatus,
} from '../app/utils/calendar';
import { reasonLabel } from '../app/utils/proposals';

const now = Date.parse('2026-12-09T13:10:00Z');
const status = (over: object = {}) =>
  ({
    riskFlag: 'NORMAL',
    reasons: [],
    blockedUntil: null,
    nextBlackoutAt: null,
    ...over,
  }) as unknown as NewsStatus;
const text = (news: NewsStatus | null) =>
  mount(NewsState, { props: { news, zone: 'UTC', now } }).text();

it('says why and until when entries are blocked', () => {
  const blocked = text(
    status({
      riskFlag: 'BLOCKED',
      reasons: ['NEWS_BLACKOUT'],
      blockedUntil: '2026-12-09T14:00:00Z',
    }),
  );
  expect(blocked).toContain('New entries blocked');
  expect(blocked).toContain('high-impact US release');
  expect(blocked).toMatch(/14:00\s+\(in 50 min\)/);
});
it('gives no end time when none is known', () => {
  expect(text(status({ riskFlag: 'BLOCKED', reasons: ['RELEASE_OVERDUE'] }))).not.toContain(
    'Until',
  );
});
it('never reads as clear when the server cannot be asked', () => {
  expect(text(null)).toContain('unknown');
});

const version = (over: object = {}) => ({
  provider: 'a',
  currency: 'USD',
  type: 'CPI',
  period: '2026-11',
  impact: 'HIGH',
  scheduledAt: '2026-12-09T13:30:00Z',
  observedAt: '2026-12-01T00:00:00Z',
  forecast: '0.3',
  actual: null,
  ...over,
});
const rows = (...items: object[][]) =>
  toRows({ items: items.map((versions) => ({ versions })) } as unknown as Calendar);

it('joins sources on one row and withholds what they disagree on', () => {
  const [row, ...others] = rows([version()], [version({ provider: 'b', forecast: '0.4' })]);
  expect(others).toEqual([]);
  expect(agreed(row!, 'forecast')).toBeUndefined();
  expect(agreed(row!, 'scheduledAt')).toBe('2026-12-09T13:30:00Z');
  expect(agreed(row!, 'actual')).toBeNull();
});
it('treats 0.3 and 0.30 as the same figure', () => {
  const [row] = rows([version()], [version({ provider: 'b', forecast: '0.30' })]);
  expect(agreed(row!, 'forecast')).toBe('0.3');
});
it('writes figures and countdowns plainly', () => {
  expect(figure('0.3', 'PERCENT')).toBe('0.3%');
  expect(figure(null, 'PERCENT')).toBe('none');
  expect(countdown('2026-12-09T15:25:00Z', now)).toBe('in 2 h 15 min');
  expect(countdown('2026-12-09T13:00:00Z', now)).toBe('now');
});
it('explains a news block in the list of checks', () => {
  expect(reasonLabel('SOURCES_DISAGREE')).toContain('disagree');
});
