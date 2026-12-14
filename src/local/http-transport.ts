import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import { SourceError } from './source-contract.js';
import { providerLiveness } from './provider-liveness.js';

export function isPublicResolvedAddress(address: string): boolean {
  if (!isIP(address)) return false;
  try { return ipaddr.process(address).range() === 'unicast'; } catch { return false; }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function abortable<T>(operation: Promise<T> | (() => Promise<T>), signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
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

export interface ActivityTimeout {
  readonly signal: AbortSignal;
  touch(): void;
  clear(): void;
}

/**
 * Activity-aware request deadline: bounds initial connect/headers (or buffered JSON reads)
 * at `timeoutMs`, and resets on every meaningful stream progress event via `touch()` so
 * healthy long-running streams are never killed by a flat wall-clock cutoff.
 * Fixed deadlines stay active under router liveness and ignore progress.
 */
export function createActivityTimeout(
  caller: AbortSignal,
  shutdown: AbortSignal,
  timeoutMs?: number,
  mode: 'activity' | 'fixed' = 'activity'
): ActivityTimeout {
  if (caller.aborted || shutdown.aborted) {
    return { signal: caller.aborted ? caller : shutdown, touch() {}, clear() {} };
  }
  if (timeoutMs === undefined || (mode === 'activity' && providerLiveness())) {
    return { signal: AbortSignal.any([caller, shutdown]), touch() {}, clear() {} };
  }
  const controller = new AbortController();
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.ceil(timeoutMs) : 180000;
  let initialSignal: AbortSignal | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cleared = false;

  const fireTimeout = () => {
    timer = undefined;
    if (cleared || controller.signal.aborted) return;
    controller.abort(new SourceError('timeout', 'Request timed out'));
  };

  const detachInitial = () => {
    if (initialSignal) {
      initialSignal.removeEventListener('abort', fireTimeout);
      initialSignal = undefined;
    }
  };

  const touch = () => {
    if (mode === 'fixed' || cleared || controller.signal.aborted) return;
    detachInitial();
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(fireTimeout, limit);
  };

  const clear = () => {
    cleared = true;
    detachInitial();
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const onStop = () => clear();
  caller.addEventListener('abort', onStop, { once: true });
  shutdown.addEventListener('abort', onStop, { once: true });

  initialSignal = AbortSignal.timeout(limit);
  if (initialSignal.aborted) fireTimeout();
  else initialSignal.addEventListener('abort', fireTimeout, { once: true });
  const signal = AbortSignal.any([caller, shutdown, controller.signal]);

  return {
    signal,
    touch,
    clear() {
      clear();
      caller.removeEventListener('abort', onStop);
      shutdown.removeEventListener('abort', onStop);
    }
  };
}

export async function readBoundedText(response: Response, signal: AbortSignal, maxBytes: number): Promise<string> {
  return (await readBoundedBytes(response, signal, maxBytes)).toString('utf8');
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

export async function readBoundedJson(response: Response, signal: AbortSignal, maxBytes: number, empty: 'object' | 'reject' = 'object'): Promise<Record<string, unknown>> {
  const text = await readBoundedText(response, signal, maxBytes);
  if (empty === 'object' && !text.trim()) return {};
  return asRecord(JSON.parse(text.replace(/^\uFEFF/u, '')));
}
