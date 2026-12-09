import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { bundledRegistry, isSupportedAdapter, previousCanonicalRegistry, publishedRegistry, publishedV1Registry, publishedV2Registry, publishedV3Registry, publishedV4Registry, validateRegistry } from '../registry.js';
import type { Registry } from '../registry.js';
import { hasOwnerMode, writePrivateFileAtomic } from './private-file.js';

// The slow router loop (docs/router.md): re-read the registry, then open routes.
export const REGISTRY_INTERVAL = 6 * 60 * 60 * 1000;
// V10 carries trial-only adapters whose wire alias would otherwise inherit a score.
export const REGISTRY_URL = 'https://grunt.run/v10/registry.json';
type RegistryFeed = 8 | 9 | 10;
// Synchronous read of the private cached registry when newer than the bundle,
// so synced adapters are recognized before they ship in a release bundle.
export function readEffectiveRegistry(directory: string): Registry {
  let fd: number | undefined;
  try {
    const parent = lstatSync(directory);
    if (!parent.isDirectory() || parent.isSymbolicLink() || !hasOwnerMode(parent, 0o700)) return bundledRegistry;
    const path = join(directory, 'registry.json');
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || !hasOwnerMode(info, 0o600) || info.size > 1024 * 1024) return bundledRegistry;
    const saved = JSON.parse(readFileSync(fd, 'utf8')) as { registry?: unknown };
    const cached = validateRegistry(saved.registry);
    return cached.modelFamilies && Date.parse(cached.published) > Date.parse(bundledRegistry.published) ? cached : bundledRegistry;
  } catch { return bundledRegistry; }
  finally { if (fd !== undefined) closeSync(fd); }
}
export class RegistrySync {
  current: Registry = structuredClone(bundledRegistry);
  private etag: string | undefined;
  private etagFeed: RegistryFeed = 10;
  // Permit one same-timestamp upgrade from an older published projection.
  private legacyFeed: 1 | 2 | 3 | 4 | 'canonical' | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private pending: Promise<void> | undefined;
  private controller = new AbortController();
  constructor(private options: {
    directory: string;
    url?: string;
    fetcher?: typeof fetch;
    notify?: (text: string) => void;
    changed?: (registry: Registry) => void;
    // Runs after every refresh, changed or not; the daemon opens routes here.
    synced?: () => void;
    // Runs after every refresh: route feedback out, liveliness scores in.
    exchange?: () => Promise<void>;
  }) {}
  get enabled() { return this.current.adapters.filter(adapter => isSupportedAdapter(adapter)); }
  private accepts(registry: Registry, allowFeedMigration = false) {
    const incoming = Date.parse(registry.published), current = Date.parse(this.current.published);
    // Each publication is immutable. A release's bundled list is the initial
    // floor; only a newer publication may add, change or revoke its entries.
    // The sole same-timestamp exception is migrating a default older-feed cache
    // to the current feed whose older-feed projection matches the cache exactly.
    if (incoming > current) return true;
    if (incoming !== current) return false;
    if (isDeepStrictEqual({ ...registry, published: '' }, { ...this.current, published: '' })) return true;
    const project = this.legacyFeed === 1 ? publishedV1Registry
      : this.legacyFeed === 2 ? publishedV2Registry
      : this.legacyFeed === 3 ? publishedV3Registry
      : this.legacyFeed === 4 ? publishedV4Registry
      : this.legacyFeed === 'canonical' ? previousCanonicalRegistry : undefined;
    return allowFeedMigration && !this.options.url && project !== undefined && isDeepStrictEqual(
      { ...project(registry), published: '' }, { ...this.current, published: '' }
    );
  }
  async load() {
    try {
      const saved = JSON.parse(await readFile(join(this.options.directory, 'registry.json'), 'utf8'));
      const registry = validateRegistry(saved.registry);
      if (registry.modelFamilies && this.accepts(registry)) {
        this.current = registry;
        const versionedFeed = saved.feed === 8 || saved.feed === 9 || saved.feed === 10;
        if (this.options.url || versionedFeed || saved.feed === 7 || saved.feed === 6 || saved.feed === 5) this.legacyFeed = undefined;
        else if (saved.feed === 'canonical' || saved.feed === 4 || saved.feed === 3 || saved.feed === 2) this.legacyFeed = saved.feed;
        else this.legacyFeed = 1;
        this.etag = this.legacyFeed === undefined && (this.options.url || versionedFeed) && typeof saved.etag === 'string' ? saved.etag : undefined;
        this.etagFeed = !this.options.url && versionedFeed ? saved.feed : 10;
      }
    } catch { /* A missing or damaged cache uses the packaged registry. */ }
    this.options.changed?.(this.current);
  }
  sync(): Promise<void> {
    this.pending ??= this.refresh().finally(() => { this.pending = undefined; });
    return this.pending;
  }
  private async refresh() {
    try {
      const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(10000)]);
      const request = (url: string, feed: RegistryFeed) => (this.options.fetcher ?? fetch)(url, {
        headers: this.etag && this.etagFeed === feed ? { 'If-None-Match': this.etag } : {}, redirect: 'error', signal
      });
      let feed: RegistryFeed = 10;
      let response = await request(this.options.url ?? REGISTRY_URL, feed);
      for (const previous of [9, 8] as const) {
        if (this.options.url || response.status !== 404) break;
        await response.body?.cancel();
        feed = previous;
        response = await request(`https://grunt.run/v${feed}/registry.json`, feed);
      }
      if (response.status === 200) {
        const source = validateRegistry(await response.json());
        if (!source.modelFamilies) throw new Error('Missing global model allowlist');
        const registry = this.options.url ? source : publishedRegistry(source);
        if (!this.accepts(registry, true)) throw new Error('Registry unavailable');
        const etag = response.headers.get('ETag') ?? undefined;
        await writePrivateFileAtomic(join(this.options.directory, 'registry.json'), JSON.stringify({ registry, etag, feed: this.options.url ? 'canonical' : feed }));
        this.current = registry; this.etag = etag; this.etagFeed = feed; this.legacyFeed = undefined;
        this.options.changed?.(registry);
      } else if (response.status !== 304) {
        await response.body?.cancel();
        throw new Error('Registry unavailable');
      }
    } catch { this.options.notify?.('Registry update unavailable; keeping the last good list'); }
    // Advisory and never awaited: route opening does not wait on the registry API.
    if (!this.controller.signal.aborted) void this.options.exchange?.().catch(() => {});
    if (!this.controller.signal.aborted) this.options.synced?.();
  }
  async start() {
    await this.load();
    if (this.controller.signal.aborted) return;
    // Refresh the directory every interval, aligned to UTC midnight. The daemon
    // paces provider access checks independently through its daily maintenance queue.
    const schedule = () => {
      if (this.controller.signal.aborted) return;
      const now = Date.now();
      const midnight = Math.floor(now / REGISTRY_INTERVAL) * REGISTRY_INTERVAL + REGISTRY_INTERVAL;
      this.timer = setTimeout(() => {
        void this.sync().catch(() => this.options.notify?.('Background setup incomplete; run usegrunt setup to resume')).finally(schedule);
      }, midnight - now);
      this.timer.unref();
    };
    schedule();
    await this.sync();
  }
  async close() { if (this.timer) clearTimeout(this.timer); this.controller.abort(); await this.pending; }
}
