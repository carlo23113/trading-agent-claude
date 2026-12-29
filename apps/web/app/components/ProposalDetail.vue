<script setup lang="ts">
import { formatInstant, type Zone } from '~/utils/market';
import { evidenceLabel, isExpired, rewardRisk, type Evaluation } from '~/utils/proposals';

const props = defineProps<{ item: Evaluation; zone: Zone; now: number }>();
const candidate = computed(() => props.item.evaluation.candidates[0]!);
const levels = computed(() => [
  ['Entry', `${candidate.value.entryMin} to ${candidate.value.entryMax}`],
  ['Stop', candidate.value.stopLoss],
  ['Target', candidate.value.takeProfit],
  ['Reward / risk', `${rewardRisk(candidate.value)} before costs`],
]);
</script>

<template>
  <section class="rounded border border-line bg-panel p-5" aria-labelledby="proposal">
    <h2 id="proposal" class="font-semibold">
      {{ candidate.side === 'BUY' ? 'Buy' : 'Sell' }} proposal,
      {{ formatInstant(item.barCloseAt, zone) }}
    </h2>
    <p class="mt-1 text-sm text-muted" data-testid="proposal-state">
      Simulated. No order was placed.
      {{
        isExpired(candidate, now)
          ? `Expired ${formatInstant(candidate.expiresAt, zone)}.`
          : `Valid until ${formatInstant(candidate.expiresAt, zone)}.`
      }}
    </p>
    <dl class="mt-3 grid gap-x-8 gap-y-2 sm:grid-cols-4">
      <div v-for="[label, value] in levels" :key="label">
        <dt class="text-sm text-muted">{{ label }}</dt>
        <dd class="tabular-nums">{{ value }}</dd>
      </div>
    </dl>
    <h3 class="mt-4 text-sm text-muted">
      Evidence from {{ item.evaluation.strategyId }} {{ item.evaluation.strategyVersion }}
    </h3>
    <ul class="mt-1 divide-y divide-line" data-testid="evidence">
      <li
        v-for="fact in item.evaluation.evidence"
        :key="fact.evidenceId"
        class="flex flex-wrap justify-between gap-x-6 py-1.5"
      >
        <span>{{ evidenceLabel(fact.kind) }}, {{ fact.timeframe }}</span>
        <span class="tabular-nums text-muted">
          <template v-if="fact.price">{{ fact.price }}, </template>
          bar {{ formatInstant(fact.barOpenAt, zone) }}, known
          {{ formatInstant(fact.availableAt, zone) }}
        </span>
      </li>
    </ul>
  </section>
</template>
