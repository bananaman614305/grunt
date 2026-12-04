import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { vi } from 'vitest';
import { DECLARATIVE_OPENAI_INSTALL, bundledRegistry, isDeclarativeAdapter, resolveRegistryMigrations } from '../../registry.js';
import type { Adapter, DeclarativeAdapter, Registry } from '../../registry.js';
import { declarativeTransport } from '../declarative-api.js';

export const retiredAdapters: Adapter[] = JSON.parse(readFileSync(new URL('./retired-adapters.json', import.meta.url), 'utf8'));
export function historicalAdapter(id: string) {
  const adapter = retiredAdapters.find(entry => entry.id === id);
  if (!adapter) throw new Error(`Missing historical adapter ${id}`);
  return structuredClone(adapter);
}

// Keep exercising the old transport and consent checks with a pre-retirement route.
const legacyGoedel: DeclarativeAdapter = {
  id: 'goedel', kind: 'model', tier: 'experimental', weight: 1 / 120, modalities: ['text'],
  install: DECLARATIVE_OPENAI_INSTALL, signup: 'https://inference.goedelmachines.com/keys',
  model: 'deepseek/deepseek-v4.1-flash', expires: '2026-11-30', declarative: bundledRegistry.declarativeMigrations!.goedel!
};

export const legacyGoedelRegistry: Registry = {
  ...bundledRegistry, adapters: [...bundledRegistry.adapters, legacyGoedel],
  modelFamilies: [...bundledRegistry.modelFamilies!, { family: 'Goedel fixture', aliases: [legacyGoedel.model] }],
  retired: (bundledRegistry.retired ?? []).filter(id => id !== legacyGoedel.id)
};

export function migratedAdapter(id: string) {
  if (id === legacyGoedel.id) return legacyGoedel;
  const original = retiredAdapters.find(entry => entry.id === id);
  if (original) {
    const declarative = bundledRegistry.declarativeMigrations?.[id] ?? bundledRegistry.openAiMigrations?.[id];
    if (declarative && original.model) return { ...original, install: DECLARATIVE_OPENAI_INSTALL, declarative } as DeclarativeAdapter;
  }
  const adapter = resolveRegistryMigrations(bundledRegistry).adapters.find(entry => entry.id === id);
  if (!isDeclarativeAdapter(adapter)) throw new Error(`Missing declarative adapter ${id}`);
  return adapter;
}

// Historical provider tests install their own registry. Production never reads these entries.
export function historicalRegistry(): Registry {
  const registry = structuredClone(bundledRegistry);
  const historical = retiredAdapters.map(adapter => {
    const migration = registry.declarativeMigrations?.[adapter.id] ?? registry.openAiMigrations?.[adapter.id];
    return migration ? migratedAdapter(adapter.id) : structuredClone(adapter);
  });
  registry.adapters.push(...historical);
  registry.retired = (registry.retired ?? []).filter(id => !historical.some(entry => entry.id === id));
  const extraAliases = historical.flatMap(adapter => adapter.model ? [adapter.model] : []);
  registry.modelFamilies = [...registry.modelFamilies!, { family: 'Historical fixtures', aliases: extraAliases }];
  const experimental = registry.adapters.filter(adapter => adapter.tier === 'experimental');
  const total = experimental.reduce((sum, adapter) => sum + adapter.weight, 0);
  for (const adapter of experimental) adapter.weight *= 0.2 / total;
  return registry;
}

// Exercise the production HTTPS path without connecting to a provider.
export function mockDeclarativeFetch(fetcher: typeof fetch) {
  vi.spyOn(declarativeTransport, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
  vi.spyOn(declarativeTransport, 'request').mockImplementation(((options: {
    servername: string; path: string; method: string; headers: Record<string, string>; signal?: AbortSignal;
  }, callback: (response: Readable) => void) => {
    const request = new EventEmitter();
    return Object.assign(request, {
      destroy() {},
      end(body?: Buffer) {
        void fetcher(`https://${options.servername}${options.path}`, {
          method: options.method,
          headers: options.headers,
          redirect: 'error',
          ...(options.signal ? { signal: options.signal } : {}),
          ...(body ? { body: body.toString() } : {})
        }).then(response => {
          const headers: Record<string, string> = {};
          response.headers.forEach((value, key) => { headers[key] = value; });
          const stream = response.body
            ? Readable.from(response.body as unknown as AsyncIterable<Uint8Array>) : Readable.from([]);
          callback(Object.assign(stream, {
            statusCode: response.status,
            headers
          }));
        }).catch(error => { request.emit('error', error); });
      }
    });
  }) as never);
}
