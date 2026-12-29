import type { Quote } from '@xau/contracts';
import { isMarketOpen, recentExpectedOpens } from './hours.js';
import { DURATION, TIMEFRAMES, type Timeframe } from './time.js';

export type MarketStatus = 'FRESH' | 'CLOSED' | 'STALE' | 'INCOMPLETE' | 'UNAVAILABLE';
export type MarketReason =
  | 'NO_QUOTE'
  | 'QUOTE_STALE'
  | 'QUOTE_FROM_FUTURE'
  | 'FEED_FAILING'
  | 'MARKET_CLOSED'
  | 'BAR_LATE'
  | 'BAR_GAPS';

export interface HealthLimits {
  maxQuoteAgeMs: number;
  /** How long after an M5 close the bar may still be on its way. */
  barGraceMs: number;
  maxClockSkewMs: number;
}

/** Enough history for the slowest planned feature (EMA 200) to warm up. */
export const WINDOW: Record<Timeframe, number> = { M5: 300, M15: 300, H1: 300, H4: 250, D1: 20 };
/** Calendar days that comfortably cover every window. */
export const HISTORY_DAYS = 75;

export interface MarketHealth {
  status: MarketStatus;
  reasons: MarketReason[];
  marketOpen: boolean;
  quoteAgeMs: number | null;
  missingBars: Record<Timeframe, number>;
}

/** Opens that should be stored for each window but are not. */
export function findMissing(
  present: (tf: Timeframe) => ReadonlySet<number>,
  now: number,
): Record<Timeframe, number[]> {
  return Object.fromEntries(
    TIMEFRAMES.map((tf) => {
      const have = present(tf);
      return [tf, recentExpectedOpens(tf, now, WINDOW[tf]).filter((at) => !have.has(at))];
    }),
  ) as Record<Timeframe, number[]>;
}

/**
 * Judges data at `now`. Only FRESH may ever support a new entry. Every reason is reported; the
 * status is the most serious of them.
 */
export function assessMarket(input: {
  now: number;
  quote: Quote | null;
  feedFailing: boolean;
  missing: Record<Timeframe, number[]>;
  limits: HealthLimits;
}): MarketHealth {
  const { now, quote, limits } = input;
  const reasons: MarketReason[] = [];
  const marketOpen = isMarketOpen(now);
  const quoteAgeMs = quote ? now - Date.parse(quote.brokerAt) : null;

  if (quoteAgeMs === null) reasons.push('NO_QUOTE');
  else if (quoteAgeMs < -limits.maxClockSkewMs) reasons.push('QUOTE_FROM_FUTURE');
  else if (marketOpen && quoteAgeMs > limits.maxQuoteAgeMs) reasons.push('QUOTE_STALE');
  if (input.feedFailing) reasons.push('FEED_FAILING');
  if (!marketOpen) reasons.push('MARKET_CLOSED');

  // Just after a close, the newest bar is in transit rather than lost.
  let late = false;
  let gaps = false;
  for (const tf of TIMEFRAMES) {
    const newest = recentExpectedOpens(tf, now, 1)[0]!;
    for (const openAt of input.missing[tf]) {
      if (openAt !== newest) gaps = true;
      else if (now - (openAt + DURATION[tf]) > limits.barGraceMs) late = true;
    }
  }
  if (late) reasons.push('BAR_LATE');
  if (gaps) reasons.push('BAR_GAPS');

  const has = (...codes: MarketReason[]) => codes.some((c) => reasons.includes(c));
  const status: MarketStatus = has('NO_QUOTE')
    ? 'UNAVAILABLE'
    : has('QUOTE_STALE', 'QUOTE_FROM_FUTURE', 'FEED_FAILING', 'BAR_LATE')
      ? 'STALE'
      : has('BAR_GAPS')
        ? 'INCOMPLETE'
        : has('MARKET_CLOSED')
          ? 'CLOSED'
          : 'FRESH';
  return {
    status,
    reasons,
    marketOpen,
    quoteAgeMs,
    missingBars: Object.fromEntries(
      TIMEFRAMES.map((tf) => [tf, input.missing[tf].length]),
    ) as Record<Timeframe, number>,
  };
}
