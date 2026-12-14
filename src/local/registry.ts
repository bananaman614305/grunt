import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  bundledRegistry, bundledRuntimeRegistry, findBundledOpenAiRoute, installers,
  isDeclarativeAdapter, isSupportedAdapter, publishedRegistry, resolveRegistryMigrations, validateRegistry
} from '../registry.js';
import type { Registry } from '../registry.js';
import { readPrivateJsonSync, writePrivateFileAtomic } from './private-file.js';
import { readBoundedJson } from './http-transport.js';

// The slow router loop (docs/router.md): re-read the registry, then open routes.
export const REGISTRY_INTERVAL = 6 * 60 * 60 * 1000;
// V11 supports guarded catalog aliases and inference headers; older feeds remain readable.
export const REGISTRY_URL = 'https://grunt.run/v11/registry.json';
const V10_REGISTRY_URL = 'https://grunt.run/v10/registry.json';
const PREVIOUS_REGISTRY_URL = 'https://grunt.run/v9/registry.json';

export function previousCanonicalRegistry(registry: Registry): Registry {
  return { ...registry, adapters: registry.adapters.map(adapter => {
    if (isDeclarativeAdapter(adapter) && findBundledOpenAiRoute(adapter.id)) {
      const { declarative: _declarative, ...legacy } = adapter;
      return { ...legacy, install: installers[adapter.id]! };
    }
    if (adapter.id === 'kilo' && adapter.models) {
      const { models: _models, ...legacy } = adapter;
      return legacy;
    }
    if (!adapter.declarativeApp?.mcpToolProxy) return adapter;
    const { mcpToolProxy: _proxy, ...declarativeApp } = adapter.declarativeApp;
    return { ...adapter, declarativeApp };
  }) };
}

// v9 published legacy OpenAI route declarations and model pins that predate
// the current trusted route definitions. Keep feed-owned status/expiry and
// scoring data, but take executable route details from the bundled registry.
function projectPreviousFeed(value: unknown): unknown {
  if (!value || typeof value !== 'object' || !Array.isArray((value as { adapters?: unknown }).adapters)) return value;
  const source = value as { adapters: unknown[] };
  const adapters = source.adapters.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const legacy = item as Record<string, unknown>;
    const trusted = bundledRegistry.adapters.find(adapter => adapter.id === legacy.id);
    if (!trusted || legacy.install !== 'declarative:openai' || !findBundledOpenAiRoute(trusted.id)) return item;
    return { ...trusted, ...Object.fromEntries(['tier', 'weight', 'status', 'expires', 'score', 'toolQualified']
      .filter(key => Object.hasOwn(legacy, key)).map(key => [key, legacy[key]])) };
  });
  return { ...value, adapters };
}
function readRegistryCache(directory: string) {
  try {
    const saved = readPrivateJsonSync(join(directory, 'registry.json'), {
      maxBytes: 1024 * 1024,
      requirePrivateParent: true
    }) as { registry?: unknown; feed?: unknown; etag?: unknown; appPinsConfirmed?: unknown } | undefined;
    if (!saved) return undefined;
    const registry = validateRegistry(saved.registry);
    return registry.modelScores ? { registry, feed: saved.feed, etag: saved.etag, appPinsConfirmed: saved.appPinsConfirmed === true } : undefined;
  } catch { return undefined; }
}

export function readEffectiveRegistry(directory: string): Registry {
  const cached = readRegistryCache(directory)?.registry;
  return cached && Date.parse(cached.published) > Date.parse(bundledRegistry.published)
    ? resolveRegistryMigrations(cached) : bundledRuntimeRegistry;
}

export class RegistrySync {
  // Compare publications before migrations change installer and access fields.
  private feed = bundledRegistry;
  current = bundledRuntimeRegistry;
  private etag: string | undefined;
  private etagFeed: 9 | 10 | 11 = 11;
  private upgradeCanonical = false;
  private recoverAppPins = false;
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
  }) { this.loadCache(); }
  get enabled() { return this.current.adapters.filter(adapter => isSupportedAdapter(adapter)); }
  private accepts(registry: Registry, allowFeedMigration = false) {
    const incoming = Date.parse(registry.published), current = Date.parse(this.feed.published);
    if (incoming > current) return true;
    if (incoming !== current) return false;
    const matches = (candidate: Registry) => isDeepStrictEqual({ ...candidate, published: '' }, { ...this.feed, published: '' });
    if (matches(registry)) return true;
    if (!allowFeedMigration) return false;
    if (this.upgradeCanonical && matches(previousCanonicalRegistry(registry))) return true;
    if (!this.recoverAppPins) return false;

    // Older validators filled missing app pins before caching. Only an authoritative
    // refresh may undo that projection, and the rest of the publication must match.
    const projected = { ...registry, adapters: registry.adapters.map(adapter =>
      adapter.declarativeApp && !adapter.model && adapter.models?.[0] ? { ...adapter, model: adapter.models[0] } : adapter) };
    return matches(projected) || (this.upgradeCanonical && matches(previousCanonicalRegistry(projected)));
  }
  private loadCache() {
    const saved = readRegistryCache(this.options.directory);
    if (!saved || !this.accepts(saved.registry)) return;
    const { registry } = saved;
    if (!isDeepStrictEqual(registry, this.feed)) this.current = resolveRegistryMigrations(registry);
    if (Date.parse(registry.published) > Date.parse(this.feed.published)) {
      this.upgradeCanonical = !this.options.url && saved.feed === 'canonical';
      this.recoverAppPins = !saved.appPinsConfirmed && registry.adapters.some(adapter =>
        adapter.declarativeApp && adapter.model && adapter.model === adapter.models?.[0]);
    } else if (saved.appPinsConfirmed) {
      this.recoverAppPins = false;
    }
    this.feed = registry;
    this.etag = !this.upgradeCanonical && !this.recoverAppPins && (this.options.url || saved.feed === 11 || saved.feed === 10 || saved.feed === 9) && typeof saved.etag === 'string' ? saved.etag : undefined;
    this.etagFeed = !this.options.url && (saved.feed === 9 || saved.feed === 10) ? saved.feed : 11;
  }
  // Setup can install a newer feed while the daemon is running.
  load() {
    const previous = this.current;
    this.loadCache();
    if (!isDeepStrictEqual(this.current, previous)) this.options.changed?.(this.current);
  }
  sync(): Promise<void> {
    this.pending ??= this.refresh().finally(() => { this.pending = undefined; });
    return this.pending;
  }
  private async refresh() {
    try {
      const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(10000)]);
      const request = (url: string, feed: 9 | 10 | 11) => (this.options.fetcher ?? fetch)(url, {
        headers: this.etag && this.etagFeed === feed ? { 'If-None-Match': this.etag } : {}, redirect: 'error', signal
      });
      let feed: 9 | 10 | 11 = 11;
      let response = await request(this.options.url ?? REGISTRY_URL, feed);
      if (!this.options.url && response.status === 404) {
        await response.body?.cancel();
        feed = 10;
        response = await request(V10_REGISTRY_URL, feed);
      }
      if (!this.options.url && response.status === 404) {
        await response.body?.cancel();
        feed = 9;
        response = await request(PREVIOUS_REGISTRY_URL, feed);
      }
      if (response.status === 200) {
        const payload = await readBoundedJson(response, signal, 1024 * 1024);
        const source = validateRegistry(feed === 9 ? projectPreviousFeed(payload) : payload);
        if (!source.modelScores) throw new Error('Missing global model allowlist');
        const registry = this.options.url ? source : publishedRegistry(source);
        if (!this.accepts(registry, true)) throw new Error('Registry unavailable');
        const current = resolveRegistryMigrations(registry);
        const etag = response.headers.get('ETag') ?? undefined;
        await writePrivateFileAtomic(join(this.options.directory, 'registry.json'), JSON.stringify({
          registry, etag, feed: this.options.url ? 'canonical' : feed, appPinsConfirmed: true
        }));
        this.feed = registry;
        this.current = current;
        this.etag = etag; this.etagFeed = feed;
        this.upgradeCanonical = false;
        this.recoverAppPins = false;
        this.options.changed?.(this.current);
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
