import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { RefusalSource, ROUTING_REFUSAL_MS, readProviderRefusal, recordProviderRefusal } from './provider-refusal.js';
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
  // The refusal keeps automatic routing away briefly, but the wrapper itself never blocks a request.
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
