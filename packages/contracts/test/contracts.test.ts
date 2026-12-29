import { loadFixture, type FixtureName } from '@xau/test-fixtures';
import { describe, expect, it } from 'vitest';
import { parseContract, type ContractName } from '../src/index.js';
import { compareDecimal } from '../src/semantics.js';

const make = (fixture: FixtureName, over: object = {}) => ({
  ...(loadFixture(fixture) as object),
  ...over,
});
const bar = (over: object = {}) => ({ ...(loadFixture('bars') as object[])[0], ...over });

describe('fixtures satisfy their contracts', () => {
  it.each<[ContractName, FixtureName]>([
    ['Quote', 'quote'],
    ['Instrument', 'instrument'],
    ['AccountSnapshot', 'account-simulated'],
    ['AccountSnapshot', 'account-real'],
    ['MarketSnapshot', 'market-snapshot'],
    ['MacroSnapshot', 'macro-snapshot'],
    ['Candidate', 'candidate'],
    ['Decision', 'decision'],
    ['ApprovedIntent', 'intent-open'],
  ])('%s <- %s', (contract, fixture) => {
    expect(parseContract(contract, make(fixture))).toBeTruthy();
  });
  it('Bar <- bars', () => {
    for (const b of loadFixture('bars') as unknown[]) expect(parseContract('Bar', b)).toBeTruthy();
  });
});

const run = (over: object = {}) => {
  const decision = make('decision') as { snapshotId: string };
  return {
    schemaVersion: '1.0',
    runId: 'run-1',
    snapshotId: decision.snapshotId,
    provider: 'MOCK',
    model: 'mock-rule-1',
    promptVersion: '1.0.0',
    promptHash: '0'.repeat(64),
    errorCode: null,
    decision,
    toolCalls: [],
    inputTokens: 0,
    outputTokens: 0,
    latencyMs: 1,
    ...over,
  };
};
it('accepts a run whose decision is about its own snapshot', () => {
  expect(parseContract('DecisionRun', run())).toBeTruthy();
});

describe('rejections', () => {
  it.each<[string, ContractName, object]>([
    ['LIVE mode intent', 'ApprovedIntent', make('intent-open', { mode: 'LIVE' })],
    ['unknown property', 'ApprovedIntent', make('intent-open', { leverage: '500' })],
    ['numeric price', 'Quote', make('quote', { bid: 3999.9 })],
    ['NaN price', 'Quote', make('quote', { bid: 'NaN' })],
    ['zero price', 'Quote', make('quote', { bid: '0.00' })],
    ['inverted quote', 'Quote', make('quote', { bid: '4000.20' })],
    ['locked quote', 'Quote', make('quote', { bid: '4000.10' })],
    ['non-UTC time', 'Quote', make('quote', { brokerAt: '2026-12-01T14:05:01+08:00' })],
    ['unlisted symbol', 'Quote', make('quote', { symbol: 'EURUSD' })],
    ['high below close', 'Bar', bar({ high: '3995.00' })],
    ['available before close', 'Bar', bar({ availableAt: '2026-12-01T13:54:00Z' })],
    ['look-ahead bar', 'MarketSnapshot', make('market-snapshot', { asOf: '2026-12-01T14:00:00Z' })],
    ['BLOCKED without a reason', 'MacroSnapshot', make('macro-snapshot', { riskFlag: 'BLOCKED' })],
    [
      'clear while a source is unhealthy',
      'MacroSnapshot',
      make('macro-snapshot', {
        sources: [
          {
            provider: 'a',
            healthy: false,
            lastSuccessAt: null,
            coverageFrom: null,
            coverageTo: null,
          },
        ],
      }),
    ],
    [
      'calendar look-ahead',
      'MacroSnapshot',
      make('macro-snapshot', { asOf: '2026-12-01T14:00:00Z' }),
    ],
    ['BUY stop above entry', 'Candidate', make('candidate', { stopLoss: '4010.00' })],
    ['SELL with BUY geometry', 'Candidate', make('candidate', { side: 'SELL' })],
    ['SELECT without candidate', 'Decision', make('decision', { candidateId: null })],
    ['SELECT without evidence', 'Decision', make('decision', { evidenceIds: [] })],
    [
      'WAIT with candidate',
      'Decision',
      make('decision', { action: 'WAIT', reasonCode: 'NO_SETUP' }),
    ],
    ['decision carrying a lot size', 'Decision', make('decision', { quantity: '1.00' })],
    ['run that selects despite an error', 'DecisionRun', run({ errorCode: 'TIMEOUT' })],
    ['run about another snapshot', 'DecisionRun', run({ snapshotId: 'other' })],
    ['OPEN without stop', 'ApprovedIntent', make('intent-open', { stopLoss: null })],
    ['OPEN without target', 'ApprovedIntent', make('intent-open', { takeProfit: null })],
    ['CLOSE without position', 'ApprovedIntent', make('intent-open', { operation: 'CLOSE' })],
    [
      'expiry before approval',
      'ApprovedIntent',
      make('intent-open', { expiresAt: '2026-12-01T14:05:01Z' }),
    ],
  ])('%s', (_label, contract, value) => {
    expect(() => parseContract(contract, value)).toThrow(contract);
  });

  it('accepts mirrored SELL geometry', () => {
    const sell = make('candidate', { side: 'SELL', stopLoss: '4010.00', takeProfit: '3970.00' });
    expect(parseContract('Candidate', sell).side).toBe('SELL');
  });
});

describe('compareDecimal', () => {
  it.each([
    ['0.1', '0.10', 0],
    ['4000.0000000001', '4000.0000000002', -1],
    ['-1.5', '-1.4', -1],
    ['10', '9.99', 1],
  ] as const)('%s vs %s', (a, b, expected) => expect(compareDecimal(a, b)).toBe(expected));
});

describe('analysis answers', () => {
  const at = '2026-12-01T14:05:01Z';
  const candidate = loadFixture('candidate') as Record<string, unknown> & { evidenceIds: string[] };
  const evidence = (over: object = {}) =>
    candidate.evidenceIds.map((evidenceId) => ({
      evidenceId,
      kind: 'TREND',
      timeframe: 'H1',
      barOpenAt: '2026-12-01T13:00:00Z',
      availableAt: '2026-12-01T14:00:00Z',
      price: null,
      features: ['H1.bias'],
      ...over,
    }));
  const evaluation = (over: object = {}) => ({
    strategyId: candidate['strategyId'],
    strategyVersion: candidate['strategyVersion'],
    outcome: 'CANDIDATE',
    reasons: [],
    candidates: [candidate],
    evidence: evidence(),
    ...over,
  });
  const result = (e: object = evaluation(), over: object = {}) => ({
    schemaVersion: '1.0',
    snapshotId: candidate['snapshotId'],
    asOf: at,
    featureVersion: '1.0.0',
    features: [{ name: 'H1.bias', version: '1.0.0', value: null, availableAt: at }],
    regime: 'TREND',
    evaluations: [e],
    ...over,
  });

  it('accepts a complete answer', () => {
    expect(parseContract('AnalysisResult', result())).toBeTruthy();
  });
  it.each<[string, object]>([
    ['CANDIDATE without one', result(evaluation({ candidates: [] }))],
    ['a candidate under DISABLED', result(evaluation({ outcome: 'DISABLED' }))],
    ['evidence that is not supplied', result(evaluation({ evidence: [] }))],
    [
      'evidence from the future',
      result(evaluation({ evidence: evidence({ availableAt: '2026-12-01T14:06:00Z' }) })),
    ],
    ['a candidate of another strategy', result(evaluation({ strategyId: 'other_v1' }))],
    ['a candidate of another snapshot', result(evaluation(), { snapshotId: 'other' })],
    ['an expired candidate', result(evaluation(), { asOf: '2026-12-01T15:00:00Z' })],
    [
      'a feature from the future',
      result(evaluation(), {
        features: [{ name: 'x', version: '1', value: '1.0', availableAt: '2026-12-01T14:06:00Z' }],
      }),
    ],
    [
      'inverted geometry inside an evaluation',
      result(evaluation({ candidates: [{ ...candidate, side: 'SELL' }] })),
    ],
  ])('rejects %s', (_label, input) => {
    expect(() => parseContract('AnalysisResult', input)).toThrow();
  });
});
