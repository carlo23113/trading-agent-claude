// Replays a period from the command line and writes the report. It uses no database.
import { loadConfig } from '@xau/config';
import { backtestConfig, runBacktest, tradesCsv } from '@xau/replay';
import { EXAMPLE_RISK_POLICY } from '@xau/trading-domain';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { HttpAnalysisApi } from './analyst.js';
import { codeVersion } from './code-version.js';

const envFile = new URL('../../../.env', import.meta.url);
if (existsSync(envFile)) process.loadEnvFile(envFile);

const { values } = parseArgs({
  options: { from: { type: 'string' }, to: { type: 'string' }, out: { type: 'string' } },
});
const isDay = (v?: string): v is string => /^\d{4}-\d{2}-\d{2}$/.test(v ?? '');
if (!isDay(values.from) || !isDay(values.to))
  throw new Error('Usage: pnpm backtest --from 2026-06-01 --to 2026-12-01 [--out folder]');

const config = loadConfig(process.env);
const input = backtestConfig(config, EXAMPLE_RISK_POLICY, { from: values.from, to: values.to });
let shown = -1;
const { report, reportHash, trades } = await runBacktest(
  input,
  new HttpAnalysisApi(config.analysis.baseUrl, 10_000),
  (done, total) => {
    const percent = Math.floor((10 * done) / total) * 10;
    if (percent > shown) console.error(`${(shown = percent)}%`);
  },
);
for (const segment of report.segments) {
  console.log(`\n${segment.key} ${segment.from.slice(0, 10)} to ${segment.to.slice(0, 10)}`);
  console.table(
    segment.results.map(({ chooser, stress, metrics: m, halts }) => ({
      chooser,
      costs: stress,
      trades: m.trades,
      net: m.netPnl,
      averageR: m.averageR,
      range: m.averageRRange?.join(' to ') ?? null,
      maxDrawdownPct: m.maxDrawdownPct,
      halts: halts.length,
    })),
  );
}
for (const warning of report.warnings) console.log(`- ${warning}`);
console.log(`Report ${reportHash}\nData   ${report.dataset.checksum}\nCode   ${codeVersion()}`);
if (values.out) {
  mkdirSync(values.out, { recursive: true });
  writeFileSync(join(values.out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(values.out, 'trades.csv'), tradesCsv(trades));
}
