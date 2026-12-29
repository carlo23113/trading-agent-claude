<script setup lang="ts">
import { fetchAccountId } from '~/composables/useAccountId';
import { formatInstant } from '~/utils/market';
import { codesText } from '~/utils/trading';
import {
  decidedBy,
  decisionLabel,
  explanation,
  type DecisionItem,
  type DecisionPage,
} from '~/utils/decisions';

const REFRESH_MS = 15_000;
const views = [
  { value: 'SELECT', label: 'Selected' },
  { value: 'ALL', label: 'All decisions' },
] as const;
const view = ref<(typeof views)[number]['value']>('SELECT');
const items = ref<DecisionItem[] | null>(null);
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
      ? await $fetch<DecisionPage>(`/api/v1/accounts/${accountId}/decisions`, {
          query: {
            action: view.value === 'ALL' ? undefined : view.value,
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
    <h1 class="text-2xl font-semibold">Decisions</h1>
    <p class="text-muted" data-testid="decision-origin">
      After each M5 bar, a model may pick one proposal or wait. This model is a fixed rule standing
      in for a real one, so it shows that the process works, not that the choices are good. Prices
      are simulated. The risk check has the last word on every selection.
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
      {{
        view === 'ALL' ? 'No decisions have been recorded yet.' : 'Nothing has been selected yet.'
      }}
    </p>
    <div v-else-if="items" class="overflow-x-auto">
      <table class="w-full text-left tabular-nums">
        <thead class="text-sm text-muted">
          <tr class="border-b border-line">
            <th class="py-2 pr-4 font-normal">Bar closed (Manila)</th>
            <th class="py-2 pr-4 font-normal">Decision</th>
            <th class="py-2 pr-4 font-normal">Why</th>
            <th class="py-2 font-normal">Decided by</th>
          </tr>
        </thead>
        <tbody data-testid="decisions">
          <tr v-for="item in items" :key="item.id" class="border-b border-line align-top">
            <td class="py-2 pr-4 whitespace-nowrap">
              {{ formatInstant(item.barCloseAt, 'Asia/Manila') }}
            </td>
            <td class="py-2 pr-4">
              {{ decisionLabel(item) }}
              <span v-if="item.candidate" class="block text-sm text-muted">
                Entry {{ item.candidate.entryMin }} to {{ item.candidate.entryMax }}, stop
                {{ item.candidate.stopLoss }}, target {{ item.candidate.takeProfit }}
              </span>
              <span v-if="item.riskCheck" class="block text-sm" data-testid="risk-check">
                {{
                  item.riskCheck.verdict === 'APPROVED'
                    ? 'Passed the risk check'
                    : `Refused by the risk check: ${codesText(item.riskCheck.reasons)}`
                }}
              </span>
            </td>
            <td class="max-w-md py-2 pr-4 break-words" :class="{ 'text-bad': item.run.errorCode }">
              {{ explanation(item) }}
              <span v-if="item.decision.evidenceIds.length" class="block text-sm text-muted">
                Evidence: {{ item.decision.evidenceIds.join(', ') }}
              </span>
            </td>
            <td class="py-2 text-muted">{{ decidedBy(item) }}</td>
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
