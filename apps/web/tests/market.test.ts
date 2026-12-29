import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import MarketHealth from '../app/components/MarketHealth.vue';
import { CHART_RANGE, formatAge, formatInstant, isUsable } from '../app/utils/market';

const health = (over: object = {}) => ({
  status: 'FRESH' as const,
  reasons: [],
  marketOpen: true,
  quoteAgeMs: 500,
  missingBars: { M5: 0, M15: 0, H1: 0, H4: 0, D1: 0 },
  ...over,
});

describe('MarketHealth', () => {
  const text = (value: ReturnType<typeof health> | null) =>
    mount(MarketHealth, { props: { health: value } }).text();
  it('explains a problem in words', () => {
    const stale = text(health({ status: 'STALE', reasons: ['QUOTE_STALE'] }));
    expect(stale).toContain('Out of date');
    expect(stale).toContain('too old');
  });
  it('says Unknown when the server cannot be asked', () => {
    expect(text(null)).toContain('Unknown');
    expect(isUsable(null)).toBe(false);
  });
});

it.each([
  ['STALE', false],
  ['INCOMPLETE', false],
  ['UNAVAILABLE', false],
  ['CLOSED', true],
  ['FRESH', true],
] as const)('treats %s as usable: %s', (status, usable) => {
  expect(isUsable(health({ status }))).toBe(usable);
});

it('formats the same instant in both zones', () => {
  expect(formatInstant('2026-12-02T18:30:00Z', 'UTC')).toBe('02 Dec, 18:30');
  expect(formatInstant('2026-12-02T18:30:00Z', 'Asia/Manila')).toBe('03 Dec, 02:30');
});

it('formats ages', () => {
  expect([null, 1400, 61_000, 3_720_000].map(formatAge)).toEqual([
    'unknown',
    '1 s',
    '1 min',
    '1 h 2 min',
  ]);
});

it('keeps every chart range within the API limit of 2000 bars', () => {
  const minutes = { M5: 5, M15: 15, H1: 60, H4: 240, D1: 1440 };
  for (const [tf, range] of Object.entries(CHART_RANGE))
    expect(range / 60_000 / minutes[tf as keyof typeof minutes]).toBeLessThanOrEqual(2000);
});
