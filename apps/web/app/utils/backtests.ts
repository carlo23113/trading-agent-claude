import type { Api } from '@xau/contracts';
import type { BacktestReport, CaseResult, SegmentKey, SegmentReport, StressKey } from '@xau/replay';
import { reasonLabel } from './proposals';
import { codeText } from './trading';

type Schemas = Api.components['schemas'];
export type Backtest = Schemas['BacktestDto'];
export type BacktestDetail = Omit<Schemas['BacktestDetailDto'], 'report'> & {
  report: BacktestReport | null;
};
export type { BacktestReport, CaseResult, SegmentKey, SegmentReport };
export type Chooser = CaseResult['chooser'];

export const SEGMENT_NAMES: Record<SegmentKey, string> = {
  TRAIN: 'First half',
  VALIDATION: 'Third quarter',
  TEST: 'Test (last quarter)',
};
export const CHOOSER_NAMES: Record<Chooser, string> = {
  RULE: 'Fixed rule',
  MODEL: 'Stand-in model',
};
export const STRESS_NAMES: Record<StressKey, string> = {
  BASE: 'As assumed',
  SPREAD: 'Double spread',
  SLIPPAGE: 'Double slippage',
  COMMISSION: 'Double commission',
  LATENCY: '10 seconds slower',
  ALL: 'All of these',
};
const ERRORS: Record<string, string> = {
  INTERRUPTED: 'The worker stopped before it finished.',
  'fetch failed': 'The analysis service did not answer.',
};
const SPLITS: Record<string, string> = {
  BUY: 'Buys',
  SELL: 'Sells',
  LONDON: 'London morning',
  NEW_YORK: 'New York hours',
  NEWS_DAY: 'Days with major news',
  OTHER_DAY: 'Other days',
};

export const caseOf = (segment: SegmentReport, chooser: Chooser, stress: StressKey = 'BASE') =>
  segment.results.find((r) => r.chooser === chooser && r.stress === stress)!;

export function stateLabel(run: Pick<Backtest, 'state' | 'progressPct' | 'error'>): string {
  if (run.state === 'QUEUED') return 'Waiting for the worker';
  if (run.state === 'RUNNING') return `Running, ${run.progressPct}%`;
  if (run.state === 'SUCCEEDED') return 'Finished';
  return `Failed. ${ERRORS[run.error ?? ''] ?? run.error ?? ''}`;
}
export const isActive = (run: Pick<Backtest, 'state'>): boolean =>
  run.state === 'QUEUED' || run.state === 'RUNNING';
/** Both days included, as people say it. */
export const periodText = (from: string, to: string): string =>
  `${day(Date.parse(from))} to ${day(Date.parse(to) - 1)}`;
const day = (at: number): string =>
  new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', dateStyle: 'medium' }).format(at);

/** An undefined figure is never shown as zero. */
export const orNone = (value: string | null, unit = ''): string =>
  value === null ? 'n/a' : `${value}${unit}`;
export const dollars = (value: string | null): string =>
  value === null ? 'n/a' : value.startsWith('-') ? `-$${value.slice(1)}` : `$${value}`;
export const rangeText = (range: [string, string] | null): string =>
  range ? `${range[0]} to ${range[1]}` : 'Too few trades';
export function splitName({ by, value }: SegmentReport['splits'][number]): string {
  if (by !== 'month') return SPLITS[value] ?? value;
  const at = Date.parse(`${value}-01T00:00:00Z`);
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'UTC',
    month: 'short',
    year: 'numeric',
  }).format(at);
}
/** Refusal codes with a prefix that says who refused. */
export function refusalText(code: string): string {
  if (code.startsWith('WAIT:')) return `The chooser waited. ${reasonLabel(code.slice(5))}`;
  if (code.startsWith('BROKER:')) return `The broker refused. ${codeText(code.slice(7))}`;
  return codeText(code);
}
/** Most frequent first. */
export const ranked = (counts: Record<string, number>): [string, number][] =>
  Object.entries(counts).sort(([, a], [, b]) => b - a);
