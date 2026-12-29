import type { Api } from '@xau/contracts';

type Account = Api.components['schemas']['AccountDto'];

/** The first account the user owns, or undefined. */
export async function fetchAccountId(): Promise<string | undefined> {
  return (await $fetch<Account[]>('/api/v1/accounts'))[0]?.id;
}
