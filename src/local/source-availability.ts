import { randomUUID } from 'node:crypto';
import { currentDiagnosticContext, withDiagnosticContext } from './diagnostic-types.js';
import { MetadataFlights } from './metadata-flight.js';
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

export interface ProbeHealthOptions {
  signal?: AbortSignal | null;
  timeoutMs?: number;
  onRecovered?: () => void;
}

// Single per-source readiness coordinator backed by MetadataFlights + SourceStatus.
// Admission metadata is not a dispatch authorization: every selected adapter
// retains its own current consent, model, balance and free-access guards.
export class SourceAvailability {
  private closed = false;
  private flights: MetadataFlights;
  private active = new Map<string, Promise<void>>();
  private observed = new Map<string, Promise<boolean>>();
  private recordTimeoutKeys = new Set<string>();
  private checking = new Set<string>();
  private waiting = new Set<() => void>();

  constructor(private observation: SourceStatus, private timeoutMs = AVAILABILITY_DEADLINE_MS) {
    this.flights = new MetadataFlights(timeoutMs);
  }

  peek(id: string) {
    return this.observation.routingAvailability(id, AVAILABILITY_POSITIVE_MS, AVAILABILITY_NEGATIVE_MS);
  }

  private async probe(
    key: string,
    source: Source,
    healthCheck: boolean,
    timeoutMs: number,
    timeoutMessage: string,
    signal?: AbortSignal | null,
    onRecovered?: () => void,
    recordTimeout = false
  ): Promise<boolean> {
    signal?.throwIfAborted();
    if (this.closed) throw new SourceError('cancelled', 'Source metadata checks stopped');
    if (recordTimeout) this.recordTimeoutKeys.add(key);
    const parent = currentDiagnosticContext();
    const context = { requestId: randomUUID(), kind: 'diagnostic' as const, ...(parent?.sink ? { sink: parent.sink } : {}) };
    try {
      return await this.flights.run(key, async flightSignal => {
        let settledRaw: Promise<void> | undefined;
        let stopWaiting: (() => void) | undefined;
        const observerController = new AbortController();
        const onFlightAbort = () => {
          const reason = flightSignal.reason;
          const isTimeout = reason instanceof SourceError && reason.code === 'timeout';
          if (!isTimeout || !this.recordTimeoutKeys.has(key)) observerController.abort(reason);
        };
        if (flightSignal.aborted) onFlightAbort();
        else flightSignal.addEventListener('abort', onFlightAbort, { once: true });
        const guarded: Source = {
          id: source.id,
          available: () => {
            // SourceStatus may have received newer negative evidence since peek().
            // Start the real check lazily so a cached denial cannot detach a probe.
            const raw = withDiagnosticContext(context, () => Promise.resolve().then(() => {
              flightSignal.throwIfAborted();
              return healthCheck ? source.healthCheck!(flightSignal) : source.available(flightSignal);
            }));
            settledRaw = raw.then(() => {}, () => {});
            const aborted = new Promise<never>((_resolve, reject) => {
              if (flightSignal.aborted) { onFlightAbort(); reject(flightSignal.reason); return; }
              const onAbort = () => { onFlightAbort(); reject(flightSignal.reason); };
              stopWaiting = () => flightSignal.removeEventListener('abort', onAbort);
              flightSignal.addEventListener('abort', onAbort, { once: true });
            });
            return Promise.race([raw, aborted]);
          },
          ...(healthCheck ? { healthCheck: () => guarded.available() } : {}),
          complete: source.complete.bind(source)
        };
        const observed = withDiagnosticContext(context, () => this.observation.available(guarded, healthCheck, onRecovered, observerController.signal));
        this.observed.set(key, observed);
        try {
          return await observed;
        } finally {
          flightSignal.removeEventListener('abort', onFlightAbort);
          stopWaiting?.();
          this.recordTimeoutKeys.delete(key);
          if (this.observed.get(key) === observed) this.observed.delete(key);
          // Hold the MetadataFlights slot until an uncooperative probe settles so
          // timed-out retries cannot launch duplicate underlying network calls.
          await settledRaw;
        }
      }, signal, timeoutMs, () => new SourceError('timeout', timeoutMessage));
    } catch (error) {
      if (!signal?.aborted) await this.observed.get(key)?.catch(() => {});
      throw error;
    }
  }

  /** Run or join a shared read-only metadata availability probe for `source`. */
  probeMetadata(source: Source, options?: ProbeMetadataOptions): Promise<boolean> {
    return this.probe(
      source.id,
      source,
      false,
      options?.timeoutMs ?? source.availabilityTimeoutMs ?? this.timeoutMs,
      'Source admission metadata timed out',
      options?.signal,
      undefined,
      options?.recordTimeout ?? false
    );
  }

  /** Run or join a shared explicit health probe (`health:${source.id}`) for `source`. */
  async probeHealth(source: Source, options?: ProbeHealthOptions): Promise<boolean> {
    options?.signal?.throwIfAborted();
    if (this.closed) throw new SourceError('cancelled', 'Source metadata checks stopped');
    if (!source.healthCheck) return false;
    return this.probe(
      `health:${source.id}`,
      source,
      true,
      options?.timeoutMs ?? source.availabilityTimeoutMs ?? HEALTH_DEADLINE_MS,
      'Source health check timed out',
      options?.signal,
      options?.onRecovered
    );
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
      if (this.active.has(source.id) || this.flights.isAbortedPending(source.id) || this.peek(source.id) !== undefined) continue;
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
    this.flights.close();
    for (const wake of [...this.waiting]) wake();
    await Promise.allSettled([...this.active.values(), ...this.observed.values()]);
  }
}
