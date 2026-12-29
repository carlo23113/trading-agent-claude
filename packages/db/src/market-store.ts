import {
  parseContract,
  type AnalysisRequest,
  type Bar,
  type Instrument,
  type MacroSnapshot,
  type MarketSnapshot,
  type Quote,
  type StrategyEvaluation,
} from '@xau/contracts';
import {
  entryBlocks,
  NO_FEATURES,
  sameTerms,
  windowText,
  type MarketHealth,
  type Timeframe,
} from '@xau/trading-domain';
import { createHash } from 'node:crypto';
import type {
  Bar as BarRow,
  Prisma,
  PrismaClient,
  Quote as QuoteRow,
} from './generated/prisma/client.js';
import { evaluationInclude, saveEvaluations, toEvaluation } from './strategy-store.js';

export interface Feed {
  id: string;
  source: 'SIMULATED' | 'DEMO_BROKER';
}
export interface StoredInstrument {
  id: string;
  spec: Instrument;
}

const SYMBOL = 'XAUUSD' as const;
const CHUNK = 2000;

/** Reads and writes market data for exactly one feed. */
export class MarketStore {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly feed: Feed,
  ) {}

  async register(): Promise<void> {
    const row = await this.prisma.marketFeed.upsert({
      where: { id: this.feed.id },
      update: {},
      create: this.feed,
    });
    if (row.source !== this.feed.source)
      throw new Error(`Feed ${this.feed.id} is already registered with source ${row.source}`);
  }
  async markSuccess(at: number): Promise<void> {
    await this.prisma.marketFeed.update({
      where: { id: this.feed.id },
      data: { lastSuccessAt: new Date(at) },
    });
  }
  async markFailure(at: number, error: string): Promise<void> {
    await this.prisma.marketFeed.update({
      where: { id: this.feed.id },
      data: { lastFailureAt: new Date(at), lastError: error.slice(0, 500) },
    });
  }
  async isFailing(): Promise<boolean> {
    const row = await this.prisma.marketFeed.findUnique({ where: { id: this.feed.id } });
    if (!row?.lastFailureAt) return false;
    return !row.lastSuccessAt || row.lastFailureAt >= row.lastSuccessAt;
  }

  /** Stores a new version only when the trading terms changed. */
  async saveInstrument(spec: Instrument): Promise<StoredInstrument> {
    const latest = await this.latestInstrument();
    if (latest && sameTerms(latest.spec, spec)) return latest;
    const versioned = { ...spec, version: (latest?.spec.version ?? 0) + 1 };
    const row = await this.prisma.instrumentSpec.create({
      data: {
        feedId: this.feed.id,
        symbol: spec.symbol,
        brokerSymbol: spec.brokerSymbol,
        version: versioned.version,
        spec: versioned as unknown as Prisma.InputJsonObject,
        capturedAt: new Date(spec.capturedAt),
      },
    });
    return { id: row.id, spec: versioned };
  }
  async latestInstrument(): Promise<StoredInstrument | null> {
    const row = await this.prisma.instrumentSpec.findFirst({
      where: { feedId: this.feed.id, symbol: SYMBOL },
      orderBy: { version: 'desc' },
    });
    return row && { id: row.id, spec: parseContract('Instrument', row.spec) };
  }

  /** Saves a quote once per sequence and returns it under its stored ID. */
  async saveQuote(quote: Quote): Promise<Quote> {
    const key = { feedId: this.feed.id, symbol: quote.symbol, sequence: BigInt(quote.sequence) };
    await this.prisma.quote.createMany({
      data: {
        ...key,
        brokerSymbol: quote.brokerSymbol,
        bid: quote.bid,
        ask: quote.ask,
        brokerAt: new Date(quote.brokerAt),
        receivedAt: new Date(quote.receivedAt),
      },
      skipDuplicates: true,
    });
    const row = await this.prisma.quote.findUniqueOrThrow({
      where: { feedId_symbol_sequence: key },
      select: { id: true },
    });
    return { ...quote, id: row.id };
  }
  async latestQuote(digits: number): Promise<Quote | null> {
    const row = await this.prisma.quote.findFirst({
      where: { feedId: this.feed.id, symbol: SYMBOL },
      orderBy: { brokerAt: 'desc' },
    });
    return row && this.toQuote(row, digits);
  }
  /** Deletes old quotes that no snapshot relies on. */
  async pruneQuotes(before: number): Promise<number> {
    const { count } = await this.prisma.quote.deleteMany({
      where: {
        feedId: this.feed.id,
        receivedAt: { lt: new Date(before) },
        snapshots: { none: {} },
      },
    });
    return count;
  }

  /** Inserts unseen bars, and a new revision where the broker changed one. Returns rows added. */
  async saveBars(timeframe: Timeframe, bars: readonly Bar[]): Promise<number> {
    let added = 0;
    for (let start = 0; start < bars.length; start += CHUNK) {
      const chunk = bars.slice(start, start + CHUNK);
      const known = new Map(
        (
          await this.rows(timeframe, {
            gte: new Date(chunk[0]!.openAt),
            lte: new Date(chunk.at(-1)!.openAt),
          })
        ).map((row) => [row.openAt.getTime(), row]),
      );
      const data = chunk.flatMap((bar): Prisma.BarCreateManyInput[] => {
        const old = known.get(Date.parse(bar.openAt));
        const same =
          old?.open.equals(bar.open) &&
          old.high.equals(bar.high) &&
          old.low.equals(bar.low) &&
          old.close.equals(bar.close) &&
          old.tickVolume === bar.tickVolume;
        if (same) return [];
        return [
          {
            feedId: this.feed.id,
            symbol: bar.symbol,
            brokerSymbol: bar.brokerSymbol,
            timeframe,
            openAt: new Date(bar.openAt),
            closeAt: new Date(bar.closeAt),
            availableAt: new Date(bar.availableAt),
            open: bar.open,
            high: bar.high,
            low: bar.low,
            close: bar.close,
            tickVolume: bar.tickVolume,
            spreadPoints: bar.spreadPoints,
            revision: old ? old.revision + 1 : 0,
          },
        ];
      });
      if (data.length === 0) continue;
      added += (await this.prisma.bar.createMany({ data, skipDuplicates: true })).count;
    }
    return added;
  }
  /** Latest revision of each bar opening in [from, to), oldest first. */
  async loadBars(timeframe: Timeframe, from: number, to: number, digits: number): Promise<Bar[]> {
    const rows = await this.rows(timeframe, { gte: new Date(from), lt: new Date(to) });
    return rows.map((row) => this.toBar(row, digits));
  }
  async barOpens(timeframe: Timeframe, from: number): Promise<Set<number>> {
    const rows = await this.prisma.bar.findMany({
      where: { feedId: this.feed.id, symbol: SYMBOL, timeframe, openAt: { gte: new Date(from) } },
      select: { openAt: true },
    });
    return new Set(rows.map((row) => row.openAt.getTime()));
  }

  /**
   * At most one snapshot exists per M5 bar; a second attempt is ignored. Evaluations are saved in
   * the same transaction, so neither exists without the other.
   */
  async saveSnapshot(input: {
    snapshot: MarketSnapshot;
    macro: MacroSnapshot;
    triggerCloseAt: number;
    specId: string;
    health: Pick<MarketHealth, 'status' | 'reasons'>;
    evaluations: readonly StrategyEvaluation[];
  }): Promise<boolean> {
    const { snapshot, macro, health } = input;
    return this.prisma.$transaction(async (tx) => {
      const taken = await tx.marketSnapshot.count({
        where: {
          feedId: this.feed.id,
          symbol: snapshot.symbol,
          triggerCloseAt: new Date(input.triggerCloseAt),
        },
      });
      if (taken > 0) return false;
      await tx.macroSnapshot.create({
        data: {
          id: macro.id,
          asOf: new Date(macro.asOf),
          riskFlag: macro.riskFlag,
          blockedUntil: macro.blockedUntil && new Date(macro.blockedUntil),
          document: macro as unknown as Prisma.InputJsonObject,
          contentHash: macro.contentHash,
        },
      });
      const { count } = await tx.marketSnapshot.createMany({
        data: {
          id: snapshot.id,
          feedId: this.feed.id,
          symbol: snapshot.symbol,
          asOf: new Date(snapshot.asOf),
          triggerCloseAt: new Date(input.triggerCloseAt),
          specId: input.specId,
          quoteId: snapshot.quoteId,
          macroId: macro.id,
          health: { status: health.status, reasons: health.reasons },
          featureVersion: snapshot.featureVersion,
          status: snapshot.status,
          document: snapshot as unknown as Prisma.InputJsonObject,
          contentHash: snapshot.contentHash,
        },
        skipDuplicates: true,
      });
      if (count === 1) await saveEvaluations(tx, snapshot.id, input.evaluations);
      return count === 1;
    });
  }

  /** Snapshots that have features, newest first. */
  async analysedSnapshotIds(limit: number): Promise<string[]> {
    const rows = await this.prisma.marketSnapshot.findMany({
      where: { feedId: this.feed.id, featureVersion: { not: NO_FEATURES } },
      orderBy: { triggerCloseAt: 'desc' },
      take: limit,
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }
  /** Everything the analysis was given for a snapshot, read back from storage, and its answer. */
  async loadAnalysis(id: string): Promise<{
    snapshot: MarketSnapshot;
    request: AnalysisRequest;
    evaluations: StrategyEvaluation[];
  }> {
    const row = await this.prisma.marketSnapshot.findFirstOrThrow({
      where: { id, feedId: this.feed.id },
      include: {
        spec: true,
        quote: true,
        macro: true,
        evaluations: { include: evaluationInclude },
      },
    });
    const snapshot = parseContract('MarketSnapshot', row.document);
    const instrument = parseContract('Instrument', row.spec.spec);
    const bars: Bar[] = [];
    for (const window of snapshot.bars) {
      const opened = { gte: new Date(window.fromOpenAt), lt: new Date(window.toCloseAt) };
      const rows = await this.rows(window.timeframe, opened, row.recordedAt);
      const found = rows.map((bar) => this.toBar(bar, instrument.digits));
      const hash = createHash('sha256').update(windowText(found)).digest('hex');
      if (hash !== window.contentHash)
        throw new Error(`Snapshot ${id}: stored ${window.timeframe} bars differ from its hash`);
      bars.push(...found);
    }
    const status = (row.health as { status?: string } | null)?.status;
    return {
      snapshot,
      request: parseContract('AnalysisRequest', {
        schemaVersion: '1.0',
        snapshotId: id,
        asOf: snapshot.asOf,
        dataStatus: status === 'FRESH' ? 'FRESH' : 'NOT_FRESH',
        entryBlocks: row.macro
          ? entryBlocks(parseContract('MacroSnapshot', row.macro.document))
          : [],
        instrument,
        quote: this.toQuote(row.quote, instrument.digits),
        bars,
        strategies: row.evaluations.map((e) => ({
          strategyId: e.strategy.key,
          version: e.strategy.version,
          codeHash: e.strategy.codeHash,
          enabled: e.outcome !== 'DISABLED',
        })),
      }),
      evaluations: row.evaluations.map((e) => toEvaluation(e).evaluation),
    };
  }
  async latestSnapshot(): Promise<{ snapshot: MarketSnapshot; triggerCloseAt: number } | null> {
    const row = await this.prisma.marketSnapshot.findFirst({
      where: { feedId: this.feed.id, symbol: SYMBOL },
      orderBy: { triggerCloseAt: 'desc' },
    });
    return (
      row && {
        snapshot: parseContract('MarketSnapshot', row.document),
        triggerCloseAt: row.triggerCloseAt.getTime(),
      }
    );
  }

  private async rows(
    timeframe: Timeframe,
    openAt: Prisma.DateTimeFilter,
    recordedBy?: Date,
  ): Promise<BarRow[]> {
    const rows = await this.prisma.bar.findMany({
      where: {
        feedId: this.feed.id,
        symbol: SYMBOL,
        timeframe,
        openAt,
        ...(recordedBy ? { recordedAt: { lte: recordedBy } } : {}),
      },
      orderBy: [{ openAt: 'asc' }, { revision: 'asc' }],
    });
    // Revisions sort ascending, so the last row for an open is the current one.
    return rows.filter((row, n) => rows[n + 1]?.openAt.getTime() !== row.openAt.getTime());
  }
  private toBar(row: BarRow, digits: number): Bar {
    return parseContract('Bar', {
      schemaVersion: '1.0',
      symbol: row.symbol,
      brokerSymbol: row.brokerSymbol,
      timeframe: row.timeframe,
      openAt: row.openAt.toISOString(),
      closeAt: row.closeAt.toISOString(),
      availableAt: row.availableAt.toISOString(),
      open: row.open.toFixed(digits),
      high: row.high.toFixed(digits),
      low: row.low.toFixed(digits),
      close: row.close.toFixed(digits),
      tickVolume: row.tickVolume,
      spreadPoints: row.spreadPoints,
      closed: true,
      revision: row.revision,
      source: this.feed.source,
    });
  }
  private toQuote(row: QuoteRow, digits: number): Quote {
    return parseContract('Quote', {
      schemaVersion: '1.0',
      id: row.id,
      symbol: row.symbol,
      brokerSymbol: row.brokerSymbol,
      bid: row.bid.toFixed(digits),
      ask: row.ask.toFixed(digits),
      brokerAt: row.brokerAt.toISOString(),
      receivedAt: row.receivedAt.toISOString(),
      sequence: Number(row.sequence),
      source: this.feed.source,
    });
  }
}
