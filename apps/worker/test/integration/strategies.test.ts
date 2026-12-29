import { parseContract } from '@xau/contracts';
import { loadConfig } from '@xau/config';
import { CalendarStore, createPrisma, MarketStore, StrategyStore, type Feed } from '@xau/db';
import { testDatabaseUrl, testEnv } from '@xau/db/testing';
import {
  assessMacro,
  DAY,
  HOUR,
  iso,
  MINUTE,
  recentExpectedOpens,
  SimulatedCalendar,
  SimulatedMarketSource,
  WINDOW,
  type ProviderEvent,
} from '@xau/trading-domain';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Analyst, HttpAnalysisApi, type AnalysisApi } from '../../src/analyst.js';
import { CalendarIngestor } from '../../src/calendar-ingestor.js';
import { MarketIngestor } from '../../src/market-ingestor.js';
import { OTHER_CODE, replay } from '../../src/replay.js';
import { ANALYSIS_URL } from './analysis-service.js';

const TREND = 'trend_pullback_v1@1.0.1';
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
const calendars = new CalendarStore(prisma);
const { limits } = loadConfig(testEnv('xauusd_worker_test')).calendar;
const required = ['a', 'b'];
let providers: [SimulatedCalendar, SimulatedCalendar];
let news: CalendarIngestor;

const worker = (enabled: string[] = [TREND], over: Partial<AnalysisApi> = {}) =>
  new MarketIngestor({
    source,
    store,
    analyst: new Analyst(
      { strategies: () => api.strategies(), analyze: (r) => api.analyze(r), ...over },
      strategies,
      enabled,
    ),
    calendar: { store: calendars, required, limits },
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

const macro = async () => {
  const row = await prisma.macroSnapshot.findFirstOrThrow({ orderBy: { asOf: 'desc' } });
  return parseContract('MacroSnapshot', row.document);
};

beforeEach(async () => {
  now = SETUP;
  providers = [new SimulatedCalendar('a', () => now, 1), new SimulatedCalendar('b', () => now, 1)];
  news = new CalendarIngestor({ providers, store: calendars, now: () => now });
  errors = [];
  source.faults = {};
  await prisma.$executeRawUnsafe(
    'TRUNCATE audit_events, macro_snapshots, calendar_sources, economic_events, economic_event_versions, strategies, market_snapshots, quotes, bars, instrument_specs, market_feeds CASCADE',
  );
  await news.tick();
});
afterAll(() => prisma.$disconnect());

it('stores the features, the proposal and its evidence with the snapshot', async () => {
  await worker().tick();
  expect(errors).toEqual([]);
  const { snapshot } = (await store.latestSnapshot())!;
  expect(snapshot).toMatchObject({ featureVersion: '1.0.0', missingFields: [], status: 'FRESH' });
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
  for (let n = 0; n < 12; n++, now += 5 * MINUTE) {
    await news.tick();
    await ingestor.tick();
  }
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
  const altered: AnalysisApi = {
    strategies: () => api.strategies(),
    analyze: async (request) => ({ ...(await api.analyze(request)), regime: 'RANGE' }),
  };
  expect(await replay(store, altered, id!)).toEqual(['regime']);
});

it('does not compare a recording made by other code', async () => {
  const older = async () =>
    (await api.strategies()).map((d) => ({ ...d, codeHash: 'f'.repeat(64) }));
  await worker([TREND], { strategies: older }).tick();
  const [id] = await store.analysedSnapshotIds(1);
  expect(await replay(store, api, id!)).toEqual([OTHER_CODE]);
});

describe('economic calendar', () => {
  // SETUP holds a proposal, so each of these removes one that would otherwise exist.
  const release = (minutes: number, over: Partial<ProviderEvent> = {}): ProviderEvent => {
    const [date, time] = iso(SETUP - 1000 + minutes * MINUTE).split('T') as [string, string];
    return {
      providerEventId: 'extra',
      type: 'CPI',
      period: 'extra',
      currency: 'USD',
      impact: 'HIGH',
      scheduled: { date, time: time.slice(0, 5), zone: 'UTC' },
      status: 'SCHEDULED',
      forecast: '0.3',
      previous: '0.2',
      actual: null,
      units: 'PERCENT',
      releasedAt: null,
      sourceUrl: null,
      ...over,
    };
  };
  const add = (a: ProviderEvent | null, b = a) =>
    [a, b].forEach((e, n) => (providers[n]!.faults.add = e ? [e] : []));
  const expectBlocked = async (...reasons: string[]) => {
    await worker().tick();
    expect(errors).toEqual([]);
    expect(await newest()).toMatchObject({ outcome: 'NOT_ELIGIBLE', reasons });
    expect(await prisma.strategyCandidate.count()).toBe(0);
    expect(await macro()).toMatchObject({ riskFlag: 'BLOCKED', reasons });
  };
  /** As if the event had been announced long ago rather than just now. */
  const announcedEarlier = async (a: ProviderEvent, b = a) => {
    await prisma.$executeRawUnsafe('TRUNCATE calendar_sources, economic_events CASCADE');
    now = SETUP - 3 * DAY;
    add(a, b);
    await news.tick();
    now = SETUP;
    await news.tick();
  };

  it('blocks around a high-impact release', async () => {
    await announcedEarlier(release(20));
    await expectBlocked('NEWS_BLACKOUT');
    expect((await macro()).blockedUntil).toBe(iso(SETUP - 1000 + 50 * MINUTE));
    // The snapshot itself is complete: a blackout is known, not missing.
    expect((await store.latestSnapshot())!.snapshot.status).toBe('FRESH');
  });
  it('blocks on a release that is overdue', async () => {
    await announcedEarlier(release(-60, { status: 'DELAYED' }));
    await expectBlocked('RELEASE_OVERDUE');
  });
  it('blocks when the sources disagree', async () => {
    await announcedEarlier(release(300), release(360));
    await expectBlocked('SOURCES_DISAGREE');
  });
  it('blocks and alerts when a release is announced at short notice', async () => {
    now += 1000;
    add(release(300));
    await news.tick();
    await expectBlocked('UNEXPECTED_EVENT', 'NEWS_BLACKOUT');
    const alerts = await prisma.auditEvent.findMany({ where: { eventType: 'calendar.alert' } });
    expect(alerts.map((a) => (a.details as { kind: string }).kind)).toEqual([
      'ANNOUNCED_AT_SHORT_NOTICE',
      'ANNOUNCED_AT_SHORT_NOTICE',
    ]);
  });
  it('blocks once one source has been down too long, and recovers', async () => {
    await prisma.$executeRawUnsafe('TRUNCATE calendar_sources, economic_events CASCADE');
    now = SETUP - 20 * MINUTE;
    await news.tick();
    now = SETUP;
    providers[1].faults.down = true;
    await expect(news.tick()).rejects.toThrow('b: Simulated calendar is down');
    await expectBlocked('CALENDAR_STALE');
    expect((await store.latestSnapshot())!.snapshot).toMatchObject({
      status: 'INCOMPLETE',
      missingFields: ['macro'],
    });
    providers[1].faults.down = false;
    now += 5 * MINUTE;
    await news.tick();
    await worker().tick();
    expect((await macro()).reasons).toEqual([]);
  });
  it('blocks before any calendar was read', async () => {
    await prisma.$executeRawUnsafe('TRUNCATE calendar_sources, economic_events CASCADE');
    await expectBlocked('CALENDAR_UNAVAILABLE');
  });
  it('stores nothing from a page with an invalid event, and lets the source age', async () => {
    const before = await prisma.economicEventVersion.count();
    const [state] = await calendars.sources(['a']);
    now += 60_000;
    add(release(300, { actual: '0.4' }), null);
    await expect(news.tick()).rejects.toThrow(/before the release/);
    expect(await prisma.economicEventVersion.count()).toBe(before);
    expect(await calendars.sources(['a'])).toEqual([state]);
  });
  it('adds nothing when a poll finds nothing new', async () => {
    const before = await prisma.economicEventVersion.count();
    now += 60_000;
    await news.tick();
    expect(await prisma.economicEventVersion.count()).toBe(before);
  });
  it('keeps every version, and reaches the same verdict again from storage', async () => {
    await announcedEarlier(release(5));
    await worker().tick();
    const recorded = await macro();
    const sources = await calendars.sources(required);
    for (const forecast of ['0.4', '0.5']) {
      now += HOUR;
      add(
        release(5, {
          forecast,
          actual: '0.6',
          status: 'RELEASED',
          releasedAt: iso(SETUP + 5 * MINUTE),
        }),
      );
      await news.tick();
    }
    const asOf = Date.parse(recorded.asOf);
    const again = assessMacro({
      id: recorded.id,
      asOf,
      required,
      sources,
      events: await calendars.versions(required, asOf),
      settled: true,
      limits,
      sha256: () => recorded.contentHash,
    });
    expect(again).toEqual(recorded);
    const kept = (await calendars.versions(['a'], now)).filter(
      (e) => e.providerEventId === 'extra',
    );
    expect(kept.map((e) => [e.revision, e.forecast])).toEqual([
      [0, '0.3'],
      [1, '0.4'],
      [2, '0.5'],
    ]);
  });
  it('is enforced by the database, whatever the application believes', async () => {
    await worker().tick();
    const evaluation = await newest();
    expect(evaluation.outcome).toBe('CANDIDATE');
    const { snapshot, triggerCloseAt } = (await store.latestSnapshot())!;
    const spec = (await store.latestInstrument())!;
    const blocked = { riskFlag: 'BLOCKED' as const, reasons: ['NEWS_BLACKOUT'] };
    await expect(
      store.saveSnapshot({
        snapshot: { ...snapshot, id: randomUUID() },
        macro: { ...(await macro()), ...blocked, id: randomUUID() },
        triggerCloseAt: triggerCloseAt + 1,
        specId: spec.id,
        health: { status: 'FRESH', reasons: [] },
        evaluations: [evaluation],
      }),
    ).rejects.toThrow('blocked by the economic calendar');
    // One transaction, so nothing of the refused snapshot remains.
    expect(await prisma.marketSnapshot.count()).toBe(1);
    expect(await prisma.macroSnapshot.count()).toBe(1);
  });
  it('refuses to rewrite calendar history', async () => {
    await worker().tick();
    for (const sql of [
      `UPDATE economic_event_versions SET forecast = 1`,
      `DELETE FROM economic_event_versions`,
      `UPDATE economic_events SET external_id = 'x'`,
      `UPDATE macro_snapshots SET risk_flag = 'NORMAL'`,
    ])
      await expect(prisma.$executeRawUnsafe(sql), sql).rejects.toThrow('append-only');
  });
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
      missingFields: ['features'],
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
