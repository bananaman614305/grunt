import { asRecord } from './local/plain-object.js';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { BENCHMARK_BOARDS, modelRecordWarnings, type BenchmarkBoard, type ModelRecord } from './model-gate.js';
import {
  PUBLISHED_PATTERN, adapterErrors, bundledModels, findBundledOpenAiRoute,
  publishedRegistry, requiresV5Transport, resolveRegistryMigrations,
  validateRegistry, readRegistryFile, withMcpToolProxies, type Adapter, type Registry
} from './registry.js';

const LEGACY_TIER_TOTALS = { stable: 0.8, experimental: 0.2 } as const;
const LEGACY_STABLE_ADAPTERS = new Set(['opencode', 'zro', 'tokenharbor', 'runcrate']);
const legacyTierOf = (id: string): 'stable' | 'experimental' => LEGACY_STABLE_ADAPTERS.has(id) ? 'stable' : 'experimental';

export function publishedV5Registry(base: Registry, value: unknown, now = Date.now()): Registry {
  const overlay = asRecord(value);
  if (!overlay || !Array.isArray(overlay.adapters) || Object.keys(overlay).some(key => !['published', 'adapters'].includes(key))) {
    throw new Error('Invalid v5 app registry');
  }
  const entries: unknown[] = overlay.adapters;
  if (!entries.length && overlay.published === undefined) return publishedRegistry(base, now);
  if (typeof overlay.published !== 'string' || !PUBLISHED_PATTERN.test(overlay.published)
    || !Number.isFinite(Date.parse(overlay.published))
    || entries.some(entry => {
      const item = asRecord(entry);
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
  const supported = feed.adapters.filter(adapter => adapter.declarative?.catalogModel === undefined
    && adapter.declarative?.requestHeaders === undefined);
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

  const uniformWeights = legacyUniformWeights(supported);

  const adapters = supported.map(adapter => {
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

function writePublication(output: string, feed: Registry, version: 10 | 11) {
  const publication = version === 10 ? projectV10Compat(feed)
    : { ...feed, published: new Date(Date.parse(feed.published) + 1).toISOString() };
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
  if (process.argv[3] !== '--publish-v10' && process.argv[3] !== '--publish-v11') {
    throw new Error('Use --publish-v10 or --publish-v11 to stage a feed. Feeds v1 through v9 are frozen.');
  }
  const output = process.argv[4];
  if (!output) throw new Error('Missing publication output');
  const apps: unknown = JSON.parse(readFileSync(new URL('../registry/v5-apps.json', import.meta.url), 'utf8'));
  const base = withMcpToolProxies({ modelScores: bundledModels, ...registry });
  writePublication(output, publishedCatalogRegistry(publishedV5Registry(base, apps)), process.argv[3] === '--publish-v10' ? 10 : 11);
  for (const warning of modelRecordWarnings(bundledModels)) console.warn(`Recheck registry/models.json: ${warning}`);
  console.log('Adapter registry is valid');
}
