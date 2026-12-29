import {
  parseContract,
  type Decision,
  type DecisionRequest,
  type DecisionRun,
} from '@xau/contracts';
import type { DecisionStore, Undecided } from '@xau/db';
import { entryBlocks, HOUR, MINUTE } from '@xau/trading-domain';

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
/** Too little time left to be worth asking. */
const MIN_TIME = 1000;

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
    const request = this.request(item, runId);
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

  private request({ snapshot, macro, evaluations }: Undecided, runId: string): DecisionRequest {
    const { limits, now } = this.options;
    const at = now();
    const open = evaluations.filter((e) => e.candidates.some((c) => timeLeft(c, at) > MIN_TIME));
    const left = Math.max(...open.flatMap((e) => e.candidates.map((c) => timeLeft(c, at))));
    return parseContract('DecisionRequest', {
      schemaVersion: '1.0',
      runId,
      snapshot,
      macro,
      evaluations: open,
      // Never think for longer than the proposals stay valid.
      limits: { ...limits, timeoutMs: Math.min(limits.timeoutMs, left) },
    });
  }
}

const timeLeft = (c: { expiresAt: string }, at: number): number => Date.parse(c.expiresAt) - at;
const chosen = (request: DecisionRequest, run: DecisionRun) =>
  request.evaluations
    .flatMap((e) => e.candidates)
    .find((c) => c.candidateId === run.decision.candidateId);

const wait = (
  snapshotId: string,
  reasonCode: Decision['reasonCode'],
  summary: string,
): Decision => ({
  schemaVersion: '1.0',
  action: 'WAIT',
  snapshotId,
  candidateId: null,
  evidenceIds: [],
  reasonCode,
  summary,
});

/** Why the rules alone already require waiting, which no model may be asked to reconsider. */
export function mustWait(
  { snapshot, macro, evaluations }: Undecided,
  at: number,
): [Decision['reasonCode'], string] | null {
  if (snapshot.status !== 'FRESH' || !macro)
    return ['DATA_UNAVAILABLE', 'The market data or calendar was incomplete or out of date.'];
  if (entryBlocks(macro).length > 0) return ['NEWS_RISK', 'New entries were blocked by news.'];
  const candidates = evaluations.flatMap((e) => e.candidates);
  if (candidates.length === 0) return ['NO_SETUP', 'No strategy proposed a trade.'];
  if (!candidates.some((c) => timeLeft(c, at) > MIN_TIME))
    return ['DATA_UNAVAILABLE', 'The proposals expired before they could be considered.'];
  return null;
}

/** Why a well-formed answer still cannot be the answer to this request, or null. */
export function decisionIssue(request: DecisionRequest, run: DecisionRun): string | null {
  if (run.runId !== request.runId || run.snapshotId !== request.snapshot.id)
    return 'it is for another run';
  if (run.toolCalls.some((call, n) => call.ordinal !== n)) return 'its tool calls are out of order';
  const { decision } = run;
  if (decision.action === 'WAIT') return null;
  const candidate = chosen(request, run);
  if (!candidate) return 'it selects something that was not offered';
  const known = new Set([
    ...request.evaluations.flatMap((e) => e.evidence.map((x) => x.evidenceId)),
    ...request.macro.events.map((e) => e.evidenceId),
  ]);
  if (!decision.evidenceIds.every((id) => known.has(id))) return 'it cites unknown evidence';
  if (!decision.evidenceIds.some((id) => candidate.evidenceIds.includes(id)))
    return 'it cites no evidence for its selection';
  return null;
}
