import { randomUUID } from 'node:crypto';
import { currentDiagnosticContext, withDiagnosticContext } from './diagnostic-types.js';
import { MetadataFlights } from './metadata-flight.js';
import { withAvailabilityFailureCapture } from './provider-error.js';
import { SourceError } from './source-contract.js';
import type { Source } from './source-contract.js';
import { AVAILABILITY_NEGATIVE_MS, AVAILABILITY_POSITIVE_MS, type SourceStatus } from './source-status.js';
export { AVAILABILITY_NEGATIVE_MS, AVAILABILITY_POSITIVE_MS } from './source-status.js';

export const AVAILABILITY_DEADLINE_MS = 5000;
export const HEALTH_DEADLINE_MS = 30_000;
const MAX_PROBES = 4;

export interface ProbeMetadataOptions {
  signal?: AbortSignal | null;
  timeoutMs?: number;
  recordTimeout?: boolean;
}

export interface ReadMetadataOptions extends ProbeMetadataOptions {
  read?: (signal: AbortSignal) => Promise<boolean>;
  onSettledRevision?: (revision: number) => void;
}

export interface ProbeHealthOptions {
  signal?: AbortSignal | null;
  timeoutMs?: number;
  onRecovered?: () => void;
}

export interface MetadataReadResult {
  available: boolean;
  problem?: SourceError;
  notifiedPositive?: boolean;
}

interface FlightState {
  totalWaiters: number;
  observeWaiters: number;
  entered: boolean;
  flightAborted: boolean;
  foregroundTimedOut: boolean;
  snapshot?: { revision: number; wasOpenBefore: boolean };
  settledRevision?: number;
  notifiedPositive: boolean;
  onRecovered?: (() => void) | undefined;
  revisionListeners: Set<(revision: number) => void>;
  applied: Promise<void>;
  resolveApplied: () => void;
}

// Single per-source readiness coordinator backed by MetadataFlights + SourceStatus.
// Admission metadata is not a dispatch authorization: every selected adapter
// retains its own current consent, model, balance and free-access guards.
export class SourceAvailability {
  private closed = false;
  private flights: MetadataFlights;
  private active = new Map<string, Promise<void>>();
  private activeFlights = new Map<string, FlightState>();
  private unsettledRevisions = new Map<string, { revision: number }>();
  private recordTimeoutKeys = new Set<string>();
  private flightAbortReasons = new WeakSet<object>();
  private checking = new Set<string>();
  private waiting = new Set<() => void>();

  constructor(private observation: SourceStatus, private timeoutMs = AVAILABILITY_DEADLINE_MS) {
    this.flights = new MetadataFlights(timeoutMs);
  }

  peek(id: string) {
    return this.observation.routingAvailability(id, AVAILABILITY_POSITIVE_MS, AVAILABILITY_NEGATIVE_MS);
  }

  private settleUnstarted(key: string, state: FlightState) {
    if (!state.entered) {
      if (this.activeFlights.get(key) === state) this.activeFlights.delete(key);
      state.resolveApplied();
    }
  }

  private async runSharedRead(
    key: string,
    sourceId: string,
    healthCheck: boolean,
    read: (signal: AbortSignal) => Promise<boolean>,
    timeoutMs: number,
    timeoutMessage: string,
    options?: {
      signal?: AbortSignal | null | undefined;
      observe?: boolean;
      onRecovered?: () => void;
      recordTimeout?: boolean;
      onSettledRevision?: ((revision: number) => void) | undefined;
    }
  ): Promise<MetadataReadResult> {
    options?.signal?.throwIfAborted();
    if (this.closed) throw new SourceError('cancelled', 'Source metadata checks stopped');

    const observe = options?.observe ?? false;
    const recordTimeout = options?.recordTimeout ?? false;
    if (recordTimeout) this.recordTimeoutKeys.add(key);

    // An aborted/timed-out probe still holding its slot will reject synchronously in flights.run.
    // Capture its original revision synchronously before awaiting, in case cleanup runs while rejecting.
    const existingAborted = this.flights.isAbortedPending(key);
    let state = this.activeFlights.get(key);
    const abortedRevision = existingAborted
      ? (this.unsettledRevisions.get(key)?.revision ?? state?.settledRevision ?? state?.snapshot?.revision)
      : undefined;
    if (!existingAborted && !state) {
      let resolveApplied!: () => void;
      const applied = new Promise<void>(resolve => { resolveApplied = resolve; });
      state = {
        totalWaiters: 0,
        observeWaiters: 0,
        entered: false,
        flightAborted: false,
        foregroundTimedOut: false,
        notifiedPositive: false,
        revisionListeners: new Set(),
        applied,
        resolveApplied
      };
      this.activeFlights.set(key, state);
    }
    if (!existingAborted && state) {
      state.totalWaiters++;
      if (options?.onSettledRevision) state.revisionListeners.add(options.onSettledRevision);
      if (observe) {
        state.observeWaiters++;
        if (options?.onRecovered && !state.onRecovered) state.onRecovered = options.onRecovered;
      }
    }

    const parent = currentDiagnosticContext();
    const context = { requestId: randomUUID(), kind: 'diagnostic' as const, ...(parent?.sink ? { sink: parent.sink } : {}) };
    let revToken: { revision: number } | undefined;
    try {
      const result = await this.flights.run(key, async flightSignal => {
        // Capture revision when the underlying flight actually starts so late waiters
        // cannot overwrite newer reply or recovery evidence.
        const snapshot = this.observation.beginAvailabilityRead(sourceId);
        if (state) {
          state.entered = true;
          state.snapshot = snapshot;
        }
        let stopWaiting: (() => void) | undefined;
        const raw = withDiagnosticContext(context, () => Promise.resolve().then(() => {
          flightSignal.throwIfAborted();
          return withAvailabilityFailureCapture(async slot => ({
            available: await read(flightSignal),
            ...(slot.error ? { problem: slot.error } : {})
          }));
        }));
        const settledRaw = raw.then(() => {}, () => {});
        const aborted = new Promise<never>((_resolve, reject) => {
          const fail = () => {
            if (state) state.flightAborted = true;
            if (typeof flightSignal.reason === 'object' && flightSignal.reason !== null) {
              this.flightAbortReasons.add(flightSignal.reason);
            }
            reject(flightSignal.reason);
          };
          if (flightSignal.aborted) { fail(); return; }
          stopWaiting = () => flightSignal.removeEventListener('abort', fail);
          flightSignal.addEventListener('abort', fail, { once: true });
        });
        try {
          const outcome = await Promise.race([raw, aborted]);
          let applied = false;
          if (state && state.observeWaiters > 0) {
            applied = this.observation.recordAvailabilityResult(sourceId, snapshot, healthCheck, outcome.available, outcome.problem, state.onRecovered);
            if (applied && outcome.available) state.notifiedPositive = true;
          }
          if (state) {
            state.settledRevision = applied ? this.observation.guard(sourceId).revision : snapshot.revision;
          }
          return { ...outcome, ...(state?.notifiedPositive ? { notifiedPositive: true } : {}) };
        } catch (error) {
          let applied = false;
          if (state && state.observeWaiters > 0) {
            const flightAborted = typeof error === 'object' && error !== null && this.flightAbortReasons.has(error);
            if (!flightAborted) {
              applied = this.observation.recordAvailabilityError(sourceId, snapshot, error).applied;
            } else if (error instanceof SourceError && error.code === 'timeout' && this.recordTimeoutKeys.has(key)) {
              applied = this.observation.recordAvailabilityError(sourceId, snapshot, error).applied;
            }
          }
          if (state) {
            state.settledRevision = applied ? this.observation.guard(sourceId).revision : snapshot.revision;
          }
          throw error;
        } finally {
          stopWaiting?.();
          if (state) {
            const revision = state.settledRevision ?? snapshot.revision;
            revToken = { revision };
            this.unsettledRevisions.set(key, revToken);
            for (const notify of state.revisionListeners) notify(revision);
            if (this.activeFlights.get(key) === state) this.activeFlights.delete(key);
            state.resolveApplied();
          }
          this.recordTimeoutKeys.delete(key);
          // Hold the MetadataFlights slot until an uncooperative probe settles so
          // timed-out or cancelled retries cannot launch duplicate network calls.
          await settledRaw;
        }
      }, options?.signal, timeoutMs, () => {
        const timeout = new SourceError('timeout', timeoutMessage);
        this.flightAbortReasons.add(timeout);
        return timeout;
      }, () => {
        // Keep the observation revision attached until MetadataFlights removes the slot.
        if (revToken && this.unsettledRevisions.get(key) === revToken) this.unsettledRevisions.delete(key);
      });
      if (state && result.notifiedPositive) state.notifiedPositive = true;
      return result;
    } catch (error) {
      if (state && !options?.signal?.aborted) {
        if (!state.entered && (this.closed || this.flights.isAbortedPending(key))) {
          this.settleUnstarted(key, state);
        } else if (state.flightAborted) {
          await state.applied;
        } else if (recordTimeout && error instanceof SourceError && error.code === 'timeout') {
          // A foreground admission waiter expired while a longer maintenance read stays active.
          state.foregroundTimedOut = true;
          this.recordTimeoutKeys.delete(key);
        }
      }
      throw error;
    } finally {
      if (existingAborted) {
        const revision = abortedRevision ?? this.unsettledRevisions.get(key)?.revision ?? state?.settledRevision ?? state?.snapshot?.revision;
        if (revision !== undefined && options?.onSettledRevision) options.onSettledRevision(revision);
      } else if (state) {
        if (options?.onSettledRevision) {
          if (state.settledRevision !== undefined) options.onSettledRevision(state.settledRevision);
          state.revisionListeners.delete(options.onSettledRevision);
        }
        state.totalWaiters--;
        if (observe) state.observeWaiters--;
        if (state.totalWaiters === 0) this.settleUnstarted(key, state);
      }
    }
  }

  /** Run or join a shared metadata read without mutating `SourceStatus`. */
  readMetadata(source: Source, options?: ReadMetadataOptions): Promise<MetadataReadResult> {
    return this.runSharedRead(
      source.id,
      source.id,
      false,
      options?.read ?? (signal => source.available(signal)),
      options?.timeoutMs ?? source.availabilityTimeoutMs ?? this.timeoutMs,
      'Source admission metadata timed out',
      {
        signal: options?.signal,
        observe: false,
        ...(options?.onSettledRevision ? { onSettledRevision: options.onSettledRevision } : {})
      }
    );
  }

  /** Run or join a shared read-only metadata availability probe for `source`. */
  async probeMetadata(source: Source, options?: ProbeMetadataOptions): Promise<boolean> {
    options?.signal?.throwIfAborted();
    if (this.closed) throw new SourceError('cancelled', 'Source metadata checks stopped');
    if (this.observation.hasCachedNegativeAvailability(source.id)) return false;
    try {
      const { available } = await this.runSharedRead(
        source.id,
        source.id,
        false,
        signal => source.available(signal),
        source.availabilityTimeoutMs ?? options?.timeoutMs ?? this.timeoutMs,
        'Source admission metadata timed out',
        { signal: options?.signal, observe: true, ...(options?.recordTimeout ? { recordTimeout: true } : {}) }
      );
      return available;
    } catch (error) {
      options?.signal?.throwIfAborted();
      if (error instanceof SourceError && error.code === 'quota' && !this.flightAbortReasons.has(error)) return false;
      throw error;
    }
  }

  /** Run or join a shared explicit health probe (`health:${source.id}`) for `source`. */
  async probeHealth(source: Source, options?: ProbeHealthOptions): Promise<boolean> {
    options?.signal?.throwIfAborted();
    if (this.closed) throw new SourceError('cancelled', 'Source metadata checks stopped');
    if (!source.healthCheck) return false;
    try {
      const { available } = await this.runSharedRead(
        `health:${source.id}`,
        source.id,
        true,
        signal => source.healthCheck!(signal),
        source.availabilityTimeoutMs ?? options?.timeoutMs ?? HEALTH_DEADLINE_MS,
        'Source health check timed out',
        { signal: options?.signal, observe: true, ...(options?.onRecovered ? { onRecovered: options.onRecovered } : {}) }
      );
      return available;
    } catch (error) {
      options?.signal?.throwIfAborted();
      if (error instanceof SourceError && error.code === 'quota' && !this.flightAbortReasons.has(error)) return false;
      throw error;
    }
  }

  // Probe order for the few foreground slots: sources that last answered positively (most recent first), then
  // sources never checked, then sources last denied. A dead source's denial expires on the same 30 s cycle as a live
  // source's approval and must not take the slots first every time. Ties keep the caller's (source list) order.
  private promising(sources: readonly Source[]) {
    const rank = (id: string) => {
      const evidence = this.observation.availabilityEvidence(id);
      return evidence === undefined ? { tier: 1, at: 0 } : evidence.available ? { tier: 0, at: evidence.at } : { tier: 2, at: 0 };
    };
    return sources.map((source, index) => ({ source, index, ...rank(source.id) }))
      .sort((a, b) => a.tier - b.tier || b.at - a.at || a.index - b.index).map(item => item.source);
  }

  start(sources: readonly Source[]) {
    if (this.closed) return 0;
    let started = 0;
    for (const source of this.promising(sources)) {
      // Bound foreground admission waits and share any active metadata flight
      // per source. An uncooperative timed-out flight keeps holding its slot.
      if (this.active.size >= MAX_PROBES) break;
      if (this.active.has(source.id) || this.isUnsettled(source.id) || this.peek(source.id) !== undefined) continue;
      started++;
      const settled = this.probeMetadata(source, { recordTimeout: true }).then(() => {}, () => {}).finally(() => {
        this.active.delete(source.id);
        for (const wake of [...this.waiting]) wake();
      });
      this.active.set(source.id, settled);
    }
    return started;
  }

  hasPending() { return this.active.size > 0; }
  isPending(id: string) { return this.active.has(id); }
  isUnsettled(id: string) {
    return this.flights.isAbortedPending(id) || this.activeFlights.get(id)?.foregroundTimedOut === true;
  }
  isChecking(id: string) { return this.checking.has(id); }

  /** Acquire the exclusive per-source proof-check slot, returning undefined if busy or closed. */
  async runExclusiveProof<T>(id: string, run: () => Promise<T>): Promise<T | undefined> {
    if (this.closed || this.checking.has(id)) return undefined;
    this.checking.add(id);
    try {
      return await run();
    } finally {
      this.checking.delete(id);
    }
  }

  // Resolves when a check settles, the caller aborts (rejects), or `maxMs` passes (resolves, so the caller can stop waiting).
  async changed(signal: AbortSignal, maxMs?: number) {
    signal.throwIfAborted();
    if (!this.active.size || this.closed) return;
    await new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => { clearTimeout(timer); this.waiting.delete(wake); signal.removeEventListener('abort', abort); };
      const wake = () => { cleanup(); resolve(); };
      const abort = () => { cleanup(); reject(signal.reason); };
      this.waiting.add(wake);
      signal.addEventListener('abort', abort, { once: true });
      if (maxMs !== undefined) { timer = setTimeout(wake, Math.max(0, maxMs)); timer.unref(); }
    });
  }

  async close() {
    this.closed = true;
    const inflight = [...this.active.values(), ...[...this.activeFlights.values()].map(s => s.applied)];
    this.flights.close();
    for (const [key, state] of [...this.activeFlights.entries()]) this.settleUnstarted(key, state);
    for (const wake of [...this.waiting]) wake();
    await Promise.allSettled(inflight);
  }
}
