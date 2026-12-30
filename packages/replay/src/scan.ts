import {
  parseContract,
  type AnalysisRequest,
  type AnalysisResult,
  type Bar,
  type BacktestConfig,
  type Candidate,
  type DecisionRequest,
  type DecisionRun,
  type MacroSnapshot,
  type StrategyDefinition,
} from '@xau/contracts';
import {
  answerIssue,
  buildSnapshot,
  decisionIssue,
  decisionRequest,
  DURATION,
  findMissing,
  iso,
  mustWait,
  observe,
  recentExpectedOpens,
  TIMEFRAMES,
  WINDOW,
  type Observation,
  type Timeframe,
} from '@xau/trading-domain';
import { OBSERVE_AFTER, sha256, type Dataset } from './dataset.js';

/** The same service that analyses live data. A replay never talks to anything else. */
export interface ReplayApi {
  strategies(): Promise<StrategyDefinition[]>;
  analyze(request: AnalysisRequest): Promise<AnalysisResult>;
  decide(request: DecisionRequest): Promise<DecisionRun>;
}
export type Choice = { candidate: Candidate } | { wait: string };
/** One M5 close at which a strategy proposed something. */
export interface Opportunity {
  closeAt: number;
  macro: MacroSnapshot;
  candidates: Candidate[];
  /** Takes the first proposal, unless they contradict each other. */
  rule: Choice;
  model: Choice;
}
export interface Scan {
  featureVersion: string | null;
  strategies: { strategyId: string; version: string; codeHash: string }[];
  model: { provider: string; model: string; promptVersion: string; promptHash: string } | null;
  /** What each M5 close led to, by close time. */
  outcomes: Map<number, string[]>;
  opportunities: Opportunity[];
}

/** Two at a time keeps one core busy and leaves room for the live worker's own request. */
const PARALLEL = 2;
const ATTEMPTS = 3;

/**
 * Asks the strategies and the model about every M5 close, giving each only what was known then.
 * Positions and costs play no part here, so one scan serves every simulation.
 */
export async function scan(
  dataset: Dataset,
  config: BacktestConfig,
  api: ReplayApi,
  onProgress: (done: number, total: number) => void = () => undefined,
): Promise<Scan> {
  const known = await retry(() => api.strategies());
  const strategies = config.strategies.map((wanted) => {
    const found = known.find((d) => `${d.strategyId}@${d.version}` === wanted);
    if (!found) throw new Error(`Strategy ${wanted} does not exist in the analysis service`);
    return {
      strategyId: found.strategyId,
      version: found.version,
      codeHash: found.codeHash,
      enabled: true,
    };
  });
  const from = Date.parse(config.from);
  const closes = dataset.bars.M5.map((b) => Date.parse(b.closeAt)).filter((at) => at > from);
  const present = Object.fromEntries(
    TIMEFRAMES.map((tf) => [tf, new Set(dataset.bars[tf].map((b) => Date.parse(b.openAt)))]),
  ) as Record<Timeframe, Set<number>>;

  const result: Scan = {
    featureVersion: null,
    strategies: strategies.map(({ strategyId, version, codeHash }) => ({
      strategyId,
      version,
      codeHash,
    })),
    model: null,
    outcomes: new Map(),
    opportunities: [],
  };
  const visit = async (closeAt: number): Promise<void> => {
    const seen = look(dataset, config, present, closeAt);
    if (!seen) return void result.outcomes.set(closeAt, ['NO_QUOTE']);
    const { health, macro, request, bars } = seen;
    // The strategies would refuse for the same reason, so there is no need to ask.
    if (request.dataStatus !== 'FRESH' || request.entryBlocks.length > 0) {
      const reasons = health.status === 'FRESH' ? request.entryBlocks : health.reasons;
      return void result.outcomes.set(closeAt, [...reasons]);
    }
    const analysis = await retry(() => api.analyze({ ...request, strategies }));
    const issue = answerIssue({ ...request, strategies }, analysis);
    if (issue) throw new Error(`Analysis answer refused: ${issue}`);
    const reasons = analysis.evaluations.flatMap((e) => e.reasons);
    if (reasons.some((r) => r === 'CODE_CHANGED' || r === 'UNKNOWN_VERSION'))
      throw new Error('The strategy code changed during the replay');
    result.featureVersion ??= analysis.featureVersion;
    const candidates = analysis.evaluations.flatMap((e) => e.candidates);
    result.outcomes.set(closeAt, candidates.length > 0 ? ['CANDIDATE'] : reasons);
    if (candidates.length === 0) return;

    const snapshot = buildSnapshot({
      id: request.snapshotId,
      asOf: Date.parse(request.asOf),
      quote: request.quote,
      instrumentVersion: request.instrument.version,
      bars,
      health,
      analysis,
      macro,
      sha256,
    });
    const offer = { snapshot, macro, evaluations: analysis.evaluations };
    const at = Date.parse(request.asOf);
    const waiting = mustWait(offer, at);
    const model = waiting
      ? { wait: waiting[0] }
      : await ask(api, decisionRequest(offer, request.snapshotId, config.modelLimits, at), result);
    const rule = waiting ? { wait: waiting[0] } : firstCandidate(candidates);
    result.opportunities.push({ closeAt, macro, candidates, rule, model });
  };

  let next = 0;
  let done = 0;
  await Promise.all(
    Array.from({ length: PARALLEL }, async () => {
      for (let at = closes[next++]; at !== undefined; at = closes[next++]) {
        await visit(at);
        onProgress(++done, closes.length);
      }
    }),
  );
  result.opportunities.sort((a, b) => a.closeAt - b.closeAt);
  return result;
}

/** What the live worker would have seen just after this close, or null without a quote. */
export function look(
  dataset: Dataset,
  config: Pick<BacktestConfig, 'marketLimits' | 'calendarLimits'>,
  present: Record<Timeframe, ReadonlySet<number>>,
  closeAt: number,
): (Observation & { bars: Record<Timeframe, Bar[]> }) | null {
  const asOf = closeAt + OBSERVE_AFTER;
  const quote = dataset.quote(closeAt, OBSERVE_AFTER);
  if (!quote) return null;
  const bars = Object.fromEntries(
    TIMEFRAMES.map((tf) => {
      const first = recentExpectedOpens(tf, asOf, WINDOW[tf])[0]!;
      return [tf, between(dataset.bars[tf], first, asOf - DURATION[tf], asOf)];
    }),
  ) as Record<Timeframe, Bar[]>;
  const observation = observe({
    snapshotId: `replay-${iso(closeAt)}`,
    macroId: `replay-macro-${iso(closeAt)}`,
    asOf,
    quote,
    instrument: dataset.instrument,
    bars,
    // Later bars are in the set too, but only opens expected by now are looked up in it.
    missing: findMissing((tf) => present[tf], asOf),
    marketLimits: config.marketLimits,
    calendar: {
      required: dataset.calendars,
      sources: dataset.calendarSources(asOf),
      events: dataset.events.filter((e) => Date.parse(e.observedAt) <= asOf),
      limits: config.calendarLimits,
    },
    sha256,
  });
  return { ...observation, bars };
}

/** Bars opening within [from, to] that had been published by `asOf`. The input is in time order. */
function between(bars: readonly Bar[], from: number, to: number, asOf: number): Bar[] {
  const at = (n: number) => Date.parse(bars[n]!.openAt);
  let [low, high] = [0, bars.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (at(middle) < from) low = middle + 1;
    else high = middle;
  }
  const found: Bar[] = [];
  for (let n = low; n < bars.length && at(n) <= to; n++)
    if (Date.parse(bars[n]!.availableAt) <= asOf) found.push(bars[n]!);
  return found;
}

export function firstCandidate(candidates: readonly Candidate[]): Choice {
  if (new Set(candidates.map((c) => c.side)).size > 1) return { wait: 'CONFLICT' };
  return { candidate: candidates[0]! };
}

/** The model's answer, judged as live. Whatever goes wrong becomes a wait. */
async function ask(api: ReplayApi, request: DecisionRequest, result: Scan): Promise<Choice> {
  let run: DecisionRun;
  try {
    run = parseContract('DecisionRun', await api.decide(request));
  } catch {
    return { wait: 'SERVICE_UNAVAILABLE' };
  }
  if (decisionIssue(request, run)) return { wait: 'ANSWER_REFUSED' };
  const { provider, model, promptVersion, promptHash } = run;
  const version = { provider, model, promptVersion, promptHash };
  if (result.model && JSON.stringify(result.model) !== JSON.stringify(version))
    throw new Error('The model or its prompt changed during the replay');
  result.model = version;
  if (run.errorCode) return { wait: run.errorCode };
  const { candidateId, reasonCode } = run.decision;
  const candidate = request.evaluations
    .flatMap((e) => e.candidates)
    .find((c) => c.candidateId === candidateId);
  return candidate ? { candidate } : { wait: reasonCode };
}

/** A hiccup must not look like a quiet market, so a call that keeps failing ends the replay. */
async function retry<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      if (attempt >= ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
    }
  }
}
