<script setup lang="ts">
import { dollars } from '~/utils/backtests';

const props = defineProps<{ points: { day: string; equity: string }[]; label: string }>();

const [W, H] = [960, 260];
const pad = { top: 12, right: 12, bottom: 28, left: 72 };
const active = ref<number | null>(null);
watch(
  () => props.points,
  () => (active.value = null),
);

const values = computed(() => props.points.map((p) => Number(p.equity)));
const start = computed(() => values.value[0] ?? 0);
const scale = computed(() => {
  const [low, high] = [Math.min(...values.value), Math.max(...values.value)];
  // A flat line still needs some height to be drawn in.
  const room = Math.max((high - low) * 0.1, start.value * 0.001);
  return { low: low - room, high: high + room };
});
const x = (n: number) =>
  pad.left + (n / Math.max(1, props.points.length - 1)) * (W - pad.left - pad.right);
const y = (v: number) => {
  const { low, high } = scale.value;
  return H - pad.bottom - ((v - low) / (high - low)) * (H - pad.top - pad.bottom);
};
const line = computed(() => values.value.map((v, n) => `${x(n)},${y(v)}`).join(' '));
const rows = computed(() => {
  const { low, high } = scale.value;
  return [0.1, 0.5, 0.9].map((q) => low + q * (high - low));
});
const columns = computed(() => {
  const last = props.points.length - 1;
  return [...new Set([0, 0.25, 0.5, 0.75, 1].map((q) => Math.round(q * last)))];
});
const shown = computed(() => (active.value === null ? null : props.points[active.value]!));
const short = (day: string) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: '2-digit', month: 'short' }).format(
    Date.parse(day),
  );

function point(event: PointerEvent): void {
  const box = (event.currentTarget as SVGElement).getBoundingClientRect();
  const at = ((event.clientX - box.left) / box.width) * W;
  const last = props.points.length - 1;
  const n = Math.round(((at - pad.left) / (W - pad.left - pad.right)) * last);
  active.value = Math.min(last, Math.max(0, n));
}
function step(by: number): void {
  const last = props.points.length - 1;
  active.value = Math.min(last, Math.max(0, (active.value ?? last) + by));
}
</script>

<template>
  <figure v-if="points.length > 1">
    <figcaption class="flex flex-wrap justify-between gap-x-6">
      <span class="font-semibold">{{ label }}</span>
      <span class="tabular-nums" aria-live="polite" data-testid="equity-readout">
        <template v-if="shown"
          ><strong>{{ dollars(shown.equity) }}</strong>
          <span class="ml-2 text-muted">{{ short(shown.day) }}</span></template
        >
        <span v-else class="text-muted">Point at a day to read it</span>
      </span>
    </figcaption>
    <svg
      :viewBox="`0 0 ${W} ${H}`"
      class="mt-2 w-full rounded border border-line bg-panel focus-visible:outline-2 focus-visible:outline-gold"
      role="img"
      tabindex="0"
      :aria-label="`${label}, from ${dollars(points[0]!.equity)} to ${dollars(points.at(-1)!.equity)}. Use the arrow keys to read each day.`"
      @pointermove="point"
      @pointerleave="active = null"
      @keydown.left.prevent="step(-1)"
      @keydown.right.prevent="step(1)"
      @blur="active = null"
    >
      <g class="fill-muted text-[13px]">
        <template v-for="v in rows" :key="v">
          <line :x1="pad.left" :x2="W - pad.right" :y1="y(v)" :y2="y(v)" class="stroke-line" />
          <text :x="pad.left - 8" :y="y(v) + 4" text-anchor="end">{{ v.toFixed(0) }}</text>
        </template>
        <text
          v-for="n in columns"
          :key="n"
          :x="x(n)"
          :y="H - 8"
          :text-anchor="n === 0 ? 'start' : n === points.length - 1 ? 'end' : 'middle'"
        >
          {{ short(points[n]!.day) }}
        </text>
      </g>
      <line
        :x1="pad.left"
        :x2="W - pad.right"
        :y1="y(start)"
        :y2="y(start)"
        class="stroke-muted"
        stroke-dasharray="4 4"
      />
      <polyline
        :points="line"
        fill="none"
        stroke="var(--color-series)"
        stroke-width="2"
        stroke-linejoin="round"
      />
      <template v-if="active !== null">
        <line
          :x1="x(active)"
          :x2="x(active)"
          :y1="pad.top"
          :y2="H - pad.bottom"
          class="stroke-muted"
        />
        <circle
          :cx="x(active)"
          :cy="y(values[active]!)"
          r="4"
          fill="var(--color-series)"
          stroke="var(--color-panel)"
          stroke-width="2"
        />
      </template>
    </svg>
    <p class="mt-1 text-sm text-muted">The dashed line is the starting balance.</p>
  </figure>
</template>
