// Runs one task across the Python services in parallel: node scripts/verify/py.mjs <task>
import { spawn } from 'node:child_process';

const tasks = {
  lint: [
    ['ruff', 'check', '.'],
    ['ruff', 'format', '--check', '.'],
  ],
  format: [
    ['ruff', 'check', '--fix', '.'],
    ['ruff', 'format', '.'],
  ],
  typecheck: [['mypy', 'app', 'tests']],
  test: [['pytest', '-q']],
};
const commands = tasks[process.argv[2]];
if (!commands) throw new Error(`Usage: py.mjs ${Object.keys(tasks).join('|')}`);

const run = (service, args) =>
  new Promise((resolve) => {
    let output = '';
    const child = spawn('uv', ['run', '--locked', ...args], { cwd: `services/${service}` });
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    child.on('error', (e) =>
      resolve({
        code: 1,
        output: e.code === 'ENOENT' ? 'uv is not installed: https://docs.astral.sh/uv/' : String(e),
      }),
    );
    child.on('close', (code) => resolve({ code: code ?? 1, output }));
  });

const results = await Promise.all(
  ['analysis', 'mt5-bridge'].map(async (service) => {
    for (const args of commands) {
      const { code, output } = await run(service, args);
      console.log(`[${service}] ${args.join(' ')}\n${output.trim()}`);
      if (code !== 0) return code;
    }
    return 0;
  }),
);
process.exitCode = results.some((code) => code !== 0) ? 1 : 0;
