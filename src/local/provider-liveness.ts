import { AsyncLocalStorage } from 'node:async_hooks';

export const PROVIDER_TIMING = { acceptanceMs: 30_000, silenceMs: 90_000 };

// MillionSeek queues for 16–18 s even on tiny requests. Large prompts need
// time to clear the queue and prefill before the HTTP stream is accepted.
const millionSeekTiming = { ...PROVIDER_TIMING, acceptanceMs: 120_000 };
export const providerTiming = (id: string, acceptanceTimeoutMs?: number) => acceptanceTimeoutMs === undefined
  ? id === 'millionseek' ? millionSeekTiming : PROVIDER_TIMING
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
