import type { Api } from '@xau/contracts';

type Paths = Api.paths;
export type NewsStatus =
  Paths['/api/v1/calendar/status']['get']['responses'][200]['content']['application/json'];
export type Calendar = Api.components['schemas']['CalendarDto'];
export type EventVersion = Calendar['items'][number]['versions'][number];

const REASONS: Record<string, string> = {
  CALENDAR_UNAVAILABLE: 'The calendar has not been read.',
  CALENDAR_STALE: 'The calendar has not been updated recently.',
  CALENDAR_COVERAGE_GAP: 'The calendar does not reach far enough ahead.',
  SOURCES_DISAGREE: 'Calendar sources disagree about a nearby release.',
  NEWS_BLACKOUT: 'A high-impact US release is close.',
  RELEASE_OVERDUE: 'A high-impact release has not arrived.',
  UNEXPECTED_EVENT: 'A high-impact event was announced at short notice.',
  POST_RELEASE_UNSTABLE: 'The market has not settled after a release.',
};
const TYPES: Record<EventVersion['type'], string> = {
  CPI: 'Consumer prices (CPI)',
  PPI: 'Producer prices (PPI)',
  EMPLOYMENT: 'Employment report',
  PCE: 'PCE prices',
  GDP: 'GDP',
  FOMC_DECISION: 'Fed rate decision',
  FOMC_PRESS_CONFERENCE: 'Fed press conference',
};
const STATUSES: Record<EventVersion['status'], string> = {
  SCHEDULED: 'Scheduled',
  RELEASED: 'Released',
  REVISED: 'Revised',
  DELAYED: 'Delayed',
  CANCELLED: 'Cancelled',
  UNKNOWN: 'No longer listed',
};

export const eventLabel = (type: EventVersion['type']): string => TYPES[type];
export const statusText = (status: EventVersion['status']): string => STATUSES[status];
export const isNewsReason = (code: string): boolean => code in REASONS;
export const newsReason = (code: string): string => REASONS[code] ?? code;

/** Null means the server could not be asked, which must never read as "clear". */
export function newsLabel(status: NewsStatus | null): string {
  if (!status) return 'News status unknown';
  if (status.riskFlag === 'BLOCKED') return 'New entries blocked';
  return status.riskFlag === 'ELEVATED' ? 'News soon' : 'No news block';
}

/** Missing is said, never shown as zero or left blank. */
export function figure(value: string | null, units: EventVersion['units']): string {
  if (value === null) return 'none';
  return units === 'PERCENT' ? `${value}%` : units === 'THOUSANDS' ? `${value}K` : value;
}
export function countdown(to: string, now: number): string {
  const minutes = Math.ceil((Date.parse(to) - now) / 60_000);
  if (minutes <= 0) return 'now';
  if (minutes < 60) return `in ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `in ${hours} h ${minutes % 60} min` : `in ${Math.floor(hours / 24)} days`;
}

export interface CalendarRow {
  key: string;
  type: EventVersion['type'];
  impact: EventVersion['impact'];
  /** The latest version from each source. */
  latest: EventVersion[];
  versions: EventVersion[];
}
/** Puts the same release from different sources on one row. */
export function toRows(calendar: Calendar): CalendarRow[] {
  const rows = new Map<string, CalendarRow>();
  for (const { versions } of calendar.items) {
    const last = versions.at(-1)!;
    const key = `${last.currency}:${last.type}:${last.period}`;
    const row = rows.get(key);
    if (row) {
      row.latest.push(last);
      row.versions.push(...versions);
      if (last.impact === 'HIGH') row.impact = 'HIGH';
    } else {
      rows.set(key, {
        key,
        type: last.type,
        impact: last.impact,
        latest: [last],
        versions: [...versions],
      });
    }
  }
  for (const row of rows.values())
    row.versions.sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt));
  return [...rows.values()];
}
type Field = 'scheduledAt' | 'forecast' | 'previous' | 'actual';
/** The value every source agrees on, or undefined when they differ. */
export function agreed(row: CalendarRow, field: Field): string | null | undefined {
  const given = row.latest.flatMap((e) => e[field] ?? []);
  const same = given.every((v) => (field === 'scheduledAt' ? v === given[0] : +v === +given[0]!));
  return same ? (given[0] ?? null) : undefined;
}
