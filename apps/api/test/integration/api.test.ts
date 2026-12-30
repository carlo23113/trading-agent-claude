import type { INestApplication } from '@nestjs/common';
import { hash } from 'argon2';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { stepAt, totp } from '../../src/modules/auth/totp.js';
import { loadConfig } from '@xau/config';
import { parseContract, type Decision, type StrategyEvaluation } from '@xau/contracts';
import {
  BacktestStore,
  CalendarStore,
  createPrisma,
  DecisionStore,
  initPaperAccount,
  MarketStore,
  StrategyStore,
} from '@xau/db';
import { loadFixture } from '@xau/test-fixtures';
import { randomUUID } from 'node:crypto';
import { testEnv } from '@xau/db/testing';
import {
  barOpen,
  EXAMPLE_RISK_POLICY,
  DAY,
  DURATION,
  HOUR,
  iso,
  SimulatedCalendar,
  simulatedCalendarIds,
  SimulatedMarketSource,
} from '@xau/trading-domain';

// Port 9 is the discard port: analysis is deliberately down in these tests.
const testConfig = (over: Record<string, string> = {}) =>
  loadConfig({ ...testEnv('xauusd_test'), ANALYSIS_BASE_URL: 'http://127.0.0.1:9', ...over });

const config = testConfig();
const prisma = createPrisma(config.databaseUrl);
const PASSWORD = 'correct horse battery';
let passwordHash: string;
let app: INestApplication;
let ownerId: string;
let accountId: string;

const start = async (cfg = config) => {
  const instance = await createApp(cfg, []);
  await instance.init();
  return instance;
};
const reset = () =>
  prisma.$executeRawUnsafe(
    'TRUNCATE backtest_trades, backtest_runs, datasets, audit_events, control_state, broker_accounts, sessions, users, macro_snapshots, calendar_sources, economic_events, economic_event_versions, strategies, market_snapshots, quotes, bars, instrument_specs, market_feeds CASCADE',
  );
const createAccount = (owner: string, identifier: string, mode: 'PAPER' | 'DEMO' = 'PAPER') =>
  prisma.brokerAccount.create({
    data: {
      ownerId: owner,
      mode,
      brokerServer: 'simulator',
      accountIdentifier: identifier,
      currency: 'USD',
      expectedTradeMode: mode === 'DEMO' ? 'DEMO' : 'SIMULATED',
      control: { create: {} },
    },
  });
const login = (email = 'owner@example.test', password = PASSWORD) =>
  request(app.getHttpServer())
    .post('/api/v1/auth/login')
    .set('Origin', config.webOrigin)
    .send({ email, password });

beforeAll(async () => {
  passwordHash = await hash(PASSWORD);
});
beforeEach(async () => {
  await reset();
  const owner = await prisma.user.create({
    data: { email: 'owner@example.test', passwordHash, role: 'OWNER' },
  });
  ownerId = owner.id;
  accountId = (await createAccount(ownerId, 'SIM-1')).id;
  // A fresh app per test also gives each test its own rate-limit budget.
  await app?.close();
  app = await start();
});
afterAll(async () => {
  await app?.close();
  await prisma.$disconnect();
});

describe('health', () => {
  it('reports liveness, and degraded readiness while analysis is down', async () => {
    await request(app.getHttpServer()).get('/api/v1/health').expect(200, { status: 'ok' });
    const ready = await request(app.getHttpServer()).get('/api/v1/ready').expect(200);
    expect(ready.body).toEqual({
      status: 'degraded',
      checks: { database: 'up', redis: 'up', analysis: 'down' },
    });
  });
  it('returns 503 when Redis is down', async () => {
    const broken = await start(testConfig({ REDIS_URL: 'redis://127.0.0.1:9' }));
    const ready = await request(broken.getHttpServer()).get('/api/v1/ready').expect(503);
    expect(ready.body.checks.redis).toBe('down');
    await broken.close();
  });
  it('labels the system as simulated PAPER with no live capability', async () => {
    const { body } = await request(app.getHttpServer()).get('/api/v1/system/status').expect(200);
    expect(body).toMatchObject({
      requestedMode: 'DEMO',
      effectiveMode: 'PAPER',
      executionSource: 'SIMULATED',
      startsPaused: true,
      liveCapable: false,
    });
  });
});

describe('auth', () => {
  it('requires a session and uses the error envelope', async () => {
    const { body } = await request(app.getHttpServer()).get('/api/v1/auth/me').expect(401);
    expect(body).toEqual({
      code: 'UNAUTHENTICATED',
      message: expect.any(String),
      correlationId: expect.any(String),
      details: [],
    });
  });
  it('logs in, stores only a token hash, and revokes on logout', async () => {
    const response = await login().expect(200);
    const cookie = response.headers['set-cookie']![0]!;
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    const token = /xau_session=([^;]+)/.exec(cookie)![1]!;
    expect((await prisma.session.findFirstOrThrow()).tokenHash).not.toContain(token);

    const server = app.getHttpServer();
    await request(server).get('/api/v1/auth/me').set('Cookie', cookie).expect(200);
    await request(server)
      .post('/api/v1/auth/logout')
      .set('Cookie', cookie)
      .set('Origin', config.webOrigin)
      .expect(204);
    await request(server).get('/api/v1/auth/me').set('Cookie', cookie).expect(401);
    const events = await prisma.auditEvent.findMany({ orderBy: { createdAt: 'asc' } });
    expect(events.map((e) => e.eventType)).toEqual(['auth.login', 'auth.logout']);
  });
  it('gives the same answer for a wrong password and an unknown user', async () => {
    const wrong = await login('owner@example.test', 'nope').expect(401);
    const unknown = await login('ghost@example.test', 'nope').expect(401);
    expect(wrong.body.code).toBe('INVALID_CREDENTIALS');
    expect({ ...wrong.body, correlationId: '' }).toEqual({ ...unknown.body, correlationId: '' });
  });
  it('rejects expired sessions and disabled users', async () => {
    const cookie = (await login().expect(200)).headers['set-cookie']![0]!;
    const me = () => request(app.getHttpServer()).get('/api/v1/auth/me').set('Cookie', cookie);
    await prisma.user.update({ where: { id: ownerId }, data: { disabledAt: new Date() } });
    await me().expect(401);
    await prisma.user.update({ where: { id: ownerId }, data: { disabledAt: null } });
    await me().expect(200);
    await prisma.session.updateMany({
      data: { createdAt: new Date(Date.now() - 10_000), expiresAt: new Date(Date.now() - 1000) },
    });
    await me().expect(401);
  });
  it.each([undefined, 'https://evil.example'])('refuses a mutation from origin %s', async (o) => {
    const req = request(app.getHttpServer()).post('/api/v1/auth/login');
    if (o) req.set('Origin', o);
    const { body } = await req.send({ email: 'owner@example.test', password: PASSWORD });
    expect(body.code).toBe('ORIGIN_REFUSED');
  });
  it('rejects unknown fields and oversized bodies', async () => {
    const post = (body: object) =>
      request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .set('Origin', config.webOrigin)
        .send(body);
    await post({ email: 'a@b.co', password: 'x', role: 'OWNER' }).expect(422);
    await post({ email: 'a@b.co', password: 'x'.repeat(40_000) }).expect(413);
  });
  it('rate-limits login attempts', async () => {
    for (let i = 0; i < 10; i++) await login('owner@example.test', 'nope').expect(401);
    await login().expect(429);
  });
});

describe('account status', () => {
  it('shows the owner a paused, masked account and hides everyone else’s', async () => {
    const other = await prisma.user.create({ data: { email: 'b@example.test', passwordHash } });
    const foreign = await createAccount(other.id, 'SIM-2');
    const cookie = (await login().expect(200)).headers['set-cookie']![0]!;
    const get = (id: string) =>
      request(app.getHttpServer()).get(`/api/v1/accounts/${id}/status`).set('Cookie', cookie);

    const { body } = await get(accountId).expect(200);
    expect(body).toMatchObject({ mode: 'PAPER', runState: 'PAUSED', maskedAccount: '••••-1' });
    await get(foreign.id).expect(404);
    await get('not-a-uuid').expect(422);
    await request(app.getHttpServer()).get(`/api/v1/accounts/${accountId}/status`).expect(401);
  });
});

describe('market', () => {
  let cookie: string;
  const store = new MarketStore(prisma, { id: config.market.feedId, source: 'SIMULATED' });
  const source = new SimulatedMarketSource({ now: Date.now });
  const get = (path: string) =>
    request(app.getHttpServer()).get(`/api/v1/${path}`).set('Cookie', cookie);
  const latest = (id = accountId) => get(`market/snapshot/latest?accountId=${id}`);
  const barsUrl = (over: Record<string, string> = {}) =>
    `market/bars?${new URLSearchParams({
      symbol: 'XAUUSD',
      tf: 'M5',
      from: '2026-12-02T12:00:00Z',
      to: '2026-12-02T13:00:00Z',
      ...over,
    })}`;

  beforeEach(async () => {
    cookie = (await login().expect(200)).headers['set-cookie']![0]!;
    await store.register();
  });

  it('is UNAVAILABLE, not an error, before any data exists', async () => {
    const { body } = await latest().expect(200);
    expect(body).toMatchObject({ quote: null, snapshot: null, health: { status: 'UNAVAILABLE' } });
  });
  it('returns the stored quote, and calls it stale once it is too old', async () => {
    await store.saveInstrument(await source.getInstrument('XAUUSD'));
    const quote = await source.getQuote('XAUUSD');
    const old = iso(Date.parse(quote.brokerAt) - 60_000);
    await store.saveQuote({ ...quote, brokerAt: old });
    const { body } = await latest().expect(200);
    expect(parseContract('Quote', body.quote).bid).toBe(quote.bid);
    expect(body.health.quoteAgeMs).toBeGreaterThan(60_000);
    expect(body.health.status).not.toBe('FRESH');
  });
  it('never shows simulated prices for a DEMO account', async () => {
    await store.saveInstrument(await source.getInstrument('XAUUSD'));
    await store.saveQuote(await source.getQuote('XAUUSD'));
    const demo = await createAccount(ownerId, 'D-1', 'DEMO');
    const { body } = await latest(demo.id).expect(200);
    expect(body).toMatchObject({ quote: null, health: { status: 'UNAVAILABLE' } });
  });
  it('returns labelled closed bars and names the missing ones', async () => {
    await store.saveInstrument(await source.getInstrument('XAUUSD'));
    const bars = await source.getBars(
      'XAUUSD',
      'M5',
      '2026-12-02T12:00:00Z',
      '2026-12-02T13:00:00Z',
    );
    const [lost] = bars.splice(4, 1);
    await store.saveBars('M5', bars);
    const { body } = await get(barsUrl()).expect(200);
    expect(body.source).toBe('SIMULATED');
    expect(body.bars).toEqual(bars);
    expect(body.missing).toEqual([lost!.openAt]);
  });
  it('does not report the forming bar as missing', async () => {
    const open = barOpen(Date.now(), 'H1');
    const { body } = await get(
      barsUrl({ tf: 'H1', from: iso(open - HOUR), to: iso(open + DURATION.H1) }),
    ).expect(200);
    expect(body.missing).not.toContain(iso(open));
  });
  it.each<[string, Record<string, string>]>([
    ['unlisted symbol', { symbol: 'EURUSD' }],
    ['unknown timeframe', { tf: 'M1' }],
    ['reversed range', { to: '2026-12-01T00:00:00Z' }],
    ['oversized range', { from: '2026-01-01T00:00:00Z' }],
    ['time without zone', { from: '2026-12-02T12:00:00' }],
    ['unknown parameter', { limit: '5' }],
  ])('rejects %s', async (_label, over) => {
    await get(barsUrl(over)).expect(422);
  });
  it('requires a session, and hides accounts of other owners', async () => {
    await request(app.getHttpServer()).get(`/api/v1/${barsUrl()}`).expect(401);
    const other = await prisma.user.create({ data: { email: 'c@example.test', passwordHash } });
    const foreign = await createAccount(other.id, 'SIM-3');
    await latest(foreign.id).expect(404);
    expect((await get('accounts').expect(200)).body.map((a: { id: string }) => a.id)).toEqual([
      accountId,
    ]);
  });
});

describe('strategies', () => {
  const market = new MarketStore(prisma, { id: config.market.feedId, source: 'SIMULATED' });
  const strategies = new StrategyStore(prisma);
  const source = new SimulatedMarketSource({ now: Date.now });
  let cookie: string;
  const get = (path: string) =>
    request(app.getHttpServer()).get(`/api/v1/${path}`).set('Cookie', cookie);
  const list = (query = '', id = accountId) => get(`accounts/${id}/evaluations${query}`);

  /** Stores `count` analysed snapshots; the last one holds a proposal. */
  const analysed = async (count: number) => {
    await market.register();
    const instrument = await market.saveInstrument(await source.getInstrument('XAUUSD'));
    const quote = await market.saveQuote(await source.getQuote('XAUUSD'));
    const definition = {
      strategyId: 'trend_pullback_v1',
      version: '1.0.0',
      description: 'test',
      codeHash: '0'.repeat(64),
      parameters: { min_reward_risk: '2' },
    };
    await strategies.sync([definition], ['trend_pullback_v1@1.0.0']);
    for (let n = 1; n <= count; n++) {
      const id = randomUUID();
      const trigger = Date.parse('2026-12-01T12:00:00Z') + n * 300_000;
      const candidate = { ...(loadFixture('candidate') as object), snapshotId: id };
      const evidence = (loadFixture('candidate') as { evidenceIds: string[] }).evidenceIds.map(
        (evidenceId) => ({
          evidenceId,
          kind: 'TREND',
          timeframe: 'H1',
          barOpenAt: iso(trigger - 2 * HOUR),
          availableAt: iso(trigger - HOUR),
          price: null,
          features: [],
        }),
      );
      const proposes = n === count;
      await market.saveSnapshot({
        snapshot: parseContract('MarketSnapshot', {
          ...(loadFixture('market-snapshot') as object),
          id,
          asOf: iso(trigger + 1000),
          quoteId: quote.id,
          bars: [],
          features: [],
          missingFields: [],
          status: 'FRESH',
        }),
        macro: parseContract('MacroSnapshot', {
          ...(loadFixture('macro-snapshot') as object),
          id: randomUUID(),
        }),
        triggerCloseAt: trigger,
        specId: instrument.id,
        health: { status: 'FRESH', reasons: [] },
        evaluations: [
          {
            strategyId: 'trend_pullback_v1',
            strategyVersion: '1.0.0',
            outcome: proposes ? 'CANDIDATE' : 'NO_SETUP',
            reasons: proposes ? [] : ['NO_TREND'],
            candidates: proposes ? [candidate] : [],
            evidence: proposes ? evidence : [],
          } as unknown as StrategyEvaluation,
        ],
      });
    }
  };

  beforeEach(async () => {
    cookie = (await login().expect(200)).headers['set-cookie']![0]!;
  });

  it('lists registered versions with their parameters', async () => {
    expect((await get('strategies').expect(200)).body).toEqual([]);
    await analysed(0);
    expect((await get('strategies').expect(200)).body).toMatchObject([
      { strategyId: 'trend_pullback_v1', enabled: true, parameters: { min_reward_risk: '2' } },
    ]);
  });
  it('pages through evaluations, newest first, without repeats', async () => {
    await analysed(5);
    type Page = { items: { barCloseAt: string }[]; nextCursor: string | null };
    const times: string[] = [];
    let cursor: string | null = '';
    for (let pages = 0; cursor !== null; pages++) {
      expect(pages).toBeLessThan(3);
      const { body }: { body: Page } = await list(
        `?limit=2${cursor && `&cursor=${cursor}`}`,
      ).expect(200);
      times.push(...body.items.map((i) => i.barCloseAt));
      cursor = body.nextCursor;
    }
    expect(times).toHaveLength(5);
    expect(times).toEqual([...new Set(times)].sort().reverse());
  });
  it('filters proposals and serves one by ID, labelled as simulated', async () => {
    await analysed(3);
    const { body } = await list('?outcome=CANDIDATE').expect(200);
    expect(body.items).toHaveLength(1);
    const [item] = body.items;
    expect(item.source).toBe('SIMULATED');
    parseContract('StrategyEvaluation', item.evaluation);
    expect((await get(`accounts/${accountId}/evaluations/${item.id}`).expect(200)).body).toEqual(
      item,
    );
  });
  it('shows a DEMO account nothing and hides accounts of other owners', async () => {
    await analysed(1);
    const [item] = (await list().expect(200)).body.items;
    const demo = await createAccount(ownerId, 'D-1', 'DEMO');
    expect((await list('', demo.id).expect(200)).body.items).toEqual([]);
    await get(`accounts/${demo.id}/evaluations/${item.id}`).expect(404);
    const other = await prisma.user.create({ data: { email: 'c@example.test', passwordHash } });
    const foreign = await createAccount(other.id, 'SIM-3');
    await list('', foreign.id).expect(404);
    await get(`accounts/${foreign.id}/evaluations/${item.id}`).expect(404);
    await request(app.getHttpServer()).get('/api/v1/strategies').expect(401);
  });
  it.each(['?limit=0', '?limit=201', '?outcome=BUY', '?cursor=x', '?other=1'])(
    'rejects %s',
    async (query) => {
      await list(query).expect(422);
    },
  );
  describe('decisions', () => {
    const decisions = (query = '', id = accountId) => get(`accounts/${id}/decisions${query}`);
    /** Three snapshots: the newest proposal is selected, the others wait without a model. */
    const decided = async () => {
      await analysed(3);
      const store = new DecisionStore(prisma, config.market.feedId);
      const at = Date.parse('2026-12-01T12:15:02Z');
      for (const { snapshot, evaluations } of await store.undecided(0)) {
        const [candidate] = evaluations[0]!.candidates;
        const decision: Decision = {
          schemaVersion: '1.0',
          action: candidate ? 'SELECT' : 'WAIT',
          snapshotId: snapshot.id,
          candidateId: candidate?.candidateId ?? null,
          evidenceIds: candidate?.evidenceIds ?? [],
          reasonCode: candidate ? 'SETUP_ELIGIBLE' : 'NO_SETUP',
          summary: '<img src=x onerror=alert(1)>',
        };
        const runId = (await store.begin(snapshot.id, at))!;
        const run = {
          schemaVersion: '1.0' as const,
          runId,
          snapshotId: snapshot.id,
          provider: 'MOCK',
          model: 'mock-rule-1',
          promptVersion: '1.0.0',
          promptHash: '0'.repeat(64),
          errorCode: null,
          decision,
          toolCalls: [
            {
              ordinal: 0,
              tool: 'submit_decision',
              accepted: true,
              argsHash: '1'.repeat(64),
              resultHash: null,
              latencyMs: 1,
            },
          ],
          inputTokens: 10,
          outputTokens: 5,
          latencyMs: 3,
        };
        await store.finish(runId, {
          status: candidate ? 'SUCCEEDED' : 'SKIPPED',
          errorCode: null,
          decision,
          run: candidate ? run : null,
          at,
        });
      }
    };

    it('shows how each decision was made, and which proposal was selected', async () => {
      await decided();
      const { body } = await decisions('?action=SELECT').expect(200);
      expect(body.items).toHaveLength(1);
      const [item] = body.items;
      parseContract('Decision', item.decision);
      expect(item).toMatchObject({
        source: 'SIMULATED',
        candidate: { candidateId: item.decision.candidateId },
        run: { status: 'SUCCEEDED', provider: 'MOCK', toolCalls: [{ tool: 'submit_decision' }] },
      });
    });
    it('pages newest first without repeats', async () => {
      await decided();
      const first = (await decisions('?limit=2').expect(200)).body;
      const rest = (await decisions(`?limit=2&cursor=${first.nextCursor}`).expect(200)).body;
      const ids = [...first.items, ...rest.items].map((i: { id: string }) => i.id);
      expect(ids).toEqual([...new Set(ids)].sort().reverse());
      expect(ids).toHaveLength(3);
      expect(rest.nextCursor).toBeNull();
    });
    it('shows a DEMO account nothing and hides accounts of other owners', async () => {
      await decided();
      const demo = await createAccount(ownerId, 'D-2', 'DEMO');
      expect((await decisions('', demo.id).expect(200)).body.items).toEqual([]);
      const other = await prisma.user.create({ data: { email: 'd@example.test', passwordHash } });
      const foreign = await createAccount(other.id, 'SIM-4');
      await decisions('', foreign.id).expect(404);
      await request(app.getHttpServer()).get(`/api/v1/accounts/${accountId}/decisions`).expect(401);
    });
    it.each(['?limit=0', '?action=BUY', '?cursor=x', '?other=1'])('rejects %s', async (query) => {
      await decisions(query).expect(422);
    });
    it('offers no way to write or act on a decision', async () => {
      for (const method of ['post', 'put', 'patch', 'delete'] as const)
        await request(app.getHttpServer())
          [method](`/api/v1/accounts/${accountId}/decisions`)
          .set('Cookie', cookie)
          .set('Origin', config.webOrigin)
          .expect(404);
    });
  });
  it('offers no way to change a strategy', async () => {
    await analysed(1);
    for (const method of ['post', 'put', 'patch', 'delete'] as const)
      await request(app.getHttpServer())
        [method]('/api/v1/strategies')
        .set('Cookie', cookie)
        .set('Origin', config.webOrigin)
        .expect(404);
  });
});

describe('calendar', () => {
  const store = new CalendarStore(prisma);
  let cookie: string;
  const get = (path: string) =>
    request(app.getHttpServer()).get(`/api/v1/calendar${path}`).set('Cookie', cookie);
  const poll = async (at: number, alter?: SimulatedCalendar['faults']['alter']) => {
    for (const id of simulatedCalendarIds(config.market.simulatorSeed)) {
      const provider = new SimulatedCalendar(id, () => at, config.market.simulatorSeed);
      provider.faults = alter ? { alter } : {};
      await store.savePage(
        provider,
        await provider.fetch(iso(at - 90 * DAY), iso(at + 14 * DAY)),
        at,
      );
    }
  };
  const range = (days: number) =>
    `?from=${iso(Date.now() - days * DAY)}&to=${iso(Date.now() + days * DAY)}`;

  beforeEach(async () => {
    cookie = (await login().expect(200)).headers['set-cookie']![0]!;
  });

  it('is blocked, not empty and calm, before any calendar was read', async () => {
    const { body } = await get('/status').expect(200);
    expect(parseContract('MacroSnapshot', body)).toMatchObject({
      riskFlag: 'BLOCKED',
      reasons: ['CALENDAR_UNAVAILABLE'],
    });
    expect((await get(range(30)).expect(200)).body.items).toEqual([]);
  });
  it('blocks at request time once the worker stopped polling', async () => {
    await poll(Date.now());
    expect((await get('/status').expect(200)).body.sources).toMatchObject([
      { healthy: true },
      { healthy: true },
    ]);
    await prisma.$executeRawUnsafe('TRUNCATE calendar_sources, economic_events CASCADE');
    await poll(Date.now() - 16 * 60_000);
    expect((await get('/status').expect(200)).body.reasons).toContain('CALENDAR_STALE');
  });
  it('lists every version from every source, in time order', async () => {
    await poll(Date.now() - HOUR);
    await poll(Date.now(), (e) => (e.type === 'CPI' ? { ...e, forecast: '9.9' } : e));
    const { body } = await get(range(40)).expect(200);
    expect(body.source).toBe('SIMULATED');
    type Item = { versions: { type: string; forecast: string; scheduledAt: string }[] };
    const items = body.items as Item[];
    for (const { versions } of items)
      for (const version of versions) parseContract('EconomicEvent', version);
    const cpi = items.find((i) => i.versions[0]!.type === 'CPI')!;
    expect(cpi.versions).toHaveLength(2);
    expect(cpi.versions[1]!.forecast).toBe('9.9');
    const times = items.map((i) => i.versions.at(-1)!.scheduledAt);
    expect(times).toEqual([...times].sort());
  });
  it('needs a session and a bounded range', async () => {
    await request(app.getHttpServer()).get('/api/v1/calendar/status').expect(401);
    await get('').expect(422);
    await get(range(60)).expect(422);
  });
});

describe('two-step sign-in', () => {
  let cookie: string;
  let secret: Buffer;
  /** Codes are single use, so each test spends the previous, current and next one in that order. */
  const code = (offset: -1 | 0 | 1) => totp(secret, stepAt(Date.now()) + offset);
  const wrong = () => {
    const near = [-2, -1, 0, 1, 2].map((n) => totp(secret, stepAt(Date.now()) + n));
    return ['000000', '111111', '222222', '333333', '444444', '555555'].find(
      (c) => !near.includes(c),
    )!;
  };
  const post = (path: string, body: object, as = cookie) =>
    request(app.getHttpServer())
      .post(`/api/v1/${path}`)
      .set('Cookie', as)
      .set('Origin', config.webOrigin)
      .send(body);
  const signIn = (withCode?: string) =>
    post('auth/login', { email: 'owner@example.test', password: PASSWORD, code: withCode }, '');
  const status = async () =>
    (await request(app.getHttpServer()).get('/api/v1/auth/mfa').set('Cookie', cookie).expect(200))
      .body;
  const decode = (text: string) => {
    const bits = [...text]
      .map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0'))
      .join('');
    return Buffer.from(bits.match(/.{8}/g)!.map((b) => Number.parseInt(b, 2)));
  };
  const setUp = async () => {
    const { body } = await post('auth/mfa/setup', { password: PASSWORD }).expect(200);
    secret = decode(body.secret as string);
    return body as { secret: string; uri: string };
  };
  const turnOn = async (): Promise<string[]> => {
    await setUp();
    return (await post('auth/mfa/enable', { code: code(-1) }).expect(200)).body.recoveryCodes;
  };
  const eventTypes = async () =>
    (await prisma.auditEvent.findMany({ orderBy: { id: 'asc' } })).map((e) => e.eventType);

  beforeEach(async () => {
    cookie = (await login().expect(200)).headers['set-cookie']![0]!;
  });

  it('changes nothing until a code from the app is confirmed', async () => {
    await post('auth/mfa/enable', { code: '123456' }).expect(409);
    expect((await post('auth/mfa/setup', { password: 'x' }).expect(403)).body.code).toBe(
      'WRONG_PASSWORD',
    );
    const { uri, secret: shown } = await setUp();
    expect(uri).toContain(`secret=${shown}`);
    expect(await status()).toEqual({ enabled: false, recoveryCodesLeft: 0 });
    await signIn().expect(200);
    await post('auth/mfa/enable', { code: wrong() }).expect(403);
    expect((await status()).enabled).toBe(false);
  });
  it('stores neither the secret nor a recovery code in the clear', async () => {
    const codes = await turnOn();
    const row = await prisma.userMfa.findUniqueOrThrow({ where: { userId: ownerId } });
    const stored = JSON.stringify(row);
    expect(Buffer.from(row.secret, 'base64url').includes(secret)).toBe(false);
    for (const c of codes) expect(stored).not.toContain(c.replaceAll('-', ''));
    expect(new Set(codes).size).toBe(10);
    expect(JSON.stringify(await prisma.auditEvent.findMany())).not.toContain(codes[0]);
  });
  it('ends other sessions when turned on, and cannot be set up again', async () => {
    const other = (await login().expect(200)).headers['set-cookie']![0]!;
    await turnOn();
    await post('auth/mfa/setup', { password: PASSWORD }, other).expect(401);
    expect(await status()).toEqual({ enabled: true, recoveryCodesLeft: 10 });
    // A second setup would let a password alone replace the app. The code is asked for first.
    await post('auth/mfa/setup', { password: PASSWORD }).expect(403);
    await post('auth/mfa/setup', { password: PASSWORD, code: code(0) }).expect(409);
  });
  it('asks for a code only after the right password, and takes each code once', async () => {
    await turnOn();
    const bad = await login('owner@example.test', 'nope').expect(401);
    expect(bad.body.code).toBe('INVALID_CREDENTIALS');
    expect((await signIn().expect(401)).body.code).toBe('MFA_REQUIRED');
    expect((await signIn(wrong()).expect(401)).body.code).toBe('WRONG_CODE');
    const good = code(0);
    const answers = await Promise.all([signIn(good), signIn(good)]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 401]);
    expect((await signIn(good).expect(401)).body.code).toBe('CODE_USED');
  });
  it('locks after five wrong codes sent at once, except for recovery codes', async () => {
    const [recovery] = await turnOn();
    const guesses = await Promise.all(Array.from({ length: 5 }, () => signIn(wrong())));
    expect(guesses.map((g) => g.status).sort()).toEqual([401, 401, 401, 401, 429]);
    expect((await signIn(code(0)).expect(429)).body.code).toBe('CODES_LOCKED');
    await signIn(recovery!.toLowerCase()).expect(200);
    expect((await status()).recoveryCodesLeft).toBe(9);
    await signIn(recovery).expect(401);
  });
  it('protects what allows more risk, but never stopping', async () => {
    const [recovery] = await turnOn();
    await prisma.$transaction((tx) => initPaperAccount(tx, accountId, '10000.00'));
    const at = `accounts/${accountId}`;
    const start = { password: PASSWORD, stopEpoch: 0 };
    const refused = await post(`${at}/controls/start`, start).expect(403);
    expect(refused.body.code).toBe('MFA_REQUIRED');
    await post(`${at}/controls/start`, { ...start, code: recovery }).expect(403);
    const limits = EXAMPLE_RISK_POLICY;
    await post(`${at}/risk-policies`, { password: PASSWORD, limits }).expect(403);
    await post(`${at}/controls/halt`, {}).expect(200);
    const review = { password: PASSWORD, note: 'Looked into it.' };
    await post(`${at}/controls/review`, review).expect(403);
    expect((await prisma.controlState.findFirstOrThrow()).status).toBe('HALTED');
    await post(`${at}/controls/review`, { ...review, code: code(0) }).expect(200);
    // Past the code, the usual checks still apply.
    const ready = { password: PASSWORD, stopEpoch: 2, code: code(1) };
    expect((await post(`${at}/controls/start`, ready).expect(409)).body.code).toBe('NOT_READY');
    expect(await prisma.orderIntent.count()).toBe(0);
  });
  it('is turned off with the password and a code, and all of it is recorded', async () => {
    const [recovery] = await turnOn();
    await post('auth/mfa/disable', { password: PASSWORD }).expect(403);
    await post('auth/mfa/disable', { password: PASSWORD, code: recovery }).expect(204);
    await signIn().expect(200);
    expect(await eventTypes()).toEqual([
      'auth.login',
      'auth.mfa_enabled',
      'auth.recovery_code_used',
      'auth.mfa_disabled',
      'auth.login',
    ]);
  });
  it('refuses, rather than skips, a secret it cannot read', async () => {
    await turnOn();
    await prisma.userMfa.updateMany({ data: { secret: Buffer.alloc(48).toString('base64url') } });
    await signIn(code(0)).expect(500);
  });
});

describe('controls', () => {
  let cookie: string;
  const post = (path: string, body: object = {}, id = accountId) =>
    request(app.getHttpServer())
      .post(`/api/v1/accounts/${id}/${path}`)
      .set('Cookie', cookie)
      .set('Origin', config.webOrigin)
      .send(body);
  const risk = async () =>
    (
      await request(app.getHttpServer())
        .get(`/api/v1/accounts/${accountId}/risk`)
        .set('Cookie', cookie)
        .expect(200)
    ).body;
  const state = () => prisma.controlState.findUniqueOrThrow({ where: { accountId } });
  const events = async () =>
    (await prisma.auditEvent.findMany({ where: { accountId }, orderBy: { id: 'asc' } })).map(
      (e) => e.eventType,
    );

  /** Everything a start needs, except an open market, which depends on the day of the test. */
  const ready = async (ledger: object = {}) => {
    await prisma.controlState.update({
      where: { accountId },
      data: { runnerId: 'r', runnerLeaseUntil: new Date(Date.now() + HOUR) },
    });
    const money = { balance: 10000, equity: 10000, marginUsed: 0, marginFree: 10000 };
    await prisma.riskLedger.create({
      data: {
        accountId,
        tradingDay: '2026-12-01',
        baselineEquity: 10000,
        peakEquity: 10000,
        markedAt: new Date(),
        ...money,
        ...ledger,
      },
    });
  };
  const setRunning = () =>
    prisma.controlState.update({ where: { accountId }, data: { status: 'RUNNING' } });

  beforeEach(async () => {
    await prisma.$transaction((tx) => initPaperAccount(tx, accountId, '10000.00'));
    cookie = (await login().expect(200)).headers['set-cookie']![0]!;
  });

  it('refuses to start, and says why, when anything is missing', async () => {
    const { body } = await post('controls/start', { password: PASSWORD, stopEpoch: 0 }).expect(409);
    expect(body.code).toBe('NOT_READY');
    expect(body.details).toEqual([
      { reason: 'WORKER_NOT_RUNNING' },
      { reason: 'ACCOUNT_NOT_READ' },
      { reason: 'MARKET_NOT_FRESH' },
    ]);
    expect((await state()).status).toBe('PAUSED');
  });
  it('needs the password again, and records a wrong one', async () => {
    const body = { password: 'wrong', stopEpoch: 0 };
    expect((await post('controls/start', body).expect(403)).body.code).toBe('WRONG_PASSWORD');
    const failed = { eventType: 'auth.confirmation_failed', actorId: ownerId };
    expect(await prisma.auditEvent.count({ where: failed })).toBe(1);
  });
  it('refuses a start based on an outdated view', async () => {
    await post('controls/halt').expect(200);
    const { body } = await post('controls/start', { password: PASSWORD, stopEpoch: 0 }).expect(409);
    expect(body.code).toBe('STALE_STATE');
  });
  it('lists reached loss limits as blockers', async () => {
    await ready({ equity: 9650, consecutiveLosses: 2 });
    const body = await risk();
    expect(body.blockers).toEqual([
      'MARKET_NOT_FRESH',
      'DAILY_LOSS_LIMIT',
      'DRAWDOWN_LIMIT',
      'CONSECUTIVE_LOSSES',
    ]);
    expect(body.ledger).toMatchObject({ dailyLossPct: '3.50', drawdownPct: '3.50' });
  });
  it('says when losses leave too little room for the smallest lot', async () => {
    const check = (at: number, over: object = {}) =>
      prisma.$transaction(async (tx) => {
        // Only the check matters here, not the decision it belongs to.
        await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
        await tx.riskCheck.create({
          data: {
            accountId,
            decisionId: randomUUID(),
            policyId: randomUUID(),
            verdict: 'REJECTED',
            reasons: ['BELOW_MIN_LOT'],
            budget: 8,
            inputs: {},
            createdAt: new Date(at),
            ...over,
          },
        });
      });
    await ready();
    await check(1000);
    const calm = { nextTradeRisk: '25.00', squeezedBy: null, tooLargeSince: 0 };
    expect((await risk()).ledger).toMatchObject(calm);
    await prisma.riskLedger.updateMany({ data: { baselineEquity: 9708, equity: 9708 } });
    const tight = { nextTradeRisk: '8.00', squeezedBy: 'DRAWDOWN_LIMIT' };
    expect((await risk()).ledger).toMatchObject({ ...tight, tooLargeSince: 1 });
    await check(2000, { verdict: 'APPROVED', reasons: [] });
    expect((await risk()).ledger).toMatchObject({ ...tight, tooLargeSince: 0 });
    await check(3000);
    await check(4000, { reasons: ['POSITION_OPEN', 'BELOW_MIN_LOT'] });
    const body = await risk();
    expect(body.ledger).toMatchObject({ ...tight, tooLargeSince: 1 });
    // No limit has been reached, so nothing else would say why there are no trades.
    expect(body.blockers).toEqual(['MARKET_NOT_FRESH']);
  });
  it('pauses and halts without a password, moving the epoch, once each', async () => {
    await setRunning();
    expect((await post('controls/pause').expect(200)).body).toMatchObject({
      runState: 'PAUSED',
      reason: 'OPERATOR',
      stopEpoch: 1,
    });
    await post('controls/pause').expect(200);
    await post('controls/halt').expect(200);
    await post('controls/pause').expect(200);
    expect(await state()).toMatchObject({ status: 'HALTED', stopEpoch: 2 });
    expect(await events()).toEqual(['control.paused', 'control.halted']);
  });
  it('keeps a halt over a restart', async () => {
    await post('controls/halt').expect(200);
    await app.close();
    app = await start();
    expect((await state()).status).toBe('HALTED');
  });
  it('ends a halt only after a review, and leaves the account paused', async () => {
    await ready({ equity: 9600 });
    await post('controls/review', { password: PASSWORD, note: 'nothing to see' }).expect(409);
    await post('controls/halt').expect(200);
    await post('controls/review', { password: PASSWORD, note: 'short' }).expect(422);
    await post('controls/review', { password: 'wrong', note: 'long enough note' }).expect(403);
    await post('controls/review', { password: PASSWORD, note: 'long enough note' }).expect(200);
    expect(await state()).toMatchObject({ status: 'PAUSED', stopEpoch: 2 });
    expect((await risk()).ledger.drawdownPct).toBe('0.00');
    const event = await prisma.auditEvent.findFirstOrThrow({
      where: { eventType: 'control.reviewed' },
    });
    expect(event.details).toMatchObject({ note: 'long enough note', previousPeakEquity: '10000' });
  });
  it('asks the worker to close everything only when spelled out', async () => {
    await setRunning();
    await post('controls/flatten').expect(422);
    await post('controls/flatten', { confirm: 'yes' }).expect(422);
    expect((await state()).status).toBe('RUNNING');
    const { body } = await post('controls/flatten', { confirm: 'CLOSE ALL' }).expect(200);
    expect(body).toMatchObject({ runState: 'PAUSED', closingAll: true });
    // The request alone trades nothing.
    expect(await prisma.orderIntent.count()).toBe(0);
  });
  it('adds a policy version while stopped, within the ceilings', async () => {
    const limits = { ...EXAMPLE_RISK_POLICY, riskPerTradePct: '0.10' };
    await setRunning();
    await post('risk-policies', { password: PASSWORD, limits }).expect(409);
    await post('controls/pause').expect(200);
    for (const bad of [
      { ...limits, maxDailyLossPct: '50' },
      { ...limits, allowStopWidening: true },
      { ...limits, extra: 1 },
      {},
    ])
      await post('risk-policies', { password: PASSWORD, limits: bad }).expect(422);
    await post('risk-policies', { password: 'wrong', limits }).expect(403);
    const { body } = await post('risk-policies', { password: PASSWORD, limits }).expect(201);
    expect(body).toMatchObject({ version: 2, limits: { riskPerTradePct: '0.10' } });
    expect((await risk()).policy.version).toBe(2);
  });
  it('hides and refuses accounts of other owners, and demo accounts', async () => {
    const other = await prisma.user.create({ data: { email: 'e@example.test', passwordHash } });
    const foreign = await createAccount(other.id, 'SIM-5');
    const demo = await createAccount(ownerId, 'D-3', 'DEMO');
    for (const command of ['controls/pause', 'controls/halt']) {
      await post(command, {}, foreign.id).expect(404);
      await post(command, {}, demo.id).expect(409);
    }
    await post('controls/start', { password: PASSWORD, stopEpoch: 0 }, foreign.id).expect(404);
    await post('controls/start', { password: PASSWORD, stopEpoch: 0 }, demo.id).expect(409);
  });
  it('refuses viewers, other origins and missing sessions', async () => {
    const server = app.getHttpServer();
    const path = `/api/v1/accounts/${accountId}/controls/pause`;
    await request(server).post(path).set('Origin', config.webOrigin).expect(401);
    await request(server).post(path).set('Cookie', cookie).set('Origin', 'http://x').expect(403);
    await prisma.user.update({ where: { id: ownerId }, data: { role: 'VIEWER' } });
    await post('controls/pause').expect(403);
    await risk();
  });
  it('limits password attempts', async () => {
    const attempt = () => post('controls/start', { password: 'wrong', stopEpoch: 0 });
    for (let n = 0; n < 10; n++) await attempt().expect(403);
    await attempt().expect(429);
  });
  it('has no route that takes an order', async () => {
    for (const path of ['orders', 'positions', 'deals', 'controls/open', 'controls/buy'])
      await post(path, { side: 'BUY', quantity: '1' }).expect(404);
  });
});

describe('backtests', () => {
  let cookie: string;
  const http = () => request(app.getHttpServer());
  const create = (body: object = { from: '2026-09-01', to: '2026-10-01' }) =>
    http()
      .post('/api/v1/backtests')
      .set('Cookie', cookie)
      .set('Origin', config.webOrigin)
      .send(body);
  const get = (path = '') => http().get(`/api/v1/backtests${path}`).set('Cookie', cookie);
  const finish = async (id: string) => {
    const store = new BacktestStore(prisma);
    await store.claim(Date.now(), 'abc');
    const dataset = {
      uri: 'simulated://test',
      checksum: 'a'.repeat(64),
      source: 'SIMULATED',
      from: '2026-09-01T00:00:00.000Z',
      to: '2026-10-01T00:00:00.000Z',
    };
    const report = { kind: 'HYPOTHETICAL_BACKTEST' };
    const trade = {
      segment: 'TEST',
      chooser: 'RULE',
      ordinal: 1,
      side: 'BUY' as const,
      quantity: '0.04',
      entryAt: '2026-09-25T08:00:03.000Z',
      entryPrice: '4000.25',
      exitAt: '2026-09-25T09:00:00.000Z',
      exitPrice: '3994.95',
      initialRisk: '21.60',
      netPnl: '-21.48',
      exitReason: 'STOP_LOSS',
      costs: { commission: '0.28', spread: '0.80', slippage: '0.40' },
    };
    const result = { dataset, report, reportHash: 'b'.repeat(64), trades: [trade] };
    await store.succeed(id, result, Date.now());
  };

  beforeEach(async () => {
    await prisma.$transaction((tx) => initPaperAccount(tx, accountId, '10000.00'));
    cookie = (await login().expect(200)).headers['set-cookie']![0]!;
  });

  it('queues a run with the settings and limits of this moment', async () => {
    const { body } = await create().expect(201);
    expect(body).toMatchObject({ state: 'QUEUED', source: 'SIMULATED', progressPct: 0 });
    const detail = (await get(`/${body.id}`).expect(200)).body;
    expect(detail.config).toMatchObject({
      from: '2026-09-01T00:00:00.000Z',
      policy: EXAMPLE_RISK_POLICY,
      strategies: config.analysis.enabledStrategies,
      terms: config.paper.terms,
    });
    expect(detail).toMatchObject({ report: null, reportHash: null, testLooks: 0 });
    expect(await prisma.auditEvent.count({ where: { eventType: 'backtest.requested' } })).toBe(1);
  });
  it('runs one at a time', async () => {
    const answers = await Promise.all([create(), create()]);
    expect(answers.map((a) => a.status).sort()).toEqual([201, 409]);
    expect(await prisma.backtestRun.count()).toBe(1);
  });
  it('refuses periods it cannot judge', async () => {
    const tomorrow = new Date(Date.now() + 2 * DAY).toISOString().slice(0, 10);
    for (const body of [
      { from: '2026-09-01', to: '2026-09-20' },
      { from: '2025-01-01', to: '2026-10-01' },
      { from: '2026-10-01', to: '2026-09-01' },
      { from: '2026-09-01', to: tomorrow },
      { from: '2026-09-01T00:00:00Z', to: '2026-10-01' },
      { from: '2026-09-01', to: '2026-10-01', seed: 5 },
      {},
    ])
      await create(body).expect(422);
    expect(await prisma.backtestRun.count()).toBe(0);
  });
  it('returns the report and the trades, and counts looks at a test period', async () => {
    const first = (await create().expect(201)).body.id;
    await get(`/${first}/report.json`).expect(404);
    await finish(first);
    const second = (await create().expect(201)).body.id;
    await finish(second);
    expect((await get(`/${second}`).expect(200)).body.testLooks).toBe(2);
    expect((await get(`/${first}/report.json`).expect(200)).body).toEqual({
      reportHash: 'b'.repeat(64),
      codeVersion: 'abc',
      report: { kind: 'HYPOTHETICAL_BACKTEST' },
    });
    const csv = await get(`/${first}/trades.csv`).expect(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.text.split('\n')[1]).toMatch(/^TEST,RULE,1,BUY,0\.04,.*,0\.28,0\.80,0\.40$/);
    expect((await get().expect(200)).body.map((r: { id: string }) => r.id)).toEqual([
      second,
      first,
    ]);
  });
  it('hides runs of other owners, and refuses viewers and other origins', async () => {
    const { id } = (await create().expect(201)).body;
    const other = await prisma.user.create({
      data: { email: 'other@example.test', passwordHash, role: 'OWNER' },
    });
    await prisma.backtestRun.create({ data: { ownerId: other.id, config: {}, configHash: 'x' } });
    expect((await get().expect(200)).body).toHaveLength(1);
    cookie = (await login('other@example.test').expect(200)).headers['set-cookie']![0]!;
    for (const path of ['', '/report.json', '/trades.csv']) await get(`/${id}${path}`).expect(404);
    await http().post('/api/v1/backtests').set('Cookie', cookie).send({}).expect(403);
    await prisma.user.update({ where: { id: other.id }, data: { role: 'VIEWER' } });
    await create().expect(403);
    await http().get('/api/v1/backtests').expect(401);
  });
});

describe('startup', () => {
  it('pauses a RUNNING account, bumps its epoch and audits it', async () => {
    await prisma.controlState.update({ where: { accountId }, data: { status: 'RUNNING' } });
    await (await start()).close();
    expect(await prisma.controlState.findUniqueOrThrow({ where: { accountId } })).toMatchObject({
      status: 'PAUSED',
      stopEpoch: 1,
    });
    expect(
      await prisma.auditEvent.count({ where: { eventType: 'control.paused_on_startup' } }),
    ).toBe(1);
  });
  it('leaves HALTED untouched', async () => {
    await prisma.controlState.update({ where: { accountId }, data: { status: 'HALTED' } });
    await (await start()).close();
    expect(await prisma.controlState.findUniqueOrThrow({ where: { accountId } })).toMatchObject({
      status: 'HALTED',
      stopEpoch: 0,
    });
  });
});

describe('database constraints', () => {
  const sql = (query: string) => prisma.$executeRawUnsafe(query);
  it.each([
    ['LIVE account', () => `UPDATE broker_accounts SET mode = 'LIVE'`],
    ['REAL trade mode', () => `UPDATE broker_accounts SET expected_trade_mode = 'REAL'`],
    ['PAPER on a demo identity', () => `UPDATE broker_accounts SET expected_trade_mode = 'DEMO'`],
    ['control/account mode mismatch', () => `UPDATE control_state SET mode = 'DEMO'`],
    ['negative epoch', () => `UPDATE control_state SET stop_epoch = -1`],
  ])('rejects %s', async (_label, query) => {
    await expect(sql(query())).rejects.toThrow();
  });
  it('makes audit events append-only', async () => {
    await prisma.auditEvent.create({ data: { actorType: 'SYSTEM', eventType: 'test' } });
    await expect(sql(`UPDATE audit_events SET event_type = 'x'`)).rejects.toThrow(/append-only/);
    await expect(sql(`DELETE FROM audit_events`)).rejects.toThrow(/append-only/);
  });
});
