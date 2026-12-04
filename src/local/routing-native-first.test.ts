import { DeclarativeApi } from './declarative-api.js';
import { admitListed } from './fixtures/admitted-models.js';
import { afterEach, expect, it, vi } from 'vitest';
import { bundledRegistry } from '../registry.js';
import { EMULATED_TOOLS_SHARE, StickyRouter } from './routing.js';
import { SourceError } from './source.js';
import { ConsentSource } from './consent-source.js';
import { Kilo } from './kilo.js';
import { MistralVibe } from './mistral-vibe.js';
import { Perch } from './perch.js';
import { Pollinations } from './pollinations.js';
import type { Completion, ModelRequest, Source } from './source.js';

// A fresh tool draw prefers healthy native tool routes over JSON bridges by weight: a bridge keeps a
// reduced share (EMULATED_TOOLS_SHARE) instead of being skipped.
const routers: StickyRouter[] = [];
afterEach(async () => { await Promise.all(routers.splice(0).map(router => router.close())); });
const read = { type: 'function' as const, function: { name: 'read', parameters: { type: 'object' } } };
const ask = (content: string, patch: Partial<ModelRequest> = {}): ModelRequest => ({ model: 'grunt', messages: [{ role: 'user', content }], cwd: '/tmp', tools: [read], stream: false, ...patch });
const text = (content: string, patch: Partial<ModelRequest> = {}) => ask(content, { tools: [], ...patch });
const source = (id: string, bridged = false): Source => ({ id, supportsFunctionTools: true, ...(bridged ? { jsonToolBridge: true } : {}), available: vi.fn(async () => true), complete: vi.fn(async () => ({ text: id })) });
function gate() { let open!: () => void; const promise = new Promise<void>(resolve => { open = resolve; }); return { promise, open }; }
// Bridged sources come first in the source list, so a fixed draw of 0 tests the native preference.
function pool(items: Source[], attempt: (source: Source, request: ModelRequest, signal: AbortSignal) => Promise<Completion>, extra: Partial<ConstructorParameters<typeof StickyRouter>[1]> = {}, weights: Record<string, number> = {}) {
  const router = new StickyRouter(items, {
    registry: () => admitListed({ ...bundledRegistry, adapters: items.map(item => ({ ...bundledRegistry.adapters.find(a => a.id === item.id)!, weight: weights[item.id] ?? 1, fit: 'possible' as const })) }),
    random: () => 0, attempt, ...extra
  });
  routers.push(router);
  return router;
}
const answer = async (item: Source) => ({ text: item.id });
const mixed = () => [source('mistral-vibe', true), source('perch', true), source('kilo'), source('livekit'), source('runcrate')];

it('keeps bridged sources in a first tool draw with a reduced share next to open native sources', async () => {
  const picked: string[] = [];
  for (let step = 0; step < 20; step++) {
    const router = pool(mixed(), async item => { picked.push(item.id); return answer(item); }, { random: () => step / 20 });
    await router.complete(ask(`first draw ${step}`), AbortSignal.timeout(2000));
  }
  const bridged = picked.filter(id => id === 'mistral-vibe' || id === 'perch').length;
  expect(picked).toHaveLength(20);
  expect(EMULATED_TOOLS_SHARE).toBeLessThan(1);
  expect(bridged).toBeGreaterThan(0);
  expect(bridged).toBeLessThan(20 - bridged);
});

it('keeps relative native weights within each tool tier', async () => {
  const picks = async (random: number) => {
    const picked: string[] = [];
    const items = [source('kilo'), source('livekit'), source('beatapi')];
    const router = pool(items, async item => { picked.push(item.id); return answer(item); }, { random: () => random }, { kilo: 1, livekit: 3, beatapi: 1 });
    await router.complete(ask(`weights ${random}`), AbortSignal.timeout(2000));
    return picked[0];
  };
  // Kilo gets the stable share. Cold experimental routes split their share in catalog weight order.
  expect(await picks(0.1)).toBe('kilo'); expect(await picks(0.94)).toBe('livekit'); expect(await picks(0.96)).toBe('beatapi'); expect(await picks(0.99)).toBe('beatapi');
});

it('still draws a bridged source for a text-only request, with the unchanged weighted draw', async () => {
  const picked: string[] = [];
  const router = pool(mixed(), async item => { picked.push(item.id); return answer(item); });
  await router.complete(text('no tools'), AbortSignal.timeout(2000));
  expect(picked).toEqual(['mistral-vibe']);
});

it.each(['disabled', 'unavailable'])('draws a bridged tool route when the native source is %s', async state => {
  const native = source('kilo');
  if (state === 'unavailable') vi.mocked(native.available).mockResolvedValue(false);
  const router = pool([source('mistral-vibe', true), native], answer, { disabled: new Set(state === 'disabled' ? ['kilo'] : []) });
  await expect(router.complete(ask('bridge available'), AbortSignal.timeout(2000))).resolves.toMatchObject({ text: 'mistral-vibe' });
});

it('answers from a JSON bridge when every native source fails', async () => {
  const picked: string[] = [];
  const router = pool(mixed(), async item => {
    picked.push(item.id);
    if (['kilo', 'livekit', 'runcrate'].includes(item.id)) throw new SourceError('upstream', 'overloaded', 30);
    return answer(item);
  }, { random: () => 0.99 });
  const result = await router.complete(ask('fallback'), AbortSignal.timeout(2000));
  expect(['mistral-vibe', 'perch']).toContain(result.text);
  expect(picked.at(-1)).toBe(result.text);
});

it('keeps a healthy session pinned to a bridged source when tools are attached', async () => {
  const picked: string[] = [];
  const router = pool(mixed(), async item => {
    picked.push(item.id);
    return answer(item);
  });
  const first = text('bound session', { sessionId: 'bridge-session' });
  await expect(router.complete(first, AbortSignal.timeout(2000))).resolves.toMatchObject({ text: 'mistral-vibe' });
  expect(picked).toEqual(['mistral-vibe']);
  const next = ask('now use tools', { sessionId: 'bridge-session' });
  await expect(router.complete(next, AbortSignal.timeout(2000))).resolves.toMatchObject({ text: 'mistral-vibe' });
  expect(picked).toEqual(['mistral-vibe', 'mistral-vibe']);
});

it('does not apply to an explicit source selection', async () => {
  const picked: string[] = [];
  const router = pool(mixed(), async item => { picked.push(item.id); return answer(item); });
  await router.complete(ask('explicit', { model: 'mistral-vibe' }), AbortSignal.timeout(2000));
  expect(picked).toEqual(['mistral-vibe']);
});

it('uses a ready bridge while the native source is still checking availability', async () => {
  const pending = gate(), native = source('kilo'), bridge = source('mistral-vibe', true);
  vi.mocked(native.available).mockImplementation(async () => { await pending.promise; return true; });
  const router = pool([bridge, native], answer);
  try {
    await expect(router.complete(ask('cold native cache'), AbortSignal.timeout(2000))).resolves.toMatchObject({ text: 'mistral-vibe' });
    expect(native.available).toHaveBeenCalledOnce();
  } finally { pending.open(); }
});

it('spreads concurrent tool tasks across idle sources', async () => {
  const picked: string[] = [], hold = gate();
  const router = pool(mixed(), async item => { picked.push(item.id); await hold.promise; return answer(item); });
  const tasks = [1, 2, 3].map(n => router.complete(ask(`subagent ${n}`), AbortSignal.timeout(5000)));
  await vi.waitFor(() => expect(picked).toHaveLength(3));
  expect(new Set(picked).size).toBe(3);
  hold.open();
  await Promise.all(tasks);
});

it('spreads more subagents than native sources across idle routes first', async () => {
  const picked: string[] = [], hold = gate();
  const router = pool(mixed(), async item => { picked.push(item.id); await hold.promise; return answer(item); });
  const tasks = [1, 2, 3, 4, 5].map(n => router.complete(ask(`crowd ${n}`), AbortSignal.timeout(5000)));
  await vi.waitFor(() => expect(picked).toHaveLength(5));
  expect(new Set(picked).size).toBe(5);
  hold.open();
  await Promise.all(tasks);
});

it('spreads concurrent text-only tasks across all idle sources as before', async () => {
  const picked: string[] = [], hold = gate();
  const router = pool(mixed(), async item => { picked.push(item.id); await hold.promise; return answer(item); });
  const tasks = [1, 2, 3, 4, 5].map(n => router.complete(text(`plain ${n}`), AbortSignal.timeout(5000)));
  await vi.waitFor(() => expect(picked).toHaveLength(5));
  expect(new Set(picked).size).toBe(5);
  hold.open();
  await Promise.all(tasks);
});

it('marks exactly the JSON-bridged adapters, and keeps the mark through a consent guard', async () => {
  const bridged = [new MistralVibe(), new Perch(), new Pollinations()];
  const native = [new Kilo(), new DeclarativeApi('zro')];
  expect(bridged.map(item => item.jsonToolBridge)).toEqual([true, true, true]);
  expect(native.map(item => item.jsonToolBridge === true)).toEqual([false, false]);
  expect(new ConsentSource(bridged[0]!, '/nonexistent').jsonToolBridge).toBe(true);
  expect(new ConsentSource(native[0]!, '/nonexistent').jsonToolBridge).toBeUndefined();
  await Promise.all([...bridged, ...native].map(item => item.close?.()));
});
