import { Inject, Injectable } from '@nestjs/common';
import type { AppConfig } from '@xau/config';
import type { Bar, Instrument, MarketSnapshot, Quote } from '@xau/contracts';
import { MarketStore } from '@xau/db';
import {
  assessMarket,
  DAY,
  findMissing,
  HISTORY_DAYS,
  isBarExpected,
  barOpen,
  DURATION,
  recentExpectedOpens,
  TIMEFRAMES,
  type MarketHealth,
  type MarketStatus,
  type Timeframe,
} from '@xau/trading-domain';
import { PrismaService } from '../../common/prisma.js';
import { APP_CONFIG } from '../../common/tokens.js';

export const MARKET_STATUSES = [
  'FRESH',
  'CLOSED',
  'STALE',
  'INCOMPLETE',
  'UNAVAILABLE',
] as const satisfies MarketStatus[];

export interface CurrentMarket {
  health: MarketHealth;
  instrument: Instrument | null;
  quote: Quote | null;
  snapshot: MarketSnapshot | null;
}

@Injectable()
export class MarketService {
  readonly source = 'SIMULATED' as const;
  private readonly store: MarketStore;

  constructor(
    @Inject(PrismaService) prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {
    this.store = new MarketStore(prisma, { id: config.market.feedId, source: this.source });
  }

  /**
   * Health is judged at request time, so a dead worker shows as stale rather than as the last
   * good state. A DEMO account gets nothing: simulated prices must never stand in for its feed.
   */
  async current(mode: string): Promise<CurrentMarket> {
    const now = Date.now();
    const stored = mode === 'DEMO' ? null : await this.store.latestInstrument();
    const from = now - HISTORY_DAYS * DAY;
    const [quote, snapshot, failing, ...opens] = stored
      ? await Promise.all([
          this.store.latestQuote(stored.spec.digits),
          this.store.latestSnapshot(),
          this.store.isFailing(),
          ...TIMEFRAMES.map((tf) => this.store.barOpens(tf, from)),
        ])
      : [null, null, false];
    const missing = findMissing((tf) => opens[TIMEFRAMES.indexOf(tf)] ?? new Set(), now);
    return {
      health: assessMarket({
        now,
        quote,
        feedFailing: failing,
        missing,
        limits: this.config.market.limits,
      }),
      instrument: stored?.spec ?? null,
      quote,
      snapshot: snapshot?.snapshot ?? null,
    };
  }

  /** The newest quote and enough M5 bars to tell whether the market has settled. */
  async recent(now: number): Promise<{ quote: Quote | null; m5: Bar[] }> {
    const stored = await this.store.latestInstrument();
    if (!stored) return { quote: null, m5: [] };
    const { digits } = stored.spec;
    const from = recentExpectedOpens('M5', now, 60)[0]!;
    const [quote, m5] = await Promise.all([
      this.store.latestQuote(digits),
      this.store.loadBars('M5', from, now, digits),
    ]);
    return { quote, m5 };
  }

  async bars(tf: Timeframe, from: number, to: number): Promise<{ bars: Bar[]; missing: number[] }> {
    const stored = await this.store.latestInstrument();
    const bars = stored ? await this.store.loadBars(tf, from, to, stored.spec.digits) : [];
    const have = new Set(bars.map((b) => Date.parse(b.openAt)));
    const missing: number[] = [];
    const end = Math.min(to, Date.now() - DURATION[tf]);
    const first = barOpen(from + DURATION[tf] - 1, tf);
    for (let at = first; at < end; at += DURATION[tf])
      if (!have.has(at) && isBarExpected(at, tf)) missing.push(at);
    return { bars, missing };
  }
}
