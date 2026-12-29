<script setup lang="ts">
const [{ data: status }, { data: readiness, refresh, status: loading }] = await Promise.all([
  useSystemStatus(),
  useReadiness(),
]);
const unavailable = ['Account equity', 'Open risk', 'Daily drawdown', 'Last quote'];
</script>

<template>
  <div class="min-h-screen">
    <ModeBanner :status="status ?? null" />
    <main class="mx-auto grid max-w-5xl gap-6 px-6 py-8 md:grid-cols-2">
      <h1 class="text-2xl font-semibold md:col-span-2">{{ status?.symbol ?? 'XAUUSD' }} desk</h1>

      <section class="rounded border border-line bg-panel p-5" aria-labelledby="account">
        <h2 id="account" class="mb-2 font-semibold">Account and market</h2>
        <dl class="divide-y divide-line">
          <div v-for="label in unavailable" :key="label" class="flex justify-between py-2">
            <dt>{{ label }}</dt>
            <dd class="text-muted">Unavailable</dd>
          </div>
        </dl>
        <p class="mt-3 text-sm text-muted">
          No account or market feed is connected yet, so there are no figures to show.
        </p>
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
  </div>
</template>
