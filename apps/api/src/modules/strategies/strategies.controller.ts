import { Controller, Get, Inject, NotFoundException, Param, Query, Req } from '@nestjs/common';
import { ApiParam, ApiProperty, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { AppConfig } from '@xau/config';
import { StrategyStore, type StoredEvaluation } from '@xau/db';
import { z } from 'zod';
import { contract } from '../../common/contract-schema.js';
import { ErrorDto, parseInput, type AppRequest } from '../../common/http.js';
import { PrismaService } from '../../common/prisma.js';
import { APP_CONFIG } from '../../common/tokens.js';

const OUTCOMES = ['CANDIDATE', 'NO_SETUP', 'NOT_ELIGIBLE', 'DISABLED'] as const;
const PAGE = { default: 50, max: 200 };

export class StrategyDto {
  @ApiProperty({ type: String }) strategyId!: string;
  @ApiProperty({ type: String }) version!: string;
  @ApiProperty({ type: Boolean }) enabled!: boolean;
  @ApiProperty({ type: String }) description!: string;
  @ApiProperty({ type: 'object', additionalProperties: true }) parameters!: object;
  @ApiProperty({ type: String }) codeHash!: string;
}
export class EvaluationDto {
  @ApiProperty({ type: String, format: 'uuid' }) id!: string;
  @ApiProperty({ type: String, format: 'uuid' }) snapshotId!: string;
  @ApiProperty({ type: String, format: 'date-time' }) asOf!: string;
  @ApiProperty({ type: String, format: 'date-time', description: 'Close of the M5 bar judged' })
  barCloseAt!: string;
  @ApiProperty({ enum: ['SIMULATED'] }) source!: string;
  @ApiProperty({ ...contract('StrategyEvaluation'), selfRequired: true } as never)
  evaluation!: object;
}
export class EvaluationPageDto {
  @ApiProperty({ type: [EvaluationDto] }) items!: EvaluationDto[];
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) nextCursor!: string | null;
}

const pageQuery = z.strictObject({
  outcome: z.enum(OUTCOMES).optional(),
  limit: z.coerce.number().int().min(1).max(PAGE.max).default(PAGE.default),
  cursor: z.uuid().optional(),
});

/** Read-only. Which strategies are enabled is configuration, not something a request can change. */
@ApiTags('strategies')
@ApiResponse({ status: 401, type: ErrorDto })
@Controller()
export class StrategiesController {
  private readonly store: StrategyStore;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {
    this.store = new StrategyStore(prisma);
  }

  @Get('strategies')
  @ApiResponse({ status: 200, type: [StrategyDto] })
  async list(): Promise<StrategyDto[]> {
    return (await this.store.list()).map((row) => ({
      strategyId: row.key,
      version: row.version,
      enabled: row.enabled,
      description: row.description,
      parameters: row.params as object,
      codeHash: row.codeHash,
    }));
  }

  @Get('accounts/:id/evaluations')
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiQuery({ name: 'outcome', enum: OUTCOMES, required: false })
  @ApiQuery({ name: 'limit', type: 'integer', required: false })
  @ApiQuery({ name: 'cursor', type: String, format: 'uuid', required: false })
  @ApiResponse({ status: 200, type: EvaluationPageDto })
  @ApiResponse({ status: 404, type: ErrorDto })
  @ApiResponse({ status: 422, type: ErrorDto })
  async evaluations(
    @Param('id') id: string,
    @Query() query: unknown,
    @Req() req: AppRequest,
  ): Promise<EvaluationPageDto> {
    const { outcome, limit, cursor } = parseInput(pageQuery, query);
    const feedId = await this.feedOf(id, req);
    if (!feedId) return { items: [], nextCursor: null };
    // One extra row tells whether another page exists.
    const rows = await this.store.evaluations({
      feedId,
      limit: limit + 1,
      outcome,
      before: cursor,
    });
    const items = rows.slice(0, limit).map(toDto);
    return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
  }

  @Get('accounts/:id/evaluations/:evaluationId')
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiParam({ name: 'evaluationId', type: String, format: 'uuid' })
  @ApiResponse({ status: 200, type: EvaluationDto })
  @ApiResponse({ status: 404, type: ErrorDto })
  @ApiResponse({ status: 422, type: ErrorDto })
  async evaluation(
    @Param('id') id: string,
    @Param('evaluationId') evaluationId: string,
    @Req() req: AppRequest,
  ): Promise<EvaluationDto> {
    const wanted = parseInput(z.uuid(), evaluationId);
    const feedId = await this.feedOf(id, req);
    const row = feedId ? await this.store.evaluation(feedId, wanted) : null;
    if (!row) throw new NotFoundException('Evaluation not found');
    return toDto(row);
  }

  /** The feed an owned account trades on. A DEMO account has none yet, as with market data. */
  private async feedOf(input: string, req: AppRequest): Promise<string | null> {
    const account = await this.prisma.brokerAccount.findFirst({
      where: { id: parseInput(z.uuid(), input), ownerId: req.user!.id },
    });
    if (!account) throw new NotFoundException('Account not found');
    return account.mode === 'DEMO' ? null : this.config.market.feedId;
  }
}

const toDto = (row: StoredEvaluation): EvaluationDto => ({
  id: row.id,
  snapshotId: row.snapshotId,
  asOf: row.asOf.toISOString(),
  barCloseAt: row.triggerCloseAt.toISOString(),
  source: 'SIMULATED',
  evaluation: row.evaluation,
});
