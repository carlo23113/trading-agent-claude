import { Controller, Get, Inject, NotFoundException, Query, Req } from '@nestjs/common';
import { ApiProperty, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { schemas } from '@xau/contracts';
import { DURATION, iso, TIMEFRAMES } from '@xau/trading-domain';
import { z } from 'zod';
import { ErrorDto, parseInput, type AppRequest } from '../../common/http.js';
import { PrismaService } from '../../common/prisma.js';
import { MARKET_STATUSES, MarketService } from './market.service.js';

export const MAX_BARS = 2000;

/** Shared contract as an OpenAPI schema, so the client type cannot drift from the contract. */
const contract = (name: keyof typeof schemas): object =>
  Object.fromEntries(
    Object.entries(schemas[name]).filter(([key]) => !['$schema', '$id', 'title'].includes(key)),
  );
const nullable = (name: keyof typeof schemas): object => ({
  anyOf: [contract(name), { type: 'null' }],
});
const missingBars = {
  type: 'object',
  additionalProperties: false,
  required: [...TIMEFRAMES],
  properties: Object.fromEntries(TIMEFRAMES.map((tf) => [tf, { type: 'integer' }])),
};

export class MarketHealthDto {
  @ApiProperty({ enum: MARKET_STATUSES }) status!: string;
  @ApiProperty({ type: [String] }) reasons!: string[];
  @ApiProperty({ type: Boolean }) marketOpen!: boolean;
  @ApiProperty({ type: 'integer', nullable: true }) quoteAgeMs!: number | null;
  @ApiProperty(missingBars as never) missingBars!: Record<string, number>;
}
export class LatestMarketDto {
  @ApiProperty({ type: String, format: 'uuid' }) accountId!: string;
  @ApiProperty({ type: String, format: 'date-time' }) servedAt!: string;
  @ApiProperty({ type: MarketHealthDto }) health!: MarketHealthDto;
  @ApiProperty(nullable('Instrument') as never) instrument!: object | null;
  @ApiProperty(nullable('Quote') as never) quote!: object | null;
  @ApiProperty(nullable('MarketSnapshot') as never) snapshot!: object | null;
}
export class BarsDto {
  @ApiProperty({ enum: ['XAUUSD'] }) symbol!: string;
  @ApiProperty({ enum: TIMEFRAMES }) timeframe!: string;
  @ApiProperty({ enum: ['SIMULATED'] }) source!: string;
  @ApiProperty({ type: 'array', items: contract('Bar') as never }) bars!: object[];
  @ApiProperty({
    type: [String],
    description:
      'Opens of closed bars that should exist but do not. Closed-market time is excluded.',
  })
  missing!: string[];
}

const instant = z.iso.datetime().transform((v) => Date.parse(v));
const barsQuery = z
  .strictObject({
    symbol: z.literal('XAUUSD'),
    tf: z.enum(TIMEFRAMES),
    from: instant,
    to: instant,
  })
  .refine((q) => q.from < q.to, { path: ['to'], message: 'must be after from' })
  .refine((q) => (q.to - q.from) / DURATION[q.tf] <= MAX_BARS, {
    path: ['from'],
    message: `the range must not exceed ${MAX_BARS} bars`,
  });

@ApiTags('market')
@ApiResponse({ status: 401, type: ErrorDto })
@ApiResponse({ status: 422, type: ErrorDto })
@Controller('market')
export class MarketController {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(MarketService) private readonly market: MarketService,
  ) {}

  @Get('bars')
  @ApiQuery({ name: 'symbol', enum: ['XAUUSD'] })
  @ApiQuery({ name: 'tf', enum: TIMEFRAMES })
  @ApiQuery({ name: 'from', type: String, format: 'date-time' })
  @ApiQuery({ name: 'to', type: String, format: 'date-time' })
  @ApiResponse({ status: 200, type: BarsDto })
  async bars(@Query() query: unknown): Promise<BarsDto> {
    const { symbol, tf, from, to } = parseInput(barsQuery, query);
    const { bars, missing } = await this.market.bars(tf, from, to);
    const { source } = this.market;
    return { symbol, timeframe: tf, source, bars, missing: missing.map(iso) };
  }

  @Get('snapshot/latest')
  @ApiQuery({ name: 'accountId', type: String, format: 'uuid' })
  @ApiResponse({ status: 200, type: LatestMarketDto })
  @ApiResponse({ status: 404, type: ErrorDto })
  async latest(
    @Query('accountId') input: unknown,
    @Req() req: AppRequest,
  ): Promise<LatestMarketDto> {
    const id = parseInput(z.uuid(), input);
    const account = await this.prisma.brokerAccount.findFirst({
      where: { id, ownerId: req.user!.id },
    });
    if (!account) throw new NotFoundException('Account not found');
    const current = await this.market.current(account.mode);
    return { accountId: id, servedAt: iso(Date.now()), ...current };
  }
}
