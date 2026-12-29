import type { ApprovedIntent, Bar, Instrument, Quote } from '@xau/contracts';
import {
  authorizeIntent,
  PaperBroker,
  type ExecutionResult,
  type PaperFault,
  type PaperState,
  type PaperTerms,
} from '@xau/trading-domain';
import { createHash } from 'node:crypto';
import type { Prisma, PrismaClient } from './generated/prisma/client.js';
import { lockControl } from './controls.js';

export interface PaperView {
  state: PaperState;
  account: ReturnType<PaperBroker['account']>;
}

/**
 * Runs the paper broker for one account and saves what it remembers. The only executor in this
 * release. It keeps its own records, so our books are checked against something separate.
 */
export class PaperAdapter {
  /** Consumed one per new order. Tests and drills only. */
  faults: PaperFault[] = [];

  constructor(
    private readonly prisma: PrismaClient,
    private readonly accountId: string,
    readonly terms: PaperTerms,
  ) {}

  /** Applies prices since the last call, which may close positions, and returns the account. */
  async advance(instrument: Instrument, quote: Quote, missed: readonly Bar[]): Promise<PaperView> {
    return this.prisma.$transaction(async (tx) => {
      const broker = await this.load(tx, instrument);
      const before = JSON.stringify(broker.state);
      const exposed = broker.state.positions.length > 0;
      for (const bar of missed) broker.onBar(bar);
      if (exposed) broker.onQuote(quote);
      if (exposed && JSON.stringify(broker.state) !== before) await this.save(tx, broker.state);
      return { state: broker.state, account: broker.account(quote) };
    });
  }

  /** The last word before anything is traded: authorisation is read again under the lock. */
  async execute(
    intent: ApprovedIntent,
    instrument: Instrument,
    quote: Quote,
    now: number,
  ): Promise<ExecutionResult> {
    return this.prisma.$transaction(async (tx) => {
      const control = await lockControl(tx, this.accountId);
      const row = await tx.brokerAccount.findUniqueOrThrow({ where: { id: this.accountId } });
      const broker = await this.load(tx, instrument);
      const money = broker.account(quote);
      const known =
        intent.snapshotId !== null &&
        (await tx.marketSnapshot.count({ where: { id: intent.snapshotId } })) === 1;
      const at = new Date(now).toISOString();
      const verdict = authorizeIntent(intent, {
        account: {
          schemaVersion: '1.0',
          accountId: row.id,
          mode: row.mode,
          brokerServer: row.brokerServer,
          brokerTradeMode: row.expectedTradeMode,
          currency: row.currency,
          brokerAt: quote.brokerAt,
          receivedAt: at,
          ...money,
          positionsFingerprint: createHash('sha256')
            .update(JSON.stringify(broker.state.positions))
            .digest('hex'),
          source: row.mode === 'DEMO' ? 'DEMO_BROKER' : 'SIMULATED',
        },
        control: {
          accountId: row.id,
          mode: control.mode,
          runState: control.status,
          stopEpoch: control.stopEpoch,
        },
        now: new Date(now),
        isKnownSnapshot: () => known,
      });
      // A demo or live account belongs to another adapter, which does not exist.
      const reasons: string[] = verdict.allowed ? [] : verdict.reasons;
      if (row.mode !== 'PAPER' || !row.enabled) reasons.push('NOT_A_PAPER_ACCOUNT');
      if (reasons.length > 0)
        return {
          intentId: intent.intentId,
          status: 'REJECTED',
          filledQuantity: '0',
          orderId: null,
          reasons,
        };
      const repeated = broker.find(intent.idempotencyKey) !== null;
      const result = broker.execute(intent, quote, now, repeated ? undefined : this.faults.shift());
      await this.save(tx, broker.state);
      return result;
    });
  }

  private async load(tx: Prisma.TransactionClient, instrument: Instrument): Promise<PaperBroker> {
    await tx.$queryRaw`SELECT 1 FROM simulator_accounts WHERE account_id = ${this.accountId}::uuid FOR UPDATE`;
    const { state } = await tx.simulatorAccount.findUniqueOrThrow({
      where: { accountId: this.accountId },
    });
    return new PaperBroker(state as unknown as PaperState, instrument, this.terms);
  }
  private async save(tx: Prisma.TransactionClient, state: PaperState): Promise<void> {
    await tx.simulatorAccount.update({
      where: { accountId: this.accountId },
      data: { state: state as unknown as Prisma.InputJsonObject },
    });
  }
}
