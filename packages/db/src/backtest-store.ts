import { parseContract, type BacktestConfig } from '@xau/contracts';
import type { Prisma, PrismaClient } from './generated/prisma/client.js';

const json = (value: unknown) => value as Prisma.InputJsonObject;

/** A run that has not been heard from for this long has lost its process. */
export const BACKTEST_SILENCE_MS = 60_000;

export interface FinishedBacktest {
  dataset: { uri: string; checksum: string; source: string; from: string; to: string };
  report: object;
  reportHash: string;
  trades: {
    segment: string;
    chooser: string;
    ordinal: number;
    side: 'BUY' | 'SELL';
    quantity: string;
    entryAt: string;
    entryPrice: string;
    exitAt: string;
    exitPrice: string;
    initialRisk: string;
    netPnl: string;
    exitReason: string;
  }[];
}

/** The worker's side of backtests. It touches no account, order or position. */
export class BacktestStore {
  constructor(private readonly prisma: PrismaClient) {}

  /** Takes the oldest waiting run, or returns null. Two workers can never take the same one. */
  async claim(now: number, codeVersion: string | null): Promise<string | null> {
    const next = await this.prisma.backtestRun.findFirst({
      where: { state: 'QUEUED' },
      orderBy: { id: 'asc' },
      select: { id: true },
    });
    if (!next) return null;
    const { count } = await this.prisma.backtestRun.updateMany({
      where: { id: next.id, state: 'QUEUED' },
      data: { state: 'RUNNING', heartbeatAt: new Date(now), codeVersion },
    });
    return count === 1 ? next.id : null;
  }
  async config(id: string): Promise<BacktestConfig> {
    const row = await this.prisma.backtestRun.findUniqueOrThrow({
      where: { id, state: 'RUNNING' },
    });
    return parseContract('BacktestConfig', row.config);
  }
  /** False once the run is no longer ours to work on. */
  async progress(id: string, percent: number, now: number): Promise<boolean> {
    const { count } = await this.prisma.backtestRun.updateMany({
      where: { id, state: 'RUNNING' },
      data: { progressPct: percent, heartbeatAt: new Date(now) },
    });
    return count === 1;
  }

  /** Stores everything or nothing. */
  async succeed(id: string, result: FinishedBacktest, now: number): Promise<void> {
    const { uri, checksum, source, from, to } = result.dataset;
    await this.prisma.$transaction(async (tx) => {
      await tx.dataset.createMany({
        data: {
          uri,
          checksum,
          source,
          fromAt: new Date(from),
          toAt: new Date(to),
          manifest: json(result.dataset),
        },
        skipDuplicates: true,
      });
      const dataset = await tx.dataset.findUniqueOrThrow({
        where: { uri_checksum: { uri, checksum } },
      });
      await tx.backtestTrade.createMany({
        data: result.trades.map((t) => ({
          runId: id,
          segment: t.segment,
          chooser: t.chooser,
          ordinal: t.ordinal,
          side: t.side,
          quantity: t.quantity,
          entryAt: new Date(t.entryAt),
          entryPrice: t.entryPrice,
          exitAt: new Date(t.exitAt),
          exitPrice: t.exitPrice,
          initialRisk: t.initialRisk,
          netPnl: t.netPnl,
          exitReason: t.exitReason,
          document: json(t),
        })),
      });
      const { count } = await tx.backtestRun.updateMany({
        where: { id, state: 'RUNNING' },
        data: {
          state: 'SUCCEEDED',
          progressPct: 100,
          datasetId: dataset.id,
          report: json(result.report),
          reportHash: result.reportHash,
          finishedAt: new Date(now),
        },
      });
      if (count !== 1) throw new Error('This backtest is no longer running');
    });
  }
  /** Does nothing if the run has finished, so a late failure cannot replace a result. */
  async fail(id: string, error: string, now: number): Promise<void> {
    await this.prisma.backtestRun.updateMany({
      where: { id, state: 'RUNNING' },
      data: { state: 'FAILED', error: error.slice(0, 500), finishedAt: new Date(now) },
    });
  }
  /** Ends runs whose process disappeared. They are not restarted by themselves. */
  async failSilent(now: number): Promise<void> {
    await this.prisma.backtestRun.updateMany({
      where: { state: 'RUNNING', heartbeatAt: { lt: new Date(now - BACKTEST_SILENCE_MS) } },
      data: { state: 'FAILED', error: 'INTERRUPTED', finishedAt: new Date(now) },
    });
  }
}
