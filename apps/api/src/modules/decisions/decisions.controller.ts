import { Controller, Get, Inject, NotFoundException, Param, Query, Req } from '@nestjs/common';
import { ApiParam, ApiProperty, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { AppConfig } from '@xau/config';
import { DecisionStore, type StoredDecision } from '@xau/db';
import { z } from 'zod';
import { contract, nullable } from '../../common/contract-schema.js';
import { ErrorDto, parseInput, type AppRequest } from '../../common/http.js';
import { PrismaService } from '../../common/prisma.js';
import { APP_CONFIG } from '../../common/tokens.js';

const PAGE = { default: 50, max: 200 };
const ACTIONS = ['SELECT', 'WAIT'] as const;

export class ToolCallDto {
  @ApiProperty({ type: String }) tool!: string;
  @ApiProperty({ type: Boolean }) accepted!: boolean;
  @ApiProperty({ type: 'integer' }) latencyMs!: number;
}
export class DecisionRunDto {
  @ApiProperty({ enum: ['SUCCEEDED', 'FAILED', 'SKIPPED'], description: 'SKIPPED: no model asked' })
  status!: string;
  @ApiProperty({ type: String, nullable: true }) errorCode!: string | null;
  @ApiProperty({ type: String, nullable: true }) provider!: string | null;
  @ApiProperty({ type: String, nullable: true }) model!: string | null;
  @ApiProperty({ type: String, nullable: true }) promptVersion!: string | null;
  @ApiProperty({ type: 'integer' }) inputTokens!: number;
  @ApiProperty({ type: 'integer' }) outputTokens!: number;
  @ApiProperty({ type: 'integer', nullable: true }) latencyMs!: number | null;
  @ApiProperty({ type: [ToolCallDto] }) toolCalls!: ToolCallDto[];
}
export class RiskVerdictDto {
  @ApiProperty({ enum: ['APPROVED', 'REJECTED'] }) verdict!: string;
  @ApiProperty({ type: [String] }) reasons!: string[];
}
export class DecisionDto {
  @ApiProperty({ type: String, format: 'uuid' }) id!: string;
  @ApiProperty({ type: String, format: 'date-time' }) asOf!: string;
  @ApiProperty({ type: String, format: 'date-time', description: 'Close of the M5 bar judged' })
  barCloseAt!: string;
  @ApiProperty({ enum: ['SIMULATED'] }) source!: string;
  @ApiProperty({ ...contract('Decision'), selfRequired: true } as never) decision!: object;
  @ApiProperty({ ...nullable('Candidate'), description: 'The proposal selected' } as never)
  candidate!: object | null;
  @ApiProperty({ type: DecisionRunDto }) run!: DecisionRunDto;
  @ApiProperty({ type: RiskVerdictDto, nullable: true, description: 'Null until checked' })
  riskCheck!: RiskVerdictDto | null;
}
export class DecisionPageDto {
  @ApiProperty({ type: [DecisionDto] }) items!: DecisionDto[];
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) nextCursor!: string | null;
}

const pageQuery = z.strictObject({
  action: z.enum(ACTIONS).optional(),
  limit: z.coerce.number().int().min(1).max(PAGE.max).default(PAGE.default),
  cursor: z.uuid().optional(),
});

/** Read-only. A decision is advice, and no route turns one into an order. */
@ApiTags('decisions')
@ApiResponse({ status: 401, type: ErrorDto })
@Controller()
export class DecisionsController {
  private readonly store: DecisionStore;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) config: AppConfig,
  ) {
    this.store = new DecisionStore(prisma, config.market.feedId);
  }

  @Get('accounts/:id/decisions')
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiQuery({ name: 'action', enum: ACTIONS, required: false })
  @ApiQuery({ name: 'limit', type: 'integer', required: false })
  @ApiQuery({ name: 'cursor', type: String, format: 'uuid', required: false })
  @ApiResponse({ status: 200, type: DecisionPageDto })
  @ApiResponse({ status: 404, type: ErrorDto })
  @ApiResponse({ status: 422, type: ErrorDto })
  async list(
    @Param('id') id: string,
    @Query() query: unknown,
    @Req() req: AppRequest,
  ): Promise<DecisionPageDto> {
    const { action, limit, cursor } = parseInput(pageQuery, query);
    const account = await this.prisma.brokerAccount.findFirst({
      where: { id: parseInput(z.uuid(), id), ownerId: req.user!.id },
    });
    if (!account) throw new NotFoundException('Account not found');
    // A DEMO account has no feed of its own yet, and must not be shown simulated decisions.
    if (account.mode === 'DEMO') return { items: [], nextCursor: null };
    // One extra row tells whether another page exists.
    const rows = await this.store.list({
      accountId: account.id,
      limit: limit + 1,
      before: cursor,
      action,
    });
    const items = rows.slice(0, limit).map(toDto);
    return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
  }
}

const toDto = ({ run, check, ...row }: StoredDecision): DecisionDto => ({
  id: row.id,
  asOf: row.asOf.toISOString(),
  barCloseAt: row.triggerCloseAt.toISOString(),
  source: 'SIMULATED',
  decision: row.decision,
  candidate: row.candidate,
  riskCheck: check,
  run: {
    status: run.status,
    errorCode: run.errorCode,
    provider: run.provider,
    model: run.modelId,
    promptVersion: run.promptVersion,
    inputTokens: run.inputTokens,
    outputTokens: run.outputTokens,
    latencyMs: run.latencyMs,
    toolCalls: run.toolCalls.map((c) => ({
      tool: c.toolName,
      accepted: c.accepted,
      latencyMs: c.latencyMs,
    })),
  },
});
