import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client.js';

export const prismaOptions = (url: string) => ({
  adapter: new PrismaPg({ connectionString: url, connectionTimeoutMillis: 3000 }),
});
export const createPrisma = (url: string): PrismaClient => new PrismaClient(prismaOptions(url));
