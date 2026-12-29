import type { Risk } from '~/utils/trading';
import { fetchAccountId } from '~/composables/useAccountId';

const POLL_MS = 2000;

/** Shared by the banner and the pages. Null means unknown, for example after a failed request. */
export const useRisk = () => useState<Risk | null>('risk', () => null);

/** Keeps the shared state current. Used once, by the layout. */
export function useRiskPolling(enabled: () => boolean) {
  const risk = useRisk();
  let accountId: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  async function poll(): Promise<void> {
    clearTimeout(timer);
    if (enabled()) {
      const before = risk.value;
      try {
        accountId ??= await fetchAccountId();
        const answer = accountId
          ? await $fetch<Risk>(`/api/v1/accounts/${accountId}/risk`, { timeout: 5000, retry: 0 })
          : null;
        // A command confirmed meanwhile is newer than this answer.
        if (risk.value === before) risk.value = answer;
      } catch {
        risk.value = null;
      }
    } else {
      accountId = undefined;
      risk.value = null;
    }
    clearTimeout(timer);
    if (!stopped) timer = setTimeout(poll, POLL_MS);
  }
  onMounted(poll);
  // Signing in should not leave the state unknown until the next turn.
  watch(enabled, poll);
  onBeforeUnmount(() => {
    stopped = true;
    clearTimeout(timer);
  });
}
