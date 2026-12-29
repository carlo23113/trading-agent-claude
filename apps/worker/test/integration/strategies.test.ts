import { createPrisma, MarketStore, StrategyStore, type Feed } from '@xau/db';
import { testDatabaseUrl } from '@xau/db/testing';
import { MINUTE, recentExpectedOpens, SimulatedMarketSource, WINDOW } from '@xau/trading-domain';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Analyst, HttpAnalysisApi, type AnalysisApi } from '../../src/analyst.js';
import { MarketIngestor } from '../../src/market-ingestor.js';
import { replay } from '../../src/replay.js';
import { ANALYSIS_URL } from './analysis-service.js';

const TREND = 'trend_pullback_v1@1.0.0';
const prisma = createPrisma(testDatabaseUrl('xauusd_worker_test'));
const feed: Feed = { id: 'simulator-1', source: 'SIMULATED' };
const store = new MarketStore(prisma, feed);
const strategies = new StrategyStore(prisma);
const api = new HttpAnalysisApi(ANALYSIS_URL, 5000);
/** A time at which the simulated market with seed 1 happens to hold a setup. */
const SETUP = Date.parse('2026-11-09T15:30:01Z');
let now: number;
const source = new SimulatedMarketSource({ now: () => now });
let errors: string[];

const worker = (enabled: string[] = [TREND], over: Partial<AnalysisApi> = {}) =>
  new MarketIngestor({
    source,
    store,
    analyst: new Analyst(
      { strategies: () => api.strategies(), analyze: (r) => api.analyze(r), ...over },
      strategies,
      enabled,
    ),
    onAnalysisError: (message) => errors.push(message),
    feed,
    brokerAliases: ['XAUUSD.sim'],
    limits: { maxQuoteAgeMs: 3000, barGraceMs: 30_000, maxClockSkewMs: 1000 },
    quoteRetentionHours: 1,
    now: () => now,
    historyStart: (tf, at) => recentExpectedOpens(tf, at, WINDOW[tf])[0]!,
  });
const evaluations = () => strategies.evaluations({ feedId: feed.id, limit: 200 });
const newest = async () => (await evaluations())[0]!.evaluation;

beforeEach(async () => {
  now = SETUP;
  errors = [];
  source.faults = {};
  await prisma.$executeRawUnsafe(
    'TRUNCATE audit_events, strategies, market_snapshots, quotes, bars, instrument_specs, market_feeds CASCADE',
  );
});
afterAll(() => prisma.$disconnect());

it('stores the features, the proposal and its evidence with the snapshot', async () => {
  await worker().tick();
  expect(errors).toEqual([]);
  const { snapshot } = (await store.latestSnapshot())!;
  expect(snapshot).toMatchObject({ featureVersion: '1.0.0', missingFields: ['macro'] });
  expect(snapshot.features.find((f) => f.name === 'H4.ema_200')!.value).toMatch(/^\d{4}\.\d{8}$/);
  const [stored] = await evaluations();
  expect(stored).toMatchObject({ snapshotId: snapshot.id, evaluation: { outcome: 'CANDIDATE' } });
  const row = await prisma.strategyCandidate.findFirstOrThrow();
  const [candidate] = stored!.evaluation.candidates;
  expect(row.fingerprint).toBe(candidate!.candidateId);
  expect(row.stopLoss.toFixed(2)).toBe(candidate!.stopLoss);
});

it('replays every stored analysis exactly, even after bars were corrected', async () => {
  const ingestor = worker();
  for (let n = 0; n < 12; n++, now += 5 * MINUTE) await ingestor.tick();
  const outcomes = new Set((await evaluations()).map((e) => e.evaluation.outcome));
  expect(outcomes).toEqual(new Set(['CANDIDATE', 'NO_SETUP']));

  // The correction must reach new snapshots without rewriting what older ones saw.
  const [newestOpen] = recentExpectedOpens('M5', now, 1);
  source.faults = {
    alterM5: (bar) =>
      Date.parse(bar.openAt) === newestOpen! - 5 * MINUTE ? { ...bar, high: '9999.00' } : bar,
  };
  await ingestor.tick();
  expect(await prisma.bar.count({ where: { revision: 1, timeframe: 'M5' } })).toBe(1);

  const ids = await store.analysedSnapshotIds(100);
  expect(ids).toHaveLength(13);
  for (const id of ids) expect(await replay(store, api, id), id).toEqual([]);
});

it('notices when a replay gives another result', async () => {
  await worker().tick();
  const [id] = await store.analysedSnapshotIds(1);
  const altered: Pick<AnalysisApi, 'analyze'> = {
    analyze: async (request) => ({ ...(await api.analyze(request)), regime: 'RANGE' }),
  };
  expect(await replay(store, altered, id!)).toEqual(['regime']);
});

describe('no proposal', () => {
  it('when the strategy is disabled', async () => {
    await worker([]).tick();
    expect(await newest()).toMatchObject({ outcome: 'DISABLED', candidates: [] });
    expect(await prisma.strategyCandidate.count()).toBe(0);
  });
  it('when the database says disabled, whatever the analysis answers', async () => {
    await worker([]).tick();
    const e = await prisma.strategyEvaluation.findFirstOrThrow();
    const values = `gen_random_uuid(), '${e.id}', '${e.snapshotId}', '${e.strategyId}', 'x', 'BUY', 10, 11, 9, 20, now(), '{}'`;
    await expect(
      prisma.$executeRawUnsafe(
        `INSERT INTO strategy_candidates (id, evaluation_id, snapshot_id, strategy_id, candidate_fingerprint, side, entry_min, entry_max, sl, tp, expires_at, document) VALUES (${values})`,
      ),
    ).rejects.toThrow('strategy is disabled');
  });
  it('when the code changed without a new version', async () => {
    const changed = async () =>
      (await api.strategies()).map((d) => ({ ...d, codeHash: 'f'.repeat(64) }));
    await worker([TREND], { strategies: changed }).tick();
    expect(await newest()).toMatchObject({ outcome: 'NOT_ELIGIBLE', reasons: ['CODE_CHANGED'] });
  });
  it('when the data is not fresh', async () => {
    source.faults = { frozenAt: SETUP - 10 * MINUTE };
    now += 31_000;
    await worker().tick();
    expect(await newest()).toMatchObject({ outcome: 'NOT_ELIGIBLE', reasons: ['DATA_NOT_FRESH'] });
  });
});

describe('analysis failures', () => {
  const down = () => Promise.reject(new Error('connection refused'));
  it('retries, and uses the answer once it comes', async () => {
    let fail = true;
    const ingestor = worker([TREND], { analyze: (r) => (fail ? down() : api.analyze(r)) });
    await ingestor.tick();
    expect(errors).toEqual(['connection refused']);
    expect(await store.latestSnapshot()).toBeNull();
    fail = false;
    now += 1000;
    await ingestor.tick();
    expect((await newest()).outcome).toBe('CANDIDATE');
  });
  it('records a snapshot without features after the grace period, and keeps ingesting', async () => {
    const ingestor = worker([TREND], { analyze: down });
    await ingestor.tick();
    now += 31_000;
    await ingestor.tick();
    expect((await store.latestSnapshot())!.snapshot).toMatchObject({
      featureVersion: 'none',
      missingFields: ['features', 'macro'],
    });
    expect(await evaluations()).toEqual([]);
    expect(await store.isFailing()).toBe(false);
  });
  it('refuses to run with a strategy version that does not exist', async () => {
    await worker(['trend_pullback_v1@9.9.9']).tick();
    expect(errors[0]).toContain('unknown versions: trend_pullback_v1@9.9.9');
    expect(await prisma.strategy.count()).toBe(0);
  });
});

it('audits each change of a switch once', async () => {
  for (const enabled of [[TREND], [TREND], []]) {
    now += 5 * MINUTE;
    await worker(enabled).tick();
  }
  const events = await prisma.auditEvent.findMany({ orderBy: { createdAt: 'asc' } });
  expect(events.map((e) => [e.eventType, e.entityId])).toEqual([
    ['strategy.enabled', TREND],
    ['strategy.disabled', TREND],
  ]);
});

it('refuses to rewrite strategies, evaluations or proposals', async () => {
  await worker().tick();
  for (const [sql, message] of [
    [`UPDATE strategies SET code_hash = 'x'`, 'immutable'],
    [`DELETE FROM strategies`, 'immutable'],
    [`UPDATE strategy_evaluations SET outcome = 'NO_SETUP'`, 'append-only'],
    [`UPDATE strategy_candidates SET sl = 1`, 'append-only'],
    [`DELETE FROM strategy_candidates`, 'append-only'],
  ] as const)
    await expect(prisma.$executeRawUnsafe(sql), sql).rejects.toThrow(message);
});
