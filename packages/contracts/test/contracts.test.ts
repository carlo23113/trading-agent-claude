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
