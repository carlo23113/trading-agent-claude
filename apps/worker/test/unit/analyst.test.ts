import type { AnalysisRequest, AnalysisResult } from '@xau/contracts';
import { loadFixture } from '@xau/test-fixtures';
import { expect, it } from 'vitest';
import { answerIssue } from '../../src/analyst.js';

const asOf = '2026-12-01T14:05:01Z';
const id = { strategyId: 's', version: '1.0.0', codeHash: '0'.repeat(64) };
const request = (over: object = {}, enabled = true) =>
  ({
    snapshotId: 'a',
    asOf,
    dataStatus: 'FRESH',
    entryBlocks: [],
    strategies: [{ ...id, enabled }],
    ...over,
  }) as unknown as AnalysisRequest;
const evaluation = (over: object = {}) => ({
  strategyId: 's',
  strategyVersion: '1.0.0',
  outcome: 'CANDIDATE',
  reasons: [],
  candidates: [loadFixture('candidate')],
  evidence: [],
  ...over,
});
const result = (over: object = {}, ...evaluations: object[]) =>
  ({
    snapshotId: 'a',
    asOf,
    evaluations: evaluations.length > 0 ? evaluations : [evaluation()],
    ...over,
  }) as unknown as AnalysisResult;

it('accepts an answer to the question that was asked', () => {
  expect(answerIssue(request(), result())).toBeNull();
  expect(
    answerIssue(request({}, false), result({}, evaluation({ outcome: 'DISABLED' }))),
  ).toBeNull();
});
it.each<[string, AnalysisRequest, AnalysisResult, RegExp]>([
  ['another snapshot', request(), result({ snapshotId: 'b' }), /another snapshot/],
  ['another time', request(), result({ asOf: '2026-12-01T14:10:01Z' }), /another snapshot/],
  ['an unrequested strategy', request(), result({}, evaluation(), evaluation()), /exactly/],
  ['another version', request(), result({}, evaluation({ strategyVersion: '2.0.0' })), /exactly/],
  ['a proposal from a disabled strategy', request({}, false), result(), /switch/],
  [
    'a proposal during a blackout',
    request({ entryBlocks: ['NEWS_BLACKOUT'] }),
    result(),
    /blocked/,
  ],
  ['a proposal on stale data', request({ dataStatus: 'NOT_FRESH' }), result(), /not fresh/],
])('refuses %s', (_label, asked, answer, message) => {
  expect(answerIssue(asked, answer)).toMatch(message);
});
