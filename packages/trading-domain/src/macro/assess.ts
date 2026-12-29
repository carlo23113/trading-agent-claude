import {
  parseContract,
  type Bar,
  type EconomicEvent,
  type MacroSnapshot,
  type Quote,
} from '@xau/contracts';
import { Decimal } from 'decimal.js';
import type { MarketHealth } from '../market/health.js';
import { DAY, HOUR, iso } from '../market/time.js';
import { isReleased, RELEASE_GRACE } from './provider.js';

export type MacroReason =
  | 'CALENDAR_UNAVAILABLE'
  | 'CALENDAR_STALE'
  | 'CALENDAR_COVERAGE_GAP'
  | 'SOURCES_DISAGREE'
  | 'NEWS_BLACKOUT'
  | 'RELEASE_OVERDUE'
  | 'UNEXPECTED_EVENT'
  | 'POST_RELEASE_UNSTABLE';

export interface MacroLimits {
  maxAgeMs: number;
  /** How far ahead, and back, every source must cover. */
  coverageMs: number;
  beforeMs: number;
  afterMs: number;
  /** How long after a blackout an unsettled market can extend it. */
  settleMs: number;
  /** Newest M5 range against the usual one, and spread against the usual M5 range. */
  maxRangeRatio: number;
  maxSpreadRatio: number;
}
export interface CalendarSourceState {
  provider: string;
  /** First successful poll. Anything first seen then was not necessarily new. */
  trackedSince: string | null;
  lastSuccessAt: string | null;
  coverageFrom: string | null;
  coverageTo: string | null;
}

/** A disagreement or surprise announcement matters when the event is this close. */
const NEAR = DAY;
const ELEVATED = 2 * HOUR;
/** After this long, a release that never came no longer blocks. */
const OVERDUE_LIMIT = 3 * DAY;
const FACTS = { past: 2 * DAY, ahead: 7 * DAY, max: 100 };
const HISTORY = { min: 8, max: 24 };
const USUAL_BARS = 48;
const COMPARED = ['scheduledAt', 'units', 'forecast', 'previous', 'actual'] as const;

interface Window {
  from: number;
  to: number;
}
/** The same release as seen by every provider: versions oldest first. */
interface Release {
  key: string;
  byProvider: Map<string, EconomicEvent[]>;
  latest: EconomicEvent[];
  conflicts: string[];
}

const ms = (at: string): number => Date.parse(at);
const blocks = (r: Release): boolean =>
  r.latest.some((e) => e.impact === 'HIGH' && e.currency === 'USD');

/**
 * Whether the market has settled, judged on closed bars. False when it cannot be judged, because
 * this only ever extends a blackout.
 */
export function isSettled(
  m5: readonly Bar[],
  quote: Quote | null,
  health: Pick<MarketHealth, 'status'>,
  limits: Pick<MacroLimits, 'maxRangeRatio' | 'maxSpreadRatio'>,
): boolean {
  const ranges = m5.slice(-USUAL_BARS - 1).map((b) => Number(b.high) - Number(b.low));
  const newest = ranges.pop();
  if (health.status !== 'FRESH' || !quote || newest === undefined || ranges.length < USUAL_BARS)
    return false;
  const usual = ranges.sort((a, b) => a - b)[USUAL_BARS / 2]!;
  const spread = Number(quote.ask) - Number(quote.bid);
  return newest <= usual * limits.maxRangeRatio && spread <= usual * limits.maxSpreadRatio;
}

/**
 * Decides whether news blocks new entries at `asOf`. Uses only versions observed by then, so a
 * replay reaches the same answer. Every doubt blocks.
 */
export function assessMacro(input: {
  id: string;
  asOf: number;
  /** Every one of these must be healthy. */
  required: readonly string[];
  sources: readonly CalendarSourceState[];
  events: readonly EconomicEvent[];
  settled: boolean;
  limits: MacroLimits;
  sha256: (text: string) => string;
}): MacroSnapshot {
  const { asOf, required, limits } = input;
  if (required.length === 0) throw new Error('At least one calendar source is required');
  const reasons = new Set<MacroReason>();

  const states = required.map(
    (provider) =>
      input.sources.find((s) => s.provider === provider) ?? {
        provider,
        trackedSince: null,
        lastSuccessAt: null,
        coverageFrom: null,
        coverageTo: null,
      },
  );
  const sources = states.map(({ provider, lastSuccessAt, coverageFrom, coverageTo }) => {
    const problem = sourceProblem({ lastSuccessAt, coverageFrom, coverageTo }, asOf, limits);
    if (problem) reasons.add(problem);
    return { provider, healthy: !problem, lastSuccessAt, coverageFrom, coverageTo };
  });

  const known = input.events.filter(
    (e) => required.includes(e.provider) && ms(e.observedAt) <= asOf,
  );
  const releases = groupReleases(known, states);
  const windows: Window[] = [];
  for (const release of releases.filter(blocks)) {
    const near = release.latest.some((e) => Math.abs(ms(e.scheduledAt) - asOf) <= NEAR);
    if (release.conflicts.length > 0 && near) reasons.add('SOURCES_DISAGREE');

    for (const [provider, versions] of release.byProvider) {
      const last = versions.at(-1)!;
      const own = scheduleWindows(versions, limits);
      windows.push(...own);
      if (last.status === 'CANCELLED') continue;
      const late = asOf - ms(last.scheduledAt);
      if (!isReleased(last) && late >= RELEASE_GRACE && late < OVERDUE_LIMIT) {
        reasons.add('RELEASE_OVERDUE');
      }
      const since = states.find((s) => s.provider === provider)?.trackedSince;
      const seen = ms(versions[0]!.observedAt);
      const short = ms(versions[0]!.scheduledAt) - seen < NEAR;
      const end = Math.max(...own.map((w) => w.to));
      if (since && seen > ms(since) && short && asOf < end) {
        reasons.add('UNEXPECTED_EVENT');
        windows.push({ from: seen, to: end });
      }
    }
  }

  const merged = mergeWindows(windows);
  const current = merged.find((w) => w.from <= asOf && asOf < w.to);
  if (current) reasons.add('NEWS_BLACKOUT');
  const ended = merged.filter((w) => w.to <= asOf).at(-1);
  if (!current && ended && asOf - ended.to < limits.settleMs && !input.settled)
    reasons.add('POST_RELEASE_UNSTABLE');
  const next = merged.find((w) => w.from > asOf);

  const onlyWindow = [...reasons].every((r) => r === 'NEWS_BLACKOUT' || r === 'UNEXPECTED_EVENT');
  const body = {
    schemaVersion: '1.0' as const,
    asOf: iso(asOf),
    riskFlag:
      reasons.size > 0
        ? ('BLOCKED' as const)
        : next && next.from - asOf <= ELEVATED
          ? ('ELEVATED' as const)
          : ('NORMAL' as const),
    reasons: [...reasons],
    blockedUntil: current && onlyWindow ? iso(current.to) : null,
    nextBlackoutAt: next ? iso(next.from) : null,
    sources,
    events: releases
      .filter((r) =>
        r.latest.some((e) => {
          const ahead = ms(e.scheduledAt) - asOf;
          return ahead >= -FACTS.past && ahead <= FACTS.ahead;
        }),
      )
      .sort((a, b) => ms(a.latest[0]!.scheduledAt) - ms(b.latest[0]!.scheduledAt))
      .slice(0, FACTS.max)
      .map((r) => toFact(r, releases)),
    // Listed so that nobody mistakes silence for a neutral reading.
    unknown: ['USD_INDEX', 'US_YIELDS', 'UNSCHEDULED_NEWS'],
    source: 'SIMULATED' as const,
  };
  return parseContract('MacroSnapshot', {
    ...body,
    id: input.id,
    contentHash: input.sha256(JSON.stringify(body)),
  });
}

/** Why entries are blocked, or nothing. The only thing later phases need to ask. */
export const entryBlocks = (macro: MacroSnapshot): string[] =>
  macro.riskFlag === 'BLOCKED' ? macro.reasons : [];

function sourceProblem(
  s: Pick<CalendarSourceState, 'lastSuccessAt' | 'coverageFrom' | 'coverageTo'>,
  asOf: number,
  limits: MacroLimits,
): MacroReason | null {
  if (!s.lastSuccessAt || !s.coverageFrom || !s.coverageTo) return 'CALENDAR_UNAVAILABLE';
  if (asOf - ms(s.lastSuccessAt) > limits.maxAgeMs) return 'CALENDAR_STALE';
  const covered =
    ms(s.coverageFrom) <= asOf - limits.coverageMs && ms(s.coverageTo) >= asOf + limits.coverageMs;
  return covered ? null : 'CALENDAR_COVERAGE_GAP';
}

function groupReleases(
  events: readonly EconomicEvent[],
  states: readonly CalendarSourceState[],
): Release[] {
  const groups = new Map<string, Map<string, Map<string, EconomicEvent[]>>>();
  const ordered = [...events].sort(
    (a, b) => ms(a.observedAt) - ms(b.observedAt) || a.revision - b.revision,
  );
  for (const e of ordered) {
    const key = `${e.currency}:${e.type}:${e.period}`;
    const providers = groups.get(key) ?? new Map<string, Map<string, EconomicEvent[]>>();
    const ids = providers.get(e.provider) ?? new Map<string, EconomicEvent[]>();
    ids.set(e.providerEventId, [...(ids.get(e.providerEventId) ?? []), e]);
    groups.set(key, providers.set(e.provider, ids));
  }
  return [...groups].map(([key, providers]) => {
    const conflicts = new Set<string>();
    const byProvider = new Map<string, EconomicEvent[]>();
    for (const { provider } of states) {
      const ids = [...(providers.get(provider)?.values() ?? [])];
      if (ids.length === 0) continue;
      // One provider listing the same release twice contradicts itself.
      if (ids.length > 1) conflicts.add('duplicate');
      byProvider.set(provider, ids.flat());
    }
    const latest = [...byProvider.values()].map((versions) => versions.at(-1)!);
    for (const { provider, coverageFrom, coverageTo } of states) {
      if (byProvider.has(provider) || !coverageFrom || !coverageTo) continue;
      const at = ms(latest[0]!.scheduledAt);
      if (at >= ms(coverageFrom) && at < ms(coverageTo)) conflicts.add('missing');
    }
    if (new Set(latest.map((e) => e.status === 'CANCELLED')).size > 1) conflicts.add('status');
    if (latest.some((e) => e.status === 'UNKNOWN')) conflicts.add('status');
    for (const field of COMPARED) {
      // A figure one source has not published yet is not a contradiction.
      const values = latest.flatMap((e) => e[field] ?? []).map((v) => comparable(field, v));
      if (new Set(values).size > 1) conflicts.add(field);
    }
    return { key, byProvider, latest, conflicts: [...conflicts] };
  });
}
const comparable = (field: (typeof COMPARED)[number], value: string): string =>
  field === 'scheduledAt' || field === 'units' ? value : new Decimal(value).toString();

/**
 * Blackouts for one provider's event. A schedule changed at the last minute also keeps its old
 * window, since the market may still react at the time everyone expected.
 */
function scheduleWindows(versions: readonly EconomicEvent[], limits: MacroLimits): Window[] {
  const last = versions.at(-1)!;
  const windows: Window[] = [];
  versions.forEach((version, n) => {
    const at = ms(version.scheduledAt);
    const replacedBy = versions.slice(n + 1).find((v) => v.scheduledAt !== version.scheduledAt);
    const cancelledBy = versions.slice(n + 1).find((v) => v.status === 'CANCELLED');
    const changedAt = Math.min(
      ...[replacedBy, cancelledBy].flatMap((v) => (v ? [ms(v.observedAt)] : [])),
    );
    if (version.status === 'CANCELLED' || changedAt < at - NEAR) return;
    windows.push({ from: at - limits.beforeMs, to: at + limits.afterMs });
  });
  if (last.releasedAt && last.status !== 'CANCELLED') {
    const at = ms(last.releasedAt);
    windows.push({ from: at, to: at + limits.afterMs });
  }
  return windows;
}

export function mergeWindows(windows: readonly Window[]): Window[] {
  const merged: Window[] = [];
  for (const w of [...windows].sort((a, b) => a.from - b.from)) {
    const previous = merged.at(-1);
    if (previous && w.from <= previous.to) previous.to = Math.max(previous.to, w.to);
    else merged.push({ ...w });
  }
  return merged;
}

function toFact(release: Release, all: readonly Release[]): MacroSnapshot['events'][number] {
  const versions = [...release.byProvider.values()][0]!;
  const e = versions.at(-1)!;
  const { forecast, observedBefore, surprise, unitsChanged } = measure(versions);
  const conflicts = unitsChanged
    ? [...new Set([...release.conflicts, 'units'])]
    : release.conflicts;
  // A contradicted value is withheld: neither source's number is more convenient than the other.
  const agreed = (field: string, value: string | null) =>
    conflicts.includes(field) ? null : value;
  const usable = !['forecast', 'actual', 'units', 'duplicate'].some((f) => conflicts.includes(f));
  return {
    evidenceId: release.key,
    type: e.type,
    period: e.period,
    currency: e.currency,
    impact: release.latest.some((x) => x.impact === 'HIGH') ? 'HIGH' : e.impact,
    status: e.status,
    scheduledAt: e.scheduledAt,
    releasedAt: e.releasedAt,
    forecast: agreed('forecast', forecast),
    forecastObservedBeforeRelease: observedBefore,
    previous: agreed('previous', e.previous),
    actual: agreed('actual', e.actual),
    units: conflicts.includes('units') ? null : e.units,
    surprise: usable && surprise ? surprise.toFixed() : null,
    standardizedSurprise: usable && surprise ? standardize(surprise, release, all) : null,
    observedAt: e.observedAt,
    conflicts,
  };
}

/** Compares the figure with the forecast as it stood before the release, never a later one. */
function measure(versions: readonly EconomicEvent[]) {
  const e = versions.at(-1)!;
  // The first published figure is what the market reacted to; revisions come later.
  const first = versions.find((v) => v.actual !== null);
  const before = first?.releasedAt
    ? versions.filter((v) => v.actual === null && ms(v.observedAt) <= ms(first.releasedAt!)).at(-1)
    : undefined;
  const basis = before ?? first ?? e;
  const unitsChanged = first !== undefined && basis.units !== first.units;
  const surprise =
    first?.actual && basis.forecast && !unitsChanged
      ? new Decimal(first.actual).minus(basis.forecast)
      : null;
  return {
    forecast: basis.forecast,
    observedBefore: first === undefined || before !== undefined,
    surprise,
    unitsChanged,
  };
}

/** In standard deviations of earlier surprises of this type, once there are enough of them. */
function standardize(surprise: Decimal, release: Release, all: readonly Release[]): string | null {
  const own = release.latest[0]!;
  const past = all
    .filter((r) => {
      const e = r.latest[0]!;
      return (
        e.type === own.type &&
        e.currency === own.currency &&
        e.units === own.units &&
        r.conflicts.length === 0 &&
        ms(e.scheduledAt) < ms(own.scheduledAt)
      );
    })
    .sort((a, b) => ms(a.latest[0]!.scheduledAt) - ms(b.latest[0]!.scheduledAt))
    .flatMap((r) => measure([...r.byProvider.values()][0]!).surprise?.toNumber() ?? [])
    .slice(-HISTORY.max);
  if (past.length < HISTORY.min) return null;
  const mean = past.reduce((a, b) => a + b, 0) / past.length;
  const deviation = Math.sqrt(past.reduce((a, b) => a + (b - mean) ** 2, 0) / (past.length - 1));
  return deviation > 0 ? (surprise.toNumber() / deviation).toFixed(2) : null;
}
