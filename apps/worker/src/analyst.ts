import {
  parseContract,
  type AnalysisRequest,
  type AnalysisResult,
  type DecisionRequest,
  type DecisionRun,
  type StrategyDefinition,
} from '@xau/contracts';
import type { StrategyStore } from '@xau/db';
import type { DecisionApi } from './decider.js';

/** The analysis service, which only calculates. Its answers are checked, never trusted. */
export interface AnalysisApi {
  strategies(): Promise<StrategyDefinition[]>;
  analyze(request: AnalysisRequest): Promise<AnalysisResult>;
}

/** Allowed on top of the model's own limit, which the service enforces itself. */
const DECISION_OVERHEAD_MS = 2000;

export class HttpAnalysisApi implements AnalysisApi, DecisionApi {
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs: number,
  ) {}

  async strategies(): Promise<StrategyDefinition[]> {
    const body = await this.call('strategies');
    if (!Array.isArray(body)) throw new Error('Analysis returned no strategy list');
    return body.map((item) => parseContract('StrategyDefinition', item));
  }
  async analyze(request: AnalysisRequest): Promise<AnalysisResult> {
    return parseContract('AnalysisResult', await this.call('analyze', request));
  }
  async decide(request: DecisionRequest): Promise<DecisionRun> {
    const timeoutMs = request.limits.timeoutMs + DECISION_OVERHEAD_MS;
    return parseContract('DecisionRun', await this.call('decide', request, timeoutMs));
  }

  private async call(
    path: string,
    body?: AnalysisRequest | DecisionRequest,
    timeoutMs = this.timeoutMs,
  ): Promise<unknown> {
    const response = await fetch(new URL(`/internal/v1/${path}`, this.baseUrl), {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
      ...(body && {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    });
    if (!response.ok) throw new Error(`Analysis answered ${response.status} to ${path}`);
    return response.json();
  }
}

/** Decides which strategies are asked, and refuses answers that go beyond the question. */
export class Analyst {
  constructor(
    private readonly api: AnalysisApi,
    private readonly store: Pick<StrategyStore, 'sync'>,
    private readonly enabled: readonly string[],
  ) {}

  async analyze(input: Omit<AnalysisRequest, 'strategies'>): Promise<AnalysisResult> {
    const strategies = await this.store.sync(await this.api.strategies(), this.enabled);
    const request = { ...input, strategies };
    const result = await this.api.analyze(request);
    const issue = answerIssue(request, result);
    if (issue) throw new Error(`Analysis answer refused: ${issue}`);
    return result;
  }
}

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
