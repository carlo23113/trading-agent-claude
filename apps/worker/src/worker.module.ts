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
import { createPrisma, MarketStore, StrategyStore, type Feed } from '@xau/db';
import { SimulatedMarketSource } from '@xau/trading-domain';
import { Analyst, HttpAnalysisApi } from './analyst.js';
import { MarketIngestor } from './market-ingestor.js';

export const APP_CONFIG = Symbol('APP_CONFIG');

/** Polls the feed. Failures are recorded and retried on the next tick; nothing here can trade. */
@Injectable()
export class MarketWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(MarketWorker.name);
  private readonly prisma;
  private readonly ingestor: MarketIngestor;
  private stopping = false;
  private wake: () => void = () => undefined;
  private loop: Promise<void> = Promise.resolve();

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    const { market, analysis } = config;
    const feed: Feed = { id: market.feedId, source: 'SIMULATED' };
    this.prisma = createPrisma(config.databaseUrl);
    this.ingestor = new MarketIngestor({
      source: new SimulatedMarketSource({ now: Date.now, seed: market.simulatorSeed }),
      store: new MarketStore(this.prisma, feed),
      analyst: new Analyst(
        new HttpAnalysisApi(analysis.baseUrl, analysis.timeoutMs),
        new StrategyStore(this.prisma),
        analysis.enabledStrategies,
      ),
      onAnalysisError: (message) => this.logger.warn(`Analysis failed: ${message}`),
      feed,
      brokerAliases: market.brokerAliases,
      limits: market.limits,
      quoteRetentionHours: market.quoteRetentionHours,
      now: Date.now,
    });
  }

  onApplicationBootstrap(): void {
    this.logger.log(
      `Ingesting ${this.config.market.feedId} (SIMULATED): mode=${this.config.effectiveMode}`,
    );
    this.loop = this.run();
  }
  async onApplicationShutdown(): Promise<void> {
    this.stopping = true;
    this.wake();
    await this.loop;
    await this.prisma.$disconnect();
  }

  private async run(): Promise<void> {
    let lastError = '';
    while (!this.stopping) {
      try {
        await this.ingestor.tick();
        if (lastError) this.logger.log('Market ingestion recovered');
        lastError = '';
      } catch (error) {
        // Log a failure once, not once per second.
        const message = error instanceof Error ? error.message : String(error);
        if (message !== lastError) this.logger.error(`Market ingestion failed: ${message}`);
        lastError = message;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.config.market.quotePollMs);
        this.wake = () => (clearTimeout(timer), resolve());
        if (this.stopping) this.wake();
      });
    }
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
