import { dispatchGate, effectiveModelScore, servedContextReading } from '../model-gate.js';
import { admittedModels, bundledModels, bundledRegistry, type Adapter, type Registry } from '../registry.js';
import { SourceError } from './source-contract.js';

export class ModelNotFound extends SourceError {
  constructor(source: string, readonly model?: string) { super('upstream', `${source} model is no longer offered`); }
}

export function modelNotFound(error: unknown) {
  return error instanceof ModelNotFound
    || error instanceof SourceError && error.replay !== 'unsafe' && error.diagnostics?.httpStatus === 404;
}

export function catalogModelOrder(source: string | Adapter, live: readonly string[], registry: Registry = bundledRegistry) {
  const adapter = typeof source === 'string' ? registry.adapters.find(entry => entry.id === source) : source;
  if (!adapter) return [];
  if (adapter.model || adapter.models) {
    const admitted = admittedModels(adapter, registry);
    return live.filter(model => admitted.includes(model));
  }
  const records = registry.modelScores ?? bundledModels;
  const eligible = live.flatMap(model => {
    const reading = servedContextReading(adapter.id, model);
    const score = effectiveModelScore(adapter.id, model, records, reading?.stale ? undefined : reading?.tokens, reading?.stale);
    if (score <= 0) return [];
    return [{ model, score }];
  });
  eligible.sort((a, b) => b.score - a.score);
  return eligible.map(entry => entry.model);
}

export function preferredLiveModel(source: string | Adapter, preferred: readonly string[] | undefined, live: readonly string[], registry: Registry = bundledRegistry) {
  const adapter = typeof source === 'string' ? registry.adapters.find(entry => entry.id === source) : source;
  if (!adapter) return undefined;
  if (!adapter.model && !adapter.models) {
    if (!preferred) return catalogModelOrder(adapter, live, registry)[0];
    const records = registry.modelScores ?? bundledModels;
    const automatic = dispatchGate.getStore() !== undefined;
    const liveSet = new Set(live);
    return preferred.find(model => {
      if (!liveSet.has(model)) return false;
      const reading = servedContextReading(adapter.id, model);
      const score = effectiveModelScore(adapter.id, model, records, reading?.stale ? undefined : reading?.tokens, reading?.stale);
      return automatic ? score > 0 : score >= 0;
    });
  }
  const admitted = admittedModels(adapter, registry);
  const target = preferred ?? adapter.models ?? (adapter.model ? [adapter.model] : []);
  const liveSet = new Set(live);
  const admittedSet = new Set(admitted);
  return target.find(model => admittedSet.has(model) && liveSet.has(model));
}
