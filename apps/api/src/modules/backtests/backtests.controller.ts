import {
  Body,
  ConflictException,
  Controller,
  Get,
  Header,
  Inject,
  NotFoundException,
  Param,
  Post,
  Req,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ApiBody, ApiParam, ApiProperty, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { AppConfig } from '@xau/config';
import { parseContract, type BacktestConfig } from '@xau/contracts';
import type { Prisma } from '@xau/db';
import {
  backtestConfig,
  contentHash,
  segmentsOf,
  tradesCsv,
  type BacktestTrade,
} from '@xau/replay';
import { z } from 'zod';
import { contract } from '../../common/contract-schema.js';
import { ErrorDto, parseInput, type AppRequest } from '../../common/http.js';
import { PrismaService } from '../../common/prisma.js';
import { APP_CONFIG } from '../../common/tokens.js';
import { Roles } from '../auth/auth.guards.js';
import { AuditService } from '../audit/audit.service.js';

const STATES = ['QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED'] as const;
const LISTED = 50;

export class BacktestDto {
  @ApiProperty({ type: String, format: 'uuid' }) id!: string;
  @ApiProperty({ enum: STATES }) state!: string;
  @ApiProperty({ enum: ['SIMULATED'], description: 'Origin of the prices' }) source!: string;
  @ApiProperty({ type: String, format: 'date-time' }) from!: string;
  @ApiProperty({ type: String, format: 'date-time' }) to!: string;
  @ApiProperty({ type: 'integer', minimum: 0, maximum: 100 }) progressPct!: number;
  @ApiProperty({ type: String, nullable: true }) error!: string | null;
  @ApiProperty({ type: String, format: 'date-time' }) createdAt!: string;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) finishedAt!: string | null;
}
export class BacktestDetailDto extends BacktestDto {
  @ApiProperty({ ...contract('BacktestConfig'), selfRequired: true } as never) config!: object;
  @ApiProperty({ type: String, nullable: true, description: 'Commit that produced the report' })
  codeVersion!: string | null;
  @ApiProperty({ type: String, nullable: true }) reportHash!: string | null;
  @ApiProperty({
    type: 'integer',
    description: 'Finished runs, this one included, that used any part of its TEST period',
  })
  testLooks!: number;
  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    nullable: true,
    description: 'BacktestReport from @xau/replay',
  })
  report!: object | null;
}
export class NewBacktestDto {
  @ApiProperty({ type: String, format: 'date', example: '2026-06-01' }) from!: string;
  @ApiProperty({ type: String, format: 'date', description: 'Not included' }) to!: string;
}

const newBody = z.strictObject({ from: z.iso.date(), to: z.iso.date() });
const listed = {
  id: true,
  state: true,
  config: true,
  progressPct: true,
  error: true,
  createdAt: true,
  finishedAt: true,
} as const satisfies Prisma.BacktestRunSelect;

/**
 * Historical replays. They use the operator's current settings and risk limits, and never touch an
 * account. The worker does the work.
 */
@ApiTags('backtests')
@ApiResponse({ status: 401, type: ErrorDto })
@Controller('backtests')
export class BacktestsController {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Newest first, without reports. */
  @Get()
  @ApiResponse({ status: 200, type: [BacktestDto] })
  async list(@Req() req: AppRequest): Promise<BacktestDto[]> {
    const rows = await this.prisma.backtestRun.findMany({
      where: { ownerId: req.user!.id },
      orderBy: { id: 'desc' },
      take: LISTED,
      select: listed,
    });
    return rows.map(toDto);
  }

  @Post()
  @Roles('OWNER')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiBody({ type: NewBacktestDto })
  @ApiResponse({ status: 201, type: BacktestDto })
  @ApiResponse({ status: 403, type: ErrorDto })
  @ApiResponse({ status: 409, type: ErrorDto })
  @ApiResponse({ status: 422, type: ErrorDto })
  async create(@Body() body: unknown, @Req() req: AppRequest): Promise<BacktestDto> {
    const period = parseInput(newBody, body);
    const invalid = (message: string) =>
      new UnprocessableEntityException({
        code: 'VALIDATION_FAILED',
        message,
        details: [{ path: 'to', message }],
      });
    const [from, to] = [Date.parse(period.from), Date.parse(period.to)];
    if (to > Date.now()) throw invalid('The period must be over');
    try {
      segmentsOf(from, to);
    } catch (error) {
      throw invalid((error as Error).message);
    }
    if (this.config.analysis.enabledStrategies.length === 0)
      throw new ConflictException({ code: 'NOT_READY', message: 'No strategy is enabled' });
    const ownerId = req.user!.id;
    const policy = await this.prisma.riskPolicy.findFirst({
      where: { account: { ownerId, mode: 'PAPER' } },
      orderBy: { version: 'desc' },
    });
    if (!policy)
      throw new ConflictException({ code: 'NOT_READY', message: 'No risk limits are set' });
    const config = backtestConfig(this.config, parseContract('RiskPolicy', policy.limits), period);
    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.backtestRun.createMany({
        data: {
          ownerId,
          config: config as unknown as Prisma.InputJsonObject,
          configHash: contentHash(config),
        },
        // The index allows one unfinished run per owner.
        skipDuplicates: true,
      });
      if (count === 0)
        throw new ConflictException({
          code: 'ALREADY_RUNNING',
          message: 'Another backtest has not finished',
        });
      const row = await tx.backtestRun.findFirstOrThrow({
        where: { ownerId },
        orderBy: { id: 'desc' },
        select: listed,
      });
      await this.audit.record(
        {
          actorType: 'USER',
          actorId: ownerId,
          eventType: 'backtest.requested',
          entityId: row.id,
          correlationId: req.correlationId,
          details: period,
        },
        tx,
      );
      return toDto(row);
    });
  }

  @Get(':id')
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiResponse({ status: 200, type: BacktestDetailDto })
  @ApiResponse({ status: 404, type: ErrorDto })
  @ApiResponse({ status: 422, type: ErrorDto })
  async one(@Param('id') id: string, @Req() req: AppRequest): Promise<BacktestDetailDto> {
    const row = await this.owned(id, req);
    const config = row.config as unknown as BacktestConfig;
    return {
      ...toDto(row),
      config,
      codeVersion: row.codeVersion,
      reportHash: row.reportHash,
      testLooks: await this.testLooks(req.user!.id, config),
      report: row.report as object | null,
    };
  }

  /** The report exactly as hashed, for keeping or comparing. */
  @Get(':id/report.json')
  @Header('content-disposition', 'attachment; filename="report.json"')
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiResponse({ status: 200, schema: { type: 'object', additionalProperties: true } })
  @ApiResponse({ status: 404, type: ErrorDto })
  async report(@Param('id') id: string, @Req() req: AppRequest): Promise<object> {
    const { report, reportHash, codeVersion } = await this.owned(id, req);
    if (!report) throw new NotFoundException('This backtest has no report');
    return { reportHash, codeVersion, report };
  }

  /** Trades at assumed costs. */
  @Get(':id/trades.csv')
  @Header('content-type', 'text/csv; charset=utf-8')
  @Header('content-disposition', 'attachment; filename="trades.csv"')
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiResponse({ status: 200, content: { 'text/csv': { schema: { type: 'string' } } } })
  @ApiResponse({ status: 404, type: ErrorDto })
  async trades(@Param('id') id: string, @Req() req: AppRequest): Promise<string> {
    const run = await this.owned(id, req);
    const rows = await this.prisma.backtestTrade.findMany({
      where: { runId: run.id },
      orderBy: [{ chooser: 'asc' }, { entryAt: 'asc' }],
      select: { document: true },
    });
    return tradesCsv(rows.map((r) => r.document as unknown as BacktestTrade));
  }

  private async owned(id: string, req: AppRequest) {
    const row = await this.prisma.backtestRun.findFirst({
      where: { id: parseInput(z.uuid(), id), ownerId: req.user!.id },
    });
    if (!row) throw new NotFoundException('Backtest not found');
    return row;
  }

  /** A test period is only unseen once. */
  private async testLooks(ownerId: string, config: BacktestConfig): Promise<number> {
    const rows = await this.prisma.backtestRun.findMany({
      where: { ownerId, state: 'SUCCEEDED' },
      select: { config: true },
    });
    const test = (c: BacktestConfig) => segmentsOf(Date.parse(c.from), Date.parse(c.to))[2]!;
    const own = test(config);
    return rows.filter((row) => {
      const other = row.config as unknown as BacktestConfig;
      const { from, to } = test(other);
      return other.seed === config.seed && from < own.to && to > own.from;
    }).length;
  }
}

const toDto = (row: Prisma.BacktestRunGetPayload<{ select: typeof listed }>): BacktestDto => {
  const { from, to } = row.config as unknown as BacktestConfig;
  return {
    id: row.id,
    state: row.state,
    source: 'SIMULATED',
    from,
    to,
    progressPct: row.progressPct,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
  };
};
