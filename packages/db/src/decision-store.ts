import {
  parseContract,
  type Candidate,
  type Decision,
  type DecisionRun,
  type MacroSnapshot,
  type MarketSnapshot,
  type StrategyEvaluation,
} from '@xau/contracts';
import { Prisma, type PrismaClient } from './generated/prisma/client.js';
import { evaluationInclude, toEvaluation } from './strategy-store.js';

const SCHEMA_VERSION = '1.0';

export interface Undecided {
  snapshot: MarketSnapshot;
  /** Null only for snapshots taken before the calendar existed. */
  macro: MacroSnapshot | null;
  evaluations: StrategyEvaluation[];
}
export interface Outcome {
  status: 'SUCCEEDED' | 'FAILED' | 'SKIPPED';
  errorCode: string | null;
  decision: Decision;
  /** What the model reported, if it was asked and its answer was readable. */
  run: DecisionRun | null;
  at: number;
}

const decisionInclude = {
  candidate: true,
  run: {
    include: {
      toolCalls: { orderBy: { ordinal: 'asc' } },
      snapshot: { select: { asOf: true, triggerCloseAt: true } },
    },
  },
} satisfies Prisma.TradeDecisionInclude;
type DecisionRow = Prisma.TradeDecisionGetPayload<{ include: typeof decisionInclude }>;

export interface StoredDecision {
  id: string;
  asOf: Date;
  triggerCloseAt: Date;
  decision: Decision;
  candidate: Candidate | null;
  run: DecisionRow['run'];
  /** The risk engine's verdict for the account asked about, once it has one. */
  check: { verdict: 'APPROVED' | 'REJECTED'; reasons: string[] } | null;
}

/** The journal of what was decided for each snapshot, and how. */
export class DecisionStore {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly feedId: string,
  ) {}

  /** Snapshots nobody has decided on yet, oldest first. */
  async undecided(since: number): Promise<Undecided[]> {
    const rows = await this.prisma.marketSnapshot.findMany({
      where: { feedId: this.feedId, analysisRun: null, asOf: { gte: new Date(since) } },
      orderBy: { asOf: 'asc' },
      include: {
        macro: true,
        evaluations: { include: evaluationInclude, orderBy: { strategyId: 'asc' } },
      },
    });
    return rows.map((row) => ({
      snapshot: parseContract('MarketSnapshot', row.document),
      macro: row.macro && parseContract('MacroSnapshot', row.macro.document),
      evaluations: row.evaluations.map((e) => toEvaluation(e).evaluation),
    }));
  }

  /** Claims a snapshot. Null if it was already claimed, in which case the model must not be asked. */
  async begin(snapshotId: string, at: number): Promise<string | null> {
    try {
      const { id } = await this.prisma.analysisRun.create({
        data: { snapshotId, schemaVersion: SCHEMA_VERSION, startedAt: new Date(at) },
      });
      return id;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
        return null;
      throw error;
    }
  }

  async finish(runId: string, outcome: Outcome): Promise<void> {
    const { status, errorCode, run, at } = outcome;
    const decision = parseContract('Decision', outcome.decision);
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.analysisRun.updateMany({
        where: { id: runId, snapshotId: decision.snapshotId, status: 'RUNNING' },
        data: {
          status,
          errorCode,
          finishedAt: new Date(at),
          ...(run && {
            provider: run.provider,
            modelId: run.model,
            promptVersion: run.promptVersion,
            promptHash: run.promptHash,
            inputTokens: run.inputTokens,
            outputTokens: run.outputTokens,
            latencyMs: run.latencyMs,
          }),
        },
      });
      if (count !== 1) throw new Error(`Run ${runId} is not open for this snapshot`);
      await tx.llmToolCall.createMany({
        data: (run?.toolCalls ?? []).map(({ tool, ...call }) => ({
          runId,
          toolName: tool,
          ...call,
        })),
      });
      const candidate =
        decision.candidateId === null
          ? null
          : await tx.strategyCandidate.findFirstOrThrow({
              where: { snapshotId: decision.snapshotId, fingerprint: decision.candidateId },
              select: { id: true },
            });
      await tx.tradeDecision.create({
        data: {
          runId,
          snapshotId: decision.snapshotId,
          action: decision.action,
          candidateId: candidate?.id ?? null,
          reasonCode: decision.reasonCode,
          summary: decision.summary,
          evidenceIds: decision.evidenceIds,
          decidedAt: new Date(at),
        },
      });
    });
  }

  /** Runs left open by a crash. Their outcome is unknown, so they are closed and never repeated. */
  async abandoned(startedBefore: number): Promise<{ runId: string; snapshotId: string }[]> {
    const rows = await this.prisma.analysisRun.findMany({
      where: {
        status: 'RUNNING',
        startedAt: { lt: new Date(startedBefore) },
        snapshot: { feedId: this.feedId },
      },
      select: { id: true, snapshotId: true },
    });
    return rows.map((row) => ({ runId: row.id, snapshotId: row.snapshotId }));
  }

  /** Newest first. IDs are time-ordered, so the last ID of a page is the cursor for the next. */
  async list(options: {
    accountId?: string;
    limit: number;
    before?: string | undefined;
    action?: Decision['action'] | undefined;
  }): Promise<StoredDecision[]> {
    const rows = await this.prisma.tradeDecision.findMany({
      where: {
        run: { snapshot: { feedId: this.feedId } },
        ...(options.before ? { id: { lt: options.before } } : {}),
        ...(options.action ? { action: options.action } : {}),
      },
      include: {
        ...decisionInclude,
        checks: {
          where: options.accountId ? { accountId: options.accountId } : { id: { in: [] } },
          select: { verdict: true, reasons: true },
        },
      },
      orderBy: { id: 'desc' },
      take: options.limit,
    });
    return rows.map((row) => ({
      id: row.id,
      asOf: row.run.snapshot.asOf,
      triggerCloseAt: row.run.snapshot.triggerCloseAt,
      decision: parseContract('Decision', {
        schemaVersion: row.run.schemaVersion,
        action: row.action,
        snapshotId: row.snapshotId,
        candidateId: row.candidate?.fingerprint ?? null,
        evidenceIds: row.evidenceIds,
        reasonCode: row.reasonCode,
        summary: row.summary,
      }),
      candidate: row.candidate && parseContract('Candidate', row.candidate.document),
      run: row.run,
      check: row.checks[0] ?? null,
    }));
  }
}
