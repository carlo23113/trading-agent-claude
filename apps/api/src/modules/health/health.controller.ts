import { Controller, Get, Inject, Res } from '@nestjs/common';
import { ApiProperty, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { AppConfig } from '@xau/config';
import type { Response } from 'express';
import { PrismaService } from '../../common/prisma.js';
import { RedisService } from '../../common/redis.js';
import { APP_CONFIG } from '../../common/tokens.js';
import { Public } from '../auth/auth.guards.js';

export class HealthDto {
  @ApiProperty({ enum: ['ok'] }) status!: 'ok';
}
export class ReadinessChecksDto {
  @ApiProperty({ enum: ['up', 'down'] }) database!: 'up' | 'down';
  @ApiProperty({ enum: ['up', 'down'] }) redis!: 'up' | 'down';
  @ApiProperty({ enum: ['up', 'down'] }) analysis!: 'up' | 'down';
}
export class ReadinessDto {
  @ApiProperty({ enum: ['ready', 'degraded', 'unavailable'] })
  status!: 'ready' | 'degraded' | 'unavailable';
  @ApiProperty({ type: ReadinessChecksDto }) checks!: ReadinessChecksDto;
}
export class SystemStatusDto {
  @ApiProperty({ enum: ['BACKTEST', 'PAPER', 'DEMO'] }) requestedMode!: string;
  @ApiProperty({ enum: ['BACKTEST', 'PAPER', 'DEMO'] }) effectiveMode!: string;
  @ApiProperty({ enum: ['SIMULATED'] }) executionSource!: string;
  @ApiProperty({ type: Boolean }) startsPaused!: boolean;
  @ApiProperty({ type: Boolean }) liveCapable!: boolean;
  @ApiProperty({ type: String }) symbol!: string;
  @ApiProperty({ type: String }) displayTimezone!: string;
}

const probe = (check: Promise<unknown>): Promise<'up' | 'down'> =>
  check.then(
    () => 'up' as const,
    () => 'down' as const,
  );

@ApiTags('health')
@Public()
@Controller()
export class HealthController {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(RedisService) private readonly redis: RedisService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Get('health')
  @ApiResponse({ status: 200, type: HealthDto })
  health(): HealthDto {
    return { status: 'ok' };
  }

  @Get('ready')
  @ApiResponse({ status: 200, type: ReadinessDto })
  @ApiResponse({ status: 503, type: ReadinessDto })
  async ready(@Res({ passthrough: true }) res: Response): Promise<ReadinessDto> {
    const [database, redis, analysis] = await Promise.all([
      probe(this.prisma.$queryRaw`SELECT 1`),
      probe(this.redis.ping()),
      probe(this.analysisHealth()),
    ]);
    const usable = database === 'up' && redis === 'up';
    if (!usable) res.status(503);
    // Losing analysis only stops new proposals; the control plane itself stays usable.
    const status = !usable ? 'unavailable' : analysis === 'up' ? 'ready' : 'degraded';
    return { status, checks: { database, redis, analysis } };
  }

  @Get('system/status')
  @ApiResponse({ status: 200, type: SystemStatusDto })
  system(): SystemStatusDto {
    return {
      requestedMode: this.config.requestedMode,
      effectiveMode: this.config.effectiveMode,
      executionSource: 'SIMULATED',
      startsPaused: this.config.startPaused,
      liveCapable: this.config.liveExecutionCompiled,
      symbol: this.config.symbol,
      displayTimezone: this.config.displayTimezone,
    };
  }

  private async analysisHealth(): Promise<void> {
    const url = new URL('/health', this.config.analysis.baseUrl);
    const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
    if (!response.ok) throw new Error(`analysis returned ${response.status}`);
  }
}
