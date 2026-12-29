import type { Bar } from '@xau/contracts';
import { Decimal } from 'decimal.js';
import { expectedM5Count } from './hours.js';
import { barOpen, DURATION, iso, type Timeframe } from './time.js';

/**
 * Builds higher-timeframe bars from closed M5 bars. A bar is produced only if every M5 bar the
 * market calendar expects is present, so a gap below stays a gap above.
 */
export function aggregateBars(m5: readonly Bar[], tf: Exclude<Timeframe, 'M5'>): Bar[] {
  const groups = new Map<number, Bar[]>();
  for (const bar of m5) {
    if (bar.timeframe !== 'M5' || !bar.closed) throw new Error('Only closed M5 bars aggregate');
    const key = barOpen(Date.parse(bar.openAt), tf);
    const group = groups.get(key);
    if (group) group.push(bar);
    else groups.set(key, [bar]);
  }
  return [...groups]
    .sort(([a], [b]) => a - b)
    .flatMap(([openAt, group]) => {
      if (group.length !== expectedM5Count(openAt, tf)) return [];
      const sorted = group.toSorted((a, b) => Date.parse(a.openAt) - Date.parse(b.openAt));
      const [first, last] = [sorted[0]!, sorted.at(-1)!];
      const closeAt = openAt + DURATION[tf];
      return [
        {
          ...first,
          timeframe: tf,
          openAt: iso(openAt),
          closeAt: iso(closeAt),
          availableAt: iso(Math.max(closeAt, ...sorted.map((b) => Date.parse(b.availableAt)))),
          high: sorted.reduce((h, b) => (new Decimal(b.high).gt(h) ? b.high : h), first.high),
          low: sorted.reduce((l, b) => (new Decimal(b.low).lt(l) ? b.low : l), first.low),
          close: last.close,
          tickVolume: sorted.reduce((sum, b) => sum + b.tickVolume, 0),
          spreadPoints: Math.max(...sorted.map((b) => b.spreadPoints)),
        },
      ];
    });
}
