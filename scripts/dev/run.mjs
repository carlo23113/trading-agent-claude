// Development runner: builds shared packages, then runs web, API, worker and analysis together.
import { execFileSync, spawn } from 'node:child_process';

execFileSync('pnpm', ['build:libs'], { stdio: 'inherit' });
const uvicorn = 'run --locked uvicorn app.main:app --host 127.0.0.1 --port 8000 --reload';
const children = [
  ['pnpm', ['--filter', '@xau/api', 'build:watch']],
  ['pnpm', ['--filter', '@xau/api', 'dev']],
  ['pnpm', ['--filter', '@xau/worker', 'build:watch']],
  ['pnpm', ['--filter', '@xau/worker', 'dev']],
  ['pnpm', ['--filter', '@xau/web', 'dev']],
  ['uv', uvicorn.split(' '), 'services/analysis'],
].map(([command, args, cwd]) => spawn(command, args, { stdio: 'inherit', cwd }));

let stopping = false;
const stop = (code) => {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  for (const child of children) child.kill('SIGTERM');
};
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
for (const child of children) {
  child.on('error', (error) => (console.error(error.message), stop(1)));
  // One process dying takes the rest down, so a half-running stack is never mistaken for healthy.
  child.on('exit', (code) => stop(code ?? 1));
}
