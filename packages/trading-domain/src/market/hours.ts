import { barOpen, DURATION, HOUR, MINUTE, type Timeframe } from './time.js';

/**
 * Spot gold trades from Sunday 18:00 to Friday 17:00 New York time with a daily break at 17:00.
 * Holidays are not modelled: a holiday shows up as missing bars, which blocks rather than guesses.
 */
const newYork = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hourCycle: 'h23',
  weekday: 'short',
  hour: '2-digit',
});
// New York is a whole number of hours from UTC, so one answer covers each UTC hour.
const cache = new Map<number, boolean>();

export function isMarketOpen(at: number): boolean {
  const slot = Math.floor(at / HOUR);
  const known = cache.get(slot);
  if (known !== undefined) return known;
  const parts = newYork.formatToParts(slot * HOUR);
  const day = parts.find((p) => p.type === 'weekday')?.value;
  const hour = Number(parts.find((p) => p.type === 'hour')?.value);
  const open =
    day === 'Sat' ? false : day === 'Sun' ? hour >= 18 : day === 'Fri' ? hour < 17 : hour !== 17;
  if (cache.size > 50_000) cache.clear();
  cache.set(slot, open);
  return open;
}

/** The given instant if the market is open then, otherwise the last instant before it closed. */
export function lastOpenInstant(at: number): number {
  if (isMarketOpen(at)) return at;
  let hour = Math.floor(at / HOUR) * HOUR;
  while (!isMarketOpen(hour)) hour -= HOUR;
  return hour + HOUR - 1;
}

/** Whether a bar opening here contains any trading, i.e. whether its absence is data loss. */
export function isBarExpected(openAt: number, tf: Timeframe): boolean {
  for (let at = openAt; at < openAt + DURATION[tf]; at += HOUR) if (isMarketOpen(at)) return true;
  return false;
}

/** Opens of the most recent `count` bars that should exist and be closed by `now`, oldest first. */
export function recentExpectedOpens(tf: Timeframe, now: number, count: number): number[] {
  const opens: number[] = [];
  for (let at = barOpen(now, tf) - DURATION[tf]; opens.length < count; at -= DURATION[tf])
    if (isBarExpected(at, tf)) opens.push(at);
  return opens.reverse();
}

/** How many M5 bars a complete bar of this timeframe is made from. */
export function expectedM5Count(openAt: number, tf: Timeframe): number {
  let count = 0;
  for (let at = openAt; at < openAt + DURATION[tf]; at += 5 * MINUTE) if (isMarketOpen(at)) count++;
  return count;
}
