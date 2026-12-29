import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { loadConfig } from '@xau/config';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { createApp } from './app.js';

// Uses .env.example, never .env, so the output is identical on every machine. The app is not
// initialised, so no database or Redis connection is made.
const example = parseEnv(readFileSync(new URL('../../../.env.example', import.meta.url), 'utf8'));
const config = loadConfig({
  ...example,
  SESSION_SECRET: 'openapi-generation-only'.padEnd(32, '-'),
});
const app = await createApp(config, []);
const info = new DocumentBuilder().setTitle('XAUUSD control plane').setVersion('1').build();
process.stdout.write(JSON.stringify(SwaggerModule.createDocument(app, info)));
await app.close();
