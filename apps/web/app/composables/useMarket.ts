import type { Api } from '@xau/contracts';
import type { LatestMarket } from '~/utils/market';

type Account = Api.components['schemas']['AccountDto'];
const POLL_MS = 2000;

/**
 * Polls the first account's market view while the component is mounted. After a failed request
 * the value becomes null, so an old price is never left on screen as if it were current.
 */
export function useMarket() {
  const latest = ref<LatestMarket | null>(null);
  const loaded = ref(false);
  let accountId: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  async function poll(): Promise<void> {
    try {
      accountId ??= (await $fetch<Account[]>('/api/v1/accounts'))[0]?.id;
      latest.value = accountId
        ? await $fetch<LatestMarket>('/api/v1/market/snapshot/latest', {
            query: { accountId },
            timeout: 5000,
            retry: 0,
          })
        : null;
    } catch (error) {
      latest.value = null;
      if ((error as { statusCode?: number }).statusCode === 401) await navigateTo('/login');
    }
    loaded.value = true;
    if (!stopped) timer = setTimeout(poll, POLL_MS);
  }

  onMounted(poll);
  onBeforeUnmount(() => {
    stopped = true;
    clearTimeout(timer);
  });
  return { latest, loaded };
}
