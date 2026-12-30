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
import {
  BacktestStore,
  CalendarStore,
  createPrisma,
  DecisionStore,
  MarketStore,
  StrategyStore,
  type Feed,
} from '@xau/db';
import {
  SimulatedCalendar,
  simulatedCalendarIds,
  SimulatedMarketSource,
} from '@xau/trading-domain';
import { Analyst, HttpAnalysisApi } from './analyst.js';
import { BacktestRunner } from './backtest-runner.js';
import { CalendarIngestor } from './calendar-ingestor.js';
import { codeVersion } from './code-version.js';
import { Decider } from './decider.js';
import { MarketIngestor } from './market-ingestor.js';
import { Poller } from './poller.js';
import { Trader } from './trader.js';

export const APP_CONFIG = Symbol('APP_CONFIG');

/** Finding out quickly matters: proposals are valid for 90 seconds. */
const DECISION_POLL_MS = 1000;
const TRADING_POLL_MS = 1000;
const BACKTEST_POLL_MS = 2000;

/** Polls the feed and the calendar, records decisions and trades on paper. No broker can be reached. */
@Injectable()
export class MarketWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(MarketWorker.name);
  private readonly prisma;
  private readonly pollers: Poller[];
  private readonly trader: Trader;
  private readonly backtests: BacktestRunner;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    const { market, analysis, calendar, llm } = config;
    const feed: Feed = { id: market.feedId, source: 'SIMULATED' };
    this.prisma = createPrisma(config.databaseUrl);
    const calendars = new CalendarStore(this.prisma);
    const providers = simulatedCalendarIds(market.simulatorSeed).map(
      (id) => new SimulatedCalendar(id, Date.now, market.simulatorSeed),
    );
    const news = new CalendarIngestor({ providers, store: calendars, now: Date.now });
    const api = new HttpAnalysisApi(analysis.baseUrl, analysis.timeoutMs);
    const decider = new Decider({
      api,
      store: new DecisionStore(this.prisma, feed.id),
      limits: llm.limits,
      now: Date.now,
      onError: (message) => this.logger.warn(`Decision failed: ${message}`),
    });
    const ingestor = new MarketIngestor({
      source: new SimulatedMarketSource({ now: Date.now, seed: market.simulatorSeed }),
      store: new MarketStore(this.prisma, feed),
      analyst: new Analyst(api, new StrategyStore(this.prisma), analysis.enabledStrategies),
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
    this.trader = new Trader({
      prisma: this.prisma,
      feedId: feed.id,
      market: new MarketStore(this.prisma, feed),
      calendar: calendars,
      requiredCalendars: providers.map((p) => p.id),
      marketLimits: market.limits,
      calendarLimits: calendar.limits,
      terms: config.paper.terms,
      riskTimeZone: config.riskDayTimezone,
      now: Date.now,
    });
    this.backtests = new BacktestRunner({
      store: new BacktestStore(this.prisma),
      codeVersion: codeVersion(),
      now: Date.now,
    });
    // Separate loops, so a slow calendar or model cannot age the price feed.
    this.pollers = [
      new Poller('Economic calendar', () => news.tick(), calendar.pollMs, this.logger),
      new Poller('Market ingestion', () => ingestor.tick(), market.quotePollMs, this.logger),
      new Poller('Decisions', () => decider.tick(), DECISION_POLL_MS, this.logger),
      new Poller('Paper trading', () => this.trader.tick(), TRADING_POLL_MS, this.logger),
      new Poller('Backtests', () => this.backtests.tick(), BACKTEST_POLL_MS, this.logger),
    ];
  }

  onApplicationBootstrap(): void {
    this.logger.log(
      `Ingesting ${this.config.market.feedId} (SIMULATED): mode=${this.config.effectiveMode}`,
    );
    for (const poller of this.pollers) poller.start();
  }
  async onApplicationShutdown(): Promise<void> {
    this.backtests.stop();
    await Promise.all(this.pollers.map((poller) => poller.stop()));
    await this.trader.release();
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
