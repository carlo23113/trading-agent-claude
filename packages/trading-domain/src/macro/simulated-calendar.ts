import type { EconomicEvent } from '@xau/contracts';
import { DAY, iso } from '../market/time.js';
import {
  zonedInstant,
  type CalendarPage,
  type CalendarProvider,
  type ProviderEvent,
} from './provider.js';

const ZONE = 'America/New_York';
const REVISED_AFTER = 28 * DAY;

/** Day of month (1-31) of the nth given weekday; n = -1 means the last one. */
function weekday(year: number, month: number, day: number, n: number): number {
  const days = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const all = Array.from({ length: days }, (_, i) => i + 1).filter(
    (d) => new Date(Date.UTC(year, month, d)).getUTCDay() === day,
  );
  return all.at(n < 0 ? n : n - 1)!;
}

interface Rule {
  type: EconomicEvent['type'];
  impact: EconomicEvent['impact'];
  time: string;
  day: (year: number, month: number) => number;
  /** Months (0-11) it is published in; every month when absent. */
  months?: number[];
  figure?: { base: number; spread: number; digits: number; units: 'PERCENT' | 'THOUSANDS' };
}
const FOMC_MONTHS = [0, 2, 4, 5, 6, 8, 10, 11];
const percent = (base: number, spread: number) => ({
  base,
  spread,
  digits: 1,
  units: 'PERCENT' as const,
});
const RULES: Rule[] = [
  {
    type: 'EMPLOYMENT',
    impact: 'HIGH',
    time: '08:30',
    day: (y, m) => weekday(y, m, 5, 1),
    figure: { base: 150, spread: 60, digits: 0, units: 'THOUSANDS' },
  },
  {
    type: 'CPI',
    impact: 'HIGH',
    time: '08:30',
    day: (y, m) => weekday(y, m, 3, 2),
    figure: percent(0.3, 0.2),
  },
  {
    type: 'PPI',
    impact: 'MEDIUM',
    time: '08:30',
    day: (y, m) => weekday(y, m, 4, 2),
    figure: percent(0.2, 0.3),
  },
  {
    type: 'PCE',
    impact: 'HIGH',
    time: '08:30',
    day: (y, m) => weekday(y, m, 5, -1),
    figure: percent(0.2, 0.1),
  },
  {
    type: 'GDP',
    impact: 'MEDIUM',
    time: '08:30',
    day: (y, m) => weekday(y, m, 4, -1),
    figure: percent(2.1, 0.8),
  },
  {
    type: 'FOMC_DECISION',
    impact: 'HIGH',
    time: '14:00',
    day: (y, m) => weekday(y, m, 3, 3),
    months: FOMC_MONTHS,
    figure: { ...percent(4, 0.2), digits: 2 },
  },
  {
    type: 'FOMC_PRESS_CONFERENCE',
    impact: 'HIGH',
    time: '14:30',
    day: (y, m) => weekday(y, m, 3, 3),
    months: FOMC_MONTHS,
  },
];

export interface CalendarFaults {
  down?: boolean;
  /** Changes or removes events before they are returned. */
  alter?: (event: ProviderEvent) => ProviderEvent | null;
  add?: ProviderEvent[];
  coverageTo?: string;
}

/**
 * An invented calendar. Days follow simple rules that resemble the real pattern but are not the
 * real schedule, and every figure is random. Two instances with one seed agree unless faulted.
 */
export class SimulatedCalendar implements CalendarProvider {
  readonly source = 'SIMULATED' as const;
  faults: CalendarFaults = {};

  constructor(
    readonly id: string,
    private readonly now: () => number,
    private readonly seed: number,
  ) {}

  async fetch(from: string, to: string): Promise<CalendarPage> {
    if (this.faults.down) throw new Error('Simulated calendar is down');
    const [start, end] = [Date.parse(from), Date.parse(to)];
    const events: ProviderEvent[] = [];
    const first = new Date(start - 31 * DAY);
    for (let n = 0; ; n++) {
      const month = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + n, 1));
      if (+month > end) break;
      for (const rule of RULES) {
        const event = this.event(rule, month.getUTCFullYear(), month.getUTCMonth());
        if (!event) continue;
        const at = zonedInstant(event.scheduled.date, event.scheduled.time, ZONE);
        if (at >= start && at < end) events.push(event);
      }
    }
    const { alter, add, coverageTo } = this.faults;
    return {
      coverageFrom: from,
      coverageTo: coverageTo ?? to,
      events: [...events.flatMap((e) => (alter ? (alter(e) ?? []) : e)), ...(add ?? [])],
    };
  }

  private event(rule: Rule, year: number, month: number): ProviderEvent | null {
    if (rule.months && !rule.months.includes(month)) return null;
    const pad = (n: number) => String(n).padStart(2, '0');
    const scheduled = {
      date: `${year}-${pad(month + 1)}-${pad(rule.day(year, month))}`,
      time: rule.time,
      zone: ZONE,
    };
    const releasedAt = zonedInstant(scheduled.date, scheduled.time, ZONE) + 2000;
    const age = this.now() - releasedAt;
    const reference = iso(Date.UTC(year, month - 1, 1)).slice(0, 7);
    const index = year * 12 + month;
    const { figure } = rule;
    const revises = rule.type === 'EMPLOYMENT' && age >= REVISED_AFTER;
    return {
      providerEventId: `${rule.type.toLowerCase()}-${reference}`,
      type: rule.type,
      period: reference,
      currency: 'USD',
      impact: rule.impact,
      scheduled,
      status: age < 0 ? 'SCHEDULED' : revises ? 'REVISED' : 'RELEASED',
      forecast: figure ? this.value(rule, index, 'forecast') : null,
      previous: figure ? this.value(rule, index - 1, 'actual') : null,
      actual: figure && age >= 0 ? this.value(rule, index, revises ? 'revised' : 'actual') : null,
      units: figure?.units ?? null,
      releasedAt: age >= 0 ? iso(releasedAt) : null,
      sourceUrl: null,
    };
  }

  private value(rule: Rule, index: number, kind: 'forecast' | 'actual' | 'revised'): string {
    const { base, spread, digits } = rule.figure!;
    const own = noise(`${this.seed}:${rule.type}:${index}`);
    const miss = kind === 'forecast' ? 0 : noise(`${this.seed}:${rule.type}:${index}:miss`) / 2;
    const later = kind === 'revised' ? noise(`${this.seed}:${rule.type}:${index}:later`) / 4 : 0;
    return (base + spread * (own + miss + later)).toFixed(digits).replace(/^-(0(\.0+)?)$/, '$1');
  }
}

/** The two providers whose agreement is required. The seed keeps their histories separate. */
export const simulatedCalendarIds = (seed: number): [string, string] => [
  `simulated-a-${seed}`,
  `simulated-b-${seed}`,
];

/** Deterministic noise in [-1, 1) from text (FNV-1a with a final mix). */
function noise(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
  return ((h ^ (h >>> 15)) >>> 0) / 2 ** 31 - 1;
}
