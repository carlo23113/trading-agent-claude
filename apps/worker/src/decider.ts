import { parseContract, type DecisionRequest, type DecisionRun } from '@xau/contracts';
import type { DecisionStore, Undecided } from '@xau/db';
import {
  chosen,
  decisionIssue,
  decisionRequest,
  HOUR,
  MINUTE,
  mustWait,
  wait,
} from '@xau/trading-domain';

/** Asks the model, through the analysis service. The answer is checked, never trusted. */
export interface DecisionApi {
  decide(request: DecisionRequest): Promise<DecisionRun>;
}

export interface DeciderOptions {
  api: DecisionApi;
  store: Pick<DecisionStore, 'undecided' | 'begin' | 'finish' | 'abandoned'>;
  limits: DecisionRequest['limits'];
  now: () => number;
  onError?: (message: string) => void;
}

/** Longer than any allowed model timeout, so a run this old has nobody waiting for it. */
const ABANDONED_AFTER = MINUTE;

/**
 * Turns each snapshot into exactly one recorded decision. The result is advice: nothing here, and
 * nothing it calls, can place an order.
 */
export class Decider {
  constructor(private readonly options: DeciderOptions) {}

  async tick(): Promise<void> {
    const { store, now } = this.options;
    for (const { runId, snapshotId } of await store.abandoned(now() - ABANDONED_AFTER))
      await store.finish(runId, {
        status: 'FAILED',
        errorCode: 'INTERRUPTED',
        decision: wait(
          snapshotId,
          'DATA_UNAVAILABLE',
          'Interrupted before an answer was recorded.',
        ),
        run: null,
        at: now(),
      });
    for (const item of await store.undecided(now() - HOUR)) await this.decide(item);
  }

  private async decide(item: Undecided): Promise<void> {
    const { store, api, now, onError } = this.options;
    const { id } = item.snapshot;
    const runId = await store.begin(id, now());
    if (runId === null) return;

    const reason = mustWait(item, now());
    if (reason) {
      const decision = wait(id, reason[0], reason[1]);
      const at = now();
      await store.finish(runId, { status: 'SKIPPED', errorCode: null, decision, run: null, at });
      return;
    }
    const request = decisionRequest(
      { ...item, macro: item.macro! },
      runId,
      this.options.limits,
      now(),
    );
    const fail = (errorCode: string, run: DecisionRun | null) =>
      store.finish(runId, {
        status: 'FAILED',
        errorCode,
        decision: wait(id, 'DATA_UNAVAILABLE', `No usable answer from the model (${errorCode}).`),
        run,
        at: now(),
      });

    let run: DecisionRun;
    try {
      run = parseContract('DecisionRun', await api.decide(request));
    } catch (error) {
      onError?.(error instanceof Error ? error.message : String(error));
      return fail('SERVICE_UNAVAILABLE', null);
    }
    const issue = decisionIssue(request, run);
    if (issue) {
      onError?.(`Decision refused: ${issue}`);
      return fail('ANSWER_REFUSED', null);
    }
    if (run.errorCode) return fail(run.errorCode, run);
    const at = now();
    // The answer may be good, but it came too late to describe the market.
    if (run.decision.action === 'SELECT' && Date.parse(chosen(request, run)!.expiresAt) <= at)
      return fail('EXPIRED', run);
    await store.finish(runId, {
      status: 'SUCCEEDED',
      errorCode: null,
      decision: run.decision,
      run,
      at,
    });
  }
}
