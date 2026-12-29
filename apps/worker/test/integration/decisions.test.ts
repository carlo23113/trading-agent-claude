import type { DecisionRequest, DecisionRun } from '@xau/contracts';
import { loadConfig } from '@xau/config';
import {
  CalendarStore,
  createPrisma,
  DecisionStore,
  MarketStore,
  StrategyStore,
  type Feed,
} from '@xau/db';
import { testDatabaseUrl, testEnv } from '@xau/db/testing';
import {
  MINUTE,
  recentExpectedOpens,
  SimulatedCalendar,
  SimulatedMarketSource,
  WINDOW,
} from '@xau/trading-domain';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Analyst, HttpAnalysisApi } from '../../src/analyst.js';
import { CalendarIngestor } from '../../src/calendar-ingestor.js';
import { Decider, type DecisionApi } from '../../src/decider.js';
import { MarketIngestor } from '../../src/market-ingestor.js';
import { ANALYSIS_URL } from './analysis-service.js';

const prisma = createPrisma(testDatabaseUrl('xauusd_worker_test'));
const feed: Feed = { id: 'simulator-1', source: 'SIMULATED' };
const store = new DecisionStore(prisma, feed.id);
const api = new HttpAnalysisApi(ANALYSIS_URL, 5000);
const config = loadConfig(testEnv('xauusd_worker_test'));
/** A time at which the simulated market with seed 1 happens to hold a setup. */
const SETUP = Date.parse('2026-11-09T15:30:01Z');
let now: number;
let asked: DecisionRequest[];
let errors: string[];
const calendars = new CalendarStore(prisma);
const source = new SimulatedMarketSource({ now: () => now });

/** Takes one snapshot, by default holding a proposal. */
const snapshot = async (enabled = ['trend_pullback_v1@1.0.1'], calendar = true) => {
  const providers = ['a', 'b'].map((id) => new SimulatedCalendar(id, () => now, 1));
  if (calendar) await new CalendarIngestor({ providers, store: calendars, now: () => now }).tick();
  await new MarketIngestor({
    source,
    store: new MarketStore(prisma, feed),
    analyst: new Analyst(api, new StrategyStore(prisma), enabled),
    calendar: { store: calendars, required: ['a', 'b'], limits: config.calendar.limits },
    feed,
    brokerAliases: ['XAUUSD.sim'],
    limits: { maxQuoteAgeMs: 3000, barGraceMs: 30_000, maxClockSkewMs: 1000 },
    quoteRetentionHours: 1,
    now: () => now,
    historyStart: (tf, at) => recentExpectedOpens(tf, at, WINDOW[tf])[0]!,
  }).tick();
};
const decider = (decide: DecisionApi['decide'] = (r) => api.decide(r)) =>
  new Decider({
    api: { decide: (request) => (asked.push(request), decide(request)) },
    store,
    limits: config.llm.limits,
    now: () => now,
    onError: (message) => errors.push(message),
  });
/** The real answer, altered. */
const altered = (change: (run: DecisionRun) => object) => async (request: DecisionRequest) => {
  const run = await api.decide(request);
  return { ...run, ...change(run) } as DecisionRun;
};
const only = async () => {
  const items = await store.list({ limit: 10 });
  expect(items).toHaveLength(1);
  return items[0]!;
};
const expectWait = async (status: string, errorCode: string | null, reasonCode: string) => {
  const { decision, run, candidate } = await only();
  expect(decision).toMatchObject({ action: 'WAIT', candidateId: null, reasonCode });
  expect(run).toMatchObject({ status, errorCode });
  expect(candidate).toBeNull();
  expect(await prisma.tradeDecision.count({ where: { action: 'SELECT' } })).toBe(0);
};

beforeEach(async () => {
  now = SETUP;
  asked = [];
  errors = [];
  source.faults = {};
  await prisma.$executeRawUnsafe(
    'TRUNCATE audit_events, macro_snapshots, calendar_sources, economic_events, economic_event_versions, strategies, market_snapshots, quotes, bars, instrument_specs, market_feeds CASCADE',
  );
});
afterAll(() => prisma.$disconnect());

it('records the selection with its model, prompt, tool calls and evidence', async () => {
  await snapshot();
  await decider().tick();
  expect(errors).toEqual([]);
  const { decision, candidate, run } = await only();
  expect(decision).toMatchObject({ action: 'SELECT', reasonCode: 'SETUP_ELIGIBLE' });
  expect(decision.candidateId).toBe(candidate!.candidateId);
  expect(run).toMatchObject({ status: 'SUCCEEDED', provider: 'MOCK', promptVersion: '1.0.0' });
  expect(run.toolCalls.map((c) => c.toolName)).toEqual([
    'get_market_snapshot',
    'get_strategy_candidates',
    'get_macro_context',
    'submit_decision',
  ]);
});
it('asks once per snapshot, however often it runs', async () => {
  await snapshot();
  await Promise.all([decider().tick(), decider().tick()]);
  await decider().tick();
  expect(asked).toHaveLength(1);
  await only();
});
it('never lets the model think for longer than the proposal is valid', async () => {
  await snapshot();
  now = SETUP + 85_000;
  await decider().tick();
  expect(asked[0]!.limits.timeoutMs).toBeLessThan(5000);
});

describe('waits without asking a model', () => {
  const unasked = async (reasonCode: string) => {
    await decider().tick();
    expect(asked).toEqual([]);
    await expectWait('SKIPPED', null, reasonCode);
  };
  it('when nothing was proposed', async () => {
    await snapshot([]);
    await unasked('NO_SETUP');
  });
  it('when the proposal has expired', async () => {
    await snapshot();
    now += 2 * MINUTE;
    await unasked('DATA_UNAVAILABLE');
  });
  it('when the market data is stale', async () => {
    source.faults = { frozenAt: SETUP - 10 * MINUTE };
    now += 31_000;
    await snapshot();
    await unasked('DATA_UNAVAILABLE');
  });
  it('when the calendar is missing', async () => {
    await snapshot(undefined, false);
    await unasked('DATA_UNAVAILABLE');
  });
});

describe('waits when the model', () => {
  const fails = async (decide: DecisionApi['decide'], code: string) => {
    await snapshot();
    await decider(decide).tick();
    await expectWait('FAILED', code, 'DATA_UNAVAILABLE');
  };
  it('cannot be reached', () =>
    fails(() => Promise.reject(new Error('down')), 'SERVICE_UNAVAILABLE'));
  it('answers something that is not a decision', () =>
    fails(async () => ({ action: 'BUY' }) as never, 'SERVICE_UNAVAILABLE'));
  it('selects something that was not offered', () =>
    fails(
      altered((r) => ({ decision: { ...r.decision, candidateId: 'invented' } })),
      'ANSWER_REFUSED',
    ));
  it('cites evidence that does not exist', () =>
    fails(
      altered((r) => ({ decision: { ...r.decision, evidenceIds: ['invented'] } })),
      'ANSWER_REFUSED',
    ));
  it('answers for another run', () =>
    fails(
      altered(() => ({ runId: 'other' })),
      'ANSWER_REFUSED',
    ));
  it('answers after the proposal expired', () =>
    fails(async (request) => {
      const run = await api.decide(request);
      now += 2 * MINUTE;
      return run;
    }, 'EXPIRED'));
  it('times out, keeping what is known about the run', async () => {
    await fails(
      altered((r) => ({
        errorCode: 'TIMEOUT',
        decision: {
          ...r.decision,
          action: 'WAIT',
          candidateId: null,
          evidenceIds: [],
          reasonCode: 'DATA_UNAVAILABLE',
        },
      })),
      'TIMEOUT',
    );
    expect((await only()).run.modelId).toBe('mock-rule-1');
  });
});

it('closes a run interrupted by a crash as WAIT, without asking again', async () => {
  await snapshot();
  const [item] = await store.undecided(0);
  await store.begin(item!.snapshot.id, now);
  await decider().tick();
  expect(await store.list({ limit: 1 })).toEqual([]);
  now += 61_000;
  await decider().tick();
  expect(asked).toEqual([]);
  await expectWait('FAILED', 'INTERRUPTED', 'DATA_UNAVAILABLE');
});

describe('the database, whatever the application believes', () => {
  it('refuses to select an expired proposal, and keeps the run open', async () => {
    await snapshot();
    const [item] = await store.undecided(0);
    const candidate = item!.evaluations[0]!.candidates[0]!;
    const runId = (await store.begin(item!.snapshot.id, now))!;
    const run = await api.decide({
      schemaVersion: '1.0',
      runId,
      snapshot: item!.snapshot,
      macro: item!.macro!,
      evaluations: item!.evaluations,
      limits: config.llm.limits,
    });
    expect(run.decision.action).toBe('SELECT');
    const finish = (status: 'SUCCEEDED' | 'FAILED', at: number) =>
      store.finish(runId, {
        status,
        errorCode: status === 'FAILED' ? 'X' : null,
        decision: run.decision,
        run,
        at,
      });
    const expiry = Date.parse(candidate.expiresAt);
    await expect(finish('SUCCEEDED', expiry)).rejects.toThrow('may not be selected');
    await expect(finish('FAILED', now)).rejects.toThrow('may not be selected');
    expect(await prisma.llmToolCall.count()).toBe(0);
    await finish('SUCCEEDED', expiry - 1);
    await expect(finish('SUCCEEDED', now)).rejects.toThrow('not open');
  });
  it('refuses to rewrite the journal', async () => {
    await snapshot();
    await decider().tick();
    for (const [sql, message] of [
      [`UPDATE analysis_runs SET model_id = 'x'`, 'immutable'],
      [`UPDATE llm_tool_calls SET tool_name = 'x'`, 'append-only'],
      [`DELETE FROM llm_tool_calls`, 'append-only'],
      [`UPDATE trade_decisions SET summary = 'x'`, 'append-only'],
      [`DELETE FROM trade_decisions`, 'append-only'],
    ] as const)
      await expect(prisma.$executeRawUnsafe(sql), sql).rejects.toThrow(message);
  });
});
