import { legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { DeclarativeApi } from './declarative-api.js';
import { admitListed } from './fixtures/admitted-models.js';
import { afterEach, expect, it, vi } from 'vitest';
import { StickyRouter } from './routing.js';
import { ConsentSource } from './consent-source.js';
import { Kilo } from './kilo.js';
import { MistralVibe } from './mistral-vibe.js';
import { openCodeApp } from './opencode-app.js';
import { Perch } from './perch.js';
import { Pollinations } from './pollinations.js';
import type { Completion, ModelRequest, Source } from './source.js';

const routers: StickyRouter[] = [];
afterEach(async () => { await Promise.all(routers.splice(0).map(router => router.close())); });
const read = { type: 'function' as const, function: { name: 'read', parameters: { type: 'object' } } };
const ask = (content: string, patch: Partial<ModelRequest> = {}): ModelRequest => ({ model: 'grunt', messages: [{ role: 'user', content }], cwd: '/tmp', tools: [read], stream: false, ...patch });
const text = (content: string, patch: Partial<ModelRequest> = {}) => ask(content, { tools: [], ...patch });
const source = (id: string): Source => ({ id, supportsFunctionTools: true, available: vi.fn(async () => true), complete: vi.fn(async () => ({ text: id })) });
function gate() { let open!: () => void; const promise = new Promise<void>(resolve => { open = resolve; }); return { promise, open }; }
function pool(items: Source[], attempt: (source: Source, request: ModelRequest, signal: AbortSignal) => Promise<Completion>, extra: Partial<ConstructorParameters<typeof StickyRouter>[1]> = {}, weights: Record<string, number> = {}) {
  const router = new StickyRouter(items, {
    registry: () => admitListed({ ...legacyKiloRegistry, adapters: items.map(item => ({ ...legacyKiloRegistry.adapters.find(a => a.id === item.id)!, weight: weights[item.id] ?? 1, fit: 'possible' as const })) }),
    random: () => 0, attempt, ...extra
  });
  routers.push(router);
  return router;
}
const answer = async (item: Source) => ({ text: item.id });
it('draws cold tool routes on equal footing regardless of legacy tier or catalog weight', async () => {
  const picks = async (random: number) => {
    const picked: string[] = [];
    const items = [source('kilo'), source('livekit'), source('beatapi')];
    const router = pool(items, async item => { picked.push(item.id); return answer(item); }, { random: () => random }, { kilo: 1, livekit: 3, beatapi: 0.01 });
    await router.complete(ask(`weights ${random}`), AbortSignal.timeout(2000));
    return picked[0];
  };
  // All three eligible routes enter drawPosterior with uniform base weight 1 (1/3 share each).
  expect(await picks(0.1)).toBe('kilo'); expect(await picks(0.5)).toBe('livekit'); expect(await picks(0.9)).toBe('beatapi');
});

it('spreads concurrent tool tasks across idle sources', async () => {
  const picked: string[] = [], hold = gate();
  const router = pool([source('mistral-vibe'), source('kilo'), source('livekit'), source('runcrate'), source('beatapi')], async item => { picked.push(item.id); await hold.promise; return answer(item); });
  const tasks = [1, 2, 3].map(n => router.complete(ask(`subagent ${n}`), AbortSignal.timeout(5000)));
  await vi.waitFor(() => expect(picked).toHaveLength(3));
  expect(new Set(picked).size).toBe(3);
  hold.open();
  await Promise.all(tasks);
});

it('spreads concurrent text-only tasks across all idle sources as before', async () => {
  const picked: string[] = [], hold = gate();
  const router = pool([source('mistral-vibe'), source('kilo'), source('livekit'), source('runcrate'), source('beatapi')], async item => { picked.push(item.id); await hold.promise; return answer(item); });
  const tasks = [1, 2, 3, 4, 5].map(n => router.complete(text(`plain ${n}`), AbortSignal.timeout(5000)));
  await vi.waitFor(() => expect(picked).toHaveLength(5));
  expect(new Set(picked).size).toBe(5);
  hold.open();
  await Promise.all(tasks);
});

it('keeps MCP and API tool routes eligible and skips plain chat sources for tools', async () => {
  const native: Source[] = [openCodeApp('/nonexistent'), new Kilo(), new DeclarativeApi('zro')];
  if (process.platform !== 'win32') native.push(new MistralVibe());
  const plain: Source[] = [new Perch(), new Pollinations()];
  expect(native.every(source => source.supportsFunctionTools)).toBe(true);
  expect(plain.every(source => !source.supportsFunctionTools)).toBe(true);
  expect(new ConsentSource(native[0]!, '/nonexistent').supportsFunctionTools).toBe(true);
  expect(new ConsentSource(plain[0]!, '/nonexistent').supportsFunctionTools).toBe(false);
  await Promise.all([...native, ...plain].map(source => source.close?.()));
});
