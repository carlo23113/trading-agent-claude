import type { INestApplication } from '@nestjs/common';
import { hash } from 'argon2';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { createPrisma } from '../../src/common/prisma.js';
import { testConfig, testDatabaseUrl } from './env.js';

const prisma = createPrisma(testDatabaseUrl);
const config = testConfig();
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
    'TRUNCATE audit_events, control_state, broker_accounts, sessions, users CASCADE',
  );
const createAccount = (owner: string, identifier: string) =>
  prisma.brokerAccount.create({
    data: {
      ownerId: owner,
      mode: 'PAPER',
      brokerServer: 'simulator',
      accountIdentifier: identifier,
      currency: 'USD',
      expectedTradeMode: 'SIMULATED',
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
