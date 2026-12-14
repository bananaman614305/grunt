import { SourceError } from './source-contract.js';

interface Waiter {
  cappedDeadline: number;
}

interface Flight {
  controller: AbortController;
  result: Promise<unknown>;
  waiters: Set<Waiter>;
  budgetDeadlines: Map<number, number>;
  onRelease?: (() => void) | undefined;
  deadlineAt?: number | undefined;
  timer?: ReturnType<typeof setTimeout> | undefined;
  settled: boolean;
  timeoutError: () => SourceError;
}

/** Share only overlapping metadata reads; settled access evidence is never cached. */
export class MetadataFlights {
  private flights = new Map<string, Flight>();
  private closed = false;
  constructor(private timeoutMs = 5000) {}

  private syncFlightDeadline(flight: Flight) {
    if (flight.settled || flight.controller.signal.aborted || !flight.waiters.size) return;
    let target = 0;
    for (const waiter of flight.waiters) {
      if (waiter.cappedDeadline > target) target = waiter.cappedDeadline;
    }
    const remaining = target - Date.now();
    if (remaining <= 0) {
      clearTimeout(flight.timer);
      flight.deadlineAt = target;
      flight.controller.abort(flight.timeoutError());
      return;
    }
    if (target === flight.deadlineAt) return;
    clearTimeout(flight.timer);
    flight.deadlineAt = target;
    flight.timer = setTimeout(() => {
      if (!flight.settled && !flight.controller.signal.aborted) {
        flight.controller.abort(flight.timeoutError());
      }
    }, remaining);
    flight.timer.unref();
  }

  private addWaiter(flight: Flight, timeoutMs: number): Waiter {
    const now = Date.now();
    let cappedDeadline = flight.budgetDeadlines.get(timeoutMs);
    if (cappedDeadline === undefined) {
      let cap = now + timeoutMs;
      for (const [budget, deadline] of flight.budgetDeadlines) {
        if (budget >= timeoutMs && deadline < cap) cap = deadline;
      }
      cappedDeadline = cap;
      flight.budgetDeadlines.set(timeoutMs, cappedDeadline);
    }
    const waiter: Waiter = { cappedDeadline };
    flight.waiters.add(waiter);
    this.syncFlightDeadline(flight);
    return waiter;
  }

  run<T>(
    key: string,
    read: (signal: AbortSignal) => Promise<T>,
    caller?: AbortSignal | null,
    timeoutMs = this.timeoutMs,
    timeoutError?: () => SourceError,
    onRelease?: () => void
  ): Promise<T> {
    caller?.throwIfAborted();
    if (this.closed) return Promise.reject(new SourceError('cancelled', 'Metadata checks stopped'));
    let flight = this.flights.get(key);
    if (!flight) {
      const controller = new AbortController();
      flight = {
        controller,
        result: Promise.resolve(),
        waiters: new Set(),
        budgetDeadlines: new Map(),
        onRelease,
        settled: false,
        timeoutError: timeoutError ?? (() => new SourceError('timeout', 'Metadata check timed out'))
      };
      const owned = flight;
      const clearFlightDeadline = () => {
        clearTimeout(owned.timer);
        owned.deadlineAt = undefined;
      };
      controller.signal.addEventListener('abort', clearFlightDeadline, { once: true });
      owned.result = Promise.resolve().then(() => { controller.signal.throwIfAborted(); return read(controller.signal); });
      const settled = () => {
        clearFlightDeadline();
        controller.signal.removeEventListener('abort', clearFlightDeadline);
        owned.settled = true;
        if (this.flights.get(key) === owned) this.flights.delete(key);
        const release = owned.onRelease;
        owned.onRelease = undefined;
        release?.();
      };
      // Keep an aborted, uncooperative read in its slot until it really settles.
      // A timeout must not repeatedly launch replacement network requests.
      void owned.result.then(settled, settled);
      this.flights.set(key, owned);
    }
    const shared = flight;
    // An expired read can stay pending indefinitely. New callers must not
    // attach callbacks to it while it holds the slot.
    if (shared.controller.signal.aborted) return Promise.reject(shared.controller.signal.reason);
    const waiter = this.addWaiter(shared, timeoutMs);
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
        shared.waiters.delete(waiter);
        if (!shared.waiters.size && !shared.settled && !shared.controller.signal.aborted) {
          shared.controller.abort(abortReason ?? new SourceError('cancelled', 'Metadata check has no waiters'));
        } else {
          // Recompute the shared deadline when a longer-budget waiter leaves
          // without restarting the remaining callers' original deadline.
          this.syncFlightDeadline(shared);
        }
        if (ok) resolve(value as T); else reject(value);
      };
      const cancelled = () => finish(false, caller!.reason);
      const stopped = () => finish(false, shared.controller.signal.reason);
      caller?.addEventListener('abort', cancelled, { once: true });
      shared.controller.signal.addEventListener('abort', stopped, { once: true });
      void shared.result.then(value => finish(true, value), error => finish(false, error));
      if (shared.controller.signal.aborted) stopped();
      else if (caller?.aborted) cancelled();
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
