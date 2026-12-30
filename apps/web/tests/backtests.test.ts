import { mount } from '@vue/test-utils';
import { expect, it } from 'vitest';
import EquityChart from '../app/components/EquityChart.vue';
import {
  dollars,
  orNone,
  periodText,
  rangeText,
  refusalText,
  stateLabel,
} from '../app/utils/backtests';

it('shows undefined figures as undefined, never as zero', () => {
  expect([dollars(null), orNone(null, '%'), rangeText(null)]).toEqual([
    'n/a',
    'n/a',
    'Too few trades',
  ]);
  expect(dollars('-12.50')).toBe('-$12.50');
});
it('names both the first and the last day of a period', () => {
  expect(periodText('2026-09-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')).toBe(
    '1 Sept 2026 to 30 Sept 2026',
  );
});
it('explains states and refusals, and keeps unknown codes visible', () => {
  const run = { state: 'FAILED', progressPct: 40, error: 'INTERRUPTED' } as const;
  expect(stateLabel(run)).toContain('worker stopped');
  expect(stateLabel({ ...run, error: 'odd' })).toBe('Failed. odd');
  expect(refusalText('POSITION_OPEN')).toBe('A position was already open.');
  expect(refusalText('WAIT:NEW_CODE')).toContain('NEW_CODE');
});
it('can be read by keyboard, also when nothing was traded', async () => {
  const points = ['2026-09-01', '2026-09-02', '2026-09-03'].map((day) => ({
    day,
    equity: '10000.00',
  }));
  const chart = mount(EquityChart, { props: { points, label: 'Equity' } });
  expect(chart.html()).not.toContain('NaN');
  await chart.get('svg').trigger('keydown', { key: 'ArrowLeft' });
  expect(chart.get('[data-testid=equity-readout]').text()).toMatch(/\$10000\.00.*02 Sept/);
});
