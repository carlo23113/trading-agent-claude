<script setup lang="ts">
import { codesText, codeText, isStalled, runText, stallText, type Risk } from '~/utils/trading';

const props = defineProps<{ risk: Risk; codeNeeded?: boolean }>();
const emit = defineEmits<{ command: [name: string, body: object] }>();
defineExpose({ reset });

/** Which confirmation is open. Pausing and halting need none. */
const asking = ref<'start' | 'review' | 'flatten' | null>(null);
const password = ref('');
const code = ref('');
const note = ref('');
function reset(): void {
  asking.value = null;
  password.value = '';
  code.value = '';
  note.value = '';
}
function ask(name: 'start' | 'review' | 'flatten'): void {
  reset();
  asking.value = name;
}
function confirm(): void {
  const proof = { password: password.value, ...(props.codeNeeded ? { code: code.value } : {}) };
  if (asking.value === 'start')
    emit('command', 'start', { ...proof, stopEpoch: props.risk.stopEpoch });
  if (asking.value === 'review') emit('command', 'review', { ...proof, note: note.value });
  if (asking.value === 'flatten') emit('command', 'flatten', { confirm: 'CLOSE ALL' });
}
const button =
  'rounded border border-line px-3 py-1.5 hover:border-gold focus-visible:outline-2 focus-visible:outline-gold disabled:opacity-60 disabled:hover:border-line';
const field =
  'rounded border border-line bg-page px-3 py-1.5 focus-visible:outline-2 focus-visible:outline-gold';
</script>

<template>
  <section class="rounded border border-line bg-panel p-5" aria-labelledby="controls">
    <h2 id="controls" class="font-semibold">Entries</h2>
    <p class="mt-1" data-testid="run-state">
      {{ runText(risk) }}
      <span v-if="risk.reason" class="text-muted">{{ codeText(risk.reason) }}</span>
    </p>
    <p v-if="isStalled(risk)" class="mt-1 text-bad" data-testid="stalled">{{ stallText(risk) }}</p>
    <p v-if="risk.closingAll" class="mt-1 text-muted">Closing all positions.</p>
    <p
      v-if="risk.runState === 'PAUSED' && risk.blockers.length"
      class="mt-1 text-sm text-muted"
      data-testid="blockers"
    >
      Cannot start yet: {{ codesText(risk.blockers) }}
    </p>
    <div class="mt-4 flex flex-wrap gap-2">
      <button
        v-if="risk.runState === 'PAUSED'"
        type="button"
        :class="button"
        :disabled="risk.blockers.length > 0"
        @click="ask('start')"
      >
        Start entries
      </button>
      <button
        v-if="risk.runState === 'RUNNING'"
        type="button"
        :class="button"
        @click="emit('command', 'pause', {})"
      >
        Pause entries
      </button>
      <button
        v-if="risk.runState !== 'HALTED'"
        type="button"
        :class="[button, 'text-bad']"
        @click="emit('command', 'halt', {})"
      >
        Halt
      </button>
      <button v-else type="button" :class="button" @click="ask('review')">Review halt</button>
      <button type="button" :class="[button, 'text-bad']" @click="ask('flatten')">
        Close all positions
      </button>
    </div>
    <p class="mt-3 text-sm text-muted">
      Pausing and halting leave open positions and their stops in place. A halt must be reviewed
      before entries can start again.
    </p>

    <form v-if="asking" class="mt-4 border-t border-line pt-4" @submit.prevent="confirm">
      <p v-if="asking === 'start'">
        The worker will open simulated positions from selected proposals that pass the risk limits.
      </p>
      <p v-else-if="asking === 'review'">
        Say what you found. Drawdown will be measured from the current equity.
      </p>
      <p v-else>
        This pauses entries and closes every open simulated position at the market price.
      </p>
      <label v-if="asking === 'review'" class="mt-3 flex flex-col gap-1">
        <span class="text-sm text-muted">What you found</span>
        <textarea v-model="note" required minlength="10" maxlength="500" rows="2" :class="field" />
      </label>
      <label v-if="asking !== 'flatten'" class="mt-3 flex max-w-xs flex-col gap-1">
        <span class="text-sm text-muted">Your password</span>
        <input
          v-model="password"
          type="password"
          required
          autocomplete="current-password"
          :class="field"
        />
      </label>
      <label v-if="codeNeeded && asking !== 'flatten'" class="mt-3 flex max-w-xs flex-col gap-1">
        <span class="text-sm text-muted">Code from your authenticator app</span>
        <input
          v-model="code"
          required
          inputmode="numeric"
          autocomplete="one-time-code"
          :class="field"
        />
      </label>
      <div class="mt-3 flex gap-2">
        <button type="submit" :class="button">
          {{
            asking === 'start'
              ? 'Confirm start'
              : asking === 'review'
                ? 'End the halt'
                : 'Confirm close all'
          }}
        </button>
        <button type="button" :class="button" @click="reset">Cancel</button>
      </div>
    </form>
  </section>
</template>
