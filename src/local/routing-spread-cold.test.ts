import { legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { afterEach, expect, it, vi } from 'vitest';
import { admitListed } from './fixtures/admitted-models.js';
import { FIRST_DRAW_IDLE_WAIT_MS, StickyRouter } from './routing.js';
import { SourceAvailability } from './source-availability.js';
import { SourceStatus } from './source-status.js';
import { Sources } from './source.js';
import type { Completion, ModelRequest, Source } from './source.js';

// A first draw whose only ready source is busy waits, for a bounded time, for the admission checks of sources that
// may be idle, so parallel subagents spread on a cold or half-expired availability cache. (0.10.15 drew the busy one.)
const routers: StickyRouter[] = [], availabilities: SourceAvailability[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(routers.splice(0).map(router => router.close()));
  await Promise.all(availabilities.splice(0).map(value => value.close()));
});
const read = { type: 'function' as const, function: { name: 'read', parameters: { type: 'object' } } };
const ask = (content: string, tools = true): ModelRequest => ({ model: 'grunt', messages: [{ role: 'user', content }], cwd: '/tmp', tools: tools ? [read] : [], stream: false });
const hang = () => vi.fn(() => new Promise<boolean>(() => {}));
function make(id: string, available: Source['available'] | undefined = undefined): Source {
  return { id, supportsFunctionTools: true, available: available ?? vi.fn(async () => true), complete: vi.fn(async () => ({ text: id })) };
}
function gate() { let open!: () => void; const promise = new Promise<void>(resolve => { open = resolve; }); return { promise, open }; }
// An admission check that stays pending until the test settles it, so no real timer decides the order.
function deferredCheck(result: boolean) {
  const settle = gate();
  return { available: vi.fn(async () => { await settle.promise; return result; }), settle: settle.open };
}
const realSetImmediate = globalThis.setImmediate;
const fakeClock = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
// Advances the fake clock 1ms at a time, letting the router's real setImmediate turns run first, until
// `done` holds. Returns the fake time spent, which machine load cannot change.
async function advanceUntil(done: () => boolean, maxMs = 2 * FIRST_DRAW_IDLE_WAIT_MS) {
  const started = Date.now();
  while (!done()) {
    if (Date.now() - started > maxMs) throw new Error(`still waiting after ${maxMs}ms of fake time`);
    await new Promise(resolve => realSetImmediate(resolve));
    await vi.advanceTimersByTimeAsync(1);
  }
  return Date.now() - started;
}
// Advances the fake clock by `ms`, one millisecond and one real setImmediate turn at a time.
async function advanceBy(ms: number) {
  for (let i = 0; i < ms; i++) {
    await new Promise(resolve => realSetImmediate(resolve));
    await vi.advanceTimersByTimeAsync(1);
  }
}
function pool(items: Source[], attempt: (source: Source, request: ModelRequest, signal: AbortSignal) => Promise<Completion>) {
  const router = new StickyRouter(items, {
    registry: () => admitListed({ ...legacyKiloRegistry, adapters: items.map(item => ({ ...legacyKiloRegistry.adapters.find(a => a.id === item.id)!, weight: 1, fit: 'possible' as const })) }),
    random: () => 0, attempt
  });
  routers.push(router);
  return router;
}
// Holds kilo busy with a main task, so a new task finds it ready but busy while the other checks are pending.
async function busyMain(items: Source[]) {
  const picked: string[] = [], hold = gate();
  // Tests may swap how later attempts run through this public attempt hook.
  const attempts = { run: async (source: Source) => { picked.push(source.id); await hold.promise; return { text: source.id }; } };
  const router = pool(items, source => attempts.run(source));
  const main = router.complete(ask('main task'), AbortSignal.timeout(10000));
  await vi.waitFor(() => expect(picked).toEqual(['kilo']));
  return { picked, hold, router, main, attempts };
}

it('spreads cold-cache subagents over idle sources instead of the busy ready one', async () => {
  const livekit = deferredCheck(true), runcrate = deferredCheck(true);
  const items = [make('kilo'), make('livekit', livekit.available), make('runcrate', runcrate.available)];
  const { picked, hold, router, main } = await busyMain(items);
  const subagents = [1, 2].map(n => router.complete(ask(`subagent ${n}`), AbortSignal.timeout(10000)));
  await vi.waitFor(() => { expect(livekit.available).toHaveBeenCalled(); expect(runcrate.available).toHaveBeenCalled(); });
  // Both subagents wait for the pending checks instead of drawing the busy source.
  expect(picked).toEqual(['kilo']);
  livekit.settle();
  await vi.waitFor(() => expect(picked).toHaveLength(2));
  runcrate.settle();
  await vi.waitFor(() => expect(picked).toHaveLength(3));
  expect(picked.slice(1).sort()).toEqual(['livekit', 'runcrate']);
  hold.open();
  await Promise.all([main, ...subagents]);
});

it('does not wait when the ready source is idle', async () => {
  const items = [make('kilo'), make('livekit', hang()), make('runcrate', hang())];
  const picked: string[] = [];
  const router = pool(items, async source => { picked.push(source.id); return { text: source.id }; });
  // The clock never advances, so any idle wait would hang this request.
  fakeClock();
  await expect(router.complete(ask('lone task'), AbortSignal.timeout(5000))).resolves.toEqual({ text: 'kilo' });
});

it('stops waiting after FIRST_DRAW_IDLE_WAIT_MS and shares the busy source', async () => {
  const items = [make('kilo'), make('livekit', hang()), make('runcrate', hang())];
  // The fake clock is installed before any work starts, so no admission probe runs on real timers.
  fakeClock();
  const { picked, hold, router, main } = await busyMain(items);
  const sub = router.complete(ask('subagent'), AbortSignal.timeout(20000));
  const waited = await advanceUntil(() => picked.length === 2);
  expect(picked).toEqual(['kilo', 'kilo']);
  expect(waited).toBeGreaterThanOrEqual(FIRST_DRAW_IDLE_WAIT_MS);
  expect(waited).toBeLessThan(FIRST_DRAW_IDLE_WAIT_MS + 100);
  vi.useRealTimers();
  hold.open();
  await Promise.all([main, sub]);
});

it('shares the busy source as soon as every pending check has settled negatively', async () => {
  const livekit = deferredCheck(false), runcrate = deferredCheck(false);
  const items = [make('kilo'), make('livekit', livekit.available), make('runcrate', runcrate.available)];
  fakeClock();
  const { picked, hold, router, main } = await busyMain(items);
  const sub = router.complete(ask('subagent'), AbortSignal.timeout(10000));
  // The subagent is still waiting on the pending checks after 100ms.
  await advanceBy(100);
  expect(picked).toEqual(['kilo']);
  // Once both checks fail, sharing must not wait out the rest of the idle window.
  livekit.settle(); runcrate.settle();
  const waited = await advanceUntil(() => picked.length === 2);
  expect(picked).toEqual(['kilo', 'kilo']);
  expect(waited).toBeLessThan(FIRST_DRAW_IDLE_WAIT_MS - 100);
  vi.useRealTimers();
  hold.open();
  await Promise.all([main, sub]);
});

it('never makes a healthy bound task wait for pending checks', async () => {
  const items = [make('kilo'), make('livekit', hang())];
  fakeClock();
  const { picked, hold, router, main, attempts } = await busyMain(items);
  hold.open(); await main;
  const other = gate(), again = picked.length;
  attempts.run = async (source: Source) => { picked.push(source.id); await other.promise; return { text: source.id }; };
  const occupied = router.complete(ask('another task'), AbortSignal.timeout(10000));
  await vi.waitFor(() => expect(picked).toHaveLength(again + 1));
  const resumed = router.complete(ask('main task'), AbortSignal.timeout(10000));
  // The bound task resumes on its source without waiting for the hung check or the idle window.
  await advanceUntil(() => picked.length === again + 2, 500);
  expect(picked.slice(again)).toEqual(['kilo', 'kilo']);
  vi.useRealTimers();
  other.open();
  await Promise.all([occupied, resumed]);
});

it('SourceAvailability.changed resolves after maxMs and leaves no listener or timer behind', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const status = new SourceStatus(['a']), availability = new SourceAvailability(status);
  availabilities.push(availability);
  availability.start([make('a', hang())]);
  const controller = new AbortController();
  const before = vi.getTimerCount();
  const waited = availability.changed(controller.signal, 500);
  await vi.advanceTimersByTimeAsync(499);
  let done = false; void waited.then(() => { done = true; });
  await vi.advanceTimersByTimeAsync(0);
  expect(done).toBe(false);
  await vi.advanceTimersByTimeAsync(2);
  await waited;
  expect(vi.getTimerCount()).toBe(before);
  // An abort rejects and also clears the timer.
  const second = availability.changed(controller.signal, 500);
  controller.abort(new Error('stop'));
  await expect(second).rejects.toThrow('stop');
  expect(vi.getTimerCount()).toBe(before);
});

it('probes the most promising sources first: recently positive, then never checked, then denied', async () => {
  let clock = 1_000_000;
  const status = new SourceStatus(['s1', 's2', 's3', 's4', 's5', 's6'], () => clock);
  const prime = async (id: string, result: boolean) => { clock += 1000; await status.available(make(id, vi.fn(async () => result))); };
  await prime('s1', false); await prime('s2', true); await prime('s4', false); await prime('s5', true);   // s3 and s6 never checked
  clock += 40_000;   // every cached answer has expired
  const order: string[] = [];
  const availability = new SourceAvailability(status);
  availabilities.push(availability);
  const probes = ['s1', 's2', 's3', 's4', 's5', 's6'].map(id => make(id, vi.fn(() => { order.push(id); return new Promise<boolean>(() => {}); })));
  expect(availability.start(probes)).toBe(4);
  await vi.waitFor(() => expect(order).toHaveLength(4));
  // s5 answered positively most recently, then s2; never-checked s3 and s6 come before the denied s1 and s4.
  expect(order).toEqual(['s5', 's2', 's3', 's6']);
});

it('reports the age of the last check and whether routing would consider the source now, without changing state', async () => {
  let clock = 5_000_000;
  const items = [make('kilo'), make('livekit')];
  const sources = new Sources(items, { registry: () => admitListed({ ...legacyKiloRegistry, adapters: items.map(item => ({ ...legacyKiloRegistry.adapters.find(a => a.id === item.id)!, weight: 1 })) }), random: () => 0, now: () => clock });
  try {
    const row = (id: string) => sources.status().sources.find(candidate => candidate.id === id)!;
    expect(row('kilo')).not.toHaveProperty('checkedAgoSeconds');
    expect(row('kilo').routable).toBe(false);
    await sources.complete(ask('warm', false), AbortSignal.timeout(2000));
    const { state } = row('kilo');
    expect(row('kilo')).toMatchObject({ checkedAgoSeconds: 0, routable: true, probeFresh: true });
    clock += 31_000;
    expect(row('kilo')).toMatchObject({ checkedAgoSeconds: 31, routable: true, probeFresh: false, state });
    expect(row('livekit')).toMatchObject({ routable: true, probeFresh: false });
  } finally { await sources.close(); }
});

it('marks a ready source not routable while a fresh negative check bars it', async () => {
  let clock = 5_000_000, open = true;
  const status = new SourceStatus(['s1'], () => clock);
  const source = make('s1', vi.fn(async () => open));
  const row = () => status.snapshot({ ids: ['s1'], disabled: new Set(), pending: new Set(), verifying: new Set(), preparing: new Set() }).sources[0]!;
  await status.complete(source, ask('warm', false), AbortSignal.timeout(2000));
  clock += 60_000;
  expect(row()).toMatchObject({ state: 'ready', routable: true });
  open = false; await status.available(source);
  expect(row()).toMatchObject({ routable: false });
  clock += 31_000;
  expect(row().routable).toBe(false); // state is now unavailable until a positive check
});
