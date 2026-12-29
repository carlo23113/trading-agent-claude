import type { Bar } from '@xau/contracts';

export type Timeframe = Bar['timeframe'];

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const TIMEFRAMES = ['M5', 'M15', 'H1', 'H4', 'D1'] as const satisfies Timeframe[];
export const DURATION: Record<Timeframe, number> = {
  M5: 5 * MINUTE,
  M15: 15 * MINUTE,
  H1: HOUR,
  H4: 4 * HOUR,
  D1: DAY,
};

/** Bars align to UTC. A broker whose H4/D1 bars align to server time needs its own alignment. */
export const barOpen = (at: number, tf: Timeframe): number =>
  Math.floor(at / DURATION[tf]) * DURATION[tf];
export const iso = (at: number): string => new Date(at).toISOString();
