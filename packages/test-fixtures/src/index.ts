import { readFileSync } from 'node:fs';

export const fixtureNames = [
  'quote',
  'bars',
  'instrument',
  'account-simulated',
  'account-real',
  'market-snapshot',
  'macro-snapshot',
  'candidate',
  'decision',
  'intent-open',
] as const;
export type FixtureName = (typeof fixtureNames)[number];

/**
 * Synthetic data, freshly parsed per call so tests cannot leak mutations.
 * Untyped on purpose: consumers must put it through parseContract like any other input.
 */
export function loadFixture(name: FixtureName): unknown {
  return JSON.parse(readFileSync(new URL(`../data/${name}.json`, import.meta.url), 'utf8'));
}
