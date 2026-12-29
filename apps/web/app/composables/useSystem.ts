import type { Api } from '@xau/contracts';

type Schemas = Api.components['schemas'];
export type SystemStatus = Schemas['SystemStatusDto'];
export type Readiness = Schemas['ReadinessDto'];

/** Null data means "unknown". Callers must show that, never a default. */
export const useSystemStatus = () => useFetch<SystemStatus>('/api/v1/system/status');

export const useReadiness = () =>
  useFetch<Readiness>('/api/v1/ready', {
    // 503 still carries a readiness body worth showing.
    ignoreResponseError: true,
  });
