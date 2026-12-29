import {
  Inject,
  Injectable,
  Logger,
  Module,
  type DynamicModule,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import type { AppConfig } from '@xau/config';
import { Redis } from 'ioredis';

export const APP_CONFIG = Symbol('APP_CONFIG');

/** Phase 0 worker: validates configuration and holds a Redis connection. It runs no jobs. */
@Injectable()
export class WorkerService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(WorkerService.name);
  private readonly redis: Redis;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    this.redis = new Redis(config.redisUrl, { lazyConnect: true, connectTimeout: 2000 });
    this.redis.on('error', (e: Error) => this.logger.warn(`Redis unavailable: ${e.message}`));
  }
  async onApplicationBootstrap(): Promise<void> {
    await this.redis.connect();
    this.logger.log(`Worker idle: mode=${this.config.effectiveMode} entries=PAUSED jobs=none`);
  }
  onModuleDestroy(): void {
    this.redis.disconnect();
  }
}

@Module({})
export class WorkerModule {
  static register(config: AppConfig): DynamicModule {
    return {
      module: WorkerModule,
      providers: [{ provide: APP_CONFIG, useValue: config }, WorkerService],
    };
  }
}
