import { setTimeout as delay } from 'node:timers/promises';
import type { Prior } from './bandit.js';
import { AdaptiveCapacity } from './adaptive-capacity.js';
import { UsableOutputShadow } from './usable-output-shadow.js';
import { configRoot as configDir, gruntEnv } from '../brand.js';
import {
  bundledRegistry,
  bundledRuntimeRegistry,
  disabledAdapters,
  isDeclarativeAdapter,
  isDeclarativeAppAdapter,
  isRegistryRetired,
  isSupportedAdapter,
  knownAdapters,
  localOptInAdapterIds,
  localOptInAdapters,
  migratedAdapters,
  removedAdapters
} from '../registry.js';
import type { Registry } from '../registry.js';
import { AntseedVikey } from './antseed-vikey.js';
import { automaticPoolSelection } from './automatic-pool.js';
import { BeatAPI } from './beatapi.js';
import { Codex } from './codex.js';
import { ConsentSource } from './consent-source.js';
import { CrowLLM } from './crowllm.js';
import { requiresDataSharing } from './data-sharing.js';
import { bundledDeclarativeEntry, DeclarativeApi } from './declarative-api.js';
import { DeclarativeApp } from './declarative-app.js';
import { FreePi } from './freepi.js';
import { GeminiApi } from './gemini.js';
import { Ifm } from './ifm.js';
import { Kilo } from './kilo.js';
import { LiveKit } from './livekit.js';
import { MistralVibe } from './mistral-vibe.js';
import { Nous } from './nous.js';
import { Numes, NUMES_DEEPSEEK_FLASH_MODEL } from './numes.js';
import { Nvidia } from './nvidia.js';
import { openCodeApp } from './opencode-app.js';
import { Perch } from './perch.js';
import { Pollinations } from './pollinations.js';
import { RefusalSource } from './provider-refusal.js';
import { RegistrySource } from './registry-source.js';
import { Sources } from './source.js';
import type { Source } from './source-contract.js';

export function configure(
  env = process.env,
  registry: () => Registry = () => bundledRuntimeRegistry,
  anonymousKilo = () => false,
  fleetPrior?: (id: string) => Prior | undefined
) {
  const opencodeModel = () => gruntEnv('OPENCODE_MODEL', env);
  const opencodeModels = () => {
    const override = opencodeModel();
    return override ? [override] : undefined;
  };
  const codexModel = gruntEnv('CODEX_MODEL', env);
  const numesModel = gruntEnv('NUMES_MODEL', env);
  const deepSeekFlash = numesModel === NUMES_DEEPSEEK_FLASH_MODEL;
  const directory = configDir(env);
  const built = new Map<string, Source>();
  const liveCatalogs = new Set<string>();
  const selfConsented = new Set<string>();
  // Some clients fetch live offers even when their registry entry pins a model.
  const liveCatalog = (source: Source) => {
    liveCatalogs.add(source.id);
    return source;
  };
  const enforceOwnConsent = (source: Source) => {
    selfConsented.add(source.id);
    return source;
  };
  const factories = new Map<string, () => Source>([
    ['codex', () => new Codex(codexModel ? { model: codexModel } : {})],
    ['kilo', () => liveCatalog(new Kilo({ directory, anonymous: anonymousKilo, registry }))],
    ['nvidia', () => liveCatalog(new Nvidia({ directory }))],
    ['mistral-vibe', () => new MistralVibe({ directory })],
    ['livekit', () => new LiveKit({ directory })],
    ['pollinations', () => new Pollinations({ directory })],
    ['beatapi', () => new BeatAPI({ directory, registry })],
    ['perch', () => new Perch({ directory })],
    ['nous', () => enforceOwnConsent(new Nous({ directory, env, registry }))],
    ['numes', () => new Numes({ directory, deepSeekFlash, registry })],
    ['crowllm', () => enforceOwnConsent(new CrowLLM({ directory }))],
    ['ifm', () => liveCatalog(new Ifm({ directory }))],
    ['gemini', () => new GeminiApi(directory)],
    ['freepi', () => new FreePi({ directory, registry })],
    ['opencode', () => openCodeApp(directory, opencodeModels, registry)],
    ['antseed-vikey', () => {
      const port = gruntEnv('ANTSEED_VIKEY_PORT', env);
      return liveCatalog(new AntseedVikey(port ? { port } : {}));
    }]
  ]);
  const declared = gruntEnv('SOURCES', env)?.split(',').map(id => id.trim()).filter(Boolean);
  const managed = gruntEnv('DAEMON', env) === '1';
  const serviceSources = declared && [...new Set(declared)];
  const select = (current: Registry) => {
    const curated = current.adapters.filter(isSupportedAdapter).map(adapter => adapter.id);
    return serviceSources ? automaticPoolSelection(directory, serviceSources, curated, managed, current)
      : { sources: curated, automatic: true, explicit: [] };
  };
  const isAnonymousGateway = (id: string, current: Registry) => {
    const entry = current.adapters.find(adapter => adapter.id === id) ?? bundledDeclarativeEntry(id);
    return isDeclarativeAdapter(entry) && entry.declarative.anonymousGateway !== undefined;
  };
  const optedIn = (gruntEnv('OPT_IN_SOURCES', env)?.split(',') ?? []).map(id => id.trim())
    .filter(id => localOptInAdapterIds.has(id) || isAnonymousGateway(id, registry()));
  const selection = select(registry());
  const retiredMigration = (id: string, current: Registry) =>
    Object.hasOwn(bundledRegistry.openAiMigrations ?? {}, id) && isRegistryRetired(current, id);
  const supported = (id: string, current: Registry) => !disabledAdapters.has(id) && !removedAdapters.has(id)
    && (!migratedAdapters.has(id) || current.adapters.some(adapter => adapter.id === id && isDeclarativeAdapter(adapter))
      || retiredMigration(id, current) || isAnonymousGateway(id, current) && !isRegistryRetired(current, id))
    && (!managed || id === 'codex' || knownAdapters.has(id) || current.adapters.some(adapter => adapter.id === id && isSupportedAdapter(adapter)));
  const ids = [...new Set([...selection.sources, ...optedIn])].filter(id => supported(id, registry()));
  if (numesModel !== undefined && (!deepSeekFlash || ids.length !== 1 || ids[0] !== 'numes')) {
    throw new Error('The Numes qualification model requires the exact Numes-only source');
  }
  const localOptIns = new Set<string>();
  // A local opt-in may start unpublished. Once published, its removal revokes it.
  const publishedOptIns = new Set<string>();
  const updateOptIns = (selected: typeof selection, current: Registry) => {
    const explicit = new Set([...(selected.explicit ?? declared ?? []), ...optedIn]);
    localOptIns.clear();
    for (const { id } of localOptInAdapters) {
      if (current.adapters.some(adapter => adapter.id === id)) publishedOptIns.add(id);
      if (explicit.has(id)) localOptIns.add(id);
    }
  };
  updateOptIns(selection, registry());
  const routingRegistry = () => {
    const current = registry();
    const unpublished = localOptInAdapters.filter(adapter => localOptIns.has(adapter.id)
      && !current.adapters.some(entry => entry.id === adapter.id));
    if (!unpublished.length) return current;
    return {
      ...current,
      adapters: [...current.adapters, ...unpublished.map(adapter =>
        current.retired?.includes(adapter.id) || publishedOptIns.has(adapter.id)
          ? { ...adapter, status: 'inactive' as const } : adapter)]
    };
  };
  // A manual GRUNT_SOURCES list containing an unregistered source like Codex
  // deliberately keeps its ordered chain: the person chose that order (docs/reference.md).
  // A managed automatic pool must not lose weighted, sticky routing because one preserved
  // source has no registry entry. Those sources stay
  // selectable by model id and run only after every routed source fails.
  const isDeclarative = (id: string, current: Registry = routingRegistry()) =>
    isDeclarativeAdapter(current.adapters.find(adapter => adapter.id === id));
  const isDeclarativeApp = (id: string, current: Registry = routingRegistry()) =>
    isDeclarativeAppAdapter(current.adapters.find(adapter => adapter.id === id));
  const unrouted = new Set(ids.filter(id => !knownAdapters.has(id) && !localOptIns.has(id) && !isDeclarative(id) && !isDeclarativeApp(id)));
  const routing = !unrouted.size || selection.automatic
    ? { ...(fleetPrior ? { fleetPrior } : {}), registry: routingRegistry, localOptIns, ...(unrouted.size ? { unrouted } : {}),
      ...(gruntEnv('QUOTA_WAIT', env) === '1' ? {
        quotaWait: (ms: number, signal: AbortSignal) => delay(ms, undefined, { signal })
      } : {}),
      ...(gruntEnv('ADAPTIVE_CAPACITY', env) === '1' ? { adaptiveCapacity: new AdaptiveCapacity() } : {}),
      ...(gruntEnv('ROUTING_SHADOW', env) === '1' ? { usableOutputShadow: new UsableOutputShadow() } : {}) } : undefined;
  if (routing && unrouted.size) {
    console.error(`grunt routing: ${[...unrouted].join(', ')} ${unrouted.size === 1 ? 'is' : 'are'} not in the provider registry, so ${unrouted.size === 1 ? 'it is' : 'they are'} not weighted or sticky-routed; ${unrouted.size === 1 ? 'it runs' : 'they run'} only when named as a model or after every routed source fails.`);
  }
  const build = (id: string, current: Registry = routingRegistry()) => {
    const existing = built.get(id);
    if (existing) return existing;
    let source = factories.get(id)?.();
    const entry = current.adapters.find(adapter => adapter.id === id) ?? bundledDeclarativeEntry(id);
    if (!source && isDeclarativeAdapter(entry) && entry.declarative.anonymousGateway === 'kilo') {
      source = liveCatalog(new Kilo({ directory, registry, pinned: entry }));
    }
    const declarative = isDeclarative(id, current) || retiredMigration(id, current);
    const declarativeApp = isDeclarativeApp(id, current);
    if (!source && declarative) source = new DeclarativeApi(id, { directory, env, registry: routingRegistry });
    if (!source && declarativeApp) source = new DeclarativeApp(id, { directory, registry: routingRegistry });
    if (!source) throw new Error(`Unknown grunt source: ${id}`);
    const synced = !knownAdapters.has(id) && (declarative || declarativeApp);
    const consent = (synced || !declarative && requiresDataSharing(id)) && !selfConsented.has(id)
      ? new ConsentSource(source, registry) : source;
    // A provider that refused this account stays off until `usegrunt add <id> --force` clears it.
    const guarded = new RefusalSource(consent, directory);
    const wrapped = new RegistrySource(guarded, routingRegistry, unrouted.has(id));
    built.set(id, wrapped);
    return wrapped;
  };
  const modelOverride = (id: string) => {
    if (id === 'opencode') return opencodeModel();
    if (id === 'codex') return codexModel;
    if (id === 'numes') return numesModel;
  };
  const sources = new Sources(ids.map(id => build(id)), routing, disabledAdapters, undefined, modelOverride);
  sources.setChainRegistry(routingRegistry, localOptIns);
  // The managed pool can enroll sources through its setup receipt or a registry publication.
  const adopt = (current: Registry) => {
    const selected = select(current);
    updateOptIns(selected, current);
    if (!selected.automatic) return;
    for (const id of selected.sources) {
      if (!sources.sources.some(source => source.id === id) && supported(id, current)) sources.add(build(id, current));
    }
  };
  return Object.assign(sources, { adopt, liveCatalogs, refreshPool: () => { if (managed && declared) adopt(registry()); } });
}
