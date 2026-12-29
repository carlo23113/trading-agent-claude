<script setup lang="ts">
import {
  CandlestickSeries,
  LineStyle,
  type AutoscaleInfo,
  createChart,
  createSeriesMarkers,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import { formatInstant, type BarSeries, type Zone } from '~/utils/market';
import { eventLabel, type CalendarRow } from '~/utils/calendar';
import type { Evaluation } from '~/utils/proposals';

const props = defineProps<{
  series: BarSeries | null;
  bid: string | null;
  zone: Zone;
  proposal: Evaluation | null;
  events: CalendarRow[];
}>();
const host = useTemplateRef<HTMLDivElement>('host');
let chart: IChartApi | undefined;
let candles: ISeriesApi<'Candlestick'> | undefined;
let bidLine: IPriceLine | undefined;
let proposalLines: IPriceLine[] = [];
let markers: ISeriesMarkersPluginApi<Time> | undefined;
let shown = '';
const scheme = window.matchMedia('(prefers-color-scheme: dark)');

/** Resolves a theme variable to the rgb() form the canvas needs. */
function color(name: string): string {
  const probe = document.createElement('span');
  probe.style.color = `var(--color-${name})`;
  host.value!.append(probe);
  const value = getComputedStyle(probe).color;
  probe.remove();
  return value;
}

function applyTheme(): void {
  const [ink, line, good, bad] = ['ink', 'line', 'good', 'bad'].map(color) as [
    string,
    string,
    string,
    string,
  ];
  chart?.applyOptions({
    layout: { background: { color: 'transparent' }, textColor: ink },
    grid: { vertLines: { color: line }, horzLines: { color: line } },
    rightPriceScale: { borderColor: line },
    timeScale: { borderColor: line },
  });
  candles?.applyOptions({
    upColor: good,
    downColor: bad,
    wickUpColor: good,
    wickDownColor: bad,
    borderVisible: false,
  });
  bidLine?.applyOptions({ color: color('gold') });
  applyProposal();
}

/**
 * The library marks days at UTC midnight, so bars are drawn at zone wall-clock time and labelled
 * as UTC. Manila has no daylight saving, which keeps the shift constant.
 */
const shift = (): number => (props.zone === 'UTC' ? 0 : 8 * 3600);

function applyFormat(): void {
  const label = (time: unknown, withDate: boolean) =>
    formatInstant((time as number) * 1000, 'UTC', withDate);
  chart?.applyOptions({
    localization: { timeFormatter: (time: unknown) => label(time, true) },
    timeScale: {
      timeVisible: true,
      secondsVisible: false,
      // Tick types 0-2 are year, month and day; the rest are times of day.
      tickMarkFormatter: (time: unknown, type: number) =>
        type <= 2 ? label(time, true).split(',')[0]! : label(time, false),
    },
  });
}

function applyBars(): void {
  const { series } = props;
  // Floats are for drawing only.
  candles?.setData(
    (series?.bars ?? []).map((bar) => ({
      time: (Date.parse(bar.openAt) / 1000 + shift()) as UTCTimestamp,
      open: Number(bar.open),
      high: Number(bar.high),
      low: Number(bar.low),
      close: Number(bar.close),
    })),
  );
  // Reset the view when the timeframe changes, but not each time a bar arrives.
  const view = `${series?.timeframe} ${props.proposal?.id}`;
  if (series && view !== shown) {
    shown = view;
    const at = props.proposal ? Date.parse(props.proposal.barCloseAt) : Infinity;
    const after = series.bars.findIndex((bar) => Date.parse(bar.closeAt) >= at);
    const count = Math.min(series.bars.length, after < 0 ? Infinity : after + 30);
    chart?.timeScale().setVisibleLogicalRange({ from: count - 120, to: count + 4 });
  }
  applyProposal();
}

/** High-impact releases inside the drawn range, each on the bar that contains it. */
function eventMarkers(): SeriesMarker<Time>[] {
  return props.events
    .filter((row) => row.impact === 'HIGH')
    .flatMap((row) => {
      const at = Date.parse(row.latest[0]!.scheduledAt);
      const bar = props.series?.bars.find(
        (b) => Date.parse(b.openAt) <= at && at < Date.parse(b.closeAt),
      );
      if (!bar) return [];
      return [
        {
          time: (Date.parse(bar.openAt) / 1000 + shift()) as UTCTimestamp,
          position: 'aboveBar' as const,
          shape: 'circle' as const,
          color: color('muted'),
          text: eventLabel(row.type),
        },
      ];
    });
}
/** The library needs markers in time order. */
const setMarkers = (own: SeriesMarker<Time>[]): void =>
  markers?.setMarkers(
    [...eventMarkers(), ...own].sort((a, b) => (a.time as number) - (b.time as number)),
  );

/** Draws the proposed levels and marks the bar that triggered them. */
function applyProposal(): void {
  for (const line of proposalLines) candles?.removePriceLine(line);
  proposalLines = [];
  setMarkers([]);
  const candidate = props.proposal?.evaluation.candidates[0];
  if (!candidate || !candles) return;
  const levels = [
    ['Entry', candidate.entryMin, 'ink'],
    ['Entry', candidate.entryMax, 'ink'],
    ['Stop', candidate.stopLoss, 'bad'],
    ['Target', candidate.takeProfit, 'good'],
  ] as const;
  for (const [title, price, tone] of levels)
    proposalLines.push(
      candles.createPriceLine({
        price: Number(price),
        title,
        color: color(tone),
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
      }),
    );
  // The bar that contains the trigger, which on higher timeframes is a longer one.
  const close = Date.parse(props.proposal!.barCloseAt);
  const bar = props.series?.bars.find(
    (b) => Date.parse(b.openAt) < close && close <= Date.parse(b.closeAt),
  );
  if (!bar) return;
  const buy = candidate.side === 'BUY';
  setMarkers([
    {
      time: (Date.parse(bar.openAt) / 1000 + shift()) as UTCTimestamp,
      position: buy ? 'belowBar' : 'aboveBar',
      shape: buy ? 'arrowUp' : 'arrowDown',
      color: color('gold'),
      text: 'Proposal',
    },
  ]);
}

function applyBid(): void {
  if (bidLine) candles?.removePriceLine(bidLine);
  bidLine =
    props.bid === null
      ? undefined
      : candles?.createPriceLine({
          price: Number(props.bid),
          title: 'Bid',
          color: color('gold'),
          lineWidth: 1,
          axisLabelVisible: true,
        });
}

onMounted(() => {
  chart = createChart(host.value!, { autoSize: true });
  // The last close would otherwise draw its own line and look like a current price.
  candles = chart.addSeries(CandlestickSeries, {
    priceLineVisible: false,
    lastValueVisible: false,
    // Keep stop and target on screen, not just the candles.
    autoscaleInfoProvider: (original: () => AutoscaleInfo | null) => {
      const info = original();
      const candidate = props.proposal?.evaluation.candidates[0];
      if (!info?.priceRange || !candidate) return info;
      const levels = [Number(candidate.stopLoss), Number(candidate.takeProfit)];
      return {
        ...info,
        priceRange: {
          minValue: Math.min(info.priceRange.minValue, ...levels),
          maxValue: Math.max(info.priceRange.maxValue, ...levels),
        },
      };
    },
  });
  markers = createSeriesMarkers(candles, []);
  applyTheme();
  applyFormat();
  applyBars();
  applyBid();
  scheme.addEventListener('change', applyTheme);
});
onBeforeUnmount(() => {
  scheme.removeEventListener('change', applyTheme);
  chart?.remove();
});
watch(() => props.series, applyBars);
watch(() => props.bid, applyBid);
watch(() => props.proposal, applyProposal);
watch(() => props.events, applyProposal);
watch(() => props.zone, applyBars);
</script>

<template>
  <div ref="host" class="h-full w-full" />
</template>
