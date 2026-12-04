import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { vi } from 'vitest';
import { bundledRegistry, isDeclarativeAdapter, resolveRegistryMigrations } from '../../registry.js';
import type { Adapter, Registry } from '../../registry.js';
import { declarativeTransport } from '../declarative-api.js';

// Keep exercising older wire-format compatibility feeds for retired routes.
const legacyGoedel: Adapter = {
  id: 'goedel', kind: 'model', tier: 'experimental', weight: 1 / 120, modalities: ['text'],
  install: 'builtin:goedel', signup: 'https://inference.goedelmachines.com/keys',
  model: 'deepseek/deepseek-v4.1-flash', expires: '2026-11-30'
};
const legacyFikra: Adapter = {
  id: 'fikra', kind: 'model', tier: 'experimental', weight: 1 / 120, modalities: ['text'],
  install: 'builtin:fikra', signup: 'https://fikraapi.co.ke/account/signup',
  model: 'deepseek-v4-1-flash-economy-free', status: 'inactive', expires: '2026-11-24'
};
const legacyReflectionBeam: Adapter = {
  id: 'reflection-beam', kind: 'model', tier: 'experimental', weight: 1 / 120, modalities: ['text'],
  install: 'builtin:reflection-beam', model: 'reflection/beam-free', fit: 'poor'
};
export const legacyPollinations: Adapter = {
  id: 'pollinations', kind: 'model', tier: 'experimental', weight: 1 / 120, modalities: ['text'],
  install: 'builtin:pollinations', signup: 'https://enter.pollinations.ai/',
  model: 'community/morriszdweck/glm-5.3-flash-free',
  hints: "On /keys keep 'Secret' selected and press 'Create'. In the 'Create secret key' dialog type the supplied key_name in 'Name', type 0 in 'Budget', check the 'Quest balance only' checkbox (not its information button), leave 'Expiry' empty, check 'See balance, usage, earnings and quests', leave the other permissions as they are ('Generate' stays on), and only when both checkboxes show checked press the dialog's 'Create'. The new key is shown once as the 'Copy secret key' button: press 'Copy secret key', then finish with the dialog still open. Never press 'Copy and close', 'Edit secret key' or 'Delete secret key', and never change a listed key."
};

export function withLegacyAdapters(ids: ('goedel' | 'fikra' | 'pollinations' | 'reflection-beam')[]): Registry {
  const byId: Record<string, Adapter> = {
    goedel: legacyGoedel,
    fikra: legacyFikra,
    pollinations: legacyPollinations,
    'reflection-beam': legacyReflectionBeam
  };
  const added = ids.map(id => byId[id]!).filter(a => !bundledRegistry.adapters.some(entry => entry.id === a.id));
  const idSet = new Set(ids);
  const adapters = [...bundledRegistry.adapters.map(a => ({ ...a })), ...added.map(a => ({ ...a }))];
  const experimental = adapters.filter(a => a.tier === 'experimental');
  for (const a of experimental) a.weight = 0.2 / experimental.length;
  return {
    ...bundledRegistry,
    adapters,
    retired: (bundledRegistry.retired ?? []).filter(id => !idSet.has(id as never))
  };
}

export const legacyGoedelRegistry: Registry = withLegacyAdapters(['goedel']);
export const legacyFikraRegistry: Registry = withLegacyAdapters(['fikra']);
export const legacyPollinationsRegistry: Registry = withLegacyAdapters(['pollinations']);
export const legacyReflectionBeamRegistry: Registry = withLegacyAdapters(['reflection-beam']);
export const legacyPoolRegistry: Registry = withLegacyAdapters(['pollinations', 'reflection-beam']);

export function migratedAdapter(id: string) {
  const sourceRegistry = id === 'goedel' || id === 'fikra' || id === 'reflection-beam'
    ? withLegacyAdapters([id])
    : bundledRegistry;
  const adapter = resolveRegistryMigrations(sourceRegistry).adapters.find(entry => entry.id === id);
  if (!isDeclarativeAdapter(adapter)) throw new Error(`Missing declarative adapter ${id}`);
  return adapter;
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
