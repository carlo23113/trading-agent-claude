import type { NewsStatus } from '~/utils/calendar';

const POLL_MS = 10_000;

/** Polls the news block. After a failed request the value is null, shown as unknown. */
export function useNews() {
  const news = ref<NewsStatus | null>(null);
  const newsLoaded = ref(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  async function poll(): Promise<void> {
    news.value = await $fetch<NewsStatus>('/api/v1/calendar/status', {
      timeout: 5000,
      retry: 0,
    }).catch(() => null);
    newsLoaded.value = true;
    if (!stopped) timer = setTimeout(poll, POLL_MS);
  }
  onMounted(poll);
  onBeforeUnmount(() => {
    stopped = true;
    clearTimeout(timer);
  });
  return { news, newsLoaded };
}
