import type { Prior } from './bandit.js';
import { join } from 'node:path';
import { configRoot as configDir, gruntEnv } from '../brand.js';
import {
  bundledRegistry,
  disabledAdapters,
  isDeclarativeAdapter,
  isDeclarativeAppAdapter,
  isRegistryRetired,
  isSupportedAdapter,
  knownAdapters,
  localOptInAdapters,
  migratedAdapters,
  resolveRegistryMigrations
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
import { FREE_API_PROVIDERS } from './free-api.js';
import { FreePi } from './freepi.js';
import { GeminiApi } from './gemini.js';
import { Ifm } from './ifm.js';
import { Kilo, KILO_ALLOWED_MODELS } from './kilo.js';
import { LiveKit } from './livekit.js';
import { MistralVibe } from './mistral-vibe.js';
import { Nous } from './nous.js';
import { Numes, NUMES_DEEPSEEK_FLASH_MODEL } from './numes.js';
import { Nvidia } from './nvidia.js';
import { DEFAULT_OPENCODE_MODELS, OpenCode } from './opencode.js';
import { Perch } from './perch.js';
import { Pollinations } from './pollinations.js';
import { RefusalSource } from './provider-refusal.js';
import { RegistrySource } from './registry-source.js';
import { Sources } from './source.js';
import type { Source } from './source-contract.js';

export function configure(
  env = process.env,
  registryFeed: () => Registry = () => bundledRegistry,
  anonymousKilo = () => false,
  fleetPrior?: (id: string) => Prior | undefined
) {
  const registry = () => resolveRegistryMigrations(registryFeed());
  const opencodeModels = () => {
    const override = gruntEnv('OPENCODE_MODEL', env);
    if (override) return [override];
    const adapter = registry().adapters.find(a => a.id === 'opencode');
    // Older published registries pinned the original default. Upgrade that
    // default while retaining explicit environment and custom-model overrides.
    return adapter?.models ?? (adapter?.model && adapter.model !== 'big-pickle' ? [adapter.model] : DEFAULT_OPENCODE_MODELS);
  };
  const codexModel = gruntEnv('CODEX_MODEL', env);
  const numesModel = gruntEnv('NUMES_MODEL', env);
  const deepSeekFlash = numesModel === NUMES_DEEPSEEK_FLASH_MODEL;
  const directory = configDir(env);
  const registered: Source[] = [
    new Codex(codexModel ? { model: codexModel } : {}),
    new Kilo({ directory, anonymous: anonymousKilo, models: () => registry().adapters.find(a => a.id === 'kilo')?.models ?? KILO_ALLOWED_MODELS }),
    new Nvidia({ directory }),
    new MistralVibe({ directory }),
    new LiveKit({ directory }),
    new Pollinations({ directory }),
    new BeatAPI({ directory }),
    new Perch({ directory }),
    new Nous({ directory, env }),
    new Numes({ directory, deepSeekFlash }),
    new CrowLLM({ directory }),
    new Ifm({ directory }),
    new GeminiApi(directory),
    new FreePi({ directory }),
    new OpenCode({ models: opencodeModels, configFile: join(directory, 'opencode-free.json') })
  ];
  const declared = gruntEnv('SOURCES', env)?.split(',').map(id => id.trim()).filter(Boolean);
  const managed = gruntEnv('DAEMON', env) === '1';
  const serviceSources = declared && [...new Set(declared)];
  const select = (current: Registry) => {
    const curated = current.adapters.filter(isSupportedAdapter).map(adapter => adapter.id);
    return serviceSources ? automaticPoolSelection(directory, serviceSources, curated, managed, current)
      : { sources: curated, automatic: true, explicit: [] };
  };
  const optedIn = (gruntEnv('OPT_IN_SOURCES', env)?.split(',') ?? []).map(id => id.trim())
    .filter(id => localOptInAdapters.some(adapter => adapter.id === id) || id === 'reflection-beam');
  const selection = select(registry());
  const retiredMigration = (id: string, current: Registry) =>
    Object.hasOwn(bundledRegistry.openAiMigrations ?? {}, id) && isRegistryRetired(current, id);
  const supported = (id: string, current: Registry) => !disabledAdapters.has(id)
    && (!migratedAdapters.has(id) || current.adapters.some(adapter => adapter.id === id && isDeclarativeAdapter(adapter))
      || retiredMigration(id, current) || bundledDeclarativeEntry(id)?.declarative.anonymousGateway && !isRegistryRetired(current, id))
    && (!managed || id === 'codex' || knownAdapters.has(id) || current.adapters.some(adapter => adapter.id === id && isSupportedAdapter(adapter)));
  const ids = [...new Set([...selection.sources, ...optedIn])].filter(id => supported(id, registry()));
  if (numesModel !== undefined && (!deepSeekFlash || ids.length !== 1 || ids[0] !== 'numes')) {
    throw new Error('The Numes qualification model requires the exact Numes-only source');
  }
  const localOptIns = new Set<string>();
  const updateOptIns = (selected: typeof selection) => {
    const explicit = new Set([...(selected.explicit ?? declared ?? []), ...optedIn]);
    localOptIns.clear();
    for (const adapter of localOptInAdapters) if (explicit.has(adapter.id)) localOptIns.add(adapter.id);
  };
  updateOptIns(selection);
  const routingRegistry = () => {
    const current = registry();
    const adapters = current.adapters.filter(adapter => !localOptIns.has(adapter.id)).map(adapter => {
      if (adapter.id !== 'numes') return adapter;
      if (deepSeekFlash) return { ...adapter, model: NUMES_DEEPSEEK_FLASH_MODEL };
      const numes = { ...adapter, models: [NUMES_DEEPSEEK_FLASH_MODEL, FREE_API_PROVIDERS.numes.model] };
      delete numes.model;
      return numes;
    });
    return {
      ...current,
      adapters: [
        ...adapters,
        ...localOptInAdapters.filter(adapter => localOptIns.has(adapter.id)).map(adapter => {
          const published = current.adapters.find(item => item.id === adapter.id);
          return {
            ...adapter,
            ...(published?.fit !== undefined ? { fit: published.fit } : {}),
            ...(current.retired?.includes(adapter.id) ? { status: 'inactive' as const }
              : published?.status !== undefined ? { status: published.status } : {}),
            ...(published?.expires !== undefined ? { expires: published.expires } : {})
          };
        })
      ]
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
    ? { ...(fleetPrior ? { fleetPrior } : {}), registry: routingRegistry, localOptIns, ...(unrouted.size ? { unrouted } : {}) } : undefined;
  if (routing && unrouted.size) {
    console.error(`grunt routing: ${[...unrouted].join(', ')} ${unrouted.size === 1 ? 'is' : 'are'} not in the provider registry, so ${unrouted.size === 1 ? 'it is' : 'they are'} not weighted or sticky-routed; ${unrouted.size === 1 ? 'it runs' : 'they run'} only when named as a model or after every routed source fails.`);
  }
  const build = (id: string, current: Registry = routingRegistry()) => {
    let source = registered.find(item => item.id === id);
    if (!source && id === 'antseed-vikey') {
      const port = gruntEnv('ANTSEED_VIKEY_PORT', env);
      source = new AntseedVikey(port ? { port } : {});
    }
    const entry = current.adapters.find(adapter => adapter.id === id) ?? bundledDeclarativeEntry(id);
    if (!source && isDeclarativeAdapter(entry) && entry.declarative.anonymousGateway === 'kilo') {
      source = new Kilo({ directory, pinned: entry });
    }
    const declarative = isDeclarative(id, current) || retiredMigration(id, current);
    const declarativeApp = isDeclarativeApp(id, current);
    if (!source && declarative) source = new DeclarativeApi(id, { directory, registry: routingRegistry });
    if (!source && declarativeApp) source = new DeclarativeApp(id, { directory, registry: routingRegistry });
    if (source && !registered.includes(source)) registered.push(source);
    if (!source) throw new Error(`Unknown grunt source: ${id}`);
    const consent = !declarative && requiresDataSharing(id) && !['nous', 'crowllm'].includes(id) ? new ConsentSource(source, directory) : source;
    // A provider that refused this account stays off until `usegrunt add <id> --force` clears it.
    const guarded = new RefusalSource(consent, directory);
    return !routing && (knownAdapters.has(id) || localOptIns.has(id) || declarative || declarativeApp) ? new RegistrySource(guarded, routingRegistry) : guarded;
  };
  const sources = new Sources(ids.map(id => build(id)), routing, disabledAdapters);
  sources.setChainRegistry(routingRegistry, localOptIns);
  // The managed pool can enroll sources through its setup receipt or a registry publication.
  const adopt = (incoming: Registry) => {
    const current = resolveRegistryMigrations(incoming);
    const selected = select(current);
    updateOptIns(selected);
    if (!selected.automatic) return;
    for (const id of selected.sources) {
      if (!sources.sources.some(source => source.id === id) && supported(id, current)) sources.add(build(id, current));
    }
  };
  return Object.assign(sources, { adopt, refreshPool: () => { if (managed && declared) adopt(registry()); } });
}
