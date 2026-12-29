import {
  parseContract,
  type ApprovedIntent,
  type Bar,
  type Instrument,
  type Quote,
  type RiskPolicy,
} from '@xau/contracts';
import {
  currentConditions,
  lockControl,
  PaperAdapter,
  stopEntries,
  type CalendarStore,
  type Conditions,
  type MarketStore,
  type PaperView,
  type Prisma,
  type PrismaClient,
} from '@xau/db';
import {
  ACTIVE_INTENTS,
  barOpen,
  canMove,
  DURATION,
  entryBlocks,
  HOUR,
  isBarExpected,
  isMarketOpen,
  lossLimits,
  lossToStop,
  markEquity,
  MINUTE,
  preflight,
  tradingDay,
  type ExecutionResult,
  type HealthLimits,
  type IntentState,
  type Ledger,
  type MacroLimits,
  type PaperTerms,
} from '@xau/trading-domain';
import { randomUUID } from 'node:crypto';

type Tx = Prisma.TransactionClient;
type IntentRow = Prisma.OrderIntentGetPayload<object>;
const json = (value: unknown) => value as Prisma.InputJsonObject;

/** A runner that stops renewing loses the account after this long. */
const LEASE_MS = 15_000;
/** How long an operator-side order (close, repair) may be acted on. */
const URGENT_TTL_MS = 10_000;
/** After an order expired the broker refuses it, so only then does silence mean "never arrived". */
const ARRIVAL_GRACE_MS = 5000;
/** Without quotes for longer than this, stops are checked against bars. */
const QUOTE_GAP_MS = MINUTE;

export interface TraderOptions {
  prisma: PrismaClient;
  feedId: string;
  market: MarketStore;
  calendar: Pick<CalendarStore, 'sources' | 'versions'>;
  requiredCalendars: readonly string[];
  marketLimits: HealthLimits;
  calendarLimits: MacroLimits;
  terms: PaperTerms;
  riskTimeZone: string;
  now: () => number;
  /** Lets tests script a broker's misbehaviour. */
  adapter?: (accountId: string) => PaperAdapter;
}

/**
 * Trades paper accounts. Each tick first looks after what is already open, and only then
 * considers something new. No model is involved: this reads recorded selections, checks them
 * against the risk policy, sizes them, and sends them to the paper broker.
 */
export class Trader {
  readonly runnerId = randomUUID();
  private readonly adapters = new Map<string, PaperAdapter>();

  constructor(private readonly options: TraderOptions) {}

  async tick(): Promise<void> {
    const accounts = await this.options.prisma.brokerAccount.findMany({
      where: {
        mode: 'PAPER',
        expectedTradeMode: 'SIMULATED',
        enabled: true,
        simulator: { isNot: null },
        policies: { some: {} },
      },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    for (const { id } of accounts) if (await this.lease(id)) await this.run(id);
  }

  /** Hands the accounts over at once instead of after the lease runs out. */
  async release(): Promise<void> {
    await this.options.prisma.controlState.updateMany({
      where: { runnerId: this.runnerId },
      data: { runnerId: null, runnerLeaseUntil: null },
    });
  }

  private async lease(accountId: string): Promise<boolean> {
    const now = this.options.now();
    return this.options.prisma.$transaction(async (tx) => {
      const { runnerId, runnerLeaseUntil, updatedAt } = await lockControl(tx, accountId);
      const mine = runnerId === this.runnerId;
      if (!mine && runnerId && runnerLeaseUntil && runnerLeaseUntil.getTime() > now) return false;
      // A new process does not know what the last one was doing, so an operator must restart it.
      if (!mine)
        await stopEntries(tx, { accountId, status: 'PAUSED', reason: 'WORKER_RESTARTED', at: now });
      await tx.controlState.update({
        where: { accountId },
        data: {
          runnerId: this.runnerId,
          runnerLeaseUntil: new Date(now + LEASE_MS),
          // Renewing is not a change an operator should see, but taking over is.
          ...(mine ? { updatedAt } : {}),
        },
      });
      return true;
    });
  }

  private async run(accountId: string): Promise<void> {
    const { prisma, market, now } = this.options;
    const stored = await market.latestInstrument();
    const quote = stored && (await market.latestQuote(stored.spec.digits));
    if (!quote) return;
    await this.orphans(accountId);
    const view = await this.advance(accountId, stored.spec, quote);
    await this.reconcile(accountId, stored.spec, quote, view);

    // Changing a position needs a price that is true now.
    const live =
      isMarketOpen(now()) &&
      now() - Date.parse(quote.brokerAt) <= this.options.marketLimits.maxQuoteAgeMs;
    await this.protect(accountId, live);
    if (live) await this.flatten(accountId);

    let conditions: Conditions | null = null;
    const look = async () => (conditions ??= await this.conditions());
    await this.consider(accountId, look);
    const approved = await prisma.orderIntent.findMany({
      where: { accountId, state: 'APPROVED' },
      orderBy: { createdAt: 'asc' },
    });
    for (const intent of approved) await this.dispatch(intent, look);
  }

  private conditions(): Promise<Conditions | null> {
    const { market, calendar, requiredCalendars, marketLimits, calendarLimits, now } = this.options;
    const required = requiredCalendars;
    return currentConditions({
      market,
      calendar,
      required,
      marketLimits,
      calendarLimits,
      now: now(),
    });
  }
  private adapter(accountId: string): PaperAdapter {
    const { prisma, terms, adapter } = this.options;
    const known =
      this.adapters.get(accountId) ??
      adapter?.(accountId) ??
      new PaperAdapter(prisma, accountId, terms);
    this.adapters.set(accountId, known);
    return known;
  }

  /** Orders sent by a process that never recorded the answer. The outcome is unknown. */
  private async orphans(accountId: string): Promise<void> {
    await this.options.prisma.$transaction(async (tx) => {
      await lockControl(tx, accountId);
      for (const row of await tx.orderIntent.findMany({
        where: { accountId, state: 'DISPATCHING' },
      }))
        await this.unknown(tx, row, ['INTERRUPTED']);
    });
  }
  private async unknown(tx: Tx, row: IntentRow, reasons: string[]): Promise<void> {
    await this.move(tx, row, 'UNKNOWN', { reasons });
    const { accountId } = row;
    const at = this.options.now();
    await stopEntries(tx, { accountId, status: 'PAUSED', reason: 'UNKNOWN_OUTCOME', at });
  }

  private async advance(accountId: string, spec: Instrument, quote: Quote): Promise<PaperView> {
    const { prisma, market } = this.options;
    const row = await prisma.simulatorAccount.findUniqueOrThrow({ where: { accountId } });
    const { pricedAt, positions } = row.state as unknown as PaperView['state'];
    const [from, to] = [pricedAt ? Date.parse(pricedAt) : 0, Date.parse(quote.brokerAt)];
    let missed: Bar[] = [];
    if (positions.length > 0 && to - from > QUOTE_GAP_MS) {
      // Only whole bars after the last known price: an earlier part could show a false stop.
      const first = barOpen(from + DURATION.M5 - 1, 'M5');
      missed = (await market.loadBars('M5', first, to, spec.digits)).filter(
        (b) => Date.parse(b.closeAt) <= to,
      );
      const have = new Set(missed.map((b) => Date.parse(b.openAt)));
      for (let at = first; at + DURATION.M5 <= to; at += DURATION.M5)
        if (isBarExpected(at, 'M5') && !have.has(at))
          throw new Error('Waiting for bars missed while a position was open');
    }
    return this.adapter(accountId).advance(spec, quote, missed);
  }

  /**
   * Brings our books in line with the broker in one transaction. Anything the broker has that we
   * did not order, or the reverse, halts the account. `answers` holds refusals the broker never
   * recorded because they were stopped before reaching it.
   */
  private async reconcile(
    accountId: string,
    spec: Instrument,
    quote: Quote,
    { state, account }: PaperView,
    answers = new Map<string, ExecutionResult>(),
  ): Promise<void> {
    const now = this.options.now();
    await this.options.prisma.$transaction(async (tx) => {
      const control = await lockControl(tx, accountId);
      const halt = (reason: string) =>
        stopEntries(tx, { accountId, status: 'HALTED', reason, at: now });

      const waiting = await tx.orderIntent.findMany({
        where: { accountId, state: { in: ['DISPATCHING', 'ACKNOWLEDGED', 'UNKNOWN'] } },
      });
      for (const row of waiting) {
        const answer = answers.get(row.id) ?? state.journal[row.idempotencyKey]?.result;
        if (answer) await this.settle(tx, row, answer);
        else if (now > row.expiresAt.getTime() + ARRIVAL_GRACE_MS && row.state === 'UNKNOWN')
          await this.move(tx, row, 'REJECTED', { reasons: ['NEVER_ARRIVED'] });
      }

      const policy = await this.policy(tx, accountId);
      const previous = await tx.riskLedger.findUnique({ where: { accountId } });
      const day = tradingDay(now, this.options.riskTimeZone);
      let ledger = markEquity(
        previous ? toLedger(previous) : newLedger(account.equity, day),
        account.equity,
        day,
      );

      const seen = new Set(
        (await tx.deal.findMany({ where: { accountId }, select: { externalId: true } })).map(
          (d) => d.externalId,
        ),
      );
      let strange = false;
      for (const deal of state.deals.filter((d) => !seen.has(d.dealId))) {
        const key = { accountId_externalId: { accountId, externalId: deal.positionId } };
        let position = await tx.position.findUnique({ where: key });
        if (!position && deal.direction === 'IN') {
          const intent = deal.intentId
            ? await tx.orderIntent.findFirst({
                where: { id: deal.intentId, accountId, operation: 'OPEN' },
                include: { riskCheck: true },
              })
            : null;
          if (intent) {
            const order = parseContract('ApprovedIntent', intent.document);
            position = await tx.position.create({
              data: {
                accountId,
                externalId: deal.positionId,
                openIntentId: intent.id,
                side: order.side!,
                quantity: deal.quantity,
                openedQuantity: deal.quantity,
                averageEntry: deal.price,
                status: 'OPEN_UNPROTECTED',
                initialRisk: intent
                  .riskCheck!.estimatedLoss!.times(deal.quantity)
                  .div(order.quantity!),
                realizedPnl: 0,
                openedAt: new Date(deal.filledAt),
              },
            });
            ledger = { ...ledger, entriesToday: ledger.entriesToday + 1 };
          }
        }
        if (!position) {
          strange = true;
          continue;
        }
        await tx.deal.create({
          data: {
            accountId,
            positionId: position.id,
            externalId: deal.dealId,
            direction: deal.direction,
            quantity: deal.quantity,
            price: deal.price,
            profit: deal.profit,
            commission: deal.commission,
            reason: deal.reason,
            filledAt: new Date(deal.filledAt),
          },
        });
        const left =
          deal.direction === 'OUT' ? position.quantity.minus(deal.quantity) : position.quantity;
        const pnl = position.realizedPnl.plus(deal.profit).minus(deal.commission);
        const closed = left.isZero();
        await tx.position.update({
          where: { id: position.id },
          data: {
            quantity: left,
            realizedPnl: pnl,
            ...(closed && {
              status: 'CLOSED' as const,
              closedAt: new Date(deal.filledAt),
              exitReason: deal.reason,
            }),
          },
        });
        if (closed)
          ledger = {
            ...ledger,
            consecutiveLosses: pnl.isNegative() ? ledger.consecutiveLosses + 1 : 0,
            lastCloseAt: Date.parse(deal.filledAt),
          };
      }

      const open = await tx.position.findMany({ where: { accountId, status: { not: 'CLOSED' } } });
      for (const ours of open) {
        const theirs = state.positions.find((p) => p.positionId === ours.externalId);
        if (!theirs || !ours.quantity.equals(theirs.quantity)) {
          strange = true;
          continue;
        }
        const { stopLoss, takeProfit } = theirs;
        const guarded = stopLoss !== null && takeProfit !== null;
        await tx.position.update({
          where: { id: ours.id },
          data: { stopLoss, takeProfit, status: guarded ? 'OPEN_PROTECTED' : 'OPEN_UNPROTECTED' },
        });
      }
      if (state.positions.some((p) => !open.some((o) => o.externalId === p.positionId)))
        strange = true;
      if (strange) await halt('UNRECOGNISED_EXPOSURE');

      const { startingBalance } = await tx.simulatorAccount.findUniqueOrThrow({
        where: { accountId },
      });
      const sums = await tx.deal.aggregate({
        where: { accountId },
        _sum: { profit: true, commission: true },
      });
      const expected = startingBalance.plus(sums._sum.profit ?? 0).minus(sums._sum.commission ?? 0);
      if (!strange && !expected.equals(account.balance)) await halt('BALANCE_UNEXPLAINED');

      const data = {
        ...ledger,
        lastCloseAt: ledger.lastCloseAt === null ? null : new Date(ledger.lastCloseAt),
        balance: account.balance,
        marginUsed: account.marginUsed,
        marginFree: account.marginFree,
        markedAt: new Date(quote.brokerAt),
      };
      await tx.riskLedger.upsert({
        where: { accountId },
        update: data,
        create: { accountId, ...data },
      });
      const reached = lossLimits(ledger, policy.limits);
      if (reached.includes('DRAWDOWN_LIMIT')) await halt('DRAWDOWN_LIMIT');
      else if (reached[0])
        await stopEntries(tx, { accountId, status: 'PAUSED', reason: reached[0], at: now });

      // A flatten request is done once nothing is open and nothing can still open.
      if (control.flattenRequestedAt && open.length === 0 && state.positions.length === 0) {
        const active = await tx.orderIntent.count({
          where: { accountId, state: { in: ACTIVE_INTENTS } },
        });
        if (active === 0)
          await tx.controlState.update({
            where: { accountId },
            data: { flattenRequestedAt: null },
          });
      }
    });
  }

  /** A position without both levels is repaired once, and closed if that fails. */
  private async protect(accountId: string, live: boolean): Promise<void> {
    const { prisma, now } = this.options;
    const bare = await prisma.position.findMany({
      where: { accountId, status: 'OPEN_UNPROTECTED' },
      include: { openIntent: true, targetedBy: true },
    });
    for (const position of bare) {
      const order = parseContract('ApprovedIntent', position.openIntent.document);
      const tried = position.targetedBy.filter(
        (i) => i.operation === 'MODIFY_PROTECTION' && i.state !== 'EXPIRED',
      );
      await prisma.$transaction((tx) =>
        stopEntries(tx, { accountId, status: 'PAUSED', reason: 'MISSING_PROTECTION', at: now() }),
      );
      if (!live) continue;
      await this.instruct(
        accountId,
        position,
        tried.length === 0
          ? {
              operation: 'MODIFY_PROTECTION',
              stopLoss: order.stopLoss,
              takeProfit: order.takeProfit,
            }
          : { operation: 'CLOSE' },
      );
    }
  }
  private async flatten(accountId: string): Promise<void> {
    const { prisma } = this.options;
    const control = await prisma.controlState.findUniqueOrThrow({ where: { accountId } });
    if (!control.flattenRequestedAt) return;
    const open = await prisma.position.findMany({
      where: { accountId, status: { not: 'CLOSED' } },
      include: { targetedBy: true },
    });
    for (const position of open) await this.instruct(accountId, position, { operation: 'CLOSE' });
  }

  /** Orders something for an existing position, unless an earlier order for it is unfinished. */
  private async instruct(
    accountId: string,
    position: Prisma.PositionGetPayload<{ include: { targetedBy: true } }>,
    change: { operation: 'CLOSE' | 'MODIFY_PROTECTION' } & Partial<
      Pick<ApprovedIntent, 'stopLoss' | 'takeProfit'>
    >,
  ): Promise<void> {
    const now = this.options.now();
    await this.options.prisma.$transaction(async (tx) => {
      const control = await lockControl(tx, accountId);
      const earlier = await tx.orderIntent.findMany({ where: { positionId: position.id } });
      if (earlier.some((i) => ACTIVE_INTENTS.includes(i.state))) return;
      const policy = await this.policy(tx, accountId);
      await this.approve(tx, {
        order: {
          operation: change.operation,
          idempotencyKey: `${accountId}:${change.operation}:${position.id}:${earlier.length}`,
          side: null,
          quantity: position.quantity.toFixed(),
          entryMin: null,
          entryMax: null,
          stopLoss: change.stopLoss ?? null,
          takeProfit: change.takeProfit ?? null,
          snapshotId: null,
          candidateId: null,
          targetPositionId: position.externalId,
          accountId,
          policyHash: policy.contentHash,
          stopEpoch: control.stopEpoch,
        },
        positionId: position.id,
        expiresAt: now + URGENT_TTL_MS,
      });
    });
  }

  /** Checks each selection once, and records the verdict whichever way it goes. */
  private async consider(accountId: string, look: () => Promise<Conditions | null>): Promise<void> {
    const { prisma, feedId, now, terms, marketLimits } = this.options;
    const selections = await prisma.tradeDecision.findMany({
      where: {
        action: 'SELECT',
        run: { snapshot: { feedId } },
        checks: { none: { accountId } },
        decidedAt: { gte: new Date(now() - HOUR) },
      },
      include: { candidate: true },
      orderBy: { decidedAt: 'asc' },
    });
    for (const decision of selections) {
      const conditions = await look();
      if (!conditions) return;
      const { instrument, quote, health, macro } = conditions;
      const candidate = parseContract('Candidate', decision.candidate!.document);
      await prisma.$transaction(async (tx) => {
        const control = await lockControl(tx, accountId);
        const key = { accountId_decisionId: { accountId, decisionId: decision.id } };
        if (await tx.riskCheck.findUnique({ where: key })) return;
        const row = await tx.riskLedger.findUniqueOrThrow({ where: { accountId } });
        const account = await tx.brokerAccount.findUniqueOrThrow({ where: { id: accountId } });
        const policy = await this.policy(tx, accountId);
        const open = await tx.position.findMany({
          where: { accountId, status: { not: 'CLOSED' } },
        });
        const reserved = await tx.riskReservation.aggregate({
          where: { accountId, state: 'ACTIVE' },
          _sum: { amount: true },
        });
        const pendingOrders = await tx.orderIntent.count({
          where: { accountId, state: { in: ACTIVE_INTENTS } },
        });
        const openRisk = open.reduce(
          (sum, p) =>
            p.stopLoss
              ? sum +
                lossToStop(instrument, terms, policy.limits.maxSlippagePoints, {
                  side: p.side,
                  quantity: p.quantity.toFixed(),
                  from: p.side === 'BUY' ? quote.bid : quote.ask,
                  stop: p.stopLoss.toFixed(),
                }).toNumber()
              : Infinity,
          0,
        );
        const at = now();
        const input = {
          now: at,
          runState: control.status,
          policy: policy.limits,
          ledger: toLedger(row),
          exposure: {
            // A position without a stop has no known limit, so nothing else may be opened.
            openRisk: Number.isFinite(openRisk) ? openRisk : row.equity.toFixed(),
            reservedRisk: reserved._sum.amount?.toFixed() ?? 0,
            openPositions: open.length,
            pendingOrders,
          },
          account: { currency: account.currency, marginFree: row.marginFree.toFixed() },
          market: { fresh: health.status === 'FRESH', newsBlocks: entryBlocks(macro) },
          quote,
          maxQuoteAgeMs: marketLimits.maxQuoteAgeMs,
          instrument,
          terms,
          candidate,
          decidedAt: decision.decidedAt.getTime(),
        };
        const { verdict, reasons, budget, estimate } = preflight(input);
        const check = await tx.riskCheck.create({
          data: {
            accountId,
            decisionId: decision.id,
            policyId: policy.id,
            verdict,
            reasons,
            budget,
            ...(estimate && {
              quantity: estimate.quantity,
              estimatedLoss: estimate.loss,
              estimatedReward: estimate.reward,
              margin: estimate.margin,
            }),
            inputs: json({ ...input, policy: policy.contentHash, health: health.reasons }),
            createdAt: new Date(at),
          },
        });
        if (verdict === 'REJECTED') return;
        const latest = decision.decidedAt.getTime() + policy.limits.maxDecisionAgeMs;
        const intentId = await this.approve(tx, {
          order: {
            operation: 'OPEN',
            idempotencyKey: `${accountId}:OPEN:${decision.id}`,
            side: candidate.side,
            quantity: estimate!.quantity,
            entryMin: estimate!.entryMin,
            entryMax: estimate!.entryMax,
            stopLoss: candidate.stopLoss,
            takeProfit: candidate.takeProfit,
            snapshotId: decision.snapshotId,
            candidateId: candidate.candidateId,
            targetPositionId: null,
            accountId,
            policyHash: policy.contentHash,
            stopEpoch: control.stopEpoch,
          },
          riskCheckId: check.id,
          expiresAt: Math.min(Date.parse(candidate.expiresAt), latest),
        });
        await tx.riskReservation.create({ data: { intentId, accountId, amount: estimate!.loss } });
      });
    }
  }

  private async approve(
    tx: Tx,
    input: {
      order: Omit<
        ApprovedIntent,
        | 'schemaVersion'
        | 'intentId'
        | 'mode'
        | 'symbol'
        | 'targetOrderId'
        | 'approvedAt'
        | 'expiresAt'
      > & { operation: 'OPEN' | 'CLOSE' | 'MODIFY_PROTECTION' };
      riskCheckId?: string;
      positionId?: string;
      expiresAt: number;
    },
  ): Promise<string> {
    const { order, riskCheckId, positionId } = input;
    const at = new Date(this.options.now());
    const id = randomUUID();
    const document = parseContract('ApprovedIntent', {
      ...order,
      schemaVersion: '1.0',
      intentId: id,
      mode: 'PAPER',
      symbol: 'XAUUSD',
      targetOrderId: null,
      approvedAt: at.toISOString(),
      expiresAt: new Date(input.expiresAt).toISOString(),
    });
    await tx.orderIntent.create({
      data: {
        id,
        accountId: order.accountId,
        riskCheckId: riskCheckId ?? null,
        positionId: positionId ?? null,
        operation: order.operation,
        idempotencyKey: order.idempotencyKey,
        document: json(document),
        expiresAt: new Date(input.expiresAt),
        createdAt: at,
        updatedAt: at,
      },
    });
    await tx.intentEvent.create({ data: { intentId: id, to: 'APPROVED', createdAt: at } });
    return id;
  }

  /** Claims an order, sends it once, and records what came back. It is never sent again. */
  private async dispatch(row: IntentRow, look: () => Promise<Conditions | null>): Promise<void> {
    const { prisma, now, marketLimits } = this.options;
    const { accountId } = row;
    const intent = parseContract('ApprovedIntent', row.document);
    const conditions = await look();
    if (!conditions) return;
    const { instrument, health, macro } = conditions;
    const quote = (await this.options.market.latestQuote(instrument.digits))!;
    const claimed = await prisma.$transaction(async (tx) => {
      const control = await lockControl(tx, accountId);
      const current = await tx.orderIntent.findUniqueOrThrow({ where: { id: row.id } });
      if (current.state !== 'APPROVED' || control.runnerId !== this.runnerId) return false;
      const reasons: string[] = [];
      if (now() >= row.expiresAt.getTime()) reasons.push('INTENT_EXPIRED');
      if (now() - Date.parse(quote.brokerAt) > marketLimits.maxQuoteAgeMs)
        reasons.push('QUOTE_STALE');
      if (row.operation === 'OPEN') {
        // Everything that could have changed since approval is asked again.
        const policy = await this.policy(tx, accountId);
        if (control.status !== 'RUNNING') reasons.push('ENTRIES_NOT_ACTIVE');
        if (control.stopEpoch !== intent.stopEpoch) reasons.push('STALE_STOP_EPOCH');
        if (policy.contentHash !== intent.policyHash) reasons.push('POLICY_CHANGED');
        if (health.status !== 'FRESH') reasons.push('MARKET_NOT_FRESH');
        reasons.push(...entryBlocks(macro).map((block) => `NEWS:${block}`));
      }
      await this.move(tx, current, reasons.length > 0 ? 'EXPIRED' : 'DISPATCHING', { reasons });
      return reasons.length === 0;
    });
    if (!claimed) return;

    const adapter = this.adapter(accountId);
    const result = await adapter.execute(intent, instrument, quote, now());
    if (result.status === 'UNKNOWN') {
      await prisma.$transaction(async (tx) => {
        await lockControl(tx, accountId);
        const current = await tx.orderIntent.findUniqueOrThrow({ where: { id: row.id } });
        if (current.state === 'DISPATCHING') await this.unknown(tx, current, result.reasons);
      });
      return;
    }
    const view = await adapter.advance(instrument, quote, []);
    await this.reconcile(accountId, instrument, quote, view, new Map([[row.id, result]]));
  }

  private async settle(tx: Tx, row: IntentRow, result: ExecutionResult): Promise<void> {
    const details = {
      reasons: result.reasons,
      filledQuantity: result.filledQuantity,
      externalOrderId: result.orderId,
    };
    const moved = await this.move(tx, row, result.status, details);
    // Immediate-or-cancel: the rest of a partial fill is already cancelled.
    if (result.status === 'PARTIAL')
      await this.move(tx, moved, 'CANCELLED', { ...details, reasons: ['REMAINDER_CANCELLED'] });
  }

  private async move(
    tx: Tx,
    row: IntentRow,
    to: IntentState,
    details: { reasons: string[]; filledQuantity?: string; externalOrderId?: string | null },
  ): Promise<IntentRow> {
    if (!canMove(row.state, to)) throw new Error(`Order cannot move from ${row.state} to ${to}`);
    const at = new Date(this.options.now());
    const { count } = await tx.orderIntent.updateMany({
      where: { id: row.id, state: row.state },
      data: { ...details, state: to, updatedAt: at },
    });
    if (count !== 1) throw new Error('Order was changed by another process');
    await tx.intentEvent.create({
      data: { intentId: row.id, from: row.state, to, reasons: details.reasons, createdAt: at },
    });
    if (!ACTIVE_INTENTS.includes(to))
      await tx.riskReservation.updateMany({
        where: { intentId: row.id, state: 'ACTIVE' },
        data: { state: to === 'FILLED' || to === 'CANCELLED' ? 'CONSUMED' : 'RELEASED' },
      });
    return { ...row, state: to };
  }

  private async policy(
    tx: Tx,
    accountId: string,
  ): Promise<{ id: string; contentHash: string; limits: RiskPolicy }> {
    const row = await tx.riskPolicy.findFirstOrThrow({
      where: { accountId },
      orderBy: { version: 'desc' },
    });
    return { ...row, limits: parseContract('RiskPolicy', row.limits) };
  }
}

const newLedger = (equity: string, day: string): Ledger => ({
  tradingDay: day,
  baselineEquity: equity,
  peakEquity: equity,
  equity,
  entriesToday: 0,
  consecutiveLosses: 0,
  lastCloseAt: null,
});
const toLedger = (row: Prisma.RiskLedgerGetPayload<object>): Ledger => ({
  tradingDay: row.tradingDay,
  baselineEquity: row.baselineEquity.toFixed(),
  peakEquity: row.peakEquity.toFixed(),
  equity: row.equity.toFixed(),
  entriesToday: row.entriesToday,
  consecutiveLosses: row.consecutiveLosses,
  lastCloseAt: row.lastCloseAt?.getTime() ?? null,
});
