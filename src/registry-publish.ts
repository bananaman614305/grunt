import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { BENCHMARK_BOARDS, modelRecordWarnings, type BenchmarkBoard, type ModelRecord } from './model-gate.js';
import {
  DECLARATIVE_APP_INSTALL, PUBLISHED_PATTERN, adapterErrors, bundledModels, findBundledOpenAiRoute,
  installers, isDeclarativeAdapter, isDeclarativeAppAdapter, projectPublishedRegistry, publishedRegistry,
  record, requiresV5Transport, resolveRegistryMigrations, validateRegistry, readRegistryFile,
  withMcpToolProxies, type Adapter, type Registry
} from './registry.js';

const LEGACY_TIER_TOTALS = { stable: 0.8, experimental: 0.2 } as const;
const LEGACY_STABLE_ADAPTERS = new Set(['opencode', 'zro', 'tokenharbor', 'runcrate']);
const legacyTierOf = (id: string): 'stable' | 'experimental' => LEGACY_STABLE_ADAPTERS.has(id) ? 'stable' : 'experimental';
// Only the compatibility publishers use the capabilities of released validators.
const legacyImageAdapters = new Set<string>(['kilo']);
const v4ImageAdapters = new Set<string>(['kilo', 'tokenharbor', 'runcrate', 'cloudflare']);
const postV4Adapters = new Set<string>(['gemini']);
const postLegacyAdapters = new Set<string>(['cloudflare', ...postV4Adapters]);

function legacyModalities(registry: Registry, supportedImages = legacyImageAdapters): Registry {
  return { ...registry, adapters: registry.adapters.map(adapter => supportedImages.has(adapter.id) || !adapter.modalities.includes('image')
    ? adapter : { ...adapter, modalities: adapter.modalities.filter(modality => modality !== 'image') }) };
}

// v8 clients read terminal answers, persisted-output wildcards, completePath, errorPath and
// config-file MCP delivery. Older clients send the JSON tool prompt to every inference app
// without native tools, so such an app is v8 only.
export const requiresV8App = (adapter: Adapter) => {
  if (!isDeclarativeAppAdapter(adapter)) return false;
  const app = adapter.declarativeApp;
  const transport = app.transport;
  if (typeof app.mcpToolProxy === 'object' || app.mcpToolProxy === 'acp-http' || transport.type === 'acp' && (transport.modelProvider || transport.errors)) return true;
  if (app.execution === 'inference' && transport.type !== 'local-http' && !app.mcpToolProxy) return true;
  if (transport.type !== 'pty-tui') return false;
  return transport.answers !== undefined || transport.output.type === 'persisted-json'
    && (transport.output.completePath !== undefined || transport.output.errorPath !== undefined || transport.output.path.split('/').includes('*'));
};

export function publishedV5Registry(base: Registry, value: unknown, now = Date.now()): Registry {
  const overlay = record(value);
  if (!overlay || !Array.isArray(overlay.adapters) || Object.keys(overlay).some(key => !['published', 'adapters'].includes(key))) {
    throw new Error('Invalid v5 app registry');
  }
  const entries: unknown[] = overlay.adapters;
  if (!entries.length && overlay.published === undefined) return publishedRegistry(base, now);
  if (typeof overlay.published !== 'string' || !PUBLISHED_PATTERN.test(overlay.published)
    || !Number.isFinite(Date.parse(overlay.published))
    || entries.some(entry => {
      const item = record(entry);
      return !item || Object.hasOwn(item, 'tier') || Object.hasOwn(item, 'weight') || Object.hasOwn(item, 'modelFamilies')
        || adapterErrors(entry).length || !requiresV5Transport(entry as Adapter);
    })) {
    throw new Error('Invalid v5 app registry');
  }
  const adapters = [...base.adapters, ...entries as Adapter[]].map(adapter => ({ ...adapter }));
  // An older client may have cached the same base publication. Give the
  // extended feed a newer timestamp so it can replace that strict subset.
  const result = { ...base, adapters, published: new Date(Math.max(Date.parse(base.published), Date.parse(overlay.published)) + 1).toISOString() };
  return publishedRegistry(validateRegistry(result), now);
}

// Synthesize uniform legacy compatibility weights strictly at export boundaries
// so already-released clients expecting 0.8 stable / 0.2 experimental tier weights stay valid.
function legacyUniformWeights(adapters: readonly Adapter[]): Map<string, number> {
  const activeCounts = { stable: 0, experimental: 0 };
  for (const adapter of adapters) {
    if (adapter.status !== 'inactive') activeCounts[legacyTierOf(adapter.id)]++;
  }
  const hasBothTiers = activeCounts.stable > 0 && activeCounts.experimental > 0;
  const weights = new Map<string, number>();
  for (const adapter of adapters) {
    const tier = legacyTierOf(adapter.id);
    if (adapter.status === 'inactive') {
      weights.set(adapter.id, 1 / Math.max(1, adapters.length));
    } else {
      const tierTotal = hasBothTiers ? LEGACY_TIER_TOTALS[tier] : 1;
      weights.set(adapter.id, tierTotal / activeCounts[tier]);
    }
  }
  return weights;
}

// Released readers retain their original routing preference for surviving providers.
const legacyGreat = new Set(['zro', 'tokenharbor', 'runcrate', 'livekit', 'beatapi', 'openference', 'darus', 'millionseek', 'freepi']);
function legacyLabels(registry: Registry, kiloPool = false): Registry {
  const { modelScores: _scores, ...feed } = registry;
  const uniformWeights = legacyUniformWeights(feed.adapters);
  const candidates = feed.candidates?.map(({ blockedGate: _blockedGate, ...candidate }) => candidate);
  return { ...feed, ...(candidates ? { candidates } : {}), adapters: feed.adapters.map(adapter => {
    const tier = legacyTierOf(adapter.id);
    const { models, ...scalar } = adapter;
    const { model: _primary, ...pool } = adapter;
    const supportsPool = adapter.id === 'opencode' || kiloPool && adapter.id === 'kilo';
    const entry = !models ? adapter : supportsPool ? pool : { ...scalar, model: models[0]! };
    const weight = uniformWeights.get(adapter.id)!;
    return { ...entry, tier, weight, fit: legacyGreat.has(adapter.id) ? 'great' : 'possible' } as Adapter;
  }) };
}

// v4 clients require their original installer and modality declarations.
export function publishedV4Registry(registry: Registry, now = Date.now()): Registry {
  return legacyFeed(legacyModalities(projectPublishedRegistry(publishedRegistry(registry, now),
    adapter => !postV4Adapters.has(adapter.id) && !requiresV5Transport(adapter) && !requiresV8App(adapter)), v4ImageAdapters));
}
function legacyFeed(registry: Registry): Registry {
  const { declarativeMigrations: _migrations, openAiMigrations: _openAiMigrations, nativeBrowserAuth: _nativeBrowserAuth, ...legacy } = registry;
  // The released static-feed clients reject these fields. Keep the adapter's
  // catalog and credential checks intact in the feeds that support them.
  const compatible = projectPublishedRegistry(legacy, adapter => !isDeclarativeAdapter(adapter)
    || adapter.declarative.catalog === undefined && adapter.declarative.vaultHosts === undefined);
  return previousCanonicalRegistry(legacyLabels(compatible));
}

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
const requiresV4DeclarativeApp = (adapter: Adapter) =>
  isDeclarativeAppAdapter(adapter) && (adapter.declarativeApp.seedFiles !== undefined || requiresV5Transport(adapter));
function stripV4DeclarativeAppFields(registry: Registry): Registry {
  return {
    ...registry,
    adapters: registry.adapters.map(adapter => {
      if (!isDeclarativeAppAdapter(adapter)) return adapter;
      const auth = adapter.declarativeApp.auth;
      const hasLogoutArgs = auth.type !== 'none' && auth.logoutArgs !== undefined;
      const hasCodeQueryParam = auth.type === 'device-code' && auth.codeQueryParam !== undefined;
      if (!hasLogoutArgs && !hasCodeQueryParam) return adapter;
      const legacyAuth = { ...auth };
      delete legacyAuth.logoutArgs;
      if (legacyAuth.type === 'device-code') delete legacyAuth.codeQueryParam;
      return {
        ...adapter,
        declarativeApp: { ...adapter.declarativeApp, auth: legacyAuth }
      };
    })
  };
}
// Legacy v3 projection for daemons 0.10.26 to 0.10.27 (rejects declarativeApp.seedFiles, auth.logoutArgs, and auth.codeQueryParam).
export function publishedV3Registry(registry: Registry, now = Date.now()): Registry {
  return legacyFeed(stripV4DeclarativeAppFields(legacyModalities(projectPublishedRegistry(publishedRegistry(registry, now),
    adapter => !postV4Adapters.has(adapter.id) && !requiresV4DeclarativeApp(adapter) && !requiresV8App(adapter)), v4ImageAdapters)));
}
// Legacy v2 projection for daemons 0.10.22 to 0.10.25.
export function publishedV2Registry(registry: Registry, now = Date.now()): Registry {
  return legacyFeed(stripV4DeclarativeAppFields(legacyModalities(projectPublishedRegistry(publishedRegistry(registry, now),
    adapter => !postLegacyAdapters.has(adapter.id) && !requiresV4DeclarativeApp(adapter) && !requiresV8App(adapter)))));
}
// Legacy v1 projection for daemons <= 0.10.21 that also reject `declarative:app`.
export function publishedV1Registry(registry: Registry, now = Date.now()): Registry {
  return legacyFeed(legacyModalities(projectPublishedRegistry(publishedRegistry(registry, now),
    adapter => !postLegacyAdapters.has(adapter.id) && adapter.install !== DECLARATIVE_APP_INSTALL)));
}

// The legacy raw file and feeds keep the old descriptors for released clients.
// Publish first-class OpenAI descriptors for routes that have completed the move.
export function publishedCatalogRegistry(registry: Registry): Registry {
  const legacy = publishedRegistry(registry);
  const { adapters } = resolveRegistryMigrations(legacy);
  return validateRegistry({
    ...legacy,
    published: new Date(Date.parse(legacy.published) + 1).toISOString(),
    adapters: legacy.adapters.map((adapter, index) => findBundledOpenAiRoute(adapter.id) ? adapters[index] : adapter)
  });
}

// Legacy v10 adapter family hints needed by already-released v10 clients whose
// validator expects `tier` (0.8 stable / 0.2 experimental) and `modelFamilies`.
const LEGACY_ADAPTER_MODEL_FAMILIES: Readonly<Record<string, string[]>> = {
  opencode: ['DeepSeek V4.1 Flash', 'Big Pickle'],
  runcrate: ['DeepSeek V4.1 Flash'],
  'mistral-vibe': ['GLM 5.3 Flash'],
  perch: ['DeepSeek V4.1 Flash'],
  freepi: ['DeepSeek V4.1 Flash']
};
const LEGACY_QUIZ_ONLY_ROUTES = new Set(['exaone']);

export interface PublishedV10Registry extends Omit<Registry, 'adapters'> {
  adapters: (Adapter & { tier: 'stable' | 'experimental'; weight: number; modelFamilies?: string[] | 'scored' })[];
  modelFamilies: {
    family: string;
    benchmark?: { board: BenchmarkBoard; score: number; reference: number; url: string; checkedAt: string };
    context?: { tokens: number; url: string; checkedAt: string };
  }[];
  modelScores: ModelRecord[];
}

// Compatibility projection for `--publish-v10`:
// - Released v10 clients read legacy `adapters` (`tier`, synthesized uniform 0.8/0.2 tier
//   weights, legacy `modelFamilies`) and legacy `modelFamilies` records (only
//   `family`, `benchmark`, `context`).
// - Current clients decode `modelScores` directly, stripping the synthesized legacy
//   `tier`, `weight`, and `modelFamilies` fields (and any historical `adapterWeights`) cleanly.
export function projectV10Compat(feed: Registry): PublishedV10Registry {
  const modelScores = feed.modelScores ?? bundledModels;
  const legacyModelFamilies = modelScores.map(record => {
    const source = record.source;
    const hasBenchmark = Boolean(
      source?.board
      && BENCHMARK_BOARDS.includes(source.board as BenchmarkBoard)
      && source.raw !== undefined
      && source.reference !== undefined
      && source.url
    );
    return {
      family: record.family,
      ...(hasBenchmark ? {
        benchmark: {
          board: source!.board as BenchmarkBoard,
          score: source!.raw!,
          reference: source!.reference!,
          url: source!.url!,
          checkedAt: source!.checkedAt
        }
      } : {}),
      ...(record.context ? { context: record.context } : {})
    };
  });

  const quizFamiliesByRoute = new Map<string, string[]>();
  for (const record of modelScores) {
    const route = record.source?.route;
    const isQuizOnly = record.score > 0 && !(record.source?.raw !== undefined && record.source?.url);
    if (isQuizOnly && route && LEGACY_QUIZ_ONLY_ROUTES.has(route)) {
      const list = quizFamiliesByRoute.get(route) ?? [];
      if (!list.includes(record.family)) list.push(record.family);
      quizFamiliesByRoute.set(route, list);
    }
  }

  const uniformWeights = legacyUniformWeights(feed.adapters);

  const adapters = feed.adapters.map(adapter => {
    const tier = legacyTierOf(adapter.id);
    const weight = uniformWeights.get(adapter.id)!;
    let modelFamilies: string[] | 'scored' | undefined;
    if (LEGACY_QUIZ_ONLY_ROUTES.has(adapter.id)) {
      const routeFamilies = quizFamiliesByRoute.get(adapter.id);
      modelFamilies = routeFamilies?.length ? routeFamilies : 'scored';
    } else if (Object.hasOwn(LEGACY_ADAPTER_MODEL_FAMILIES, adapter.id)) {
      modelFamilies = [...LEGACY_ADAPTER_MODEL_FAMILIES[adapter.id]!];
    } else if (adapter.model === undefined && adapter.models === undefined) {
      modelFamilies = 'scored';
    }
    return {
      ...adapter,
      tier,
      weight,
      ...(modelFamilies !== undefined ? { modelFamilies } : {})
    };
  });

  return {
    ...feed,
    adapters,
    modelFamilies: legacyModelFamilies,
    modelScores
  };
}

function writePublication(output: string, feed: Registry) {
  const publication = projectV10Compat(feed);
  if (existsSync(output)) {
    const previous = JSON.parse(readFileSync(output, 'utf8'));
    const floor = Date.parse(previous.published);
    if (!Number.isFinite(floor)) throw new Error('Invalid previous publication');
    if (floor >= Date.parse(publication.published)) {
      const sameTime = JSON.parse(JSON.stringify({ ...publication, published: previous.published }));
      const unchanged = isDeepStrictEqual(sameTime, previous);
      publication.published = unchanged ? previous.published : new Date(floor + 1).toISOString();
    }
  }
  writeFileSync(output, `${JSON.stringify(publication, null, 2)}\n`);
}

if (typeof GRUNT_DAEMON_BUNDLE === 'undefined' && process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const registry = readRegistryFile(process.argv[2] ?? 'registry/adapters.json');
  if (process.argv[3] !== '--publish-v10') {
    throw new Error('Use --publish-v10 to stage the current feed. Feeds v1 through v9 are frozen.');
  }
  const output = process.argv[4];
  if (!output) throw new Error('Missing output for --publish-v10');
  const apps: unknown = JSON.parse(readFileSync(new URL('../registry/v5-apps.json', import.meta.url), 'utf8'));
  const base = withMcpToolProxies({ modelScores: bundledModels, ...registry });
  writePublication(output, publishedCatalogRegistry(publishedV5Registry(base, apps)));
  for (const warning of modelRecordWarnings(bundledModels)) console.warn(`Recheck registry/models.json: ${warning}`);
  console.log('Adapter registry is valid');
}
