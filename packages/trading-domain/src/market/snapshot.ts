import { parseContract, type Bar, type MarketSnapshot, type Quote } from '@xau/contracts';
import type { MarketHealth } from './health.js';
import { iso, TIMEFRAMES, type Timeframe } from './time.js';

/** Bars only so far. Phase 2 adds features and changes this. */
export const FEATURE_VERSION = 'none';

/**
 * Builds the immutable decision input. The hash covers content rather than database IDs, so
 * replaying the same data yields the same hash.
 */
export function buildSnapshot(input: {
  id: string;
  asOf: number;
  quote: Quote;
  instrumentVersion: number;
  bars: Record<Timeframe, readonly Bar[]>;
  health: MarketHealth;
  sha256: (text: string) => string;
}): MarketSnapshot {
  const { quote, health, sha256 } = input;
  const bars = TIMEFRAMES.flatMap((timeframe) => {
    const window = input.bars[timeframe];
    const [first, last] = [window[0], window.at(-1)];
    if (!first || !last) return [];
    return [
      {
        timeframe,
        fromOpenAt: first.openAt,
        toCloseAt: last.closeAt,
        count: window.length,
        latestAvailableAt: iso(Math.max(...window.map((b) => Date.parse(b.availableAt)))),
        contentHash: sha256(
          window
            .map((b) =>
              [
                b.openAt,
                b.open,
                b.high,
                b.low,
                b.close,
                b.tickVolume,
                b.spreadPoints,
                b.revision,
              ].join(),
            )
            .join('\n'),
        ),
      },
    ];
  });
  const body = {
    schemaVersion: '1.0' as const,
    symbol: quote.symbol,
    asOf: iso(input.asOf),
    instrumentVersion: input.instrumentVersion,
    bars,
    featureVersion: FEATURE_VERSION,
    features: [],
    regime: 'UNKNOWN' as const,
    macroSnapshotId: null,
    // Features and macro do not exist yet, so no snapshot can be FRESH before they do.
    missingFields: [
      ...TIMEFRAMES.filter((tf) => health.missingBars[tf] > 0).map((tf) => `bars.${tf}`),
      'features',
      'macro',
    ],
    status: health.status === 'STALE' ? ('STALE' as const) : ('INCOMPLETE' as const),
    source: quote.source,
  };
  const contentHash = sha256(
    JSON.stringify([body, quote.brokerSymbol, quote.bid, quote.ask, quote.brokerAt]),
  );
  return parseContract('MarketSnapshot', {
    ...body,
    id: input.id,
    quoteId: quote.id,
    contentHash,
  });
}
