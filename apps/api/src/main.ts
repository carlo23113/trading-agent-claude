import { ConfigError, loadConfig } from '@xau/config';
import { existsSync } from 'node:fs';
import { createApp } from './app.js';

const envFile = new URL('../../../.env', import.meta.url);
if (existsSync(envFile)) process.loadEnvFile(envFile);

try {
  const config = loadConfig(process.env);
  const app = await createApp(config);
  await app.listen(config.apiPort, config.apiHost);
} catch (error) {
  console.error(error instanceof ConfigError ? error.message : error);
  process.exit(1);
}
