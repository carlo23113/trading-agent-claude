import 'reflect-metadata';
import { ConsoleLogger, type LogLevel } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { AppConfig } from '@xau/config';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { AppModule } from './app.module.js';
import { correlation } from './common/http.js';

export async function createApp(
  config: AppConfig,
  logLevels: LogLevel[] = ['log', 'warn', 'error', 'fatal'],
): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.register(config), {
    logger: new ConsoleLogger({ json: true, logLevels }),
    bodyParser: false,
    abortOnError: false,
  });
  app.setGlobalPrefix('api/v1');
  app.use(correlation);
  app.use(helmet());
  app.useBodyParser('json', { limit: '32kb' });
  app.use(cookieParser());
  app.enableCors({ origin: config.webOrigin, credentials: true });
  app.enableShutdownHooks();
  return app;
}
