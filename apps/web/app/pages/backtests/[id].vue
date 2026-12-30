<script setup lang="ts">
import {
  caseOf,
  CHOOSER_NAMES,
  dollars,
  orNone,
  periodText,
  rangeText,
  ranked,
  refusalText,
  SEGMENT_NAMES,
  splitName,
  STRESS_NAMES,
  type BacktestDetail,
  type Chooser,
  type SegmentKey,
} from '~/utils/backtests';

const route = useRoute();
const id = computed(() => String(route.params['id']));
const run = ref<BacktestDetail | null>(null);
const failed = ref(false);
const segmentKey = ref<SegmentKey>('TEST');
const chooser = ref<Chooser>('RULE');
const choosers = Object.keys(CHOOSER_NAMES) as Chooser[];

onMounted(async () => {
  try {
    run.value = await $fetch<BacktestDetail>(`/api/v1/backtests/${id.value}`);
  } catch {
    failed.value = true;
  }
});
const report = computed(() => run.value?.report ?? null);
const segment = computed(() => report.value?.segments.find((s) => s.key === segmentKey.value));
const compared = computed(() =>
  segment.value ? choosers.map((c) => caseOf(segment.value!, c)) : [],
);
const shown = computed(() => segment.value && caseOf(segment.value, chooser.value));
const stressed = computed(
  () => segment.value?.results.filter((r) => r.chooser === chooser.value) ?? [],
);
const facts = computed(() => {
  const m = shown.value?.metrics;
  if (!m) return [];
  return [
    ['Win rate', orNone(m.winRatePct, '%')],
    ['Average win', dollars(m.averageWin)],
    ['Average loss', dollars(m.averageLoss)],
    ['Profit factor', orNone(m.profitFactor)],
    ['Time in a trade', `${m.exposurePct}%`],
    ['Time below an earlier high', `${m.underwaterPct}%`],
    ['Sharpe / Sortino, yearly', `${orNone(m.sharpe)} / ${orNone(m.sortino)}`],
    ['Costs, included above', dollars(m.costs.total)],
  ] as const;
});
const choice =
  'block rounded border border-transparent px-3 py-1 peer-checked:border-gold peer-checked:bg-panel peer-focus-visible:outline-2 peer-focus-visible:outline-gold';
const link =
  'underline decoration-gold underline-offset-4 focus-visible:outline-2 focus-visible:outline-gold';
</script>

<template>
  <main class="mx-auto flex max-w-5xl flex-col gap-8 px-6 py-8">
    <p v-if="failed" role="alert" class="text-bad">This backtest could not be loaded.</p>
    <p v-else-if="!run" class="text-muted">Loading…</p>
    <p v-else-if="!report || !segment" class="text-muted">This backtest has no report.</p>
    <template v-else>
      <div>
        <h1 class="text-2xl font-semibold">
          Backtest, {{ periodText(report.config.from, report.config.to) }}
        </h1>
        <p class="mt-1 text-muted">
          Hypothetical results on simulated prices.
          {{ report.strategies.map((s) => `${s.strategyId} ${s.version}`).join(', ') }}
        </p>
        <ul class="mt-3 list-disc pl-5" data-testid="warnings">
          <li v-for="warning in report.warnings" :key="warning">{{ warning }}</li>
          <li v-if="run.testLooks > 1">
            {{ run.testLooks }} finished runs have used this test period, so it is no longer unseen.
          </li>
        </ul>
      </div>

      <div class="flex flex-wrap gap-6">
        <fieldset class="flex flex-wrap gap-1">
          <legend class="sr-only">Part of the period</legend>
          <label v-for="s in report.segments" :key="s.key" class="cursor-pointer">
            <input
              v-model="segmentKey"
              type="radio"
              name="segment"
              :value="s.key"
              class="peer sr-only"
            />
            <span :class="choice">{{ SEGMENT_NAMES[s.key] }}</span>
          </label>
        </fieldset>
        <fieldset class="flex gap-1">
          <legend class="sr-only">Who chooses</legend>
          <label v-for="c in choosers" :key="c" class="cursor-pointer">
            <input v-model="chooser" type="radio" name="chooser" :value="c" class="peer sr-only" />
            <span :class="choice">{{ CHOOSER_NAMES[c] }}</span>
          </label>
        </fieldset>
      </div>

      <section aria-labelledby="compare">
        <h2 id="compare" class="font-semibold">
          {{ SEGMENT_NAMES[segment.key] }}, {{ periodText(segment.from, segment.to) }}
        </h2>
        <div class="mt-2 overflow-x-auto">
          <table class="w-full text-left tabular-nums">
            <thead class="text-sm text-muted">
              <tr class="border-b border-line">
                <th class="py-2 pr-4 font-normal">Choice made by</th>
                <th class="py-2 pr-4 font-normal">Trades</th>
                <th class="py-2 pr-4 font-normal">Net result</th>
                <th class="py-2 pr-4 font-normal">Average per trade, in risk units</th>
                <th class="py-2 pr-4 font-normal">95% range</th>
                <th class="py-2 font-normal">Largest drawdown</th>
              </tr>
            </thead>
            <tbody data-testid="compare">
              <tr class="border-b border-line">
                <td class="py-2 pr-4">Not trading</td>
                <td class="py-2 pr-4">0</td>
                <td class="py-2 pr-4">$0.00</td>
                <td class="py-2 pr-4">n/a</td>
                <td class="py-2 pr-4">n/a</td>
                <td class="py-2">0.00%</td>
              </tr>
              <tr v-for="c in compared" :key="c.chooser" class="border-b border-line">
                <td class="py-2 pr-4">{{ CHOOSER_NAMES[c.chooser] }}</td>
                <td class="py-2 pr-4">{{ c.metrics.trades }}</td>
                <td class="py-2 pr-4">{{ dollars(c.metrics.netPnl) }}</td>
                <td class="py-2 pr-4">{{ orNone(c.metrics.averageR) }}</td>
                <td class="py-2 pr-4">{{ rangeText(c.metrics.averageRRange) }}</td>
                <td class="py-2">
                  {{ c.metrics.maxDrawdownPct }}%<span v-if="c.halts.length" class="text-bad"
                    >, halted {{ c.halts.length }}×</span
                  >
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <EquityChart
        :points="segment.equity[chooser]"
        :label="`Simulated equity, ${CHOOSER_NAMES[chooser].toLowerCase()}`"
      />
      <dl class="grid grid-cols-2 gap-x-8 gap-y-3 sm:grid-cols-4">
        <div v-for="[label, value] in facts" :key="label">
          <dt class="text-sm text-muted">{{ label }}</dt>
          <dd class="tabular-nums">{{ value }}</dd>
        </div>
      </dl>

      <section aria-labelledby="stress">
        <h2 id="stress" class="font-semibold">If costs were worse</h2>
        <p class="mt-1 text-sm text-muted">
          Higher costs also make the risk check refuse more trades, so the number of trades changes.
        </p>
        <div class="mt-2 overflow-x-auto">
          <table class="w-full text-left tabular-nums">
            <thead class="text-sm text-muted">
              <tr class="border-b border-line">
                <th class="py-2 pr-4 font-normal">Costs</th>
                <th class="py-2 pr-4 font-normal">Trades</th>
                <th class="py-2 pr-4 font-normal">Net result</th>
                <th class="py-2 font-normal">Average per trade, in risk units</th>
              </tr>
            </thead>
            <tbody data-testid="stress">
              <tr v-for="c in stressed" :key="c.stress" class="border-b border-line">
                <td class="py-2 pr-4">{{ STRESS_NAMES[c.stress] }}</td>
                <td class="py-2 pr-4">{{ c.metrics.trades }}</td>
                <td class="py-2 pr-4">{{ dollars(c.metrics.netPnl) }}</td>
                <td class="py-2">{{ orNone(c.metrics.averageR) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section v-if="segment.splits.length" aria-labelledby="splits">
        <h2 id="splits" class="font-semibold">Fixed rule, split up</h2>
        <div class="mt-2 overflow-x-auto">
          <table class="w-full text-left tabular-nums">
            <thead class="text-sm text-muted">
              <tr class="border-b border-line">
                <th class="py-2 pr-4 font-normal">Trades</th>
                <th class="py-2 pr-4 font-normal">Number</th>
                <th class="py-2 pr-4 font-normal">Won</th>
                <th class="py-2 font-normal">Net result</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="s in segment.splits" :key="s.by + s.value" class="border-b border-line">
                <td class="py-2 pr-4">{{ splitName(s) }}</td>
                <td class="py-2 pr-4">{{ s.stats.trades }}</td>
                <td class="py-2 pr-4">{{ s.stats.wins }}</td>
                <td class="py-2">{{ dollars(s.stats.netPnl) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section v-if="shown && ranked(shown.refused).length" aria-labelledby="refused">
        <h2 id="refused" class="font-semibold">Why proposals were not traded</h2>
        <ul class="mt-2">
          <li v-for="[code, n] in ranked(shown.refused)" :key="code" class="tabular-nums">
            {{ n }}× {{ refusalText(code) }}
          </li>
        </ul>
      </section>

      <section aria-labelledby="assumptions">
        <h2 id="assumptions" class="font-semibold">Assumptions</h2>
        <ul class="mt-2 list-disc pl-5 text-muted">
          <li v-for="a in report.assumptions" :key="a">{{ a }}</li>
        </ul>
        <p class="mt-4 flex flex-wrap gap-6">
          <a :href="`/api/v1/backtests/${id}/report.json`" :class="link">Full report (JSON)</a>
          <a :href="`/api/v1/backtests/${id}/trades.csv`" :class="link">Trades (CSV)</a>
        </p>
        <p class="mt-3 text-sm break-all text-muted">
          Report {{ run.reportHash }}<br />Data {{ report.dataset.checksum }}<br />Code
          {{ run.codeVersion ?? 'unknown' }}
        </p>
      </section>
    </template>
  </main>
</template>
