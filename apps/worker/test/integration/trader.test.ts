import { loadConfig } from '@xau/config';
import type { Quote } from '@xau/contracts';
import {
  addPolicy,
  CalendarStore,
  createPrisma,
  DecisionStore,
  initPaperAccount,
  MarketStore,
  PaperAdapter,
  stopEntries,
  StrategyStore,
  type Feed,
} from '@xau/db';
import { testDatabaseUrl, testEnv } from '@xau/db/testing';
import {
  EXAMPLE_RISK_POLICY,
  MINUTE,
  recentExpectedOpens,
  SimulatedCalendar,
  SimulatedMarketSource,
  WINDOW,
  type PaperFault,
  type PaperState,
} from '@xau/trading-domain';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Analyst, HttpAnalysisApi } from '../../src/analyst.js';
import { CalendarIngestor } from '../../src/calendar-ingestor.js';
import { Decider } from '../../src/decider.js';
import { MarketIngestor } from '../../src/market-ingestor.js';
import { Trader } from '../../src/trader.js';
import { ANALYSIS_URL } from './analysis-service.js';

const prisma = createPrisma(testDatabaseUrl('xauusd_worker_test'));
const config = loadConfig(testEnv('xauusd_worker_test'));
const feed: Feed = { id: 'simulator-1', source: 'SIMULATED' };
const market = new MarketStore(prisma, feed);
const calendars = new CalendarStore(prisma);
const api = new HttpAnalysisApi(ANALYSIS_URL, 5000);
const required = ['a', 'b'];
/** A time at which the simulated market with seed 1 happens to hold a setup. */
const SETUP = Date.parse('2026-11-09T15:30:01Z');
let now: number;
let accountId: string;
let faults: PaperFault[];
const source = new SimulatedMarketSource({ now: () => now });
const { terms } = config.paper;

const trader = (over: Partial<ConstructorParameters<typeof Trader>[0]> = {}) =>
  new Trader({
    prisma,
    feedId: feed.id,
    market,
    calendar: calendars,
    requiredCalendars: required,
    marketLimits: config.market.limits,
    calendarLimits: config.calendar.limits,
    terms,
    riskTimeZone: 'UTC',
    now: () => now,
    adapter: (id) => {
      const adapter = new PaperAdapter(prisma, id, terms);
      adapter.faults = faults;
      return adapter;
    },
    ...over,
  });
const ingestor = () =>
  new MarketIngestor({
    source,
    store: market,
    analyst: new Analyst(api, new StrategyStore(prisma), ['trend_pullback_v1@1.0.1']),
    calendar: { store: calendars, required, limits: config.calendar.limits },
    feed,
    brokerAliases: ['XAUUSD.sim'],
    limits: config.market.limits,
    quoteRetentionHours: 1,
    now: () => now,
    historyStart: (tf, at) => recentExpectedOpens(tf, at, WINDOW[tf])[0]!,
  });
/** Records the proposal of SETUP and the fake model's selection of it. */
const select = async () => {
  await new Decider({
    api,
    store: new DecisionStore(prisma, feed.id),
    limits: config.llm.limits,
    now: () => now,
  }).tick();
  expect(await prisma.tradeDecision.count({ where: { action: 'SELECT' } })).toBe(1);
};
const start = () =>
  prisma.controlState.update({ where: { accountId }, data: { status: 'RUNNING', reason: null } });
/** A quote at a chosen price, some seconds later. */
const price = async (bid: number, seconds = 1) => {
  now += seconds * 1000;
  const quote: Quote = {
    ...(await source.getQuote('XAUUSD')),
    bid: bid.toFixed(2),
    ask: (bid + 0.25).toFixed(2),
  };
  await market.saveQuote(quote);
};
const control = () => prisma.controlState.findUniqueOrThrow({ where: { accountId } });
const intents = () => prisma.orderIntent.findMany({ orderBy: { createdAt: 'asc' } });
const only = async () => {
  const rows = await intents();
  expect(rows).toHaveLength(1);
  return rows[0]!;
};
const check = () => prisma.riskCheck.findFirstOrThrow();
const position = () => prisma.position.findFirstOrThrow();
const ledger = () => prisma.riskLedger.findUniqueOrThrow({ where: { accountId } });
const broker = async () =>
  (await prisma.simulatorAccount.findUniqueOrThrow({ where: { accountId } }))
    .state as unknown as PaperState;
const expectNoTrade = async () => {
  expect((await broker()).deals).toEqual([]);
  expect((await broker()).balance).toBe('10000.00');
  expect(await prisma.position.count()).toBe(0);
  expect(await prisma.riskReservation.count({ where: { state: 'ACTIVE' } })).toBe(0);
};
/** A running trader that has just opened the position. */
const opened = async (...script: PaperFault[]) => {
  faults.push(...script);
  const t = trader();
  await t.tick();
  await start();
  await select();
  await t.tick();
  return t;
};

beforeEach(async () => {
  now = SETUP;
  faults = [];
  await prisma.$executeRawUnsafe(
    'TRUNCATE audit_events, broker_accounts, users, macro_snapshots, calendar_sources, economic_events, economic_event_versions, strategies, market_snapshots, quotes, bars, instrument_specs, market_feeds CASCADE',
  );
  const { id: ownerId } = await prisma.user.create({
    data: { email: 'a@b.test', passwordHash: 'x' },
  });
  const account = await prisma.brokerAccount.create({
    data: {
      ownerId,
      mode: 'PAPER',
      brokerServer: 'simulator',
      accountIdentifier: 'SIM-1',
      currency: 'USD',
      expectedTradeMode: 'SIMULATED',
      enabled: true,
      control: { create: {} },
    },
  });
  accountId = account.id;
  await prisma.$transaction((tx) => initPaperAccount(tx, accountId, '10000.00'));
  const providers = required.map((id) => new SimulatedCalendar(id, () => now, 1));
  await new CalendarIngestor({ providers, store: calendars, now: () => now }).tick();
  await ingestor().tick();
});
afterAll(() => prisma.$disconnect());

describe('a selected proposal', () => {
  it('becomes one protected position, sized by the risk engine', async () => {
    await opened();
    const { verdict, reasons, estimatedLoss, budget } = await check();
    expect([verdict, reasons]).toEqual(['APPROVED', []]);
    expect(estimatedLoss!.lte(budget)).toBe(true);
    expect(budget.toNumber()).toBe(25);
    const intent = await only();
    expect(intent.state).toBe('FILLED');
    const p = await position();
    expect(p).toMatchObject({ status: 'OPEN_PROTECTED', openIntentId: intent.id });
    expect(p.initialRisk.equals(estimatedLoss!)).toBe(true);
    expect(await prisma.riskReservation.findFirstOrThrow()).toMatchObject({ state: 'CONSUMED' });
    const events = await prisma.intentEvent.findMany({ orderBy: { id: 'asc' } });
    expect(events.map((e) => e.to)).toEqual(['APPROVED', 'DISPATCHING', 'FILLED']);
    expect((await ledger()).entriesToday).toBe(1);
    expect((await control()).status).toBe('RUNNING');
  });
  it('loses no more than planned at its stop, and is journalled', async () => {
    const t = await opened();
    const { stopLoss, side } = await position();
    const stop = stopLoss!.toNumber();
    await price(side === 'BUY' ? stop : stop - 0.25);
    await t.tick();
    const p = await position();
    expect(p).toMatchObject({ status: 'CLOSED', exitReason: 'STOP_LOSS' });
    expect(p.realizedPnl.isNegative()).toBe(true);
    expect(p.realizedPnl.abs().lte(p.initialRisk)).toBe(true);
    expect(await ledger()).toMatchObject({ consecutiveLosses: 1 });
    expect((await ledger()).balance.toFixed(2)).toBe((await broker()).balance);
  });
  it('checks stops against bars after the worker was away', async () => {
    const t = await opened();
    const state = await broker();
    const p = state.positions[0]!;
    // Move the stop to just inside the next bars, so only their extremes can reach it.
    now += 21 * MINUTE;
    await ingestor().tick();
    const bars = await market.loadBars('M5', SETUP, now, 2);
    const worst =
      p.side === 'BUY'
        ? Math.min(...bars.map((b) => Number(b.low)))
        : Math.max(...bars.map((b) => Number(b.high) + b.spreadPoints / 100));
    p.stopLoss = worst.toFixed(2);
    await prisma.simulatorAccount.update({ where: { accountId }, data: { state: state as never } });
    await t.tick();
    expect(await position()).toMatchObject({ status: 'CLOSED', exitReason: 'STOP_LOSS' });
  });
  it('waits rather than guess when those bars are missing', async () => {
    const t = await opened();
    await price((await position()).averageEntry.toNumber(), 20 * 60);
    await expect(t.tick()).rejects.toThrow('Waiting for bars');
    expect((await position()).status).toBe('OPEN_PROTECTED');
  });
});

describe('no trade', () => {
  const refused = async (...reasons: string[]) => {
    expect(await check()).toMatchObject({ verdict: 'REJECTED', reasons });
    expect(await intents()).toEqual([]);
    await expectNoTrade();
  };
  it('while paused, which is how every account starts', async () => {
    await select();
    await trader().tick();
    await refused('ENTRIES_NOT_ACTIVE');
  });
  it('after a restart, until an operator starts it again', async () => {
    const t = trader();
    await t.tick();
    await start();
    await t.release();
    await select();
    await trader().tick();
    expect(await control()).toMatchObject({ status: 'PAUSED', reason: 'WORKER_RESTARTED' });
    await refused('ENTRIES_NOT_ACTIVE');
  });
  it('on a selection that was made too long ago', async () => {
    const t = trader();
    await t.tick();
    await start();
    await select();
    now += 31_000;
    await ingestor().tick();
    await t.tick();
    expect((await check()).reasons).toContain('DECISION_TOO_OLD');
    await expectNoTrade();
  });
  it('when prices stop', async () => {
    const t = trader();
    await t.tick();
    await start();
    await select();
    now += 5000;
    await t.tick();
    await refused('MARKET_NOT_FRESH', 'QUOTE_STALE');
  });
  it('when the calendar became stale after the selection', async () => {
    const t = trader();
    await t.tick();
    await start();
    await select();
    await prisma.$executeRawUnsafe('TRUNCATE calendar_sources CASCADE');
    await t.tick();
    await refused('NEWS:CALENDAR_UNAVAILABLE');
  });
  it('on an account that is not simulated', async () => {
    const t = trader();
    await prisma.controlState.delete({ where: { accountId } });
    await prisma.brokerAccount.update({
      where: { id: accountId },
      data: { mode: 'DEMO', expectedTradeMode: 'DEMO' },
    });
    await prisma.controlState.create({ data: { accountId, mode: 'DEMO', status: 'RUNNING' } });
    await select();
    await t.tick();
    expect(await prisma.riskCheck.count()).toBe(0);
    await expectNoTrade();
  });
});

describe('stopping', () => {
  /** Runs `during` after the approval committed and before the order is claimed. */
  const between = async (during: () => Promise<unknown>) => {
    const t = trader({
      market: new Proxy(market, {
        get(target, key) {
          const value = Reflect.get(target, key) as unknown;
          if (typeof value !== 'function') return value;
          return async (...args: unknown[]) => {
            if (
              key === 'latestQuote' &&
              (await prisma.orderIntent.count({ where: { state: 'APPROVED' } }))
            )
              await during();
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        },
      }),
    });
    await t.tick();
    await start();
    await select();
    await t.tick();
    return t;
  };
  const stop = (status: 'PAUSED' | 'HALTED', flatten = false) =>
    prisma.$transaction((tx) =>
      stopEntries(tx, { accountId, status, reason: 'OPERATOR', flatten, at: now }),
    );
  it.each(['PAUSED', 'HALTED'] as const)('%s voids an order already approved', async (status) => {
    await between(() => stop(status));
    expect(await only()).toMatchObject({
      state: 'EXPIRED',
      reasons: ['ENTRIES_NOT_ACTIVE', 'STALE_STOP_EPOCH'],
    });
    await expectNoTrade();
  });
  it('voids it even if entries were started again in between', async () => {
    await between(async () => {
      await stop('PAUSED');
      await start();
    });
    expect(await only()).toMatchObject({ state: 'EXPIRED', reasons: ['STALE_STOP_EPOCH'] });
    await expectNoTrade();
  });
  it('a new policy voids it too', async () => {
    await between(() =>
      prisma.$transaction((tx) =>
        addPolicy(tx, accountId, { ...EXAMPLE_RISK_POLICY, riskPerTradePct: '0.10' }, null),
      ),
    );
    expect(await only()).toMatchObject({ state: 'EXPIRED', reasons: ['POLICY_CHANGED'] });
    await expectNoTrade();
  });
  it('wins even after the order was claimed', async () => {
    class Late extends PaperAdapter {
      override async execute(...args: Parameters<PaperAdapter['execute']>) {
        await stop('HALTED');
        return super.execute(...args);
      }
    }
    const t = trader({ adapter: (id) => new Late(prisma, id, terms) });
    await t.tick();
    await start();
    await select();
    await t.tick();
    expect(await only()).toMatchObject({ state: 'REJECTED' });
    await expectNoTrade();
  });
  it('a pause leaves the position and its stop alone', async () => {
    const t = await opened();
    await stop('PAUSED');
    await t.tick();
    expect((await position()).status).toBe('OPEN_PROTECTED');
    const { stopLoss, side } = await position();
    await price(side === 'BUY' ? stopLoss!.toNumber() - 1 : stopLoss!.toNumber() + 1);
    await t.tick();
    expect((await position()).status).toBe('CLOSED');
  });
  it('a flatten closes the position once, even while halted', async () => {
    const t = await opened();
    await stop('HALTED', true);
    await t.tick();
    await t.tick();
    expect(await position()).toMatchObject({ status: 'CLOSED', exitReason: 'CLOSED' });
    expect((await intents()).map((i) => [i.operation, i.state])).toEqual([
      ['OPEN', 'FILLED'],
      ['CLOSE', 'FILLED'],
    ]);
    expect(await control()).toMatchObject({ status: 'HALTED', flattenRequestedAt: null });
  });
  it('a flatten keeps trying after a refusal, and waits for a current price', async () => {
    const t = await opened();
    faults.push('REJECT');
    await stop('PAUSED', true);
    await t.tick();
    expect((await position()).status).toBe('OPEN_PROTECTED');
    now += 10_000;
    await t.tick();
    expect(await intents()).toHaveLength(2);
    await price((await position()).averageEntry.toNumber());
    await t.tick();
    expect((await position()).status).toBe('CLOSED');
  });
  it('never weakens a halt', async () => {
    await stop('HALTED');
    await stop('PAUSED');
    expect(await control()).toMatchObject({ status: 'HALTED', stopEpoch: 1 });
  });
});

describe('an uncertain outcome', () => {
  it('that was a fill is found, never repeated, and pauses entries', async () => {
    const t = await opened('LOST_REPLY');
    expect((await only()).state).toBe('UNKNOWN');
    expect(await control()).toMatchObject({ status: 'PAUSED', reason: 'UNKNOWN_OUTCOME' });
    expect(await prisma.riskReservation.count({ where: { state: 'ACTIVE' } })).toBe(1);
    await t.tick();
    expect((await only()).state).toBe('FILLED');
    expect((await position()).status).toBe('OPEN_PROTECTED');
    expect((await broker()).orders).toHaveLength(1);
  });
  it('stays unknown, with its risk reserved, until the order can no longer arrive', async () => {
    const t = await opened('LOST_REQUEST');
    await t.tick();
    expect((await only()).state).toBe('UNKNOWN');
    expect(await prisma.riskReservation.count({ where: { state: 'ACTIVE' } })).toBe(1);
    now = (await only()).expiresAt.getTime() + 5001;
    await t.tick();
    expect(await only()).toMatchObject({ state: 'REJECTED', reasons: ['NEVER_ARRIVED'] });
    await expectNoTrade();
  });
  it('after a crash between trading and recording is recovered by the next worker', async () => {
    class Crash extends PaperAdapter {
      override async execute(...args: Parameters<PaperAdapter['execute']>): Promise<never> {
        await super.execute(...args);
        throw new Error('crash');
      }
    }
    const t = trader({ adapter: (id) => new Crash(prisma, id, terms) });
    await t.tick();
    await start();
    await select();
    await expect(t.tick()).rejects.toThrow('crash');
    expect((await only()).state).toBe('DISPATCHING');

    const next = trader();
    await next.tick();
    // The first worker's lease still runs.
    expect((await only()).state).toBe('DISPATCHING');
    now += 15_001;
    await next.tick();
    expect((await only()).state).toBe('FILLED');
    expect((await broker()).orders).toHaveLength(1);
    expect((await control()).status).toBe('PAUSED');
  });
  it('that was partial keeps the real size and its share of the risk', async () => {
    await opened('PARTIAL');
    const intent = await only();
    expect(intent).toMatchObject({ state: 'CANCELLED', reasons: ['REMAINDER_CANCELLED'] });
    const { quantity, estimatedLoss } = await check();
    const p = await position();
    expect(p.quantity.lt(quantity!)).toBe(true);
    expect(p.quantity.equals(intent.filledQuantity)).toBe(true);
    expect(p.initialRisk.lt(estimatedLoss!)).toBe(true);
  });
  it('that was a refusal releases the risk', async () => {
    await opened('REJECT');
    expect(await only()).toMatchObject({ state: 'REJECTED', reasons: ['BROKER_REJECTED'] });
    await expectNoTrade();
  });
});

describe('a position without its stop', () => {
  it('pauses entries and is repaired', async () => {
    const t = await opened('NO_PROTECTION');
    expect((await position()).status).toBe('OPEN_UNPROTECTED');
    await t.tick();
    expect((await position()).status).toBe('OPEN_PROTECTED');
    expect(await control()).toMatchObject({ status: 'PAUSED', reason: 'MISSING_PROTECTION' });
  });
  it('is closed if the repair fails', async () => {
    const t = await opened('NO_PROTECTION', 'REJECT');
    await t.tick();
    await t.tick();
    expect((await intents()).map((i) => [i.operation, i.state])).toEqual([
      ['OPEN', 'FILLED'],
      ['MODIFY_PROTECTION', 'REJECTED'],
      ['CLOSE', 'FILLED'],
    ]);
    expect((await position()).status).toBe('CLOSED');
  });
});

describe('many workers', () => {
  it('trade a selection once', async () => {
    const traders = Array.from({ length: 4 }, () => trader());
    await traders[0]!.tick();
    await start();
    await select();
    await Promise.all(traders.flatMap((t) => [t.tick(), t.tick()]).map((p) => p.catch(() => null)));
    await traders[0]!.tick();
    expect((await broker()).deals).toHaveLength(1);
    expect(await prisma.position.count()).toBe(1);
    expect(await prisma.riskCheck.count()).toBe(1);
  });
  it('take over only once the lease has run out, and then pause', async () => {
    const t = await opened();
    const other = trader();
    await other.tick();
    expect((await control()).runnerId).toBe(t.runnerId);
    now += 15_001;
    await price((await position()).averageEntry.toNumber(), 0);
    await other.tick();
    expect(await control()).toMatchObject({ runnerId: other.runnerId, status: 'PAUSED' });
  });
});

describe('halts', () => {
  const tamper = async (change: (state: PaperState) => void) => {
    const state = await broker();
    change(state);
    await prisma.simulatorAccount.update({ where: { accountId }, data: { state: state as never } });
  };
  it('on a position nobody ordered', async () => {
    const t = await opened();
    await tamper((s) => s.positions.push({ ...s.positions[0]!, positionId: 'manual' }));
    await t.tick();
    expect(await control()).toMatchObject({ status: 'HALTED', reason: 'UNRECOGNISED_EXPOSURE' });
  });
  it('when a position disappears without a deal', async () => {
    const t = await opened();
    await tamper((s) => (s.positions = []));
    await t.tick();
    expect(await control()).toMatchObject({ status: 'HALTED', reason: 'UNRECOGNISED_EXPOSURE' });
  });
  it('when the balance cannot be explained', async () => {
    const t = await opened();
    await tamper((s) => (s.balance = '12345.00'));
    await t.tick();
    expect(await control()).toMatchObject({ status: 'HALTED', reason: 'BALANCE_UNEXPLAINED' });
  });
  it('on drawdown, counting losses that are still open', async () => {
    const t = await opened();
    const p = await position();
    await tamper((s) => Object.assign(s.positions[0]!, { stopLoss: null, takeProfit: null }));
    const move = 320 / (100 * p.quantity.toNumber());
    await price(p.averageEntry.toNumber() + (p.side === 'BUY' ? -move : move));
    await t.tick();
    expect(await control()).toMatchObject({ status: 'HALTED', reason: 'DRAWDOWN_LIMIT' });
  });
});

it('pauses for the rest of the day at the daily loss limit, and the next day starts fresh', async () => {
  const t = await opened();
  const p = await position();
  const stop = p.stopLoss!.toNumber();
  // A gap far beyond the stop loses more than planned: 1% of 10,000.
  const move = 110 / (100 * p.quantity.toNumber());
  await price(p.side === 'BUY' ? stop - move : stop + move);
  await t.tick();
  expect(await control()).toMatchObject({ status: 'PAUSED', reason: 'DAILY_LOSS_LIMIT' });
  const { equity } = await ledger();
  now = Date.parse('2026-11-10T00:00:01Z');
  await t.tick();
  expect(await ledger()).toMatchObject({ tradingDay: '2026-11-10', entriesToday: 0 });
  expect((await ledger()).baselineEquity.equals(equity)).toBe(true);
  // Only an operator starts again.
  expect((await control()).status).toBe('PAUSED');
});

describe('the database, whatever the application believes', () => {
  const insert = async (over: Record<string, string> = {}) => {
    const c = await prisma.riskCheck.findFirst();
    const v = {
      risk_check_id: c ? `'${c.id}'` : 'NULL',
      state: `'APPROVED'`,
      document: `'{"stopEpoch":0}'`,
      operation: `'OPEN'`,
      ...over,
    };
    return prisma.$executeRawUnsafe(
      `INSERT INTO order_intents (id, account_id, idempotency_key, expires_at, created_at, updated_at, ${Object.keys(v).join()})
       VALUES (gen_random_uuid(), '${accountId}', gen_random_uuid()::text, now() + interval '1 minute', now(), now(), ${Object.values(v).join()})`,
    );
  };
  it('refuses an entry without an approved check, or while paused', async () => {
    await expect(insert()).rejects.toThrow('not authorised');
    await select();
    await trader().tick();
    await expect(insert()).rejects.toThrow('not authorised');
    await start();
    await expect(insert()).rejects.toThrow('not authorised');
    await expect(insert({ state: `'FILLED'` })).rejects.toThrow('must start as APPROVED');
  });
  it('refuses any order on a demo account', async () => {
    await prisma.controlState.delete({ where: { accountId } });
    await prisma.brokerAccount.update({
      where: { id: accountId },
      data: { mode: 'DEMO', expectedTradeMode: 'DEMO' },
    });
    await expect(insert({ operation: `'CLOSE'` })).rejects.toThrow(
      'only possible on an enabled simulated',
    );
  });
  it('refuses to rewrite orders, checks, policies or deals', async () => {
    await opened();
    for (const [sql, message] of [
      [`UPDATE order_intents SET state = 'APPROVED'`, 'cannot move from FILLED'],
      [`UPDATE order_intents SET document = '{}'`, 'cannot be altered'],
      [`DELETE FROM order_intents`, 'cannot be deleted'],
      [`UPDATE risk_checks SET budget = 1000`, 'append-only'],
      [`UPDATE risk_policies SET limits_json = '{}'`, 'append-only'],
      [`UPDATE deals SET profit = 1000`, 'append-only'],
      [`DELETE FROM intent_events`, 'append-only'],
    ] as const)
      await expect(prisma.$executeRawUnsafe(sql), sql).rejects.toThrow(message);
    await expect(
      prisma.position.create({
        data: {
          ...(await position()),
          id: undefined as never,
          externalId: 'second',
          openIntentId: accountId,
        },
      }),
    ).rejects.toThrow();
  });
  it('knows the same order states as the domain', async () => {
    const { INTENT_TRANSITIONS } = await import('@xau/trading-domain');
    const [{ src }] = await prisma.$queryRawUnsafe<[{ src: string }]>(
      `SELECT prosrc AS src FROM pg_proc WHERE proname = 'refuse_intent_change'`,
    );
    const inDatabase = [...src.matchAll(/'([A-Z]+)>([A-Z]+)'/g)].map((m) => `${m[1]}>${m[2]}`);
    const inDomain = Object.entries(INTENT_TRANSITIONS).flatMap(([from, to]) =>
      to.map((t) => `${from}>${t}`),
    );
    expect(inDatabase.sort()).toEqual(inDomain.sort());
  });
});
