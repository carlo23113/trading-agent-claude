<script setup lang="ts">
import {
  agreed,
  eventLabel,
  figure,
  statusText,
  toRows,
  type Calendar,
  type CalendarRow,
} from '~/utils/calendar';
import { formatInstant, type Zone } from '~/utils/market';

const DAY = 86_400_000;
const REFRESH_MS = 30_000;
const zones: { value: Zone; label: string }[] = [
  { value: 'Asia/Manila', label: 'Manila' },
  { value: 'UTC', label: 'UTC' },
];
const zone = ref<Zone>('Asia/Manila');
const { news, newsLoaded } = useNews();
const rows = ref<CalendarRow[] | null>(null);
const failed = ref(false);
const now = ref(Date.now());
const timers: ReturnType<typeof setInterval>[] = [];

async function load(): Promise<void> {
  try {
    const calendar = await $fetch<Calendar>('/api/v1/calendar', {
      query: {
        from: new Date(Date.now() - 14 * DAY).toISOString(),
        to: new Date(Date.now() + 14 * DAY).toISOString(),
      },
    });
    rows.value = toRows(calendar);
    failed.value = false;
  } catch {
    failed.value = true;
  }
}
const groups = computed(() => {
  const upcoming = (row: CalendarRow) =>
    row.latest.some((e) => Date.parse(e.scheduledAt) > now.value);
  return [
    { title: 'Upcoming', rows: (rows.value ?? []).filter(upcoming) },
    { title: 'Past two weeks', rows: (rows.value ?? []).filter((r) => !upcoming(r)).reverse() },
  ];
});
const cell = (row: CalendarRow, field: 'forecast' | 'previous' | 'actual'): string => {
  const value = agreed(row, field);
  return value === undefined ? 'Sources differ' : figure(value, row.latest[0]!.units);
};
const time = (row: CalendarRow): string => {
  const value = agreed(row, 'scheduledAt');
  return value ? formatInstant(value, zone.value) : 'Sources differ';
};
const impacts = { HIGH: 'High', MEDIUM: 'Medium', LOW: 'Low' };

onMounted(() => {
  void load();
  timers.push(
    setInterval(() => void load(), REFRESH_MS),
    setInterval(() => (now.value = Date.now()), 10_000),
  );
});
onBeforeUnmount(() => timers.forEach(clearInterval));
</script>

<template>
  <main class="mx-auto flex max-w-5xl flex-col gap-4 px-6 py-8">
    <h1 class="text-2xl font-semibold">Economic calendar</h1>
    <p class="text-muted" data-testid="calendar-origin">
      Simulated. These dates and figures are invented and are not the real release schedule.
    </p>
    <NewsState v-if="newsLoaded" :news="news" :zone="zone" :now="now" />
    <ul v-if="news" class="flex flex-wrap gap-x-6 text-sm text-muted" data-testid="sources">
      <li v-for="source in news.sources" :key="source.provider">
        {{ source.provider }}:
        <span :class="source.healthy ? 'text-good' : 'text-bad'">{{
          source.healthy ? 'working' : 'not usable'
        }}</span>, last read
        {{ source.lastSuccessAt ? formatInstant(source.lastSuccessAt, zone) : 'never' }}
      </li>
    </ul>
    <fieldset class="flex gap-1">
      <legend class="sr-only">Time zone</legend>
      <label v-for="option in zones" :key="option.value" class="cursor-pointer">
        <input v-model="zone" type="radio" name="zone" :value="option.value" class="peer sr-only" />
        <span
          class="block rounded border border-transparent px-3 py-1 peer-checked:border-gold peer-checked:bg-panel peer-focus-visible:outline-2 peer-focus-visible:outline-gold"
          >{{ option.label }}</span
        >
      </label>
    </fieldset>

    <p v-if="failed" role="alert" class="text-bad">
      Could not be refreshed. This list may be out of date.
    </p>
    <p v-if="!rows && !failed" class="text-muted">Loading…</p>
    <template v-if="rows">
      <section v-for="group in groups" :key="group.title" :aria-label="group.title">
        <h2 class="mb-1 font-semibold">{{ group.title }}</h2>
        <p v-if="group.rows.length === 0" class="text-muted">No releases are listed.</p>
        <div v-else class="overflow-x-auto">
          <table class="w-full text-left tabular-nums">
            <thead class="text-sm text-muted">
              <tr class="border-b border-line">
                <th
                  v-for="name in [
                    'Time',
                    'Release',
                    'Impact',
                    'Forecast',
                    'Previous',
                    'Actual',
                    'Status',
                  ]"
                  :key="name"
                  class="py-2 pr-4 font-normal"
                >
                  {{ name }}
                </th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in group.rows" :key="row.key" class="border-b border-line align-top">
                <td class="whitespace-nowrap py-2 pr-4">{{ time(row) }}</td>
                <td class="py-2 pr-4">
                  {{ eventLabel(row.type) }}
                  <details
                    v-if="row.versions.length > row.latest.length"
                    class="text-sm text-muted"
                  >
                    <summary class="cursor-pointer">History</summary>
                    <p v-for="v in row.versions" :key="v.provider + v.revision">
                      {{ formatInstant(v.observedAt, zone) }}, {{ v.provider }}:
                      {{ statusText(v.status).toLowerCase() }} for
                      {{ formatInstant(v.scheduledAt, zone) }}, forecast
                      {{ figure(v.forecast, v.units) }}, actual {{ figure(v.actual, v.units) }}
                    </p>
                  </details>
                </td>
                <td class="py-2 pr-4" :class="row.impact === 'HIGH' ? 'text-bad' : 'text-muted'">
                  {{ impacts[row.impact] }}
                </td>
                <td class="py-2 pr-4">{{ cell(row, 'forecast') }}</td>
                <td class="py-2 pr-4">{{ cell(row, 'previous') }}</td>
                <td class="py-2 pr-4">{{ cell(row, 'actual') }}</td>
                <td class="py-2">
                  {{ [...new Set(row.latest.map((e) => statusText(e.status)))].join(' / ') }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>
  </main>
</template>
