import { AsyncLocalStorage } from 'node:async_hooks';

export const PROVIDER_TIMING = { acceptanceMs: 30_000, silenceMs: 90_000 };

export const providerTiming = (_id: string, acceptanceTimeoutMs?: number) => acceptanceTimeoutMs === undefined
  ? PROVIDER_TIMING
  : { ...PROVIDER_TIMING, acceptanceMs: acceptanceTimeoutMs };

export interface ProviderLiveness {
  caller: AbortSignal;
  awaitAcceptance(): void;
  accept(): void;
  activity(): void;
}

const liveness = new AsyncLocalStorage<ProviderLiveness>();
export const withProviderLiveness = <T>(hooks: ProviderLiveness, work: () => T) => liveness.run(hooks, work);
export const providerLiveness = () => liveness.getStore();
