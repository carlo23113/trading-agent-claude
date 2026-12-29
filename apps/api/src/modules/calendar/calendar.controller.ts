import { Controller, Get, Inject, Query } from '@nestjs/common';
import { ApiProperty, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { AppConfig } from '@xau/config';
import type { EconomicEvent, MacroSnapshot } from '@xau/contracts';
import { CalendarStore } from '@xau/db';
import {
  assessMacro,
  assessMarket,
  DAY,
  isSettled,
  simulatedCalendarIds,
} from '@xau/trading-domain';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { contract } from '../../common/contract-schema.js';
import { ErrorDto, parseInput } from '../../common/http.js';
import { PrismaService } from '../../common/prisma.js';
import { APP_CONFIG } from '../../common/tokens.js';
import { MarketService } from '../market/market.service.js';

const MAX_DAYS = 100;

export class CalendarEntryDto {
  @ApiProperty({
    type: 'array',
    items: contract('EconomicEvent') as never,
    description: 'Every version this provider gave, oldest first',
  })
  versions!: object[];
}
export class CalendarDto {
  @ApiProperty({ enum: ['SIMULATED'] }) source!: string;
  @ApiProperty({ type: [CalendarEntryDto] }) items!: CalendarEntryDto[];
}

const instant = z.iso.datetime().transform((v) => Date.parse(v));
const rangeQuery = z
  .strictObject({ from: instant, to: instant })
  .refine((q) => q.from < q.to, { path: ['to'], message: 'must be after from' })
  .refine((q) => q.to - q.from <= MAX_DAYS * DAY, {
    path: ['from'],
    message: `the range must not exceed ${MAX_DAYS} days`,
  });

@ApiTags('calendar')
@ApiResponse({ status: 401, type: ErrorDto })
@Controller('calendar')
export class CalendarController {
  private readonly store: CalendarStore;
  private readonly required: readonly string[];

  constructor(
    @Inject(PrismaService) prisma: PrismaService,
    @Inject(MarketService) private readonly market: MarketService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {
    this.store = new CalendarStore(prisma);
    this.required = simulatedCalendarIds(config.market.simulatorSeed);
  }

  @Get()
  @ApiQuery({ name: 'from', type: String, format: 'date-time' })
  @ApiQuery({ name: 'to', type: String, format: 'date-time' })
  @ApiResponse({ status: 200, type: CalendarDto })
  @ApiResponse({ status: 422, type: ErrorDto })
  async list(@Query() query: unknown): Promise<CalendarDto> {
    const { from, to } = parseInput(rangeQuery, query);
    const events = new Map<string, EconomicEvent[]>();
    for (const e of await this.store.versions(this.required, Date.now())) {
      const key = `${e.provider}/${e.providerEventId}`;
      events.set(key, [...(events.get(key) ?? []), e]);
    }
    const at = (versions: EconomicEvent[]) => Date.parse(versions.at(-1)!.scheduledAt);
    const items = [...events.values()]
      .filter((versions) => at(versions) >= from && at(versions) < to)
      .sort((a, b) => at(a) - at(b))
      .map((versions) => ({ versions }));
    return { source: 'SIMULATED', items };
  }

  /** Judged now, not read from the last snapshot, so a dead worker shows as a block. */
  @Get('status')
  @ApiResponse({ status: 200, schema: contract('MacroSnapshot') as never })
  async status(): Promise<MacroSnapshot> {
    const now = Date.now();
    const { limits } = this.config.calendar;
    const [sources, events, recent] = await Promise.all([
      this.store.sources(this.required),
      this.store.versions(this.required, now),
      this.market.recent(now),
    ]);
    // Only the quote and newest bar matter here; gaps in older history are judged elsewhere.
    const health = assessMarket({
      now,
      quote: recent.quote,
      feedFailing: false,
      missing: { M5: [], M15: [], H1: [], H4: [], D1: [] },
      limits: this.config.market.limits,
    });
    return assessMacro({
      id: randomUUID(),
      asOf: now,
      required: this.required,
      sources,
      events,
      settled: isSettled(recent.m5, recent.quote, health, limits),
      limits,
      sha256: (text) => createHash('sha256').update(text).digest('hex'),
    });
  }
}
