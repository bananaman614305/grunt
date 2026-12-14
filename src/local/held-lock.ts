import { AsyncLocalStorage } from 'node:async_hooks';

export interface HeldLock {
  /** Runs work in the async context the lock was granted in, so re-entrant lock calls see it as held. */
  run<T>(work: () => T): T;
  /** Releases the lock once and waits for the lock owner to finish. */
  release(): Promise<void>;
}

/**
 * Turns a callback-scoped lock into a handle the caller releases later. A lock
 * failure before the grant rejects; an abort before the grant rejects and lets
 * the lock go as soon as it is granted.
 */
export async function holdLock(
  withLock: (work: () => Promise<void>) => Promise<unknown>,
  signal?: AbortSignal
): Promise<HeldLock> {
  signal?.throwIfAborted();
  const granted = resolvers();
  let releaseInner: (() => void) | undefined;
  let runInLock: <T>(work: () => T) => T = work => work();
  const abortWait = () => granted.reject(signal!.reason);
  signal?.addEventListener('abort', abortWait, { once: true });
  const held = withLock(() => {
    signal?.removeEventListener('abort', abortWait);
    if (signal?.aborted) {
      granted.reject(signal.reason);
      return Promise.resolve();
    }
    runInLock = AsyncLocalStorage.snapshot();
    return new Promise<void>(resolveRelease => {
      releaseInner = resolveRelease;
      granted.resolve();
    });
  });
  held.then(undefined, error => {
    signal?.removeEventListener('abort', abortWait);
    granted.reject(error);
  });
  await granted.promise;
  let released = false;
  return {
    run: work => runInLock(work),
    release: async () => {
      if (!released) {
        released = true;
        releaseInner?.();
      }
      await held;
    }
  };
}

function resolvers() {
  let resolve!: () => void, reject!: (reason: unknown) => void;
  const promise = new Promise<void>((onResolve, onReject) => { resolve = onResolve; reject = onReject; });
  return { promise, resolve, reject };
}
