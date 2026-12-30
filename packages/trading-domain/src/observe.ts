import type {
  AnalysisRequest,
  Bar,
  EconomicEvent,
  Instrument,
  MacroSnapshot,
  Quote,
} from '@xau/contracts';
import {
  assessMacro,
  entryBlocks,
  isSettled,
  type CalendarSourceState,
  type MacroLimits,
} from './macro/index.js';
import { assessMarket, type HealthLimits, type MarketHealth } from './market/health.js';
import { iso, TIMEFRAMES, type Timeframe } from './market/time.js';

export interface Observation {
  health: MarketHealth;
  macro: MacroSnapshot;
  /** What the analysis service is asked. */
  request: Omit<AnalysisRequest, 'strategies'>;
}

/**
 * Judges the market and the calendar at one instant and frames the question for the strategies.
 * Live ingestion and historical replay both use it, so they cannot see things differently.
 */
export function observe(input: {
  snapshotId: string;
  macroId: string;
  asOf: number;
  quote: Quote;
  instrument: Instrument;
  bars: Record<Timeframe, readonly Bar[]>;
  missing: Record<Timeframe, number[]>;
  marketLimits: HealthLimits;
  calendar: {
    required: readonly string[];
    sources: readonly CalendarSourceState[];
    events: readonly EconomicEvent[];
    limits: MacroLimits;
  };
  sha256: (text: string) => string;
}): Observation {
  const { asOf, quote, instrument, bars, missing, calendar, sha256 } = input;
  const limits = input.marketLimits;
  const health = assessMarket({ now: asOf, quote, feedFailing: false, missing, limits });
  const macro = assessMacro({
    ...calendar,
    id: input.macroId,
    asOf,
    settled: isSettled(bars.M5, quote, health, calendar.limits),
    sha256,
  });
  return {
    health,
    macro,
    request: {
      schemaVersion: '1.0',
      snapshotId: input.snapshotId,
      asOf: iso(asOf),
      dataStatus: health.status === 'FRESH' ? 'FRESH' : 'NOT_FRESH',
      entryBlocks: entryBlocks(macro),
      instrument,
      quote,
      bars: TIMEFRAMES.flatMap((tf) => bars[tf]),
    },
  };
}
