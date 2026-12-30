<script setup lang="ts">
import type TradingControls from '~/components/TradingControls.vue';
import { fetchAccountId } from '~/composables/useAccountId';
import type { Mfa } from '~/utils/account';
import { formatInstant } from '~/utils/market';
import {
  codesText,
  codeText,
  operationText,
  positionText,
  resultInRisk,
  stateText,
  type OrderPage,
  type PositionPage,
  type Risk,
} from '~/utils/trading';

const REFRESH_MS = 3000;
const risk = useRisk();
const positions = ref<PositionPage['items'] | null>(null);
const orders = ref<OrderPage['items'] | null>(null);
const failed = ref(false);
const problem = ref('');
const codeNeeded = ref(false);
const controls = ref<InstanceType<typeof TradingControls> | null>(null);
let accountId: string | undefined;
let timer: ReturnType<typeof setInterval> | undefined;

const limits = computed(() => {
  const l = risk.value?.policy?.limits;
  if (!l) return [];
  return [
    ['Risk per trade', `${l.riskPerTradePct}%`],
    ['Daily loss', `${l.maxDailyLossPct}%`],
    ['Drawdown', `${l.maxDrawdownPct}%`],
    ['Entries per day', l.maxEntriesPerDay],
    ['Losses in a row', l.maxConsecutiveLosses],
    ['Reward / risk after costs', `at least ${l.minNetRewardRisk}`],
  ] as const;
});
const figures = computed(() => {
  const l = risk.value?.ledger;
  if (!l) return [];
  return [
    ['Equity', `$${l.equity}`],
    ['Balance', `$${l.balance}`],
    ['Open risk', `$${l.openRisk}`],
    ['Next trade may risk', l.nextTradeRisk === null ? 'Unknown' : `$${l.nextTradeRisk}`],
    ['Free margin', `$${l.marginFree}`],
    ['Loss today', `${l.dailyLossPct}%`],
    ['Drawdown', `${l.drawdownPct}%`],
    ['Entries today', l.entriesToday],
    ['Losses in a row', l.consecutiveLosses],
  ] as const;
});

async function load(): Promise<void> {
  try {
    accountId ??= await fetchAccountId();
    if (!accountId) throw new Error('No account');
    const [p, o] = await Promise.all([
      $fetch<PositionPage>(`/api/v1/accounts/${accountId}/positions`),
      $fetch<OrderPage>(`/api/v1/accounts/${accountId}/orders`),
    ]);
    positions.value = p.items;
    orders.value = o.items;
    failed.value = false;
  } catch {
    failed.value = true;
  }
}
async function command(name: string, body: object): Promise<void> {
  problem.value = '';
  try {
    accountId ??= await fetchAccountId();
    // Shown only once the server has confirmed it.
    risk.value = await $fetch<Risk>(`/api/v1/accounts/${accountId}/controls/${name}`, {
      method: 'POST',
      body,
      retry: 0,
    });
    controls.value?.reset();
    await load();
  } catch (error) {
    const data = (
      error as { data?: { code?: string; message?: string; details?: { reason?: string }[] } }
    ).data;
    if (data?.code === 'MFA_REQUIRED') codeNeeded.value = true;
    const reasons = (data?.details ?? []).flatMap((d) => d.reason ?? []).map(codeText);
    problem.value = data?.message
      ? `${data.message}. ${reasons.join(' ')}`
      : 'The server did not confirm this. Check the state above before trying again.';
  }
}
onMounted(() => {
  void load();
  // If this fails, the refusal of a command still says that a code is needed.
  $fetch('/api/v1/auth/mfa').then(
    (mfa) => (codeNeeded.value = (mfa as Mfa).enabled),
    () => undefined,
  );
  timer = setInterval(() => void load(), REFRESH_MS);
});
onBeforeUnmount(() => clearInterval(timer));
</script>

<template>
  <main class="mx-auto flex max-w-5xl flex-col gap-6 px-6 py-8">
    <div>
      <h1 class="text-2xl font-semibold">Trading</h1>
      <p class="mt-1 text-muted" data-testid="trading-origin">
        Pretend money against simulated prices and assumed costs. No broker is connected, and the
        results say nothing about real trading.
      </p>
    </div>
    <p v-if="problem" role="alert" class="text-bad">{{ problem }}</p>
    <p v-if="!risk" class="text-muted">The account state is unknown.</p>
    <template v-else>
      <TradingControls ref="controls" :risk="risk" :code-needed="codeNeeded" @command="command" />
      <section aria-labelledby="account">
        <h2 id="account" class="font-semibold">Simulated account</h2>
        <p v-if="!risk.ledger" class="mt-1 text-muted">Not read yet.</p>
        <dl
          v-else
          class="mt-2 grid grid-cols-2 gap-x-8 gap-y-3 sm:grid-cols-4"
          data-testid="ledger"
        >
          <div v-for="[label, value] in figures" :key="label">
            <dt class="text-sm text-muted">{{ label }}</dt>
            <dd class="tabular-nums">{{ value }}</dd>
          </div>
        </dl>
      </section>
      <section v-if="risk.policy" aria-labelledby="limits">
        <h2 id="limits" class="font-semibold">Limits, version {{ risk.policy.version }}</h2>
        <dl class="mt-2 grid grid-cols-2 gap-x-8 gap-y-3 sm:grid-cols-3">
          <div v-for="[label, value] in limits" :key="label">
            <dt class="text-sm text-muted">{{ label }}</dt>
            <dd class="tabular-nums">{{ value }}</dd>
          </div>
        </dl>
      </section>
    </template>

    <p v-if="failed" role="alert" class="text-bad">
      Could not be refreshed. The lists below may be out of date.
    </p>
    <section aria-labelledby="positions">
      <h2 id="positions" class="font-semibold">Positions</h2>
      <p v-if="positions?.length === 0" class="mt-1 text-muted">None yet.</p>
      <div v-else-if="positions" class="mt-2 overflow-x-auto">
        <table class="w-full text-left tabular-nums">
          <thead class="text-sm text-muted">
            <tr class="border-b border-line">
              <th class="py-2 pr-4 font-normal">Opened (Manila)</th>
              <th class="py-2 pr-4 font-normal">Side</th>
              <th class="py-2 pr-4 font-normal">Lots</th>
              <th class="py-2 pr-4 font-normal">Entry</th>
              <th class="py-2 pr-4 font-normal">Stop</th>
              <th class="py-2 pr-4 font-normal">Target</th>
              <th class="py-2 pr-4 font-normal">Status</th>
              <th class="py-2 font-normal">Result</th>
            </tr>
          </thead>
          <tbody data-testid="positions">
            <tr v-for="p in positions" :key="p.id" class="border-b border-line">
              <td class="py-2 pr-4">{{ formatInstant(p.openedAt, 'Asia/Manila') }}</td>
              <td class="py-2 pr-4">{{ p.side === 'BUY' ? 'Buy' : 'Sell' }}</td>
              <td class="py-2 pr-4">{{ p.openedQuantity }}</td>
              <td class="py-2 pr-4">{{ p.averageEntry }}</td>
              <td class="py-2 pr-4">{{ p.stopLoss ?? 'None' }}</td>
              <td class="py-2 pr-4">{{ p.takeProfit ?? 'None' }}</td>
              <td class="py-2 pr-4" :class="{ 'text-bad': p.status === 'OPEN_UNPROTECTED' }">
                {{ positionText(p) }}
              </td>
              <td class="py-2">
                <template v-if="p.status === 'CLOSED'"
                  >${{ p.realizedPnl }} ({{ resultInRisk(p) }})</template
                >
                <span v-else class="text-muted">Risk ${{ p.initialRisk }}</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
    <section aria-labelledby="orders">
      <h2 id="orders" class="font-semibold">Orders</h2>
      <p v-if="orders?.length === 0" class="mt-1 text-muted">
        None yet. Proposals the risk check refused are on the Decisions page.
      </p>
      <div v-else-if="orders" class="mt-2 overflow-x-auto">
        <table class="w-full text-left tabular-nums">
          <thead class="text-sm text-muted">
            <tr class="border-b border-line">
              <th class="py-2 pr-4 font-normal">Approved (Manila)</th>
              <th class="py-2 pr-4 font-normal">Order</th>
              <th class="py-2 pr-4 font-normal">Lots filled</th>
              <th class="py-2 pr-4 font-normal">State</th>
              <th class="py-2 font-normal">Why</th>
            </tr>
          </thead>
          <tbody data-testid="orders">
            <tr v-for="o in orders" :key="o.id" class="border-b border-line">
              <td class="py-2 pr-4">{{ formatInstant(o.createdAt, 'Asia/Manila') }}</td>
              <td class="py-2 pr-4">{{ operationText(o) }}</td>
              <td class="py-2 pr-4">{{ o.filledQuantity }} of {{ o.intent.quantity }}</td>
              <td class="py-2 pr-4" :class="{ 'text-bad': o.state === 'UNKNOWN' }">
                {{ stateText(o.state) }}
              </td>
              <td class="py-2 text-muted">{{ codesText(o.reasons) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </main>
</template>
