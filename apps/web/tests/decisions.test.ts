import { expect, it } from 'vitest';
import { decidedBy, decisionLabel, explanation, type DecisionItem } from '../app/utils/decisions';

const item = (run: object, over: object = {}) =>
  ({
    decision: { summary: 'Trend agrees.', evidenceIds: [] },
    candidate: null,
    run: { status: 'SUCCEEDED', errorCode: null, provider: 'MOCK', model: 'mock-rule-1', ...run },
    ...over,
  }) as unknown as DecisionItem;

it('says whether something was selected', () => {
  expect(decisionLabel(item({}))).toBe('Wait');
  expect(decisionLabel(item({}, { candidate: { side: 'SELL' } }))).toBe('Selected sell proposal');
});
it('explains failures in words and never hides an unknown one', () => {
  expect(explanation(item({}))).toBe('Trend agrees.');
  expect(explanation(item({ errorCode: 'TIMEOUT' }))).toBe('The model took too long.');
  expect(explanation(item({ errorCode: 'NEW_CODE' }))).toBe('NEW_CODE');
});
it('never presents the fake model, or no model, as a real one', () => {
  expect(decidedBy(item({}))).toBe('Fake model mock-rule-1');
  expect(decidedBy(item({ status: 'SKIPPED', provider: null, model: null }))).toContain('no model');
  expect(decidedBy(item({ status: 'FAILED', provider: null, model: null }))).toBe(
    'No model answer',
  );
});
