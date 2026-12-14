import { SourceError } from './source-contract.js';

interface Flight {
  controller: AbortController;
  result: Promise<unknown>;
  waiters: number;
  maxBudgetMs: number;
  timer?: ReturnType<typeof setTimeout> | undefined;
  settled: boolean;
  timeoutError: () => SourceError;
}

/** Share only overlapping metadata reads; settled access evidence is never cached. */
export class MetadataFlights {
  private flights = new Map<string, Flight>();
  private closed = false;
  constructor(private timeoutMs = 5000) {}

  private armFlightDeadline(flight: Flight, budgetMs: number) {
    clearTimeout(flight.timer);
    if (flight.settled || flight.controller.signal.aborted) return;
    flight.maxBudgetMs = budgetMs;
    flight.timer = setTimeout(() => {
      if (!flight.settled && !flight.controller.signal.aborted) {
        flight.controller.abort(flight.timeoutError());
      }
    }, budgetMs);
    flight.timer.unref();
  }

  run<T>(key: string, read: (signal: AbortSignal) => Promise<T>, caller?: AbortSignal | null, timeoutMs = this.timeoutMs, timeoutError?: () => SourceError): Promise<T> {
    caller?.throwIfAborted();
    if (this.closed) return Promise.reject(new SourceError('cancelled', 'Metadata checks stopped'));
    let flight = this.flights.get(key);
    if (!flight) {
      const controller = new AbortController();
      flight = {
        controller,
        result: Promise.resolve(),
        waiters: 0,
        maxBudgetMs: timeoutMs,
        settled: false,
        timeoutError: timeoutError ?? (() => new SourceError('timeout', 'Metadata check timed out'))
      };
      const owned = flight;
      const clearFlightDeadline = () => clearTimeout(owned.timer);
      controller.signal.addEventListener('abort', clearFlightDeadline, { once: true });
      this.armFlightDeadline(owned, timeoutMs);
      owned.result = Promise.resolve().then(() => { controller.signal.throwIfAborted(); return read(controller.signal); });
      const settled = () => {
        clearFlightDeadline();
        controller.signal.removeEventListener('abort', clearFlightDeadline);
        owned.settled = true;
        if (this.flights.get(key) === owned) this.flights.delete(key);
      };
      // Keep an aborted, uncooperative read in its slot until it really settles.
      // A timeout must not repeatedly launch replacement network requests.
      void owned.result.then(settled, settled);
      this.flights.set(key, owned);
    } else if (!flight.controller.signal.aborted && timeoutMs > flight.maxBudgetMs) {
      // Allow a longer-budget caller (e.g. maintenance) to keep a shared flight alive
      // without letting repeated callers with the same budget extend it indefinitely.
      this.armFlightDeadline(flight, timeoutMs);
    }
    const shared = flight;
    // An expired read can stay pending indefinitely. New callers must not
    // attach callbacks to it while it holds the slot.
    if (shared.controller.signal.aborted) return Promise.reject(shared.controller.signal.reason);
    shared.waiters++;
    return new Promise<T>((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        const error = shared.timeoutError();
        finish(false, error, error);
      }, timeoutMs);
      timer.unref();
      const finish = (ok: boolean, value: unknown, abortReason?: unknown) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        caller?.removeEventListener('abort', cancelled);
        shared.controller.signal.removeEventListener('abort', stopped);
        shared.waiters--;
        if (!shared.waiters && !shared.settled) {
          shared.controller.abort(abortReason ?? new SourceError('cancelled', 'Metadata check has no waiters'));
        }
        if (ok) resolve(value as T); else reject(value);
      };
      const cancelled = () => finish(false, caller!.reason);
      const stopped = () => finish(false, shared.controller.signal.reason);
      caller?.addEventListener('abort', cancelled, { once: true });
      shared.controller.signal.addEventListener('abort', stopped, { once: true });
      void shared.result.then(value => finish(true, value), error => finish(false, error));
      if (caller?.aborted) cancelled();
    });
  }

  /** True when an aborted or timed-out probe still holds its slot awaiting settlement. */
  isAbortedPending(key: string): boolean {
    const flight = this.flights.get(key);
    return flight !== undefined && flight.controller.signal.aborted;
  }

  close() {
    this.closed = true;
    for (const flight of this.flights.values()) flight.controller.abort(new SourceError('cancelled', 'Metadata checks stopped'));
  }
}
