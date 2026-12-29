import {
  Inject,
  Injectable,
  Logger,
  Module,
  type DynamicModule,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { AppConfig } from '@xau/config';
import { CalendarStore, createPrisma, MarketStore, StrategyStore, type Feed } from '@xau/db';
import {
  SimulatedCalendar,
  simulatedCalendarIds,
  SimulatedMarketSource,
} from '@xau/trading-domain';
import { Analyst, HttpAnalysisApi } from './analyst.js';
import { CalendarIngestor } from './calendar-ingestor.js';
import { MarketIngestor } from './market-ingestor.js';
import { Poller } from './poller.js';

export const APP_CONFIG = Symbol('APP_CONFIG');

/** Polls the feed and the calendar. Nothing here can trade. */
@Injectable()
export class MarketWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(MarketWorker.name);
  private readonly prisma;
  private readonly pollers: Poller[];

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    const { market, analysis, calendar } = config;
    const feed: Feed = { id: market.feedId, source: 'SIMULATED' };
    this.prisma = createPrisma(config.databaseUrl);
    const calendars = new CalendarStore(this.prisma);
    const providers = simulatedCalendarIds(market.simulatorSeed).map(
      (id) => new SimulatedCalendar(id, Date.now, market.simulatorSeed),
    );
    const news = new CalendarIngestor({ providers, store: calendars, now: Date.now });
    const ingestor = new MarketIngestor({
      source: new SimulatedMarketSource({ now: Date.now, seed: market.simulatorSeed }),
      store: new MarketStore(this.prisma, feed),
      analyst: new Analyst(
        new HttpAnalysisApi(analysis.baseUrl, analysis.timeoutMs),
        new StrategyStore(this.prisma),
        analysis.enabledStrategies,
      ),
      calendar: {
        store: calendars,
        required: providers.map((p) => p.id),
        limits: calendar.limits,
      },
      onAnalysisError: (message) => this.logger.warn(`Analysis failed: ${message}`),
      feed,
      brokerAliases: market.brokerAliases,
      limits: market.limits,
      quoteRetentionHours: market.quoteRetentionHours,
      now: Date.now,
    });
    // Separate loops, so a slow calendar cannot age the price feed.
    this.pollers = [
      new Poller('Economic calendar', () => news.tick(), calendar.pollMs, this.logger),
      new Poller('Market ingestion', () => ingestor.tick(), market.quotePollMs, this.logger),
    ];
  }

  onApplicationBootstrap(): void {
    this.logger.log(
      `Ingesting ${this.config.market.feedId} (SIMULATED): mode=${this.config.effectiveMode}`,
    );
    for (const poller of this.pollers) poller.start();
  }
  async onApplicationShutdown(): Promise<void> {
    await Promise.all(this.pollers.map((poller) => poller.stop()));
    await this.prisma.$disconnect();
  }
}

@Module({})
export class WorkerModule {
  static register(config: AppConfig): DynamicModule {
    return {
      module: WorkerModule,
      providers: [{ provide: APP_CONFIG, useValue: config }, MarketWorker],
    };
  }
}
