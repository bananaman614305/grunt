import { afterEach, expect, it, vi } from 'vitest';
import { admitListed } from './fixtures/admitted-models.js';
import { legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { StickyRouter } from './routing.js';
import { SourceAvailability } from './source-availability.js';
import { SourceError } from './source-contract.js';
import { AVAILABILITY_NEGATIVE_MS, SourceStatus } from './source-status.js';
import type { Source } from './source.js';

afterEach(() => vi.useRealTimers());
const turn = () => new Promise<void>(resolve => setImmediate(resolve));

it('bounds and deduplicates native checks and cancels them when routing closes', async () => {
  const signals: AbortSignal[] = [];
  const providers: Source[] = Array.from({ length: 6 }, (_, n) => ({ id: `source-${n}`,
    available: vi.fn(signal => new Promise<boolean>((_resolve, reject) => {
      signals.push(signal!); signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
    })), complete: vi.fn(async () => ({ text: 'unused' })) }));
  const observer = new SourceStatus(providers.map(p => p.id)), availability = new SourceAvailability(observer);
  availability.start(providers); availability.start(providers); await turn();
  expect(signals).toHaveLength(4);
  expect(providers.slice(4).every(p => vi.mocked(p.available).mock.calls.length === 0)).toBe(true);
  await availability.close();
  expect(signals.every(signal => signal.aborted)).toBe(true);
  availability.start(providers); await turn();
  expect(signals).toHaveLength(4);
});

it('keeps one real check per uncooperative source after a deadline, and ignores its late result', async () => {
  vi.useFakeTimers();
  let release!: (value: boolean) => void;
  const source: Source = { id: 'slow', available: vi.fn(() => new Promise(resolve => { release = resolve; })), complete: vi.fn() };
  const observer = new SourceStatus(['slow']), availability = new SourceAvailability(observer, 10);
  availability.start([source]);
  await vi.advanceTimersByTimeAsync(11);
  expect(availability.peek(source.id)).toBe(false);
  await vi.advanceTimersByTimeAsync(AVAILABILITY_NEGATIVE_MS + 1);
  availability.start([source]);
  expect(source.available).toHaveBeenCalledOnce();
  release(true); await vi.advanceTimersByTimeAsync(0);
  // A result after the deadline cannot admit a source retroactively.
  expect(availability.peek(source.id)).toBeUndefined();
  await availability.close();
});

it('cancels an admission waiter without launching inference or closing checks shared by another caller', async () => {
  const controller = new AbortController(), stopped: AbortSignal[] = [];
  const source: Source = { id: 'shared', available: signal => new Promise((_resolve, reject) => {
    stopped.push(signal!); signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
  }), complete: vi.fn() };
  const availability = new SourceAvailability(new SourceStatus([source.id]));
  availability.start([source]); await turn();
  const waiting = availability.changed(controller.signal);
  controller.abort();
  await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
  expect(stopped[0]!.aborted).toBe(false);
  expect(source.complete).not.toHaveBeenCalled();
  await availability.close();
  expect(stopped[0]!.aborted).toBe(true);
});

it('shares one metadata flight across start() and probeMetadata() and keeps it alive when one waiter cancels', async () => {
  let release!: (value: boolean) => void;
  const signals: AbortSignal[] = [];
  const source: Source = {
    id: 'kilo',
    available: vi.fn(signal => new Promise<boolean>(resolve => {
      signals.push(signal!);
      release = resolve;
    })),
    complete: vi.fn()
  };
  const availability = new SourceAvailability(new SourceStatus([source.id]));
  const caller = new AbortController();
  const direct = availability.probeMetadata(source, { signal: caller.signal });
  await turn();
  expect(availability.start([source])).toBe(1);
  const peer = availability.probeMetadata(source);
  await turn();
  expect(source.available).toHaveBeenCalledOnce();
  expect(availability.isPending(source.id)).toBe(true);

  caller.abort(new Error('caller cancelled'));
  await expect(direct).rejects.toThrow('caller cancelled');
  expect(signals[0]!.aborted).toBe(false);
  expect(availability.isPending(source.id)).toBe(true);

  release(true);
  await expect(peer).resolves.toBe(true);
  await turn();
  expect(availability.peek(source.id)).toBe(true);
  expect(availability.isPending(source.id)).toBe(false);
  await availability.close();
});

it('protects both start() and probeMetadata() against duplicate launches on a shared uncooperative timeout', async () => {
  vi.useFakeTimers();
  let release!: (value: boolean) => void;
  const source: Source = {
    id: 'slow',
    availabilityTimeoutMs: 10,
    available: vi.fn(() => new Promise<boolean>(resolve => { release = resolve; })),
    complete: vi.fn()
  };
  const availability = new SourceAvailability(new SourceStatus([source.id]));
  availability.start([source]);
  const direct = availability.probeMetadata(source);
  const directRejected = expect(direct).rejects.toMatchObject({ code: 'timeout' });
  await vi.advanceTimersByTimeAsync(11);
  await directRejected;
  expect(availability.peek(source.id)).toBe(false);
  expect(availability.hasPending()).toBe(false);

  await vi.advanceTimersByTimeAsync(AVAILABILITY_NEGATIVE_MS + 1);
  expect(availability.peek(source.id)).toBeUndefined();
  expect(availability.start([source])).toBe(0);
  await expect(availability.probeMetadata(source)).rejects.toMatchObject({ code: 'timeout' });
  expect(source.available).toHaveBeenCalledOnce();

  release(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(availability.peek(source.id)).toBeUndefined();
  await availability.close();
});

it('separates probeHealth(health:id) from probeMetadata and isolates exclusive proof checks', async () => {
  let releaseMeta!: (value: boolean) => void;
  let releaseHealth!: (value: boolean) => void;
  let releaseProof!: () => void;
  const source: Source = {
    id: 'kilo',
    available: vi.fn(() => new Promise<boolean>(resolve => { releaseMeta = resolve; })),
    healthCheck: vi.fn(() => new Promise<boolean>(resolve => { releaseHealth = resolve; })),
    complete: vi.fn()
  };
  const status = new SourceStatus([source.id]);
  const availability = new SourceAvailability(status);

  const meta = availability.probeMetadata(source);
  const healthA = availability.probeHealth(source);
  const healthB = availability.probeHealth(source);
  await turn();
  expect(source.available).toHaveBeenCalledOnce();
  expect(source.healthCheck).toHaveBeenCalledOnce();

  const proofRuns: string[] = [];
  const firstProof = availability.runExclusiveProof(source.id, async () => {
    proofRuns.push('first');
    expect(availability.isChecking(source.id)).toBe(true);
    await new Promise<void>(resolve => { releaseProof = resolve; });
    return 'done';
  });
  const secondProof = availability.runExclusiveProof(source.id, async () => {
    proofRuns.push('second');
    return 'never';
  });
  await expect(secondProof).resolves.toBeUndefined();
  expect(proofRuns).toEqual(['first']);

  releaseProof();
  await expect(firstProof).resolves.toBe('done');
  expect(availability.isChecking(source.id)).toBe(false);

  releaseMeta(true);
  releaseHealth(true);
  await expect(meta).resolves.toBe(true);
  await expect(Promise.all([healthA, healthB])).resolves.toEqual([true, true]);
  await availability.close();
});

it('keeps shared coordinator open when StickyRouter.close() runs and makes coordinator close() idempotent', async () => {
  const source: Source = {
    id: 'kilo',
    supportsFunctionTools: true,
    available: vi.fn(async () => true),
    complete: vi.fn(async () => ({ text: 'ok' }))
  };
  const status = new SourceStatus([source.id]);
  const availability = new SourceAvailability(status);
  const router = new StickyRouter([source], {
    registry: () => admitListed({
      ...legacyKiloRegistry,
      adapters: [legacyKiloRegistry.adapters.find(a => a.id === 'kilo')!]
    }),
    observation: status,
    availability
  });
  await router.close();
  expect(await availability.probeMetadata(source)).toBe(true);
  await availability.close();
  await availability.close();
  await expect(availability.probeMetadata(source)).rejects.toThrowError(SourceError);
});

it('gives source.availabilityTimeoutMs precedence over a longer fallback timeout on probeMetadata and probeHealth', async () => {
  vi.useFakeTimers();
  let releaseMeta!: (value: boolean) => void;
  let releaseHealth!: (value: boolean) => void;
  const bounded: Source = {
    id: 'kilo',
    availabilityTimeoutMs: 15,
    available: vi.fn(() => new Promise<boolean>(resolve => { releaseMeta = resolve; })),
    healthCheck: vi.fn(() => new Promise<boolean>(resolve => { releaseHealth = resolve; })),
    complete: vi.fn()
  };
  const fallbackOnly: Source = {
    id: 'opencode',
    available: vi.fn(() => new Promise<boolean>(() => {})),
    complete: vi.fn()
  };
  const availability = new SourceAvailability(new SourceStatus([bounded.id, fallbackOnly.id]), 500);

  const metaTimeout = expect(availability.probeMetadata(bounded, { timeoutMs: 250 })).rejects.toMatchObject({ code: 'timeout' });
  await vi.advanceTimersByTimeAsync(16);
  await metaTimeout;
  releaseMeta(true);
  await vi.advanceTimersByTimeAsync(0);

  const healthTimeout = expect(availability.probeHealth(bounded, { timeoutMs: 250 })).rejects.toMatchObject({ code: 'timeout' });
  await vi.advanceTimersByTimeAsync(16);
  await healthTimeout;
  releaseHealth(true);
  await vi.advanceTimersByTimeAsync(0);

  // Without an adapter deadline, the caller-supplied fallback timeout applies.
  const fallbackTimeout = expect(availability.probeMetadata(fallbackOnly, { timeoutMs: 40 })).rejects.toMatchObject({ code: 'timeout' });
  await vi.advanceTimersByTimeAsync(41);
  await fallbackTimeout;
  await availability.close();
});

it('closes in the same tick before scheduled admission or reserve callbacks start', async () => {
  const source: Source = {
    id: 'kilo',
    available: vi.fn(async () => true),
    complete: vi.fn()
  };
  const availability = new SourceAvailability(new SourceStatus([source.id]));
  expect(availability.start([source])).toBe(1);
  const reserve = availability.probeMetadata(source);
  const reserveRejected = expect(reserve).rejects.toMatchObject({ code: 'cancelled' });

  await availability.close();
  await reserveRejected;
  expect(source.available).not.toHaveBeenCalled();
  expect(availability.hasPending()).toBe(false);
});

it('propagates quota-shaped caller abort reasons instead of mapping them to false on metadata and health probes', async () => {
  const source: Source = {
    id: 'kilo',
    available: vi.fn(() => new Promise<boolean>(() => {})),
    healthCheck: vi.fn(() => new Promise<boolean>(() => {})),
    complete: vi.fn()
  };
  const availability = new SourceAvailability(new SourceStatus([source.id]));

  const metaAbort = new AbortController();
  const metaProbe = availability.probeMetadata(source, { signal: metaAbort.signal });
  await turn();
  metaAbort.abort(new SourceError('quota', 'caller aborted with quota'));
  await expect(metaProbe).rejects.toMatchObject({ code: 'quota', message: 'caller aborted with quota' });

  const healthAbort = new AbortController();
  const healthProbe = availability.probeHealth(source, { signal: healthAbort.signal });
  await turn();
  healthAbort.abort(new SourceError('quota', 'health caller aborted with quota'));
  await expect(healthProbe).rejects.toMatchObject({ code: 'quota', message: 'health caller aborted with quota' });

  await availability.close();
});
