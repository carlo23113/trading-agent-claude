<script setup lang="ts">
import { formatAge } from '~/utils/market';

const { data: readiness, refresh, status: loading } = await useReadiness();
const { latest, loaded } = useMarket();
const { news, newsLoaded } = useNews();
const risk = useRisk();
const figures = computed(() => {
  const l = risk.value?.ledger;
  return [
    ['Simulated equity', l && `$${l.equity}`],
    ['Open risk', l && `$${l.openRisk}`],
    ['Loss today', l && `${l.dailyLossPct}%`],
  ] as const;
});
</script>

<template>
  <main class="mx-auto grid max-w-5xl gap-6 px-6 py-8 md:grid-cols-2">
    <h1 class="text-2xl font-semibold md:col-span-2">XAUUSD desk</h1>

    <section class="rounded border border-line bg-panel p-5" aria-labelledby="account">
      <h2 id="account" class="mb-2 font-semibold">Account and market</h2>
      <dl class="divide-y divide-line">
        <div class="flex justify-between py-2">
          <dt>Simulated bid / ask</dt>
          <dd v-if="latest?.quote" data-testid="quote" class="tabular-nums">
            {{ latest.quote.bid }} / {{ latest.quote.ask }}
            <span class="text-muted">({{ formatAge(latest.health.quoteAgeMs) }} old)</span>
          </dd>
          <dd v-else class="text-muted">Unavailable</dd>
        </div>
        <div v-for="[label, value] in figures" :key="label" class="flex justify-between py-2">
          <dt>{{ label }}</dt>
          <dd v-if="value" class="tabular-nums" data-testid="figure">{{ value }}</dd>
          <dd v-else class="text-muted">Unavailable</dd>
        </div>
      </dl>
      <MarketHealth v-if="loaded" :health="latest?.health ?? null" class="mt-3" />
      <NewsState v-if="newsLoaded" :news="news" zone="Asia/Manila" :now="Date.now()" class="mt-2" />
    </section>

    <section class="rounded border border-line bg-panel p-5" aria-labelledby="services">
      <div class="mb-2 flex items-center justify-between">
        <h2 id="services" class="font-semibold">Services</h2>
        <button
          type="button"
          class="rounded border border-line px-3 py-1 text-sm hover:border-gold focus-visible:outline-2 focus-visible:outline-gold disabled:opacity-60"
          :disabled="loading === 'pending'"
          @click="refresh()"
        >
          Check again
        </button>
      </div>
      <ReadinessList :readiness="readiness ?? null" />
    </section>
  </main>
</template>
