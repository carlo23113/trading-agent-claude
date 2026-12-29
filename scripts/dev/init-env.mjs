// Creates .env from .env.example with random local secrets. If .env exists, only settings it lacks
// are appended; existing lines are never changed.
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

const secret = () => randomBytes(32).toString('base64url');
const example = readFileSync('.env.example', 'utf8')
  .replace(/^SESSION_SECRET=$/m, `SESSION_SECRET=${secret()}`)
  .replace(/^SEED_OWNER_PASSWORD=$/m, `SEED_OWNER_PASSWORD=${secret()}`);

if (!existsSync('.env')) {
  writeFileSync('.env', example, { flag: 'wx', mode: 0o600 });
  console.log('Created .env. The local owner login is SEED_OWNER_EMAIL / SEED_OWNER_PASSWORD.');
} else {
  const current = parseEnv(readFileSync('.env', 'utf8'));
  const missing = example.split('\n').filter((line) => {
    const key = /^([A-Z0-9_]+)=/.exec(line)?.[1];
    return key && !(key in current);
  });
  if (missing.length > 0) appendFileSync('.env', `\n${missing.join('\n')}\n`);
  const names = missing.map((line) => line.split('=')[0]).join(', ');
  console.log(missing.length > 0 ? `Added to .env: ${names}` : '.env already has every setting.');
}
