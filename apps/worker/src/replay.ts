import type { MarketStore } from '@xau/db';
import { isDeepStrictEqual } from 'node:util';
import type { AnalysisApi } from './analyst.js';

/**
 * Repeats a stored analysis from stored bars and compares it with what was recorded. Returns the
 * parts that differ; an empty list means exact parity.
 */
export async function replay(
  store: MarketStore,
  api: Pick<AnalysisApi, 'analyze'>,
  snapshotId: string,
): Promise<string[]> {
  const { snapshot, request, evaluations } = await store.loadAnalysis(snapshotId);
  const again = await api.analyze(request);
  const pairs = {
    featureVersion: [snapshot.featureVersion, again.featureVersion],
    features: [snapshot.features, again.features],
    regime: [snapshot.regime, again.regime],
    evaluations: [evaluations, again.evaluations],
  };
  return Object.entries(pairs).flatMap(([name, [before, after]]) =>
    isDeepStrictEqual(before, after) ? [] : [name],
  );
}
