import { dispatchGate, effectiveModelScore, servedContextReading } from '../model-gate.js';
import { adapterModels, admittedModels, bundledModels, bundledRuntimeRegistry, selectableModels, type Adapter, type Registry } from '../registry.js';
import { extractCatalogTokenLimits, type ModelTokenLimits, SourceError } from './source-contract.js';

export class ModelNotFound extends SourceError {
  constructor(source: string, readonly model?: string) { super('upstream', `${source} model is no longer offered`); }
}

export function modelNotFound(error: unknown) {
  return error instanceof ModelNotFound
    || error instanceof SourceError && error.replay !== 'unsafe' && error.diagnostics?.httpStatus === 404;
}

export function catalogModelOrder(
  source: string | Adapter,
  live: readonly string[],
  registry: Registry = bundledRuntimeRegistry,
  contexts?: Readonly<Record<string, number>>
) {
  const adapter = typeof source === 'string' ? registry.adapters.find(entry => entry.id === source) : source;
  if (!adapter) return [];
  const automatic = dispatchGate.getStore() !== undefined;
  const records = registry.modelScores ?? bundledModels;
  const pool = adapter.model || adapter.models ? new Set(selectableModels(adapter)) : undefined;
  const eligible = live.flatMap(model => {
    if (pool && !pool.has(model)) return [];
    const probeContext = contexts && typeof contexts[model] === 'number' ? contexts[model] : undefined;
    const reading = probeContext === undefined ? servedContextReading(adapter.id, model) : undefined;
    const score = effectiveModelScore(adapter.id, model, records, probeContext ?? (reading?.stale ? undefined : reading?.tokens), reading?.stale);
    if (score < 0 || automatic && score <= 0) return [];
    return [{ model, score }];
  });
  if (!pool) eligible.sort((a, b) => b.score - a.score);
  return eligible.map(entry => entry.model);
}

export function preferredLiveModel(
  source: string | Adapter,
  preferred: readonly string[] | undefined,
  live: readonly string[],
  registry: Registry = bundledRuntimeRegistry,
  contexts?: Readonly<Record<string, number>>
) {
  const adapter = typeof source === 'string' ? registry.adapters.find(entry => entry.id === source) : source;
  if (!adapter) return undefined;
  if (!adapter.model && !adapter.models) {
    return catalogModelOrder(adapter, preferred ? live.filter(model => preferred.includes(model)) : live, registry, contexts)[0];
  }
  const admitted = contexts ? catalogModelOrder(adapter, live, registry, contexts) : admittedModels(adapter, registry);
  const target = preferred ?? adapterModels(adapter);
  const liveSet = new Set(live);
  const admittedSet = new Set(admitted);
  return target.find(model => admittedSet.has(model) && liveSet.has(model));
}

const minPositive = (a?: number, b?: number) => a === undefined ? b : b === undefined ? a : Math.min(a, b);
function mergeTokenLimits(a?: ModelTokenLimits, b?: ModelTokenLimits): ModelTokenLimits | undefined {
  const contextWindow = minPositive(a?.contextWindow, b?.contextWindow);
  const maxOutputTokens = minPositive(a?.maxOutputTokens, b?.maxOutputTokens);
  if (contextWindow === undefined && maxOutputTokens === undefined) return undefined;
  return {
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens })
  };
}
export function catalogTokenLimits(row: Record<string, unknown> | undefined): ModelTokenLimits | undefined {
  if (!row) return undefined;
  const topProvider = row.top_provider && typeof row.top_provider === 'object' && !Array.isArray(row.top_provider)
    ? row.top_provider as Record<string, unknown>
    : undefined;
  const rowLimits = extractCatalogTokenLimits(row);
  const providerLimits = extractCatalogTokenLimits(topProvider);
  const documentedOutput = extractCatalogTokenLimits({
    max_output_tokens: row.maximum_output_length,
    max_completion_tokens: topProvider?.maximum_output_length
  });
  return mergeTokenLimits(mergeTokenLimits(rowLimits, providerLimits), documentedOutput);
}
