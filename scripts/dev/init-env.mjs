// Creates .env from .env.example with random local secrets. Never overwrites an existing .env.
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const secret = () => randomBytes(32).toString('base64url');
const content = readFileSync('.env.example', 'utf8')
  .replace(/^SESSION_SECRET=$/m, `SESSION_SECRET=${secret()}`)
  .replace(/^SEED_OWNER_PASSWORD=$/m, `SEED_OWNER_PASSWORD=${secret()}`);
try {
  writeFileSync('.env', content, { flag: 'wx', mode: 0o600 });
  console.log('Created .env. The local owner login is SEED_OWNER_EMAIL / SEED_OWNER_PASSWORD.');
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  console.error('.env already exists; leaving it unchanged.');
  process.exitCode = 1;
}
