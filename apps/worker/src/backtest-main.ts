// Works on one claimed backtest, in a process of its own so that live prices are never delayed.
import { loadConfig } from '@xau/config';
import { BacktestStore, createPrisma } from '@xau/db';
import { HttpAnalysisApi } from './analyst.js';
import { work } from './backtest-runner.js';

const id = process.argv[2];
if (!id) throw new Error('Usage: backtest-main.js <run>');
const config = loadConfig(process.env);
const prisma = createPrisma(config.databaseUrl);
try {
  await work(new BacktestStore(prisma), new HttpAnalysisApi(config.analysis.baseUrl, 10_000), id);
} finally {
  await prisma.$disconnect();
}
