import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bundledRegistry, publishedRegistry, publishedV1Registry, publishedV2Registry, publishedV3Registry, publishedV4Registry, publishedV6Registry } from '../registry.js';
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
    adapters: bundledRegistry.adapters.filter(adapter => ids.includes(adapter.id)) };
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
  expect(oldFeed.adapters.find(a => a.id === 'copilot')?.declarativeApp).not.toHaveProperty('mcpToolProxy');
  await writeFile(join(path, 'registry.json'), JSON.stringify({ registry: oldFeed, etag: '"old"', feed: 'canonical' }));
  const latest = { ...bundledRegistry, published };
  const fetcher = vi.fn<typeof fetch>(async () => Response.json(latest));
  const sync = new RegistrySync({ directory: path, fetcher });
  await sync.load();
  await sync.sync();
  expect(fetcher).toHaveBeenCalledWith(REGISTRY_URL, expect.objectContaining({ headers: {} }));
  expect(sync.current.adapters.find(a => a.id === 'copilot')?.declarativeApp?.mcpToolProxy).toBe('copilot-http');
});

it('retains the last good newer pool, private cache and ETag after a stale response', async () => {
  const path = await directory(), cache = join(path, 'registry.json'), fresh = published(2000), changed = vi.fn();
  const saved = JSON.stringify({ registry: fresh, etag: '"last-good"', feed: 6 });
  await writeFile(cache, saved, { mode: 0o600 });
  const fetcher = vi.fn<typeof fetch>(async () => Response.json(published(1000), { headers: { ETag: '"older"' } }));
  const sync = new RegistrySync({ directory: path, fetcher, changed });
  await sync.load(); changed.mockClear(); await sync.sync();
  expect(sync.current).toEqual(fresh);
  expect(await readFile(cache, 'utf8')).toBe(saved);
  expect(changed).not.toHaveBeenCalled();
  for (const [, options] of fetcher.mock.calls) expect(options?.headers).toEqual({ 'If-None-Match': '"last-good"' });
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
  expect(REGISTRY_URL).toBe('https://grunt.run/v6/registry.json');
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

it('upgrades the v5 cache to v6 without sending its ETag to the new endpoint', async () => {
  const path = await directory(), raw = published(1000);
  const models = ['example/promoted:free'];
  const extended = publishedV6Registry(raw, { published: raw.published, models });
  await writeFile(join(path, 'registry.json'), JSON.stringify({ registry: raw, feed: 5, etag: '"raw"' }), { mode: 0o600 });
  const fetcher = vi.fn<typeof fetch>(async () => Response.json(extended, { headers: { ETag: '"v6"' } }));
  const sync = new RegistrySync({ directory: path, fetcher });
  await sync.load();
  expect(sync.current).toEqual(raw);
  await sync.sync();
  expect(fetcher.mock.calls[0]).toEqual([REGISTRY_URL, expect.objectContaining({ headers: {} })]);
  expect(sync.current).toEqual(extended);
  expect(sync.enabled.find(adapter => adapter.id === 'kilo')?.models).toEqual(models);
  expect(JSON.parse(await readFile(join(path, 'registry.json'), 'utf8'))).toMatchObject({ feed: 6, etag: '"v6"' });
});

it('applies successive Kilo promotions even when v5 is newer than both overlays', async () => {
  const v5 = published(2000);
  const first = publishedV6Registry(v5, { published: published(0).published, models: ['example/first:free'] });
  const second = publishedV6Registry(v5, { published: published(1000).published, models: ['example/second:free'] }, first);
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

it('upgrades a pre-v2 cached v1 feed cleanly to the canonical registry containing Omi and Copilot at both same and newer timestamps', async () => {
  // 1. Legacy v1 feed at the bundled timestamp omits declarative:app (omi/copilot) so <= 0.10.23 accepts it cleanly.
  const sameTimeV1 = publishedV1Registry(bundledRegistry);
  expect(sameTimeV1.adapters.some(adapter => adapter.id === 'omi')).toBe(false);
  const sameTimeDir = await directory();
  await writeFile(join(sameTimeDir, 'registry.json'), JSON.stringify({ registry: sameTimeV1, etag: '"v1-same"' }), { mode: 0o600 });
  const sameTimeSync = new RegistrySync({
    directory: sameTimeDir,
    fetcher: async () => Response.json(publishedRegistry(bundledRegistry), { headers: { ETag: '"canonical-same"' } })
  });
  await sameTimeSync.load();
  expect(sameTimeSync.enabled.some(adapter => adapter.id === 'omi')).toBe(false);
  await sameTimeSync.sync();
  expect(sameTimeSync.enabled.some(adapter => adapter.id === 'omi')).toBe(true);
  expect(JSON.parse(await readFile(join(sameTimeDir, 'registry.json'), 'utf8'))).toMatchObject({ etag: '"canonical-same"', feed: 6 });

  // 2. A newer publication cached by <= 0.10.23 from /registry.json upgrades at the same timestamp.
  const canonical = {
    ...structuredClone(publishedRegistry(bundledRegistry)),
    published: new Date(Date.parse(bundledRegistry.published) + 60_000).toISOString()
  };
  const futureV1 = publishedV1Registry(canonical);
  expect(futureV1.adapters.some(adapter => adapter.id === 'omi')).toBe(false);
  expect(canonical.adapters.some(adapter => adapter.id === 'omi')).toBe(true);

  const upgradeDir = await directory();
  await writeFile(join(upgradeDir, 'registry.json'), JSON.stringify({ registry: futureV1, etag: '"v1-future"' }), { mode: 0o600 });
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(canonical, { headers: { ETag: '"canonical-future"' } }))
    .mockResolvedValueOnce(Response.json(futureV1, { headers: { ETag: '"v1-conflict"' } }));
  const upgraded = new RegistrySync({ directory: upgradeDir, fetcher });
  await upgraded.load();
  expect(upgraded.enabled.some(adapter => adapter.id === 'omi')).toBe(false);

  await upgraded.sync();
  expect(fetcher.mock.calls[0]![0]).toBe(REGISTRY_URL);
  expect(upgraded.enabled.some(adapter => adapter.id === 'omi')).toBe(true);
  expect(JSON.parse(await readFile(join(upgradeDir, 'registry.json'), 'utf8'))).toMatchObject({ etag: '"canonical-future"', feed: 6 });

  // After upgrading to the canonical registry, a conflicting same-timestamp payload (like v1) is rejected again.
  await upgraded.sync();
  expect(upgraded.enabled.some(adapter => adapter.id === 'omi')).toBe(true);
});

it('upgrades 0.10.24-0.10.25 v2 and 0.10.26–0.10.27 v3 and 0.10.28 v4 caches at the same timestamp to the canonical registry', async () => {
  const canonical = {
    ...structuredClone(publishedRegistry(bundledRegistry)),
    published: new Date(Date.parse(bundledRegistry.published) + 60_000).toISOString()
  };
  const futureV2 = publishedV2Registry(canonical);
  const futureV3 = publishedV3Registry(canonical);
  const futureV4 = publishedV4Registry(canonical);
  const imageIds = (registry: typeof canonical) => registry.adapters.filter(adapter => adapter.modalities.includes('image')).map(adapter => adapter.id);
  expect(imageIds(futureV2)).toEqual(['kilo']);
  expect(imageIds(futureV3)).toEqual(expect.arrayContaining(['kilo', 'tokenharbor', 'runcrate']));
  expect(futureV2.adapters.some(adapter => adapter.id === 'copilot')).toBe(false);
  expect(futureV3.adapters.some(adapter => adapter.id === 'copilot')).toBe(false);
  expect(canonical.adapters.some(adapter => adapter.id === 'copilot')).toBe(true);

  expect(futureV4.adapters.some(adapter => adapter.id === 'gemini')).toBe(false);
  expect(imageIds(futureV4)).not.toContain('gemini');
  expect(imageIds(canonical)).toEqual(expect.arrayContaining(['gemini', 'tokenharbor', 'runcrate']));

  for (const [legacy, feedNum] of [[futureV2, 2], [futureV3, 3], [futureV4, 4]] as const) {
    const dir = await directory();
    await writeFile(join(dir, 'registry.json'), JSON.stringify({ registry: legacy, etag: `"v${feedNum}-future"`, feed: feedNum }), { mode: 0o600 });
    const tampered = structuredClone(canonical);
    tampered.adapters.find(adapter => adapter.id === 'zro')!.hints = 'Tampered hint at same timestamp.';
    let served: [typeof canonical, string] = [tampered, '"tampered"'];
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(served[0], { headers: { ETag: served[1] } }));
    const sync = new RegistrySync({ directory: dir, fetcher });
    await sync.load();
    expect(sync.current).toEqual(legacy);
    await sync.sync();
    expect(fetcher.mock.calls[0]![0]).toBe(REGISTRY_URL);
    expect(sync.current).toEqual(legacy);
    served = [canonical, '"canonical-future"'];
    await sync.sync();
    expect(sync.current).toEqual(canonical);
    expect(JSON.parse(await readFile(join(dir, 'registry.json'), 'utf8'))).toMatchObject({ etag: '"canonical-future"', feed: 6 });
    served = [legacy, `"v${feedNum}-conflict"`];
    await sync.sync();
    expect(sync.current).toEqual(canonical);
  }
});

it('rejects same-timestamp content changes on custom GRUNT_REGISTRY_URL and tampered default feed migrations', async () => {
  const futureV2 = {
    ...structuredClone(publishedRegistry(bundledRegistry)),
    published: new Date(Date.parse(bundledRegistry.published) + 60_000).toISOString()
  };
  const futureV1 = publishedV1Registry(futureV2);

  // 1. Custom GRUNT_REGISTRY_URL never allows same-timestamp replacement even from a pre-v2 cache.
  const customDir = await directory();
  await writeFile(join(customDir, 'registry.json'), JSON.stringify({ registry: futureV1, etag: '"custom-v1"' }), { mode: 0o600 });
  const customFetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(futureV2, { headers: { ETag: '"custom-v2"' } }))
    .mockResolvedValueOnce(new Response(null, { status: 304 }));
  const custom = new RegistrySync({ directory: customDir, url: 'https://custom.example/registry.json', fetcher: customFetcher });
  await custom.load();
  await custom.sync();
  expect(custom.current).toEqual(futureV1);
  expect(custom.enabled.some(adapter => adapter.id === 'omi')).toBe(false);
  await custom.sync();
  expect(customFetcher.mock.calls[1]![1]?.headers).toEqual({ 'If-None-Match': '"custom-v1"' });

  // 2. Default feed migration still rejects same-timestamp changes to non-declarative:app entries.
  const tampered = structuredClone(futureV2);
  tampered.adapters.find(adapter => adapter.id === 'zro')!.hints = 'Tampered hint at same timestamp.';
  const defaultDir = await directory();
  await writeFile(join(defaultDir, 'registry.json'), JSON.stringify({ registry: futureV1, etag: '"v1-future"' }), { mode: 0o600 });
  const defaultSync = new RegistrySync({
    directory: defaultDir,
    fetcher: async () => Response.json(tampered, { headers: { ETag: '"tampered"' } })
  });
  await defaultSync.load();
  await defaultSync.sync();
  expect(defaultSync.current).toEqual(futureV1);
  expect(defaultSync.enabled.some(adapter => adapter.id === 'omi')).toBe(false);
});
