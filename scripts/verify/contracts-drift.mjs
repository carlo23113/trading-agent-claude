// Fails if committed generated code differs from what the schemas and API produce now.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const files = [
  'packages/contracts/src/generated/types.ts',
  'packages/contracts/src/generated/schemas.ts',
  'packages/contracts/src/generated/api.ts',
  'services/analysis/app/models/contracts.py',
  'services/mt5-bridge/app/models/contracts.py',
  'docs/api/openapi.json',
];
const dir = mkdtempSync(join(tmpdir(), 'xau-contracts-'));
try {
  execFileSync('node', ['scripts/dev/generate-contracts.mjs', dir], { stdio: 'inherit' });
  const stale = files.filter((f) => readFileSync(f, 'utf8') !== readFileSync(join(dir, f), 'utf8'));
  if (stale.length > 0) {
    console.error(`Stale generated files:\n  ${stale.join('\n  ')}\nRun: pnpm contracts:generate`);
    process.exitCode = 1;
  } else console.log('Generated contracts are up to date.');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
