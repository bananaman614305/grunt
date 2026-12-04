import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { RefusalSource, ROUTING_REFUSAL_MS, clearRefusalRecordedBefore, readProviderRefusal, recordProviderRefusal } from './provider-refusal.js';
import { SourceError, Sources } from './source.js';
import { bundledRegistry } from '../registry.js';
import type { ModelRequest, Source } from './source.js';

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
const request: ModelRequest = { model: 'beatapi', messages: [{ role: 'user', content: 'hi' }], tools: [], cwd: '/tmp', stream: false };

it('treats one provider refusal as a short routing bench, still sends a named request, and clears it on success', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-refusal-')); directories.push(directory);
  let now = Date.now();
  const inner: Source = { id: 'beatapi', available: vi.fn(async () => true), complete: vi.fn(async () => ({ text: 'served' })) };
  const route = new RefusalSource(inner, directory, () => now);
  await recordProviderRefusal(directory, 'beatapi', new SourceError('refused', 'forbidden', undefined, undefined, { httpStatus: 403 }), true);
  expect(route.accountRefused()).toBe(true);
  // The refusal keeps automatic routing away briefly, but the wrapper itself never blocks a request. A request
  // that starts after the refusal clears it when it succeeds.
  now = Date.now() + 5;
  await expect(route.complete(request, new AbortController().signal)).resolves.toEqual({ text: 'served' });
  expect(inner.complete).toHaveBeenCalledOnce();
  await expect(readProviderRefusal(directory, 'beatapi')).resolves.toBeUndefined();
  expect(route.accountRefused()).toBe(false);

  await recordProviderRefusal(directory, 'beatapi', new SourceError('refused', 'forbidden', undefined, undefined, { httpStatus: 403 }), true);
  expect(route.accountRefused()).toBe(true);
  now = Date.now() + ROUTING_REFUSAL_MS + 1000;
  expect(route.accountRefused()).toBe(false);
  // Setup still sees the record and starts no new signup until a success or the person clears it.
  await expect(readProviderRefusal(directory, 'beatapi')).resolves.toBeDefined();
});

it('keeps a refusal seen only by an availability read advisory: automatic routing still reaches the provider', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-refusal-')); directories.push(directory);
  const inner: Source = {
    id: 'kilo',
    available: vi.fn(async () => { throw new SourceError('refused', 'forbidden', undefined, undefined, { httpStatus: 403 }); }),
    complete: vi.fn(async () => ({ text: 'served' }))
  };
  const route = new RefusalSource(inner, directory);
  const sources = new Sources([route], { registry: () => ({ ...bundledRegistry, adapters: [bundledRegistry.adapters.find(adapter => adapter.id === 'kilo')!] }) });
  try {
    await expect(route.available()).rejects.toMatchObject({ code: 'refused' });
    expect(route.refusalRecorded()).toBe(true);
    expect(route.accountRefused()).toBe(false);
    expect(sources.retired('kilo')).toBe(false);
    expect(sources.needsSignup('kilo')).toBe(false);
    await expect(sources.complete({ ...request, model: 'grunt' }, new AbortController().signal)).resolves.toEqual({ text: 'served' });
    expect(inner.complete).toHaveBeenCalledOnce();
  } finally { await sources.close(); }
});

it('lets one automatic request test a route when a routed refusal expires, through the refusal wrapper', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-refusal-')); directories.push(directory);
  let offset = 0;
  const now = () => Date.now() + offset;
  let finish!: () => void;
  const held = new Promise<void>(resolve => { finish = resolve; });
  const inner: Source = {
    id: 'kilo',
    available: vi.fn(async () => true),
    complete: vi.fn()
      .mockRejectedValueOnce(new SourceError('refused', 'forbidden', undefined, undefined, { httpStatus: 403 }))
      .mockImplementation(async () => { await held; return { text: 'served' }; })
  };
  const other: Source = { id: 'opencode', available: vi.fn(async () => false), complete: vi.fn(async () => ({ text: 'other' })) };
  const route = new RefusalSource(inner, directory, now);
  const registry = { ...bundledRegistry, adapters: bundledRegistry.adapters.filter(adapter => ['kilo', 'opencode'].includes(adapter.id)) };
  const sources = new Sources([route, other], { registry: () => registry, now, random: () => 0 });
  const ask = (content: string) => sources.complete({ ...request, model: 'grunt', messages: [{ role: 'user', content }] }, AbortSignal.timeout(2000));
  try {
    await ask('refused').catch(() => {});
    expect(route.accountRefused()).toBe(true);
    offset += ROUTING_REFUSAL_MS + 1000;
    expect(route.accountRefused()).toBe(false);
    const first = ask('recovery');
    await vi.waitFor(() => expect(inner.complete).toHaveBeenCalledTimes(2));
    const others = await Promise.allSettled([1, 2, 3, 4].map(n => ask(`concurrent ${n}`)));
    expect(inner.complete).toHaveBeenCalledTimes(2);
    expect(others.every(result => result.status === 'rejected')).toBe(true);
    finish();
    await expect(first).resolves.toEqual({ text: 'served' });
    await expect(readProviderRefusal(directory, 'kilo')).resolves.toBeUndefined();
  } finally { finish(); await sources.close(); }
});

it('does not let a reply to an older request remove a refusal recorded for a newer request', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-refusal-')); directories.push(directory);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const inner: Source = {
    id: 'kilo',
    available: vi.fn(async () => true),
    complete: vi.fn()
      .mockImplementationOnce(async () => { await held; return { text: 'older reply' }; })
      .mockRejectedValueOnce(new SourceError('refused', 'forbidden', undefined, undefined, { httpStatus: 403 }))
      .mockResolvedValue({ text: 'served' })
  };
  const other: Source = { id: 'opencode', available: vi.fn(async () => false), complete: vi.fn(async () => ({ text: 'other' })) };
  const route = new RefusalSource(inner, directory);
  const registry = { ...bundledRegistry, adapters: bundledRegistry.adapters.filter(adapter => ['kilo', 'opencode'].includes(adapter.id)) };
  const sources = new Sources([route, other], { registry: () => registry, random: () => 0 });
  const ask = (content: string, model = 'grunt') => sources.complete({ ...request, model, messages: [{ role: 'user', content }] }, AbortSignal.timeout(2000));
  try {
    const older = ask('older', 'kilo');
    await vi.waitFor(() => expect(inner.complete).toHaveBeenCalledTimes(1));
    await new Promise(resolve => setTimeout(resolve, 5));
    await expect(ask('newer', 'kilo')).rejects.toMatchObject({ code: 'refused' });
    expect(route.accountRefused()).toBe(true);
    release();
    await expect(older).resolves.toEqual({ text: 'older reply' });
    expect(route.accountRefused()).toBe(true);
    await expect(ask('automatic')).rejects.toBeDefined();
    expect(inner.complete).toHaveBeenCalledTimes(2);
  } finally { release(); await sources.close(); }
});

it('keeps a refusal recorded between an older success reading the record and removing it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-refusal-')); directories.push(directory);
  const refusal = () => new SourceError('refused', 'forbidden', undefined, undefined, { httpStatus: 403 });
  await recordProviderRefusal(directory, 'kilo', refusal(), true);
  const older = (await readProviderRefusal(directory, 'kilo'))!;
  await new Promise(resolve => setTimeout(resolve, 5));
  const startedAt = Date.now();
  await new Promise(resolve => setTimeout(resolve, 5));
  let fresh: Promise<unknown> | undefined;
  const removed = await clearRefusalRecordedBefore(directory, 'kilo', startedAt, () => true, async () => {
    // A newer request is refused while the older success holds the record.
    fresh = recordProviderRefusal(directory, 'kilo', refusal(), true);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect((await readProviderRefusal(directory, 'kilo'))?.refused_at).toBe(older.refused_at);
  });
  expect(removed).toBe(true);
  await fresh;
  const current = await readProviderRefusal(directory, 'kilo');
  expect(current).toBeDefined();
  expect(Date.parse(current!.refused_at)).toBeGreaterThan(startedAt);
  expect(new RefusalSource({ id: 'kilo', available: async () => true, complete: async () => ({ text: '' }) }, directory).accountRefused()).toBe(true);
});

it('waits for another process holding the refusal lock before comparing and removing the record', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-refusal-')); directories.push(directory);
  const refusal = () => new SourceError('refused', 'forbidden', undefined, undefined, { httpStatus: 403 });
  await recordProviderRefusal(directory, 'kilo', refusal(), true);
  await new Promise(resolve => setTimeout(resolve, 5));
  const startedAt = Date.now();
  await new Promise(resolve => setTimeout(resolve, 5));
  // Another process takes the lock and records a newer refusal.
  const lock = join(directory, 'refused-providers', 'kilo.json.lock');
  await writeFile(lock, '', { mode: 0o600 });
  let settled = false;
  const clearing = clearRefusalRecordedBefore(directory, 'kilo', startedAt).finally(() => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(settled).toBe(false);
  await writeFile(join(directory, 'refused-providers', 'kilo.json'), JSON.stringify({ reason: 'HTTP 403', http_status: 403, refused_at: new Date().toISOString(), routed: true }), { mode: 0o600 });
  await rm(lock);
  await expect(clearing).resolves.toBe(false);
  expect(new RefusalSource({ id: 'kilo', available: async () => true, complete: async () => ({ text: '' }) }, directory).accountRefused()).toBe(true);
});
