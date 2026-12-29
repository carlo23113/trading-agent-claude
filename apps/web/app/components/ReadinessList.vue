<script setup lang="ts">
import type { Readiness } from '~/composables/useSystem';

const props = defineProps<{ readiness: Readiness | null }>();
const labels = { database: 'PostgreSQL', redis: 'Redis', analysis: 'Analysis service' } as const;
const rows = computed(() =>
  (Object.keys(labels) as (keyof typeof labels)[]).map((key) => ({
    key,
    label: labels[key],
    state: props.readiness?.checks?.[key] ?? 'unknown',
  })),
);
</script>

<template>
  <dl class="divide-y divide-line">
    <div v-for="row in rows" :key="row.key" class="flex justify-between py-2">
      <dt>{{ row.label }}</dt>
      <dd :data-testid="`check-${row.key}`" :class="row.state === 'up' ? 'text-good' : 'text-bad'">
        {{ row.state }}
      </dd>
    </div>
  </dl>
</template>
