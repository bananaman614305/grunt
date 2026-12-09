import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bundledRegistry, publishedRegistry, publishedV1Registry, publishedV2Registry, publishedV3Registry, publishedV4Registry, publishedV6Registry, publishedV10Registry } from '../registry.js';
import type { Registry } from '../registry.js';
import { REGISTRY_URL, RegistrySync } from './registry.js';

const directories: string[] = [];
async function directory() {
  const path = await mkdtemp(join(tmpdir(), 'grunt-registry-freshness-'));
  directories.push(path);
  return path;
}
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});
function published(delta: number, ids = ['kilo']): Registry {
  return { ...structuredClone(bundledRegistry), published: new Date(Date.parse(bundledRegistry.published) + delta).toISOString(),
    adapters: structuredClone(bundledRegistry.adapters.filter(adapter => ids.includes(adapter.id))) };
}

it.each([-1000, 0])('an npm upgrade ignores an older or conflicting saved pool without sending its ETag (offset %s)', async offset => {
  const path = await directory(), cache = join(path, 'registry.json');
  await writeFile(cache, JSON.stringify({ registry: published(offset), etag: '"old-package"' }), { mode: 0o600 });
  const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status: 304 }));
  const sync = new RegistrySync({ directory: path, url: 'https://registry.test/v1/registry', fetcher });
  await sync.load();
  expect(sync.current).toEqual(bundledRegistry);
  await sync.sync();
  expect(fetcher.mock.calls[0]![1]?.headers).toEqual({});
  expect(sync.enabled.map(adapter => adapter.id)).toEqual(bundledRegistry.adapters.map(adapter => adapter.id));
});

it('keeps the bundled release when the canonical registry is older', async () => {
  const path = await directory(), notify = vi.fn(), synced = vi.fn();
  const fetcher = vi.fn<typeof fetch>(async () => Response.json(published(-1000), { headers: { ETag: '"stale"' } }));
  const sync = new RegistrySync({ directory: path, fetcher, notify, synced });
  await sync.sync();
  expect(sync.current).toEqual(bundledRegistry);
  expect(synced).toHaveBeenCalledOnce();
  expect(fetcher).toHaveBeenCalledOnce();
  expect(notify).toHaveBeenCalledWith('Registry update unavailable; keeping the last good list');
  await expect(stat(join(path, 'registry.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('picks up a newer canonical publication on the next sync after a stale response', async () => {
  const fresh = { ...bundledRegistry, published: published(1000).published };
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(published(-1000), { headers: { ETag: '"old"' } }))
    .mockResolvedValueOnce(Response.json(fresh, { headers: { ETag: '"fresh"' } }));
  const sync = new RegistrySync({ directory: await directory(), fetcher });
  await sync.sync();
  expect(sync.current).toEqual(bundledRegistry);
  await sync.sync();
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(sync.current).toEqual(publishedRegistry(fresh));
});

it('upgrades the previous default URL cache at the same publication time', async () => {
  const path = await directory();
  const previous = JSON.parse(await readFile(new URL('../../registry/adapters.json', import.meta.url), 'utf8'));
  const published = new Date(Date.parse(bundledRegistry.published) + 1000).toISOString();
  const oldFeed = publishedRegistry({ ...previous, published });
  await writeFile(join(path, 'registry.json'), JSON.stringify({ registry: oldFeed, etag: '"old"', feed: 'canonical' }));
  const latest = { ...bundledRegistry, published };
  const fetcher = vi.fn<typeof fetch>(async () => Response.json(latest));
  const sync = new RegistrySync({ directory: path, fetcher });
  await sync.load();
  await sync.sync();
  expect(fetcher).toHaveBeenCalledWith(REGISTRY_URL, expect.objectContaining({ headers: {} }));
  expect(sync.current).toEqual(publishedRegistry(latest));
});

it('retains the last good newer pool, private cache and ETag after a stale response', async () => {
  const path = await directory(), cache = join(path, 'registry.json'), fresh = published(2000), changed = vi.fn();
  const saved = JSON.stringify({ registry: fresh, etag: '"last-good"', feed: 10 });
  await writeFile(cache, saved, { mode: 0o600 });
  const fetcher = vi.fn<typeof fetch>(async () => Response.json(published(1000), { headers: { ETag: '"older"' } }));
  const sync = new RegistrySync({ directory: path, fetcher, changed });
  await sync.load(); changed.mockClear(); await sync.sync();
  expect(sync.current).toEqual(fresh);
  expect(await readFile(cache, 'utf8')).toBe(saved);
  expect(changed).not.toHaveBeenCalled();
  for (const [, options] of fetcher.mock.calls) expect(options?.headers).toEqual({ 'If-None-Match': '"last-good"' });
});

it('keeps a working v8 cache until v10 publishes without reusing its ETag across URLs', async () => {
  const path = await directory(), cache = join(path, 'registry.json');
  const older = published(2000, ['zro', 'tokenharbor', 'runcrate']);
  const current = publishedV10Registry(older);
  await writeFile(cache, JSON.stringify({ registry: older, etag: '"v8"', feed: 8 }), { mode: 0o600 });
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 304 }))
    .mockResolvedValueOnce(Response.json(current, { headers: { ETag: '"v10"' } }));
  const sync = new RegistrySync({ directory: path, fetcher });
  await sync.load();
  await sync.sync();
  expect(sync.current).toEqual(older);
  expect(fetcher.mock.calls[0]).toEqual([REGISTRY_URL, expect.objectContaining({ headers: {} })]);
  expect(fetcher.mock.calls[1]).toEqual(['https://grunt.run/v9/registry.json', expect.objectContaining({ headers: {} })]);
  expect(fetcher.mock.calls[2]).toEqual(['https://grunt.run/v8/registry.json', expect.objectContaining({ headers: { 'If-None-Match': '"v8"' } })]);
  await sync.sync();
  expect(sync.current).toEqual(current);
  expect(fetcher.mock.calls[3]).toEqual([REGISTRY_URL, expect.objectContaining({ headers: {} })]);
  expect(JSON.parse(await readFile(cache, 'utf8'))).toMatchObject({ etag: '"v10"', feed: 10 });
});

it('refuses changed data at an existing publication timestamp without adopting its ETag', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(published(0), { headers: { ETag: '"conflict"' } }))
    .mockResolvedValueOnce(new Response(null, { status: 304 }));
  const sync = new RegistrySync({ directory: await directory(), url: 'https://registry.test/v1/registry', fetcher });
  await sync.sync(); await sync.sync();
  expect(sync.current).toEqual(bundledRegistry);
  expect(fetcher.mock.calls[1]![1]?.headers).toEqual({});
});

it('accepts identical same-time publications regardless of object-key order or ISO formatting', async () => {
  const { version, published, ...remaining } = structuredClone(bundledRegistry);
  const equivalent = {
    ...remaining,
    published: new Date(Date.parse(published)).toISOString().replace(/Z$/, '0Z'),
    version
  };
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(equivalent, { headers: { ETag: '"same-data"' } }))
    .mockResolvedValueOnce(new Response(null, { status: 304 }));
  const sync = new RegistrySync({ directory: await directory(), url: 'https://registry.test/v1/registry', fetcher });
  await sync.sync(); await sync.sync();
  expect(sync.current).toEqual(equivalent);
  expect(fetcher.mock.calls[1]![1]?.headers).toEqual({ 'If-None-Match': '"same-data"' });
});

it('accepts a later revocation and persists it through an offline restart', async () => {
  const path = await directory(), fresh = published(1000), changed = vi.fn(), synced = vi.fn();
  const sync = new RegistrySync({ directory: path, changed, synced,
    fetcher: async () => Response.json(fresh, { headers: { ETag: '"revoked"' } }) });
  await sync.sync();
  expect(sync.enabled.map(adapter => adapter.id)).toEqual(['kilo']);
  expect(changed).toHaveBeenCalledWith(fresh);
  expect(synced).toHaveBeenCalledTimes(1);
  expect((await stat(join(path, 'registry.json'))).mode & 0o777).toBe(0o600);
  const fetcher = vi.fn<typeof fetch>(async () => { throw new Error('offline'); });
  const restarted = new RegistrySync({ directory: path, fetcher });
  await restarted.load(); await restarted.sync();
  expect(restarted.current).toEqual(fresh);
  expect(fetcher.mock.calls[0]![1]?.headers).toEqual({ 'If-None-Match': '"revoked"' });
});

it('syncs the canonical registry with ETags', async () => {
  expect(REGISTRY_URL).toBe('https://grunt.run/v10/registry.json');
  const path = await directory(), fresh = published(1000);
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(fresh, { headers: { ETag: '"github-raw"' } }))
    .mockResolvedValueOnce(new Response(null, { status: 304 }));
  const sync = new RegistrySync({ directory: path, fetcher });
  await sync.sync(); await sync.sync();
  expect(sync.current).toEqual(fresh);
  expect(fetcher.mock.calls[0]).toEqual([REGISTRY_URL, expect.objectContaining({ redirect: 'error' })]);
  expect(fetcher.mock.calls[1]).toEqual([REGISTRY_URL, expect.objectContaining({ headers: { 'If-None-Match': '"github-raw"' }, redirect: 'error' })]);
});

it('upgrades the previous pool cache to the admission feed without sending its ETag to the new endpoint', async () => {
  const path = await directory(), raw = published(1000);
  const models = ['example/promoted:free'];
  raw.modelFamilies = [...raw.modelFamilies!, { family: 'Test', aliases: models }];
  const withPool = structuredClone(raw);
  delete withPool.adapters[0]!.model;
  withPool.adapters[0]!.models = models;
  const extended = publishedV6Registry(withPool);
  await writeFile(join(path, 'registry.json'), JSON.stringify({ registry: raw, feed: 5, etag: '"raw"' }), { mode: 0o600 });
  const fetcher = vi.fn<typeof fetch>(async () => Response.json(extended, { headers: { ETag: '"v6"' } }));
  const sync = new RegistrySync({ directory: path, fetcher });
  await sync.load();
  expect(sync.current).toEqual(raw);
  await sync.sync();
  expect(fetcher.mock.calls[0]).toEqual([REGISTRY_URL, expect.objectContaining({ headers: {} })]);
  expect(sync.current).toEqual(extended);
  expect(sync.enabled.find(adapter => adapter.id === 'kilo')?.models).toEqual(models);
  expect(JSON.parse(await readFile(join(path, 'registry.json'), 'utf8'))).toMatchObject({ feed: 10, etag: '"v6"' });
});

it('applies successive Kilo promotions when the input timestamp is unchanged', async () => {
  const v5 = published(2000);
  v5.modelFamilies = [...v5.modelFamilies!, { family: 'Test', aliases: ['example/first:free', 'example/second:free'] }];
  const kilo = v5.adapters[0]!;
  delete kilo.model;
  kilo.models = ['example/first:free'];
  const first = publishedV6Registry(v5);
  kilo.models = ['example/second:free'];
  const second = publishedV6Registry(v5, first);
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(first))
    .mockResolvedValueOnce(Response.json(second));
  const sync = new RegistrySync({ directory: await directory(), fetcher });
  await sync.sync();
  expect(sync.enabled.find(adapter => adapter.id === 'kilo')?.models).toEqual(['example/first:free']);
  await sync.sync();
  expect(sync.enabled.find(adapter => adapter.id === 'kilo')?.models).toEqual(['example/second:free']);
  expect(Date.parse(second.published)).toBeGreaterThan(Date.parse(first.published));
});

it.each([publishedV1Registry, publishedV2Registry, publishedV3Registry, publishedV4Registry])(
  'ignores legacy caches without admission data and persists the current feed', async project => {
    const canonical = published(1000);
    const legacy = project(canonical);
    expect(legacy.modelFamilies).toBeUndefined();
    const path = await directory();
    await writeFile(join(path, 'registry.json'), JSON.stringify({ registry: legacy, etag: '"legacy"' }));
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(canonical, { headers: { ETag: '"current"' } }));
    const sync = new RegistrySync({ directory: path, fetcher });
    await sync.load();
    expect(sync.current).toEqual(bundledRegistry);
    await sync.sync();
    expect(fetcher.mock.calls[0]![1]?.headers).toEqual({});
    expect(sync.current).toEqual(canonical);
    expect(JSON.parse(await readFile(join(path, 'registry.json'), 'utf8'))).toMatchObject({ feed: 10, etag: '"current"' });
  }
);
