import type { AnalysisRequest, BacktestConfig, DecisionRequest } from '@xau/contracts';
import { DAY, HOUR } from '@xau/trading-domain';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  buildDataset,
  evaluate,
  runBacktest,
  scan,
  simulate,
  STRESSES,
  type Dataset,
} from '../src/index.js';
import { config, fakeApi } from './helpers.js';

const from = Date.parse('2026-09-01T00:00:00.000Z');
const spec = { seed: 7, from, to: from + 2 * DAY };
const short: BacktestConfig = { ...config, to: '2026-09-03T00:00:00.000Z' };
let dataset: Dataset;
beforeAll(async () => {
  dataset = await buildDataset(spec);
});

describe('dataset', () => {
  it('is the same every time it is rebuilt, and differs for another seed', async () => {
    const [again, other] = await Promise.all([
      buildDataset(spec),
      buildDataset({ ...spec, seed: 8 }),
    ]);
    expect(again.manifest).toEqual(dataset.manifest);
    expect(other.manifest.checksum).not.toBe(dataset.manifest.checksum);
  });
  it('dates every calendar version no earlier than it was published', () => {
    const released = dataset.events.filter((e) => e.actual !== null);
    expect(released.length).toBeGreaterThan(0);
    for (const e of released)
      expect(Date.parse(e.observedAt)).toBeGreaterThanOrEqual(Date.parse(e.releasedAt!));
  });
  it('reports missing bars and covers them with its checksum', async () => {
    const gap = from + 10 * HOUR;
    const broken = await buildDataset(spec, { missingM5: (at) => at === gap });
    expect(broken.manifest.missingBars).toEqual({ count: 1, first: ['2026-09-01T10:00:00.000Z'] });
    expect(broken.manifest.checksum).not.toBe(dataset.manifest.checksum);
  });
});

describe('scan', () => {
  it('never shows the strategies or the model anything from later', async () => {
    let asked = 0;
    const check = ({ asOf, quote, bars }: AnalysisRequest) => {
      asked += 1;
      for (const b of bars) expect(b.availableAt <= asOf && b.closeAt <= asOf).toBe(true);
      expect(quote.brokerAt <= asOf).toBe(true);
    };
    const { analyze, decide } = fakeApi();
    const model = ({ snapshot, macro }: DecisionRequest) => {
      for (const s of macro.sources) expect(s.lastSuccessAt! <= snapshot.asOf).toBe(true);
      for (const e of macro.events) expect(e.observedAt <= snapshot.asOf).toBe(true);
    };
    const api = fakeApi({
      analyze: (request) => (check(request), analyze(request)),
      decide: (request) => (model(request), decide(request)),
    });
    const { opportunities } = await scan(dataset, short, api);
    expect(asked).toBeGreaterThan(300);
    expect(opportunities.length).toBeGreaterThan(20);
  });
  it('reaches the same trades whatever happens afterwards', async () => {
    const cut = from + DAY;
    // From the cut on, every bar spikes far beyond every stop and target.
    const altered = await buildDataset(spec, {
      alterM5: (bar) =>
        Date.parse(bar.openAt) < cut ? bar : { ...bar, high: '9000.00', low: '1000.00' },
    });
    const outcome = async (data: Dataset) => {
      const seen = await scan(data, short, fakeApi());
      const run = simulate({
        dataset: data,
        scan: seen,
        config: short,
        chooser: 'RULE',
        stress: STRESSES[0]!,
        from,
        to: spec.to,
      });
      return {
        outcomes: [...seen.outcomes].filter(([at]) => at <= cut).sort(([a], [b]) => a - b),
        trades: run.trades.filter((t) => Date.parse(t.exitAt) <= cut),
        equity: run.equity.filter((e) => e.at <= cut),
        all: run.trades,
      };
    };
    const [before, after] = await Promise.all([outcome(dataset), outcome(altered)]);
    expect(before.trades.length).toBeGreaterThan(0);
    expect(after.outcomes).toEqual(before.outcomes);
    expect(after.trades).toEqual(before.trades);
    expect(after.equity).toEqual(before.equity);
    expect(after.all).not.toEqual(before.all);
  });
  it('proposes nothing while a bar is missing', async () => {
    const gap = from + 10 * HOUR;
    const broken = await buildDataset(spec, { missingM5: (at) => at === gap });
    const { outcomes, opportunities } = await scan(broken, short, fakeApi());
    expect(outcomes.get(gap + HOUR)).toContain('BAR_GAPS');
    expect(opportunities.every((o) => o.closeAt <= gap)).toBe(true);
  });
  it('proposes nothing without a calendar', async () => {
    const blind = { ...dataset, calendarSources: () => [] };
    const { outcomes, opportunities } = await scan(blind, short, fakeApi());
    expect(opportunities).toEqual([]);
    expect(outcomes.get(from + 10 * HOUR)).toEqual(['CALENDAR_UNAVAILABLE']);
  });
  it('turns every model failure into a wait', async () => {
    const { decide } = fakeApi();
    const answers: [string, ReturnType<typeof fakeApi>['decide']][] = [
      ['SERVICE_UNAVAILABLE', () => Promise.reject(new Error('down'))],
      ['TIMEOUT', async (r) => ({ ...(await decide(r)), errorCode: 'TIMEOUT' })],
      ['ANSWER_REFUSED', async (r) => ({ ...(await decide(r)), runId: 'another' })],
    ];
    for (const [wait, answer] of answers) {
      const { opportunities } = await scan(dataset, short, fakeApi({ decide: answer }));
      expect(new Set(opportunities.map((o) => JSON.stringify(o.model)))).toEqual(
        new Set([JSON.stringify({ wait })]),
      );
    }
  });
  it('stops instead of guessing when the analysis fails or changes', async () => {
    const down = fakeApi({ analyze: () => Promise.reject(new Error('analysis is down')) });
    await expect(scan(dataset, short, down)).rejects.toThrow('analysis is down');
    const { analyze } = fakeApi();
    const changed = fakeApi({
      analyze: async (r) => {
        const answer = await analyze(r);
        const [e] = answer.evaluations;
        const evaluation = { ...e!, outcome: 'NOT_ELIGIBLE', reasons: ['CODE_CHANGED'] };
        return { ...answer, evaluations: [{ ...evaluation, candidates: [] }] } as never;
      },
    });
    await expect(scan(dataset, short, changed)).rejects.toThrow('changed during the replay');
    const unknown = { ...short, strategies: ['other@1.0.0'] };
    await expect(scan(dataset, unknown, fakeApi())).rejects.toThrow('does not exist');
  });
});

it('gives an identical report for an identical configuration', async () => {
  const month = await buildDataset({ seed: 7, from, to: Date.parse(config.to) });
  const [seen, again] = await Promise.all([
    scan(dataset, short, fakeApi()),
    scan(dataset, short, fakeApi()),
  ]);
  const [a, b] = [evaluate(month, config, seen), evaluate(month, config, again)];
  expect(a.reportHash).toBe(b.reportHash);
  expect(a.trades.length).toBeGreaterThan(0);
  expect(a.trades.every((t) => t.chooser === 'RULE')).toBe(true);
  expect(a.report.kind).toBe('HYPOTHETICAL_BACKTEST');
  expect(a.report.warnings[0]).toContain('randomly generated');
  expect(a.report.warnings.join()).not.toContain('smallest lot');
  // Too little money for the smallest lot: no trade and no halt, so the report has to say why.
  const poor = evaluate(month, { ...config, startingBalance: '1000.00' }, seen);
  expect(poor.trades).toEqual([]);
  expect(poor.report.warnings.join()).toContain('smallest lot');
  const costlier = { ...config, terms: { ...config.terms, commissionPerLotPerSide: '4.00' } };
  expect(evaluate(month, costlier, seen).reportHash).not.toBe(a.reportHash);
}, 30_000);
it('refuses an invalid configuration before doing any work', async () => {
  const api = fakeApi({ strategies: () => Promise.reject(new Error('was asked')) });
  await expect(runBacktest({ ...config, to: config.from }, api)).rejects.toThrow('28 to 366');
  const loose = { ...config, policy: { ...config.policy, allowStopWidening: true } } as never;
  await expect(runBacktest(loose, api)).rejects.toThrow('BacktestConfig');
});
