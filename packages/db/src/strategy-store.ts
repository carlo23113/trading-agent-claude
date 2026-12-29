import {
  parseContract,
  type AnalysisRequest,
  type StrategyDefinition,
  type StrategyEvaluation,
} from '@xau/contracts';
import type { Prisma, PrismaClient } from './generated/prisma/client.js';

export type RequestedStrategy = AnalysisRequest['strategies'][number];

/** Everything needed to rebuild the evaluation contract. */
export const evaluationInclude = {
  strategy: true,
  candidates: { orderBy: { fingerprint: 'asc' } },
  snapshot: { select: { asOf: true, triggerCloseAt: true } },
} satisfies Prisma.StrategyEvaluationInclude;
type EvaluationRow = Prisma.StrategyEvaluationGetPayload<{ include: typeof evaluationInclude }>;

export interface StoredEvaluation {
  id: string;
  snapshotId: string;
  asOf: Date;
  triggerCloseAt: Date;
  evaluation: StrategyEvaluation;
}

/** Registered strategy versions and what they concluded. */
export class StrategyStore {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Registers new versions and applies the configured switches, auditing every change. Returns
   * what to ask the analysis for, with the code hash as first registered: if the code changed
   * without a new version, the analysis sees the mismatch and refuses to propose.
   */
  async sync(
    definitions: readonly StrategyDefinition[],
    enabled: readonly string[],
  ): Promise<RequestedStrategy[]> {
    const offered = new Set(definitions.map((d) => `${d.strategyId}@${d.version}`));
    const unknown = enabled.filter((id) => !offered.has(id));
    if (unknown.length > 0)
      throw new Error(`ENABLED_STRATEGIES names unknown versions: ${unknown.join(', ')}`);

    return this.prisma.$transaction(async (tx) => {
      await tx.strategy.createMany({
        data: definitions.map((d) => ({
          key: d.strategyId,
          version: d.version,
          description: d.description,
          params: d.parameters,
          codeHash: d.codeHash,
        })),
        skipDuplicates: true,
      });
      const rows = await tx.strategy.findMany({ orderBy: [{ key: 'asc' }, { version: 'asc' }] });
      for (const row of rows) {
        const wanted = enabled.includes(`${row.key}@${row.version}`);
        const { count } = await tx.strategy.updateMany({
          where: { id: row.id, enabled: !wanted },
          data: { enabled: wanted },
        });
        if (count === 0) continue;
        await tx.auditEvent.create({
          data: {
            actorType: 'SYSTEM',
            eventType: wanted ? 'strategy.enabled' : 'strategy.disabled',
            entityId: `${row.key}@${row.version}`,
          },
        });
      }
      return rows
        .filter((row) => offered.has(`${row.key}@${row.version}`))
        .map((row) => ({
          strategyId: row.key,
          version: row.version,
          codeHash: row.codeHash,
          enabled: enabled.includes(`${row.key}@${row.version}`),
        }));
    });
  }

  async list() {
    return this.prisma.strategy.findMany({ orderBy: [{ key: 'asc' }, { version: 'asc' }] });
  }

  /** Newest first. IDs are time-ordered, so the last ID of a page is the cursor for the next. */
  async evaluations(options: {
    feedId: string;
    limit: number;
    before?: string | undefined;
    outcome?: StrategyEvaluation['outcome'] | undefined;
  }): Promise<StoredEvaluation[]> {
    const rows = await this.prisma.strategyEvaluation.findMany({
      where: {
        snapshot: { feedId: options.feedId },
        ...(options.before ? { id: { lt: options.before } } : {}),
        ...(options.outcome ? { outcome: options.outcome } : {}),
      },
      include: evaluationInclude,
      orderBy: { id: 'desc' },
      take: options.limit,
    });
    return rows.map(toEvaluation);
  }
  async evaluation(feedId: string, id: string): Promise<StoredEvaluation | null> {
    const row = await this.prisma.strategyEvaluation.findFirst({
      where: { id, snapshot: { feedId } },
      include: evaluationInclude,
    });
    return row && toEvaluation(row);
  }
}

/** Writes evaluations in the transaction that saves their snapshot. */
export async function saveEvaluations(
  tx: Prisma.TransactionClient,
  snapshotId: string,
  evaluations: readonly StrategyEvaluation[],
): Promise<void> {
  for (const e of evaluations) {
    const strategy = await tx.strategy.findUniqueOrThrow({
      where: { key_version: { key: e.strategyId, version: e.strategyVersion } },
      select: { id: true },
    });
    const { id: evaluationId } = await tx.strategyEvaluation.create({
      data: {
        snapshotId,
        strategyId: strategy.id,
        outcome: e.outcome,
        reasons: e.reasons,
        evidence: e.evidence as unknown as Prisma.InputJsonArray,
      },
    });
    await tx.strategyCandidate.createMany({
      data: e.candidates.map((c) => ({
        evaluationId,
        snapshotId,
        strategyId: strategy.id,
        fingerprint: c.candidateId,
        side: c.side,
        entryMin: c.entryMin,
        entryMax: c.entryMax,
        stopLoss: c.stopLoss,
        takeProfit: c.takeProfit,
        expiresAt: new Date(c.expiresAt),
        document: c as unknown as Prisma.InputJsonObject,
      })),
    });
  }
}

export function toEvaluation(row: EvaluationRow): StoredEvaluation {
  return {
    id: row.id,
    snapshotId: row.snapshotId,
    asOf: row.snapshot.asOf,
    triggerCloseAt: row.snapshot.triggerCloseAt,
    evaluation: parseContract('StrategyEvaluation', {
      strategyId: row.strategy.key,
      strategyVersion: row.strategy.version,
      outcome: row.outcome,
      reasons: row.reasons,
      candidates: row.candidates.map((c) => c.document),
      evidence: row.evidence,
    }),
  };
}
