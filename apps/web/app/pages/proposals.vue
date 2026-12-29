<script setup lang="ts">
import { fetchAccountId } from '~/composables/useAccountId';
import { formatInstant } from '~/utils/market';
import {
  outcomeLabel,
  reasonLabel,
  rewardRisk,
  type Evaluation,
  type EvaluationPage,
} from '~/utils/proposals';

const REFRESH_MS = 15_000;
const views = [
  { value: 'CANDIDATE', label: 'Proposals' },
  { value: 'ALL', label: 'All checks' },
] as const;
const view = ref<(typeof views)[number]['value']>('CANDIDATE');
const items = ref<Evaluation[] | null>(null);
const cursor = ref<string | null>(null);
const failed = ref(false);
let accountId: string | undefined;
let request = 0;
let timer: ReturnType<typeof setInterval> | undefined;

async function load(more = false): Promise<void> {
  const current = ++request;
  try {
    accountId ??= await fetchAccountId();
    const page = accountId
      ? await $fetch<EvaluationPage>(`/api/v1/accounts/${accountId}/evaluations`, {
          query: {
            outcome: view.value === 'ALL' ? undefined : view.value,
            cursor: more ? cursor.value : undefined,
          },
        })
      : { items: [], nextCursor: null };
    if (current !== request) return;
    items.value = more ? [...(items.value ?? []), ...page.items] : page.items;
    cursor.value = page.nextCursor;
    failed.value = false;
  } catch {
    if (current === request) failed.value = true;
  }
}

onMounted(() => {
  void load();
  // Refresh only the first page, so a longer list the user opened is not cut short.
  timer = setInterval(() => (items.value?.length ?? 0) <= 50 && void load(), REFRESH_MS);
});
onBeforeUnmount(() => clearInterval(timer));
watch(view, () => {
  items.value = null;
  return load();
});
</script>

<template>
  <main class="mx-auto flex max-w-5xl flex-col gap-4 px-6 py-8">
    <h1 class="text-2xl font-semibold">Proposals</h1>
    <p class="text-muted">
      The strategy checks the market after every M5 bar. Prices are simulated and random, so these
      say nothing about how it would perform. No orders are placed.
    </p>
    <fieldset class="flex gap-1">
      <legend class="sr-only">Show</legend>
      <label v-for="option in views" :key="option.value" class="cursor-pointer">
        <input v-model="view" type="radio" name="view" :value="option.value" class="peer sr-only" />
        <span
          class="block rounded border border-transparent px-3 py-1 peer-checked:border-gold peer-checked:bg-panel peer-focus-visible:outline-2 peer-focus-visible:outline-gold"
          >{{ option.label }}</span
        >
      </label>
    </fieldset>

    <p v-if="failed" role="alert" class="text-bad">
      Could not be refreshed. This list may be out of date.
    </p>
    <p v-if="!items && !failed" class="text-muted">Loading…</p>
    <p v-else-if="items?.length === 0" class="text-muted">
      {{ view === 'ALL' ? 'No checks have been recorded yet.' : 'Nothing has been proposed yet.' }}
    </p>
    <div v-else-if="items" class="overflow-x-auto">
      <table class="w-full text-left tabular-nums">
        <thead class="text-sm text-muted">
          <tr class="border-b border-line">
            <th class="py-2 pr-4 font-normal">Bar closed (Manila)</th>
            <th class="py-2 pr-4 font-normal">Result</th>
            <th class="py-2 pr-4 font-normal">Entry</th>
            <th class="py-2 pr-4 font-normal">Stop</th>
            <th class="py-2 pr-4 font-normal">Target</th>
            <th class="py-2 pr-4 font-normal">Reward / risk</th>
            <th class="py-2 font-normal"><span class="sr-only">Chart</span></th>
          </tr>
        </thead>
        <tbody data-testid="evaluations">
          <tr v-for="item in items" :key="item.id" class="border-b border-line">
            <td class="py-2 pr-4">{{ formatInstant(item.barCloseAt, 'Asia/Manila') }}</td>
            <template v-for="c in item.evaluation.candidates.slice(0, 1)" :key="c.candidateId">
              <td class="py-2 pr-4">{{ c.side === 'BUY' ? 'Buy' : 'Sell' }}</td>
              <td class="py-2 pr-4">{{ c.entryMin }} to {{ c.entryMax }}</td>
              <td class="py-2 pr-4">{{ c.stopLoss }}</td>
              <td class="py-2 pr-4">{{ c.takeProfit }}</td>
              <td class="py-2 pr-4">{{ rewardRisk(c) }}</td>
              <td class="py-2">
                <NuxtLink
                  :to="{ path: '/chart', query: { proposal: item.id } }"
                  class="underline decoration-gold underline-offset-4 focus-visible:outline-2 focus-visible:outline-gold"
                  >Show on chart</NuxtLink
                >
              </td>
            </template>
            <template v-if="item.evaluation.candidates.length === 0">
              <td class="py-2 pr-4 text-muted">{{ outcomeLabel(item.evaluation.outcome) }}</td>
              <td colspan="5" class="py-2 text-muted">
                {{ item.evaluation.reasons.map(reasonLabel).join(' ') }}
              </td>
            </template>
          </tr>
        </tbody>
      </table>
    </div>
    <button
      v-if="cursor"
      type="button"
      class="self-start rounded border border-line px-3 py-1 text-sm hover:border-gold focus-visible:outline-2 focus-visible:outline-gold"
      @click="load(true)"
    >
      Show older
    </button>
  </main>
</template>
