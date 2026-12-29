import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import type { AppConfig } from '@xau/config';
import { PrismaClient, prismaOptions } from '@xau/db';
import { APP_CONFIG } from './tokens.js';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    super(prismaOptions(config.databaseUrl));
  }
  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
