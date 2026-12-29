import type { Bar, Instrument, Quote } from '@xau/contracts';
import { aggregateBars } from './aggregate.js';
import { isMarketOpen, lastOpenInstant } from './hours.js';
import type { MarketDataSource } from './source.js';
import { barOpen, DAY, DURATION, HOUR, iso, MINUTE, type Timeframe } from './time.js';

export const SIMULATED_BROKER_SYMBOL = 'XAUUSD.sim';
const TICK = 1000;
const BASE = 4000;
// [period, amplitude in USD]: slow drift down to second-by-second noise.
const WAVES: [number, number][] = [
  [10 * DAY, 60],
  [2 * DAY, 25],
  [6 * HOUR, 10],
  [HOUR, 4],
  [10 * MINUTE, 1.5],
  [MINUTE, 0.5],
  [TICK, 0.05],
];

export interface SimulatedSourceOptions {
  now: () => number;
  seed?: number;
  /** Faults for tests and drills. */
  faults?: {
    down?: boolean;
    /** The feed keeps answering, but nothing after this instant exists. */
    frozenAt?: number;
    missingM5?: (openAt: number) => boolean;
    alterM5?: (bar: Bar) => Bar;
  };
}

/**
 * Synthetic prices as a pure function of seed and time, so any range can be replayed exactly.
 * It is random noise shaped like a price. Nothing learned from it says anything about gold.
 */
export class SimulatedMarketSource implements MarketDataSource {
  faults: NonNullable<SimulatedSourceOptions['faults']>;
  private readonly seed: number;
  private readonly cache = new Map<number, Bar>();

  constructor(private readonly options: SimulatedSourceOptions) {
    this.seed = options.seed ?? 1;
    this.faults = options.faults ?? {};
  }

  async getInstrument(symbol: string): Promise<Instrument> {
    this.assertReady(symbol);
    return {
      schemaVersion: '1.0',
      symbol: 'XAUUSD',
      brokerSymbol: SIMULATED_BROKER_SYMBOL,
      digits: 2,
      point: '0.01',
      tickSize: '0.01',
      tickValue: '1.00',
      contractSize: '100',
      volumeMin: '0.01',
      volumeMax: '50',
      volumeStep: '0.01',
      stopsLevelPoints: 10,
      freezeLevelPoints: 5,
      fillingModes: ['IOC'],
      allowedOperations: ['BUY', 'SELL', 'CLOSE'],
      marginCurrency: 'USD',
      profitCurrency: 'USD',
      version: 1,
      capturedAt: iso(this.options.now()),
      source: 'SIMULATED',
    };
  }

  async getQuote(symbol: string): Promise<Quote> {
    this.assertReady(symbol);
    const at = Math.floor(lastOpenInstant(this.horizon()) / TICK) * TICK;
    const bid = this.cents(at);
    return {
      schemaVersion: '1.0',
      id: `sim-${at / TICK}`,
      symbol: 'XAUUSD',
      brokerSymbol: SIMULATED_BROKER_SYMBOL,
      bid: money(bid),
      ask: money(bid + this.spread(at)),
      brokerAt: iso(at),
      receivedAt: iso(this.options.now()),
      sequence: at / TICK,
      source: 'SIMULATED',
    };
  }

  async getBars(symbol: string, tf: Timeframe, fromUtc: string, toUtc: string): Promise<Bar[]> {
    this.assertReady(symbol);
    const [from, to] = [Date.parse(fromUtc), Math.min(Date.parse(toUtc), this.horizon())];
    const m5: Bar[] = [];
    const step = DURATION.M5;
    // Start at the containing higher bar so its first M5 bars are included.
    for (let at = barOpen(from, tf); at + step <= to; at += step) {
      if (!isMarketOpen(at) || this.faults.missingM5?.(at)) continue;
      const bar = this.m5(at);
      m5.push(this.faults.alterM5?.(bar) ?? bar);
    }
    const bars = tf === 'M5' ? m5 : aggregateBars(m5, tf);
    return bars.filter((b) => Date.parse(b.openAt) >= from && Date.parse(b.closeAt) <= to);
  }

  private m5(openAt: number): Bar {
    const known = this.cache.get(openAt);
    if (known) return { ...known };
    const closeAt = openAt + DURATION.M5;
    const open = this.cents(openAt);
    let [high, low, close] = [open, open, open];
    for (let at = openAt; at < closeAt; at += TICK) {
      close = this.cents(at);
      if (close > high) high = close;
      if (close < low) low = close;
    }
    const bar: Bar = {
      schemaVersion: '1.0',
      symbol: 'XAUUSD',
      brokerSymbol: SIMULATED_BROKER_SYMBOL,
      timeframe: 'M5',
      openAt: iso(openAt),
      closeAt: iso(closeAt),
      availableAt: iso(closeAt),
      open: money(open),
      high: money(high),
      low: money(low),
      close: money(close),
      tickVolume: DURATION.M5 / TICK,
      spreadPoints: this.spread(openAt),
      closed: true,
      revision: 0,
      source: 'SIMULATED',
    };
    this.cache.set(openAt, bar);
    return { ...bar };
  }

  private horizon(): number {
    return Math.min(this.options.now(), this.faults.frozenAt ?? Infinity);
  }
  private assertReady(symbol: string): void {
    if (this.faults.down) throw new Error('Simulated feed is down');
    if (symbol !== 'XAUUSD') throw new Error(`Symbol not allowlisted: ${symbol}`);
  }

  private cents(at: number): number {
    let price = BASE;
    for (let wave = 0; wave < WAVES.length; wave++) {
      const [period, amplitude] = WAVES[wave]!;
      const position = at / period;
      const cell = Math.floor(position);
      const x = position - cell;
      const a = this.noise(wave, cell);
      const b = this.noise(wave, cell + 1);
      price += amplitude * (a + (b - a) * x * x * (3 - 2 * x));
    }
    return Math.round(price * 100);
  }
  private spread(at: number): number {
    return 20 + Math.round(7.5 * (1 + this.noise(99, Math.floor(at / MINUTE))));
  }
  /** Integer hash to [-1, 1). Integer arithmetic keeps it identical on every platform. */
  private noise(wave: number, cell: number): number {
    let h = Math.imul(this.seed ^ (wave * 0x9e3779b1), 0x85ebca6b) ^ (cell | 0);
    h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
    h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
    return ((h ^ (h >>> 16)) >>> 0) / 2 ** 31 - 1;
  }
}

const money = (cents: number): string => (cents / 100).toFixed(2);
