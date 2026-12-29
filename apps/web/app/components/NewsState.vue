<script setup lang="ts">
import { countdown, newsLabel, newsReason, type NewsStatus } from '~/utils/calendar';
import { formatInstant, type Zone } from '~/utils/market';

const props = defineProps<{ news: NewsStatus | null; zone: Zone; now: number }>();
const tone = computed(() =>
  !props.news || props.news.riskFlag === 'BLOCKED'
    ? 'text-bad'
    : props.news.riskFlag === 'ELEVATED'
      ? 'text-gold'
      : 'text-good',
);
</script>

<template>
  <div data-testid="news-state" role="status">
    <strong :class="tone">{{ newsLabel(news) }}</strong>
    <span v-for="reason in news?.reasons ?? []" :key="reason" class="ml-2 text-muted">
      {{ newsReason(reason) }}
    </span>
    <span v-if="news?.blockedUntil" class="ml-2 text-muted">
      Until {{ formatInstant(news.blockedUntil, zone) }} ({{ countdown(news.blockedUntil, now) }}).
    </span>
    <span v-else-if="news?.riskFlag !== 'BLOCKED' && news?.nextBlackoutAt" class="ml-2 text-muted">
      Next block {{ formatInstant(news.nextBlackoutAt, zone) }} ({{
        countdown(news.nextBlackoutAt, now)
      }}).
    </span>
  </div>
</template>
