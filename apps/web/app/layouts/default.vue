<script setup lang="ts">
const { data: status } = await useSystemStatus();
const route = useRoute();
const risk = useRisk();
useRiskPolling(() => route.path !== '/login');
const links = [
  { to: '/', label: 'Overview' },
  { to: '/chart', label: 'Chart' },
  { to: '/proposals', label: 'Proposals' },
  { to: '/decisions', label: 'Decisions' },
  { to: '/trading', label: 'Trading' },
  { to: '/backtests', label: 'Backtests' },
  { to: '/calendar', label: 'Calendar' },
];

async function signOut(): Promise<void> {
  await $fetch('/api/v1/auth/logout', { method: 'POST' }).catch(() => undefined);
  await navigateTo('/login');
}
</script>

<template>
  <div class="min-h-screen">
    <ModeBanner :status="status ?? null" :risk="route.path === '/login' ? undefined : risk" />
    <nav
      v-if="route.path !== '/login'"
      aria-label="Main"
      class="flex items-center gap-5 border-b border-line px-6 py-2"
    >
      <NuxtLink
        v-for="link in links"
        :key="link.to"
        :to="link.to"
        class="py-1 text-muted hover:text-ink focus-visible:outline-2 focus-visible:outline-gold"
        exact-active-class="!text-ink underline decoration-gold decoration-2 underline-offset-8"
      >
        {{ link.label }}
      </NuxtLink>
      <NuxtLink
        to="/account"
        class="ml-auto py-1 text-muted hover:text-ink focus-visible:outline-2 focus-visible:outline-gold"
        exact-active-class="!text-ink underline decoration-gold decoration-2 underline-offset-8"
      >
        Account
      </NuxtLink>
      <button
        type="button"
        class="py-1 text-muted hover:text-ink focus-visible:outline-2 focus-visible:outline-gold"
        @click="signOut"
      >
        Sign out
      </button>
    </nav>
    <slot />
  </div>
</template>
