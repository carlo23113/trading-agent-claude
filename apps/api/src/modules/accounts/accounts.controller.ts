import { Controller, Get, Inject, NotFoundException, Param, Req } from '@nestjs/common';
import { ApiParam, ApiProperty, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ErrorDto, parseInput, type AppRequest } from '../../common/http.js';
import { PrismaService } from '../../common/prisma.js';
import { MARKET_STATUSES, MarketService } from '../market/market.service.js';

const mask = (identifier: string): string => `••••${identifier.slice(-2)}`;

export class AccountDto {
  @ApiProperty({ type: String, format: 'uuid' }) id!: string;
  @ApiProperty({ enum: ['BACKTEST', 'PAPER', 'DEMO'] }) mode!: string;
  @ApiProperty({ type: String }) maskedAccount!: string;
}
export class AccountStatusDto {
  @ApiProperty({ type: String, format: 'uuid' }) accountId!: string;
  @ApiProperty({ enum: ['BACKTEST', 'PAPER', 'DEMO'] }) mode!: string;
  @ApiProperty({ enum: ['PAUSED', 'RUNNING', 'HALTED'] }) runState!: string;
  @ApiProperty({ type: 'integer' }) stopEpoch!: number;
  @ApiProperty({ type: String }) maskedAccount!: string;
  @ApiProperty({ type: String }) currency!: string;
  @ApiProperty({ enum: ['UNAVAILABLE'], description: 'No broker connection exists yet' })
  brokerConnectivity!: string;
  @ApiProperty({ enum: MARKET_STATUSES }) marketData!: string;
  @ApiProperty({ type: String, format: 'date-time' }) updatedAt!: string;
}

@ApiTags('accounts')
@Controller('accounts')
export class AccountsController {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(MarketService) private readonly market: MarketService,
  ) {}

  @Get()
  @ApiResponse({ status: 200, type: [AccountDto] })
  @ApiResponse({ status: 401, type: ErrorDto })
  async list(@Req() req: AppRequest): Promise<AccountDto[]> {
    const accounts = await this.prisma.brokerAccount.findMany({
      where: { ownerId: req.user!.id },
      orderBy: { createdAt: 'asc' },
    });
    return accounts.map((a) => ({
      id: a.id,
      mode: a.mode,
      maskedAccount: mask(a.accountIdentifier),
    }));
  }

  @Get(':id/status')
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiResponse({ status: 200, type: AccountStatusDto })
  @ApiResponse({ status: 401, type: ErrorDto })
  @ApiResponse({ status: 404, type: ErrorDto })
  @ApiResponse({ status: 422, type: ErrorDto })
  async status(@Param('id') id: string, @Req() req: AppRequest): Promise<AccountStatusDto> {
    const accountId = parseInput(z.uuid(), id);
    // Ownership is in the query, so another owner's account looks the same as a missing one.
    const account = await this.prisma.brokerAccount.findFirst({
      where: { id: accountId, ownerId: req.user!.id },
      include: { control: true },
    });
    if (!account?.control) throw new NotFoundException('Account not found');
    return {
      accountId: account.id,
      mode: account.mode,
      runState: account.control.status,
      stopEpoch: account.control.stopEpoch,
      maskedAccount: mask(account.accountIdentifier),
      currency: account.currency,
      brokerConnectivity: 'UNAVAILABLE',
      marketData: (await this.market.current(account.mode)).health.status,
      updatedAt: account.control.updatedAt.toISOString(),
    };
  }
}
