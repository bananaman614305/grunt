import { AsyncLocalStorage } from 'node:async_hooks';
import { asRecord } from './plain-object.js';

export const PROVIDER_TIMING = { acceptanceMs: 30_000, silenceMs: 90_000 };

export const providerTiming = (acceptanceTimeoutMs?: number) => acceptanceTimeoutMs === undefined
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

export function abortable<T>(operation: Promise<T> | (() => Promise<T>), signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    // An eager operation may have triggered the abort during dispatch.
    // Observe its rejection even though the caller already has a reason.
    if (typeof operation !== 'function') void operation.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    const promise = typeof operation === 'function' ? Promise.resolve().then(() => {
      signal.throwIfAborted();
      return operation();
    }) : operation;
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); }
    );
  });
}

export class ResponseTooLarge extends Error {}

export async function readBoundedBytes(response: Response, signal: AbortSignal, maxBytes: number, mode: 'full' | 'prefix' = 'full'): Promise<Buffer> {
  const contentLength = Number(response.headers.get('content-length'));
  if (mode === 'full' && Number.isFinite(contentLength) && contentLength > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw new ResponseTooLarge('Response body too large');
  }
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  let cancelOnce: Promise<void> | undefined;
  const cancelReader = () => (cancelOnce ??= reader.cancel().catch(() => {}));
  const onAbort = () => { void cancelReader(); };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const part = await abortable(reader.read(), signal);
      signal.throwIfAborted();
      if (part.done) break;
      if (part.value.byteLength) providerLiveness()?.activity();
      if (mode === 'prefix' && size + part.value.byteLength >= maxBytes) {
        chunks.push(part.value.subarray(0, maxBytes - size));
        break;
      }
      size += part.value.byteLength;
      if (size > maxBytes) throw new ResponseTooLarge('Response body too large');
      chunks.push(part.value);
    }
    return Buffer.concat(chunks);
  } finally {
    signal.removeEventListener('abort', onAbort);
    void cancelReader();
    try { reader.releaseLock(); } catch { /* Reader already released. */ }
  }
}

export async function readBoundedText(response: Response, signal: AbortSignal, maxBytes: number): Promise<string> {
  return (await readBoundedBytes(response, signal, maxBytes)).toString('utf8');
}

export async function readBoundedJson(response: Response, signal: AbortSignal, maxBytes: number, empty: 'object' | 'reject' = 'object'): Promise<Record<string, unknown>> {
  const text = await readBoundedText(response, signal, maxBytes);
  if (empty === 'object' && !text.trim()) return {};
  return asRecord(JSON.parse(text.replace(/^\uFEFF/u, ''))) ?? {};
}
