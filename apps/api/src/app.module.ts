import { Module, type DynamicModule } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import type { AppConfig } from '@xau/config';
import { ErrorFilter } from './common/http.js';
import { PrismaService } from './common/prisma.js';
import { RedisService } from './common/redis.js';
import { APP_CONFIG } from './common/tokens.js';
import { AccountsController } from './modules/accounts/accounts.controller.js';
import { AuditService } from './modules/audit/audit.service.js';
import { AuthController } from './modules/auth/auth.controller.js';
import { AuthGuard, OriginGuard } from './modules/auth/auth.guards.js';
import { AuthService } from './modules/auth/auth.service.js';
import { MfaService } from './modules/auth/mfa.service.js';
import { StartupPauseService } from './modules/controls/startup-pause.service.js';
import { BacktestsController } from './modules/backtests/backtests.controller.js';
import { CalendarController } from './modules/calendar/calendar.controller.js';
import { HealthController } from './modules/health/health.controller.js';
import { MarketController } from './modules/market/market.controller.js';
import { MarketService } from './modules/market/market.service.js';
import { DecisionsController } from './modules/decisions/decisions.controller.js';
import { TradingController } from './modules/trading/trading.controller.js';
import { StrategiesController } from './modules/strategies/strategies.controller.js';

@Module({})
export class AppModule {
  static register(config: AppConfig): DynamicModule {
    return {
      module: AppModule,
      imports: [ThrottlerModule.forRoot([{ limit: 240, ttl: 60_000 }])],
      controllers: [
        HealthController,
        AuthController,
        AccountsController,
        MarketController,
        CalendarController,
        StrategiesController,
        DecisionsController,
        TradingController,
        BacktestsController,
      ],
      providers: [
        { provide: APP_CONFIG, useValue: config },
        PrismaService,
        RedisService,
        AuditService,
        AuthService,
        MfaService,
        StartupPauseService,
        MarketService,
        { provide: APP_FILTER, useClass: ErrorFilter },
        // Order matters: throttle, then origin, then session and role.
        { provide: APP_GUARD, useClass: ThrottlerGuard },
        { provide: APP_GUARD, useClass: OriginGuard },
        { provide: APP_GUARD, useClass: AuthGuard },
      ],
    };
  }
}
