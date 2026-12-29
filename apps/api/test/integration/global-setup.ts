import { execFileSync } from 'node:child_process';
import { testDatabaseUrl } from './env.js';

export default function setup(): void {
  execFileSync('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
    stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, DATABASE_URL: testDatabaseUrl },
  });
}
