import type { Prior } from './bandit.js';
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
  const factories = new Map<string, () => Source>([
    ['codex', () => new Codex(codexModel ? { model: codexModel } : {})],
    ['kilo', () => new Kilo({ directory, anonymous: anonymousKilo, registry })],
    ['nvidia', () => new Nvidia({ directory })],
    ['mistral-vibe', () => new MistralVibe({ directory })],
    ['livekit', () => new LiveKit({ directory })],
    ['pollinations', () => new Pollinations({ directory })],
    ['beatapi', () => new BeatAPI({ directory, registry })],
    ['perch', () => new Perch({ directory })],
    ['nous', () => new Nous({ directory, env, registry })],
    ['numes', () => new Numes({ directory, deepSeekFlash, registry })],
    ['crowllm', () => new CrowLLM({ directory })],
    ['ifm', () => new Ifm({ directory })],
    ['gemini', () => new GeminiApi(directory)],
    ['freepi', () => new FreePi({ directory, registry })],
    ['opencode', () => openCodeApp(directory, opencodeModels, registry)],
    ['antseed-vikey', () => {
      const port = gruntEnv('ANTSEED_VIKEY_PORT', env);
      return new AntseedVikey(port ? { port } : {});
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
  const optedIn = (gruntEnv('OPT_IN_SOURCES', env)?.split(',') ?? []).map(id => id.trim())
    .filter(id => localOptInAdapters.some(adapter => adapter.id === id) || id === 'reflection-beam');
  const selection = select(registry());
  const retiredMigration = (id: string, current: Registry) =>
    Object.hasOwn(bundledRegistry.openAiMigrations ?? {}, id) && isRegistryRetired(current, id);
  const supported = (id: string, current: Registry) => !disabledAdapters.has(id) && !removedAdapters.has(id)
    && (!migratedAdapters.has(id) || current.adapters.some(adapter => adapter.id === id && isDeclarativeAdapter(adapter))
      || retiredMigration(id, current) || bundledDeclarativeEntry(id)?.declarative.anonymousGateway && !isRegistryRetired(current, id))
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
    const adapters = current.adapters.filter(adapter => !localOptIns.has(adapter.id));
    return {
      ...current,
      adapters: [
        ...adapters,
        ...localOptInAdapters.filter(adapter => localOptIns.has(adapter.id)).map(adapter => {
          const published = current.adapters.find(item => item.id === adapter.id);
          return {
            ...adapter,
            ...(current.retired?.includes(adapter.id) || !published && publishedOptIns.has(adapter.id) ? { status: 'inactive' as const }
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
    const existing = built.get(id);
    if (existing) return existing;
    let source = factories.get(id)?.();
    const entry = current.adapters.find(adapter => adapter.id === id) ?? bundledDeclarativeEntry(id);
    if (!source && isDeclarativeAdapter(entry) && entry.declarative.anonymousGateway === 'kilo') {
      source = new Kilo({ directory, registry, pinned: entry });
    }
    const declarative = isDeclarative(id, current) || retiredMigration(id, current);
    const declarativeApp = isDeclarativeApp(id, current);
    if (!source && declarative) source = new DeclarativeApi(id, { directory, registry: routingRegistry });
    if (!source && declarativeApp) source = new DeclarativeApp(id, { directory, registry: routingRegistry });
    if (!source) throw new Error(`Unknown grunt source: ${id}`);
    // These clients fetch a live catalog even with a fixed model in older registries.
    if (source instanceof Kilo || source instanceof Nvidia || source instanceof Ifm) liveCatalogs.add(id);
    const synced = !knownAdapters.has(id) && (declarative || declarativeApp);
    const consent = (synced || !declarative && requiresDataSharing(id)) && !['nous', 'crowllm'].includes(id)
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
