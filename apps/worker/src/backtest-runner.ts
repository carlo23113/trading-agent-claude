import type { BacktestStore } from '@xau/db';
import { runBacktest, type ReplayApi } from '@xau/replay';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';

const HEARTBEAT_MS = 5000;

/** Runs one claimed backtest to its end. Any failure is recorded, never retried. */
export async function work(store: BacktestStore, api: ReplayApi, id: string): Promise<void> {
  let percent = 0;
  let lost = false;
  // On a timer rather than on progress, because building the data takes a while too.
  const heartbeat = setInterval(() => {
    store.progress(id, percent, Date.now()).then(
      (ours) => void (lost = !ours),
      () => undefined,
    );
  }, HEARTBEAT_MS);
  try {
    const result = await runBacktest(await store.config(id), api, (done, total) => {
      if (lost) throw new Error('This backtest is no longer running');
      percent = Math.min(99, Math.floor((100 * done) / total));
    });
    await store.succeed(id, { ...result, dataset: result.report.dataset }, Date.now());
  } catch (error) {
    await store.fail(id, error instanceof Error ? error.message : String(error), Date.now());
  } finally {
    clearInterval(heartbeat);
  }
}

/** Hands waiting backtests to a separate process, one at a time. */
export class BacktestRunner {
  private child: ChildProcess | null = null;

  constructor(
    private readonly options: {
      store: BacktestStore;
      codeVersion: string | null;
      now: () => number;
      start?: (id: string) => ChildProcess;
    },
  ) {}

  /** Returns when the run is over, so the next one waits its turn. */
  async tick(): Promise<void> {
    const { store, codeVersion, now, start = startProcess } = this.options;
    await store.failSilent(now());
    const id = await store.claim(now(), codeVersion);
    if (!id) return;
    this.child = start(id);
    await Promise.race([once(this.child, 'exit'), once(this.child, 'error')]).catch(
      () => undefined,
    );
    this.child = null;
    // Has an effect only if the process ended without recording a result.
    await store.fail(id, 'INTERRUPTED', now());
  }
  stop(): void {
    this.child?.kill('SIGTERM');
  }
}

const startProcess = (id: string): ChildProcess =>
  fork(new URL('./backtest-main.js', import.meta.url), [id], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
