<script setup lang="ts">
import type { SystemStatus } from '~/composables/useSystem';
import { runText, type Risk } from '~/utils/trading';

const props = defineProps<{
  status: SystemStatus | null;
  /** Left out where nobody is signed in. Null means unknown. */
  risk?: Risk | null;
}>();
</script>

<template>
  <div
    data-testid="mode-banner"
    role="status"
    class="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-b border-line bg-panel px-6 py-3"
  >
    <template v-if="props.status">
      <strong class="text-gold">{{ props.status.effectiveMode }}</strong>
      <span>Simulated execution. No broker is connected.</span>
      <span
        v-if="props.risk !== undefined"
        data-testid="run-banner"
        :class="props.risk?.runState === 'PAUSED' ? 'text-muted' : 'font-semibold'"
        >{{ runText(props.risk) }}</span
      >
    </template>
    <strong v-else class="text-bad">Mode unknown. The control plane is not responding.</strong>
  </div>
</template>
