import type { Bar, EconomicEvent, Instrument, Quote } from '@xau/contracts';
import {
  aggregateBars,
  CALENDAR_AHEAD,
  CALENDAR_PAST,
  DAY,
  DURATION,
  HISTORY_DAYS,
  HOUR,
  isBarExpected,
  iso,
  MINUTE,
  pageChanges,
  SimulatedCalendar,
  simulatedCalendarIds,
  SimulatedMarketSource,
  TIMEFRAMES,
  type CalendarSourceState,
  type SimulatedSourceOptions,
  type Timeframe,
} from '@xau/trading-domain';
import { createHash } from 'node:crypto';

export const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
/** Hashes content, whatever order its keys are in. Databases do not keep that order. */
export const contentHash = (value: unknown): string =>
  sha256(
    JSON.stringify(value, (_key, v: unknown) =>
      v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
        : v,
    ),
  );

/** When quotes are taken after each M5 close: to observe, to execute, and to execute late. */
export const OBSERVE_AFTER = 1000;
export const EXECUTE_AFTER = 3000;
export const EXECUTE_LATE_AFTER = 13_000;
const QUOTE_OFFSETS = [OBSERVE_AFTER, EXECUTE_AFTER, EXECUTE_LATE_AFTER];

export interface DatasetSpec {
  seed: number;
  /** Milliseconds. Bars closing after `from` and up to `to` are replayed. */
  from: number;
  to: number;
}
/** What the data is and where it came from. The checksum covers the data itself. */
export interface Manifest {
  uri: string;
  source: 'SIMULATED';
  symbol: string;
  brokerSymbol: string;
  timezone: 'UTC';
  from: string;
  to: string;
  /** Earlier bars exist only so that indicators are ready on the first day. */
  warmupFrom: string;
  resolution: string;
  bars: number;
  missingBars: { count: number; first: string[] };
  instrument: Instrument;
  calendar: { providers: string[]; from: string; to: string; eventVersions: number };
  acquisition: string;
  checksum: string;
}
export interface Dataset {
  manifest: Manifest;
  instrument: Instrument;
  bars: Record<Timeframe, Bar[]>;
  /** Every version of every event, with the time it would first have been seen. */
  events: EconomicEvent[];
  calendars: string[];
  calendarSources(at: number): CalendarSourceState[];
  /** Null if no quote was recorded then, which must stop a trade rather than be filled in. */
  quote(closeAt: number, after: number): Quote | null;
}

export const datasetUri = ({ seed, from, to }: DatasetSpec): string =>
  `simulated://v1?seed=${seed}&from=${iso(from)}&to=${iso(to)}`;

const nextMinute = (at: number): number => Math.ceil(at / MINUTE) * MINUTE;

/**
 * Rebuilds a dataset from its description. Nothing is stored: the prices are a pure function of
 * the seed, and the checksum proves that a later rebuild gave the same data.
 */
export async function buildDataset(
  spec: DatasetSpec,
  faults: NonNullable<SimulatedSourceOptions['faults']> = {},
): Promise<Dataset> {
  const { seed, from, to } = spec;
  if (!(from < to)) throw new Error('A dataset must end after it begins');
  // Enough room after the last bar for its quotes.
  let clock = to + HOUR;
  const now = () => clock;
  const source = new SimulatedMarketSource({ now, seed, faults });
  const warmupFrom = from - HISTORY_DAYS * DAY;
  const m5 = await source.getBars('XAUUSD', 'M5', iso(warmupFrom), iso(to));
  const bars = Object.fromEntries(
    TIMEFRAMES.map((tf) => [tf, tf === 'M5' ? m5 : aggregateBars(m5, tf)]),
  ) as Record<Timeframe, Bar[]>;

  const quotes = new Map<number, Quote>();
  for (const bar of m5) {
    const closeAt = Date.parse(bar.closeAt);
    if (closeAt <= from) continue;
    for (const after of QUOTE_OFFSETS) {
      clock = closeAt + after;
      quotes.set(clock, await source.getQuote('XAUUSD'));
    }
  }
  clock = from;
  const instrument = await source.getInstrument('XAUUSD');

  const calendars = simulatedCalendarIds(seed);
  const trackedSince = nextMinute(from - 2 * HOUR);
  const events: EconomicEvent[] = [];
  for (const id of calendars) {
    const provider = new SimulatedCalendar(id, now, seed);
    events.push(...(await observeCalendar(provider, trackedSince, to, (at) => (clock = at))));
  }

  const present = new Set(m5.map((b) => Date.parse(b.openAt)));
  const missing: number[] = [];
  for (let at = warmupFrom; at < to; at += DURATION.M5)
    if (isBarExpected(at, 'M5') && !present.has(at)) missing.push(at);

  const hash = createHash('sha256');
  const add = (value: unknown) => hash.update(`${JSON.stringify(value)}\n`);
  add(instrument);
  for (const b of m5)
    add([b.openAt, b.open, b.high, b.low, b.close, b.tickVolume, b.spreadPoints, b.availableAt]);
  for (const [at, q] of quotes) add([at, q.bid, q.ask, q.brokerAt]);
  for (const e of events) add([e.provider, e.observedAt, e.revision, e.payloadHash]);

  return {
    manifest: {
      uri: datasetUri(spec),
      source: 'SIMULATED',
      symbol: instrument.symbol,
      brokerSymbol: instrument.brokerSymbol,
      timezone: 'UTC',
      from: iso(from),
      to: iso(to),
      warmupFrom: iso(warmupFrom),
      resolution: `M5 bars, with quotes ${QUOTE_OFFSETS.map((ms) => ms / 1000).join(', ')} s after each close`,
      bars: m5.length,
      missingBars: { count: missing.length, first: missing.slice(0, 5).map(iso) },
      instrument,
      calendar: {
        providers: calendars,
        from: iso(trackedSince - CALENDAR_PAST),
        to: iso(to + CALENDAR_AHEAD),
        eventVersions: events.length,
      },
      acquisition: 'Generated by code in this repository. Not market data, so no licence applies.',
      checksum: hash.digest('hex'),
    },
    instrument,
    bars,
    events,
    calendars,
    calendarSources: (at) => {
      const last = Math.floor(at / MINUTE) * MINUTE;
      return calendars.map((provider) => ({
        provider,
        trackedSince: iso(trackedSince),
        lastSuccessAt: iso(last),
        coverageFrom: iso(last - CALENDAR_PAST),
        coverageTo: iso(last + CALENDAR_AHEAD),
      }));
    },
    quote: (closeAt, after) => quotes.get(closeAt + after) ?? null,
  };
}

/**
 * Reads the calendar as the live worker would have: every version is dated by the first poll that
 * could have returned it. Polls that cannot show anything new are skipped.
 */
async function observeCalendar(
  provider: SimulatedCalendar,
  start: number,
  end: number,
  setClock: (at: number) => void,
): Promise<EconomicEvent[]> {
  setClock(end + CALENDAR_AHEAD);
  const all = await provider.fetch(iso(start - 40 * DAY), iso(end));
  const polls = new Set([start]);
  // The far edge of the calendar moves with time, so new events appear there every day.
  for (let at = start + DAY; at <= end; at += DAY) polls.add(at);
  for (const { releasedAt } of all.events) {
    if (!releasedAt) continue;
    // Published at once, and revised 28 days later.
    for (const at of [Date.parse(releasedAt), Date.parse(releasedAt) + 28 * DAY])
      if (nextMinute(at) > start && nextMinute(at) <= end) polls.add(nextMinute(at));
  }
  const latest = new Map<string, EconomicEvent>();
  const seen: EconomicEvent[] = [];
  for (const at of [...polls].sort((a, b) => a - b)) {
    setClock(at);
    // After the first read, only recent events can still change.
    const past = at === start ? CALENDAR_PAST : 40 * DAY;
    const page = await provider.fetch(iso(at - past), iso(at + CALENDAR_AHEAD));
    const changes = pageChanges({
      provider,
      page,
      known: [...latest.values()],
      observedAt: at,
      sha256,
    });
    for (const e of changes) latest.set(e.providerEventId, e);
    seen.push(...changes);
  }
  return seen;
}
