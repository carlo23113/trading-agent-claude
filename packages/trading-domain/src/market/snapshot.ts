import {
  parseContract,
  type AnalysisResult,
  type Bar,
  type MacroSnapshot,
  type MarketSnapshot,
  type Quote,
} from '@xau/contracts';
import type { MarketHealth } from './health.js';
import { iso, TIMEFRAMES, type Timeframe } from './time.js';

/** Recorded when the analysis service gave no answer, so there are no features. */
export const NO_FEATURES = 'none';

type Analysis = Pick<AnalysisResult, 'featureVersion' | 'features' | 'regime'>;

/** Identifies the exact contents of a window, so a replay can prove it found the same bars. */
export const windowText = (bars: readonly Bar[]): string =>
  bars
    .map((b) =>
      [b.openAt, b.open, b.high, b.low, b.close, b.tickVolume, b.spreadPoints, b.revision].join(),
    )
    .join('\n');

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
  analysis: Analysis | null;
  macro: MacroSnapshot;
  sha256: (text: string) => string;
}): MarketSnapshot {
  const { quote, health, analysis, macro, sha256 } = input;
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
        contentHash: sha256(windowText(window)),
      },
    ];
  });
  const missingFields = [
    ...TIMEFRAMES.filter((tf) => health.missingBars[tf] > 0).map((tf) => `bars.${tf}`),
    ...(analysis ? [] : ['features']),
    // A blackout is a known state. Only a calendar that cannot be trusted counts as missing.
    ...(macro.sources.every((s) => s.healthy) ? [] : ['macro']),
  ];
  const complete = health.status === 'FRESH' && missingFields.length === 0;
  const body = {
    schemaVersion: '1.0' as const,
    symbol: quote.symbol,
    asOf: iso(input.asOf),
    instrumentVersion: input.instrumentVersion,
    bars,
    featureVersion: analysis?.featureVersion ?? NO_FEATURES,
    features: analysis?.features ?? [],
    regime: analysis?.regime ?? ('UNKNOWN' as const),
    missingFields,
    status:
      health.status === 'STALE'
        ? ('STALE' as const)
        : complete
          ? ('FRESH' as const)
          : ('INCOMPLETE' as const),
    source: quote.source,
  };
  const contentHash = sha256(
    JSON.stringify([
      body,
      macro.contentHash,
      quote.brokerSymbol,
      quote.bid,
      quote.ask,
      quote.brokerAt,
    ]),
  );
  return parseContract('MarketSnapshot', {
    ...body,
    id: input.id,
    macroSnapshotId: macro.id,
    quoteId: quote.id,
    contentHash,
  });
}
