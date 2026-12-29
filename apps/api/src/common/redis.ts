import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import type { AppConfig } from '@xau/config';
import { Redis } from 'ioredis';
import { APP_CONFIG } from './tokens.js';

/** Coordination only. PostgreSQL is authoritative for all state. */
@Injectable()
export class RedisService implements OnModuleDestroy {
  private readonly client: Redis;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.client = new Redis(config.redisUrl, {
      lazyConnect: true,
      connectTimeout: 2000,
      commandTimeout: 2000,
      maxRetriesPerRequest: 1,
    });
    const logger = new Logger(RedisService.name);
    this.client.on('error', (error: Error) => logger.warn(`Redis unavailable: ${error.message}`));
  }
  async ping(): Promise<void> {
    await this.client.ping();
  }
  onModuleDestroy(): void {
    this.client.disconnect();
  }
}
