<script setup lang="ts">
import { isActive, periodText, stateLabel, type Backtest } from '~/utils/backtests';
import { formatInstant } from '~/utils/market';

const REFRESH_MS = 3000;
const DAY = 86_400_000;
const isoDay = (at: number) => new Date(at).toISOString().slice(0, 10);
const runs = ref<Backtest[] | null>(null);
const failed = ref(false);
const problem = ref('');
const sending = ref(false);
/** Both days included. The server takes the day after the last one. */
const first = ref(isoDay(Date.now() - 181 * DAY));
const last = ref(isoDay(Date.now() - DAY));
const busy = computed(() => runs.value?.some(isActive) ?? false);
let timer: ReturnType<typeof setInterval> | undefined;

async function load(): Promise<void> {
  try {
    runs.value = await $fetch<Backtest[]>('/api/v1/backtests');
    failed.value = false;
  } catch {
    failed.value = true;
  }
}
async function start(): Promise<void> {
  problem.value = '';
  sending.value = true;
  try {
    const to = isoDay(Date.parse(last.value) + DAY);
    await $fetch('/api/v1/backtests', {
      method: 'POST',
      body: { from: first.value, to },
      retry: 0,
    });
  } catch (error) {
    const { data } = error as { data?: { message?: string } };
    problem.value = data?.message ? `${data.message}.` : 'The server did not confirm this.';
  }
  await load();
  sending.value = false;
}
onMounted(() => {
  void load();
  timer = setInterval(() => void load(), REFRESH_MS);
});
onBeforeUnmount(() => clearInterval(timer));
const field =
  'rounded border border-line bg-page px-3 py-1.5 focus-visible:outline-2 focus-visible:outline-gold';
</script>

<template>
  <main class="mx-auto flex max-w-5xl flex-col gap-6 px-6 py-8">
    <div>
      <h1 class="text-2xl font-semibold">Backtests</h1>
      <p class="mt-1 text-muted" data-testid="backtest-origin">
        Replays the strategy over past simulated prices with your current settings and risk limits.
        The prices are random, so a result shows how the system behaves, not how it would do on
        gold.
      </p>
    </div>
    <form
      class="flex flex-wrap items-end gap-4 rounded border border-line bg-panel p-5"
      @submit.prevent="start"
    >
      <label class="flex flex-col gap-1">
        <span class="text-sm text-muted">First day (UTC)</span>
        <input v-model="first" type="date" required :class="field" />
      </label>
      <label class="flex flex-col gap-1">
        <span class="text-sm text-muted">Last day (UTC)</span>
        <input v-model="last" type="date" required :class="field" />
      </label>
      <button
        type="submit"
        :disabled="busy || sending"
        class="rounded border border-line px-3 py-1.5 hover:border-gold focus-visible:outline-2 focus-visible:outline-gold disabled:opacity-60 disabled:hover:border-line"
      >
        Run backtest
      </button>
      <p class="basis-full text-sm text-muted">
        28 to 366 days. A month takes a few minutes. One runs at a time.
      </p>
      <p v-if="problem" role="alert" class="basis-full text-bad">{{ problem }}</p>
    </form>

    <p v-if="failed" role="alert" class="text-bad">
      Could not be refreshed. This list may be out of date.
    </p>
    <p v-if="runs?.length === 0" class="text-muted">No backtests yet.</p>
    <div v-else-if="runs" class="overflow-x-auto">
      <table class="w-full text-left tabular-nums">
        <thead class="text-sm text-muted">
          <tr class="border-b border-line">
            <th class="py-2 pr-4 font-normal">Period</th>
            <th class="py-2 pr-4 font-normal">Started (Manila)</th>
            <th class="py-2 font-normal">State</th>
          </tr>
        </thead>
        <tbody data-testid="backtests">
          <tr v-for="run in runs" :key="run.id" class="border-b border-line">
            <td class="py-2 pr-4">
              <NuxtLink
                v-if="run.state === 'SUCCEEDED'"
                :to="`/backtests/${run.id}`"
                class="underline decoration-gold underline-offset-4 focus-visible:outline-2 focus-visible:outline-gold"
                >{{ periodText(run.from, run.to) }}</NuxtLink
              >
              <template v-else>{{ periodText(run.from, run.to) }}</template>
            </td>
            <td class="py-2 pr-4">{{ formatInstant(run.createdAt, 'Asia/Manila') }}</td>
            <td class="py-2" :class="{ 'text-bad': run.state === 'FAILED' }">
              {{ stateLabel(run) }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </main>
</template>
