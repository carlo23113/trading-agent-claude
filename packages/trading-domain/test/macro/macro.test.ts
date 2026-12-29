import type { Bar, EconomicEvent, MacroSnapshot, Quote } from '@xau/contracts';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  assessMacro,
  CALENDAR_AHEAD,
  CALENDAR_PAST,
  DAY,
  entryBlocks,
  HOUR,
  iso,
  isSettled,
  mergeWindows,
  MINUTE,
  normalizeEvent,
  pageChanges,
  SimulatedCalendar,
  zonedInstant,
  type CalendarSourceState,
  type MacroLimits,
  type ProviderEvent,
} from '../../src/index.js';

const at = (text: string) => Date.parse(text);
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const limits: MacroLimits = {
  maxAgeMs: 15 * MINUTE,
  coverageMs: DAY,
  beforeMs: 30 * MINUTE,
  afterMs: 30 * MINUTE,
  settleMs: 2 * HOUR,
  maxRangeRatio: 3,
  maxSpreadRatio: 1,
};
/** The simulated CPI for November is on Wednesday 9 December 2026, 08:30 in New York. */
const CPI = at('2026-12-09T13:30:00Z');
const cpi = (e: ProviderEvent) => e.type === 'CPI' && e.period === '2026-11';

/** Two providers polled over time, keeping every version as storage does. */
class Desk {
  now = CPI - 3 * DAY;
  readonly a = new SimulatedCalendar('a', () => this.now, 1);
  readonly b = new SimulatedCalendar('b', () => this.now, 1);
  readonly events: EconomicEvent[] = [];
  readonly sources = new Map<string, CalendarSourceState>();

  async poll(now: number): Promise<this> {
    this.now = now;
    for (const provider of [this.a, this.b]) {
      try {
        const page = await provider.fetch(iso(now - CALENDAR_PAST), iso(now + CALENDAR_AHEAD));
        const own = this.events.filter((e) => e.provider === provider.id);
        const known = [...new Map(own.map((e) => [e.providerEventId, e])).values()];
        this.events.push(...pageChanges({ provider, page, known, observedAt: now, sha256 }));
        this.sources.set(provider.id, {
          provider: provider.id,
          trackedSince: this.sources.get(provider.id)?.trackedSince ?? iso(now),
          lastSuccessAt: iso(now),
          coverageFrom: page.coverageFrom,
          coverageTo: page.coverageTo,
        });
      } catch {
        // An outage leaves the last good state in place, which then ages.
      }
    }
    return this;
  }
  assess(asOf = this.now, over: Partial<Parameters<typeof assessMacro>[0]> = {}): MacroSnapshot {
    return assessMacro({
      id: 'm-1',
      asOf,
      required: ['a', 'b'],
      sources: [...this.sources.values()],
      events: this.events,
      settled: true,
      limits,
      sha256,
      ...over,
    });
  }
  /** Alters one provider's CPI, or both when `only` is absent. */
  alter(change: (e: ProviderEvent) => ProviderEvent | null, only?: 'a' | 'b'): void {
    for (const id of only ? [only] : (['a', 'b'] as const))
      this[id].faults.alter = (e) => (cpi(e) ? change(e) : e);
  }
}
const fact = (m: MacroSnapshot) =>
  m.events.find((e) => e.type === 'CPI' && e.period === '2026-11')!;
const desk = () => new Desk().poll(CPI - 3 * DAY);

describe('time zones', () => {
  it.each([
    ['winter', '2026-12-09', '08:30', '2026-12-09T13:30:00.000Z'],
    ['summer', '2026-07-08', '08:30', '2026-07-08T12:30:00.000Z'],
    ['the Friday before the US change', '2026-03-06', '08:30', '2026-03-06T13:30:00.000Z'],
    ['the Monday after it', '2026-03-09', '08:30', '2026-03-09T12:30:00.000Z'],
  ])('converts New York time in %s', (_label, date, time, expected) => {
    expect(iso(zonedInstant(date, time, 'America/New_York'))).toBe(expected);
  });
  it('follows each zone on its own date', () => {
    // The US has changed its clocks, London has not.
    expect(iso(zonedInstant('2026-03-16', '12:00', 'Europe/London'))).toBe(
      '2026-03-16T12:00:00.000Z',
    );
  });
  it.each([
    ['skipped', '2026-03-08', '02:30'],
    ['repeated', '2026-11-01', '01:30'],
  ])('refuses a %s local time', (_label, date, time) => {
    expect(() => zonedInstant(date, time, 'America/New_York')).toThrow(/not one instant/);
  });
});

describe('blackout', () => {
  it.each<[string, number, string[], string | null]>([
    ['before it', -30 * MINUTE - 1, [], null],
    ['at its start', -30 * MINUTE, ['NEWS_BLACKOUT'], '2026-12-09T14:00:00.000Z'],
    ['just before the release', -1, ['NEWS_BLACKOUT'], '2026-12-09T14:00:00.000Z'],
  ])('%s', async (_label, offset, reasons, until) => {
    const m = (await (await desk()).poll(CPI + offset)).assess();
    expect(m.reasons).toEqual(reasons);
    expect(m.blockedUntil).toBe(until);
    expect(entryBlocks(m)).toEqual(reasons);
  });
  it('ends 30 minutes after the actual release', async () => {
    const d = await (await desk()).poll(CPI + MINUTE);
    expect(d.assess().blockedUntil).toBe('2026-12-09T14:00:02.000Z');
    await d.poll(CPI + 30 * MINUTE + 1999);
    expect(d.assess().reasons).toEqual(['NEWS_BLACKOUT']);
    await d.poll(CPI + 30 * MINUTE + 2000);
    expect(d.assess()).toMatchObject({ riskFlag: 'NORMAL', reasons: [] });
  });
  it('warns when one starts within two hours', async () => {
    const d = await desk();
    expect((await d.poll(CPI - 2 * HOUR)).assess()).toMatchObject({
      riskFlag: 'ELEVATED',
      nextBlackoutAt: '2026-12-09T13:00:00.000Z',
    });
  });
  it('merges the FOMC decision with its press conference', async () => {
    const decision = at('2026-12-16T19:00:00Z');
    const m = (await new Desk().poll(decision - 10 * MINUTE)).assess();
    expect(m.reasons).toEqual(['NEWS_BLACKOUT']);
    expect(m.blockedUntil).toBe('2026-12-16T20:00:00.000Z');
  });
  it('merges touching windows and keeps separate ones apart', () => {
    const windows = [
      { from: 50, to: 60 },
      { from: 0, to: 10 },
      { from: 10, to: 20 },
      { from: 2, to: 5 },
    ];
    expect(mergeWindows(windows)).toEqual([
      { from: 0, to: 20 },
      { from: 50, to: 60 },
    ]);
  });
  it('ignores releases that are not high impact', async () => {
    const ppi = at('2026-12-10T13:30:00Z');
    expect((await (await desk()).poll(ppi)).assess().reasons).toEqual([]);
  });
  it('is extended while the market is unsettled, for a limited time', async () => {
    const d = await desk();
    await d.poll(CPI + HOUR);
    expect(d.assess(undefined, { settled: false }).reasons).toEqual(['POST_RELEASE_UNSTABLE']);
    expect(d.assess(undefined, { settled: false }).blockedUntil).toBeNull();
    expect(d.assess().reasons).toEqual([]);
    await d.poll(CPI + 3 * HOUR);
    expect(d.assess(undefined, { settled: false }).reasons).toEqual([]);
  });
});

describe('changes to an event', () => {
  const pending = (e: ProviderEvent): ProviderEvent => ({
    ...e,
    status: 'DELAYED',
    actual: null,
    releasedAt: null,
  });
  it('blocks past the usual window while a release is delayed, then after it arrives', async () => {
    const d = await desk();
    d.alter(pending);
    await d.poll(CPI + 2 * HOUR);
    expect(d.assess()).toMatchObject({ reasons: ['RELEASE_OVERDUE'], blockedUntil: null });
    const released = iso(CPI + 3 * HOUR);
    d.alter((e) => ({ ...e, releasedAt: released }));
    await d.poll(CPI + 3 * HOUR + MINUTE);
    expect(d.assess()).toMatchObject({
      reasons: ['NEWS_BLACKOUT'],
      blockedUntil: iso(CPI + 3.5 * HOUR),
    });
    expect((await d.poll(CPI + 4 * HOUR)).assess().reasons).toEqual([]);
  });
  it('treats "released" without a figure as still awaited', async () => {
    const d = await desk();
    d.alter((e) => ({ ...e, actual: null }));
    const m = (await d.poll(CPI + 2 * HOUR)).assess();
    expect(m.reasons).toEqual(['RELEASE_OVERDUE']);
    expect(fact(m)).toMatchObject({ actual: null, surprise: null });
    expect(fact(m).forecast).not.toBeNull();
  });
  it('keeps both windows when a release is moved at the last minute', async () => {
    const d = await desk();
    d.alter((e) => ({ ...pending(e), scheduled: { ...e.scheduled, date: '2026-12-10' } }));
    await d.poll(CPI - HOUR);
    expect((await d.poll(CPI)).assess().reasons).toEqual(['NEWS_BLACKOUT']);
    expect((await d.poll(CPI + 5 * HOUR)).assess().reasons).toEqual([]);
    expect((await d.poll(CPI + DAY)).assess().reasons).toEqual(['NEWS_BLACKOUT']);
  });
  it('drops the old window when the move was announced days ahead', async () => {
    const d = await desk();
    d.alter((e) => ({ ...pending(e), scheduled: { ...e.scheduled, date: '2026-12-11' } }));
    await d.poll(CPI - 2 * DAY);
    expect((await d.poll(CPI)).assess().reasons).toEqual([]);
  });
  it('does not block for a release cancelled well ahead', async () => {
    const d = await desk();
    d.alter((e) => ({ ...pending(e), status: 'CANCELLED' }));
    await d.poll(CPI - 2 * DAY);
    expect((await d.poll(CPI + HOUR)).assess().reasons).toEqual([]);
  });
  it('blocks at once for a high-impact event announced at short notice', async () => {
    const d = await desk();
    const sudden: ProviderEvent = {
      ...(await d.a.fetch(iso(CPI - DAY), iso(CPI + DAY))).events.find(cpi)!,
      providerEventId: 'sudden',
      type: 'FOMC_PRESS_CONFERENCE',
      period: '2026-12-extra',
      scheduled: { date: '2026-12-08', time: '15:00', zone: 'America/New_York' },
      forecast: null,
      previous: null,
      units: null,
    };
    d.a.faults.add = [sudden];
    d.b.faults.add = [sudden];
    const m = (await d.poll(at('2026-12-08T12:00:00Z'))).assess();
    expect(m.reasons).toEqual(['UNEXPECTED_EVENT', 'NEWS_BLACKOUT']);
    expect(m.blockedUntil).toBe('2026-12-08T20:30:00.000Z');
  });
  it('does not mistake its first poll for sudden announcements', async () => {
    expect((await new Desk().poll(CPI - 5 * HOUR)).assess().reasons).toEqual([]);
  });
  it('records a vanished event as UNKNOWN and stays blocked around it', async () => {
    const d = await desk();
    d.alter(() => null);
    const m = (await d.poll(CPI - HOUR)).assess();
    expect(fact(m)).toMatchObject({ status: 'UNKNOWN' });
    expect(m.reasons).toEqual(['SOURCES_DISAGREE']);
    expect((await d.poll(CPI)).assess().reasons).toContain('NEWS_BLACKOUT');
  });
});

describe('sources', () => {
  it('blocks once an outage outlasts the age limit', async () => {
    const d = await desk();
    const start = d.now;
    d.b.faults.down = true;
    expect((await d.poll(start + 15 * MINUTE)).assess().reasons).toEqual([]);
    const m = (await d.poll(start + 15 * MINUTE + 1)).assess();
    expect(m.reasons).toEqual(['CALENDAR_STALE']);
    expect(m.sources.map((s) => s.healthy)).toEqual([true, false]);
    d.b.faults.down = false;
    expect((await d.poll(start + 20 * MINUTE)).assess().reasons).toEqual([]);
  });
  it('blocks when a source has never answered', async () => {
    const m = (await desk()).assess(undefined, { sources: [] });
    expect(m.reasons).toEqual(['CALENDAR_UNAVAILABLE']);
  });
  it('blocks when a source does not cover the next day', async () => {
    const d = await desk();
    d.a.faults.coverageTo = iso(d.now + 23 * HOUR);
    expect((await d.poll(d.now + 1)).assess().reasons).toContain('CALENDAR_COVERAGE_GAP');
  });
  it('refuses to run without any required source', async () => {
    const d = await desk();
    expect(() => d.assess(undefined, { required: [] })).toThrow(/At least one/);
  });
  it.each<[string, (e: ProviderEvent) => ProviderEvent | null, string]>([
    ['the time', (e) => ({ ...e, scheduled: { ...e.scheduled, time: '10:00' } }), 'scheduledAt'],
    ['the forecast', (e) => ({ ...e, forecast: '9.9' }), 'forecast'],
    ['the units', (e) => ({ ...e, units: 'THOUSANDS' }), 'units'],
    ['whether it is cancelled', (e) => ({ ...e, status: 'CANCELLED' }), 'status'],
    ['whether it exists', () => null, 'missing'],
  ])('blocks near a release when they disagree about %s', async (_label, change, field) => {
    const d = new Desk();
    d.alter(change, 'b');
    await d.poll(CPI - 3 * DAY);
    expect(d.assess().reasons).toEqual([]);
    const m = (await d.poll(CPI - 20 * HOUR)).assess();
    expect(m.reasons).toEqual(['SOURCES_DISAGREE']);
    expect(fact(m).conflicts).toEqual([field]);
  });
  it('withholds a disputed figure instead of picking one', async () => {
    const d = await desk();
    d.alter((e) => (e.actual === null ? e : { ...e, actual: '9.9' }), 'b');
    const m = (await d.poll(CPI + 2 * HOUR)).assess();
    expect(m.reasons).toEqual(['SOURCES_DISAGREE']);
    expect(fact(m)).toMatchObject({ actual: null, surprise: null, standardizedSurprise: null });
  });
  it('treats equal numbers written differently as equal', async () => {
    const d = new Desk();
    d.alter((e) => ({ ...e, forecast: `${e.forecast}0` }), 'b');
    expect(fact((await d.poll(CPI - HOUR)).assess()).conflicts).toEqual([]);
  });
});

describe('surprise', () => {
  const released = (over: Partial<ProviderEvent>) => (e: ProviderEvent) =>
    e.actual === null ? { ...e, forecast: '0.3' } : { ...e, forecast: '0.3', ...over };
  it('is absent before the release and exact after it', async () => {
    const d = new Desk();
    d.alter(released({ actual: '0.1' }));
    await d.poll(CPI - HOUR);
    expect(fact(d.assess())).toMatchObject({ actual: null, surprise: null });
    const f = fact((await d.poll(CPI + MINUTE)).assess());
    expect(f).toMatchObject({ surprise: '-0.2', forecastObservedBeforeRelease: true });
    expect(Number(f.standardizedSurprise)).toBeLessThan(0);
  });
  it('uses the forecast seen before the release, not one edited afterwards', async () => {
    const d = new Desk();
    d.alter(released({ actual: '0.1', forecast: '0.1' }));
    await d.poll(CPI - HOUR);
    const f = fact((await d.poll(CPI + MINUTE)).assess());
    expect(f).toMatchObject({ forecast: '0.3', surprise: '-0.2' });
  });
  it('keeps the first surprise when the figure is revised, and shows the revision', async () => {
    const d = new Desk();
    d.alter(released({ actual: '0.1' }));
    await d.poll(CPI - HOUR);
    await d.poll(CPI + MINUTE);
    d.alter(released({ actual: '0.4', status: 'REVISED' }));
    const f = fact((await d.poll(CPI + DAY)).assess());
    expect(f).toMatchObject({ actual: '0.4', status: 'REVISED', surprise: '-0.2' });
    const versions = d.events.filter(
      (e) => e.provider === 'a' && e.providerEventId === 'cpi-2026-11',
    );
    expect(versions.map((e) => [e.revision, e.actual])).toEqual([
      [0, null],
      [1, '0.1'],
      [2, '0.4'],
    ]);
  });
  it('is not computed across different units', async () => {
    const d = new Desk();
    d.alter(released({ actual: '3', units: 'THOUSANDS' }));
    await d.poll(CPI - HOUR);
    const f = fact((await d.poll(CPI + MINUTE)).assess());
    expect(f).toMatchObject({ surprise: null, conflicts: ['units'] });
  });
  it('is not standardized without enough history', async () => {
    const d = await desk();
    await d.poll(CPI + MINUTE);
    const recent = d.events.filter((e) => at(e.scheduledAt) > CPI - 200 * DAY);
    const f = fact(d.assess(undefined, { events: recent }));
    expect(f.surprise).not.toBeNull();
    expect(f.standardizedSurprise).toBeNull();
  });
});

describe('point in time', () => {
  it('ignores everything learned later, so a replay agrees', async () => {
    const d = await desk();
    await d.poll(CPI - HOUR);
    const before = d.assess();
    const sources = [...d.sources.values()];
    d.alter((e) => ({ ...e, forecast: '9.9' }));
    await d.poll(CPI + MINUTE);
    await d.poll(CPI + DAY);
    expect(d.assess(CPI - HOUR, { sources })).toEqual(before);
  });
  it('refuses a page that reports a figure before its release, or from the future', async () => {
    const d = await desk();
    const event = (await d.a.fetch(iso(CPI - DAY), iso(CPI + DAY))).events.find(cpi)!;
    const normalize = (over: Partial<ProviderEvent>) =>
      normalizeEvent(d.a, { ...event, ...over }, d.now, sha256);
    expect(() => normalize({ actual: '0.1' })).toThrow(/before the release/);
    expect(() => normalize({ actual: '0.1', status: 'RELEASED', releasedAt: iso(CPI) })).toThrow(
      /future/,
    );
  });
});

describe('settling', () => {
  const bars = (ranges: number[]) =>
    ranges.map((r) => ({ high: (4000 + r).toFixed(2), low: '4000.00' })) as Bar[];
  const quote = (spread: number) => ({ bid: '4000.00', ask: (4000 + spread).toFixed(2) }) as Quote;
  const usual = Array<number>(48).fill(1);
  const fresh = { status: 'FRESH' } as const;
  it.each<[string, boolean, boolean]>([
    ['a calm bar', isSettled(bars([...usual, 1.2]), quote(0.2), fresh, limits), true],
    ['a violent bar', isSettled(bars([...usual, 3.5]), quote(0.2), fresh, limits), false],
    ['a wide spread', isSettled(bars([...usual, 1]), quote(1.5), fresh, limits), false],
    ['stale data', isSettled(bars([...usual, 1]), quote(0.2), { status: 'STALE' }, limits), false],
    ['no quote', isSettled(bars([...usual, 1]), null, fresh, limits), false],
    ['too few bars', isSettled(bars([1, 1]), quote(0.2), fresh, limits), false],
  ])('%s', (_label, actual, expected) => expect(actual).toBe(expected));
});
