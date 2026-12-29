import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** Not a development port, so a running `pnpm dev` cannot answer for the code under test. */
export const ANALYSIS_URL = 'http://127.0.0.1:8200';

/** Starts the real analysis service, so parity is tested against it and not a stand-in. */
export async function startAnalysis(): Promise<() => Promise<void>> {
  const { hostname, port } = new URL(ANALYSIS_URL);
  if (await healthy()) throw new Error(`Something already answers on ${ANALYSIS_URL}`);
  const args = `run --locked uvicorn app.main:app --host ${hostname} --port ${port} --log-level warning`;
  const child = spawn('uv', args.split(' '), {
    cwd: fileURLToPath(new URL('../../../../services/analysis', import.meta.url)),
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  let failure: Error | undefined;
  child.once('error', (error) => (failure = error));
  const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
  for (let attempt = 0; !(await healthy()); attempt++) {
    if (failure || child.exitCode !== null || attempt > 150) {
      child.kill();
      throw failure ?? new Error('The analysis service did not start');
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return async () => {
    child.kill('SIGTERM');
    await exited;
  };
}

const healthy = async (): Promise<boolean> =>
  fetch(`${ANALYSIS_URL}/health`).then(
    (response) => response.ok,
    () => false,
  );
