import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import type { AppConfig } from '@xau/config';
import { PrismaClient } from '../generated/prisma/client.js';
import { APP_CONFIG } from './tokens.js';

const options = (url: string) => ({
  adapter: new PrismaPg({ connectionString: url, connectionTimeoutMillis: 3000 }),
});

export const createPrisma = (url: string): PrismaClient => new PrismaClient(options(url));

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    super(options(config.databaseUrl));
  }
  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
