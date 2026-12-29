import type { MarketStore } from '@xau/db';
import { isDeepStrictEqual } from 'node:util';
import type { AnalysisApi } from './analyst.js';

/** The code that made the recording is gone, so there is nothing to compare it with. */
export const OTHER_CODE = 'recorded by other code';

/**
 * Repeats a stored analysis from stored bars and compares it with what was recorded. Returns the
 * parts that differ; an empty list means exact parity. OTHER_CODE means it could not be compared.
 */
export async function replay(
  store: MarketStore,
  api: AnalysisApi,
  snapshotId: string,
): Promise<string[]> {
  const { snapshot, request, evaluations } = await store.loadAnalysis(snapshotId);
  const current = new Set((await api.strategies()).map((d) => `${d.version} ${d.codeHash}`));
  if (request.strategies.some((s) => !current.has(`${s.version} ${s.codeHash}`)))
    return [OTHER_CODE];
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
