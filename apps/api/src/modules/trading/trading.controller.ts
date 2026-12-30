import {
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ApiBody, ApiParam, ApiProperty, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { ContractError, parseContract, type RiskPolicy } from '@xau/contracts';
import { addPolicy, lockControl, stopEntries, type Prisma } from '@xau/db';
import { ACTIVE_INTENTS, lossLimits, lossRoom, type Ledger } from '@xau/trading-domain';
import { z } from 'zod';
import { contract } from '../../common/contract-schema.js';
import { ErrorDto, parseInput, type AppRequest } from '../../common/http.js';
import { PrismaService } from '../../common/prisma.js';
import { Roles } from '../auth/auth.guards.js';
import { proof, ProofDto } from '../auth/auth.controller.js';
import { AuthService } from '../auth/auth.service.js';
import { MarketService } from '../market/market.service.js';

const PAGE = { default: 50, max: 200 };
const RUN_STATES = ['PAUSED', 'RUNNING', 'HALTED'] as const;
const POSITION_STATUSES = ['OPEN_UNPROTECTED', 'OPEN_PROTECTED', 'CLOSED'] as const;
const money = (value: Prisma.Decimal): string => value.toFixed(2);

export class LedgerDto {
  @ApiProperty({ type: String }) balance!: string;
  @ApiProperty({ type: String }) equity!: string;
  @ApiProperty({ type: String }) marginUsed!: string;
  @ApiProperty({ type: String }) marginFree!: string;
  @ApiProperty({ type: String }) tradingDay!: string;
  @ApiProperty({ type: String, description: 'Percent of equity at the start of the day' })
  dailyLossPct!: string;
  @ApiProperty({ type: String, description: 'Percent below the highest equity' })
  drawdownPct!: string;
  @ApiProperty({ type: String, description: 'Planned loss of open positions and orders' })
  openRisk!: string;
  @ApiProperty({ type: String, nullable: true, description: 'The most a new trade may lose' })
  nextTradeRisk!: string | null;
  @ApiProperty({
    enum: ['DAILY_LOSS_LIMIT', 'DRAWDOWN_LIMIT'],
    nullable: true,
    description: 'The loss limit that leaves less than the usual risk per trade',
  })
  squeezedBy!: string | null;
  @ApiProperty({
    type: 'integer',
    description: 'While squeezed: proposals refused as too large since the last approved one',
  })
  tooLargeSince!: number;
  @ApiProperty({ type: 'integer' }) entriesToday!: number;
  @ApiProperty({ type: 'integer' }) consecutiveLosses!: number;
  @ApiProperty({ type: String, format: 'date-time' }) markedAt!: string;
}
export class PolicyDto {
  @ApiProperty({ type: 'integer' }) version!: number;
  @ApiProperty({ type: String }) contentHash!: string;
  @ApiProperty({ type: String, format: 'date-time' }) createdAt!: string;
  @ApiProperty({ ...contract('RiskPolicy'), selfRequired: true } as never) limits!: object;
}
export class RiskDto {
  @ApiProperty({ enum: RUN_STATES }) runState!: string;
  @ApiProperty({ type: String, nullable: true }) reason!: string | null;
  @ApiProperty({ type: 'integer' }) stopEpoch!: number;
  @ApiProperty({ type: Boolean }) closingAll!: boolean;
  @ApiProperty({ type: Boolean, description: 'Whether a worker is acting for this account' })
  workerActive!: boolean;
  @ApiProperty({ type: [String], description: 'Why entries cannot be started now' })
  blockers!: string[];
  @ApiProperty({ type: LedgerDto, nullable: true }) ledger!: LedgerDto | null;
  @ApiProperty({ type: PolicyDto, nullable: true }) policy!: PolicyDto | null;
  @ApiProperty({ enum: ['SIMULATED'] }) source!: string;
}
export class PositionDto {
  @ApiProperty({ type: String, format: 'uuid' }) id!: string;
  @ApiProperty({ enum: ['BUY', 'SELL'] }) side!: string;
  @ApiProperty({ enum: POSITION_STATUSES }) status!: string;
  @ApiProperty({ type: String }) quantity!: string;
  @ApiProperty({ type: String }) openedQuantity!: string;
  @ApiProperty({ type: String }) averageEntry!: string;
  @ApiProperty({ type: String, nullable: true }) stopLoss!: string | null;
  @ApiProperty({ type: String, nullable: true }) takeProfit!: string | null;
  @ApiProperty({ type: String }) initialRisk!: string;
  @ApiProperty({ type: String, description: 'After commission' }) realizedPnl!: string;
  @ApiProperty({ type: String, nullable: true }) exitReason!: string | null;
  @ApiProperty({ type: String, format: 'date-time' }) openedAt!: string;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) closedAt!: string | null;
}
export class PositionPageDto {
  @ApiProperty({ type: [PositionDto] }) items!: PositionDto[];
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) nextCursor!: string | null;
}
export class OrderDto {
  @ApiProperty({ type: String, format: 'uuid' }) id!: string;
  @ApiProperty({ enum: ['OPEN', 'CLOSE', 'MODIFY_PROTECTION'] }) operation!: string;
  @ApiProperty({ type: String }) state!: string;
  @ApiProperty({ type: [String] }) reasons!: string[];
  @ApiProperty({ type: String }) filledQuantity!: string;
  @ApiProperty({ ...contract('ApprovedIntent'), selfRequired: true } as never) intent!: object;
  @ApiProperty({ type: String, format: 'date-time' }) createdAt!: string;
  @ApiProperty({ type: String, format: 'date-time' }) updatedAt!: string;
}
export class OrderPageDto {
  @ApiProperty({ type: [OrderDto] }) items!: OrderDto[];
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) nextCursor!: string | null;
}
export class StartDto extends ProofDto {
  @ApiProperty({ type: 'integer', description: 'As last seen; refused if it has moved since' })
  stopEpoch!: number;
}
export class FlattenDto {
  @ApiProperty({ enum: ['CLOSE ALL'] }) confirm!: string;
}
export class ReviewDto extends ProofDto {
  @ApiProperty({ type: String, minLength: 10, maxLength: 500 }) note!: string;
}
export class NewPolicyDto extends ProofDto {
  @ApiProperty({ ...contract('RiskPolicy'), selfRequired: true } as never) limits!: object;
}

const startBody = z.strictObject({ ...proof, stopEpoch: z.int().min(0) });
const flattenBody = z.strictObject({ confirm: z.literal('CLOSE ALL') });
const reviewBody = z.strictObject({ ...proof, note: z.string().trim().min(10).max(500) });
const policyBody = z.strictObject({ ...proof, limits: z.unknown() });
const emptyBody = z.strictObject({}).optional();
const pageQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(PAGE.max).default(PAGE.default),
  cursor: z.uuid().optional(),
});
const Sensitive = () => Throttle({ default: { limit: 10, ttl: 60_000 } });

/**
 * Operator view and controls of a paper account. There is no route that takes an order: starting
 * only lets the worker act on proposals that pass the risk checks. Stopping never needs a
 * password or code; anything that allows more risk does.
 */
@ApiTags('trading')
@ApiParam({ name: 'id', type: String, format: 'uuid' })
@ApiResponse({ status: 401, type: ErrorDto })
@ApiResponse({ status: 404, type: ErrorDto })
@ApiResponse({ status: 422, type: ErrorDto })
@Controller('accounts/:id')
export class TradingController {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(MarketService) private readonly market: MarketService,
  ) {}

  @Get('risk')
  @ApiResponse({ status: 200, type: RiskDto })
  async risk(@Param('id') id: string, @Req() req: AppRequest): Promise<RiskDto> {
    const account = await this.account(id, req);
    const fresh = (await this.market.current(account.mode)).health.status === 'FRESH';
    return this.state(this.prisma, account.id, fresh);
  }

  @Get('positions')
  @ApiQuery({ name: 'limit', type: 'integer', required: false })
  @ApiQuery({ name: 'cursor', type: String, format: 'uuid', required: false })
  @ApiResponse({ status: 200, type: PositionPageDto })
  async positions(
    @Param('id') id: string,
    @Query() query: unknown,
    @Req() req: AppRequest,
  ): Promise<PositionPageDto> {
    const { limit, cursor } = parseInput(pageQuery, query);
    const account = await this.account(id, req);
    const rows = await this.prisma.position.findMany({
      where: { accountId: account.id, ...(cursor ? { id: { lt: cursor } } : {}) },
      orderBy: { id: 'desc' },
      take: limit + 1,
    });
    const items = rows.slice(0, limit).map((p) => ({
      id: p.id,
      side: p.side,
      status: p.status,
      quantity: p.quantity.toFixed(),
      openedQuantity: p.openedQuantity.toFixed(),
      averageEntry: money(p.averageEntry),
      stopLoss: p.stopLoss && money(p.stopLoss),
      takeProfit: p.takeProfit && money(p.takeProfit),
      initialRisk: money(p.initialRisk),
      realizedPnl: money(p.realizedPnl),
      exitReason: p.exitReason,
      openedAt: p.openedAt.toISOString(),
      closedAt: p.closedAt?.toISOString() ?? null,
    }));
    return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
  }

  @Get('orders')
  @ApiQuery({ name: 'limit', type: 'integer', required: false })
  @ApiQuery({ name: 'cursor', type: String, format: 'uuid', required: false })
  @ApiResponse({ status: 200, type: OrderPageDto })
  async orders(
    @Param('id') id: string,
    @Query() query: unknown,
    @Req() req: AppRequest,
  ): Promise<OrderPageDto> {
    const { limit, cursor } = parseInput(pageQuery, query);
    const account = await this.account(id, req);
    const rows = await this.prisma.orderIntent.findMany({
      where: { accountId: account.id, ...(cursor ? { id: { lt: cursor } } : {}) },
      orderBy: { id: 'desc' },
      take: limit + 1,
    });
    const items = rows.slice(0, limit).map((o) => ({
      id: o.id,
      operation: o.operation,
      state: o.state,
      reasons: o.reasons,
      filledQuantity: o.filledQuantity.toFixed(),
      intent: parseContract('ApprovedIntent', o.document),
      createdAt: o.createdAt.toISOString(),
      updatedAt: o.updatedAt.toISOString(),
    }));
    return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
  }

  @Get('risk-policies')
  @ApiResponse({ status: 200, type: [PolicyDto] })
  async policies(@Param('id') id: string, @Req() req: AppRequest): Promise<PolicyDto[]> {
    const account = await this.account(id, req);
    const rows = await this.prisma.riskPolicy.findMany({
      where: { accountId: account.id },
      orderBy: { version: 'desc' },
    });
    return rows.map(toPolicy);
  }

  /** A new reviewed version, only while entries are stopped. Hard ceilings are in the contract. */
  @Post('risk-policies')
  @Roles('OWNER')
  @Sensitive()
  @ApiBody({ type: NewPolicyDto })
  @ApiResponse({ status: 201, type: PolicyDto })
  @ApiResponse({ status: 403, type: ErrorDto })
  @ApiResponse({ status: 409, type: ErrorDto })
  async createPolicy(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: AppRequest,
  ): Promise<PolicyDto> {
    const input = parseInput(policyBody, body);
    const account = await this.paperAccount(id, req);
    let limits: RiskPolicy;
    try {
      limits = parseContract('RiskPolicy', input.limits);
    } catch (error) {
      if (!(error instanceof ContractError)) throw error;
      throw new UnprocessableEntityException({
        code: 'VALIDATION_FAILED',
        message: 'These limits are not allowed',
        details: [{ path: 'limits', message: error.message }],
      });
    }
    await this.auth.confirm(req.user!, input, req.correlationId);
    return this.prisma.$transaction(async (tx) => {
      const control = await lockControl(tx, account.id);
      if (control.status === 'RUNNING')
        throw conflict('STILL_RUNNING', 'Pause entries before changing the limits');
      const row = await addPolicy(tx, account.id, limits, req.user!.id);
      await this.record(tx, req, account.id, 'risk.policy_created', {
        version: row.version,
        contentHash: row.contentHash,
      });
      return toPolicy(row);
    });
  }

  @Post('controls/start')
  @HttpCode(200)
  @Roles('OWNER')
  @Sensitive()
  @ApiBody({ type: StartDto })
  @ApiResponse({ status: 200, type: RiskDto })
  @ApiResponse({ status: 403, type: ErrorDto })
  @ApiResponse({ status: 409, type: ErrorDto })
  async start(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: AppRequest,
  ): Promise<RiskDto> {
    const input = parseInput(startBody, body);
    const account = await this.paperAccount(id, req);
    await this.auth.confirm(req.user!, input, req.correlationId);
    const fresh = (await this.market.current(account.mode)).health.status === 'FRESH';
    return this.prisma.$transaction(async (tx) => {
      const control = await lockControl(tx, account.id);
      if (control.stopEpoch !== input.stopEpoch)
        throw conflict('STALE_STATE', 'The account was stopped since you last looked');
      const before = await this.state(tx, account.id, fresh);
      if (before.runState === 'RUNNING') return before;
      if (before.blockers.length > 0)
        throw conflict('NOT_READY', 'Entries cannot be started now', before.blockers);
      await tx.controlState.update({
        where: { accountId: account.id },
        data: { status: 'RUNNING', reason: null },
      });
      await this.record(tx, req, account.id, 'control.running', { stopEpoch: control.stopEpoch });
      return this.state(tx, account.id, fresh);
    });
  }

  @Post('controls/pause')
  @HttpCode(200)
  @Roles('OWNER')
  @ApiResponse({ status: 200, type: RiskDto })
  pause(@Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest): Promise<RiskDto> {
    parseInput(emptyBody, body);
    return this.stop(id, req, 'PAUSED');
  }
  @Post('controls/halt')
  @HttpCode(200)
  @Roles('OWNER')
  @ApiResponse({ status: 200, type: RiskDto })
  halt(@Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest): Promise<RiskDto> {
    parseInput(emptyBody, body);
    return this.stop(id, req, 'HALTED');
  }
  /** Asks the worker to close every managed position. It answers before that has happened. */
  @Post('controls/flatten')
  @HttpCode(200)
  @Roles('OWNER')
  @ApiBody({ type: FlattenDto })
  @ApiResponse({ status: 200, type: RiskDto })
  flatten(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: AppRequest,
  ): Promise<RiskDto> {
    parseInput(flattenBody, body);
    return this.stop(id, req, 'PAUSED', true);
  }

  /** Ends a halt after a person looked into it. Drawdown is measured from here on. */
  @Post('controls/review')
  @HttpCode(200)
  @Roles('OWNER')
  @Sensitive()
  @ApiBody({ type: ReviewDto })
  @ApiResponse({ status: 200, type: RiskDto })
  @ApiResponse({ status: 403, type: ErrorDto })
  @ApiResponse({ status: 409, type: ErrorDto })
  async review(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: AppRequest,
  ): Promise<RiskDto> {
    const input = parseInput(reviewBody, body);
    const account = await this.paperAccount(id, req);
    await this.auth.confirm(req.user!, input, req.correlationId);
    const fresh = (await this.market.current(account.mode)).health.status === 'FRESH';
    return this.prisma.$transaction(async (tx) => {
      const control = await lockControl(tx, account.id);
      if (control.status !== 'HALTED') throw conflict('NOT_HALTED', 'This account is not halted');
      const ledger = await tx.riskLedger.findUnique({ where: { accountId: account.id } });
      if (ledger)
        await tx.riskLedger.update({
          where: { accountId: account.id },
          data: { peakEquity: ledger.equity },
        });
      await tx.controlState.update({
        where: { accountId: account.id },
        data: { status: 'PAUSED', reason: 'REVIEWED', stopEpoch: { increment: 1 } },
      });
      await this.record(tx, req, account.id, 'control.reviewed', {
        haltedFor: control.reason,
        note: input.note,
        previousPeakEquity: ledger?.peakEquity.toFixed() ?? null,
      });
      return this.state(tx, account.id, fresh);
    });
  }

  private async stop(
    id: string,
    req: AppRequest,
    status: 'PAUSED' | 'HALTED',
    flatten = false,
  ): Promise<RiskDto> {
    const account = await this.paperAccount(id, req);
    // First, and without waiting for anything else.
    await this.prisma.$transaction((tx) =>
      stopEntries(tx, {
        accountId: account.id,
        status,
        flatten,
        reason: 'OPERATOR',
        at: Date.now(),
        userId: req.user!.id,
        correlationId: req.correlationId,
      }),
    );
    return this.risk(id, req);
  }

  private async state(
    db: Prisma.TransactionClient,
    accountId: string,
    marketFresh: boolean,
  ): Promise<RiskDto> {
    const control = await db.controlState.findUniqueOrThrow({ where: { accountId } });
    const ledger = await db.riskLedger.findUnique({ where: { accountId } });
    const policy = await db.riskPolicy.findFirst({
      where: { accountId },
      orderBy: { version: 'desc' },
    });
    const open = await db.position.findMany({ where: { accountId, status: { not: 'CLOSED' } } });
    const active = await db.orderIntent.count({
      where: { accountId, state: { in: ACTIVE_INTENTS } },
    });
    const reserved = await db.riskReservation.findMany({ where: { accountId, state: 'ACTIVE' } });
    const workerActive = (control.runnerLeaseUntil?.getTime() ?? 0) > Date.now();

    const blockers: string[] = [];
    if (control.status === 'HALTED') blockers.push('HALTED');
    if (!workerActive) blockers.push('WORKER_NOT_RUNNING');
    if (!policy) blockers.push('NO_RISK_POLICY');
    if (!ledger) blockers.push('ACCOUNT_NOT_READ');
    if (!marketFresh) blockers.push('MARKET_NOT_FRESH');
    if (active > 0) blockers.push('ORDER_UNRESOLVED');
    if (control.flattenRequestedAt) blockers.push('CLOSING_ALL');
    if (open.some((p) => p.status === 'OPEN_UNPROTECTED')) blockers.push('MISSING_PROTECTION');
    const limits = policy && parseContract('RiskPolicy', policy.limits);
    if (ledger && limits) blockers.push(...lossLimits(toLedger(ledger), limits));
    const room = ledger && limits && lossRoom(toLedger(ledger), limits);

    const below = (from: Prisma.Decimal, to: Prisma.Decimal) =>
      from.gt(to) && from.gt(0) ? from.minus(to).div(from).times(100).toFixed(2) : '0.00';
    return {
      runState: control.status,
      reason: control.reason,
      stopEpoch: control.stopEpoch,
      closingAll: control.flattenRequestedAt !== null,
      workerActive,
      blockers,
      ledger: ledger && {
        balance: money(ledger.balance),
        equity: money(ledger.equity),
        marginUsed: money(ledger.marginUsed),
        marginFree: money(ledger.marginFree),
        tradingDay: ledger.tradingDay,
        dailyLossPct: below(ledger.baselineEquity, ledger.equity),
        drawdownPct: below(ledger.peakEquity, ledger.equity),
        openRisk: [...open.map((p) => p.initialRisk), ...reserved.map((r) => r.amount)]
          .reduce((sum, risk) => sum + risk.toNumber(), 0)
          .toFixed(2),
        nextTradeRisk: room && room.amount.toFixed(2),
        squeezedBy: room && room.squeezedBy,
        tooLargeSince: room?.squeezedBy ? await tooLargeSince(db, accountId) : 0,
        entriesToday: ledger.entriesToday,
        consecutiveLosses: ledger.consecutiveLosses,
        markedAt: ledger.markedAt.toISOString(),
      },
      policy: policy && toPolicy(policy),
      source: 'SIMULATED',
    };
  }

  private async account(input: string, req: AppRequest) {
    const account = await this.prisma.brokerAccount.findFirst({
      where: { id: parseInput(z.uuid(), input), ownerId: req.user!.id, control: { isNot: null } },
    });
    if (!account) throw new NotFoundException('Account not found');
    return account;
  }
  private async paperAccount(input: string, req: AppRequest) {
    const account = await this.account(input, req);
    if (account.mode !== 'PAPER')
      throw conflict('NOT_A_PAPER_ACCOUNT', 'Only simulated accounts can be controlled');
    return account;
  }
  private async record(
    tx: Prisma.TransactionClient,
    req: AppRequest,
    accountId: string,
    eventType: string,
    details: Prisma.InputJsonObject,
  ): Promise<void> {
    await tx.auditEvent.create({
      data: {
        actorType: 'USER',
        actorId: req.user!.id,
        correlationId: req.correlationId,
        accountId,
        eventType,
        details,
      },
    });
  }
}

async function tooLargeSince(db: Prisma.TransactionClient, accountId: string): Promise<number> {
  const approved = await db.riskCheck.findFirst({
    where: { accountId, verdict: 'APPROVED' },
    orderBy: { createdAt: 'desc' },
  });
  return db.riskCheck.count({
    where: {
      accountId,
      reasons: { has: 'BELOW_MIN_LOT' },
      // An open position uses up room of its own, which is not a problem.
      NOT: { reasons: { has: 'POSITION_OPEN' } },
      ...(approved ? { createdAt: { gt: approved.createdAt } } : {}),
    },
  });
}

const conflict = (code: string, message: string, reasons: string[] = []) =>
  new ConflictException({ code, message, details: reasons.map((reason) => ({ reason })) });
const toPolicy = (row: Prisma.RiskPolicyGetPayload<object>): PolicyDto => ({
  version: row.version,
  contentHash: row.contentHash,
  createdAt: row.createdAt.toISOString(),
  limits: parseContract('RiskPolicy', row.limits),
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
