<script setup lang="ts">
import { isUsable, reasonLabels, statusLabel, type MarketHealth } from '~/utils/market';

const props = defineProps<{ health: MarketHealth | null }>();
</script>

<template>
  <div data-testid="market-health" role="status">
    <strong :class="isUsable(props.health) ? 'text-good' : 'text-bad'">
      {{ statusLabel(props.health) }}
    </strong>
    <span v-for="reason in reasonLabels(props.health)" :key="reason" class="ml-2 text-muted">
      {{ reason }}
    </span>
  </div>
</template>
