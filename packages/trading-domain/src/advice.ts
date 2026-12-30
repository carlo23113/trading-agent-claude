import {
  parseContract,
  type AnalysisRequest,
  type AnalysisResult,
  type Decision,
  type DecisionRequest,
  type DecisionRun,
  type MacroSnapshot,
  type MarketSnapshot,
  type StrategyEvaluation,
} from '@xau/contracts';
import { entryBlocks } from './macro/index.js';

/** What a chooser is offered. Null macro means the calendar state was not recorded. */
export interface Offer {
  snapshot: MarketSnapshot;
  macro: MacroSnapshot | null;
  evaluations: StrategyEvaluation[];
}
/** Too little time left to be worth asking. */
const MIN_TIME = 1000;

/** Why a well-formed answer still cannot be the answer to this request, or null. */
export function answerIssue(request: AnalysisRequest, result: AnalysisResult): string | null {
  if (result.snapshotId !== request.snapshotId || result.asOf !== request.asOf)
    return 'it is for another snapshot';
  if (result.evaluations.length !== request.strategies.length)
    return 'it does not cover exactly the strategies asked for';
  for (const [n, asked] of request.strategies.entries()) {
    const got = result.evaluations[n]!;
    if (got.strategyId !== asked.strategyId || got.strategyVersion !== asked.version)
      return 'it does not cover exactly the strategies asked for';
    if ((got.outcome === 'DISABLED') === asked.enabled)
      return `${asked.strategyId} was answered as if its switch were different`;
    if (got.outcome === 'CANDIDATE' && request.dataStatus !== 'FRESH')
      return `${asked.strategyId} proposed a trade on data that is not fresh`;
    if (got.outcome === 'CANDIDATE' && request.entryBlocks.length > 0)
      return `${asked.strategyId} proposed a trade while entries are blocked`;
  }
  return null;
}

const timeLeft = (c: { expiresAt: string }, at: number): number => Date.parse(c.expiresAt) - at;
export const chosen = (request: DecisionRequest, run: DecisionRun) =>
  request.evaluations
    .flatMap((e) => e.candidates)
    .find((c) => c.candidateId === run.decision.candidateId);

export const wait = (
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

/** Frames the question for a model: only proposals that are still valid, and no longer than that. */
export function decisionRequest(
  { snapshot, macro, evaluations }: Offer & { macro: MacroSnapshot },
  runId: string,
  limits: DecisionRequest['limits'],
  at: number,
): DecisionRequest {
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

/** Why the rules alone already require waiting, which no model may be asked to reconsider. */
export function mustWait(
  { snapshot, macro, evaluations }: Offer,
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
