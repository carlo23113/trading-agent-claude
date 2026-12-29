<script setup lang="ts">
import {
  CandlestickSeries,
  createChart,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type UTCTimestamp,
} from 'lightweight-charts';
import { formatInstant, type BarSeries, type Zone } from '~/utils/market';

const props = defineProps<{ series: BarSeries | null; bid: string | null; zone: Zone }>();
const host = useTemplateRef<HTMLDivElement>('host');
let chart: IChartApi | undefined;
let candles: ISeriesApi<'Candlestick'> | undefined;
let bidLine: IPriceLine | undefined;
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
  if (series && series.timeframe !== shown) {
    shown = series.timeframe;
    const count = series.bars.length;
    chart?.timeScale().setVisibleLogicalRange({ from: count - 120, to: count + 4 });
  }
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
  });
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
watch(() => props.zone, applyBars);
</script>

<template>
  <div ref="host" class="h-full w-full" />
</template>
