import {
  parseContract,
  type AnalysisRequest,
  type AnalysisResult,
  type DecisionRequest,
  type DecisionRun,
  type StrategyDefinition,
} from '@xau/contracts';
import type { StrategyStore } from '@xau/db';
import { answerIssue } from '@xau/trading-domain';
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
