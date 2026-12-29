import type { Api } from '@xau/contracts';

type Schemas = Api.components['schemas'];
export type LatestMarket = Schemas['LatestMarketDto'];
export type MarketHealth = Schemas['MarketHealthDto'];
export type BarSeries = Schemas['BarsDto'];
export type Timeframe = BarSeries['timeframe'];
export type Zone = 'Asia/Manila' | 'UTC';

const DAY = 86_400_000;
/** Chart range per timeframe, wide enough to span a weekend and within the API's bar limit. */
export const CHART_RANGE: Record<Timeframe, number> = {
  M5: 4 * DAY,
  M15: 10 * DAY,
  H1: 30 * DAY,
  H4: 75 * DAY,
  D1: 75 * DAY,
};

const STATUS: Record<MarketHealth['status'], string> = {
  FRESH: 'Up to date',
  CLOSED: 'Market closed',
  STALE: 'Out of date',
  INCOMPLETE: 'Bars missing',
  UNAVAILABLE: 'No data',
};
const REASONS: Record<string, string> = {
  NO_QUOTE: 'No quote has been received.',
  QUOTE_STALE: 'The last quote is too old.',
  QUOTE_FROM_FUTURE: 'The quote is dated ahead of this server’s clock.',
  FEED_FAILING: 'The price feed is failing.',
  MARKET_CLOSED: 'Gold is not trading right now.',
  BAR_LATE: 'The newest bar has not arrived.',
  BAR_GAPS: 'Some past bars are missing.',
};

/** Null health means the server could not be asked, which is not the same as no data. */
export const statusLabel = (health: MarketHealth | null): string =>
  health ? STATUS[health.status] : 'Unknown';
export const reasonLabels = (health: MarketHealth | null): string[] =>
  health
    ? health.reasons.map((code) => REASONS[code] ?? code)
    : ['The control plane is not responding.'];
export const isUsable = (health: MarketHealth | null): boolean =>
  health?.status === 'FRESH' || health?.status === 'CLOSED';

export function formatInstant(at: string | number, zone: Zone, withDate = true): string {
  const date: Intl.DateTimeFormatOptions = { day: '2-digit', month: 'short' };
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
    ...(withDate ? date : {}),
  }).format(typeof at === 'number' ? at : Date.parse(at));
}

export function formatAge(ms: number | null): string {
  if (ms === null) return 'unknown';
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}
