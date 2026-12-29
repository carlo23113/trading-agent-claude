import { expect, it } from 'vitest';
import { fixtureNames, loadFixture } from '../src/index.js';

it.each(fixtureNames)('%s loads and returns an isolated copy', (name) => {
  expect(loadFixture(name)).toEqual(loadFixture(name));
  expect(loadFixture(name)).not.toBe(loadFixture(name));
});
