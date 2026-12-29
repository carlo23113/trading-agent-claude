import { parseContract, type EconomicEvent } from '@xau/contracts';
import { DAY, iso, MINUTE } from '../market/time.js';

/** An event as a provider states it, with the schedule in the provider's own zone. */
export interface ProviderEvent extends Pick<
  EconomicEvent,
  | 'providerEventId'
  | 'type'
  | 'period'
  | 'currency'
  | 'impact'
  | 'status'
  | 'forecast'
  | 'previous'
  | 'actual'
  | 'units'
  | 'releasedAt'
  | 'sourceUrl'
> {
  scheduled: { date: string; time: string; zone: string };
}
export interface CalendarPage {
  /** The provider claims to list every event in this range, so an absent one means something. */
  coverageFrom: string;
  coverageTo: string;
  events: ProviderEvent[];
}
/** Schedules, consensus and releases from one source. It must never invent a value. */
export interface CalendarProvider {
  readonly id: string;
  readonly source: 'SIMULATED';
  fetch(from: string, to: string): Promise<CalendarPage>;
}

/**
 * Converts a calendar date and wall-clock time in an IANA zone to an instant. Times that the
 * clocks skip or repeat are refused, because either guess could be an hour wrong.
 */
export function zonedInstant(date: string, time: string, zone: string): number {
  const wall = Date.parse(`${date}T${time}:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time) || Number.isNaN(wall))
    throw new Error(`Invalid local time ${date} ${time}`);
  const format = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const wallAt = (at: number): number => {
    const p = Object.fromEntries(format.formatToParts(at).map((x) => [x.type, x.value]));
    return Date.parse(`${p['year']}-${p['month']}-${p['day']}T${p['hour']}:${p['minute']}:00Z`);
  };
  // The offset a day either side covers both possible answers around a clock change.
  const candidates = [wall - DAY, wall + DAY].map((near) => wall - (wallAt(near) - near));
  const matches = [...new Set(candidates)].filter((at) => wallAt(at) === wall);
  if (matches.length !== 1) throw new Error(`${date} ${time} is not one instant in ${zone}`);
  return matches[0]!;
}

/** Validates a provider's event. The hash covers what the provider said, not when we heard it. */
export function normalizeEvent(
  provider: CalendarProvider,
  event: ProviderEvent,
  observedAt: number,
  sha256: (text: string) => string,
): EconomicEvent {
  const { scheduled, ...facts } = event;
  const body = {
    ...facts,
    scheduledAt: iso(zonedInstant(scheduled.date, scheduled.time, scheduled.zone)),
    sourceTimezone: scheduled.zone,
  };
  return withHash(
    {
      ...body,
      schemaVersion: '1.0',
      provider: provider.id,
      observedAt: iso(observedAt),
      revision: 0,
      source: provider.source,
      payloadHash: '',
    },
    sha256,
  );
}

/**
 * The new versions a page adds to the latest known ones. An upcoming event that disappeared from
 * the range the provider covers is recorded as UNKNOWN, never silently dropped.
 */
export function pageChanges(input: {
  provider: CalendarProvider;
  page: CalendarPage;
  known: readonly EconomicEvent[];
  observedAt: number;
  sha256: (text: string) => string;
}): EconomicEvent[] {
  const { provider, page, observedAt, sha256 } = input;
  const known = new Map(input.known.map((e) => [e.providerEventId, e]));
  const listed = page.events.map((e) => normalizeEvent(provider, e, observedAt, sha256));
  const ids = new Set(listed.map((e) => e.providerEventId));
  if (ids.size !== listed.length) throw new Error(`${provider.id} listed an event ID twice`);
  const [from, to] = [Date.parse(page.coverageFrom), Date.parse(page.coverageTo)];
  if (!(from < to)) throw new Error(`${provider.id} returned an invalid coverage range`);
  const gone = input.known.filter((e) => {
    const at = Date.parse(e.scheduledAt);
    const pending = e.status === 'SCHEDULED' || e.status === 'DELAYED';
    return pending && !ids.has(e.providerEventId) && at >= from && at < to;
  });
  return [...listed, ...gone.map((e) => vanished(e, observedAt, sha256))].flatMap((e) => {
    const last = known.get(e.providerEventId);
    if (last?.payloadHash === e.payloadHash) return [];
    return [{ ...e, revision: last ? last.revision + 1 : 0 }];
  });
}

/** The version to record when a provider stops listing an event it had announced. */
const vanished = (
  last: EconomicEvent,
  observedAt: number,
  sha256: (text: string) => string,
): EconomicEvent => withHash({ ...last, status: 'UNKNOWN', observedAt: iso(observedAt) }, sha256);

const NOT_CONTENT = new Set(['observedAt', 'revision', 'payloadHash']);
function withHash(event: EconomicEvent, sha256: (text: string) => string): EconomicEvent {
  const content = Object.entries(event).filter(([key]) => !NOT_CONTENT.has(key));
  const text = JSON.stringify(content.sort(([a], [b]) => (a < b ? -1 : 1)));
  return parseContract('EconomicEvent', { ...event, payloadHash: sha256(text) });
}

/** Whether the event has a figure to wait for. A press conference has none. */
export const hasFigure = (type: EconomicEvent['type']): boolean => type !== 'FOMC_PRESS_CONFERENCE';
/** A release counts once its figure arrived, not when a provider merely says "released". */
export const isReleased = (e: EconomicEvent): boolean =>
  e.releasedAt !== null && (e.actual !== null || !hasFigure(e.type));

/** Calendar range each poll asks for. The past supplies the history of surprises. */
export const CALENDAR_PAST = 400 * DAY;
export const CALENDAR_AHEAD = 14 * DAY;
/** How long after its scheduled time a missing release counts as overdue. */
export const RELEASE_GRACE = 5 * MINUTE;
