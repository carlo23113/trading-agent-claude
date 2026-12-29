import type { Logger } from '@nestjs/common';

/** Runs a task again and again, never overlapping, until stopped. Failures are retried. */
export class Poller {
  private stopping = false;
  private wake: () => void = () => undefined;
  private loop: Promise<void> = Promise.resolve();

  constructor(
    private readonly name: string,
    private readonly task: () => Promise<void>,
    private readonly intervalMs: number,
    private readonly logger: Pick<Logger, 'log' | 'error'>,
  ) {}

  start(): void {
    this.loop = this.run();
  }
  async stop(): Promise<void> {
    this.stopping = true;
    this.wake();
    await this.loop;
  }

  private async run(): Promise<void> {
    let lastError = '';
    while (!this.stopping) {
      try {
        await this.task();
        if (lastError) this.logger.log(`${this.name} recovered`);
        lastError = '';
      } catch (error) {
        // Log a failure once, not on every attempt.
        const message = error instanceof Error ? error.message : String(error);
        if (message !== lastError) this.logger.error(`${this.name} failed: ${message}`);
        lastError = message;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.intervalMs);
        this.wake = () => (clearTimeout(timer), resolve());
        if (this.stopping) this.wake();
      });
    }
  }
}
