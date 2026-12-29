<script setup lang="ts">
import {
  CHART_RANGE,
  formatAge,
  formatInstant,
  isUsable,
  type BarSeries,
  type Timeframe,
  type Zone,
} from '~/utils/market';
import { fetchAccountId } from '~/composables/useAccountId';
import { toRows, type Calendar, type CalendarRow } from '~/utils/calendar';
import type { Evaluation } from '~/utils/proposals';

const timeframes = Object.keys(CHART_RANGE) as Timeframe[];
const zones: { value: Zone; label: string }[] = [
  { value: 'Asia/Manila', label: 'Manila' },
  { value: 'UTC', label: 'UTC' },
];
const route = useRoute();
const proposalId = computed(() => {
  const value = route.query['proposal'];
  return typeof value === 'string' ? value : null;
});
const proposal = ref<Evaluation | null>(null);
const proposalMissing = ref(false);
const timeframe = ref<Timeframe>(proposalId.value ? 'M5' : 'M15');
const zone = ref<Zone>('Asia/Manila');
const { latest, loaded } = useMarket();
const { news, newsLoaded } = useNews();
const calendar = ref<CalendarRow[]>([]);
const series = ref<BarSeries | null>(null);
const failed = ref(false);
let request = 0;

async function loadBars(): Promise<void> {
  const current = ++request;
  const tf = timeframe.value;
  // An older proposal is shown with the bars around it instead of today's.
  const close = proposal.value ? Date.parse(proposal.value.barCloseAt) : Infinity;
  const now = Math.min(Date.now(), close + CHART_RANGE[tf] / 4);
  const range = {
    from: new Date(now - CHART_RANGE[tf]).toISOString(),
    to: new Date(now).toISOString(),
  };
  // Markers are an extra: without them the chart is still right, and the news line says so.
  void $fetch<Calendar>('/api/v1/calendar', { query: range })
    .then((found) => current === request && (calendar.value = toRows(found)))
    .catch(() => (calendar.value = []));
  try {
    const result = await $fetch<BarSeries>('/api/v1/market/bars', {
      query: {
        symbol: 'XAUUSD',
        tf,
        ...range,
      },
    });
    // A slower answer for a previous timeframe must not replace the current one.
    if (current !== request) return;
    series.value = result;
    failed.value = false;
  } catch {
    if (current === request) failed.value = true;
  }
}

const health = computed(() => latest.value?.health ?? null);
const quote = computed(() => latest.value?.quote ?? null);
const lastBar = computed(() => series.value?.bars.at(-1) ?? null);
const isPast = computed(
  () =>
    proposal.value !== null &&
    Date.now() - Date.parse(proposal.value.barCloseAt) > CHART_RANGE[timeframe.value] / 4,
);
// A price is drawn as current only while it is.
const currentBid = computed(() =>
  health.value && isUsable(health.value) && !isPast.value ? (quote.value?.bid ?? null) : null,
);

async function loadProposal(): Promise<void> {
  const id = proposalId.value;
  proposal.value = null;
  proposalMissing.value = false;
  if (!id) return;
  try {
    const account = await fetchAccountId();
    const found = await $fetch<Evaluation>(`/api/v1/accounts/${account}/evaluations/${id}`);
    if (id !== proposalId.value) return;
    if (found.evaluation.candidates.length > 0) proposal.value = found;
    else proposalMissing.value = true;
  } catch {
    proposalMissing.value = true;
  }
}

onMounted(async () => {
  await loadProposal();
  await loadBars();
});
watch(proposalId, async () => {
  await loadProposal();
  await loadBars();
});
watch(timeframe, () => {
  series.value = null;
  return loadBars();
});
// A new snapshot means a new M5 bar was stored.
watch(() => latest.value?.snapshot?.id, loadBars);
</script>

<template>
  <main class="flex flex-col gap-4 px-6 py-5">
    <header class="flex flex-wrap items-baseline gap-x-8 gap-y-2">
      <h1 class="text-2xl font-semibold">XAUUSD</h1>
      <p v-if="quote" data-testid="quote" class="tabular-nums">
        Bid <strong>{{ quote.bid }}</strong> Ask <strong>{{ quote.ask }}</strong>
        <span class="ml-2 text-muted">{{ formatAge(health?.quoteAgeMs ?? null) }} old</span>
      </p>
      <MarketHealth v-if="loaded" :health="health" />
      <NewsState v-if="newsLoaded" :news="news" :zone="zone" :now="Date.now()" />
    </header>

    <div class="flex flex-wrap items-center gap-6">
      <fieldset class="flex gap-1">
        <legend class="sr-only">Timeframe</legend>
        <label v-for="tf in timeframes" :key="tf" class="cursor-pointer">
          <input v-model="timeframe" type="radio" name="tf" :value="tf" class="peer sr-only" />
          <span
            class="block rounded border border-transparent px-3 py-1 peer-checked:border-gold peer-checked:bg-panel peer-focus-visible:outline-2 peer-focus-visible:outline-gold"
            >{{ tf }}</span
          >
        </label>
      </fieldset>
      <fieldset class="flex gap-1">
        <legend class="sr-only">Time zone</legend>
        <label v-for="option in zones" :key="option.value" class="cursor-pointer">
          <input
            v-model="zone"
            type="radio"
            name="zone"
            :value="option.value"
            class="peer sr-only"
          />
          <span
            class="block rounded border border-transparent px-3 py-1 peer-checked:border-gold peer-checked:bg-panel peer-focus-visible:outline-2 peer-focus-visible:outline-gold"
            >{{ option.label }}</span
          >
        </label>
      </fieldset>
    </div>

    <section
      aria-label="Price chart"
      class="relative h-[60vh] min-h-80 rounded border border-line bg-panel"
    >
      <ClientOnly>
        <PriceChart
          :series="series"
          :bid="currentBid"
          :zone="zone"
          :proposal="proposal"
          :events="calendar"
        />
      </ClientOnly>
      <p
        v-if="failed || (series && series.bars.length === 0)"
        class="absolute inset-0 grid place-items-center"
        :class="failed ? 'text-bad' : 'text-muted'"
      >
        {{ failed ? 'Bars could not be loaded.' : 'No bars are stored yet.' }}
      </p>
    </section>

    <p v-if="proposalMissing" role="alert" class="text-bad">That proposal could not be loaded.</p>
    <ProposalDetail v-if="proposal" :item="proposal" :zone="zone" :now="Date.now()" />

    <footer class="flex flex-wrap gap-x-8 gap-y-1 text-sm text-muted">
      <p data-testid="origin">Simulated prices. They are random and say nothing about real gold.</p>
      <p v-if="lastBar" data-testid="last-bar">
        Last closed {{ timeframe }} bar: {{ formatInstant(lastBar.closeAt, zone) }}
      </p>
      <p v-if="series" data-testid="missing" :class="{ 'text-bad': series.missing.length > 0 }">
        {{
          series.missing.length === 0
            ? 'No bars missing in this range'
            : `${series.missing.length} bars missing, first ${formatInstant(series.missing[0]!, zone)}`
        }}
      </p>
    </footer>
  </main>
</template>
