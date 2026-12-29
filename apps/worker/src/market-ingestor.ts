import { parseContract, type AnalysisRequest, type Bar, type Quote } from '@xau/contracts';
import type { CalendarStore, Feed, MarketStore, StoredInstrument } from '@xau/db';
import {
  assessMacro,
  assessMarket,
  buildSnapshot,
  DAY,
  DURATION,
  entryBlocks,
  findMissing,
  HISTORY_DAYS,
  HOUR,
  instrumentRefusals,
  isSettled,
  iso,
  recentExpectedOpens,
  TIMEFRAMES,
  WINDOW,
  type HealthLimits,
  type MacroLimits,
  type MarketDataSource,
  type Timeframe,
} from '@xau/trading-domain';
import { createHash, randomUUID } from 'node:crypto';
import type { Analyst } from './analyst.js';

const SYMBOL = 'XAUUSD';
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const SPEC_REFRESH = HOUR;
/** Closed bars re-read after every M5 close, to notice corrections. */
const RECHECK = 3;

export interface IngestorOptions {
  source: MarketDataSource;
  store: MarketStore;
  analyst: Pick<Analyst, 'analyze'>;
  /** Every required provider must be healthy and agree, or new entries are blocked. */
  calendar: {
    store: Pick<CalendarStore, 'sources' | 'versions'>;
    required: readonly string[];
    limits: MacroLimits;
  };
  /** Told about each failed analysis, which is retried and never stops ingestion. */
  onAnalysisError?: (message: string) => void;
  feed: Feed;
  brokerAliases: string[];
  limits: HealthLimits;
  quoteRetentionHours: number;
  now: () => number;
  /** Where the first read after a start begins. Defaults to the full history. */
  historyStart?: (tf: Timeframe, now: number) => number;
}

/**
 * Copies one feed into storage. It only reads from the source, and running it twice is harmless
 * because every write is idempotent. Call tick() repeatedly and never concurrently.
 */
export class MarketIngestor {
  private instrument: (StoredInstrument & { checkedAt: number }) | null = null;
  private present: Record<Timeframe, Set<number>> | null = null;
  private syncedSlot = 0;
  private snapshotTrigger = 0;
  private prunedAt = 0;

  constructor(private readonly options: IngestorOptions) {}

  async tick(): Promise<void> {
    const { store, now } = this.options;
    await store.register();
    try {
      const instrument = await this.refreshInstrument();
      await this.syncBars();
      // Read after the bars: loading history takes seconds, which would age the quote.
      const quote = await store.saveQuote(await this.readQuote());
      await this.snapshot(instrument, quote);
      await this.prune();
      await store.markSuccess(now());
    } catch (error) {
      await store.markFailure(now(), error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  private async refreshInstrument(): Promise<StoredInstrument> {
    const { source, store, brokerAliases, now } = this.options;
    if (this.instrument && now() - this.instrument.checkedAt < SPEC_REFRESH) return this.instrument;
    const spec = parseContract('Instrument', await source.getInstrument(SYMBOL));
    const reasons = instrumentRefusals(spec, brokerAliases);
    if (reasons.length > 0)
      throw new Error(`Instrument ${spec.brokerSymbol} refused: ${reasons.join(', ')}`);
    this.assertOrigin(spec);
    this.instrument = { ...(await store.saveInstrument(spec)), checkedAt: now() };
    return this.instrument;
  }

  private async readQuote(): Promise<Quote> {
    const quote = parseContract('Quote', await this.options.source.getQuote(SYMBOL));
    this.assertOrigin(quote);
    return quote;
  }

  private async syncBars(): Promise<void> {
    const { source, store, now, limits } = this.options;
    const at = now();
    const present = (this.present ??= await this.loadPresent(at));
    const [newest] = recentExpectedOpens('M5', at, 1);
    const inTransit = !present.M5.has(newest!) && at - newest! - DURATION.M5 <= limits.barGraceMs;
    // Once per M5 close, and on every tick while the newest bar is still on its way.
    if (this.syncedSlot === newest && !inTransit) return;

    const missing = findMissing((tf) => present[tf], at);
    for (const tf of TIMEFRAMES) {
      // The first pass after a start re-reads all history, repairing whatever was lost meanwhile.
      const from =
        this.syncedSlot === 0
          ? (this.options.historyStart?.(tf, at) ?? at - HISTORY_DAYS * DAY)
          : Math.min(missing[tf][0] ?? Infinity, recentExpectedOpens(tf, at, RECHECK)[0]!);
      const bars = (await source.getBars(SYMBOL, tf, iso(from), iso(at))).map((input) => {
        const bar = parseContract('Bar', input);
        this.assertOrigin(bar);
        if (bar.timeframe !== tf || !bar.closed || Date.parse(bar.availableAt) > at)
          throw new Error(`Feed returned an unusable ${tf} bar for ${bar.openAt}`);
        return bar;
      });
      await store.saveBars(tf, bars);
      for (const bar of bars) present[tf].add(Date.parse(bar.openAt));
      const oldest = at - HISTORY_DAYS * DAY;
      for (const open of present[tf]) if (open < oldest) present[tf].delete(open);
    }
    this.syncedSlot = newest!;
  }

  private async snapshot(instrument: StoredInstrument, quote: Quote): Promise<void> {
    const { store, now, limits } = this.options;
    const asOf = now();
    const present = this.present!;
    const [newest] = recentExpectedOpens('M5', asOf, 1);
    const trigger = newest! + DURATION.M5;
    if (trigger === this.snapshotTrigger) return;
    // Give the triggering bar its grace period; after that, record that it never came.
    if (!present.M5.has(newest!) && asOf - trigger <= limits.barGraceMs) return;

    const bars = {} as Record<Timeframe, Bar[]>;
    for (const tf of TIMEFRAMES) {
      const from = recentExpectedOpens(tf, asOf, WINDOW[tf])[0]!;
      bars[tf] = await store.loadBars(tf, from, asOf, instrument.spec.digits);
    }
    const missing = findMissing((tf) => present[tf], asOf);
    const health = assessMarket({ now: asOf, quote, feedFailing: false, missing, limits });
    const { calendar } = this.options;
    const macro = assessMacro({
      id: randomUUID(),
      asOf,
      required: calendar.required,
      sources: await calendar.store.sources(calendar.required),
      events: await calendar.store.versions(calendar.required, asOf),
      settled: isSettled(bars.M5, quote, health, calendar.limits),
      limits: calendar.limits,
      sha256,
    });
    const id = randomUUID();
    const analysis = await this.analyze({
      schemaVersion: '1.0',
      snapshotId: id,
      asOf: iso(asOf),
      dataStatus: health.status === 'FRESH' ? 'FRESH' : 'NOT_FRESH',
      entryBlocks: entryBlocks(macro),
      instrument: instrument.spec,
      quote,
      bars: TIMEFRAMES.flatMap((tf) => bars[tf]),
    });
    // Try again within the same grace period; after that, record a snapshot without features.
    if (!analysis && asOf - trigger <= limits.barGraceMs) return;
    const snapshot = buildSnapshot({
      id,
      asOf,
      quote,
      instrumentVersion: instrument.spec.version,
      bars,
      health,
      analysis,
      macro,
      sha256,
    });
    await store.saveSnapshot({
      snapshot,
      macro,
      triggerCloseAt: trigger,
      specId: instrument.id,
      health,
      evaluations: analysis?.evaluations ?? [],
    });
    this.snapshotTrigger = trigger;
  }

  private async analyze(request: Omit<AnalysisRequest, 'strategies'>) {
    try {
      return await this.options.analyst.analyze(request);
    } catch (error) {
      this.options.onAnalysisError?.(error instanceof Error ? error.message : String(error));
      return null;
    }
  }

  private async loadPresent(at: number): Promise<Record<Timeframe, Set<number>>> {
    const from = at - HISTORY_DAYS * DAY;
    const entries = TIMEFRAMES.map(
      async (tf) => [tf, await this.options.store.barOpens(tf, from)] as const,
    );
    return Object.fromEntries(await Promise.all(entries)) as Record<Timeframe, Set<number>>;
  }

  private async prune(): Promise<void> {
    const at = this.options.now();
    if (at - this.prunedAt < HOUR) return;
    await this.options.store.pruneQuotes(at - this.options.quoteRetentionHours * HOUR);
    this.prunedAt = at;
  }

  private assertOrigin(data: { source: string; brokerSymbol: string }): void {
    const { feed, brokerAliases } = this.options;
    if (data.source !== feed.source)
      throw new Error(`Expected ${feed.source} data but received ${data.source}`);
    if (!brokerAliases.includes(data.brokerSymbol))
      throw new Error(`Broker symbol not allowlisted: ${data.brokerSymbol}`);
  }
}
