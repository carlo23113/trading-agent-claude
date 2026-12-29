import type { Instrument, MacroSnapshot, Quote } from '@xau/contracts';
import {
  assessMacro,
  assessMarket,
  DAY,
  findMissing,
  HISTORY_DAYS,
  isSettled,
  recentExpectedOpens,
  TIMEFRAMES,
  type HealthLimits,
  type MacroLimits,
  type MarketHealth,
} from '@xau/trading-domain';
import { createHash, randomUUID } from 'node:crypto';
import type { CalendarStore } from './calendar-store.js';
import type { MarketStore } from './market-store.js';

export interface Conditions {
  instrument: Instrument;
  quote: Quote;
  health: MarketHealth;
  macro: MacroSnapshot;
}

/** Market and calendar judged now, from storage. Null before any price exists. */
export async function currentConditions(input: {
  market: MarketStore;
  calendar: Pick<CalendarStore, 'sources' | 'versions'>;
  required: readonly string[];
  marketLimits: HealthLimits;
  calendarLimits: MacroLimits;
  now: number;
}): Promise<Conditions | null> {
  const { market, calendar, required, now } = input;
  const stored = await market.latestInstrument();
  const quote = stored && (await market.latestQuote(stored.spec.digits));
  if (!quote) return null;
  const from = recentExpectedOpens('M5', now, 60)[0]!;
  const [feedFailing, m5, sources, events, ...opens] = await Promise.all([
    market.isFailing(),
    market.loadBars('M5', from, now, stored.spec.digits),
    calendar.sources(required),
    calendar.versions(required, now),
    ...TIMEFRAMES.map((tf) => market.barOpens(tf, now - HISTORY_DAYS * DAY)),
  ]);
  const health = assessMarket({
    now,
    quote,
    feedFailing,
    missing: findMissing((tf) => opens[TIMEFRAMES.indexOf(tf)]!, now),
    limits: input.marketLimits,
  });
  const macro = assessMacro({
    id: randomUUID(),
    asOf: now,
    required,
    sources,
    events,
    settled: isSettled(m5, quote, health, input.calendarLimits),
    limits: input.calendarLimits,
    sha256: (text) => createHash('sha256').update(text).digest('hex'),
  });
  return { instrument: stored.spec, quote, health, macro };
}
