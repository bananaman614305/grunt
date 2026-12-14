import { SourceError } from './source-contract.js';
import { abortable, providerLiveness, readBoundedBytes, readBoundedJson, readBoundedText, ResponseTooLarge } from './provider-liveness.js';

export { isPublicResolvedAddress } from './ip-safety.js';
export { abortable, readBoundedBytes, readBoundedJson, readBoundedText, ResponseTooLarge };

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
