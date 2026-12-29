// Replays the newest stored analyses and fails if any result differs. It writes nothing.
import { loadConfig } from '@xau/config';
import { createPrisma, MarketStore } from '@xau/db';
import { existsSync } from 'node:fs';
import { HttpAnalysisApi } from './analyst.js';
import { OTHER_CODE, replay } from './replay.js';

const envFile = new URL('../../../.env', import.meta.url);
if (existsSync(envFile)) process.loadEnvFile(envFile);

const limit = Number(process.argv[2] ?? 100);
if (!Number.isInteger(limit) || limit < 1) throw new Error('Usage: replay-cli.js [snapshots]');
const config = loadConfig(process.env);
const prisma = createPrisma(config.databaseUrl);
try {
  const store = new MarketStore(prisma, { id: config.market.feedId, source: 'SIMULATED' });
  const api = new HttpAnalysisApi(config.analysis.baseUrl, 10_000);
  const ids = await store.analysedSnapshotIds(limit);
  let different = 0;
  let skipped = 0;
  for (const id of ids) {
    const changed = await replay(store, api, id);
    if (changed.length === 0) continue;
    if (changed[0] === OTHER_CODE) {
      skipped += 1;
      continue;
    }
    different += 1;
    console.error(`${id}: ${changed.join(', ')} differ`);
  }
  const compared = ids.length - skipped;
  console.log(
    `Compared ${compared} snapshots; ${different} differ. Skipped ${skipped} ${OTHER_CODE}.`,
  );
  if (different > 0) process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
