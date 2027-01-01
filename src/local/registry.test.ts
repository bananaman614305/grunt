import { rawKiloRegistry } from './fixtures/kilo-registry.js';
import { afterEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { chmod, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { bundledRegistry, bundledRuntimeRegistry, publishedRegistry, resolveRegistryMigrations, scoutRetired } from '../registry.js';
import { publishedCatalogRegistry, publishedV5Registry } from '../registry-publish.js';
import { DeclarativeApp } from './declarative-app.js';
import { FREEBUFF_CLIENT_VERSION } from './freebuff-client.js';
import type { Registry } from '../registry.js';
import { REGISTRY_URL, RegistrySync, previousCanonicalRegistry, readEffectiveRegistry } from './registry.js';

vi.mock('node:fs', async original => ({ ...await original<typeof fs>() }));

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
  const registry = ids.includes('kilo') ? rawKiloRegistry : bundledRegistry;
  return { ...structuredClone(registry), published: new Date(Date.parse(registry.published) + delta).toISOString(),
    adapters: structuredClone(registry.adapters.filter(adapter => ids.includes(adapter.id))) };
}

it.each([-1000, 0])('an npm upgrade ignores an older or conflicting saved pool without sending its ETag (offset %s)', async offset => {
  const path = await directory(), cache = join(path, 'registry.json');
  await writeFile(cache, JSON.stringify({ registry: published(offset), etag: '"old-package"' }), { mode: 0o600 });
  const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status: 304 }));
  const sync = new RegistrySync({ directory: path, url: 'https://registry.test/v1/registry', fetcher });
  await sync.load();
  expect(sync.current).toEqual(bundledRuntimeRegistry);
  await sync.sync();
  expect(fetcher.mock.calls[0]![1]?.headers).toEqual({});
  expect(sync.enabled.map(adapter => adapter.id)).toEqual(bundledRegistry.adapters.map(adapter => adapter.id));
});

it('keeps the bundled release when the canonical registry is older', async () => {
  const path = await directory(), notify = vi.fn(), synced = vi.fn();
  const fetcher = vi.fn<typeof fetch>(async () => Response.json(published(-1000), { headers: { ETag: '"stale"' } }));
  const sync = new RegistrySync({ directory: path, fetcher, notify, synced });
  await sync.sync();
  expect(sync.current).toEqual(bundledRuntimeRegistry);
  expect(synced).toHaveBeenCalledOnce();
  expect(fetcher).toHaveBeenCalledOnce();
  expect(notify).toHaveBeenCalledWith('Registry update unavailable; keeping the last good list');
  await expect(stat(join(path, 'registry.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('accepts the published v9 legacy feed using bundled trusted route definitions', async () => {
  const path = await directory(), notify = vi.fn();
  const fixture = JSON.parse(await readFile(new URL('./fixtures/registry-v9-published.json', import.meta.url), 'utf8')) as Record<string, unknown>;
  const payload = { ...fixture, published: new Date(Date.parse(bundledRegistry.published) + 1000).toISOString() };
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json(payload, { headers: { ETag: '"v9-fixture"' } }));
  const sync = new RegistrySync({ directory: path, fetcher, notify });
  await sync.sync();
  expect(fetcher).toHaveBeenCalledTimes(3);
  const expiredCount = (fixture.adapters as { status?: 'active' | 'inactive' | 'expiring'; expires?: string }[])
    .filter(adapter => scoutRetired(adapter)).length;
  const expectedPublished = new Date(Date.parse(payload.published) + expiredCount).toISOString();
  expect(sync.current.published).toBe(expectedPublished);
  expect(sync.current.retired).toContain('openference');
  expect(sync.current.adapters.find(adapter => adapter.id === 'openference')).toBeUndefined();
  for (const id of ['zro', 'runcrate']) {
    const trusted = bundledRuntimeRegistry.adapters.find(adapter => adapter.id === id)!;
    expect(sync.current.adapters.find(adapter => adapter.id === id)).toMatchObject({
      install: trusted.install, ...(trusted.model === undefined ? {} : { model: trusted.model }), signup: trusted.signup,
      ...(trusted.declarative ? { declarative: trusted.declarative } : {})
    });
  }
  expect(notify).not.toHaveBeenCalled();
  expect(JSON.parse(await readFile(join(path, 'registry.json'), 'utf8')).registry.published).toBe(expectedPublished);
});

it('picks up a newer canonical publication on the next sync after a stale response', async () => {
  const fresh = { ...bundledRegistry, published: published(1000).published };
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(published(-1000), { headers: { ETag: '"old"' } }))
    .mockResolvedValueOnce(Response.json(fresh, { headers: { ETag: '"fresh"' } }));
  const sync = new RegistrySync({ directory: await directory(), fetcher });
  await sync.sync();
  expect(sync.current).toEqual(bundledRuntimeRegistry);
  await sync.sync();
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(sync.current).toEqual(resolveRegistryMigrations(publishedRegistry(fresh)));
});

it('upgrades the previous default URL cache at the same publication time', async () => {
  const path = await directory();
  const latest = publishedCatalogRegistry(published(1000, ['opencode', 'runcrate']));
  const oldFeed = previousCanonicalRegistry(latest);
  const cache = join(path, 'registry.json');
  await writeFile(cache, JSON.stringify({ registry: oldFeed, etag: '"old"', feed: 'canonical' }), { mode: 0o600 });
  const fetcher = vi.fn<typeof fetch>(async () => Response.json(latest));
  const sync = new RegistrySync({ directory: path, fetcher });
  await sync.load();
  expect(sync.current.published).toBe(latest.published);
  expect(sync.current.adapters.find(adapter => adapter.id === 'runcrate')?.install).toBe('declarative:openai');
  await sync.sync();
  expect(fetcher).toHaveBeenCalledWith(REGISTRY_URL, expect.objectContaining({ headers: {} }));
  expect(JSON.parse(await readFile(cache, 'utf8'))).toEqual({ registry: latest, feed: 11, appPinsConfirmed: true });
  expect(sync.current).toEqual(resolveRegistryMigrations(latest));
});

it('retains the last good newer pool, private cache and ETag after a stale response and fires changed on load only when current changes', async () => {
  const path = await directory(), cache = join(path, 'registry.json'), fresh = published(2000), newer = published(3000), changed = vi.fn();
  const saved = JSON.stringify({ registry: fresh, etag: '"last-good"', feed: 11 });
  await writeFile(cache, saved, { mode: 0o600 });
  const fetcher = vi.fn<typeof fetch>(async () => Response.json(published(1000), { headers: { ETag: '"older"' } }));
  const sync = new RegistrySync({ directory: path, fetcher, changed });
  await sync.load();
  expect(changed).not.toHaveBeenCalled();
  await sync.sync();
  expect(sync.current).toEqual(fresh);
  expect(await readFile(cache, 'utf8')).toBe(saved);
  expect(changed).not.toHaveBeenCalled();
  for (const [, options] of fetcher.mock.calls) expect(options?.headers).toEqual({ 'If-None-Match': '"last-good"' });
  await writeFile(cache, JSON.stringify({ registry: newer, etag: '"newer"', feed: 10 }), { mode: 0o600 });
  sync.load();
  expect(changed).toHaveBeenCalledExactlyOnceWith(newer);
});

it.each([
  ...(process.platform === 'win32' ? [] : ['file mode', 'directory mode']),
  'symlink', 'symlink without O_NOFOLLOW', 'replaced file', 'oversize'
])(
  'ignores an unsafe cache on offline restart (%s)', async reason => {
    const path = await directory(), cache = join(path, 'registry.json');
    const saved = JSON.stringify({ registry: published(1000), feed: 10, etag: '"unsafe"' });
    const linked = reason.startsWith('symlink');
    await writeFile(linked ? join(path, 'target') : cache,
      reason === 'oversize' ? saved.padEnd(1024 * 1024 + 1) : saved, { mode: 0o600 });
    if (reason === 'file mode') await chmod(cache, 0o644);
    if (reason === 'directory mode') await chmod(path, 0o755);
    if (linked) await symlink('target', cache);
    if (reason === 'symlink without O_NOFOLLOW' || reason === 'replaced file') {
      const open = fs.openSync;
      const previous = join(path, 'previous');
      if (reason === 'replaced file') await writeFile(previous, saved, { mode: 0o600 });
      vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
        if (file !== cache || typeof flags !== 'number') return open(file, flags, mode);
        // Simulate a descriptor for the file that occupied the path before replacement.
        if (reason === 'replaced file') return open(previous, flags, mode);
        return open(file, flags & ~fs.constants.O_NOFOLLOW, mode);
      });
    }
    const fetcher = vi.fn<typeof fetch>(async () => { throw new Error('offline'); });
    const sync = new RegistrySync({ directory: path, fetcher });
    try {
      await sync.start();
      expect(sync.current).toBe(bundledRuntimeRegistry);
      expect(readEffectiveRegistry(path)).toBe(bundledRuntimeRegistry);
      expect(fetcher.mock.calls[0]![1]?.headers).toEqual({});
    } finally { await sync.close(); }
  }
);

it('keeps a working v9 cache until v11 publishes without reusing its ETag across URLs', async () => {
  const path = await directory(), cache = join(path, 'registry.json');
  const older = published(2000, ['zro', 'tokenharbor', 'runcrate']);
  const current = publishedCatalogRegistry(older);
  await writeFile(cache, JSON.stringify({ registry: older, etag: '"v9"', feed: 9 }), { mode: 0o600 });
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 304 }))
    .mockResolvedValueOnce(Response.json(current, { headers: { ETag: '"v9"' } }));
  const sync = new RegistrySync({ directory: path, fetcher });
  const initial = sync.current;
  await sync.start();
  expect(sync.current).toBe(initial);
  expect(sync.current).toEqual(resolveRegistryMigrations(older));
  expect(fetcher.mock.calls[0]).toEqual([REGISTRY_URL, expect.objectContaining({ headers: {} })]);
  expect(fetcher.mock.calls[1]).toEqual(['https://grunt.run/v10/registry.json', expect.objectContaining({ headers: {} })]);
  expect(fetcher.mock.calls[2]).toEqual(['https://grunt.run/v9/registry.json', expect.objectContaining({ headers: { 'If-None-Match': '"v9"' } })]);
  await sync.sync();
  await sync.close();
  expect(sync.current).toEqual(resolveRegistryMigrations(current));
  expect(fetcher.mock.calls[3]).toEqual([REGISTRY_URL, expect.objectContaining({ headers: {} })]);
  expect(JSON.parse(await readFile(cache, 'utf8'))).toMatchObject({ etag: '"v9"', feed: 11 });
});

it('refuses changed data at an existing publication timestamp without adopting its ETag', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(published(0), { headers: { ETag: '"conflict"' } }))
    .mockResolvedValueOnce(new Response(null, { status: 304 }));
  const sync = new RegistrySync({ directory: await directory(), url: 'https://registry.test/v1/registry', fetcher });
  await sync.sync(); await sync.sync();
  expect(sync.current).toEqual(bundledRuntimeRegistry);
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
  expect(sync.current).toEqual(resolveRegistryMigrations(equivalent));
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
  expect(REGISTRY_URL).toBe('https://grunt.run/v11/registry.json');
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
  raw.modelScores = [...raw.modelScores!, { family: 'Test', score: 100, aliases: models, context: { tokens: 1048576, url: 'https://openrouter.ai/api/v1/models', checkedAt: '2026-12-04' } }];
  const withPool = structuredClone(raw);
  delete withPool.adapters[0]!.model;
  withPool.adapters[0]!.models = models;
  const extended = publishedCatalogRegistry(withPool);
  await writeFile(join(path, 'registry.json'), JSON.stringify({ registry: raw, feed: 5, etag: '"raw"' }), { mode: 0o600 });
  const fetcher = vi.fn<typeof fetch>(async () => Response.json(extended, { headers: { ETag: '"v6"' } }));
  const sync = new RegistrySync({ directory: path, fetcher });
  await sync.load();
  expect(sync.current).toEqual(raw);
  await sync.sync();
  expect(fetcher.mock.calls[0]).toEqual([REGISTRY_URL, expect.objectContaining({ headers: {} })]);
  expect(sync.current).toEqual(extended);
  expect(sync.enabled.find(adapter => adapter.id === 'kilo')?.models).toEqual(models);
  expect(JSON.parse(await readFile(join(path, 'registry.json'), 'utf8'))).toMatchObject({ feed: 11, etag: '"v6"' });
});

it('ignores legacy caches without admission data and persists the current feed', async () => {
  const canonical = published(1000);
  const { modelScores: _scores, ...legacy } = canonical;
  const path = await directory();
  await writeFile(join(path, 'registry.json'), JSON.stringify({ registry: legacy, etag: '"legacy"' }), { mode: 0o600 });
  const fetcher = vi.fn<typeof fetch>(async () => Response.json(canonical, { headers: { ETag: '"current"' } }));
  const sync = new RegistrySync({ directory: path, fetcher });
  await sync.load();
  expect(sync.current).toEqual(bundledRuntimeRegistry);
  await sync.sync();
  expect(fetcher.mock.calls[0]![1]?.headers).toEqual({});
  expect(sync.current).toEqual(canonical);
  expect(JSON.parse(await readFile(join(path, 'registry.json'), 'utf8'))).toMatchObject({ feed: 11, etag: '"current"' });
});

it.each([9, 10, 11])('exposes the same runtime adapters from the bundle, v%s sync and offline cache', async feed => {
  const path = await directory();
  const raw = publishedRegistry({ ...bundledRegistry, published: published(1000).published });
  const wire = feed === 9 ? raw : publishedCatalogRegistry(raw);
  const changed = vi.fn();
  const sync = new RegistrySync({ directory: path, changed, fetcher: async url =>
    (feed !== 11 && url === REGISTRY_URL || feed === 9 && url === 'https://grunt.run/v10/registry.json') ? new Response(null, { status: 404 }) : Response.json(wire) });
  expect(readEffectiveRegistry(path)).toBe(bundledRuntimeRegistry);
  expect(sync.current.adapters.find(entry => entry.id === 'opencode')?.install).toBe('declarative:app');
  await sync.sync();
  expect(sync.current.adapters).toEqual(publishedRegistry(bundledRuntimeRegistry).adapters);
  expect(changed.mock.calls[0]?.[0]).toBe(sync.current);
  expect(JSON.parse(await readFile(join(path, 'registry.json'), 'utf8'))).toEqual({ feed, registry: wire, appPinsConfirmed: true });
  expect(readEffectiveRegistry(path)).toEqual(sync.current);
  const offline = new RegistrySync({ directory: path });
  await offline.load();
  expect(offline.current).toEqual(sync.current);
});

it('enforces shipped signup and expiry on sync and rejects a subsequent change of origin', async () => {
  const path = await directory();
  const older = published(1000, ['runcrate']);
  older.retired = older.retired?.filter(id => id !== 'fikra') ?? [];
  older.adapters.push({
    id: 'fikra', kind: 'model', modalities: ['text'], install: 'builtin:fikra',
    model: 'deepseek-v4-1-flash-economy-free', signup: 'https://untrusted.example/signup', expires: '2099-12-31'
  });
  const modified = publishedCatalogRegistry(published(2000, ['runcrate']));
  modified.adapters[0]!.declarative!.baseUrl = 'https://redirect.example.com';
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(older)).mockResolvedValueOnce(Response.json(modified));
  const sync = new RegistrySync({ directory: path, fetcher });
  await sync.sync();
  const accepted = sync.current;
  expect(accepted.adapters.find(adapter => adapter.id === 'fikra')).toMatchObject({
    signup: 'https://fikraapi.co.ke/account/signup', expires: '2026-11-24'
  });
  await sync.sync();
  expect(sync.current).toBe(accepted);
  expect(readEffectiveRegistry(path)).toEqual(accepted);
});

it('keeps migration resolution at the local registry boundary', async () => {
  const root = new URL('./', import.meta.url);
  for (const file of await readdir(root, { recursive: true })) {
    if (!/\.[cm]?[jt]s$/.test(file) || file.endsWith('.test.ts') || file.startsWith('fixtures' + sep) || file === 'registry.ts') continue;
    expect(await readFile(new URL(file, root), 'utf8'), file).not.toContain('resolveRegistryMigrations');
  }
});

it('upgrades a stale cached 0.2.38 freebuff-cli registry to 0.2.39 with tool turns enabled and adopts the newer v5 overlay', async () => {
  const path = await directory();
  const overlay = JSON.parse(await readFile(new URL('../../registry/v5-apps.json', import.meta.url), 'utf8')) as {
    published: string;
    adapters: { id: string; declarativeApp?: { installer?: { version?: string } } }[];
  };
  const staleOverlay = structuredClone(overlay);
  staleOverlay.published = bundledRegistry.published;
  overlay.published = new Date(Date.parse(staleOverlay.published) + 1000).toISOString();
  const staleFreebuff = staleOverlay.adapters.find(adapter => adapter.id === 'freebuff-cli');
  staleFreebuff!.declarativeApp!.installer!.version = '0.2.38';

  const priorPublished = publishedCatalogRegistry(publishedV5Registry(bundledRegistry, staleOverlay));
  const currentPublished = publishedCatalogRegistry(publishedV5Registry(bundledRegistry, {
    ...overlay, published: new Date(Date.parse(bundledRegistry.published) + 1).toISOString()
  }));
  expect(Date.parse(currentPublished.published)).toBeGreaterThan(Date.parse(priorPublished.published));

  // With the prior cached publication on disk (freebuff-cli at 0.2.38), the upgraded daemon
  // immediately selects 0.2.39 and keeps the freebuff-client tool bridge enabled.
  await writeFile(join(path, 'registry.json'), JSON.stringify({ registry: priorPublished, feed: 10, etag: '"prior"', appPinsConfirmed: true }), { mode: 0o600 });
  const effective = readEffectiveRegistry(path);
  expect(effective.adapters.find(adapter => adapter.id === 'freebuff-cli')?.declarativeApp?.installer).toMatchObject({ version: FREEBUFF_CLIENT_VERSION });

  const fetcher = vi.fn<typeof fetch>(async () => Response.json(currentPublished, { headers: { ETag: '"current"' } }));
  const sync = new RegistrySync({ directory: path, fetcher });
  expect(sync.current.adapters.find(adapter => adapter.id === 'freebuff-cli')?.declarativeApp?.installer).toMatchObject({ version: FREEBUFF_CLIENT_VERSION });
  const app = new DeclarativeApp('freebuff-cli', { directory: path, registry: () => sync.current });
  expect(app.supportsFunctionTools).toBe(true);
  await app.close();

  // Syncing against the updated v5 overlay advances the cache past the prior publication.
  await sync.sync();
  const saved = JSON.parse(await readFile(join(path, 'registry.json'), 'utf8')) as { registry: { published: string; adapters: { id: string; declarativeApp?: { installer?: { version?: string } } }[] }; etag: string };
  expect(saved.etag).toBe('"current"');
  expect(saved.registry.published).toBe(currentPublished.published);
  expect(saved.registry.adapters.find(adapter => adapter.id === 'freebuff-cli')?.declarativeApp?.installer).toMatchObject({ version: FREEBUFF_CLIENT_VERSION });

  // A future feed bumping freebuff-cli to 0.2.40 must not be downgraded to 0.2.39.
  const futureOverlay = structuredClone(overlay);
  futureOverlay.published = new Date(Date.parse(overlay.published) + 1000).toISOString();
  futureOverlay.adapters.find(adapter => adapter.id === 'freebuff-cli')!.declarativeApp!.installer!.version = '0.2.40';
  const futureResolved = resolveRegistryMigrations(publishedCatalogRegistry(publishedV5Registry(bundledRegistry, futureOverlay)));
  expect(futureResolved.adapters.find(adapter => adapter.id === 'freebuff-cli')?.declarativeApp?.installer).toMatchObject({ version: '0.2.40' });
});
